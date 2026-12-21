import type { OfferingInfo } from "./api.ts";

/** A model that answers in text: never an image or video recipe or model, an upscaler, a speech model or an embedding (as lyricad picks chat models, core/src/models). */
export const isChatModel = (m: Pick<OfferingInfo, "recipe" | "image" | "edit" | "upscale" | "video" | "animate" | "motion" | "videoEdit" | "embedding" | "rerank" | "transcribe" | "speak" | "translates">) =>
  !m.recipe && !m.image && !m.edit && !m.upscale && !m.video && !m.animate && !m.motion && !m.videoEdit && !m.embedding && !m.rerank && !m.transcribe && !m.speak && !m.translates;

// Principle 1: copies with the same model ID still name the endpoint the user picks.
type NamedModel = Pick<OfferingInfo, "modelId" | "recipe" | "displayName">;
export const modelName = (m: NamedModel) => m.recipe ?? m.displayName ?? m.modelId;

const WEIGHTS = /\.(gguf|safetensors|bin)$/i;
/** A split model's shard suffix, "-00001-of-00006". */
const SHARD = /-\d{5}-of-\d{5}$/;
/** A quantisation or number format at the end of a file's name: "Q4_K_M", "UD-Q2_K_XL", "IQ2_XXS", "BF16", "MXFP4_MOE". */
const QUANT = /[-_.]((?:UD-)?(?:I?Q\d(?:_[A-Z0-9]+)*|BF16|F16|F32|FP8|FP16|MXFP4(?:_MOE)?|NVFP4|AWQ|GPTQ|INT[48]))$/i;

/**
 * A model ID's name and quantisation. A local file's ID is its path: the name is its file's name without the
 * folders, extension, shard suffix and quantisation, with dashes as spaces ("DeepSeek V4.1 Flash 1214 Maya S");
 * any other ID keeps its last part as written.
 */
export function modelParts(id: string): { name: string; quant?: string } {
  const last = id.split("/").pop() || id;
  const file = WEIGHTS.test(last);
  const stem = last.replace(WEIGHTS, "").replace(SHARD, "");
  const q = QUANT.exec(stem);
  const name = (q ? stem.slice(0, q.index) : stem) || stem;
  return { name: file ? name.replaceAll(/[-_]+/g, " ").trim() || name : name, ...(q && q.index > 0 ? { quant: q[1] } : {}) };
}

/**
 * A model as a line shows it: its name and quantisation ("DeepSeek V4.1 Flash · IQ2_XXS"), from `modelParts`;
 * the whole ID goes in a tooltip. A recipe or custom name is shown as it is.
 */
export function shortModel(m: string | NamedModel): string {
  if (typeof m !== "string") return m.recipe ?? m.displayName ?? shortModel(m.modelId);
  const { name, quant } = modelParts(m);
  return quant ? `${name} · ${quant}` : name;
}

/** A label (`[shared.]<endpoint>/<model>`) split into its endpoint's name and its model ID; a label with no endpoint is all model. */
export function labelParts(label: string): { endpoint?: string; model: string } {
  const slash = label.indexOf("/");
  if (slash < 1) return { model: label };
  return { endpoint: label.slice(0, slash).replace(/^shared\./, ""), model: label.slice(slash + 1) };
}

/** A label as a line shows it: "<short model> · <endpoint>". */
export function shortLabel(label: string): string {
  const { endpoint, model } = labelParts(label);
  return endpoint ? `${shortModel(model)} · ${endpoint}` : shortModel(model);
}

/** Whether every word of a search is in a model's name, ID, endpoint or kind. */
export const matchesModel = (q: string, m: NamedModel, ep: { name: string; kind: string }) => {
  const hay = `${modelName(m)} ${m.modelId} ${ep.name} ${ep.kind}`.toLowerCase();
  return q.trim().toLowerCase().split(/\s+/).every((w) => hay.includes(w));
};

/** `id` is the tooltip for a model shown by a name other than its ID (a recipe or custom name). */
export function ModelLabel({ model, endpoint, id }: { model: string | NamedModel; endpoint: string; id?: string }) {
  if (typeof model !== "string") {
    if (model.displayName || model.recipe) id = model.modelId;
    model = modelName(model);
  }
  const short = id ? model : shortModel(model);
  const title = id ?? (short === model ? undefined : model);
  return <span className="model-label"><span className="model-name" title={title}>{short}</span><span className="model-endpoint muted" title={endpoint}> · {endpoint}</span></span>;
}
