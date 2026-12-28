import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { generateImage, outputDir, resolveInput } from "./openrouter.js";

await test("resolveInput", async () => {
  assert.equal(await resolveInput("https://example.com/a.png"), "https://example.com/a.png");
  assert.equal(await resolveInput("data:image/png;base64,AAAA"), "data:image/png;base64,AAAA");
  assert.equal(await resolveInput("/9j/AAAA"), "data:image/png;base64,/9j/AAAA");

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-image-"));
  await fs.writeFile(path.join(dir, "a.JPG"), "hi");
  assert.equal(await resolveInput(path.join(dir, "a.JPG")), "data:image/jpeg;base64,aGk=");

  // Non-image files must never be read and uploaded.
  await fs.writeFile(path.join(dir, "id_rsa"), "secret");
  await assert.rejects(resolveInput(path.join(dir, "id_rsa")), /Not a supported image input/);
  await assert.rejects(resolveInput("~/.ssh/config"), /Not a supported image input/);
});

await test("outputDir", async () => {
  const cwd = process.cwd();
  try {
    process.env.OUTPUT_DIR = path.join(
      await fs.mkdtemp(path.join(os.tmpdir(), "mcp-image-")),
      "out",
    );
    assert.equal(await outputDir(), process.env.OUTPUT_DIR);
    delete process.env.OUTPUT_DIR;

    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mcp-image-")));
    process.chdir(dir);
    assert.equal(await outputDir(), path.join(dir, "generated_images"));

    // Started at the filesystem root, as Claude Desktop does: Downloads, else home.
    process.chdir(path.parse(cwd).root);
    const downloads = path.join(os.homedir(), "Downloads");
    const hasDownloads = await fs.stat(downloads).then(
      (s) => s.isDirectory(),
      () => false,
    );
    assert.equal(await outputDir(), hasDownloads ? downloads : os.homedir());
  } finally {
    process.chdir(cwd);
  }
});

await test("generateImage sends background and layers in image_config", async (t) => {
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  process.env.OUTPUT_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-image-"));
  let body: { image_config?: Record<string, unknown> } = {};
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    body = JSON.parse(init.body as string);
    const images = [{ image_url: { url: "data:image/png;base64,AAAA" } }];
    return Response.json({ choices: [{ message: { images } }] });
  });
  const base = { prompt: "p", filename: "f", aspect_ratio: "1:1", image_size: "1K" };

  await generateImage({ ...base, background: "transparent" });
  assert.deepEqual(body.image_config, {
    aspect_ratio: "1:1",
    image_size: "1K",
    background: "transparent",
    mime_type: "image/png",
  });

  await generateImage({ ...base, input_images: ["data:image/png;base64,AAAA"], layers: true });
  assert.deepEqual(body.image_config, { image_size: "1K", task: "svg_layering" });

  await assert.rejects(generateImage({ ...base, layers: true }), /exactly one input image/);
  delete process.env.OUTPUT_DIR;
});

/** Makes the API return one image per type, and gives an empty OUTPUT_DIR to save them in. */
async function mockImages(t: TestContext, types: string[]): Promise<string> {
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-image-"));
  process.env.OUTPUT_DIR = dir;
  t.after(() => delete process.env.OUTPUT_DIR);
  const images = types.map((type) => ({
    image_url: { url: `data:image/${type};base64,${btoa(type)}` },
  }));
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ choices: [{ message: { images } }] }),
  );
  return dir;
}

async function savedPaths(filename: string): Promise<Array<string | undefined>> {
  const [summary] = await generateImage({ prompt: "p", filename });
  assert.equal(summary.type, "text");
  return JSON.parse(summary.text).images.map((i: { saved_to?: string }) => i.saved_to);
}

for (const [title, existing, expected] of [
  ["an empty folder starts at 0001", [], "0001_f.png"],
  ["other file types count", ["0001_a.jpg"], "0002_f.png"],
  ["gaps are not filled", ["0003_a.png", "0092_b.jpg", "0007_c.webp"], "0093_f.png"],
  ["9999 is followed by 10000", ["0001_a.png", "9999_b.png"], "10000_f.png"],
  ["five digits are read as a number", ["9999_a.png", "10000_b.png"], "10001_f.png"],
  [
    "old time codes and subfolders are ignored",
    ["my63j3t8_a.jpg", "0200_b/0300_c.png"],
    "0001_f.png",
  ],
] as const)
  await test(`numbering: ${title}`, async (t) => {
    const dir = await mockImages(t, ["png"]);
    for (const file of existing) {
      await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await fs.writeFile(path.join(dir, file), "");
    }
    assert.deepEqual(await savedPaths("f"), [path.join(dir, expected)]);
  });

await test("numbering: each image of one call gets its own number, in order", async (t) => {
  const dir = await mockImages(t, ["png", "jpeg", "webp"]);
  const files = ["0001_a_b.png", "0002_a_b.jpg", "0003_a_b.webp"].map((f) => path.join(dir, f));
  assert.deepEqual(await savedPaths("a b"), files);
  assert.deepEqual(await Promise.all(files.map((f) => fs.readFile(f, "utf8"))), [
    "png",
    "jpeg",
    "webp",
  ]);
});

await test("numbering: 20 parallel saves from 4 processes get 20 numbers", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-image-"));
  const script = `
    import { generateImage } from "${new URL("./openrouter.js", import.meta.url).href}";
    const images = [{ image_url: { url: "data:image/png;base64,AAAA" } }];
    globalThis.fetch = async () => Response.json({ choices: [{ message: { images } }] });
    while (Date.now() < process.argv[2]); // All processes start saving at the same moment.
    await Promise.all(
      [1, 2, 3, 4, 5].map((i) => generateImage({ prompt: "p", filename: process.argv[1] + i })),
    );`;
  const env = { ...process.env, OPENROUTER_API_KEY: "sk-or-test", OUTPUT_DIR: dir };
  const start = String(Date.now() + 500);
  await Promise.all(
    ["a", "b", "c", "d"].map((id) =>
      promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, id, start], {
        env,
      }),
    ),
  );
  const files = (await fs.readdir(dir)).filter((f) => !f.startsWith(".")).sort();
  assert.deepEqual(
    files.map((f) => f.slice(0, 5)),
    Array.from({ length: 20 }, (_, i) => `${String(i + 1).padStart(4, "0")}_`),
  );
  assert.equal(new Set(files.map((f) => f.slice(5))).size, 20);
});
