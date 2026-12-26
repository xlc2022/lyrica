// Starters ship as one JSON file each in host/starters/ (host/README.md, "Starters"): image/ for image and
// video recipes, text/ for chat, embedding, reranker, voice and dictation models, companions/ for the
// extra files Maya wants beside some of them and the drafts vLLM models take from a repository of their own, and koharu/ for Headless Koharu's files. The file name is the starter's id. Each folder's schema
// (host/starters/*.schema.json) describes the fields for editors; the checks here are the ones the host
// enforces. A file that fails them stops the host with its name and the field, rather than being skipped.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ROLES } from "./parts.ts";
import type { Engine, StarterSampling } from "./library.ts";
import { checkDefault, DEFAULT_KEYS, type Starter } from "./recipes.ts";
import type { Template } from "./templates.ts";

export const STARTERS_DIR = new URL("../starters/", import.meta.url).pathname;

type Json = Record<string, unknown>;

/** One field's rule: whether it must be there, the test its value passes, and what the test asks for. */
type Rule = [required: boolean, test: (v: unknown) => boolean, what: string];

const text = (max = 200): Rule[1] => (v) => typeof v === "string" && v.length > 0 && v.length <= max;
const oneOf = (values: readonly string[]): Rule[1] => (v) => values.includes(v as string);
const positive: Rule[1] = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
const bytes: Rule[1] = (v) => Number.isSafeInteger(v) && (v as number) >= 0;
const sha256: Rule[1] = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const revision: Rule[1] = (v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
const repo: Rule[1] = (v) => typeof v === "string" && /^[\w.-]{1,96}\/[\w.-]{1,96}$/.test(v);
/** A Hugging Face repository that can also be a dataset: datasets/owner/name. */
const hubRepo: Rule[1] = (v) => typeof v === "string" && /^(datasets\/)?[\w.-]{1,96}\/[\w.-]{1,96}$/.test(v);
const civitaiModel: Rule[1] = (v) => typeof v === "string" && /^\d{1,12}$/.test(v);
// A path inside a repository: no absolute path, no `..`, no backslash.
const repoPath: Rule[1] = (v) => typeof v === "string" && v.length <= 512 && !v.startsWith("/") && !v.includes("\\") && !v.split("/").includes("..") && !v.split("/").includes("");
const list = (min = 0): Rule[1] => (v) => Array.isArray(v) && v.length >= min;
const NOTES: Rule = [false, text(4000), "text of at most 4000 characters"];
const SCHEMA: Rule = [false, (v) => typeof v === "string", "the path of the folder's schema"];

class StarterFileError extends Error {}

function check(file: string, where: string, o: unknown, rules: Record<string, Rule>): Json {
  const at = where ? `${file}, ${where}` : file;
  if (typeof o !== "object" || o === null || Array.isArray(o)) throw new StarterFileError(`${at}: must be an object.`);
  for (const k of Object.keys(o)) if (!(k in rules)) throw new StarterFileError(`${at}: unknown field "${k}".`);
  for (const [k, [required, test, what]] of Object.entries(rules)) {
    const v = (o as Json)[k];
    if (v === undefined) {
      if (required) throw new StarterFileError(`${at}: "${k}" is missing.`);
    } else if (!test(v)) throw new StarterFileError(`${at}: "${k}" must be ${what}.`);
  }
  return o as Json;
}

/** Each starter file in a folder, read as JSON, with its id (the file name), in id order. */
function read(dir: string): { id: string; file: string; body: Json }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => {
    const file = join(dir, f);
    const id = f.slice(0, -5);
    if (!/^[a-z0-9][a-z0-9.-]{0,79}$/.test(id)) throw new StarterFileError(`${file}: the name must be lower-case letters, digits, dots and dashes, at most 80.`);
    let body: Json;
    try {
      body = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      throw new StarterFileError(`${file}: ${(e as Error).message}`);
    }
    return { id, file, body };
  });
}

const VARIANT_RULES: Record<string, Rule> = {
  variantOf: [false, text(), "the model's name, shared by its variants"],
  variant: [false, text(40), "this variant's label"],
};
function variantPair(file: string, o: Json) {
  if ((o.variantOf === undefined) !== (o.variant === undefined)) throw new StarterFileError(`${file}: "variantOf" and "variant" go together.`);
}

/* ---- Companions: extra files from a pinned repository that Maya wants beside a model, or the draft of a vLLM or llama.cpp model ---- */

export interface CompanionFile {
  path: string;
  size: number;
  sha256?: string;
  /** What it is for: the draft model (Maya's DSpark, or a DFlash one), vision, or Maya's refusal direction. */
  use: "draft" | "vision" | "direction";
}

export interface Companion {
  id: string;
  /** Maya's name for the model family; a refusal direction's `maya.ablate.model` says the same. */
  family: string;
  repo: string;
  revision: string;
  files: CompanionFile[];
}

const HUB_FILE: Record<string, Rule> = {
  path: [true, repoPath, "a path inside the repository"],
  size: [true, bytes, "the file's size in bytes"],
  sha256: [false, sha256, "the file's SHA-256, 64 lower-case hex digits (only Git LFS files have one)"],
};

export function loadCompanions(dir: string): Companion[] {
  return read(dir).map(({ id, file, body }) => {
    const o = check(file, "", body, {
      $schema: SCHEMA, notes: NOTES,
      family: [true, text(80), "Maya's name for the model family"],
      repo: [true, repo, "a Hugging Face repository, owner/name"],
      revision: [true, revision, "the commit to download, 40 hex digits"],
      files: [true, list(1), "a list of at least one file"],
    });
    const files = (o.files as unknown[]).map((f, i) => check(file, `files[${i}]`, f, {
      ...HUB_FILE, use: [true, oneOf(["draft", "vision", "direction"]), "draft, vision or direction"],
    }) as unknown as CompanionFile);
    if (files.filter((f) => f.use === "direction").length > 1) throw new StarterFileError(`${file}: only one file can be the direction.`);
    return { id, family: o.family as string, repo: o.repo as string, revision: o.revision as string, files };
  });
}

/* ---- Text starters: chat, embedding, reranker, voice and dictation models ---- */

export const TEXT_KINDS = ["chat", "embedding", "rerank", "speak", "transcribe"] as const;
export const TEXT_SERVERS = ["llamacpp", "vllm", "speech", "whispercpp"] as const;

/** A text starter's file as written, before the host works out its model id and size (text-starters.ts). */
export interface TextStarterFile {
  id: string;
  name: string;
  variantOf?: string;
  variant?: string;
  kind: (typeof TEXT_KINDS)[number];
  server: (typeof TEXT_SERVERS)[number];
  engine?: Engine;
  vendor?: "nvidia";
  vision?: true;
  needsGiB: number;
  /** Its publisher's sampling, for what a request leaves out. */
  sampling?: StarterSampling;
  repo: string;
  revision: string;
  files: { path: string; size: number; sha256?: string }[];
  companions: Companion[];
}

const between = (min: number, max: number): Rule => [false, (v) => typeof v === "number" && v >= min && v <= max, `a number from ${min} to ${max}`];
/** The ranges Lyrica's own Sampling tab takes (core/src/models/settings.ts). */
const SAMPLING: Record<string, Rule> = {
  temperature: between(0, 5), topP: between(0, 1), minP: between(0, 1), repeatPenalty: between(0, 5), presencePenalty: between(-2, 2),
  topK: [false, (v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 1000, "a whole number from 0 to 1000"],
};

/**
 * The order lists show text starters in (newest and best first, then by kind): `order`, a JSON list of every file's id
 * once (host/starters/text-order.json).
 */
function ordered<T extends { id: string; file: string }>(files: T[], order: string): T[] {
  let ids: unknown;
  try {
    ids = JSON.parse(readFileSync(order, "utf8"));
  } catch (e) {
    throw new StarterFileError(`${order}: ${(e as Error).message}`);
  }
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string") || new Set(ids).size !== ids.length) throw new StarterFileError(`${order}: must be a list of ids, each once.`);
  const unlisted = files.find((f) => !ids.includes(f.id));
  if (unlisted) throw new StarterFileError(`${order}: add "${unlisted.id}" where ${unlisted.file} should show.`);
  const gone = (ids as string[]).find((id) => !files.some((f) => f.id === id));
  if (gone) throw new StarterFileError(`${order}: no starter file "${gone}".`);
  return (ids as string[]).map((id) => files.find((f) => f.id === id)!);
}

export function loadTextStarterFiles(dir: string, companions: Companion[], order?: string): TextStarterFile[] {
  const files = read(dir);
  return (order ? ordered(files, order) : files).map(({ id, file, body }) => {
    const o = check(file, "", body, {
      $schema: SCHEMA, notes: NOTES, ...VARIANT_RULES,
      name: [true, text(), "the name lists show"],
      kind: [true, oneOf(TEXT_KINDS), TEXT_KINDS.join(", ")],
      server: [true, oneOf(TEXT_SERVERS), TEXT_SERVERS.join(", ")],
      engine: [false, oneOf(["maya", "strata"]), "maya or strata"],
      vendor: [false, oneOf(["nvidia"]), "nvidia"],
      vision: [false, (v) => v === true, "true, for a model that sees images though no projector file says so"],
      needsGiB: [true, positive, "the GPU memory it wants loaded, in GiB"],
      sampling: [false, (v) => typeof v === "object" && v !== null, "an object of sampling settings"],
      repo: [true, repo, "a Hugging Face repository, owner/name"],
      revision: [true, revision, "the commit to download, 40 hex digits"],
      files: [true, list(1), "a list of at least one file"],
      companions: [false, list(1), "a list of companion names from host/starters/companions/"],
    });
    variantPair(file, o);
    if (o.sampling !== undefined) {
      if (o.kind !== "chat") throw new StarterFileError(`${file}: only a chat starter takes "sampling".`);
      const s = check(file, "sampling", o.sampling, { ...SAMPLING, thinkingOff: [false, (v) => typeof v === "object" && v !== null, "an object of sampling settings"] });
      if (s.thinkingOff !== undefined) check(file, "sampling.thinkingOff", s.thinkingOff, SAMPLING);
    }
    const files = (o.files as unknown[]).map((f, i) => check(file, `files[${i}]`, f, HUB_FILE) as unknown as TextStarterFile["files"][number]);
    const own = (o.companions as unknown[] | undefined ?? []).map((c) => {
      const found = companions.find((x) => x.id === c);
      if (!found) throw new StarterFileError(`${file}: no companion "${String(c)}" in host/starters/companions/.`);
      return found;
    });
    if (own.length && o.server !== "llamacpp" && o.server !== "vllm") throw new StarterFileError(`${file}: only a llama.cpp or vLLM starter takes companions.`);
    if (own.length && o.server === "llamacpp" && !o.engine && (own.length > 1 || own[0]!.files.length > 1 || own[0]!.files[0]!.use !== "draft"))
      throw new StarterFileError(`${file}: a llama.cpp starter without "engine" takes one companion of one draft file.`);
    const { $schema: _s, notes: _n, companions: _c, ...rest } = o;
    return { ...rest, id, files, companions: own } as unknown as TextStarterFile;
  });
}

/* ---- Image starters: known-good recipes ---- */

/**
 * The image and video starters, checked. With `templates`, each must name one of them, and its defaults must be
 * ones a request could give on that template.
 */
export function loadStarters(dir: string, templates?: Map<string, Template>): Starter[] {
  return read(dir).map(({ id, file, body }) => {
    const o = check(file, "", body, {
      $schema: SCHEMA, notes: NOTES, ...VARIANT_RULES,
      name: [true, text(), "the name lists show"],
      family: [true, text(80), "the group Download image model lists it under"],
      template: [true, text(80), "the name of a workflow template in host/workflows/"],
      parts: [true, list(1), "a list of at least one part"],
      loras: [true, list(), "a list of LoRAs, {file, strength}"],
      defaults: [true, (v) => typeof v === "object" && v !== null && !Array.isArray(v), "an object of default settings"],
      backend: [false, oneOf(["comfyui", "sdcpp"]), "comfyui or sdcpp"],
      useFor: [false, oneOf(["fast", "quality"]), "fast or quality"],
      longestSeconds: [false, positive, "the longest video it makes, in seconds"],
    });
    variantPair(file, o);
    (o.parts as unknown[]).forEach((p, i) => {
      const part = check(file, `parts[${i}]`, p, {
        role: [true, oneOf(ROLES), ROLES.join(", ")],
        slot: [false, text(40), "the text encoder's slot"],
        source: [true, oneOf(["huggingface", "civitai"]), "huggingface or civitai"],
        repo: [true, (v) => repo(v) || civitaiModel(v), "a Hugging Face repository, owner/name, or a Civitai model number"],
        path: [true, repoPath, "a path inside the repository (on Civitai, <version>/<file name>)"],
        // Empty where a gated repository hides it from anonymous callers; the host checks the hub's at download.
        sha256: [true, (v) => v === "" || sha256(v), "the file's SHA-256, 64 lower-case hex digits, or empty for a gated repository"],
        size: [false, bytes, "the file's size in bytes"],
        token: [false, (v) => v === true, "true, or left out"],
      });
      if ((part.source === "civitai") !== civitaiModel(part.repo)) throw new StarterFileError(`${file}, parts[${i}]: "repo" must be a Civitai model number for civitai, owner/name for huggingface.`);
    });
    (o.loras as unknown[]).forEach((l, i) => check(file, `loras[${i}]`, l, {
      file: [true, repoPath, "the LoRA's path in the models folder"],
      strength: [true, (v) => typeof v === "number" && Number.isFinite(v), "a number"],
    }));
    const template = templates?.get(o.template as string);
    if (templates && !template) throw new StarterFileError(`${file}: no template "${String(o.template)}" in host/workflows/.`);
    // A default a request can set is in its range; any other fills a blank of the template no request sets (P-H3-Image's
    // sigmas), as a copied recipe's may (images.ts).
    const blanks = template ? JSON.stringify([template.workflow, template.continuation?.workflow, template.clipWorkflow]) : "";
    for (const [k, v] of Object.entries(template ? o.defaults as Json : {})) {
      if (DEFAULT_KEYS.includes(k)) {
        try {
          checkDefault(k, v, template!.maxSide);
        } catch (e) {
          throw new StarterFileError(`${file}: defaults: ${(e as Error).message}`);
        }
      } else if (!blanks.includes(`"$${k}"`)) throw new StarterFileError(`${file}: defaults: "${k}" is no setting and no blank of template "${template!.name}".`);
      else if (!(typeof v === "number" && Number.isFinite(v)) && !(typeof v === "string" && v.length <= 4096)) throw new StarterFileError(`${file}: defaults: "${k}" must be a number or text.`);
    }
    const { $schema: _s, notes: _n, ...rest } = o;
    return { ...rest, id } as unknown as Starter;
  });
}

/* ---- Headless Koharu: its files, a group per repository (koharu.ts) ---- */

export interface KoharuGroup {
  /** What the repository is to the pipeline: detector, reader, clean-up, fonts and so on. */
  role: string;
  repo: string;
  revision: string;
  files: { path: string; size: number; sha256: string }[];
}

export function loadKoharu(file: string): { name: string; family?: string; groups: KoharuGroup[] } {
  let body: unknown;
  try {
    body = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new StarterFileError(`${file}: ${(e as Error).message}`);
  }
  const o = check(file, "", body, {
    $schema: SCHEMA, notes: NOTES,
    name: [true, text(), "the name lists show"],
    family: [false, text(80), "the group Download image model lists it under"],
    groups: [true, list(1), "a list of at least one repository's files"],
  });
  const groups = (o.groups as unknown[]).map((g, i) => {
    const group = check(file, `groups[${i}]`, g, {
      notes: NOTES,
      role: [true, text(40), "what the repository is to the pipeline"],
      repo: [true, hubRepo, "a Hugging Face repository, owner/name or datasets/owner/name"],
      revision: [true, revision, "the commit to download, 40 hex digits"],
      files: [true, list(1), "a list of at least one file"],
    });
    const files = (group.files as unknown[]).map((f, j) => check(file, `groups[${i}].files[${j}]`, f, {
      ...HUB_FILE, path: [true, (v) => repoPath(v) && !(v as string).includes("/"), "a file at the repository's top"],
      sha256: [true, sha256, "the file's SHA-256, 64 lower-case hex digits"],
    }));
    return { role: group.role, repo: group.repo, revision: group.revision, files } as unknown as KoharuGroup;
  });
  return { name: o.name as string, ...(o.family ? { family: o.family as string } : {}), groups };
}
