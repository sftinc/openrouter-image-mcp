#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { generateImage } from "./openrouter.js";
import { promptDescription } from "./prompt.js";

const server = new McpServer({ name: "image-mcp", version: "1.1.0" });

server.registerTool(
  "generate",
  {
    description:
      "Powerful image generation and editing tool. Use this for ALL image-related tasks: creating images from text descriptions, editing/modifying existing images, logo design, marketing assets, style transfer, UI mockups, and background manipulation. When the user asks to create, generate, edit, modify, design, or manipulate ANY image, use this tool. Supports local file paths, URLs, base64, and data URLs as input.",
    inputSchema: {
      prompt: z.string().describe(promptDescription),
      input_images: z
        .array(z.string())
        .optional()
        .describe(
          "Optional array of input images for image-to-image generation, editing, or combining multiple images. Each element can be a local file path, base64 string, data URL, or HTTP URL. For a follow-up edit or a new variation, pass the user's original images again, not an earlier generated result, unless the user asks to build on that result: each pass over a generated image adds artifacts.",
        ),
      filename: z.string().describe("Base filename for saved image (without extension)"),
      aspect_ratio: z
        .enum(["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"])
        .default("1:1")
        .describe(
          "Aspect ratio for the generated image. 1:1 (1024x1024), 2:3 (768x1152), 3:2 (1152x768), 3:4 (768x1024), 4:3 (1024x768), 4:5 (768x960), 5:4 (960x768), 9:16 (576x1024), 16:9 (1024x576), 21:9 (1344x576).",
        ),
      image_size: z
        .enum(["1K", "2K", "4K", "8K"])
        .default("1K")
        .describe(
          "Resolution scale for the generated image. 1K (~1 megapixel), 2K (~4 megapixels), 4K (~8 megapixels), 8K (largest, about 10x the cost of 1K, can take several minutes).",
        ),
      background: z
        .enum(["auto", "transparent", "opaque"])
        .optional()
        .describe(
          'Background of the generated image. "transparent" returns a PNG with a see-through background, e.g. for logos, icons and product cutouts.',
        ),
      layers: z
        .boolean()
        .default(false)
        .describe(
          "Split the input image into layers instead of generating a new one: a background with the objects removed and filled in, plus one transparent PNG per object or text element. Needs exactly one input image. Each layer is saved as its own file and costs about as much as a generated image.",
        ),
      return_image: z
        .boolean()
        .default(!!process.env.RETURN_IMAGE)
        .describe(
          "Also return a preview of the image in the tool result, so it can be seen without opening the saved file.",
        ),
    },
  },
  async (params) => ({ content: await generateImage(params) }),
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Image Generation MCP Server running on stdio");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
