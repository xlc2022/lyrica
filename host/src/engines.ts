// The engines a host may have, by the IDs in host/engines.conf. install.sh
// passes the ones that run here as ENGINES; llama.cpp always does.
import type { TextModel } from "./library.ts";
import type { Server } from "./placement.ts";

export const ENGINE_NAMES = {
  llamacpp: "llama.cpp", comfyui: "ComfyUI", sdcpp: "stable-diffusion.cpp", vllm: "vLLM", whispercpp: "whisper.cpp",
  kokoro: "Kokoro", "qwen-tts": "Qwen3-TTS", koharu: "Headless Koharu", maya: "Project Maya",
} as const;
export type EngineId = keyof typeof ENGINE_NAMES;

export function enginesFromEnv(list: string | undefined): Set<EngineId> {
  const named = (list ?? "").split(",").filter((id): id is EngineId => Object.hasOwn(ENGINE_NAMES, id));
  return new Set<EngineId>(["llamacpp", ...named]);
}

/** The engine that runs a model here; `images` is the one that makes this host's images. */
export function engineOf(model: Pick<TextModel, "server" | "engine" | "qwenTts">, images: "comfyui" | "sdcpp" = "comfyui"): EngineId {
  if (model.engine === "maya") return "maya";
  if (model.server === "comfyui") return images;
  if (model.server === "speech") return model.qwenTts ? "qwen-tts" : "kokoro";
  return model.server;
}

/** The GPU settings' servers these engines run: images covers Koharu's picture work, and speech whisper.cpp's dictation. */
export function serversOf(engines: ReadonlySet<EngineId>): Server[] {
  const any = (...ids: EngineId[]) => ids.some((id) => engines.has(id));
  return [
    "llamacpp",
    ...(any("vllm") ? ["vllm" as const] : []),
    ...(any("comfyui", "sdcpp", "koharu") ? ["images" as const] : []),
    ...(any("kokoro", "qwen-tts", "whispercpp") ? ["speech" as const] : []),
  ];
}
