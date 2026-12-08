import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isKoharuFolder, KOHARU_FILES, koharuModel, koharuStarter } from "../src/koharu.ts";
import { defaultGpu, validate, type GpuSettings } from "../src/placement.ts";
import type { Gpu } from "../src/gpus.ts";
import { GIB } from "./fakes.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A models folder with Headless Koharu's files at their sizes (sparse: no bytes are written), all or some. */
function folder(files = KOHARU_FILES) {
  const root = mkdtempSync(join(tmpdir(), "koharu-")); dirs.push(root);
  for (const f of files) {
    const path = join(root, "lyrica/huggingface", f.repo, f.file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
    truncateSync(path, f.size);
  }
  return root;
}

describe("Headless Koharu in the library (docs/briefs/headless-koharu.md)", () => {
  it("is one model once every pinned file is here at its size, and its folders are no models of their own", () => {
    expect(koharuModel(folder(KOHARU_FILES.slice(1)))).toBeNull();
    const root = folder();
    expect(koharuModel(root)).toMatchObject({ id: "koharu", kind: "translate", server: "koharu", size: KOHARU_FILES.reduce((n, f) => n + f.size, 0) });
    truncateSync(join(root, "lyrica/huggingface", KOHARU_FILES[0]!.repo, KOHARU_FILES[0]!.file), 1);
    expect(koharuModel(root)).toBeNull();
    expect(isKoharuFolder("lyrica/huggingface/mayocream/lama-manga")).toBe(true);
    expect(isKoharuFolder("lyrica/huggingface/Qwen/Qwen3-8B")).toBe(false);
  });

  it("is a starter with a part per repository, each present once all its files are", () => {
    const missing = KOHARU_FILES.find((f) => f.repo === "JustANormalTinkerer/hayai-ocr-v2.7-supernova" && f.file === "tokenizer.json")!;
    const s = koharuStarter(folder(KOHARU_FILES.filter((f) => f !== missing)));
    expect(s).toMatchObject({ id: "headless-koharu", family: "Translation", does: ["translate"] });
    expect(s.parts.map((p) => [p.role, p.present])).toEqual([["detector", true], ["reader", false], ["clean-up", true], ["font detection", true], ["fonts", true]]);
    expect(s.parts.reduce((n, p) => n + p.size, 0)).toBe(KOHARU_FILES.reduce((n, f) => n + f.size, 0));
  });

  it("is placed on one GPU that allows images, never split", () => {
    const m = koharuModel(folder())!;
    const gpus: Gpu[] = [0, 1].map((index) => ({ index, name: "RTX 3090", vendor: "nvidia", total: 24 * GIB, used: GIB }));
    const all = (i: number): GpuSettings => (void i, defaultGpu());
    expect(validate(m, { placement: { mode: "gpus", gpus: [1] } }, gpus, all).placement).toEqual({ mode: "gpus", gpus: [1] });
    expect(() => validate(m, { placement: { mode: "gpus", gpus: [0, 1] } }, gpus, all)).toThrow(/one GPU/);
    expect(() => validate(m, { placement: { mode: "auto" }, contextLength: 4096 }, gpus, all)).toThrow(/placement only/);
  });
});
