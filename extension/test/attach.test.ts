// Images sent with a message go to a model that can see with it, so it needn't read them; a photo of the user never
// does (a user message can't carry the photoOfUser mark), and a model without vision gets the path alone.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { attachedPaths, createAttachExtension, MAX_ATTACHED } from "../src/attach.ts";

function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(type, 4);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 0;
  const rows = Buffer.alloc((width + 1) * height, 0x80);
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

type Input = (event: { text: string; images?: unknown[] }, ctx: unknown) => Promise<{ action: string; text?: string; images?: { type: string; data: string }[] }>;
function setup(files: Record<string, { portrait: boolean } | undefined>) {
  let input!: Input;
  const pi = { on: (name: string, h: Input) => { if (name === "input") input = h; } } as unknown as ExtensionAPI;
  const reads: string[] = [];
  createAttachExtension({ files: { read: async (path: string) => {
    reads.push(path);
    const f = files[path];
    if (!f) throw new Error("no such file");
    return { input: { bytes: png(4, 4), type: "image/png" as const }, portrait: f.portrait };
  } } })(pi);
  const vision = { model: { input: ["text", "image"] } }, blind = { model: { input: ["text"] } };
  return { input, reads, vision, blind };
}

describe("attached images", () => {
  it("finds image paths on lines of their own, each once", () => {
    expect(attachedPaths("look at these\n/workspace/uploads/a1.png\n  /shared/b.JPG  \nsee /workspace/c.png here\n/workspace/uploads/a1.png\n/workspace/notes.txt")).toEqual(["/workspace/uploads/a1.png", "/shared/b.JPG"]);
  });

  it("sends a seeing model the images with the message, its text unchanged", async () => {
    const s = setup({ "/workspace/uploads/a.png": { portrait: false }, "/workspace/uploads/b.png": { portrait: false } });
    const text = "what's this?\n/workspace/uploads/a.png\n/workspace/uploads/b.png";
    const out = await s.input({ text }, s.vision);
    expect(out.action).toBe("transform");
    expect(out.text).toBe(text);
    expect(out.images?.map((i) => i.type)).toEqual(["image", "image"]);
  });

  it("never attaches a photo of the user, nor one it can't read", async () => {
    const s = setup({ "/workspace/uploads/me.png": { portrait: true } });
    expect(await s.input({ text: "/workspace/uploads/me.png\n/workspace/uploads/gone.png" }, s.vision)).toEqual({ action: "continue" });
  });

  it("leaves a model without vision the paths alone", async () => {
    const s = setup({ "/workspace/uploads/a.png": { portrait: false } });
    expect(await s.input({ text: "/workspace/uploads/a.png" }, s.blind)).toEqual({ action: "continue" });
    expect(s.reads).toEqual([]);
  });

  it(`attaches at most ${MAX_ATTACHED}`, async () => {
    const paths = Array.from({ length: MAX_ATTACHED + 2 }, (_, i) => `/workspace/uploads/${i}.png`);
    const s = setup(Object.fromEntries(paths.map((p) => [p, { portrait: false }])));
    const out = await s.input({ text: paths.join("\n") }, s.vision);
    expect(out.images).toHaveLength(MAX_ATTACHED);
  });
});
