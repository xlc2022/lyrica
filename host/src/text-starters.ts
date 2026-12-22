// The text, embedding, reranker, voice and dictation models worth starting with, each downloaded at a pinned
// revision into the models folder. Each is a file in host/starters/text/ (host/README.md, "Starters"); the
// dashboard and Lyrica's Download text model page both read this list (host/API.md, "Text starters"). Image
// starters are recipes (recipes.ts).
import { join } from "node:path";
import { HostError } from "./http.ts";
import type { Engine, StarterSampling, TextModel } from "./library.ts";
import { COMPANIONS } from "./maya.ts";
import { loadTextStarterFiles, STARTERS_DIR, type TextStarterFile } from "./starters.ts";

type StarterServer = TextStarterFile["server"];

export interface TextStarter {
  /** A short, stable id for the API: the file's name. */
  id: string;
  /** The model id it gets once downloaded: its first file for llama.cpp and whisper.cpp, its folder for vLLM and speech. */
  model: string;
  name: string;
  /** A model's sizes share `variantOf`, each with its own `variant` label. */
  variantOf?: string;
  variant?: string;
  kind: TextStarterFile["kind"];
  server: StarterServer;
  /** It sees images: a projector file or Maya's vision companion says so, or the file does (a safetensors model with its vision tower). */
  vision: boolean;
  /** Served by Maya in llama.cpp's place: listed only on a host with it (install.sh --maya), and fits across its GPUs. */
  engine?: Engine;
  repo: string;
  revision: string;
  /** Its own files' paths in the repository. */
  files: string[];
  /** Files from Maya's companions, each from its own pinned repository. */
  companions: { repo: string; revision: string; files: string[] }[];
  /** Bytes still needed if llama.cpp has the weights alone. */
  projectorSize?: number;
  /** Bytes to download, its companions' included. */
  size: number;
  /** GPU memory it wants loaded, in bytes. */
  needs: number;
  /** Its publisher's sampling, which the host gives the downloaded model's requests. */
  sampling?: StarterSampling;
}

const GiB = 2 ** 30;

export function textStarters(dir: string, order?: string): TextStarter[] {
  return loadTextStarterFiles(dir, COMPANIONS, order).map((s) => ({
    id: s.id, name: s.name, ...(s.variantOf ? { variantOf: s.variantOf, variant: s.variant } : {}), kind: s.kind, server: s.server,
    ...(s.engine ? { engine: s.engine } : {}),
    vision: s.vision ?? (s.files.some((f) => f.path.includes("mmproj")) || s.companions.some((c) => c.files.some((f) => f.use === "vision"))),
    model: `lyrica/huggingface/${s.repo}${s.server === "llamacpp" || s.server === "whispercpp" ? `/${s.files[0]!.path}` : ""}`,
    repo: s.repo, revision: s.revision, files: s.files.map((f) => f.path),
    companions: s.companions.map((c) => ({ repo: c.repo, revision: c.revision, files: c.files.map((f) => f.path) })),
    ...(s.server === "llamacpp" && !s.engine ? { projectorSize: s.files.find((f) => f.path.includes("mmproj"))?.size } : {}),
    size: [...s.files, ...s.companions.flatMap((c) => c.files)].reduce((n, f) => n + f.size, 0),
    needs: Math.round(s.needsGiB * GiB),
    ...(s.sampling ? { sampling: s.sampling } : {}),
  }));
}

export const TEXT_STARTERS: TextStarter[] = textStarters(join(STARTERS_DIR, "text"), join(STARTERS_DIR, "text-order.json"));

const SAMPLING = new Map(TEXT_STARTERS.flatMap((s) => (s.sampling ? [[s.model, s.sampling] as const] : [])));

/** The model with its starter's sampling, where it is a starter's download and the starter names it: over what its file says. */
export function withStarterSampling(m: TextModel): TextModel {
  const s = SAMPLING.get(m.id);
  if (!s) return m;
  const { thinkingOff: _, ...sampling } = s;
  return { ...m, sampling, starterSampling: s };
}

/** What the host's status says that decides which starters it lists and whether each fits. */
export interface StarterHost {
  servers: string[];
  cpuServers: string[];
  dictation: "vllm" | "whispercpp";
  /** Maya, where install.sh added it. */
  engines?: string[];
  gpus: { vram: { total: number }; settings: { servers: string[]; keepFree: number; excluded: boolean } }[];
  systemRam?: { allowance: number } | null;
  machine?: { memory: number } | null;
}

/** A starter as the API lists it. */
export interface ListedStarter {
  id: string;
  model: string;
  name: string;
  variantOf?: string;
  variant?: string;
  kind: TextStarter["kind"];
  server: StarterServer;
  engine?: Engine;
  vision: boolean;
  repo: string;
  size: number;
  needs: number;
  /** `here` once the model and its companions are present. */
  state: "here" | "downloading" | "available";
  /** Where it would run: GPUs, GPUs and the System RAM allowance (llama.cpp only), the CPU, or nowhere here. */
  fits: "gpu" | "ram" | "cpu" | "too_big";
}

/**
 * The starters this host can serve (its servers run them, on a GPU or the CPU), each with its state here.
 * llama.cpp splits a model over every GPU that allows it and can keep the rest in the System RAM allowance;
 * the other servers use one GPU.
 */
export function listStarters(host: StarterHost, models: Pick<TextModel, "id" | "mmproj" | "mayaParts">[], inFlight: Pick<Set<string>, "has">): ListedStarter[] {
  const rooms = (server: StarterServer) => host.gpus
    .filter((g) => !g.settings.excluded && g.settings.servers.includes(server === "whispercpp" ? "speech" : server))
    .map((g) => g.vram.total - g.settings.keepFree);
  // llama.cpp (Maya too) takes the GPUs together; the others one GPU.
  const room = (s: TextStarter) => s.server === "llamacpp" ? rooms(s.server).reduce((a, b) => a + b, 0) : Math.max(0, ...rooms(s.server));
  const ram = host.systemRam?.allowance ?? 0;
  const serves = (s: TextStarter) => (s.kind !== "transcribe" || s.server === host.dictation)
    && (!s.engine || (host.engines ?? []).includes(s.engine))
    && (s.server === "whispercpp" || host.servers.includes(s.server) || host.cpuServers.includes(s.server));
  return TEXT_STARTERS.filter(serves).map((s) => {
    const prefix = `lyrica/huggingface/${s.repo}/`;
    const model = models.find((m) => m.id === s.model);
    const missingProjector = model && !model.mmproj && s.projectorSize;
    const complete = model && !missingProjector && (!s.engine || !model.mayaParts || Object.values(model.mayaParts).every(Boolean));
    // A shared projector or direction alone doesn't mean another variant's weights are coming.
    const pending = s.files.some((f) => inFlight.has(prefix + f) && (model || !f.includes("mmproj")))
      || (model && s.companions.some((c) => c.files.some((f) => inFlight.has(`lyrica/huggingface/${c.repo}/${f}`))));
    const state = complete ? "here" : pending ? "downloading" : "available";
    const fits = host.cpuServers.includes(s.server) ? "cpu" : s.needs <= room(s) ? "gpu"
      : s.server === "llamacpp" && !s.engine && s.needs <= room(s) + ram ? "ram"
      // Maya keeps what its GPUs don't hold in its own RAM, outside the allowance (host/README.md, "Project Maya"),
      // and measures what it needs against VRAM and RAM together, as its setup does.
      : s.engine === "maya" && s.needs <= room(s) + (host.machine?.memory ?? 0) ? "ram" : "too_big";
    return {
      id: s.id, model: s.model, name: s.name, ...(s.variantOf ? { variantOf: s.variantOf, variant: s.variant } : {}),
      kind: s.kind, server: s.server, ...(s.engine ? { engine: s.engine } : {}), vision: s.vision, repo: s.repo, size: missingProjector || s.size, needs: s.needs, state, fits,
    };
  });
}

/** Maya and llama.cpp find companions beside the weights. Keep shared and partial downloads together. */
export function starterFolder(s: TextStarter, existing: string | undefined, selected: unknown, destination: (path: string) => string | undefined) {
  if (!s.engine && !s.projectorSize) return selected;
  const files = [...s.files, ...s.companions.filter((c) => c.repo === s.repo).flatMap((c) => c.files)];
  existing ??= files.map((f) => destination(`lyrica/huggingface/${s.repo}/${f}`)).find(Boolean);
  if (existing === undefined) return selected;
  if (selected !== undefined && selected !== existing) throw new HostError(409, "folder", `Choose ${existing} to install the remaining files beside ${s.name}.`);
  return existing;
}

/** One listing and one destination per pinned repository, including Nano's shared files. */
export function starterGroups(s: TextStarter) {
  const groups = new Map<string, TextStarter["companions"][number]>();
  for (const { repo, revision, files } of [...s.companions, s]) {
    const key = `${repo}@${revision}`;
    const group = groups.get(key) ?? { repo, revision, files: [] };
    group.files.push(...files);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** The files to download for a starter, from the repository's listing at its revision; refuses one the repository no longer has. */
export function starterFiles(s: Pick<TextStarter, "repo" | "files">, listing: { files: { path: string; allowed?: boolean; present?: boolean }[] }): string[] {
  const blocked = listing.files.find((f) => s.files.includes(f.path) && f.allowed === false && !f.present);
  if (blocked) throw new HostError(403, "refused", `This host cannot download ${blocked.path}.`);
  const missing = s.files.filter((f) => !listing.files.some((x) => x.path === f));
  if (missing.length) throw new HostError(409, "starter_gone", `${s.repo} no longer has ${missing.join(", ")}.`);
  return listing.files.filter((f) => f.allowed !== false && !f.present && s.files.includes(f.path)).map((f) => f.path);
}
