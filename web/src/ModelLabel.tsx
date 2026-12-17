import type { OfferingInfo } from "./api.ts";

/** A model that answers in text: never an image or video recipe or model, an upscaler, a speech model or an embedding (as lyricad picks chat models, core/src/models). */
export const isChatModel = (m: Pick<OfferingInfo, "recipe" | "image" | "edit" | "upscale" | "video" | "animate" | "motion" | "videoEdit" | "embedding" | "rerank" | "transcribe" | "speak" | "translates">) =>
  !m.recipe && !m.image && !m.edit && !m.upscale && !m.video && !m.animate && !m.motion && !m.videoEdit && !m.embedding && !m.rerank && !m.transcribe && !m.speak && !m.translates;

// Principle 1: copies with the same model ID still name the endpoint the user picks.
type NamedModel = Pick<OfferingInfo, "modelId" | "recipe" | "displayName">;
export const modelName = (m: NamedModel) => m.recipe ?? m.displayName ?? m.modelId;

/**
 * A model as a line shows it: a local model's ID is often its file's path, so only the file's name, without its
 * extension ("Qwen3.8-27B-UD-Q4_K_M"); the whole ID goes in a tooltip.
 */
export function shortModel(m: string | NamedModel): string {
  if (typeof m !== "string") return m.recipe ?? m.displayName ?? shortModel(m.modelId);
  return m.split("/").pop()!.replace(/\.(gguf|safetensors|bin)$/i, "") || m;
}

/** Whether every word of a search is in a model's name, ID, endpoint or kind. */
export const matchesModel = (q: string, m: NamedModel, ep: { name: string; kind: string }) => {
  const hay = `${modelName(m)} ${m.modelId} ${ep.name} ${ep.kind}`.toLowerCase();
  return q.trim().toLowerCase().split(/\s+/).every((w) => hay.includes(w));
};

/** `id` is the tooltip for a model shown by a name other than its ID (a recipe or custom name). */
export function ModelLabel({ model, endpoint, raw = false, id }: { model: string | NamedModel; endpoint: string; raw?: boolean; id?: string }) {
  if (typeof model !== "string") {
    if (model.displayName || model.recipe) id = model.modelId;
    model = modelName(model);
  }
  const short = id ? model : shortModel(model);
  const title = id ?? (short === model ? undefined : model);
  return <span className="model-label">{raw ? <code className="model-name">{model}</code> : <span className="model-name" title={title}>{short}</span>}<span className="model-endpoint muted" title={endpoint}> · {endpoint}</span></span>;
}
