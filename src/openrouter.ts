import { readdirSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import sharp from "sharp";
import { systemPrompt } from "./prompt.ts";

const OPENROUTER_API_URL = "https://openrouter.ai/api/v1";
const GEMINI_MODEL = "google/gemini-nano-banana-3";
// 8K images can take several minutes; Google recommends a timeout of at least 300s.
const TIMEOUT_MS = 360_000;

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
};

export type GenerateImageParams = {
  prompt: string;
  input_images?: string[];
  filename: string;
  aspect_ratio?: string;
  image_size?: string;
  background?: "auto" | "transparent" | "opaque";
  layers?: boolean;
  return_image?: boolean;
};

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

if (!process.env.OPENROUTER_API_KEY)
  console.error("WARNING: OPENROUTER_API_KEY environment variable is not set");

/** Turns a tool input (URL, data URL, image file path or raw base64) into a URL the API accepts. */
export async function resolveInput(input: string): Promise<string> {
  if (/^(data:|https?:\/\/)/.test(input)) return input;
  const mime = IMAGE_MIME[path.extname(input).slice(1).toLowerCase()];
  if (mime) {
    // Only image files are read, so a prompt can't make the tool upload some other file.
    const file = path.resolve(input.replace(/^~(?=\/)/, os.homedir()));
    return `data:${mime};base64,${(await fs.readFile(file)).toString("base64")}`;
  }
  if (/^[A-Za-z0-9+/=\s]+$/.test(input)) return `data:image/png;base64,${input}`;
  throw new Error(
    `Not a supported image input (expected a URL, data URL, base64 or ${Object.keys(IMAGE_MIME).join("/")} file): ${input.slice(0, 200)}`,
  );
}

/**
 * Where images are saved: OUTPUT_DIR, else ./generated_images under the working directory. Clients such as
 * Claude Desktop start the server at the filesystem root, or somewhere unwritable, so then it's ~/Downloads,
 * or the home folder when there is no Downloads folder.
 */
export async function outputDir(): Promise<string> {
  if (process.env.OUTPUT_DIR) {
    await fs.mkdir(process.env.OUTPUT_DIR, { recursive: true });
    return process.env.OUTPUT_DIR;
  }
  const cwd = process.cwd();
  if (cwd !== path.parse(cwd).root) {
    const dir = path.join(cwd, "generated_images");
    if (
      await fs.mkdir(dir, { recursive: true }).then(
        () => true,
        () => false,
      )
    )
      return dir;
  }
  const downloads = path.join(os.homedir(), "Downloads");
  return (await fs.stat(downloads).catch(() => null))?.isDirectory() ? downloads : os.homedir();
}

function decodeImage(image: string): { buffer: Buffer; ext: string } {
  const m = image.match(/^data:image\/([a-z0-9+.-]+);base64,(.*)$/is);
  const ext = (m?.[1] ?? "png").toLowerCase().replace("jpeg", "jpg").replace("svg+xml", "svg");
  return { buffer: Buffer.from(m ? m[2] : image, "base64"), ext };
}

/**
 * Saves a file under the folder's next number (0001_name.png, 0002_name.jpg, …) and returns its path. Plain numbers,
 * because Finder misorders codes that mix letters and digits. Other server processes may be saving to the same folder,
 * so an exclusive SQLite transaction on a hidden file serves as a lock; the system releases it if the process dies.
 */
function saveNumbered(dir: string, name: string, buffer: Buffer): string {
  const lock = new DatabaseSync(path.join(dir, ".mcp-image.lock"), { timeout: 10_000 });
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const used = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => Number(/^(\d{4,})_/.exec(entry.name)?.[1] ?? 0));
    const number = String(Math.max(0, ...used) + 1).padStart(4, "0");
    const filepath = path.join(dir, `${number}_${name}`);
    writeFileSync(filepath, buffer, { flag: "wx" });
    return filepath;
  } finally {
    lock.close();
  }
}

export async function generateImage({
  prompt,
  input_images,
  filename,
  aspect_ratio,
  image_size,
  background,
  layers,
  return_image,
}: GenerateImageParams): Promise<Content[]> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key)
    throw new Error(
      "OPENROUTER_API_KEY environment variable is not set. Set it in your MCP server config.",
    );
  if (layers && input_images?.length !== 1)
    throw new Error("layers needs exactly one input image to split.");

  const imageUrls = await Promise.all((input_images ?? []).map(resolveInput));

  const response = await fetch(`${OPENROUTER_API_URL}/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "X-Title": "Image Generation MCP Server",
    },
    body: JSON.stringify({
      model: GEMINI_MODEL,
      messages: [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: [
            ...imageUrls.map((url) => ({ type: "image_url", image_url: { url } })),
            { type: "text", text: prompt },
          ],
        },
      ],
      // background and task aren't in OpenRouter's docs, but it passes them through to Google (tested on Nano Banana 3).
      // Layers keep the input image's shape, so no aspect ratio is sent with them.
      image_config: layers
        ? { image_size, task: "svg_layering" }
        : {
            aspect_ratio,
            image_size,
            background,
            ...(background === "transparent" && { mime_type: "image/png" }),
          },
    }),
  });

  const data = (await response.json().catch(() => ({}))) as {
    choices?: Array<{
      finish_reason?: string;
      native_finish_reason?: string;
      message?: { content?: string; images?: Array<{ image_url?: { url?: string } }> };
    }>;
    usage?: { total_tokens?: number };
    provider?: string;
    error?: { message?: string; metadata?: { provider_name?: string; raw?: string } };
  };
  if (!response.ok || data.error) {
    const provider = data.error?.metadata?.provider_name;
    throw new Error(
      `OpenRouter error ${response.status}${provider ? ` (${provider})` : ""}: ${data.error?.metadata?.raw || data.error?.message || response.statusText}`,
    );
  }

  const choice = data.choices?.[0];
  const message = choice?.message;
  const content = message?.content ?? "";
  const images = (message?.images ?? [])
    .map((i) => i.image_url?.url)
    .filter((u): u is string => !!u);
  if (!images.length && content.startsWith("data:image")) images.push(content);
  if (!images.length)
    throw new Error(
      `The model returned no image (finish reason: ${choice?.native_finish_reason ?? choice?.finish_reason ?? "unknown"}). Its reply: ${content || "(empty)"}`,
    );

  const name = filename.replace(/[^a-z0-9_-]+/gi, "_").slice(0, 64) || "generated_image";

  const saved: Array<{ saved_to?: string; save_error?: string; size: string }> = [];
  const previews: Content[] = [];
  for (const image of images) {
    const { buffer, ext } = decodeImage(image);
    const size = `${Math.round(buffer.length / 1024)}KB`;
    let saveError: string | undefined;
    try {
      saved.push({ saved_to: saveNumbered(await outputDir(), `${name}.${ext}`, buffer), size });
    } catch (err) {
      saveError = `Not saved: ${(err as Error).message}`;
      saved.push({ save_error: saveError, size });
    }
    // When the save fails, the preview is the only copy of a paid result, so it's returned regardless.
    if (return_image || saveError) {
      // A small preview keeps the tool result well under client size limits; the file on disk is full size.
      // It's a JPEG unless the image has transparency, which JPEG would turn black.
      const img = sharp(buffer).resize(1024, 1024, { fit: "inside", withoutEnlargement: true });
      const png = (await img.metadata()).hasAlpha;
      const preview = await (png ? img.png() : img.jpeg({ quality: 80 })).toBuffer();
      previews.push({
        type: "image",
        data: preview.toString("base64"),
        mimeType: png ? "image/png" : "image/jpeg",
      });
    }
  }

  const summary = {
    model: GEMINI_MODEL,
    provider: data.provider,
    message: content.startsWith("data:image") ? "" : content,
    images: saved,
    tokens: data.usage?.total_tokens,
  };
  return [{ type: "text", text: JSON.stringify(summary, null, 2) }, ...previews];
}
