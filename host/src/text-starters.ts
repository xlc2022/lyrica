// The text, embedding, reranker, voice and dictation models worth starting with, each downloaded at a pinned
// revision into the models folder. Each is a file in host/starters/text/ (host/README.md, "Starters"); the
// dashboard and Lyrica's Download text model page both read this list (host/API.md, "Text starters"). Image
// starters are recipes (recipes.ts).
import type { EngineId } from "./engines.ts";
import { basename, join } from "node:path";
import { HostError } from "./http.ts";
import type { Engine, StarterSampling, TextModel } from "./library.ts";
import { DRAFT_FILE, isCompanion } from "./gguf.ts";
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
  /** Served by Maya or Strata in llama.cpp's place: listed only on a host with that engine. Maya fits across the GPUs; Strata uses one V100-class GPU. */
  engine?: Engine;
  /** Listed only on a host with this maker's GPUs: the image its server runs from differs by maker. */
  vendor?: "nvidia";
  repo: string;
  revision: string;
  /** Its own files' paths in the repository. */
  files: string[];
  /** Files from its companions (Maya's, a vLLM model's draft, or Strata's draft and projector), each from its own pinned repository. */
  companions: { repo: string; revision: string; files: string[] }[];
  /** Exact companion paths in the models folder, independent of serving overrides. */
  projector?: { path: string; size: number };
  draft?: { path: string; size: number; files?: { path: string; size: number }[] };
  /** Bytes to download, its companions' included. */
  size: number;
  /** GPU memory it wants loaded, in bytes. */
  needs: number;
  /** Its publisher's sampling, which the host gives the downloaded model's requests. */
  sampling?: StarterSampling;
}

const GiB = 2 ** 30;

function pinnedCompanions(s: TextStarterFile) {
  if (s.engine === "maya") return {};
  const prefix = `lyrica/huggingface/${s.repo}/`;
  const own = s.files.find((f) => f.path.includes("mmproj"));
  const eyes = own ? undefined : s.companions.flatMap((c) => c.files.map((f) => ({ ...f, repo: c.repo }))).find((f) => f.use === "vision");
  const projector = own ? { path: prefix + own.path, size: own.size } : eyes && { path: `lyrica/huggingface/${eyes.repo}/${eyes.path}`, size: eyes.size };
  const file = s.files.find((f) => DRAFT_FILE.test(basename(f.path)));
  const assistant = s.companions.find((c) => c.files.some((f) => f.use === "draft"));
  return {
    ...(projector ? { projector } : {}),
    ...(file ? { draft: { path: prefix + file.path, size: file.size } }
      // llama.cpp loads the draft's one file, vLLM its folder.
      : assistant && s.server === "llamacpp" ? { draft: { path: `lyrica/huggingface/${assistant.repo}/${assistant.files[0]!.path}`, size: assistant.files[0]!.size } }
      : assistant ? { draft: { path: `lyrica/huggingface/${assistant.repo}`, files: assistant.files, size: assistant.files.reduce((n, f) => n + f.size, 0) } } : {}),
  };
}

export function textStarters(dir: string, order?: string): TextStarter[] {
  return loadTextStarterFiles(dir, COMPANIONS, order).map((s) => ({
    id: s.id, name: s.name, ...(s.variantOf ? { variantOf: s.variantOf, variant: s.variant } : {}), kind: s.kind, server: s.server,
    ...(s.engine ? { engine: s.engine } : {}),
    ...(s.vendor ? { vendor: s.vendor } : {}),
    vision: s.vision ?? (s.files.some((f) => f.path.includes("mmproj")) || s.companions.some((c) => c.files.some((f) => f.use === "vision"))),
    model: `lyrica/huggingface/${s.repo}${s.server === "llamacpp" || s.server === "whispercpp" ? `/${s.files[0]!.path}` : ""}`,
    repo: s.repo, revision: s.revision, files: s.files.map((f) => f.path),
    companions: s.companions.map((c) => ({ repo: c.repo, revision: c.revision, files: c.files.map((f) => f.path) })),
    ...pinnedCompanions(s),
    size: [...s.files, ...s.companions.flatMap((c) => c.files)].reduce((n, f) => n + f.size, 0),
    needs: Math.round(s.needsGiB * GiB),
    ...(s.sampling ? { sampling: s.sampling } : {}),
  }));
}

export const TEXT_STARTERS: TextStarter[] = textStarters(join(STARTERS_DIR, "text"), join(STARTERS_DIR, "text-order.json"));

const BY_MODEL = new Map(TEXT_STARTERS.map((s) => [s.model, s]));
export const starterByModel = (id: string) => BY_MODEL.get(id);

// Some fine-tunes use their base model's draft under its original name.
const DRAFT_NAMES = new Map(TEXT_STARTERS.flatMap((s) =>
  s.server === "llamacpp" && s.draft ? [[basename(s.model), basename(s.draft.path)] as const] : []));
export const starterDraftName = (file: string) => DRAFT_NAMES.get(file);

/** The model with its starter's sampling, where it is a starter's download and the starter names it: over what its file says. */
export function withStarterSampling(m: TextModel): TextModel {
  const s = starterByModel(m.id)?.sampling;
  if (!s) return m;
  const { thinkingOff: _, ...sampling } = s;
  return { ...m, sampling, starterSampling: s };
}

/** What the host's status says that decides which starters it lists and whether each fits. */
export interface StarterHost {
  servers: string[];
  cpuServers: string[];
  /** Maya and Strata, where they're installed. */
  engines?: string[];
  /** The engines installed here (engines.ts); not given, the servers decide. */
  installed?: string[];
  /** The engines that aren't, and can be installed from Lyrica or the dashboard: their starters are listed too. */
  installable?: string[];
  backend?: string | null;
  /** The GPUs Strata can use, by index. */
  strataGpus?: number[];
  gpus: { index?: number; vendor?: string; vram: { total: number }; settings: { servers: string[]; keepFree: number; excluded: boolean } }[];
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
  /** The engine it needs that isn't installed here, by ID. */
  missing?: EngineId;
}

/** The engine that serves a starter. */
const engineOfStarter = (s: TextStarter): EngineId => s.engine
  ?? (s.server !== "speech" ? s.server : s.repo.startsWith("Qwen/Qwen3-TTS") ? "qwen-tts" : "kokoro");

/**
 * The starters this host can serve (its servers run them, on a GPU or the CPU), each with its state here.
 * llama.cpp splits a model over every GPU that allows it and can keep the rest in the System RAM allowance;
 * the other servers use one GPU.
 */
export function listStarters(host: StarterHost, models: Pick<TextModel, "id" | "mmproj" | "mtp" | "missingDraftBytes" | "mayaParts">[], inFlight: Pick<Set<string>, "has">, projectors?: ReadonlySet<string>): ListedStarter[] {
  /** The engine a starter lacks here and could have. */
  const lacks = (s: TextStarter): EngineId | undefined => {
    const id = engineOfStarter(s);
    return host.installed && !host.installed.includes(id) && host.installable?.includes(id) ? id : undefined;
  };
  // A GPU's settings name only the servers here, so a missing engine's could be on any GPU in use.
  const rooms = (server: StarterServer, absent: boolean, only?: number[]) => host.gpus
    .filter((g) => (!only || only.includes(g.index!)) && !g.settings.excluded && (absent || g.settings.servers.includes(server === "whispercpp" ? "speech" : server)))
    .map((g) => g.vram.total - g.settings.keepFree);
  // llama.cpp (Maya too) takes the GPUs together; the others one GPU, which for Strata is a V100-class one.
  const room = (s: TextStarter) => s.server === "llamacpp" && s.engine !== "strata" ? rooms(s.server, false).reduce((a, b) => a + b, 0) : Math.max(0, ...rooms(s.server, !!lacks(s), s.engine === "strata" ? host.strataGpus ?? [] : undefined));
  const ram = host.systemRam?.allowance ?? 0;
  const serves = (s: TextStarter) => (!s.vendor || host.gpus.some((g) => g.vendor === s.vendor))
    && (!!lacks(s) || ((!s.engine || (host.engines ?? []).includes(s.engine))
      && (s.server !== "speech" || !host.installed || host.installed.includes(engineOfStarter(s)))
      && (s.server === "whispercpp" ? !!host.installed?.includes("whispercpp") : host.servers.includes(s.server) || host.cpuServers.includes(s.server))));
  return TEXT_STARTERS.filter(serves).map((s) => {
    const prefix = `lyrica/huggingface/${s.repo}/`;
    const model = models.find((m) => m.id === s.model);
    // Bytes of what goes with the weights and isn't here: its projector, its draft.
    const projector = s.projector;
    const hasProjector = !projector || (projectors?.has(projector.path) ?? model?.mmproj === projector.path);
    const missing = (model && !hasProjector ? projector.size : 0)
      + (model && s.draft && model.mtp !== s.draft.path ? model.missingDraftBytes ?? s.draft.size : 0);
    const complete = model && !missing && (!s.engine || !model.mayaParts || Object.values(model.mayaParts).every(Boolean));
    // A shared projector, draft or direction alone doesn't mean another variant's weights are coming.
    const pending = s.files.some((f) => inFlight.has(prefix + f) && (model || !isCompanion(f)))
      || (model && s.companions.some((c) => c.files.some((f) => inFlight.has(`lyrica/huggingface/${c.repo}/${f}`))));
    const state = complete ? "here" : pending ? "downloading" : "available";
    const absent = lacks(s);
    const fits = host.cpuServers.includes(s.server) || (absent === "kokoro" && host.backend !== "cuda") ? "cpu" : s.needs <= room(s) ? "gpu"
      : s.server === "llamacpp" && !s.engine && s.needs <= room(s) + ram ? "ram"
      // Maya keeps what its GPUs don't hold in its own RAM, outside the allowance (host/README.md, "Project Maya"),
      // and measures what it needs against VRAM and RAM together, as its setup does.
      : s.engine === "maya" && s.needs <= room(s) + (host.machine?.memory ?? 0) ? "ram" : "too_big";
    return {
      id: s.id, model: s.model, name: s.name, ...(s.variantOf ? { variantOf: s.variantOf, variant: s.variant } : {}),
      kind: s.kind, server: s.server, ...(s.engine ? { engine: s.engine } : {}), vision: s.vision, repo: s.repo, size: missing || s.size, needs: s.needs, state, fits, ...(absent ? { missing: absent } : {}),
    };
  });
}

/** The servers find companions beside the weights, or in the same models folder. Keep shared and partial downloads together. */
export function starterFolder(s: TextStarter, existing: string | undefined, selected: unknown, destination: (path: string) => string | undefined) {
  if (!s.engine && !s.projector && !s.draft && !s.companions.length) return selected;
  // An assistant from a separate repository can live on another drive.
  const files = [s, ...s.companions.filter((c) => c.repo === s.repo)].flatMap((c) => c.files.map((f) => `lyrica/huggingface/${c.repo}/${f}`));
  existing ??= files.map((f) => destination(f)).find(Boolean);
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
