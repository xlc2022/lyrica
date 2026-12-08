// Principles 1, 2 and 8: one image tool, which also makes clips, routed through the thread's own models.
import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { CloudModelForbidden, HostRefused, ratioSize, isRestricted, NoModel, loraName, MAX_LORAS, modelName, type AppliedLora, type CallContext, type LoraAsk, type ImageRequest, type JobProgress, type Models, type Resolution,
  type ThreadImages, type VideoRequest, type VideoUpscaleRequest, LONGEST_VIDEO_SECONDS, MAX_INPUT_IMAGE_BYTES, boxMask, changedOutside, crop, encodePng, CROP_MARGIN, MASK_REACH, paste, pngPixels, eraseLettering, type Box, type GeneratedImage, type ImageInput, MAX_IMAGE_COUNT, MAX_SEED, MAX_UPSCALE_SEED, COLOR_MATCH, JOB_SETTINGS, type JobSettings, imageTask, type Task, TRANSLATE_LINES, type TranslateLine } from "@lyrica/core";
import { Type, type Static } from "typebox";
import { StringEnum } from "./string-enum.ts";
import { fitImage } from "./look.ts";

/** `picked`: her pick among attempts made earlier, shown again last; its model is the earlier part's, so empty here. */
export interface ImagePart { type: "image"; paths: string[]; model: string; tier?: "fast" | "quality"; picked?: true }
/** A clip she made; its poster is the clip's thumbnail. */
export interface VideoPart { type: "video"; path: string; model: string; width: number; height: number; duration: number; audio: boolean }
export interface ImageTools {
  models: Models;
  call(): CallContext;
  threadId: string;
  files: ThreadImages;
  enabled(): boolean;
  /**
   * Runs a clip in the background (lyricad's clip jobs), under its call's ID: the call returns at once and the
   * thread hears of the clip when it is made, and of its progress while it is. Without it a clip is made within the call.
   */
  background?(make: (signal: AbortSignal, onProgress: (p: JobProgress) => void) => Promise<ClipMade>, toolCallId: string): void;
}

/** A clip made in the background: what she is told, the part the chat shows, and the call's arguments, shown with it. */
export interface ClipMade { text: string; video: VideoPart; args?: unknown }

const SETTING = "For create, edit, video, animate and motion:";
const ASKED = " Only when they ask for it; omit for the model's own. Only model hosts take it.";
const path = (description: string) => Type.Optional(Type.String({ description }));
/**
 * One object with `action` and optional fields, checked per action in
 * `executeImage`. A top-level union has no `"type": "object"`: LM Studio
 * refuses such a tool, and smaller models' chat templates show it no fields.
 */
export const imageParameters = Type.Object({
  action: StringEnum(["create", "edit", "translate", "upscale", "reject", "pick", "clear_rejected", "video", "animate", "motion", "edit_video", "extend", "upscale_video"] as const),
  prompt: videoPrompt(),
  tier: Type.Optional(StringEnum(["fast", "quality"] as const, { description: "For create: fast (the default), or quality when the image matters: a finished picture, a portrait, something to keep." })),
  model: modelParameter(),
  host: hostParameter(),
  loras: loraParameter(),
  image: path("For edit, translate, upscale, pick, animate and motion: the image's path (animate's first frame; motion's subject, who moves)."),
  video: path("For motion: the driving clip's path, an MP4 whose person makes the moves. For edit_video: the clip to change. For extend: the clip to make longer. For upscale_video: the clip to upscale."),
  images: Type.Optional(Type.Array(Type.String(), { maxItems: 16, description: "For reject: the attempts to set aside." })),
  instruction: Type.Optional(Type.String({ description: "For edit: the change, and what stays the same. The edited image is image 1; references are image 2 and on. For edit_video: one English sentence, the change first, then what stays the same." })),
  lines: Type.Optional(Type.Array(Type.Object({
    from: Type.String(), to: Type.String(),
    box: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }), { minItems: 4, maxItems: 4, description: "One bubble or caption's box in the picture's own pixels: left, top, right, bottom, inside its outline and around all its text. With boxes, each entry is one bubble (from: all its text in reading order), cleared and then lettered level in English, and nothing outside it changes." })),
    art: Type.Optional(Type.Boolean({ description: "With box: true when the text sits on artwork rather than a bubble or caption's plain paper; the model takes it out first instead of it being cleared." })),
  }), { maxItems: 128, description: "For translate: every line of text in the picture exactly as written (from) and your translation of it (to), one pair per line as it sits in the picture. Numbers, URLs and brand names stay as they are. Give every line a box, or none." })),
  mask: path("For edit and translate: a mask image's path, white where it may change."),
  replace: Type.Optional(Type.Boolean({ description: "For a masked edit: true when what's under the mask becomes something new; omit when it changes what's there." })),
  references: Type.Optional(Type.Array(Type.String(), { maxItems: 16, description: "For create and edit: reference images' paths." })),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_IMAGE_COUNT, description: "For create and edit: how many images. An OpenAI-compatible endpoint makes at most 10." })),
  size: Type.Optional(Type.Object({ width: Type.Integer(), height: Type.Integer() }, { description: "For create and video: exact pixels." })),
  aspectRatio: Type.Optional(Type.String({ description: "For create and video: width:height (16:9); omit for recipe defaults." })),
  duration: videoDuration(),
  steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 150, description: `${SETTING} sampling steps.${ASKED}` })),
  cfg: Type.Optional(Type.Number({ minimum: 0, maximum: 30, description: `${SETTING} CFG (guidance scale).${ASKED} A model without CFG ignores it.` })),
  seed: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_SEED, description: `For create, edit, translate, video, animate and motion: the seed, to remake or vary an earlier result (its seed is in that call's result); omit for a random one. Only model hosts take it. For upscale and upscale_video too, up to ${MAX_UPSCALE_SEED}.` })),
  sampler: Type.Optional(Type.String({ description: `${SETTING} a ComfyUI sampler name (euler, res_multistep, dpmpp_2m…).${ASKED}` })),
  scheduler: Type.Optional(Type.String({ description: `${SETTING} a ComfyUI scheduler name (simple, beta, karras…).${ASKED}` })),
  shift: Type.Optional(Type.Number({ minimum: 0, maximum: 20, description: `${SETTING} the model sampling shift, for flow models.${ASKED}` })),
  guidance: Type.Optional(Type.Number({ minimum: 0, maximum: 30, description: `${SETTING} distilled guidance, for FLUX-style models.${ASKED}` })),
  negativePrompt: Type.Optional(Type.String({ maxLength: 4096, description: `${SETTING} what to keep out of the picture, only when they ask to avoid something; most models ignore it at CFG 1. Only model hosts take it.` })),
  colorMatch: Type.Optional(StringEnum(COLOR_MATCH, { description: "For upscale and upscale_video: how the result's colours are matched to the original; omit for the model's own." })),
  scale: Type.Optional(Type.Number({ minimum: 1, maximum: 4, description: "For upscale and upscale_video: the factor." })),
  maxSize: Type.Optional(Type.Integer({ minimum: 256, maximum: 8192, description: "For upscale and upscale_video: the longest side's limit." })),
});
export type ImageArgs = Static<typeof imageParameters>;

/**
 * `prompt`, saying whether the thread's first Videos model renders sound: one that does voices what the prompt
 * quotes, and makes up speech-like sounds for talking it isn't given words for.
 */
export function videoPrompt(model?: { name: string; sound: boolean }) {
  const sound = !model ? " A video model may render sound with the picture; if it does, quote any speech word for word in its language (She says in Mandarin: \"…\"), or the talking comes out as made-up sounds."
    : model.sound ? ` ${model.name} renders sound with the picture: describe the sounds, and quote any speech word for word in its language (She says in Mandarin: "…"), or the talking comes out as made-up sounds.`
    : ` ${model.name} makes no sound.`;
  return Type.Optional(Type.String({ description: `For create: what to draw, as one detailed paragraph. For video and animate: what happens in the clip. For motion: the scene, light and look; the clip gives the moves. For extend: what happens next.${sound}` }));
}

type ImageModel = ReturnType<Models["imageModels"]>[number];

/** A model's line in the tool's description: what it does here, and how many references it takes. */
const modelLine = (m: ImageModel) => `${m.name} (${m.actions.join(", ")}${m.actions.includes("upscale") && m.actions.length === 1 ? ""
  : m.references === undefined ? "" : m.references ? `; up to ${m.references} references` : "; no references"}${m.hosts.length > 1 ? `; on ${m.hosts.join(", ")}` : ""})`;

/**
 * `model`, naming the models on her Images lists when they are known, so she never guesses a name, and
 * then the hosts' models off the lists, which answer only when they ask for one by name: without them a
 * name such as "Max Realism" reads as a style rather than a model.
 */
export function modelParameter(models: readonly ImageModel[] = [], unlisted: readonly string[] = []) {
  const known = (models.length ? ` The image models here: ${models.slice(0, 20).map(modelLine).join(", ")}${models.length > 20 ? ", …" : ""}.` : "")
    + (unlisted.length ? ` Also here, only when they name one: ${unlisted.slice(0, 20).join(", ")}${unlisted.length > 20 ? ", …" : ""}.` : "");
  return Type.Optional(Type.String({ description: `For create, edit, translate, upscale and upscale_video: an image model they asked for by name; it is tried first, then the usual models. Omit it otherwise: the usual models pick one that can take the call.${known}` }));
}

/** `host`, naming the hosts her image models are on when they are known, so a model on several runs on the one they chose. */
export function hostParameter(hosts: readonly string[] = []) {
  const known = hosts.length ? ` The hosts here: ${hosts.slice(0, 20).join(", ")}${hosts.length > 20 ? ", …" : ""}.` : "";
  return Type.Optional(Type.String({ description: `For every action that makes or upscales: the host they asked for by name ("on Mystria"), for a model on several hosts or any model there; its models are tried first, then the usual models. Omit it otherwise.${known}` }));
}

/** `loras`, naming the LoRAs her models take when they are known. */
export function loraParameter(names: readonly string[] = []) {
  const known = names.length ? ` The LoRAs here: ${names.slice(0, 40).join(", ")}${names.length > 40 ? ", …" : ""}.` : "";
  return Type.Optional(Type.Array(Type.Object({
    name: Type.String({ description: "The LoRA's name, as they said it." }),
    strength: Type.Number({ minimum: -4, maximum: 4, description: "1 is full strength; the number they gave, else 1." }),
  }), { maxItems: MAX_LORAS, description: `For create, edit, video and animate: LoRAs they asked for by name, each at a strength; only a model that takes them all makes it.${known}` }));
}

/** `duration`, saying the thread's first Videos model's longest when it is known. */
export function videoDuration(model?: { name: string; longestSeconds?: number; extend: boolean }) {
  const longest = model?.longestSeconds ?? LONGEST_VIDEO_SECONDS;
  const most = model?.longestSeconds ? ` ${model.name} makes up to ${longest} s${model.extend ? ", joining clips into one past a clip's length" : ""}.` : "";
  return Type.Optional(Type.Number({ minimum: 1, maximum: longest, description: `For video and animate: seconds, the whole length they asked for; omit for the model's default.${most} For extend: the seconds to add. For motion and edit_video, leave it out: the host uses the clip's own length, up to the model's longest.` }));
}

const NEEDS = { create: ["prompt"], edit: ["image", "instruction"], translate: ["image", "lines"], upscale: ["image"], reject: ["images"], pick: ["image"], clear_rejected: [], video: ["prompt"], animate: ["image", "prompt"], motion: ["image", "video", "prompt"], edit_video: ["video", "instruction"], extend: ["video", "prompt"], upscale_video: ["video"] } as const;

/** The files each action reads; any other file it is given is refused, not ignored, so a model doesn't take one clip for another. */
const FILES = { create: ["references"], edit: ["image", "mask", "references"], translate: ["image", "mask"], upscale: ["image"], reject: ["images"], pick: ["image"], clear_rejected: [], video: [], animate: ["image"], motion: ["image", "video"], edit_video: ["video"], extend: ["video"], upscale_video: ["video"] } as const;
const FILE_USE = { image: "edit, translate, upscale and pick take an image, and animate starts a clip from one", video: "extend makes a clip longer, motion copies a clip's moves, edit_video changes a clip and upscale_video upscales a clip", mask: "edit and translate take a mask", images: "reject takes images", references: "create and edit take references" } as const;

/** An upscale's colour matching and seed, in place of its model's. */
const upscaleSettings = (p: ImageArgs) => ({ ...(p.colorMatch === undefined ? {} : { colorMatch: p.colorMatch }), ...(p.seed === undefined ? {} : { seed: p.seed }) });

/** The settings a call sets, replacing its model's for this job. */
const sampling = (p: ImageArgs): JobSettings => Object.fromEntries(JOB_SETTINGS.filter((k) => given(p[k])).map((k) => [k, p[k]]));

/**
 * The settings a call set, said after the model it was made with; never the negative prompt's words. Those the host
 * says its workflow takes no input for (`unused`, a shift on SDXL) are left out: the image wasn't made with them.
 */
const samplingUsed = (p: ImageArgs, unused: string[] = []) => {
  const took = (k: "steps" | "cfg" | "sampler" | "scheduler" | "shift" | "guidance") => given(p[k]) && !unused.includes(k);
  const set = [...took("steps") ? [`${p.steps} steps`] : [], ...took("cfg") ? [`CFG ${p.cfg}`] : [],
    ...took("sampler") || took("scheduler") ? [[took("sampler") ? p.sampler : undefined, took("scheduler") ? p.scheduler : undefined].filter(given).join("/")] : [],
    ...took("shift") ? [`shift ${p.shift}`] : [], ...took("guidance") ? [`guidance ${p.guidance}`] : [],
    ...given(p.negativePrompt) ? ["a negative prompt"] : []];
  return set.length ? ` at ${set.join(", ")}` : "";
};

/** The settings a call set that the host's workflow takes no input for, said so she doesn't keep tuning them. */
const unusedSaid = (unused: string[] | undefined) => {
  if (!unused?.length) return "";
  const words = unused.map(k => k === "cfg" ? "CFG" : k);
  const list = words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0];
  return ` This model takes no ${list}, so ${words.length > 1 ? "they were" : "it was"} left out.`;
};

/** The seeds a host answered with, so she can remake or vary a result. */
const seedsOf = (seeds: (number | undefined)[]) => {
  const known = [...new Set(seeds.filter((s): s is number => s !== undefined))];
  return known.length ? ` ${known.length === 1 ? "Seed" : "Seeds"} ${known.join(", ")}.` : "";
};

/** Whether a field was given: an empty string or list, which smaller models send for fields they don't use, wasn't. */
const given = (v: unknown) => v !== undefined && v !== "" && !(Array.isArray(v) && !v.length);

/** The fields an action needs, named in the error a model reads. */
function needs(p: ImageArgs): void {
  const missing = NEEDS[p.action].filter(k => !given(p[k]));
  if (missing.length) throw new Error(`${p.action} needs ${missing.join(" and ")}: ${NEEDS[p.action].join(", ")} ${NEEDS[p.action].length === 1 ? "is" : "are"} required, the rest optional.`);
  const extra = (Object.keys(FILE_USE) as (keyof typeof FILE_USE)[]).filter(k => given(p[k]) && !(FILES[p.action] as readonly string[]).includes(k));
  if (extra.length) throw new Error(`${p.action} doesn't take ${extra.join(" or ")}: ${extra.map(k => FILE_USE[k]).join("; ")}.`);
}

/** A cloud model's size for an aspect ratio (core/models); a host keeps its recipe's area instead. */
export { ratioSize } from "@lyrica/core";

/** Rejected attempts in one turn after which she asks the person rather than trying again. */
export const REJECTS_BEFORE_ASKING = 8;
/** Added to a reject's answer once a turn reaches REJECTS_BEFORE_ASKING; a nudge, not a block. */
export const ASK_INSTEAD = `That's ${REJECTS_BEFORE_ASKING} or more rejected attempts this turn. Stop retrying: pick the closest attempt and ask them what to change.`;

/** What a refused call answers with; Resend and Try in the message still work. */
export const REFUSED_THIS_TURN = "An image was refused earlier in this reply, so no more image calls run in this turn. Tell them what was refused and why.";

export function createImageExtension(o: ImageTools): ExtensionFactory {
  return pi => {
    // A refusal ends image calls for the rest of the agent run (her turn): a reworded prompt would
    // spend more of a plan on what was just declined.
    let refused = false;
    // Attempts rejected this turn, each once: past a few, retrying is less use than asking (ASK_INSTEAD).
    const rejects = new Set<string>();
    pi.on("agent_start", () => { refused = false; rejects.clear(); });
    pi.registerTool({
      name: "image", label: "Image", description: "Create, edit or upscale images from workspace paths; results go to images/ (shared/images/ in a project chat). Translate redraws the text in a picture in another language from lines you give. Reject sets attempts aside in images/rejected/; pick shows the one you keep last; clear_rejected deletes the rejected ones for good. Video makes a clip from a prompt, animate one from an image, motion one of an image's subject moving as the person in a clip moves, edit_video changes a clip as an instruction says, extend makes a clip longer, and upscale_video makes a clip sharper and larger; clips go to videos/ (shared/videos/), are made in the background, and you are told here when one is ready.",
      promptSnippet: "create, edit or upscale images, and make and upscale short clips",
      promptGuidelines: ["Write prompts from the conversation; inspect results and retry if needed.",
        "Before retrying, reject the attempts that miss; the chat folds them away. If an earlier attempt is best, pick it.",
        "Use clear_rejected only when they ask to delete this thread's rejected images.",
        "Draw exact layouts and diagrams as HTML, SVG or Mermaid.",
        "For create, describe the subject and what it does, then setting, light, framing and medium (photo, painting, sketch); keep to what they asked, and ask for text in the image only when they want it, quoted.",
        "For an edit, look at the image first; name the one change plainly, say what goes, and say what stays (faces, body, pose, framing, light).",
        "Make one big change per edit: for a new setting and a new outfit, edit twice, each from the last result. With a mask, say what replaces what is under it.",
        "To change an image (theirs or one you made), use edit with it as image, even when you also pass references; create makes a new picture from a prompt.",
        "To put the text in a picture into another language, use translate, never edit: read every line yourself first, translate each, pass them as lines, then read the result back against your translation and say plainly which lines came out wrong. For speech bubbles, comics or vertical text, give each bubble or block a box (the translate-image skill says how).",
        "Set model only when they name an image model, to that name; never guess one. Set host only when they name where it runs. When the result says a model was passed over, tell them which model made it and why.",
        "When they ask for a LoRA, set loras with its name and the strength they said (1 if they gave none); say which model it went with. If it isn't found, tell them, with the LoRAs there are.",
        "With a mask, set replace when the masked thing becomes something else (a painting into a mirror), and then write the instruction as the finished scene (a round mirror on a warm beige wall); leave it off to recolour or reshape what's there, which keeps the rest of it.",
        "Don't pass the image being edited as a reference too.",
        "For a person from reference photos, say \"the person from the reference images\", not an image number; ask for one new angle per edit, or several views as one wide create. For an exact garment, pass its photo as a reference. Word a change of build strongly. For a relative, pass no photo: describe the traits they share and how they differ.",
        "Check faces, hands and limbs in a result against the source; reject one that gets them wrong.",
        "Make a clip only when they ask for one: it holds the model host's GPU for minutes. It is made in the background: say it's on its way and end your reply; you'll be told when it's ready. For video and animate, write the prompt as a detailed shot even when they gave a few words: the subject and what it does, how things move, the camera's move and lens, the light and the mood, in one paragraph of about 80 to 120 words; for animate, say what moves and what stays. For a video longer than one clip with a person in it, first make a still of them with create, then animate it: the still keeps their face across the clips, which a prompt alone doesn't.",
        "For a long video, give the whole length as duration: the host joins clips into one. To make an existing clip longer, use extend with its path, the seconds to add and a prompt for what happens next.",
        "Use upscale_video only when they ask for a sharper or larger clip: it holds the model host's GPU for longer than making the clip did. Upscale a clip once it is final, after any extend.",
        "Use motion when they want someone to move as a given clip shows (a dance, a gesture), or when a clip of a person from a prompt alone would move badly: make a plain clip of someone doing the moves first (video), then motion with it. For motion, the prompt says the scene, light and look; the moves come from the clip. Don't measure the clip first: leave duration out and the host takes its length.",
        "Use edit_video when they want a clip changed but its motion, timing and camera kept (night instead of day, a red coat, snow falling, a different style): pass the clip as video and write the instruction as one English sentence, the change first, then what stays (identity, pose, motion, clothing, framing, light, background), never asking to keep what changes. One change per edit; for two, edit the result again."],
      parameters: videoModelParameters(o),
      async execute(id, p, signal, update) {
        if (refused) throw new Error(REFUSED_THIS_TURN);
        // How far a model host has got, for the chat's placeholder (docs/ux.md, "An image the agent made").
        const onProgress = update && ((progress: JobProgress) => update({ content: [], details: { progress } } as never));
        const result = await executeImage(o, id, p, signal, onProgress);
        if ("imageRefusal" in result.details) refused = true;
        if ("rejected" in result.details) for (const path of result.details.rejected ?? []) rejects.add(path);
        if ("rejected" in result.details && rejects.size >= REJECTS_BEFORE_ASKING) {
          return { ...result, content: [...result.content, { type: "text" as const, text: ASK_INSTEAD }] };
        }
        return result;
      },
    });
  };
}

const isVideo = (a: string): a is "video" | "animate" | "motion" | "edit_video" | "extend" | "upscale_video" => ["video", "animate", "motion", "edit_video", "extend", "upscale_video"].includes(a);

/**
 * The tool's fields, its duration saying the thread's Videos model's longest, its model the image models on her
 * lists and its loras the LoRAs her models take; the static schema if those can't be read.
 */
function videoModelParameters(o: ImageTools) {
  let model, names: string[], images: ImageModel[], unlisted: string[];
  try {
    const call = o.call();
    model = o.models.firstVideoModel(call);
    names = [...new Set((["image.fast", "image.create", "image.edit", "video"] as const).flatMap(t => o.models.loraModels(call, t, []).names))].sort();
    images = o.models.imageModels(call);
    unlisted = o.models.unlistedImageModels(call);
  } catch { return imageParameters; }
  return model || names.length || images.length || unlisted.length ? Type.Object({ ...imageParameters.properties, ...(model ? { prompt: videoPrompt(model), duration: videoDuration(model) } : {}),
    ...(images.length || unlisted.length ? { model: modelParameter(images, unlisted), host: hostParameter([...new Set(images.flatMap(m => m.hosts))]) } : {}), ...(names.length ? { loras: loraParameter(names) } : {}) }) : imageParameters;
}

/**
 * The models that take every LoRA a call names, tried first; an error she reads, with the LoRAs there are,
 * when none does. Nothing when the call names none.
 */
function loraModels(o: ImageTools, call: CallContext, action: string, asks: LoraAsk[] | undefined, tier?: "fast" | "quality"): string[] {
  if (!asks?.length) return [];
  if (action === "upscale" || action === "motion" || action === "edit_video" || action === "extend" || action === "upscale_video") throw new Error(`${action} takes no LoRAs: create, edit, video and animate do.`);
  const task = action === "create" ? tier === "quality" ? "image.create" as const : "image.fast" as const : action === "edit" ? "image.edit" as const : "video" as const;
  const found = o.models.loraModels(call, task, asks);
  if (found.ids.length) return found.ids;
  const known = found.names.length ? `The LoRAs here: ${found.names.join(", ")}.` : "No model here takes LoRAs.";
  throw new Error(`No ${task === "video" ? "video" : "image"} model here takes ${asks.map(a => `"${a.name}"`).join(" and ")}${asks.length > 1 ? " together" : ""}. ${known}`);
}

/**
 * A named model the call can't use stops it: one that exists but can't do the action says why, rather than
 * a variant with a longer name answering in its place; a name that matches nothing lists the ones that can.
 */
function notNamed(model: string, action: string, named: { names: string[]; unable?: string }): Error {
  const others = named.names.length ? ` The ones that can ${action}: ${named.names.join(", ")}.` : "";
  if (named.unable) return new Error(`${model} can't ${action} here: ${named.unable}.${others} Tell them, or leave model out.`);
  return new Error(`No image model here is called "${model}"${named.names.length ? `; the ones that can ${action}: ${named.names.join(", ")}` : ""}. Leave model out unless they name one.`);
}

/** The lists a host's models are taken from for an action, the call's own first. */
const hostTasks = (action: string, tier?: "fast" | "quality"): Task[] => action === "create" ? tier === "quality" ? ["image.create", "image.fast"] : ["image.fast", "image.create"]
  : action === "edit" ? ["image.edit"] : action === "translate" ? ["image.translate"] : action === "upscale" || action === "upscale_video" ? ["image.upscale"] : ["video"];

/**
 * With a host they named, the models tried first there: those asked for by name that are on it, or without a name, the
 * host's models on the lists. Nothing when they named no host. A host that matches nothing, or has no such model, stops
 * the call, so she asks rather than reports a picture from another host.
 */
function hostModels(o: ImageTools, call: CallContext, p: ImageArgs, named?: readonly string[]): string[] {
  if (!p.host?.trim()) return [];
  const found = o.models.modelsOnHost(call, hostTasks(p.action, p.tier), p.host, named);
  if (!found.hosts.length) throw new Error(`No host here is called "${p.host}"${found.known.length ? `; the ones that can ${p.action}: ${found.known.join(", ")}` : ""}. Leave host out unless they name one.`);
  if (found.ids.length) return found.ids;
  const where = found.hosts.join(" or ");
  throw new Error(named ? `${p.model} isn't on ${where}. Leave host out to use it where it is.` : `${where} has no model on the lists that can ${p.action}.`);
}

/**
 * The LoRAs a job applied, for her to say: those the host's answer names (the recipe's own, then the request's).
 * "With LoRAs pixel art v2 (0.7), film grain (1)."
 */
function lorasUsed(applied: AppliedLora[] | undefined): string {
  const loras = applied ?? [];
  if (!loras.length) return "";
  return ` With LoRA${loras.length > 1 ? "s" : ""} ${loras.map(l => `${loraName(l.file)} (${l.strength})`).join(", ")}.`;
}

/** The settings translate takes: only a seed. Any other is refused rather than dropped, so she doesn't think it was used. */
const TRANSLATE_REFUSES = ["count", "references", "loras", "steps", "cfg", "sampler", "scheduler", "shift", "guidance", "negativePrompt", "instruction", "prompt", "replace"] as const;

/**
 * Translate: the lines go down the Image translation list. Without boxes, at most TRANSLATE_LINES a job, each job from
 * the last one's picture, the longest lines first (core's translatePrompt). With boxes, each line is its own masked job
 * on a crop around it (translateBoxed). Only a model host's edit recipe on that list answers; with none on the list the
 * call stops, saying where to set one, and no other model stands in.
 */
async function executeTranslate(o: ImageTools, p: ImageArgs, signal?: AbortSignal, onProgress?: (p: JobProgress) => void) {
  const extra = TRANSLATE_REFUSES.filter((k) => given(p[k]));
  if (extra.length) throw new Error(`translate takes only image, lines, a mask and a seed (and model or host when they name one), not ${extra.join(" or ")}.`);
  const boxed = (p.lines ?? []).filter((l) => l.box).length;
  if (boxed && boxed !== p.lines!.length) throw new Error("give every line a box, or none");
  if (boxed && p.mask) throw new Error("with boxes, each line's box is its mask: leave mask out");
  if (!boxed && p.lines?.some((l) => l.art)) throw new Error("art goes with a box");
  if (!boxed && p.lines!.length > 64) throw new Error("without boxes, translate takes at most 64 lines");
  const call = o.call();
  const named = p.model?.trim() ? o.models.namedImageModels(call, "translate", p.model) : undefined;
  if (named && !named.ids.length) throw notNamed(p.model!, "translate", named);
  const first = p.host?.trim() ? hostModels(o, call, p, named?.ids) : named?.ids ?? [];
  let attempted: Resolution | undefined;
  const used = new Set<string>();
  let last: Awaited<ReturnType<Models["translateImage"]>> | undefined;
  /** One job; a NoModel before any model was tried says which list to set. */
  const job = async (image: ImageInput, lines: TranslateLine[], mask?: ImageInput, mode?: "write" | "erase") => {
    try {
      last = await o.models.translateImage(call, { image, lines, ...(mask ? { mask } : {}), ...(mode ? { mode } : {}), ...(p.seed === undefined ? {} : { seed: p.seed }) }, { signal, onProgress, ...(first.length ? { first } : {}), beforeSend: async r => {
        attempted = r;
        if (!o.enabled()) throw new Error("Images are off in this thread.");
        if (r.endpoint.kind === "cloud" && isRestricted(o.call())) throw new CloudModelForbidden("This thread uses local models only.");
      } });
    } catch (err) {
      if (err instanceof NoModel && err.name !== "Offline" && !attempted) {
        throw new Error(`${err.message}. Translating needs a model host's edit model, such as Qwen-Image 2.1, on the Image translation list (Models, Tasks). Tell them; no other list stands in.`, { cause: err });
      }
      throw withModel(err, "translate", attempted, signal);
    }
    signal?.throwIfAborted();
    used.add(`${modelName(last.resolution.offering)} on ${last.resolution.endpoint.name}`);
    o.models.recordCall(call.userId, { pool: call.pool, threadId: o.threadId, task: "image.translate", resolution: last.resolution, images: last.images.length });
    return last.images[0]!;
  };
  const ending = (paths: string[]) => {
    const passed = last!.resolution.passedOver ?? [];
    const fellBack = passed.length ? ` Passed over first: ${passed.map(s => `${s.label} (${s.reason.replace(/^it /, "")})`).join("; ")}.` : "";
    return { model: last!.resolution.label, text: `with ${[...used].join(", then ")}.${seedsOf(last!.images.map(i => i.seed))}${fellBack} Saved ${paths.join(", ")}. Read it back against your translation before you show it.` };
  };
  if (boxed) return translateBoxed(o, p, job, ending, signal);
  const lines = (p.lines ?? []).map((l) => ({ from: l.from.trim(), to: l.to.trim() })) as TranslateLine[];
  const sorted = [...lines].sort((a, b) => b.from.length - a.from.length);
  const passes: TranslateLine[][] = [];
  for (let i = 0; i < sorted.length; i += TRANSLATE_LINES) passes.push(sorted.slice(i, i + TRANSLATE_LINES));
  let image = (await o.files.read(p.image!, MAX_INPUT_IMAGE_BYTES)).input;
  const mask = p.mask ? (await o.files.read(p.mask, MAX_INPUT_IMAGE_BYTES)).input : undefined;
  let made: GeneratedImage | undefined;
  for (const [n, pass] of passes.entries()) {
    try { made = await job(image, pass, mask); }
    catch (err) {
      const done = n ? ` Lines translated before it stopped: ${passes.slice(0, n).flat().map((l) => `"${l.from}"`).join(", ")}; nothing was saved.` : "";
      throw done && err instanceof Error ? new Error(`${err.message}${done}`, { cause: err }) : err;
    }
    image = { bytes: made.bytes, type: made.type };
  }
  const paths = o.files.save([made!]);
  const end = ending(paths);
  const part: ImagePart = { type: "image", paths, model: end.model };
  const jobs = passes.length > 1 ? ` in ${passes.length} passes of up to ${TRANSLATE_LINES} lines, each from the last` : "";
  return { content: [{ type: "text" as const, text: `Translated ${lines.length} line${lines.length === 1 ? "" : "s"}${jobs} ${end.text}` },
    await shown(made!.bytes, made!.type, paths[0]!)], details: { image: part } };
}

/**
 * Translate with boxes, one bubble at a time, each on the page as the last left it. A bubble on plain paper is cleared
 * here without a model (eraseLettering); text over art (`art`) is taken out by a masked job. Then a masked job on a
 * crop around the cleared area, CROP_MARGIN wider on every side (white past the picture's edge), letters the
 * translation level into the empty bubble (translatePrompt's `write`). Every pixel of a result outside its mask grown
 * by MASK_REACH must equal the crop's, or the call stops; the crop then goes back into the page whole, so nothing
 * outside the bubbles changes and no text lands in another bubble. On a failure the page so far is saved and named.
 */
async function translateBoxed(o: ImageTools, p: ImageArgs, job: (image: ImageInput, lines: TranslateLine[], mask?: ImageInput, mode?: "write" | "erase") => Promise<GeneratedImage>,
  ending: (paths: string[]) => { model: string; text: string }, signal?: AbortSignal) {
  const page = await o.files.pixels(p.image!, signal);
  const lines = p.lines!.map((l) => ({ from: l.from.trim(), to: l.to.trim(), box: l.box! as unknown as Box, art: !!l.art }));
  for (const l of lines) {
    const [x0, y0, x1, y1] = l.box;
    if (x1 <= x0 || y1 <= y0 || x1 > page.width || y1 > page.height) throw new Error(`"${l.from}": its box ${JSON.stringify(l.box)} isn't inside the ${page.width}×${page.height} picture (left, top, right, bottom)`);
  }
  /** One masked job on a crop around `area`, checked and pasted back. */
  const masked = async (area: Box, line: TranslateLine, mode: "write" | "erase") => {
    const cx = area[0] - CROP_MARGIN, cy = area[1] - CROP_MARGIN;
    const piece = crop(page, [cx, cy, area[2] + CROP_MARGIN, area[3] + CROP_MARGIN]);
    const inside: Box = [CROP_MARGIN, CROP_MARGIN, piece.width - CROP_MARGIN, piece.height - CROP_MARGIN];
    const made = await job({ bytes: encodePng(piece), type: "image/png" }, [line], { bytes: encodePng(boxMask(piece.width, piece.height, inside)), type: "image/png" }, mode);
    const back = pngPixels(made.bytes);
    if (back.width !== piece.width || back.height !== piece.height) throw new Error(`the model returned ${back.width}×${back.height} for a ${piece.width}×${piece.height} crop, so it can't go back in place`);
    // Changes may reach MASK_REACH past the mask; past that the crop must come back as it went.
    const changed = changedOutside(piece, back, [inside[0] - MASK_REACH, inside[1] - MASK_REACH, inside[2] + MASK_REACH, inside[3] + MASK_REACH]);
    if (changed) throw new Error(`the model changed ${changed} pixels outside the mask's reach, so the crop can't go back unseen; nothing of this line was pasted`);
    paste(page, back, cx, cy);
  };
  for (const [n, l] of lines.entries()) {
    try {
      let area = l.box;
      if (l.art) await masked(l.box, { from: l.from, to: l.to }, "erase");
      else { area = eraseLettering(page, l.box).area; }
      await masked(area, { from: l.from, to: l.to }, "write");
    } catch (err) {
      const so = n ? ` The ${n} before it (${lines.slice(0, n).map((d) => `"${d.from}"`).join(", ")}) are in ${o.files.save([{ bytes: encodePng(page), type: "image/png", width: page.width, height: page.height }])[0]}.` : "";
      throw err instanceof Error ? new Error(`"${l.from}": ${err.message}.${so}`, { cause: err }) : err;
    }
  }
  const bytes = encodePng(page);
  const paths = o.files.save([{ bytes, type: "image/png", width: page.width, height: page.height }]);
  const end = ending(paths);
  const part: ImagePart = { type: "image", paths, model: end.model };
  const arts = lines.filter((l) => l.art).length;
  return { content: [{ type: "text" as const, text: `Translated ${lines.length} bubble${lines.length === 1 ? "" : "s"}, each cleared${arts ? ` (${arts} over art by the model)` : ""} and lettered from its own crop, ${end.text} Nothing outside the bubbles changed. Look for text the boxes missed: Japanese still showing means a box was too small.` },
    await shown(bytes, "image/png", paths[0]!)], details: { image: part } };
}

/**
 * A failed call says which model (a host's recipe by name) it reached and what came back,
 * so she can report it; an Offline error already lists what it tried.
 */
const FINAL = new Set(["too_big", "invalid", "unsupported", "refused"]);

function withModel(err: unknown, action: string, r: Resolution | undefined, signal?: AbortSignal): unknown {
  const what = isVideo(action) ? "Video" : `Image ${action}`;
  if (!r || signal?.aborted || !(err instanceof Error) || err.name === "Offline") return err;
  const code = err instanceof HostRefused ? ` [${err.code}]` : "";
  // A request the model or its machine can never serve: retrying, now or later, only repeats it.
  const final = err instanceof HostRefused && FINAL.has(err.code) ? " Retrying won't help: try another model, or tell them." : "";
  return new Error(`${what} failed with ${r.label}${code}: ${err.message}${final}`, { cause: err });
}

/**
 * An image as her model sees it in a tool result: within 2,000 x 2,000 pixels and 4.5 MB of base64, as look and Pi's
 * `read` send one (fitImage, resized in a worker), while the saved file keeps every pixel. A tool result is stored
 * with the thread and read back with every page of it on lyricad's one thread: full-size originals (an 8-megapixel
 * PNG is about 12 MB) held every request behind each load for seconds while many were made (principle 1).
 */
async function shown(bytes: Uint8Array, mimeType: string, name: string) {
  try { return { type: "image" as const, ...await fitImage(bytes, mimeType, name) }; }
  catch { return { type: "text" as const, text: `[${name} couldn't be made small enough to show you here. Look at it if you need to see it.]` }; }
}

/** Shared by Pi and explicit refusal retries; no model-facing arguments are added. */
export async function executeImage(o: ImageTools, id: string, p: ImageArgs, signal?: AbortSignal, onProgress?: (p: JobProgress) => void) {
  if (!o.enabled()) throw new Error("Images are off in this thread.");
  needs(p);
  // Sorting her own attempts calls no model: the files move inside the thread's images folder.
  if (p.action === "reject") {
    const paths = o.files.reject(p.images!);
    return { content: [{ type: "text" as const, text: `Rejected ${paths.join(", ")}. The chat shows them folded away.` }], details: { rejected: paths } };
  }
  if (p.action === "clear_rejected") {
    const paths = o.files.clearRejected();
    return { content: [{ type: "text" as const, text: paths.length ? `Deleted ${paths.length} rejected ${paths.length === 1 ? "image" : "images"} for good.` : "There were no rejected images to delete." }], details: { cleared: paths } };
  }
  if (p.action === "pick") {
    const path = o.files.pick(p.image!);
    const part: ImagePart = { type: "image", paths: [path], model: "", picked: true };
    return { content: [{ type: "text" as const, text: `Picked ${path}; the chat shows it last.` }], details: { image: part } };
  }
  if (isVideo(p.action)) return executeVideo(o, id, p, signal, onProgress);
  if (p.action === "translate") return executeTranslate(o, p, signal, onProgress);
  const read = async (path: string) => (await o.files.read(path, MAX_INPUT_IMAGE_BYTES)).input;
  let request: ImageRequest;
  if (p.action === "upscale") {
    request = { action: p.action, image: await read(p.image!), ...(p.scale === undefined ? {} : { scale: p.scale }), ...(p.maxSize === undefined ? {} : { maxSize: p.maxSize }), ...upscaleSettings(p) };
  } else {
    const refs = p.references ? await Promise.all(p.references.map(read)) : undefined;
    const common = { ...(p.count === undefined ? {} : { count: p.count }), ...(refs ? { references: refs } : {}), ...sampling(p) };
    if (p.action === "create") {
      if (p.size && p.aspectRatio) throw new Error("Give a size or an aspect ratio, not both.");
      // A host keeps its recipe's area in this shape (P-H3-Image's 8 megapixels); a cloud model gets about one.
      if (p.aspectRatio) ratioSize(p.aspectRatio);
      request = { action: p.action, prompt: p.prompt!, tier: p.tier ?? "fast", ...(p.size ? { size: p.size } : {}), ...(p.aspectRatio ? { aspectRatio: p.aspectRatio } : {}), ...common };
    } else request = { action: p.action, prompt: p.instruction!, image: await read(p.image!), ...(p.mask ? { mask: await read(p.mask), ...(p.replace ? { replace: true } : {}) } : {}), ...common };
  }
  const call = o.call();
  const asks = p.loras?.length ? p.loras : undefined;
  const lora = loraModels(o, call, p.action, asks, p.tier);
  if (asks && request.action !== "upscale") request = { ...request, loras: asks };
  // A model they named goes first for this call only; the usual list still follows it. Then the ones that take the LoRAs they named.
  const named = p.model?.trim() ? o.models.namedImageModels(call, p.action, p.model) : undefined;
  // A name that matches nothing is a guess or a slip: the call stops, so she asks rather than reports another model's image.
  if (named && !named.ids.length) throw notNamed(p.model!, p.action, named);
  // On a host they named, only its copies go first.
  const onHost = hostModels(o, call, p, named?.ids);
  const first = [...p.host?.trim() ? onHost : named?.ids ?? [], ...lora];
  let attempted: Resolution | undefined;
  let out;
  try { out = await o.models.image(call, request, { signal, onProgress, ...(first.length ? { first } : {}), beforeSend: async r => {
    attempted = r;
    if (!o.enabled()) throw new Error("Images are off in this thread.");
    if (r.endpoint.kind === "cloud" && isRestricted(o.call())) throw new CloudModelForbidden("This thread uses local models only.");
  } }); } catch (err) {
    // No create model takes references: changing an image is an edit, which she may have meant.
    if (err instanceof NoModel && err.name !== "Offline" && !attempted && request.action === "create" && request.references?.length) {
      throw new Error(`${err.message}. To change an image, use edit with it as image.`, { cause: err });
    }
    if (!(err instanceof HostRefused) || err.code !== "image_refusal" || !attempted) throw withModel(err, p.action, attempted, signal);
    return { content: [{ type: "text" as const, text: err.message }], isError: true,
      details: { imageRefusal: { code: "image_refusal" as const, offeringId: attempted.offering.id, endpointId: attempted.endpoint.id } } };
  }
  signal?.throwIfAborted();
  const paths = o.files.save(out.images);
  const part: ImagePart = { type: "image", paths, model: out.resolution.label, ...(p.action === "create" ? { tier: p.tier ?? "fast" } : {}) };
  const recorded = o.models.recordCall(call.userId, { pool: call.pool, threadId: o.threadId, task: imageTask(p.action, p.tier), resolution: out.resolution, images: out.images.length });
  // What the host measured of the job, for Status's speed: never the prompt or the picture.
  if (out.sampling) o.models.recordSampling(call.userId, recorded, { ...out.sampling, images: out.images.length, pixels: out.images[0]!.width * out.images[0]!.height });
  // Any fallback is said, so she can tell them the model they got isn't the first choice.
  const passed = out.resolution.passedOver ?? [];
  const fellBack = passed.length ? ` Passed over first: ${passed.map(s => `${s.label} (${s.reason.replace(/^it /, "")})`).join("; ")}.` : "";
  // A batch that stopped partway says so: how many of the count it made, and why the rest weren't.
  const cut = out.stopped ? ` Made ${out.images.length} of ${p.count ?? 1}: ${out.stopped}` : "";
  return { content: [{ type: "text" as const, text: `Made with ${modelName(out.resolution.offering)} on ${out.resolution.endpoint.name}${samplingUsed(p, out.unused)}.${cut}${unusedSaid(out.unused)}${seedsOf(out.images.map(i => i.seed))}${lorasUsed(out.loras)}${fellBack} Saved ${paths.join(", ")}.` },
    ...await Promise.all(out.images.map((i, n) => shown(i.bytes, i.type, paths[n]!)))], details: { image: part } };
}

/**
 * A clip from the thread's Videos list: only a model host makes one, so nothing here goes to a cloud model. The
 * poster comes back as an image, so she can see its first frame.
 */
async function executeVideo(o: ImageTools, id: string, p: ImageArgs, signal?: AbortSignal, onProgress?: (p: JobProgress) => void) {
  if (p.action === "upscale_video") return executeUpscaleVideo(o, id, p, signal, onProgress);
  if (p.size && p.aspectRatio) throw new Error("Give a size or an aspect ratio, not both.");
  // An aspect ratio goes to the host as it is, which keeps the recipe's area and snaps to its size step.
  if (p.action === "edit_video" && (p.size || p.aspectRatio)) throw new Error("edit_video keeps the clip's own shape: leave size and aspectRatio out.");
  const still = p.action === "animate" || p.action === "motion" ? await o.files.read(p.image!, MAX_INPUT_IMAGE_BYTES) : undefined;
  const request: VideoRequest = { prompt: p.action === "edit_video" ? p.instruction! : p.prompt!, ...(still ? { image: still.input } : {}),
    // A driving clip gives the moves of the clip's first seconds, and an edit is of its first: only those leave.
    ...(p.action === "motion" ? { drive: await o.files.clipStart(p.video!, p.duration ?? LONGEST_VIDEO_SECONDS, signal) } : {}), ...(p.action === "extend" ? { extend: await o.files.clipEnd(p.video!, signal) } : {}),
    ...(p.action === "edit_video" ? { source: await o.files.clipStart(p.video!, p.duration ?? LONGEST_VIDEO_SECONDS, signal) } : {}),
    ...(p.size ? { size: p.size } : {}), ...(p.aspectRatio ? { aspectRatio: p.aspectRatio } : {}), ...(p.duration === undefined ? {} : { duration: p.duration }),
    ...sampling(p), ...(p.loras?.length ? { loras: p.loras } : {}) };
  const call = o.call();
  const first = [...hostModels(o, call, p), ...loraModels(o, call, p.action, p.loras?.length ? p.loras : undefined)];
  const make = async (signal?: AbortSignal, onProgress?: (p: JobProgress) => void) => {
    let attempted: Resolution | undefined;
    let out;
    try { out = await o.models.video(call, request, { signal, onProgress, ...(first.length ? { first } : {}), beforeSend: async r => { attempted = r; if (!o.enabled()) throw new Error("Images are off in this thread."); } }); }
    catch (err) { throw withModel(err, p.action, attempted, signal); }
    signal?.throwIfAborted();
    // Extending, the host made only the next seconds, from the clip's end: they are joined on here.
    const { path, video: v } = p.action === "extend" ? await o.files.saveExtended(p.video!, out.video, signal) : { path: o.files.saveVideo(out.video), video: out.video };
    const video: VideoPart = { type: "video", path, model: out.resolution.label, width: v.width, height: v.height, duration: v.duration, audio: v.audio };
    const recorded = o.models.recordCall(call.userId, { pool: call.pool, threadId: o.threadId, task: "video", resolution: out.resolution, images: 1 });
    if (v.sampling) o.models.recordSampling(call.userId, recorded, { ...v.sampling, images: 1, pixels: v.width * v.height });
    const passed = out.resolution.passedOver ?? [];
    const fellBack = passed.length ? ` Passed over first: ${passed.map(s => `${s.label} (${s.reason.replace(/^it /, "")})`).join("; ")}.` : "";
    const text = `Made with ${modelName(out.resolution.offering)} on ${out.resolution.endpoint.name}: ${v.duration.toFixed(1)} s at ${v.width}×${v.height}${v.audio ? ", with sound" : ""}.${unusedSaid(v.unused)}${seedsOf([v.seed])}${lorasUsed(v.loras)}${fellBack} Saved ${path}.`;
    return { text, video, poster: v.poster };
  };
  // A clip holds the host's GPU for minutes: in the background her turn ends, and the chat goes on.
  if (o.background) {
    // Its prompt names it, so she can tell clips that were made side by side apart.
    const prompt = (p.action === "edit_video" ? p.instruction : p.prompt) ?? "";
    const named = prompt.length > 60 ? `${prompt.slice(0, 59).trimEnd()}…` : prompt;
    o.background(async (signal, progress) => { const { text, video } = await make(signal, progress); return { text: `The clip for "${named}" is ready. ${text}`, video, args: p }; }, id);
    return { content: [{ type: "text" as const, text: "Making the clip in the background; it takes minutes. You'll be told here when it is ready, and the chat shows it then. Don't wait for it: finish this reply." }],
      details: { clip: "started" } };
  }
  const { text, video, poster } = await make(signal, onProgress);
  return { content: [{ type: "text" as const, text: `${text} Its first frame:` },
    await shown(poster.bytes, poster.type, `${video.path}'s first frame`)], details: { video } };
}

/**
 * A clip upscaled by the thread's Image upscaling list: only a model host's recipe that upscales clips takes it, so
 * nothing goes to a cloud model. It is made in the background as other clips are, and saved as a new clip.
 */
async function executeUpscaleVideo(o: ImageTools, id: string, p: ImageArgs, signal?: AbortSignal, onProgress?: (p: JobProgress) => void) {
  const request: VideoUpscaleRequest = { video: await o.files.readClip(p.video!), ...(p.scale === undefined ? {} : { scale: p.scale }), ...(p.maxSize === undefined ? {} : { maxSize: p.maxSize }), ...upscaleSettings(p) };
  const call = o.call();
  loraModels(o, call, p.action, p.loras?.length ? p.loras : undefined);
  const named = p.model?.trim() ? o.models.namedImageModels(call, "upscale", p.model) : undefined;
  // As for images: a name that matches nothing stops the call before anything runs.
  if (named && !named.ids.length) throw notNamed(p.model!, "upscale", named);
  const first = p.host?.trim() ? hostModels(o, call, p, named?.ids) : named?.ids ?? [];
  const make = async (signal?: AbortSignal, onProgress?: (p: JobProgress) => void) => {
    let attempted: Resolution | undefined;
    let out;
    try { out = await o.models.upscaleVideo(call, request, { signal, onProgress, ...(first.length ? { first } : {}), beforeSend: async r => { attempted = r; if (!o.enabled()) throw new Error("Images are off in this thread."); } }); }
    catch (err) { throw withModel(err, p.action, attempted, signal); }
    signal?.throwIfAborted();
    const path = o.files.saveVideo(out.video);
    const v = out.video;
    const video: VideoPart = { type: "video", path, model: out.resolution.label, width: v.width, height: v.height, duration: v.duration, audio: v.audio };
    const recorded = o.models.recordCall(call.userId, { pool: call.pool, threadId: o.threadId, task: "image.upscale", resolution: out.resolution, images: 1, clip: true });
    if (v.sampling) o.models.recordSampling(call.userId, recorded, { ...v.sampling, images: 1, pixels: v.width * v.height });
    const passed = out.resolution.passedOver ?? [];
    const fellBack = passed.length ? ` Passed over first: ${passed.map(s => `${s.label} (${s.reason.replace(/^it /, "")})`).join("; ")}.` : "";
    const text = `Upscaled with ${modelName(out.resolution.offering)} on ${out.resolution.endpoint.name}: ${v.duration.toFixed(1)} s at ${v.width}×${v.height}${v.audio ? ", with sound" : ""}.${fellBack} Saved ${path}.`;
    return { text, video, poster: v.poster };
  };
  if (o.background) {
    o.background(async (signal, progress) => { const { text, video } = await make(signal, progress); return { text: `The upscaled ${p.video} is ready. ${text}`, video, args: p }; }, id);
    return { content: [{ type: "text" as const, text: "Upscaling the clip in the background; it takes minutes. You'll be told here when it is ready, and the chat shows it then. Don't wait for it: finish this reply." }],
      details: { clip: "started" } };
  }
  const { text, video, poster } = await make(signal, onProgress);
  return { content: [{ type: "text" as const, text: `${text} Its first frame:` },
    await shown(poster.bytes, poster.type, `${video.path}'s first frame`)], details: { video } };
}
