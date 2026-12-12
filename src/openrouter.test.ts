import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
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
