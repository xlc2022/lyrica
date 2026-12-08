// Headless Koharu (host/koharu/, docs/briefs/headless-koharu.md): the picture
// translator built from Koharu's detection, OCR, clean-up and lettering. It
// reads the text in a picture and letters the caller's translations back in;
// it never translates. Its models are the files below, downloaded like any
// other into lyrica/huggingface/<repo>/ and checked again by the server; with
// all of them here the library lists one model, "koharu", which the
// scheduler places on one GPU like a voice model.
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { HostError } from "./http.ts";
import { poll, type Backend } from "./backends.ts";
import type { TextModel } from "./library.ts";
import type { Option } from "./placement.ts";

export interface KoharuFile {
  repo: string;
  revision: string;
  file: string;
  sha256: string;
  size: number;
}

/**
 * The files Headless Koharu needs, pinned as host/koharu/runtime/src/models.rs
 * pins them (the same repositories, commits and SHA-256s): Koharu Layout
 * HighRes (detection), Hayai OCR v2.7 (reading), LaMa manga (clean-up) and
 * YuzuMarker font detection (each line's kind of face).
 */
export const KOHARU_FILES: KoharuFile[] = [
  { repo: "mayocream/koharu-layout-highres", revision: "68077eb09401a46e548190ff2786bd405113ea8b", file: "config.json", sha256: "ef4697d18fcdab4e9237e1e6890ea6e7efe4efa063f0088e3600e43fb72a7c29", size: 551 },
  { repo: "mayocream/koharu-layout-highres", revision: "68077eb09401a46e548190ff2786bd405113ea8b", file: "model.safetensors", sha256: "03de2f77281974f5084cdd8652ace2b55dc15ac0378aed66654e62537cdda255", size: 186458372 },
  { repo: "JustANormalTinkerer/hayai-ocr-v2.7-supernova", revision: "b00317ed69fccee5f787187d913fcf8a96f37f65", file: "config.json", sha256: "e5cf0e59b888ef29155edb40b28f42184b1e22523fca3b38ba62261e743cb91b", size: 540 },
  { repo: "JustANormalTinkerer/hayai-ocr-v2.7-supernova", revision: "b00317ed69fccee5f787187d913fcf8a96f37f65", file: "model.safetensors", sha256: "3d8c1971cfb7d2e6d8070041389673ceefed5dc597c9cefbc13be54f837f53cf", size: 633564960 },
  { repo: "JustANormalTinkerer/hayai-ocr-v2.7-supernova", revision: "b00317ed69fccee5f787187d913fcf8a96f37f65", file: "tokenizer.json", sha256: "f8a0a909c628a684fe463094614e236a8b1d3609e7770f77e7beafaf1056bf13", size: 1247253 },
  { repo: "mayocream/lama-manga", revision: "f91c85b26913b3e83f9877867b4c336da3675238", file: "lama-manga.safetensors", sha256: "a790515e9da839b8d89af7d565ceb110d908b7d6fbdb991f2acb2ec7d9b08bdb", size: 204332996 },
  { repo: "mayocream/yuzumarker-fontdetection", revision: "c58f09e7151904f5b6d3f1e6c5678558a16d5ea9", file: "model.safetensors", sha256: "3a9bb6e52cb715d1d7accf9df195cd6f94ed5a4d539118d54a2530250ce7b100", size: 144778040 },
  { repo: "mayocream/yuzumarker-fontdetection", revision: "c58f09e7151904f5b6d3f1e6c5678558a16d5ea9", file: "kernels.json", sha256: "5f2659670fd7151ad7767d9165076313ea87a68cdd7bb0662a748eb076cc7f3a", size: 64414 },
];

/** Manga OCR AR, the other reader `read` can be asked for (Japanese only, CC BY-NC-SA 4.0); not part of the starter. */
export const MANGA_OCR_AR_FILES: KoharuFile[] = [
  { repo: "muscgab/manga-ocr-ar-experimental", revision: "20208154a8d34dc6e5fc13ba81bc35f0a2f1a26e", file: "config.json", sha256: "692bf989b2e2b37f8c2e99f9f3f8ac0876302749dc5bd74541f14905b906a4ec", size: 230 },
  { repo: "muscgab/manga-ocr-ar-experimental", revision: "20208154a8d34dc6e5fc13ba81bc35f0a2f1a26e", file: "model.safetensors", sha256: "11a599c54919884a6bef61e7070ec40f0a618c8f1ecfa5a6198122e990981d21", size: 522397016 },
  { repo: "muscgab/manga-ocr-ar-experimental", revision: "20208154a8d34dc6e5fc13ba81bc35f0a2f1a26e", file: "vocab.json", sha256: "f3b40a15fbad71338097273d4e6e5c7f45bec339e7e5741ef0abf9c53a519701", size: 47439 },
];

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
      if (res.status !== 503 || attempt === 1) throw unavailable(typeof answer?.error === "string" ? answer.error : undefined);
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
/** What each of its repositories is, for its part's role. */
const ROLES: Record<string, string> = {
  "mayocream/koharu-layout-highres": "detector", "JustANormalTinkerer/hayai-ocr-v2.7-supernova": "reader",
  "mayocream/lama-manga": "clean-up", "mayocream/yuzumarker-fontdetection": "font detection",
};

/** Whether a file is in the models folder at its pinned size. */
export function koharuFileHere(root: string, f: KoharuFile): boolean {
  try { return statSync(join(root, folder(f.repo), f.file)).size === f.size; } catch { return false; }
}

/**
 * Headless Koharu as an image starter: family Translation, does translate, a part per repository (its weights file,
 * the repository's other files counted in its size), each present once all its files are. Installing it downloads
 * the missing files and makes no recipe: the library lists the model once every file is here.
 */
export function koharuStarter(root: string) {
  const repos = [...new Set(KOHARU_FILES.map((f) => f.repo))];
  return {
    id: KOHARU_STARTER, name: "Headless Koharu", family: "Translation", template: "koharu", does: ["translate"], loras: [], defaults: {},
    parts: repos.map((repo) => {
      const files = KOHARU_FILES.filter((f) => f.repo === repo), main = files.find((f) => f.file.endsWith(".safetensors"))!;
      return { role: ROLES[repo] ?? "unknown", source: "huggingface", repo, path: main.file, sha256: main.sha256,
        size: files.reduce((n, f) => n + f.size, 0), present: files.every((f) => koharuFileHere(root, f)) };
    }),
  };
}
