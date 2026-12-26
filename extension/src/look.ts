// Principles 1 and 2: eyes for a model that can't see. A thread's model with vision of its own looks at images itself;
// one without gets the look tool, which shows the images (or a clip's stills) to the thread's Look at images model
// (task `vision`) with the agent's question and hands back its words. The vision model sees only the images and the question,
// never the conversation, and the thread's own model keeps the work. The call goes through core/models with the
// thread's own CallContext, so a private or local-only thread's look stays local.
import type { Api, Model } from "@earendil-works/pi-ai";
import { resizeImage, type ExtensionAPI, type ExtensionContext, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { CloudModelForbidden, isRestricted, MAX_FRAMES, NoModel, replyFailure, type CallContext, type Models, type ThreadImages } from "@lyrica/core";
import { Type } from "typebox";
import { timedReply } from "./context.ts";
import { setToolsOff } from "./gate.ts";
import { modelRuntimeFor, piModelFor } from "./models.ts";

export interface LookTools {
  models: Models;
  /** The thread's CallContext as it is now; a subagent's says local-only when its parent's does. */
  call(): CallContext;
  threadId: string;
  files: Pick<ThreadImages, "read">;
  /** A clip's stills (ThreadFiles.frames). Without it, a clip can't be looked at. */
  frames?(path: string, count: number, signal?: AbortSignal): Promise<{ at: number; bytes: Buffer; type: string }[]>;
}

/** At most this many images, or clips, in one look. */
export const MAX_LOOK_FILES = 8;
/** Most tokens one image takes: llama.cpp scales a larger image down to this (measured: a 12 MP photo, 4,038). */
export const MAX_IMAGE_TOKENS = 4096;
const REPLY_TOKENS = 2048;

/** An image's width and height from its PNG, JPEG or WebP header, if it has one. */
export function imageSize(b: Uint8Array): { width: number; height: number } | undefined {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length >= 24 && v.getUint32(0) === 0x89504e47) return { width: v.getUint32(16), height: v.getUint32(20) };
  if (b.length >= 30 && v.getUint32(0) === 0x52494646 && v.getUint32(8) === 0x57454250) {
    const kind = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
    if (kind === "VP8X") return { width: 1 + (b[24]! | b[25]! << 8 | b[26]! << 16), height: 1 + (b[27]! | b[28]! << 8 | b[29]! << 16) };
    if (kind === "VP8 ") return { width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff };
    if (kind === "VP8L") { const n = v.getUint32(21, true); return { width: 1 + (n & 0x3fff), height: 1 + (n >> 14 & 0x3fff) }; }
    return undefined;
  }
  if (b[0] !== 0xff || b[1] !== 0xd8) return undefined;
  // A JPEG: walk its segments to the frame header (SOF0-15, not DHT, JPG or DAC).
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return undefined;
    const marker = b[i + 1]!;
    if (marker === 0xff) { i++; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: v.getUint16(i + 7), height: v.getUint16(i + 5) };
    i += 2 + v.getUint16(i + 2);
  }
  return undefined;
}

/**
 * About what an image takes of the vision model's context: one token per 32 x 32 pixels (measured on Qwen3.5: a
 * 512 x 512 image 279 tokens with its prompt, a 1080p screenshot 2,063), at most MAX_IMAGE_TOKENS, which is also
 * the guess for one whose size can't be read. A look's images, question and a reply's room are the call's
 * Need.tokens, so a vision model whose context window can't hold them is passed over for the next.
 */
export function imageTokens(bytes: Uint8Array): number {
  const size = imageSize(bytes);
  return size ? Math.min(MAX_IMAGE_TOKENS, Math.max(64, Math.ceil(size.width * size.height / 1024))) : MAX_IMAGE_TOKENS;
}
/**
 * An image as look sends it: within 2,000 x 2,000 pixels and 4.5 MB of base64, as Pi's `read` sends one (Pi's
 * resizeImage defaults), so eight originals of up to 20 MB each fit under the model host's 64 MiB and a cloud
 * model's per-image limit. A vision model sees no more detail than that anyway (MAX_IMAGE_TOKENS).
 */
/** Pi's resizeImage's most base64 bytes for one image (pi-coding-agent utils/image-resize-core.js). */
const LOOK_IMAGE_BYTES = 4.5 * 1024 * 1024;
export async function fitImage(bytes: Uint8Array, mimeType: string, name: string): Promise<{ data: string; mimeType: string }> {
  const r = await resizeImage(bytes, mimeType);
  if (r) return { data: r.data, mimeType: r.mimeType };
  // One it can't decode goes as it is while it is small enough; the vision model may still read it.
  const data = Buffer.from(bytes).toString("base64");
  if (data.length > LOOK_IMAGE_BYTES) throw new Error(`${name} couldn't be made small enough to send.`);
  return { data, mimeType };
}

/** A clip's stills when the call gives no number. */
export const DEFAULT_FRAMES = 8;
const VIDEO = /\.(mp4|webm|mov|mkv|m4v|avi)$/i;

const SYSTEM = [
  "You are the eyes of an assistant who can't see images. You get images, or stills from a video in order with the second each comes from, and the assistant's question.",
  "Answer only from what is visible: describe what matters for the question, read any text exactly as written, and give counts, colours, positions and changes between stills where they help.",
  "Say plainly when something can't be made out. Never guess at what isn't shown. Reply in plain text.",
].join(" ");

type VisionContent = ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];

/**
 * One call to the thread's Look at images model (task `vision`) through core/models, with the thread's own
 * CallContext: a local-only thread's never reaches a cloud model. Answers its reply and the model's label.
 */
async function askVision(o: Pick<LookTools, "models" | "call" | "threadId">, systemPrompt: string, content: VisionContent, tokens: number, signal?: AbortSignal) {
  const call = o.call();
  const runtime = await modelRuntimeFor(o.models, call);
  let label = "";
  const images = content.filter((c) => c.type === "image").length;
  const reply = await o.models.callWithFallback("vision", call, { tokens }, async (resolution) => {
    signal?.throwIfAborted();
    if (resolution.endpoint.kind === "cloud" && isRestricted(o.call())) throw new CloudModelForbidden("This thread uses local models only.");
    const { model } = piModelFor(runtime, o.models, "vision", call, resolution);
    o.models.recordCall(call.userId, { pool: call.pool, threadId: o.threadId, task: "vision", resolution, images });
    const { reply: r, pace } = await timedReply(runtime.streamSimple(model, {
      systemPrompt,
      messages: [{ role: "user", content, timestamp: Date.now() }],
    }, { signal }), model.contextWindow);
    if (r.stopReason === "error") throw replyFailure(r.errorMessage ?? "the vision model failed");
    if (r.stopReason === "aborted") throw new Error("The look was stopped.");
    if (pace) o.models.recordPace(call.userId, o.threadId, pace, "vision", call.pool);
    label = resolution.label;
    return r;
  });
  return { reply, label };
}

const READ_LINE = [
  "You read one line of text cut from a picture: a sign, a document, a label or a photo.",
  "Reply with exactly the text it shows, in its own script and language, on one line, with nothing else: no quotes, no translation, no comment.",
  "If no text can be made out, reply with nothing.",
].join(" ");

/**
 * Reads each of a picture's lines from its crop with the thread's vision model, one crop a call, in order: the
 * picture route of the image tool's read (docs/briefs/headless-koharu.md, section 4). A crop the model reads as
 * nothing is "". Answers the texts and the model's label.
 */
export async function readLines(o: Pick<LookTools, "models" | "call" | "threadId">, crops: Uint8Array[], signal?: AbortSignal): Promise<{ texts: string[]; model: string }> {
  const texts: string[] = [];
  let model = "";
  for (const crop of crops) {
    signal?.throwIfAborted();
    const fit = await fitImage(crop, "image/png", "A line's crop");
    const { reply, label } = await askVision(o, READ_LINE, [{ type: "image", ...fit }], imageTokens(crop) + 256 + Math.ceil(READ_LINE.length / 4), signal);
    texts.push(reply.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("").replace(/\s+/g, " ").trim());
    model = label;
  }
  return { texts, model };
}

/** Whether a model takes images itself: then it looks with its own eyes and isn't offered the look tool. */
export const sees = (model: Model<Api> | undefined) => !!model?.input.includes("image");

/** Told to the agent when an image comes back from a tool and the look tool is there for it. */
export const USE_LOOK = "You can't see this image: your model has no vision. Don't describe it from this result. Call look with recent set (or its path) and what you need to know.";

export function createLookExtension(o: LookTools): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    // Offered only while the thread's model can't see: one that can uses its own vision.
    const gate = (ctx: ExtensionContext) => setToolsOff(pi, ctx, "look", sees(ctx.model) ? ["look"] : []);
    pi.on("session_start", (_e, ctx) => { gate(ctx); });
    pi.on("model_select", (_e, ctx) => { gate(ctx); });
    pi.on("before_agent_start", (_e, ctx) => { gate(ctx); });
    // The images of the latest tool result that held any (a browse screenshot, an image the agent made), for `recent`: a
    // screenshot has no path. In memory only, for this session.
    let recent: { images: { data: string; mimeType: string }[] } | undefined;
    pi.on("tool_result", (event) => {
      if (event.toolName === "look") return;
      const images = event.content.filter((c) => c.type === "image") as { data: string; mimeType: string }[];
      if (images.length) recent = { images: images.map((c) => ({ data: c.data, mimeType: c.mimeType })) };
    });
    pi.registerTool({
      name: "look", label: "Look",
      description: `Look at images or videos your model can't see: the thread's vision model answers your question about them in words. Paths are workspace images (PNG, JPEG or WebP) or clips (MP4, WebM, MOV), at most ${MAX_LOOK_FILES} at once; a clip is shown as stills spread over its length. recent adds the images of the latest tool result that held any, such as a browse screenshot.`,
      promptSnippet: "see images and videos through the thread's vision model",
      promptGuidelines: [
        "Use look whenever you need to know what an image or video shows (one the user sent, a screenshot, a result you made): ask exactly what you need, such as \"describe this photo\", \"read all the text\" or \"what changes between these two\".",
        "Say what look reported as what you were told it shows; ask again with a sharper question rather than guessing at detail it didn't give.",
      ],
      annotations: { readOnlyHint: true },
      parameters: Type.Object({
        paths: Type.Optional(Type.Array(Type.String(), { description: `The images or clips, at most ${MAX_LOOK_FILES}.`, maxItems: MAX_LOOK_FILES })),
        recent: Type.Optional(Type.Boolean({ description: "Also the images in the latest tool result that held any, such as a browse screenshot." })),
        question: Type.String({ description: "What you need to know about them." }),
        frames: Type.Optional(Type.Integer({ description: `Stills per clip, 1 to ${MAX_FRAMES}; ${DEFAULT_FRAMES} if left out.` })),
      }),
      async execute(_id, p, signal) {
        const paths = [...new Set(p.paths ?? [])];
        if (paths.length > MAX_LOOK_FILES) throw new Error(`Give at most ${MAX_LOOK_FILES} paths.`);
        if (p.recent && !recent) throw new Error("No tool result has held an image yet: give paths.");
        if (!paths.length && !p.recent) throw new Error("Give paths, or set recent.");
        if (!p.question.trim()) throw new Error("Say what you need to know about them.");
        const frames = Math.max(1, Math.min(MAX_FRAMES, p.frames ?? DEFAULT_FRAMES));
        // Each file's images, with a line naming it; a clip's stills say the second each comes from.
        const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [{ type: "text", text: p.question.trim() }];
        let images = 0, tokens = REPLY_TOKENS;
        if (p.recent && recent) {
          content.push({ type: "text", text: "From the latest tool result:" });
          for (const image of recent.images) {
            const fit = await fitImage(Buffer.from(image.data, "base64"), image.mimeType, "An image of the latest tool result");
            content.push({ type: "image", ...fit }); images++; tokens += imageTokens(Buffer.from(fit.data, "base64"));
          }
        }
        for (const path of paths) {
          if (VIDEO.test(path)) {
            if (!o.frames) throw new Error("Videos can't be looked at here.");
            const stills = await o.frames(path, frames, signal);
            content.push({ type: "text", text: `Video ${path}, ${stills.length} still${stills.length > 1 ? "s" : ""}:` });
            for (const s of stills) {
              const fit = await fitImage(s.bytes, s.type, `A still of ${path}`);
              content.push({ type: "text", text: `At ${s.at} s:` }, { type: "image", ...fit });
              images++; tokens += imageTokens(Buffer.from(fit.data, "base64"));
            }
          } else {
            const read = await o.files.read(path);
            const fit = await fitImage(read.input.bytes, read.input.type, path);
            content.push({ type: "text", text: `Image ${path}:` }, { type: "image", ...fit });
            images++; tokens += imageTokens(Buffer.from(fit.data, "base64"));
          }
        }
        for (const c of content) if (c.type === "text") tokens += Math.ceil(c.text.length / 4);
        tokens += Math.ceil(SYSTEM.length / 4);
        const asked = await askVision(o, SYSTEM, content, tokens, signal).catch((err: unknown) => {
          // Too many images for every vision model's context window: say so in the agent's terms, not the router's.
          if (err instanceof NoModel && /context window/.test(err.message))
            throw new Error(`These ${images} images need about ${tokens} tokens, more than the vision model's context window holds: give fewer images, clips or frames (${err.message}).`);
          throw err;
        });
        const { reply, label } = asked;
        const text = reply.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("").trim();
        if (!text) throw new Error(`${label} gave no answer. Ask again, or tell them you couldn't look.`);
        return { content: [{ type: "text" as const, text: `${label} sees:\n\n${text}` }], details: { model: label, images } };
      },
    });
  };
}
