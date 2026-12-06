import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LlamaCpp } from "../src/backends.ts";
import { ggufBytes } from "../src/gguf.ts";
import type { Gpu } from "../src/gpus.ts";
import { scanTextModels } from "../src/library.ts";
import { autoContext, defaultGpu, options, tableBytes, validate, type GpuSettings } from "../src/placement.ts";
import { fakeLlamaRouter, GIB, textModel } from "./fakes.ts";

const gpu = (index: number, gb: number): Gpu => ({ index, name: "RTX PRO 6000", vendor: "nvidia", total: gb * GIB, used: 0 });
const all = (i: number): GpuSettings => (void i, defaultGpu());
// 134 GB of files, 23 GB of them a per-layer embedding table llama.cpp never puts on the GPUs.
const flash = () => textModel("flash", 134, { layers: 48, layerTable: 23 * GIB });
const s = { placement: { mode: "auto" as const }, contextLength: 8192 };

describe("a per-layer embedding table", () => {
  it("isn't counted on the GPUs, wherever it is read from", () => {
    const [o] = options(flash(), s, [gpu(0, 128)], all);
    expect(o!.need[0]!).toBeLessThan(120 * GIB);
    expect(o!.ram).toBeUndefined();
  });

  it("kept in RAM takes from the allowance, and is refused without one", () => {
    const [o] = options(flash(), { ...s, layerTable: "ram" }, [gpu(0, 128)], all, 32 * GIB);
    expect(o!.ram).toBe(23 * GIB);
    // Loaded without mmap, the input embeddings llama.cpp keeps on the CPU come with it; Off for spilling doesn't stop it.
    const withInput = textModel("flash", 134, { layers: 48, layerTable: 23 * GIB, inputBytes: 2 * GIB });
    expect(options(withInput, { ...s, layerTable: "ram", systemRam: undefined }, [gpu(0, 128)], all, 32 * GIB)[0]!.ram).toBe(25 * GIB);
    // What the settings answer reports is all a fitting model keeps there, so the drawer shows nothing spilled.
    expect(tableBytes(withInput)).toBe(25 * GIB);
    expect(() => validate(flash(), { ...s, layerTable: "ram" }, [gpu(0, 128)], all, false, 0)).toThrow(/allowance, which is off/);
    expect(() => validate(flash(), { ...s, layerTable: "ram" }, [gpu(0, 128)], all, false, 16 * GIB)).toThrow(/23\.0 GB of system RAM/);
    expect(validate(flash(), { ...s, layerTable: "ram" }, [gpu(0, 128)], all, false, 32 * GIB)).toMatchObject({ layerTable: "ram" });
    // llama.cpp keeps a table of 4 GiB or less loaded anyway.
    expect(() => validate(textModel("small", 10, { layerTable: 3 * GIB }), { ...s, layerTable: "ram" }, [gpu(0, 128)], all, false, 32 * GIB)).toThrow(/over 4 GiB/);
  });

  it("kept in RAM doesn't hold an automatic context to 32k when System RAM is off", () => {
    // The table takes from the allowance whether or not the model may spill; the search for a context its GPUs
    // hold counted it against none, found nothing that fit, and fell back to 32k.
    const m = textModel("flash", 134, { layers: 48, layerTable: 23 * GIB, contextLength: 262144, kvPerToken: 10240 });
    const auto = { placement: { mode: "auto" as const }, layerTable: "ram" as const };
    expect(autoContext(m, auto, [gpu(0, 128)], all, 32 * GIB)).toBe(262144);
  });

  it("adds to what a spilled model keeps in RAM", () => {
    const m = textModel("moe", 60, { layers: 48, layerTable: 10 * GIB, expertLayers: Array.from({ length: 48 }, () => GIB) });
    const [disk] = options(m, { ...s, systemRam: 64 * GIB }, [gpu(0, 24)], all, 64 * GIB);
    const [ram] = options(m, { ...s, systemRam: 64 * GIB, layerTable: "ram" }, [gpu(0, 24)], all, 64 * GIB);
    expect(disk!.cpuMoe).toBeGreaterThan(0);
    expect(ram!.cpuMoe).toBe(disk!.cpuMoe);
    expect(ram!.ram! - disk!.ram!).toBe(10 * GIB);
  });

  it("on a GPU goes whole to the model's first GPU, with no allowance needed", () => {
    const withInput = textModel("flash", 134, { layers: 48, layerTable: 23 * GIB, inputBytes: 2 * GIB });
    const [disk] = options(withInput, s, [gpu(0, 128)], all);
    const [onGpu] = options(withInput, { ...s, layerTable: "gpu" }, [gpu(0, 128)], all);
    // The table alone: the input embeddings stay on the CPU.
    expect(onGpu!.need[0]! - disk!.need[0]!).toBe(23 * GIB);
    expect(onGpu!.ram).toBeUndefined();
    const two = options(withInput, { ...s, layerTable: "gpu" }, [gpu(0, 96), gpu(1, 96)], all).find((o) => o.gpus.length === 2)!;
    const twoDisk = options(withInput, s, [gpu(0, 96), gpu(1, 96)], all).find((o) => o.gpus.length === 2)!;
    expect(two.need[0]! - twoDisk.need[0]!).toBe(23 * GIB);
    expect(two.need[1]).toBe(twoDisk.need[1]);
    // It must fit there: 23 GB more than the 128 GB card has room for.
    expect(() => validate(flash(), { ...s, layerTable: "gpu" }, [gpu(0, 128)], all, false, 0)).toThrow(/on GPU 0/);
    expect(validate(flash(), { ...s, layerTable: "gpu" }, [gpu(0, 192)], all, false, 0)).toMatchObject({ layerTable: "gpu" });
    expect(() => validate(flash(), { ...s, layerTable: "vram" as never }, [gpu(0, 128)], all, false, 0)).toThrow(/"ram" or "gpu"/);
  });

  it("spilling a model moves layers, never the table on its GPU", () => {
    const m = textModel("moe", 60, { layers: 48, layerTable: 10 * GIB, expertLayers: Array.from({ length: 48 }, () => GIB) });
    const [disk] = options(m, { ...s, systemRam: 64 * GIB }, [gpu(0, 24)], all, 64 * GIB);
    const [onGpu] = options(m, { ...s, systemRam: 64 * GIB, layerTable: "gpu" }, [gpu(0, 24)], all, 64 * GIB);
    // Ten more GiB on the GPU means about ten more layers' experts in RAM, and the table counted in its need.
    expect(onGpu!.cpuMoe! - disk!.cpuMoe!).toBeGreaterThanOrEqual(9);
    expect(onGpu!.need[0]!).toBeLessThanOrEqual(24 * GIB);
    expect(onGpu!.need[0]!).toBeGreaterThan(10 * GIB);
  });

  it("kept in RAM or on a GPU is loaded whole, not read from the file as needed", async () => {
    const router = await fakeLlamaRouter();
    const serving = mkdtempSync(join(tmpdir(), "lyrica-table-serving-"));
    const llama = new LlamaCpp({ url: router.url, serving, models: "/models", device: (i) => `CUDA${i}` });
    const at = { gpus: [0], split: null, parallel: null, share: null, need: { 0: 100 * GIB } };
    try {
      await llama.load(textModel("ram.gguf", 134, { layerTable: 23 * GIB }), { ...at, ram: 23 * GIB }, { ...s, layerTable: "ram" });
      await llama.load(textModel("disk.gguf", 134, { layerTable: 23 * GIB }), at, s);
      await llama.load(textModel("gpu.gguf", 134, { layerTable: 23 * GIB }), { ...at, gpus: [1], need: { 1: 120 * GIB } }, { ...s, layerTable: "gpu" });
      // Larger than system RAM, it is still read straight from disk rather than through the page cache.
      await llama.load(textModel("huge.gguf", 2048, { layerTable: 23 * GIB }), { ...at, need: { 0: 120 * GIB } }, { ...s, layerTable: "gpu" });
      const ini = readFileSync(join(serving, "llamacpp.ini"), "utf8");
      expect(ini).toMatch(/\[ram\.gguf\][^[]*lazy-mode = off\nload-mode = none\n/);
      // On a GPU: loaded whole, and the override names the model's own GPU.
      expect(ini).toMatch(/\[gpu\.gguf\][^[]*lazy-mode = off\noverride-tensor = per_layer_token_embd\\\.weight=CUDA1\n/);
      expect(ini).toMatch(/\[huge\.gguf\][^[]*lazy-mode = off\noverride-tensor = per_layer_token_embd\\\.weight=CUDA0\nload-mode = dio\n/);
      expect(ini.match(/lazy-mode/g)).toHaveLength(3);
    } finally {
      router.server.close();
    }
  });

  it("is read from a GGUF's tensor offsets", () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-table-gguf-"));
    const header = ggufBytes(
      { "general.architecture": "gemma4", "tokenizer.ggml.model": "gpt2", "gemma4.block_count": 2 },
      { "token_embd.weight": [4, 4], "per_layer_token_embd.weight": [8, 4], "blk.0.attn_q.weight": [4, 4] },
      { "token_embd.weight": 0, "per_layer_token_embd.weight": 512, "blk.0.attn_q.weight": 4608 },
    );
    const start = Math.ceil(header.length / 32) * 32;
    writeFileSync(join(dir, "ple.gguf"), Buffer.concat([header, Buffer.alloc(start - header.length + 5120)]));
    const [m] = scanTextModels(dir);
    expect(m).toMatchObject({ layers: 2, layerTable: 4096, inputBytes: 512 });
    expect(m!.expertLayers).toBeUndefined();
  });
});
