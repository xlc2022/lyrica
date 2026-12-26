// The engines a host may have, by the IDs in host/engines.conf. install.sh
// passes the ones that run here as ENGINES; llama.cpp always does.
import { readFileSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { HostError, invalid } from "./http.ts";
import type { TextModel } from "./library.ts";
import type { Server } from "./placement.ts";

export const ENGINE_NAMES = {
  llamacpp: "llama.cpp", comfyui: "ComfyUI", sdcpp: "stable-diffusion.cpp", vllm: "vLLM", whispercpp: "whisper.cpp",
  kokoro: "Kokoro", "qwen-tts": "Qwen3-TTS", koharu: "Headless Koharu", maya: "Project Maya", strata: "Strata",
} as const;
export type EngineId = keyof typeof ENGINE_NAMES;

/** The refusal for a model whose engine isn't here; `name` is the engine's. */
export const notInstalled = (name: string) => `${name} isn't installed on this host. Install it under Engines, on the host's dashboard or its card in Lyrica.`;

export function enginesFromEnv(list: string | undefined): Set<EngineId> {
  const named = (list ?? "").split(",").filter((id): id is EngineId => Object.hasOwn(ENGINE_NAMES, id));
  return new Set<EngineId>(["llamacpp", ...named]);
}

/** The engine that runs a model here; `images` is the one that makes this host's images. */
export function engineOf(model: Pick<TextModel, "server" | "engine" | "qwenTts">, images: "comfyui" | "sdcpp" = "comfyui"): EngineId {
  if (model.engine) return model.engine;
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

/** One engine this machine offers, as install.sh wrote it (engines.sh, engines_json); sizes are GiB, null when nobody has measured them. */
interface OfferedEngine { id: string; name: string; runs: string; download: number | null; disk: number | null; reason?: string }
interface EnginesFile { asked: boolean; locked?: string; engines: OfferedEngine[]; wanted: string[] }

/** Which engines this machine offers and which were chosen: the updater's status/engines.json, written by install.sh. */
export class EngineChoice {
  private readonly file: string;
  /** `root`: a folder on the drive Docker keeps its images on, as this container's own root is. */
  private readonly root: string;
  constructor(updateDir: string, root = "/") {
    this.file = join(updateDir, "status", "engines.json");
    this.root = root;
  }

  read(): EnginesFile | null {
    try {
      return JSON.parse(readFileSync(this.file, "utf8")) as EnginesFile;
    } catch {
      return null;
    }
  }

  /** Whether this machine can run the engine, by its hardware, installed or not. */
  offers(id: EngineId): boolean {
    return !!this.read()?.engines.some((e) => e.id === id && !e.reason);
  }

  /** Free bytes on Docker's drive. */
  free(): number | null {
    try {
      const s = statfsSync(this.root);
      return s.bavail * s.bsize;
    } catch {
      return null;
    }
  }

  /**
   * The list for the updater from the one asked for, or null when it is the choice already and `running`, the engines
   * this host runs, agrees: a change cut off partway leaves the choice ahead of them. An engine chosen before that
   * can't run here now stays chosen, as does one this release doesn't know.
   */
  change(list: unknown, running: readonly string[]): string[] | null {
    const file = this.read();
    if (!file) throw new HostError(409, "unavailable", "Run install.sh on the host once to change engines from here.");
    if (file.locked) throw new HostError(409, "unavailable", file.locked);
    if (!Array.isArray(list) || list.some((id) => typeof id !== "string")) throw invalid("engines must be a list of engine IDs.");
    const offered = new Map(file.engines.map((e) => [e.id, e]));
    const next = [...new Set(list as string[])].filter((id) => id !== "llamacpp");
    for (const id of next) {
      const e = offered.get(id);
      if (!e) throw invalid("engines names an engine this host doesn't offer.");
      if (e.reason && !file.wanted.includes(id)) throw new HostError(409, "unavailable", `${e.name} ${e.reason}.`);
    }
    next.push(...file.wanted.filter((id) => !next.includes(id) && (offered.get(id)?.reason || !offered.has(id))));
    const added = next.filter((id) => !file.wanted.includes(id)).map((id) => offered.get(id)!);
    const due = file.wanted.filter((id) => offered.has(id) && !offered.get(id)!.reason);
    const inStep = due.every((id) => running.includes(id)) && running.every((id) => id === "llamacpp" || due.includes(id));
    if (!added.length && next.length === file.wanted.length && inStep) return null;
    const need = added.reduce((n, e) => n + (e.disk ?? 3 * (e.download ?? 0)), 0);
    const free = this.free();
    if (free !== null && need * 2 ** 30 > free) {
      throw new HostError(409, "no_space", `${added.map((e) => e.name).join(" and ")} ${added.length === 1 ? "needs" : "need"} ${Math.ceil(need)} GiB on Docker's drive, which has ${Math.floor(free / 2 ** 30)} GiB free.`);
    }
    return next;
  }
}
