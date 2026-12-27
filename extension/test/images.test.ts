import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { crc32, deflateSync } from "node:zlib";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { NoModel, ThreadImages, Workspace, type CallContext, type JobProgress } from "@lyrica/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeImages, mp4, png } from "../../core/test/fake-images.ts";
import { imageSize } from "../src/look.ts";
import { ASK_INSTEAD, createImageExtension, imageParameters, ratioSize, type ClipMade, type ImageTools } from "../src/index.ts";

const dirs: string[] = [];
/** A real PNG of this size, in one colour, that Pi's resizer can decode. */
function pngOf(width: number, height: number): Buffer {
  const chunk = (tag: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(tag), data])));
    return Buffer.concat([len, Buffer.from(tag), data, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.alloc(1 + width * 3, 0x80); row[0] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const noUI = { hasUI: false } as ExtensionToolContext;
const create = { action: "create", prompt: "A garden", tier: "quality", references: ["/workspace/uploads/landscape.png"] };
const edit = { action: "edit", instruction: "Add flowers", image: "/workspace/uploads/landscape.png" };

async function setup() {
  const s = await fakeImages();
  // A mounted-home stand-in for these socket/FUSE-free tests; only synthetic bitmap bytes land here.
  const home = mkdtempSync(join(tmpdir(), "lyrica-images-")); dirs.push(home);
  const thread = "web/a", folder = join(home, "threads", encodeURIComponent(thread));
  mkdirSync(join(folder, "uploads"), { recursive: true });
  writeFileSync(join(folder, "uploads", "landscape.png"), png);
  const workspace = new Workspace(s.keyring, s.users, { excludePorts: [], threadTmp: "home" });
  const joins: { path: string; added: Buffer }[] = [];
  const heads: { path: string; seconds: number }[] = [];
  const files = new ThreadImages(() => home, () => ["threads", encodeURIComponent(thread)], async path => {
    const local = path.replace(/^\/workspace\//, "");
    if (local.includes("..") || local.startsWith("/")) throw new Error("outside the thread");
    const bytes = readFileSync(join(folder, local));
    return { stream: Readable.from([bytes]), size: bytes.length };
  }, undefined, undefined, undefined, undefined, () => ({
    // ffmpeg's stand-ins: the end is the whole (short) clip, and the join keeps what it was given, to be checked.
    clipTail: async (path: string) => readFileSync(join(folder, path.replace(/^\/workspace\//, ""))),
    // The start of a short clip is all of it; the seconds asked for are kept, to be checked.
    clipHead: async (path: string, seconds: number) => { heads.push({ path, seconds }); return readFileSync(join(folder, path.replace(/^\/workspace\//, ""))); },
    joinClips: async (path: string, added: Buffer) => { joins.push({ path, added }); return { bytes: added, poster: png, width: 64, height: 64, frames: 240, fps: 24, audio: true }; },
  }));
  let context: Partial<CallContext> = {}, enabled = true;
  const options: ImageTools = { models: s.models, threadId: thread, files, call: () => s.ctx(context), enabled: () => enabled };
  let tool!: ToolDefinition;
  const factory = createImageExtension(options);
  // Each run is a turn of its own: the user wrote again.
  let turn = () => {};
  factory({ on: (event: string, f: () => void) => { if (event === "agent_start") turn = f; }, registerTool: (t: ToolDefinition) => { tool = t; } } as unknown as ExtensionAPI);
  const run = (args: unknown, id = "call") => { turn(); return tool.execute(id, args, undefined, undefined, noUI); };
  return { ...s, files, joins, heads, home, folder, run, factory, options, tool,
    context: (c: Partial<CallContext>) => { context = c; }, enable: (yes: boolean) => { enabled = yes; } };
}

describe("image tool: inputs (principle 2)", () => {
  it("sends a create's references and an edit's input to a cloud image model, asking nothing", async () => {
    const s = await setup();
    await s.run(create); await s.run(edit);
    expect(s.heard).toHaveLength(2);
  });
});

describe("image tool results (principles 1 and 4)", () => {
  it("tries a model asked for by name first, lists the thread's models in the tool, and stops when the name matches none", async () => {
    const s = await setup();
    const tool = (o: ImageTools) => { let t!: ToolDefinition; createImageExtension(o)({ on: () => {}, registerTool: (d: ToolDefinition) => { t = d; } } as unknown as ExtensionAPI); return t; };
    const model = (tool(s.options as ImageTools).parameters as { properties: { model: { description: string } } }).properties.model;
    expect(model.description).toMatch(/The image models here: gpt-image-1 \(create, edit\)/);
    // A host's model off the thread's lists is named too, so a name they ask for ("Max Realism") reads as a model, not a style.
    expect(model.description).toMatch(/Also here, only when they name one: Art\./);
    const named = await s.run({ action: "create", prompt: "A garden", model: "GPT Image" });
    const text = (named.content as { type: string; text?: string }[]).find(c => c.type === "text")!.text!;
    expect(text).toMatch(/^Made with gpt-image-1 on openai\. Saved /);
    const off = await s.run({ action: "create", prompt: "A garden", model: "art" });
    expect((off.content as { type: string; text?: string }[]).find(c => c.type === "text")!.text!).toMatch(/^Made with Art on workstation/);
    const before = s.heard.length;
    await expect(s.run({ action: "create", prompt: "A garden", model: "Flux" })).rejects.toThrow(/No image model here is called "Flux"; the ones that can create: .*gpt-image-1.*Leave model out/);
    expect(s.heard).toHaveLength(before);
  });
  it("says how many of a batch it made and why the rest weren't, when one stopped partway", async () => {
    const s = await setup();
    const image = s.models.image.bind(s.models);
    vi.spyOn(s.models, "image").mockImplementationOnce(async (...a) => { const out = await image(...a); return { ...out, images: out.images.slice(0, 1), stopped: "Codex reached its usage limit." }; });
    const out = await s.run({ action: "create", prompt: "A garden", count: 4 });
    expect((out.content as { type: string; text?: string }[]).find(c => c.type === "text")!.text!).toMatch(/^Made with gpt-image-1 on openai\. Made 1 of 4: Codex reached its usage limit\. Saved /);
  });
  it("preserves successful images and marks only the missing ones for retry", async () => {
    const s = await setup();
    const image = s.models.image.bind(s.models);
    vi.spyOn(s.models, "image").mockImplementationOnce(async (...a) => {
      const out = await image(...a);
      return { ...out, images: out.images.slice(0, 1), stopCode: "image_refusal", stopped: "Image generation was refused." };
    });
    const result = await s.run({ action: "create", prompt: "A garden", count: 4 });
    expect(result.details).toMatchObject({ image: { type: "image" }, imageRefusal: { code: "image_refusal", remaining: 3 } });
    await expect(s.tool.execute("repeat", edit, undefined, undefined, noUI)).rejects.toThrow(/stopped/);
  });
  it("runs a model on several hosts on the one they named, lists its hosts in the tool, and stops when the host matches none", async () => {
    const s = await setup(), plain = await s.host("plain");
    s.models.setColumnTask(s.ada.id, "general", "image.fast", [s.workstation.ref, plain.ref]);
    const tool = (o: ImageTools) => { let t!: ToolDefinition; createImageExtension(o)({ on: () => {}, registerTool: (d: ToolDefinition) => { t = d; } } as unknown as ExtensionAPI); return t; };
    const { model, host } = (tool(s.options as ImageTools).parameters as { properties: { model: { description: string }; host: { description: string } } }).properties;
    expect(model.description).toMatch(/Art \(create[^)]*; on workstation, plain\)/);
    expect(host.description).toMatch(/The hosts here: workstation, plain\./);
    const text = (r: Awaited<ReturnType<typeof s.run>>) => (r.content as { type: string; text?: string }[]).find(c => c.type === "text")!.text!;
    // Without a host the list's first copy answers; with one, that host's copy does, named or not.
    expect(text(await s.run({ action: "create", prompt: "A garden", model: "Art" }))).toMatch(/^Made with Art on workstation\./);
    expect(text(await s.run({ action: "create", prompt: "A garden", model: "Art", host: "Plain" }))).toMatch(/^Made with Art on plain\./);
    expect(text(await s.run({ action: "create", prompt: "A garden", host: "plain" }))).toMatch(/^Made with Art on plain\./);
    expect(plain.server.images).toHaveLength(2);
    await expect(s.run({ action: "create", prompt: "A garden", model: "Art", host: "Lunar" })).rejects.toThrow(/No host here is called "Lunar"; the ones that can create: .*plain.*Leave host out/);
  });

  it("points a create with references that no model takes to edit", async () => {
    const s = await setup(), plain = await s.host("plain", undefined, undefined, 0);
    s.models.setColumnTask(s.ada.id, "private", "image.fast", [plain.ref]);
    s.context({ pool: "private", localOnly: true });
    await expect(s.run({ action: "create", prompt: "A garden", references: ["/workspace/uploads/landscape.png"] })).rejects.toThrow(/To change an image, use edit with it as image\./);
  });

  it("sends LoRAs asked for by name to a model that takes them, says which, and lists the library when one isn't found", async () => {
    const s = await setup();
    const styles = await s.host("styles", undefined, undefined, undefined, ["l/pixel_art_v2.safetensors", "w/detail_high_noise.safetensors", "w/detail_low_noise.safetensors"]);
    const tool = (o: ImageTools) => { let t!: ToolDefinition; createImageExtension(o)({ on: () => {}, registerTool: (d: ToolDefinition) => { t = d; } } as unknown as ExtensionAPI); return t; };
    const loras = (tool(s.options as ImageTools).parameters as { properties: { loras: { description: string } } }).properties.loras;
    expect(loras.description).toContain("The LoRAs here: detail high noise, detail low noise, pixel art v2.");
    // The thread's list is a cloud model, which takes none: the model that takes it goes first.
    const made = await s.run({ action: "create", prompt: "A garden", loras: [{ name: "Pixel Art", strength: 0.7 }] });
    expect((made.content as { type: string; text?: string }[]).find(c => c.type === "text")!.text).toMatch(/^Made with Art on styles\. Seed 42\. With LoRA pixel art v2 \(0\.7\)\. Saved /);
    expect(styles.server.images.map(i => i.body)).toEqual([{ recipe: "art", prompt: "A garden", loras: [{ file: "l/pixel_art_v2.safetensors", strength: 0.7 }] }]);
    // The recipe's own LoRAs, which the host adds to every job, are named too, before those asked for.
    styles.server.recipeLoras([{ file: "l/film_grain.safetensors", strength: 1 }]);
    const own = await s.run({ action: "create", prompt: "A garden", loras: [{ name: "Pixel Art", strength: 0.7 }] });
    expect((own.content as { type: string; text?: string }[]).find(c => c.type === "text")!.text).toMatch(/^Made with Art on styles\. Seed 42\. With LoRAs film grain \(1\), pixel art v2 \(0\.7\)\. Saved /);
    await expect(s.run({ action: "create", prompt: "A garden", loras: [{ name: "ink", strength: 1 }] }))
      .rejects.toThrow('No image model here takes "ink". The LoRAs here: detail high noise, detail low noise, pixel art v2.');
    await expect(s.run({ action: "upscale", image: "/workspace/uploads/landscape.png", loras: [{ name: "pixel art", strength: 1 }] })).rejects.toThrow(/upscale takes no LoRAs/);
    expect(s.heard).toEqual([]);
  });

  it("sends steps, CFG, a seed and other settings asked for to a model host for this job, passing over a cloud model, which can't take them", async () => {
    const s = await setup();
    s.models.setColumnTask(s.ada.id, "general", "image.fast", [s.ref, s.workstation.ref]);
    s.models.setColumnTask(s.ada.id, "general", "image.edit", [s.ref, s.workstation.ref]);
    const made = await s.run({ action: "create", prompt: "A garden", steps: 16, cfg: 1 });
    expect((made.content as { type: string; text?: string }[]).find(c => c.type === "text")!.text)
      .toMatch(/^Made with Art on workstation at 16 steps, CFG 1\. Seed 42\. Saved /);
    await s.run({ action: "edit", instruction: "Add flowers", image: "/workspace/uploads/landscape.png", cfg: 2.5, seed: 42 });
    expect(s.workstation.server.images.map(i => i.body)).toEqual([
      { recipe: "art", prompt: "A garden", steps: 16, cfg: 1 },
      { recipe: "art", prompt: "Add flowers", cfg: 2.5, seed: 42, image: png.toString("base64") },
    ]);
    // With only the cloud model listed, nothing can take them, and the error says why.
    s.models.setColumnTask(s.ada.id, "general", "image.fast", [s.ref]);
    await expect(s.run({ action: "create", prompt: "A garden", cfg: 1 })).rejects.toThrow(/does not take steps, CFG, a seed or other sampling settings/);
    await expect(s.run({ action: "create", prompt: "A garden", seed: 7 })).rejects.toThrow(/does not take steps, CFG, a seed or other sampling settings/);
    s.models.setColumnTask(s.ada.id, "general", "image.fast", [s.ref, s.workstation.ref]);
    // Without them, the cloud model is first again and the recipe's own apply.
    await s.run({ action: "create", prompt: "A pond" });
    expect(s.heard).toHaveLength(1);
    s.models.setColumnTask(s.ada.id, "general", "video", [s.workstation.clip]);
    await s.run({ action: "create", prompt: "A lake", sampler: "euler", scheduler: "beta", shift: 3.5, negativePrompt: "boats" }).then(r =>
      expect((r.content as { type: string; text?: string }[]).find(c => c.type === "text")!.text).toMatch(/^Made with Art on workstation at euler\/beta, shift 3\.5, a negative prompt\. /));
    expect(s.workstation.server.images.at(-1)!.body).toEqual({ recipe: "art", prompt: "A lake", sampler: "euler", scheduler: "beta", shift: 3.5, negativePrompt: "boats" });
    const cleared = await s.run({ action: "create", prompt: "A lake", negativePrompt: "" });
    expect(s.workstation.server.images.at(-1)!.body).toEqual({ recipe: "art", prompt: "A lake", negativePrompt: "" });
    expect(cleared.content).toContainEqual({ type: "text", text: expect.stringContaining("negative prompt cleared") });
    // A setting the host says the model's workflow takes no input for isn't claimed: the result says it was left out.
    await s.run({ action: "create", prompt: "A lake", shift: 2, guidance: 4 }).then(r =>
      expect((r.content as { type: string; text?: string }[]).find(c => c.type === "text")!.text).toMatch(/^Made with Art on workstation at shift 2\. This model takes no guidance, so it was left out\. Seed 42\. /));
    await expect(s.run({ action: "create", prompt: "A lake", sampler: "Euler A" })).rejects.toThrow(/ComfyUI sampler name/);
    // An upscale takes its own colour matching and seed, within SeedVR2's range.
    s.models.setColumnTask(s.ada.id, "general", "image.upscale", [s.workstation.ref]);
    await s.run({ action: "upscale", image: "/workspace/uploads/landscape.png", colorMatch: "wavelet", seed: 9 });
    expect(s.workstation.server.images.at(-1)!.body).toMatchObject({ colorMatch: "wavelet", seed: 9 });
    await expect(s.run({ action: "upscale", image: "/workspace/uploads/landscape.png", seed: 2 ** 40 })).rejects.toThrow(/upscale's seed/);
    const clip = await s.run({ action: "video", prompt: "A fox", cfg: 3, seed: 7 });
    expect(clip.content).toContainEqual({ type: "text", text: expect.stringContaining("Seed 7.") });
    expect(s.workstation.server.videos).toEqual([{ recipe: "clip", prompt: "A fox", cfg: 3, seed: 7 }]);
    await expect(s.run({ action: "create", prompt: "A garden", cfg: 31 })).rejects.toThrow();
    await expect(s.run({ action: "create", prompt: "A garden", seed: 1.5 })).rejects.toThrow();
  });

  it("can use a cloud result in a local-only edit without sending the edit back to the cloud", async () => {
    const s = await setup();
    const made = await s.run({ action: "create", prompt: "A garden" });
    const image = (made.details as { image: { paths: string[] } }).image.paths[0]!;
    expect(s.heard).toHaveLength(1);
    s.models.setColumnTask(s.ada.id, "general", "image.edit", [s.ref, s.workstation.ref]);
    s.context({ localOnly: true });
    await s.run({ action: "edit", image, instruction: "Add flowers" });
    expect(s.workstation.server.images[0]!.body).toMatchObject({ image: png.toString("base64"), prompt: "Add flowers" });
    expect(s.heard).toHaveLength(1);
  });

  it("stores PNGs under the thread's images/ and returns image content and path/model/tier details", async () => {
    const s = await setup();
    const out = await s.run({ action: "create", prompt: "A garden", tier: "fast", aspectRatio: "16:9", count: 2 });
    const part = (out.details as { image: { paths: string[]; model: string; tier: string } }).image;
    expect(part).toMatchObject({ type: "image", model: "openai/gpt-image-1", tier: "fast" });
    expect(s.heard[0]?.body).toMatchObject({ size: "1536x1024", n: 2, quality: "low" });
    expect(part.paths).toHaveLength(2);
    expect(part.paths[0]).toMatch(/^\/workspace\/images\/[a-f\d-]+\.png$/);
    const saved = readFileSync(join(s.folder, "images", part.paths[0]!.split("/").at(-1)!));
    expect(saved).toEqual(png); expect(saved.toString()).not.toContain("A garden");
    expect(readdirSync(join(s.folder, "images"))).toHaveLength(2);
    expect(out.content).toContainEqual({ type: "text", text: expect.stringContaining("Made with gpt-image-1 on openai.") });
    expect(out.content).toContainEqual({ type: "image", data: png.toString("base64"), mimeType: "image/png" });
    const image = await s.files.read(part.paths[0]!);
    expect(image.input.bytes).toEqual(png);
    await s.run({ action: "edit", instruction: "Add flowers", image: part.paths[0] });
    // A create without a tier is a fast one, rather than an error: it goes down Fast images, here Quality images' list.
    const plain = await s.run({ action: "create", prompt: "A pond" });
    expect((plain.details as { image: { tier: string } }).image.tier).toBe("fast");
    expect(s.heard.at(-1)?.body).toMatchObject({ quality: "low" });
    expect(s.models.recentCalls(s.ada.id)).toHaveLength(3);
    expect(JSON.stringify(s.models.recentCalls(s.ada.id))).not.toMatch(/garden|flowers/);
  });
  it("makes a clip from a prompt or an image's first frame on the host, keeps it in videos/ with its poster, and shows the agent the poster", async () => {
    const s = await setup();
    s.models.setColumnTask(s.ada.id, "general", "video", [s.workstation.clip]);
    const out = await s.run({ action: "video", prompt: "A fox in the snow", aspectRatio: "16:9", duration: 5, steps: 20 });
    const part = (out.details as { video: { path: string } }).video;
    expect(part).toMatchObject({ type: "video", model: "shared.workstation/Clip", width: 1280, height: 704, duration: 5.04, audio: false });
    expect(part.path).toMatch(/^\/workspace\/videos\/[a-f\d-]+\.mp4$/);
    const name = part.path.split("/").at(-1)!;
    expect(readFileSync(join(s.folder, "videos", name))).toEqual(mp4);
    expect(readFileSync(join(s.folder, ".lyrica", "thumbs", "videos", `${name}.png`))).toEqual(png);
    expect(out.content).toContainEqual({ type: "text", text: expect.stringContaining("Made with Clip on workstation: 5.0 s at 1280×704.") });
    expect(out.content).toContainEqual({ type: "image", data: png.toString("base64"), mimeType: "image/png" });
    await s.run({ action: "animate", prompt: "She waves", image: "/workspace/uploads/landscape.png" });
    expect(s.workstation.server.videos).toEqual([
      { recipe: "clip", prompt: "A fox in the snow", aspectRatio: "16:9", duration: 5, steps: 20 },
      { recipe: "clip", prompt: "She waves", image: png.toString("base64") },
    ]);
    expect(s.models.recentCalls(s.ada.id).map(c => c.task)).toEqual(["video", "video"]);
    expect(JSON.stringify(s.models.recentCalls(s.ada.id))).not.toMatch(/fox|waves/);
    await expect(s.run({ action: "animate", prompt: "It runs" })).rejects.toThrow("animate needs image");
    s.models.setColumnTask(s.ada.id, "general", "video", []);
    await expect(s.run({ action: "video", prompt: "A fox" })).rejects.toThrow();
    expect(s.heard).toEqual([]);
  });
  it("moves an image's subject as the person in a workspace clip moves, on the host only", async () => {
    const s = await setup();
    s.models.setColumnTask(s.ada.id, "general", "video", [s.workstation.clip, s.workstation.moves]);
    writeFileSync(join(s.folder, "uploads", "dance.mp4"), mp4);
    const out = await s.run({ action: "motion", prompt: "A plain studio", image: "/workspace/uploads/landscape.png", video: "/workspace/uploads/dance.mp4" });
    expect((out.details as { video: { model: string } }).video.model).toBe("shared.workstation/Moves");
    expect(s.workstation.server.videos).toEqual([{ recipe: "moves", prompt: "A plain studio", image: png.toString("base64"), drive: mp4.toString("base64") }]);
    // Only the seconds the host reads leave: the model's longest clip, or those asked for, and one more.
    expect(s.heads).toEqual([{ path: "/workspace/uploads/dance.mp4", seconds: 61 }]);
    await s.run({ action: "motion", prompt: "A plain studio", image: "/workspace/uploads/landscape.png", video: "/workspace/uploads/dance.mp4", duration: 4 });
    expect(s.heads.at(-1)).toEqual({ path: "/workspace/uploads/dance.mp4", seconds: 5 });
    await expect(s.run({ action: "motion", prompt: "x", image: "/workspace/uploads/landscape.png" })).rejects.toThrow("motion needs video");
    await expect(s.run({ action: "motion", prompt: "x", image: "/workspace/uploads/landscape.png", video: "/workspace/uploads/landscape.png" })).rejects.toThrow(/isn't an MP4/);
    expect(s.heard).toEqual([]);
  });
  it("edits a workspace clip as an instruction says, on a recipe that edits clips, and takes no image or LoRA for it", async () => {
    const s = await setup();
    s.models.setColumnTask(s.ada.id, "general", "video", [s.workstation.clip, s.workstation.restyle]);
    writeFileSync(join(s.folder, "uploads", "walk.mp4"), mp4);
    const out = await s.run({ action: "edit_video", instruction: "Make it snow, keeping his face, coat, motion and framing", video: "/workspace/uploads/walk.mp4" });
    expect((out.details as { video: { model: string } }).video.model).toBe("shared.workstation/Restyle");
    expect(s.workstation.server.videos).toEqual([{ recipe: "restyle", prompt: "Make it snow, keeping his face, coat, motion and framing", source: mp4.toString("base64") }]);
    await expect(s.run({ action: "edit_video", video: "/workspace/uploads/walk.mp4" })).rejects.toThrow("edit_video needs instruction");
    await expect(s.run({ action: "edit_video", instruction: "x", video: "/workspace/uploads/walk.mp4", image: "/workspace/uploads/landscape.png" })).rejects.toThrow(/doesn't take image/);
    await expect(s.run({ action: "edit_video", instruction: "x", video: "/workspace/uploads/walk.mp4", aspectRatio: "1:1" })).rejects.toThrow(/own shape/);
    await expect(s.run({ action: "edit_video", instruction: "x", video: "/workspace/uploads/walk.mp4", loras: [{ name: "a", strength: 1 }] })).rejects.toThrow(/takes no LoRAs/);
    expect(s.heard).toEqual([]);
  });
  it("makes a workspace clip longer on a recipe that extends, and says the Videos model's longest in duration", async () => {
    const s = await setup();
    const tool = (o: ImageTools) => { let t!: ToolDefinition; createImageExtension(o)({ on: () => {}, registerTool: (d: ToolDefinition) => { t = d; } } as unknown as ExtensionAPI); return t; };
    const duration = (t: ToolDefinition) => (t.parameters as { properties: { duration: { maximum: number; description: string } } }).properties.duration;
    s.models.setColumnTask(s.ada.id, "general", "video", [s.workstation.long]);
    expect(duration(tool(s.options as ImageTools))).toMatchObject({ maximum: 60, description: expect.stringContaining("Long makes up to 60 s, joining clips into one") });
    s.models.setColumnTask(s.ada.id, "general", "video", [s.workstation.clip, s.workstation.long]);
    expect(duration(tool(s.options as ImageTools))).toMatchObject({ maximum: 8, description: expect.stringContaining("Clip makes up to 8 s.") });
    // The prompt says whether that model renders sound, so the agent neither denies it nor leaves speech without words.
    const prompt = (t: ToolDefinition) => (t.parameters as { properties: { prompt: { description: string } } }).properties.prompt.description;
    expect(prompt(tool(s.options as ImageTools))).toContain("Clip makes no sound.");
    s.models.setColumnTask(s.ada.id, "general", "video", [s.workstation.long]);
    expect(prompt(tool(s.options as ImageTools))).toContain('Long renders sound with the picture: describe the sounds, and quote any speech word for word in its language (She says in Mandarin: "…")');
    writeFileSync(join(s.folder, "uploads", "walk.mp4"), mp4);
    const out = await s.run({ action: "extend", prompt: "She keeps walking", video: "/workspace/uploads/walk.mp4", duration: 6 });
    expect((out.details as { video: { model: string; path: string } }).video).toMatchObject({ model: "shared.workstation/Long", path: expect.stringMatching(/^\/workspace\/videos\//) });
    // Only the clip's end goes to the host, which answers with the next seconds alone; they are joined on here.
    expect(s.workstation.server.videos).toEqual([{ recipe: "long", prompt: "She keeps walking", extend: mp4.toString("base64"), tail: true, duration: 6 }]);
    expect(s.joins.map((j) => j.path)).toEqual(["/workspace/uploads/walk.mp4"]);
    expect((out.details as { video: { duration: number } }).video.duration).toBe(10);
    await expect(s.run({ action: "extend", prompt: "x" })).rejects.toThrow("extend needs video");
    // A clip given to video is refused, not ignored: a new clip isn't the one they meant to go on.
    await expect(s.run({ action: "video", prompt: "x", video: "/workspace/uploads/walk.mp4" })).rejects.toThrow("video doesn't take video: extend makes a clip longer");
    expect(s.workstation.server.videos).toHaveLength(1);
    // An empty field, as smaller models send for ones they don't use, isn't a file given.
    await s.run({ action: "extend", prompt: "She turns", video: "/workspace/uploads/walk.mp4", references: [], image: "" });
    expect(s.workstation.server.videos).toHaveLength(2);
    expect(s.heard).toEqual([]);
  });
  it("upscales a workspace clip on the Image upscaling list's host, saving a new clip", async () => {
    const s = await setup();
    s.models.setColumnTask(s.ada.id, "general", "image.upscale", [s.workstation.ref]);
    writeFileSync(join(s.folder, "uploads", "walk.mp4"), mp4);
    const out = await s.run({ action: "upscale_video", video: "/workspace/uploads/walk.mp4", scale: 2 });
    expect((out.details as { video: unknown }).video).toMatchObject({ type: "video", model: "shared.workstation/Art", width: 2560, height: 1408, audio: true, path: expect.stringMatching(/^\/workspace\/videos\//) });
    expect(out.content).toContainEqual({ type: "text", text: expect.stringContaining("Upscaled with Art on workstation: 5.0 s at 2560×1408, with sound.") });
    expect(s.workstation.server.upscaled).toEqual([{ recipe: "art", video: mp4.toString("base64"), scale: 2 }]);
    expect(s.models.recentCalls(s.ada.id).map(c => c.task)).toEqual(["image.upscale"]);
    await expect(s.run({ action: "upscale_video" })).rejects.toThrow("upscale_video needs video");
    await expect(s.run({ action: "upscale_video", video: "/workspace/uploads/walk.mp4", image: "/workspace/uploads/landscape.png" })).rejects.toThrow("upscale_video doesn't take image");
    await expect(s.run({ action: "upscale_video", video: "/workspace/uploads/landscape.png" })).rejects.toThrow(/isn't an MP4/);
    await expect(s.run({ action: "upscale_video", video: "/workspace/uploads/walk.mp4", loras: [{ name: "x", strength: 1 }] })).rejects.toThrow(/takes no LoRAs/);
    await expect(s.run({ action: "upscale_video", video: "/workspace/uploads/walk.mp4", model: "Topaz" })).rejects.toThrow(/No image model here is called "Topaz"; the ones that can upscale: .*Art.*Leave model out/);
    expect(s.workstation.server.upscaled).toHaveLength(1);
    expect(s.heard).toEqual([]);
  });
  it("hands a clip to the background when lyricad runs clips, so the agent's turn ends, and the clip comes back when it's made", async () => {
    const s = await setup();
    s.models.setColumnTask(s.ada.id, "general", "video", [s.workstation.clip]);
    const started: ((signal: AbortSignal, onProgress: (p: JobProgress) => void) => Promise<ClipMade>)[] = [];
    const ids: string[] = [];
    (s.options as ImageTools).background = (make, id) => { started.push(make); ids.push(id); };
    const out = await s.run({ action: "video", prompt: "A fox in the snow" });
    expect(out.details).toEqual({ clip: "started" });
    expect(out.content).toEqual([{ type: "text", text: expect.stringContaining("Making the clip in the background") }]);
    // Nothing has gone to the host yet: the job does that, after the call returned.
    expect(s.workstation.server.videos).toEqual([]);
    const made = await started[0]!(new AbortController().signal, () => {});
    expect(made.video).toMatchObject({ type: "video", model: "shared.workstation/Clip", width: 1280, height: 704 });
    expect(made.text).toMatch(/^The clip for "A fox in the snow" is ready\. Made with Clip on workstation: 5\.0 s at 1280×704\. Seed 7\. Saved \/workspace\/videos\/.+\.mp4\.$/);
    expect(readFileSync(join(s.folder, "videos", made.video.path.split("/").at(-1)!))).toEqual(mp4);
    // The call's arguments come back with it, for the clip's marker.
    expect(made.args).toMatchObject({ action: "video", prompt: "A fox in the snow" });
    expect(s.models.recentCalls(s.ada.id).map(c => c.task)).toEqual(["video"]);
    // Images turned off while it waited: nothing is sent.
    await s.run({ action: "video", prompt: "A cat" });
    s.enable(false);
    await expect(started[1]!(new AbortController().signal, () => {})).rejects.toThrow("Images are off");
    expect(s.workstation.server.videos).toHaveLength(1);
  });
  it("passes a host's progress to Pi as the call's update, for the chat's placeholder", async () => {
    const s = await setup();
    s.context({ localOnly: true });
    const image = s.models.image.bind(s.models);
    vi.spyOn(s.models, "image").mockImplementation(async (ctx, request, opts) => { opts?.onProgress?.({ queued: false, progress: 0.5 }); return image(ctx, request, opts); });
    const updates: unknown[] = [];
    await s.tool.execute("call", { action: "create", prompt: "A garden", tier: "quality" }, undefined, (u: unknown) => updates.push(u), noUI);
    expect(updates).toEqual([{ content: [], details: { progress: { queued: false, progress: 0.5 } } }]);
  });
  it("shows the agent a large result at most 2,000 pixels wide, so a stored thread stays small, and saves every pixel", async () => {
    const s = await setup();
    s.context({ localOnly: true });
    const big = pngOf(2400, 1200);
    s.workstation.server.replyImage(big);
    const out = await s.run({ action: "create", prompt: "A garden", tier: "quality" });
    const path = (out.details as { image: { paths: string[] } }).image.paths[0]!;
    expect(readFileSync(join(s.folder, "images", path.split("/").at(-1)!))).toEqual(big);
    const shown = out.content.find(c => c.type === "image") as { data: string };
    expect(imageSize(Buffer.from(shown.data, "base64"))).toEqual({ width: 2000, height: 1000 });
  });
  it("names the host and recipe that made the image, by the recipe's name", async () => {
    const s = await setup();
    s.context({ localOnly: true });
    const out = await s.run({ action: "create", prompt: "A garden", tier: "quality" });
    expect(out.content).toContainEqual({ type: "text", text: expect.stringContaining("Made with Art on workstation.") });
  });
  it.each(["image", "refusal"] as const)("Pi passes the %s result back to the model, with no disk session", async kind => {
    const s = await setup();
    if (kind === "refusal") vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "content_policy_violation" } }, { status: 400 })));
    const faux = fauxProvider({ provider: "faux", models: [{ id: "vision", input: ["text", "image"] }] });
    let seen: unknown;
    faux.setResponses([fauxAssistantMessage([fauxToolCall("image", { action: "create", prompt: "A garden", tier: "quality" })]),
      (ctx: { messages: unknown[] }) => { seen = ctx.messages; return fauxAssistantMessage("done"); }]);
    const loader = new DefaultResourceLoader({ cwd: s.home, agentDir: s.home, noContextFiles: true, noSkills: true, noExtensions: true, noPromptTemplates: true,
      extensionFactories: [pi => pi.registerProvider(faux.provider), s.factory] });
    await loader.reload();
    const { session } = await createAgentSession({ cwd: s.home, agentDir: s.home, resourceLoader: loader, sessionManager: SessionManager.inMemory(s.home), noTools: "builtin" });
    try {
      await session.bindExtensions({}); await session.setModel(faux.getModel()); await session.prompt("Make a garden image.");
      if (kind === "refusal") expect(seen).toEqual(expect.arrayContaining([expect.objectContaining({ role: "toolResult", toolName: "image", isError: true,
        details: { imageRefusal: expect.objectContaining({ code: "image_refusal" }) } })]));
      else expect(seen).toEqual(expect.arrayContaining([expect.objectContaining({ role: "toolResult", toolName: "image",
        content: expect.arrayContaining([{ type: "image", data: png.toString("base64"), mimeType: "image/png" }]) })]));
    } finally { session.dispose(); }
  });
  it("is one object schema, and names the fields an action is missing", async () => {
    // LM Studio refuses a tool whose parameters aren't `"type": "object"`; a top-level anyOf also shows small models no fields.
    expect(imageParameters).toMatchObject({ type: "object", properties: { action: expect.anything(), prompt: expect.anything(), image: expect.anything() } });
    expect(imageParameters).not.toHaveProperty("anyOf");
    const s = await setup();
    await expect(s.run({ action: "create" })).rejects.toThrow("create needs prompt: prompt is required");
    await expect(s.run({ action: "edit", image: "/workspace/uploads/landscape.png" })).rejects.toThrow("edit needs instruction");
    expect(s.heard).toHaveLength(0);
  });
  it("reads a picture's lines with the Image translation list's pipeline, letters the agent's translations by number there, and nothing else stands in", async () => {
    const s = await setup();
    const image = "/workspace/uploads/landscape.png";
    const text = (r: Awaited<ReturnType<typeof s.run>>) => (r.content as { type: string; text?: string }[]).find(c => c.type === "text")!.text!;
    const reader = await s.host("reader", undefined, undefined, undefined, undefined, true, true);
    // With no Image translation list the call stops, saying where to set one; an edit model isn't tried.
    s.models.setColumnTask(s.ada.id, "general", "image.edit", [s.workstation.ref]);
    await expect(s.run({ action: "read", image, as: "comic" })).rejects.toThrow(/no model is set for Image translation.*translation pipeline.*Image translation list/);
    // An edit model can't go on the list: only a translation pipeline can.
    expect(() => s.models.setColumnTask(s.ada.id, "general", "image.translate", [s.workstation.ref])).toThrow();
    expect(() => s.models.setColumnTask(s.ada.id, "general", "image.translate", [s.ref])).toThrow();
    s.models.setColumnTask(s.ada.id, "general", "image.translate", [reader.koharu!]);
    // Translating before reading has no lines to number.
    await expect(s.run({ action: "translate", image, language: "en", lines: [{ line: 1, to: "Hello" }] })).rejects.toThrow(/Read \/workspace\/uploads\/landscape\.png first/);
    // The agent says what the picture is; nothing guesses for it.
    await expect(s.run({ action: "read", image })).rejects.toThrow(/read needs as/);
    const read = text(await s.run({ action: "read", image, as: "comic" }));
    expect(reader.server.reads).toEqual([png.toString("base64")]);
    expect(reader.server.readsAs).toEqual(["comic"]);
    expect(read).toContain(`koharu on reader: 2 lines in ${image}`);
    expect(read).toContain('1. vertical, ja: "こんにちは"');
    expect(read).toContain('2. sound effect, ja: "ドン"');
    // A line the read didn't have, and settings translate doesn't take, are refused rather than dropped.
    await expect(s.run({ action: "translate", image, language: "en", lines: [{ line: 3, to: "Boom" }] })).rejects.toThrow(/lines 1 to 2; there is no line 3/);
    await expect(s.run({ action: "translate", image, language: "en", lines: [{ line: 1, to: "Hello" }], seed: 5 })).rejects.toThrow(/doesn't take seed/);
    await expect(s.run({ action: "translate", image, language: "en", lines: [{ line: 1, to: "Hello" }], mask: image })).rejects.toThrow(/doesn't take mask/);
    reader.server.replyImage(pngOf(3, 2));
    const out = await s.run({ action: "translate", image, language: "en", lines: [{ line: 1, to: " Hello " }, { line: 2, to: "Boom" }] });
    expect(reader.server.letters).toEqual([{ scan: expect.stringMatching(/^[0-9a-f-]{36}$/), language: "en", lines: [{ line: 1, to: "Hello" }, { line: 2, to: "Boom" }] }]);
    expect(text(out)).toMatch(/^Lettered 2 lines with koharu on reader\. Saved \/workspace\/images\/.+\. Look at it/);
    // A line the host set past its balloon is named, and fixed alone with a size and fit of its own.
    reader.server.overflow(2);
    expect(text(await s.run({ action: "translate", image, language: "en", lines: [{ line: 1, to: "Hello" }, { line: 2, to: "Kaboom" }] })))
      .toContain("Line 2 (20 px) runs past its balloon or box: translate it again alone, shorter, with a smaller size, or with fit shrink.");
    const fixed = await s.run({ action: "translate", image, language: "en", lines: [{ line: 2, to: "Kaboom", size: 14, fit: "shrink" }] });
    expect(reader.server.letters.at(-1)!.lines).toEqual([{ line: 2, to: "Kaboom", size: 14, fit: "shrink" }]);
    expect(text(fixed)).not.toContain("runs past");
    // A line the host shrank under half its size to fit is named, for the agent to check it reads.
    reader.server.shrink(1);
    expect(text(await s.run({ action: "translate", image, language: "en", lines: [{ line: 1, to: "Hello there" }] })))
      .toContain("Line 1 (20 px) shrank under half its size to fit: check it reads, and translate it again shorter if not.");
    await expect(s.run({ action: "translate", image, language: "en", lines: [{ line: 2, to: "Kaboom", size: 2 }] })).rejects.toThrow(/size is 4 to 400 pixels/);
    expect(s.workstation.server.images).toEqual([]);
    // A host that let the scan go says so, and the agent reads again rather than lettering a guess.
    reader.server.forgetScans();
    await expect(s.run({ action: "translate", image, language: "en", lines: [{ line: 1, to: "Hello" }] })).rejects.toThrow(/no longer holds the reading.*Read it again/);
    await expect(s.run({ action: "translate", image, language: "en", lines: [{ line: 1, to: "Hello" }] })).rejects.toThrow(/Read .* first/);
  });
  it("reads a picture that isn't a comic: the host finds its lines, the thread's vision model reads each crop", async () => {
    const s = await setup();
    const image = "/workspace/uploads/landscape.png";
    const reader = await s.host("reader", undefined, undefined, undefined, undefined, true, true);
    s.models.setColumnTask(s.ada.id, "general", "image.translate", [reader.koharu!]);
    const crops: Uint8Array[][] = [];
    s.options.readLines = async (c: Uint8Array[]) => { crops.push(c); return { texts: ["出口", "Exit"], model: "Qwen3.5 4B on lunasa" }; };
    const out = (await s.run({ action: "read", image, as: "picture" })).content as { type: string; text?: string }[];
    expect(reader.server.readsAs).toEqual(["picture"]);
    expect(crops).toEqual([[new Uint8Array(png), new Uint8Array(png)]]);
    expect(out[0]!.text).toContain(`koharu on reader found them and Qwen3.5 4B on lunasa read them: 2 lines in ${image}`);
    expect(out[0]!.text).toContain('1. box 2,3 20×10: "出口"');
    expect(out[0]!.text).toContain('2. box 2,20 30×10: "Exit"');
    // With no model to read them, it stops and says where to set one; nothing else stands in.
    s.options.readLines = async () => { throw new NoModel("no model is set for Look at images"); };
    await expect(s.run({ action: "read", image, as: "picture" })).rejects.toThrow(/model with vision on the Look at images list/);
  });
  it("says which model a failed call reached and what it answered", async () => {
    const s = await setup();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { message: "bad size" } }, { status: 400 })));
    await expect(s.run({ action: "create", prompt: "A garden", tier: "fast" })).rejects.toThrow(/^Image create failed with openai\/gpt-image-1 \[invalid\]: .+/);
  });
  it("uses recipe defaults with no size, converts ratios, and refuses conflicting size and ratio", async () => {
    expect(ratioSize("16:9")).toEqual({ width: 1360, height: 768 });
    expect(() => ratioSize("0:1")).toThrow(/aspect ratio/);
    const s = await setup(); s.enable(false);
    await expect(s.run(create)).rejects.toThrow(/Images are off/);
    s.enable(true);
    await expect(s.run({ action: "create", prompt: "A garden", tier: "fast", size: { width: 1024, height: 1024 }, aspectRatio: "1:1" })).rejects.toThrow(/size or an aspect ratio/);
  });
});

it("stops creation and editing after a refusal until the next turn", async () => {
  const s = await setup();
  const fetch = vi.fn(async () => Response.json({ error: { code: "content_policy_violation" } }, { status: 400 }));
  vi.stubGlobal("fetch", fetch);
  const faux = fauxProvider({ provider: "faux", models: [{ id: "vision", input: ["text", "image"] }] });
  const call = fauxToolCall("image", { action: "create", prompt: "A garden", tier: "quality" });
  let seen: unknown[] = [];
  faux.setResponses([fauxAssistantMessage([call]), fauxAssistantMessage([fauxToolCall("image", { action: "create", prompt: "A garden, reworded", tier: "quality" })]),
    (ctx: { messages: unknown[] }) => { seen = ctx.messages; return fauxAssistantMessage("done"); },
    fauxAssistantMessage([call]), fauxAssistantMessage("done")]);
  const loader = new DefaultResourceLoader({ cwd: s.home, agentDir: s.home, noContextFiles: true, noSkills: true, noExtensions: true, noPromptTemplates: true,
    extensionFactories: [pi => pi.registerProvider(faux.provider), s.factory] });
  await loader.reload();
  const { session } = await createAgentSession({ cwd: s.home, agentDir: s.home, resourceLoader: loader, sessionManager: SessionManager.inMemory(s.home), noTools: "builtin" });
  try {
    await session.bindExtensions({}); await session.setModel(faux.getModel()); await session.prompt("Make a garden image.");
    const results = (seen as { role: string; content: { text?: string }[] }[]).filter(m => m.role === "toolResult").map(m => m.content[0]?.text);
    expect(results).toEqual(["Image generation was refused (image_refusal).", expect.stringContaining("stopped for this turn")]);
    expect(fetch).toHaveBeenCalledTimes(1);
    await session.prompt("Try once more.");
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { session.dispose(); }
});

it("keeps a content refusal as fixed metadata and stops before another endpoint", async () => {
  const s = await setup();
  s.models.setColumnTask(s.ada.id, "general", "image.create", [s.ref, s.workstation.ref]);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "content_policy_violation", message: "synthetic provider text" } }, { status: 400 })));
  const result = await s.run({ action: "create", prompt: "A garden", tier: "quality" });
  expect(result).toMatchObject({ isError: true, details: { imageRefusal: { code: "image_refusal", offeringId: s.ref.offeringId } } });
  expect(JSON.stringify(result)).not.toContain("synthetic provider text");
  const cleanup = await s.tool.execute("cleanup", { action: "clear_rejected" }, undefined, undefined, noUI);
  expect(cleanup.details).toHaveProperty("cleared");
  expect(s.workstation.server.images).toHaveLength(0);
  const next = s.models.nextImageModel(s.ctx(), "create", { imageTier: "quality" }, s.models.offering(s.ada.id, s.ref.offeringId)!.endpoint.id);
  expect(next?.ref).toEqual(s.workstation.ref);
  // With Free models only on, a model known to cost money is passed by: it would be refused.
  const sky = s.models.addEndpoint(s.ada, { name: "sky", kind: "cloud", baseUrl: "https://api.example.com/v1" });
  const paid = { offeringId: s.models.addModel(s.ada, sky.id, { modelId: "paid-art", image: true }).id };
  s.users.userDb(s.ada.id).prepare("UPDATE offerings SET found = json_set(found, '$.price', json('{\"input\":1,\"output\":1}')) WHERE id = ?").run(paid.offeringId);
  s.models.setColumnTask(s.ada.id, "general", "image.create", [s.ref, paid, s.workstation.ref]);
  s.models.setFreeOnly(s.ada.id, true);
  expect(s.models.nextImageModel(s.ctx(), "create", { imageTier: "quality" }, s.models.offering(s.ada.id, s.ref.offeringId)!.endpoint.id)?.ref).toEqual(s.workstation.ref);
  s.context({ localOnly: true, overrides: { "image.create": [s.workstation.ref] } });
  expect((await s.run({ action: "create", prompt: "A garden", tier: "quality" })).details).toHaveProperty("image");
});

it("Try follows named presets and tier rules, and never offers cloud in restricted contexts", async () => {
  const s = await setup();
  const ep = s.models.offering(s.ada.id, s.ref.offeringId)!.endpoint;
  const sameEndpoint = { offeringId: s.models.addModel(s.ada, ep.id, { modelId: "other-art", image: true }).id };
  s.models.setColumnTask(s.ada.id, "general", "image.create", [s.ref, sameEndpoint, s.workstation.ref, s.spare.ref]);
  s.models.setCapabilities(s.ada, s.workstation.ref.offeringId, { useFor: "fast" });
  const preset = s.models.addPreset(s.ada.id, { name: "Pictures", scope: "general" }, "general");
  s.context({ preset: preset.id });
  expect(s.models.nextImageModel(s.ctx({ preset: preset.id }), "create", { imageTier: "quality" }, ep.id)?.ref).toEqual(s.spare.ref);
  for (const restricted of [{ pool: "private" as const }, { localOnly: true }]) {
    s.models.setColumnTask(s.ada.id, "private", "image.create", [s.workstation.ref, s.spare.ref]);
    expect(s.models.nextImageModel(s.ctx(restricted), "create", { imageTier: "fast" }, s.workstation.ep.id)?.endpoint.kind).toBe("local");
    expect(s.models.nextImageModel(s.ctx(restricted), "create", { imageTier: "quality" }, s.spare.ep.id)).toBeUndefined();
  }
  expect(s.models.nextImageModel(s.ctx({ fallback: false }), "create", {}, ep.id)).toBeUndefined();
});

it("Try skips a maskless plan for masked edits", async () => {
  const s = await setup();
  const plan = s.models.addPlan(s.ada, { name: "plan", plan: "chatgpt", credential: { access: "fake-plan", refresh: "fake-refresh", expires: Date.now() + 3600000 } });
  const planRef = { offeringId: s.models.addModel(s.ada, plan.id, { modelId: "chatgpt-images", image: true, edit: true }).id };
  s.models.setColumnTask(s.ada.id, "general", "image.edit", [s.ref, planRef, s.workstation.ref]);
  const after = s.models.offering(s.ada.id, s.ref.offeringId)!.endpoint.id;
  expect(s.models.nextImageModel(s.ctx(), "edit", {}, after)?.ref).toEqual(planRef);
  expect(s.models.nextImageModel(s.ctx(), "edit", { imageMask: true }, after)?.ref).toEqual(s.workstation.ref);
  expect(s.heard).toEqual([]);
});

describe("image tool: what it offers (principle 8)", () => {
  it("offers clips, translation and LoRAs, with their fields and guidance, only while the thread's models can, and follows a change at the next turn", async () => {
    const s = await setup();
    let tool!: ToolDefinition;
    const starts: (() => void)[] = [];
    createImageExtension(s.options)({ on: (e: string, f: () => void) => { if (e === "before_agent_start") starts.push(f); }, registerTool: (t: ToolDefinition) => { tool = t; } } as unknown as ExtensionAPI);
    const offer = () => {
      const p = tool.parameters as { properties: Record<string, { enum?: string[]; description?: string }> };
      return { actions: p.properties.action!.enum!, fields: Object.keys(p.properties), guidance: (tool.promptGuidelines ?? []).join("\n"), description: tool.description };
    };
    // Pictures only: no clip or translation action, none of their fields, and their guidance only as a pointer once they come.
    let now = offer();
    expect(now.actions).toEqual(["create", "edit", "upscale", "reject", "pick", "clear_rejected"]);
    for (const field of ["video", "duration", "as", "lines", "loras"]) expect(now.fields).not.toContain(field);
    expect(now.guidance).not.toMatch(/clip|translate|LoRA/);
    expect(now.description).not.toMatch(/Video makes|Read gives/);
    expect(JSON.stringify(tool.parameters)).not.toMatch(/edit_video|upscale_video|For video/);
    // A Videos model, an Image translation pipeline and a LoRA: offered from the next turn, each with its skill named.
    await s.host("styles", undefined, undefined, undefined, ["l/pixel_art_v2.safetensors"]);
    const reader = await s.host("reader", undefined, undefined, undefined, undefined, true, true);
    s.models.setColumnTask(s.ada.id, "general", "video", [s.workstation.clip]);
    s.models.setColumnTask(s.ada.id, "general", "image.translate", [reader.koharu!]);
    for (const start of starts) start();
    now = offer();
    expect(now.actions).toEqual(["create", "edit", "read", "translate", "upscale", "reject", "pick", "clear_rejected", "video", "animate", "motion", "edit_video", "extend", "upscale_video"]);
    for (const field of ["video", "duration", "as", "lines", "loras"]) expect(now.fields).toContain(field);
    expect(now.guidance).toMatch(/Open the video skill/);
    expect(now.guidance).toMatch(/Open the image-translate skill/);
    expect(now.guidance).toMatch(/When they ask for a LoRA/);
    expect(now.description).toMatch(/Video makes a clip/);
    // Everything is still offered by the whole schema the tests and docs read.
    expect((imageParameters as unknown as { properties: { action: { enum: string[] } } }).properties.action.enum).toEqual(now.actions);
  });
});

describe("image tool: rejected attempts", () => {
  it("rejects attempts without a model call, picks one back as an image part, and clears the rest", async () => {
    const s = await setup(); s.context({ localOnly: true });
    const made = async () => ((await s.run({ action: "create", prompt: "A garden", tier: "fast" })).details as { image: { paths: string[] } }).image.paths[0]!;
    const a = await made(), b = await made();
    const rejected = await s.run({ action: "reject", images: [a, b] });
    expect(rejected.details).toEqual({ rejected: [a, b].map(p => p.replace("/images/", "/images/rejected/")) });
    expect(readdirSync(join(s.folder, "images", "rejected"))).toHaveLength(2);
    const picked = await s.run({ action: "pick", image: a });
    expect(picked.details).toEqual({ image: { type: "image", paths: [a], model: "", picked: true } });
    await expect(s.run({ action: "reject", images: [] })).rejects.toThrow(/reject needs images/);
    expect((await s.run({ action: "clear_rejected" })).content[0]).toMatchObject({ text: "Deleted 1 rejected image for good." });
    expect(readdirSync(join(s.folder, "images"))).toEqual([a.split("/").at(-1)]);
  });
});

describe("image tool: asking after a few rejects", () => {
  it("nudges the agent to ask the person on the eighth rejected attempt in a turn, and starts over next turn", async () => {
    const s = await setup(); s.context({ localOnly: true });
    let turn = () => {};
    let tool!: ToolDefinition;
    createImageExtension(s.options)({ on: (e: string, f: () => void) => { if (e === "agent_start") turn = f; }, registerTool: (t: ToolDefinition) => { tool = t; } } as unknown as ExtensionAPI);
    const call = (args: unknown) => tool.execute("c", args, undefined, undefined, noUI);
    const made = async () => ((await call({ action: "create", prompt: "A garden", tier: "fast" })).details as { image: { paths: string[] } }).image.paths[0]!;
    const texts = (r: { content: { type: string; text?: string }[] }) => r.content.map(c => c.text);
    turn();
    const seven = []; for (let i = 0; i < 7; i++) seven.push(await made());
    expect(texts(await call({ action: "reject", images: seven }))).not.toContain(ASK_INSTEAD);
    // One rejected again doesn't count twice.
    expect(texts(await call({ action: "reject", images: [seven[0]!] }))).not.toContain(ASK_INSTEAD);
    expect(texts(await call({ action: "reject", images: [await made()] }))).toContain(ASK_INSTEAD);
    turn();
    expect(texts(await call({ action: "reject", images: [await made()] }))).not.toContain(ASK_INSTEAD);
  });
});
