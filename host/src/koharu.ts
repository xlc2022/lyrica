// Headless Koharu (host/koharu/, docs/briefs/headless-koharu.md): the picture
// translator built from Koharu's detection, OCR, clean-up and lettering. It
// reads the text in a picture and letters the caller's translations back in;
// it never translates. Its models are the files host/starters/koharu/ lists, downloaded like any
// other into lyrica/huggingface/<repo>/ and checked against the hub's hashes
// (the server, read-only and offline, reads them as they are); with
// all of them here the library lists one model, "koharu", which the
// scheduler places on one GPU like a voice model.
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { HostError } from "./http.ts";
import { poll, type Backend } from "./backends.ts";
import type { TextModel } from "./library.ts";
import type { Option } from "./placement.ts";
import { loadKoharu, STARTERS_DIR, type KoharuGroup } from "./starters.ts";

export interface KoharuFile {
  repo: string;
  revision: string;
  file: string;
  sha256: string;
  size: number;
}

/** Headless Koharu's starter file and the optional reader's (host/starters/koharu/), read once. */
const STARTER = loadKoharu(join(STARTERS_DIR, "koharu/headless-koharu.json"));
const filesOf = (groups: KoharuGroup[]): KoharuFile[] =>
  groups.flatMap((g) => g.files.map((f) => ({ repo: g.repo, revision: g.revision, file: f.path, sha256: f.sha256, size: f.size })));

/**
 * The files Headless Koharu needs, at pinned commits: Koharu Layout HighRes (detection), Hayai OCR v2.7 (reading),
 * LaMa manga (clean-up), YuzuMarker font detection (each line's kind of face), Koharu's lettering fonts, and for
 * pictures other than comics PP-OCRv5's text detector and Big-LaMa (clean-up).
 */
export const KOHARU_FILES: KoharuFile[] = filesOf(STARTER.groups);

/** Manga OCR AR, the other reader `read` can be asked for (Japanese only, CC BY-NC-SA 4.0); not part of the starter. */
export const MANGA_OCR_AR_FILES: KoharuFile[] = filesOf(loadKoharu(join(STARTERS_DIR, "koharu/manga-ocr-ar.json")).groups);

export const KOHARU_ID = "koharu";
/** What Headless Koharu holds on its GPU at most (1.7 GB measured on a 3090 over five manga pages), with room for libtorch's own. */
export const KOHARU_BYTES = 2.5 * 1024 ** 3;

/** The folder of a Headless Koharu repository, relative to the models folder. */
const folder = (repo: string) => `lyrica/huggingface/${repo}`;

/** Whether `rel` (relative to the models folder) is one of Headless Koharu's repositories, which are no model of their own. */
export function isKoharuFolder(rel: string): boolean {
  return [...KOHARU_FILES, ...MANGA_OCR_AR_FILES].some((f) => rel === folder(f.repo));
}

/** The one Headless Koharu model, once every file it needs is in the models folder; else null. */
export function koharuModel(root: string): TextModel | null {
  let size = 0;
  for (const f of KOHARU_FILES) {
    const path = join(root, folder(f.repo), f.file);
    if (!existsSync(path)) return null;
    const st = statSync(path);
    if (st.size !== f.size) return null;
    size += st.size;
  }
  return {
    id: KOHARU_ID,
    kind: "translate",
    server: "koharu",
    format: "safetensors",
    size,
    identity: { basename: "Headless Koharu", sizeLabel: null, finetune: null, baseModels: [] },
    capabilities: { tools: false, vision: false, embedding: false, reasoning: null },
    contextLength: null,
    kvPerToken: null,
    mmproj: null,
    remoteCode: false,
  };
}

export interface KoharuOptions {
  url: string; // e.g. http://koharu:8090
  loadTimeoutMs?: number;
  /** How long a load waits for the server to answer, while it starts again. */
  startMs?: number;
}

const unavailable = (message = "The Headless Koharu server didn't answer.") => new HostError(503, "model_unavailable", message);

/** The Headless Koharu server: it takes one device per process, and exits to let go of it (Docker starts it again). */
export class Koharu implements Backend {
  private readonly o: Required<KoharuOptions>;

  constructor(o: KoharuOptions) {
    this.o = { loadTimeoutMs: 5 * 60_000, startMs: 60_000, ...o };
  }

  private async post(path: string, body: unknown, timeoutMs = 60_000): Promise<Response> {
    try {
      return await fetch(this.o.url + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw unavailable();
    }
  }

  private async ready(): Promise<void> {
    await poll(async () => (await fetch(`${this.o.url}/health`, { signal: AbortSignal.timeout(5_000) })).ok, this.o.startMs, "The Headless Koharu server");
  }

  async load(model: TextModel, at: Option): Promise<void> {
    if (model.id !== KOHARU_ID) throw new HostError(400, "invalid", "That isn't Headless Koharu.");
    const gpu = at.gpus.length ? at.gpus[0] : null;
    // A server already on another device answers 503 and restarts; the second try finds a fresh one.
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.ready();
      const res = await this.post("/load", { gpu }, this.o.loadTimeoutMs);
      if (res.ok) return;
      const answer: any = await res.json().catch(() => null);
      // Its messages are about the device and the models, never a picture's text.
      if (res.status !== 503 || attempt === 1) throw unavailable(typeof answer?.error?.message === "string" ? answer.error.message : undefined);
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }

  async unload(): Promise<void> {
    const res = await this.post("/unload", {});
    if (!res.ok) throw unavailable();
    // It exits to let go of the GPU: wait until the fresh process answers, so the memory is free.
    await new Promise((r) => setTimeout(r, 500));
    await this.ready();
  }

  url(): string {
    return this.o.url;
  }

  async reset(): Promise<void> {
    await this.unload();
  }
}

/** The starter's id in the image starters' list (API.md, "Starters"). */
export const KOHARU_STARTER = "headless-koharu";
/** Whether a file is in the models folder at its pinned size. */
export function koharuFileHere(root: string, f: KoharuFile): boolean {
  try { return statSync(join(root, folder(f.repo), f.file)).size === f.size; } catch { return false; }
}

/**
 * Headless Koharu as an image starter: family Translation, does translate, a part per repository (its weights file,
 * or the fonts' index, the repository's other files counted in its size), each present once all its files are. Installing it downloads
 * the missing files and makes no recipe: the library lists the model once every file is here.
 */
export function koharuStarter(root: string) {
  const repos = [...new Set(KOHARU_FILES.map((f) => f.repo))];
  return {
    id: KOHARU_STARTER, name: STARTER.name, family: STARTER.family ?? "Translation", template: "koharu", does: ["translate"], loras: [], defaults: {},
    parts: repos.map((repo) => {
      const files = KOHARU_FILES.filter((f) => f.repo === repo), main = files.find((f) => /\.(safetensors|onnx)$/.test(f.file)) ?? files.find((f) => f.file === "index.json")!;
      return { role: STARTER.groups.find((g) => g.repo === repo)!.role, source: "huggingface", repo, path: main.file, sha256: main.sha256,
        size: files.reduce((n, f) => n + f.size, 0), present: files.every((f) => koharuFileHere(root, f)) };
    }),
  };
}
