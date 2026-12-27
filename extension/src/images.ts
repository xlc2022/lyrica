// Principles 1, 2 and 8: one image tool, which also makes clips, routed through the thread's own models.
import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { CloudModelForbidden, HostRefused, ratioSize, isRestricted, NoModel, loraName, MAX_LORAS, modelName, type AppliedLora, type CallContext, type LoraAsk, type ImageRequest, type JobProgress, type Models, type Resolution,
  type ThreadImages, type VideoRequest, type VideoUpscaleRequest, LONGEST_VIDEO_SECONDS, MAX_INPUT_IMAGE_BYTES, MAX_IMAGE_COUNT, MAX_SEED, MAX_UPSCALE_SEED, MAX_READ_LINES, LINE_SIZES, PICTURE_KINDS, COLOR_MATCH, JOB_SETTINGS, type JobSettings, imageTask, type Task, type ImagePart, type VideoPart } from "@lyrica/core";
import { Type, type Static } from "typebox";
import { StringEnum } from "./string-enum.ts";
import { ORDERED } from "./workspace.ts";
import { fitImage, readLines } from "./look.ts";
export type { ImagePart, VideoPart } from "@lyrica/core";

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
  /** Reads a picture's lines from their crops; the thread's vision model (look.ts readLines) without it. */
  readLines?(crops: Uint8Array[], signal?: AbortSignal): Promise<{ texts: string[]; model: string }>;
}

/** A clip made in the background: what the agent is told, the part the chat shows, and the call's arguments, shown with it. */
export interface ClipMade { text: string; video: VideoPart; args?: unknown }

/** Every action the tool has; a thread is offered those its models can do (offeredActions). */
const ACTIONS = ["create", "edit", "read", "translate", "upscale", "reject", "pick", "clear_rejected", "video", "animate", "motion", "edit_video", "extend", "upscale_video"] as const;
type Action = typeof ACTIONS[number];
/** The actions that make or change clips: offered while the thread's Videos list has a model. */
const VIDEO_ACTIONS: readonly Action[] = ["video", "animate", "motion", "edit_video", "extend", "upscale_video"];
/** The actions that read a picture's text and letter it again: offered while the Image translation list has a model. */
const TRANSLATE_ACTIONS: readonly Action[] = ["read", "translate"];

/**
 * What the thread's models can do beyond pictures: the image tool offers its clip actions, its read and translate, and
 * its loras field only while they can (principle 8), and the video and image-translate skills are listed by the same
 * test. A model's host being away for a while changes none of it.
 */
export interface ImageReach { video: boolean; translate: boolean; loras: readonly string[] }

/** What the thread's models can do now, for the tool's actions and fields and the built-in skills it points to. */
export function imageReach(models: Models, call: CallContext): ImageReach {
  return {
    video: models.hasVideoModel(call),
    translate: models.imageModels(call).some((m) => m.actions.includes("translate")),
    loras: [...new Set((["image.fast", "image.create", "image.edit", "video"] as const).flatMap((t) => models.loraModels(call, t, []).names))].sort(),
  };
}

/** Everything offered: the tool's whole schema, for tests and the docs. */
const EVERY: ImageReach = { video: true, translate: true, loras: [] };

/** The actions a thread with this reach is offered. */
export const offeredActions = (r: Pick<ImageReach, "video" | "translate">): Action[] =>
  ACTIONS.filter((a) => (r.video || !VIDEO_ACTIONS.includes(a)) && (r.translate || !TRANSLATE_ACTIONS.includes(a)));

/** "For create, edit and video:", naming only the actions offered. */
function forActions(actions: readonly Action[], offered: readonly Action[]): string {
  const names = actions.filter((a) => offered.includes(a));
  return `For ${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]}`;
}

const ASKED = " Only when they ask for it; omit for the model's own. Only model hosts take it.";
const path = (description: string) => Type.Optional(Type.String({ description }));

/**
 * The tool's fields for the actions offered: one object with `action` and optional fields, checked per action in
 * `executeImage`. A top-level union has no `"type": "object"`: LM Studio refuses such a tool, and smaller models' chat
 * templates show it no fields. A field only an action that isn't offered takes is left out, and each description
 * names only the actions offered.
 */
function imageFields(reach: Pick<ImageReach, "video" | "translate">, o: { video?: { name: string; sound: boolean; longestSeconds?: number; extend: boolean }; models?: readonly ImageModel[]; unlisted?: readonly string[]; loras?: readonly string[] } = {}) {
  const offered = offeredActions(reach);
  const f = (actions: readonly Action[]) => forActions(actions, offered);
  const setting = `${f(["create", "edit", "video", "animate", "motion"])}:`;
  const all = {
    action: StringEnum(offered as unknown as readonly ["create", ...Action[]]),
    prompt: videoPrompt(o.video, reach.video),
    tier: Type.Optional(StringEnum(["fast", "quality"] as const, { description: "For create: fast (the default), or quality when the image matters: a finished picture, a portrait, something to keep." })),
    model: modelParameter(o.models, o.unlisted, f(["create", "edit", "translate", "upscale", "upscale_video"])),
    host: hostParameter(o.models ? [...new Set(o.models.flatMap((m) => m.hosts))] : []),
    loras: loraParameter(o.loras, f(["create", "edit", "video", "animate"])),
    image: path(`${f(["edit", "read", "translate", "upscale", "pick", "animate", "motion"])}: the image's path${reach.video ? " (animate's first frame; motion's subject, who moves)" : ""}.`),
    as: Type.Optional(StringEnum(PICTURE_KINDS, { description: "For read: comic for a comic or manga page (balloons, captions, sound effects); picture for anything else with text in it (a sign, a document, a label, a screenshot, a photo)." })),
    video: path("For motion: the driving clip's path, an MP4 whose person makes the moves. For edit_video: the clip to change. For extend: the clip to make longer. For upscale_video: the clip to upscale."),
    images: Type.Optional(Type.Array(Type.String(), { maxItems: 16, description: "For reject: the attempts to set aside." })),
    instruction: Type.Optional(Type.String({ description: `For edit: the change, and what stays the same. The edited image is image 1; references are image 2 and on.${reach.video ? " For edit_video: one English sentence, the change first, then what stays the same." : ""}` })),
    lines: Type.Optional(Type.Array(Type.Object({
      line: Type.Integer({ minimum: 1 }), to: Type.String(),
      size: Type.Optional(Type.Number({ minimum: LINE_SIZES.min, maximum: LINE_SIZES.max, description: "Only to fix a line: its size in pixels, in place of the host's." })),
      fit: Type.Optional(StringEnum(["shrink", "none"] as const, { description: "Only to fix a line: shrink keeps it inside its balloon or box; none lets it run past." })),
    }), { maxItems: MAX_READ_LINES, description: "For translate: each line to change, by its number from read, with your translation (to). Leave out lines already in the target language and numbers, URLs and brand names that stay as they are." })),
    language: Type.Optional(Type.String({ description: "For translate: the language your translations are in, as a tag (en, zh, zh-Hant, ja); it picks the lettering's typeface." })),
    mask: path("For edit: a mask image's path, white where it may change."),
    replace: Type.Optional(Type.Boolean({ description: "For a masked edit: true when what's under the mask becomes something new; omit when it changes what's there." })),
    references: Type.Optional(Type.Array(Type.String(), { maxItems: 16, description: "For create and edit: reference images' paths." })),
    count: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_IMAGE_COUNT, description: "For create and edit: how many images. An OpenAI-compatible endpoint makes at most 10." })),
    size: Type.Optional(Type.Object({ width: Type.Integer(), height: Type.Integer() }, { description: `${f(["create", "video"])}: exact pixels.` })),
    aspectRatio: Type.Optional(Type.String({ description: `${f(["create", "video"])}: width:height (16:9); omit for recipe defaults.` })),
    duration: videoDuration(o.video),
    steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 150, description: `${setting} sampling steps.${ASKED}` })),
    cfg: Type.Optional(Type.Number({ minimum: 0, maximum: 30, description: `${setting} CFG (guidance scale).${ASKED} A model without CFG ignores it.` })),
    seed: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_SEED, description: `${setting} the seed, to remake or vary an earlier result (its seed is in that call's result); omit for a random one. Only model hosts take it. ${f(["upscale", "upscale_video"])} too, up to ${MAX_UPSCALE_SEED}.` })),
    sampler: Type.Optional(Type.String({ description: `${setting} a ComfyUI sampler name (euler, res_multistep, dpmpp_2m…).${ASKED}` })),
    scheduler: Type.Optional(Type.String({ description: `${setting} a ComfyUI scheduler name (simple, beta, karras…).${ASKED}` })),
    shift: Type.Optional(Type.Number({ minimum: 0, maximum: 20, description: `${setting} the model sampling shift, for flow models.${ASKED}` })),
    guidance: Type.Optional(Type.Number({ minimum: 0, maximum: 30, description: `${setting} distilled guidance, for FLUX-style models.${ASKED}` })),
    negativePrompt: Type.Optional(Type.String({ maxLength: 4096, description: `${setting} omit to use the recipe, set text to exclude what they ask, or "" to clear for this job. Most models ignore it at CFG 1. Only model hosts take it.` })),
    colorMatch: Type.Optional(StringEnum(COLOR_MATCH, { description: `${f(["upscale", "upscale_video"])}: how the result's colours are matched to the original; omit for the model's own.` })),
    scale: Type.Optional(Type.Number({ minimum: 1, maximum: 4, description: `${f(["upscale", "upscale_video"])}: the factor.` })),
    maxSize: Type.Optional(Type.Integer({ minimum: 256, maximum: 8192, description: `${f(["upscale", "upscale_video"])}: the longest side's limit.` })),
  };
  // Left out: the fields only an action not offered takes, and loras when no model here takes one.
  const out = new Set<string>([...reach.video ? [] : ["video", "duration"], ...reach.translate ? [] : ["as", "lines", "language"], ...o.loras && !o.loras.length ? ["loras"] : []]);
  return Object.fromEntries(Object.entries(all).filter(([k]) => !out.has(k))) as typeof all;
}

/** Every field and action, as a thread whose models can do everything is offered them (less the model, host and LoRA names). */
export const imageParameters = Type.Object(imageFields(EVERY));
export type ImageArgs = Static<typeof imageParameters>;

/**
 * `prompt`, saying whether the thread's first Videos model renders sound: one that does voices what the prompt
 * quotes, and makes up speech-like sounds for talking it isn't given words for. Without clips, it is a picture's prompt.
 */
export function videoPrompt(model?: { name: string; sound: boolean }, video = true) {
  if (!video) return Type.Optional(Type.String({ description: "For create: what to draw, as one detailed paragraph." }));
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
 * `model`, naming the models on the thread's Images lists when they are known, so the agent never guesses a name, and
 * then the hosts' models off the lists, which answer only when they ask for one by name: without them a
 * name such as "Max Realism" reads as a style rather than a model.
 */
export function modelParameter(models: readonly ImageModel[] = [], unlisted: readonly string[] = [], actions = "For create, edit, translate, upscale and upscale_video") {
  const known = (models.length ? ` The image models here: ${models.slice(0, 20).map(modelLine).join(", ")}${models.length > 20 ? ", …" : ""}.` : "")
    + (unlisted.length ? ` Also here, only when they name one: ${unlisted.slice(0, 20).join(", ")}${unlisted.length > 20 ? ", …" : ""}.` : "");
  return Type.Optional(Type.String({ description: `${actions}: an image model they asked for by name; it is tried first, then the usual models. Omit it otherwise: the usual models pick one that can take the call.${known}` }));
}

/** `host`, naming the hosts the image models are on when they are known, so a model on several runs on the one they chose. */
export function hostParameter(hosts: readonly string[] = []) {
  const known = hosts.length ? ` The hosts here: ${hosts.slice(0, 20).join(", ")}${hosts.length > 20 ? ", …" : ""}.` : "";
  return Type.Optional(Type.String({ description: `For every action that makes or upscales: the host they asked for by name ("on Mystria"), for a model on several hosts or any model there; its models are tried first, then the usual models. Omit it otherwise.${known}` }));
}

/** `loras`, naming the LoRAs the models take when they are known. */
export function loraParameter(names: readonly string[] = [], actions = "For create, edit, video and animate") {
  const known = names.length ? ` The LoRAs here: ${names.slice(0, 40).join(", ")}${names.length > 40 ? ", …" : ""}.` : "";
  return Type.Optional(Type.Array(Type.Object({
    name: Type.String({ description: "The LoRA's name, as they said it." }),
    strength: Type.Number({ minimum: -4, maximum: 4, description: "1 is full strength; the number they gave, else 1." }),
  }), { maxItems: MAX_LORAS, description: `${actions}: LoRAs they asked for by name, each at a strength; only a model that takes them all makes it.${known}` }));
}

/** `duration`, saying the thread's first Videos model's longest when it is known. */
export function videoDuration(model?: { name: string; longestSeconds?: number; extend: boolean }) {
  const longest = model?.longestSeconds ?? LONGEST_VIDEO_SECONDS;
  const most = model?.longestSeconds ? ` ${model.name} makes up to ${longest} s${model.extend ? ", joining clips into one past a clip's length" : ""}.` : "";
  return Type.Optional(Type.Number({ minimum: 1, maximum: longest, description: `For video and animate: seconds, the whole length they asked for; omit for the model's default.${most} For extend: the seconds to add. For motion and edit_video, leave it out: the host uses the clip's own length, up to the model's longest.` }));
}

const NEEDS = { create: ["prompt"], edit: ["image", "instruction"], read: ["image", "as"], translate: ["image", "language", "lines"], upscale: ["image"], reject: ["images"], pick: ["image"], clear_rejected: [], video: ["prompt"], animate: ["image", "prompt"], motion: ["image", "video", "prompt"], edit_video: ["video", "instruction"], extend: ["video", "prompt"], upscale_video: ["video"] } as const;

/** The files each action reads; any other file it is given is refused, not ignored, so a model doesn't take one clip for another. */
const FILES = { create: ["references"], edit: ["image", "mask", "references"], read: ["image"], translate: ["image"], upscale: ["image"], reject: ["images"], pick: ["image"], clear_rejected: [], video: [], animate: ["image"], motion: ["image", "video"], edit_video: ["video"], extend: ["video"], upscale_video: ["video"] } as const;
const FILE_USE = { image: "edit, read, translate, upscale and pick take an image, and animate starts a clip from one", video: "extend makes a clip longer, motion copies a clip's moves, edit_video changes a clip and upscale_video upscales a clip", mask: "edit takes a mask", images: "reject takes images", references: "create and edit take references" } as const;

/** An upscale's colour matching and seed, in place of its model's. */
const upscaleSettings = (p: ImageArgs) => ({ ...(p.colorMatch === undefined ? {} : { colorMatch: p.colorMatch }), ...(p.seed === undefined ? {} : { seed: p.seed }) });

/** The settings a call sets, replacing its model's for this job. */
const sampling = (p: ImageArgs): JobSettings => Object.fromEntries(JOB_SETTINGS.filter((k) => k === "negativePrompt" ? p[k] !== undefined : given(p[k])).map((k) => [k, p[k]]));

/**
 * The settings a call set, said after the model it was made with; never the negative prompt's words. Those the host
 * says its workflow takes no input for (`unused`, a shift on SDXL) are left out: the image wasn't made with them.
 */
const samplingUsed = (p: ImageArgs, unused: string[] = []) => {
  const took = (k: "steps" | "cfg" | "sampler" | "scheduler" | "shift" | "guidance") => given(p[k]) && !unused.includes(k);
  const set = [...took("steps") ? [`${p.steps} steps`] : [], ...took("cfg") ? [`CFG ${p.cfg}`] : [],
    ...took("sampler") || took("scheduler") ? [[took("sampler") ? p.sampler : undefined, took("scheduler") ? p.scheduler : undefined].filter(given).join("/")] : [],
    ...took("shift") ? [`shift ${p.shift}`] : [], ...took("guidance") ? [`guidance ${p.guidance}`] : [],
    ...p.negativePrompt !== undefined && !unused.includes("negativePrompt") ? [p.negativePrompt ? "a negative prompt" : "negative prompt cleared"] : []];
  return set.length ? ` at ${set.join(", ")}` : "";
};

/** The settings a call set that the host's workflow takes no input for, said so the agent doesn't keep tuning them. */
const unusedSaid = (unused: string[] | undefined) => {
  if (!unused?.length) return "";
  const words = unused.map(k => k === "cfg" ? "CFG" : k === "negativePrompt" ? "negative prompt" : k);
  const list = words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0];
  return ` This model takes no ${list}, so ${words.length > 1 ? "they were" : "it was"} left out.`;
};

/** The seeds a host answered with, so the agent can remake or vary a result. */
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

/** Rejected attempts in one turn after which the agent asks the person rather than trying again. */
export const REJECTS_BEFORE_ASKING = 8;
/** Added to a reject's answer once a turn reaches REJECTS_BEFORE_ASKING; a nudge, not a block. */
export const ASK_INSTEAD = `That's ${REJECTS_BEFORE_ASKING} or more rejected attempts this turn. Stop retrying: pick the closest attempt and ask them what to change.`;

/** What a refused call answers with; Resend and Try in the message still work. */
export const REFUSED_THIS_TURN = "Image creation and editing stopped for this turn. Report only what the previous result says. Do not guess a reason.";

/**
 * The tool's guidance: how to prompt and check pictures always, LoRAs while the models take some, and for clips and
 * translated pictures one rule and the built-in skill that holds the rest (principle 8: a thread pays for the
 * guidance of what it can do).
 */
export function imageGuidelines(reach: ImageReach): string[] {
  return [
    "Only report a refusal reason if the provider gives one. Write prompts from the conversation, then check each result, faces, hands and limbs against the source too, and retry if needed. Before retrying, reject the attempts that miss (the chat folds them away), or pick an earlier attempt that is best. Use clear_rejected only when they ask to delete this thread's rejected images.",
    "Draw exact layouts and diagrams as HTML, SVG or Mermaid.",
    "For create, describe the subject and what it does, then setting, light, framing and medium (photo, painting, sketch); keep to what they asked, and ask for text in the image only when they want it, quoted.",
    "To change an image (theirs or one you made), use edit with it as image, never as a reference too; create makes a new picture from a prompt. Look at the image first; name the one change plainly, say what goes, and say what stays (faces, body, pose, framing, light). If a complex edit misses, try one change at a time.",
    "With a mask, say what replaces what is under it. Set replace when the masked thing becomes something else (a painting into a mirror), and then write the instruction as the finished scene (a round mirror on a warm beige wall); leave it off to recolour or reshape what's there, which keeps the rest of it.",
    "Follow their reference and framing choices. For a likeness, identify the person from the reference images. If a relative looks identical, describe shared traits and differences. For an exact garment, use its photo if given.",
    "Set model only when they name an image model, to that name; never guess one. Set host only when they name where it runs. When the result says a model was passed over, tell them which model made it and why.",
    ...(reach.loras.length ? ["When they ask for a LoRA, set loras with its name and the strength they said (1 if they gave none); say which model it went with. If it isn't found, tell them, with the LoRAs there are."] : []),
    ...(reach.translate ? ["To put the text in a picture into another language, use read, then translate, never edit, and no other model instead. Open the image-translate skill before you read and follow it."] : []),
    ...(reach.video ? ["Make a clip only when they ask for one: it holds the model host's GPU for minutes. It is made in the background: say it's on its way and end your reply; you'll be told when it's ready. Open the video skill before your first clip in a conversation and follow it."] : []),
  ];
}

/** The tool's description, naming only what the thread's models can do. */
export function imageDescription(reach: Pick<ImageReach, "video" | "translate">): string {
  return "Create, edit or upscale images from workspace paths; results go to images/ (shared/images/ in a project chat). "
    + (reach.translate ? "Read gives the numbered lines of text in a picture; translate letters your translations of them back in. " : "")
    + "Reject sets attempts aside in images/rejected/; pick shows the one you keep last; clear_rejected deletes the rejected ones for good."
    + (reach.video ? " Video makes a clip from a prompt, animate one from an image, motion one of an image's subject moving as the person in a clip moves, edit_video changes a clip as an instruction says, extend makes a clip longer, and upscale_video makes a clip sharper and larger; clips go to videos/ (shared/videos/), are made in the background, and you are told here when one is ready." : "");
}

const sameReach = (a: ImageReach, b: ImageReach) => a.video === b.video && a.translate === b.translate && a.loras.join("\n") === b.loras.join("\n");

export function createImageExtension(o: ImageTools): ExtensionFactory {
  return pi => {
    // Avoid spending a second attempt after a decline or an unanswered request.
    let stopped = false;
    // Attempts rejected this turn, each once: past a few, retrying is less use than asking (ASK_INSTEAD).
    const rejects = new Set<string>();
    pi.on("agent_start", () => { stopped = false; rejects.clear(); });
    /** What the tool was registered for; it is registered again when the models come to do more or less, never for a host away. */
    let registered: ImageReach | undefined;
    const register = (reach: ImageReach) => {
      registered = reach;
      pi.registerTool({
        ...ORDERED,
        name: "image", label: "Image", description: imageDescription(reach),
        promptSnippet: reach.video ? "create, edit or upscale images, and make and upscale short clips" : "create, edit or upscale images",
        promptGuidelines: imageGuidelines(reach),
        parameters: toolParameters(o, reach),
        async execute(id, p, signal, update) {
          if (stopped && (p.action === "create" || p.action === "edit")) throw new Error(REFUSED_THIS_TURN);
          // How far a model host has got, for the chat's placeholder (docs/ux.md, "An image the agent made").
          const onProgress = update && ((progress: JobProgress) => update({ content: [], details: { progress } } as never));
          const result = await executeImage(o, id, p as ImageArgs, signal, onProgress);
          if ("imageRefusal" in result.details || "imageNoOutput" in result.details) stopped = true;
          if ("rejected" in result.details) for (const path of result.details.rejected ?? []) rejects.add(path);
          if ("rejected" in result.details && rejects.size >= REJECTS_BEFORE_ASKING) {
            return { ...result, content: [...result.content, { type: "text" as const, text: ASK_INSTEAD }] };
          }
          return result;
        },
      });
    };
    register(imageReach(o.models, o.call()));
    // A video or translation model added, or the last one taken, since the session opened: the tool follows from this turn.
    pi.on("before_agent_start", () => {
      const now = imageReach(o.models, o.call());
      if (!registered || !sameReach(now, registered)) register(now);
    });
  };
}

const isVideo = (a: string): a is "video" | "animate" | "motion" | "edit_video" | "extend" | "upscale_video" => ["video", "animate", "motion", "edit_video", "extend", "upscale_video"].includes(a);

/**
 * The tool's fields for what the thread's models can do: its duration saying the thread's Videos model's longest, its
 * model the image models on the thread's lists and its loras the LoRAs those models take. A failure to read those lists
 * goes through: a bare schema would hide it, and the agent would ask for models it can't name.
 */
function toolParameters(o: ImageTools, reach: ImageReach) {
  const call = o.call();
  const video = reach.video ? o.models.firstVideoModel(call) : undefined;
  return Type.Object(imageFields(reach, { video, models: o.models.imageModels(call), unlisted: o.models.unlistedImageModels(call), loras: reach.loras }));
}

/**
 * The models that take every LoRA a call names, tried first; an error the agent reads, with the LoRAs there are,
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
  : action === "edit" ? ["image.edit"] : action === "read" || action === "translate" ? ["image.translate"] : action === "upscale" || action === "upscale_video" ? ["image.upscale"] : ["video"];

/**
 * With a host they named, the models tried first there: those asked for by name that are on it, or without a name, the
 * host's models on the lists. Nothing when they named no host. A host that matches nothing, or has no such model, stops
 * the call, so the agent asks rather than reports a picture from another host.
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
 * The LoRAs a job applied, for the agent to say: those the host's answer names (the recipe's own, then the request's).
 * "With LoRAs pixel art v2 (0.7), film grain (1)."
 */
function lorasUsed(applied: AppliedLora[] | undefined): string {
  const loras = applied ?? [];
  if (!loras.length) return "";
  return ` With LoRA${loras.length > 1 ? "s" : ""} ${loras.map(l => `${loraName(l.file)} (${l.strength})`).join(", ")}.`;
}

/** What read and translate take besides their image and lines; any other is refused rather than dropped, so the agent doesn't think it was used. */
const TRANSLATE_REFUSES = ["count", "references", "loras", "steps", "cfg", "sampler", "scheduler", "shift", "guidance", "negativePrompt", "instruction", "prompt", "replace", "seed", "size", "aspectRatio"] as const;

/** How long a host keeps a read's scan (host/API.md, "Headless Koharu"); a translate after it reads again. */
const SCAN_MS = 15 * 60_000;
/**
 * The scans read in each thread, by image path: which pipeline holds it, its id there and how many lines it has. Ids
 * only, in memory: the lines' text is in the agent's context, never here, and a restart forgets them (the agent reads again).
 */
const scans = new Map<string, { offeringId: string; scan: string; lines: number; at: number }>();
const scanKey = (o: ImageTools, image: string) => `${o.threadId}\u0000${image}`;

const refuseExtras = (p: ImageArgs, also: readonly (keyof ImageArgs)[] = []) => {
  const extra = [...TRANSLATE_REFUSES, ...also].filter((k) => given(p[k]));
  if (extra.length) throw new Error(`${p.action} doesn't take ${extra.join(" or ")}.`);
};

/**
 * Read: the picture goes to the first translation pipeline on the Image translation list, which answers its lines: a
 * comic's read by its OCR, a picture's as crops that the thread's vision model reads here, one line at a time.
 */
async function executeRead(o: ImageTools, p: ImageArgs, signal?: AbortSignal) {
  refuseExtras(p, ["lines", "language"]);
  const as = p.as!;
  const call = o.call();
  const named = p.model?.trim() ? o.models.namedImageModels(call, "translate", p.model) : undefined;
  if (named && !named.ids.length) throw notNamed(p.model!, "translate", named);
  const first = p.host?.trim() ? hostModels(o, call, p, named?.ids) : named?.ids ?? [];
  const image = (await o.files.read(p.image!, MAX_INPUT_IMAGE_BYTES)).input;
  let attempted: Resolution | undefined;
  let out: Awaited<ReturnType<Models["readImage"]>>;
  try {
    out = await o.models.readImage(call, { image, as }, { signal, ...(first.length ? { first } : {}), beforeSend: async (r) => { attempted = r; checkSend(o, r); } });
  } catch (err) {
    if (err instanceof NoModel && err.name !== "Offline" && !attempted) {
      throw new Error(`${err.message}. Reading a picture's text needs a translation pipeline (Headless Koharu on a model host) on the Image translation list (Models, Tasks). Tell them; no other model stands in.`, { cause: err });
    }
    throw withModel(err, "read", attempted, signal);
  }
  o.models.recordCall(call.userId, { pool: call.pool, threadId: o.threadId, task: "image.translate", resolution: out.resolution, images: 0 });
  // Drops the scans the host has forgotten too, so the map stays bounded.
  for (const [k, v] of scans) if (Date.now() - v.at > SCAN_MS) scans.delete(k);
  scans.set(scanKey(o, p.image!), { offeringId: out.resolution.offering.id, scan: out.scan, lines: out.lines.length, at: Date.now() });
  let where = `${modelName(out.resolution.offering)} on ${out.resolution.endpoint.name}`;
  if (!out.lines.length) return { content: [{ type: "text" as const, text: `${where} found no text in ${p.image}.` }], details: {} };
  let lines = out.lines;
  if (as === "picture") {
    // The host found the lines; the thread's vision model reads them, no other model standing in.
    let read: { texts: string[]; model: string };
    try {
      read = await (o.readLines ? o.readLines(out.lines.map((l) => l.crop!), signal) : readLines(o, out.lines.map((l) => l.crop!), signal));
    } catch (err) {
      if (err instanceof NoModel && err.name !== "Offline") {
        throw new Error(`${err.message}. Reading a picture's lines needs a model with vision on the Look at images list (Models, Tasks). Tell them; no other model stands in.`, { cause: err });
      }
      throw err;
    }
    lines = out.lines.map((l, n) => ({ ...l, text: read.texts[n] ?? "" }));
    where = `${where} found them and ${read.model} read them`;
  }
  const listed = lines.map((l) => `${l.line}. ${[l.vertical ? "vertical" : "", l.kind === "sfx" ? "sound effect" : "", l.language ?? "",
    as === "picture" ? `box ${l.box[0]},${l.box[1]} ${l.box[2]}×${l.box[3]}` : ""].filter(Boolean).join(", ")}: ${JSON.stringify(l.text)}`);
  return { content: [{ type: "text" as const, text: `${where}: ${lines.length} line${lines.length === 1 ? "" : "s"} in ${p.image}, in reading order:\n${listed.join("\n")}\nThe reader can misread: fix a line from what you see before you translate it. Then call translate with this image and lines by number; this reading is kept for 15 minutes.` }], details: {} };
}

/** Translate: the agent's lines, by number, go back to the pipeline that read the picture, which letters them in. */
async function executeTranslate(o: ImageTools, p: ImageArgs, signal?: AbortSignal) {
  refuseExtras(p, ["model", "host", "as"]);
  const key = scanKey(o, p.image!), held = scans.get(key);
  if (!held || Date.now() - held.at > SCAN_MS) {
    scans.delete(key);
    throw new Error(`Read ${p.image} first (action read), then translate its numbered lines${held ? ": the last reading is more than 15 minutes old" : ""}.`);
  }
  const lines = (p.lines ?? []).map((l) => ({ line: l.line, to: l.to.trim(), ...(l.size !== undefined ? { size: l.size } : {}), ...(l.fit ? { fit: l.fit } : {}) }));
  const beyond = lines.filter((l) => l.line > held.lines).map((l) => l.line);
  if (beyond.length) throw new Error(`${p.image} has lines 1 to ${held.lines}; there is no line ${beyond.join(" or ")}.`);
  const call = o.call();
  let attempted: Resolution | undefined;
  let out: Awaited<ReturnType<Models["letterImage"]>>;
  try {
    out = await o.models.letterImage(call, { offeringId: held.offeringId, scan: held.scan, language: p.language!.trim(), lines }, { signal, beforeSend: async (r) => { attempted = r; checkSend(o, r); } });
  } catch (err) {
    // The host no longer holds the scan (it restarted, or let it go): only a new read gives lines to number.
    if (err instanceof HostRefused && err.code === "not_found") {
      scans.delete(key);
      throw new Error(`The host no longer holds the reading of ${p.image}. Read it again, then translate the new line numbers.`, { cause: err });
    }
    throw withModel(err, "translate", attempted, signal);
  }
  signal?.throwIfAborted();
  o.models.recordCall(call.userId, { pool: call.pool, threadId: o.threadId, task: "image.translate", resolution: out.resolution, images: 1 });
  const paths = await o.files.save([out.image]);
  const part: ImagePart = { type: "image", paths, model: out.resolution.label };
  const over = out.lettered.filter((l) => l.overflows);
  const fit = over.length
    ? ` Line${over.length === 1 ? "" : "s"} ${over.map((l) => `${l.line} (${l.size} px)`).join(", ")} run${over.length === 1 ? "s" : ""} past ${over.length === 1 ? "its" : "their"} balloon or box: translate ${over.length === 1 ? "it" : "each"} again alone, shorter, with a smaller size, or with fit shrink.`
    : "";
  const small = out.lettered.filter((l) => l.small && !l.overflows);
  const shrunk = small.length
    ? ` Line${small.length === 1 ? "" : "s"} ${small.map((l) => `${l.line} (${l.size} px)`).join(", ")} shrank under half ${small.length === 1 ? "its" : "their"} size to fit: check ${small.length === 1 ? "it reads" : "they read"}, and translate ${small.length === 1 ? "it" : "each"} again shorter if not.`
    : "";
  return { content: [{ type: "text" as const, text: `Lettered ${lines.length} line${lines.length === 1 ? "" : "s"} with ${modelName(out.resolution.offering)} on ${out.resolution.endpoint.name}. Saved ${paths.join(", ")}.${fit}${shrunk} Look at it against your translation before you show it.` },
    await shown(out.image.bytes, out.image.type, paths[0]!)], details: { image: part } };
}

/** Before a picture leaves for a model: images must be on, and a local-only thread never reaches a cloud model. */
function checkSend(o: ImageTools, r: Resolution) {
  if (!o.enabled()) throw new Error("Images are off in this thread.");
  if (r.endpoint.kind === "cloud" && isRestricted(o.call())) throw new CloudModelForbidden("This thread uses local models only.");
}

/**
 * A failed call says which model (a host's recipe by name) it reached and what came back,
 * so the agent can report it; an Offline error already lists what it tried.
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
 * An image as the agent's model sees it in a tool result: within 2,000 x 2,000 pixels and 4.5 MB of base64, as look and Pi's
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
  // Sorting the agent's own attempts calls no model: the files move inside the thread's images folder.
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
  if (p.action === "read") return executeRead(o, p, signal);
  if (p.action === "translate") return executeTranslate(o, p, signal);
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
  // A name that matches nothing is a guess or a slip: the call stops, so the agent asks rather than reports another model's image.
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
    // No create model takes references: changing an image is an edit, which the agent may have meant.
    if (err instanceof NoModel && err.name !== "Offline" && !attempted && request.action === "create" && request.references?.length) {
      throw new Error(`${err.message}. To change an image, use edit with it as image.`, { cause: err });
    }
    if (err instanceof HostRefused && err.code === "image_no_output") return {
      content: [{ type: "text" as const, text: err.message }], isError: true, details: { imageNoOutput: true } };
    if (!(err instanceof HostRefused) || err.code !== "image_refusal" || !attempted) throw withModel(err, p.action, attempted, signal);
    return { content: [{ type: "text" as const, text: err.message }], isError: true,
      details: { imageRefusal: { code: "image_refusal" as const, offeringId: attempted.offering.id, endpointId: attempted.endpoint.id } } };
  }
  signal?.throwIfAborted();
  const paths = await o.files.save(out.images);
  const part: ImagePart = { type: "image", paths, model: out.resolution.label, ...(p.action === "create" ? { tier: p.tier ?? "fast" } : {}) };
  const recorded = o.models.recordCall(call.userId, { pool: call.pool, threadId: o.threadId, task: imageTask(p.action, p.tier), resolution: out.resolution, images: out.images.length });
  // What the host measured of the job, for Status's speed: never the prompt or the picture.
  if (out.sampling) o.models.recordSampling(call.userId, recorded, { ...out.sampling, images: out.images.length, pixels: out.images[0]!.width * out.images[0]!.height });
  // Any fallback is said, so the agent can tell the person the model they got isn't the first choice.
  const passed = out.resolution.passedOver ?? [];
  const fellBack = passed.length ? ` Passed over first: ${passed.map(s => `${s.label} (${s.reason.replace(/^it /, "")})`).join("; ")}.` : "";
  // A batch that stopped partway says so: how many of the count it made, and why the rest weren't.
  const remaining = (p.count ?? 1) - out.images.length;
  const stop = out.stopCode === "image_refusal" ? { imageRefusal: { code: "image_refusal" as const,
    offeringId: out.resolution.offering.id, endpointId: out.resolution.endpoint.id, remaining } }
    : out.stopCode === "image_no_output" ? { imageNoOutput: true } : {};
  const cut = out.stopped ? ` Made ${out.images.length} of ${p.count ?? 1}: ${out.stopped}` : "";
  return { content: [{ type: "text" as const, text: `Made with ${modelName(out.resolution.offering)} on ${out.resolution.endpoint.name}${samplingUsed(p, out.unused)}.${cut}${unusedSaid(out.unused)}${seedsOf(out.images.map(i => i.seed))}${lorasUsed(out.loras)}${fellBack} Saved ${paths.join(", ")}.` },
    ...await Promise.all(out.images.map((i, n) => shown(i.bytes, i.type, paths[n]!)))], details: { image: part, ...stop } };
}

/**
 * A clip from the thread's Videos list: only a model host makes one, so nothing here goes to a cloud model. The
 * poster comes back as an image, so the agent can see its first frame.
 */
async function executeVideo(o: ImageTools, id: string, p: ImageArgs, signal?: AbortSignal, onProgress?: (p: JobProgress) => void) {
  if (p.action === "upscale_video") return executeUpscaleVideo(o, id, p, signal, onProgress);
  if (p.model?.trim()) throw new Error(`${p.action} doesn't take model: the thread's Videos list (Models, Tasks) picks it, its first model first. Leave model out, and tell them if they asked for another.`);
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
    const { path, video: v } = p.action === "extend" ? await o.files.saveExtended(p.video!, out.video, signal) : { path: await o.files.saveVideo(out.video), video: out.video };
    const video: VideoPart = { type: "video", path, model: out.resolution.label, width: v.width, height: v.height, duration: v.duration, audio: v.audio };
    const recorded = o.models.recordCall(call.userId, { pool: call.pool, threadId: o.threadId, task: "video", resolution: out.resolution, images: 1 });
    if (v.sampling) o.models.recordSampling(call.userId, recorded, { ...v.sampling, images: 1, pixels: v.width * v.height });
    const passed = out.resolution.passedOver ?? [];
    const fellBack = passed.length ? ` Passed over first: ${passed.map(s => `${s.label} (${s.reason.replace(/^it /, "")})`).join("; ")}.` : "";
    const text = `Made with ${modelName(out.resolution.offering)} on ${out.resolution.endpoint.name}: ${v.duration.toFixed(1)} s at ${v.width}×${v.height}${v.audio ? ", with sound" : ""}.${unusedSaid(v.unused)}${seedsOf([v.seed])}${lorasUsed(v.loras)}${fellBack} Saved ${path}.`;
    return { text, video, poster: v.poster };
  };
  // A clip holds the host's GPU for minutes: in the background the agent's turn ends, and the chat goes on.
  if (o.background) {
    // Its prompt names it, so the agent can tell clips that were made side by side apart.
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
    const path = await o.files.saveVideo(out.video);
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
