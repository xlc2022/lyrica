import { describe, expect, it } from "vitest";
import { autoContext, concurrentOf, contextOf, defaultGpu, neverFits, options, readsOnGpu, settingsFor, validate, type GpuSettings, type ModelSettings, usesVision } from "../src/placement.ts";
import type { Gpu } from "../src/gpus.ts";
import { GIB, textModel } from "./fakes.ts";

const gpu = (index: number, gb: number, name = "RTX 3090"): Gpu => ({ index, name, vendor: "nvidia", total: gb * GIB, used: GIB });
const all = (i: number): GpuSettings => (void i, defaultGpu());

describe("requests a chat model serves at once", () => {
  const auto = { placement: { mode: "auto" as const } };
  const llama = textModel("llama", 20, { contextLength: 1_048_576 });
  const vllm = textModel("vllm", 20, { server: "vllm", format: "safetensors", contextLength: 1_048_576 });

  it("go by the context it is served with: 1 below 200k, 2 from 200k, 4 from 500k", () => {
    expect(concurrentOf(llama, { ...auto, contextLength: 131_072 })).toBe(1);
    expect(concurrentOf(llama, { ...auto, contextLength: 262_144 })).toBe(2);
    expect(concurrentOf(vllm, { ...auto, contextLength: 524_288 })).toBe(4);
  });

  it("follow its own setting, and are null for other models", () => {
    expect(concurrentOf(llama, { ...auto, contextLength: 131_072, parallel: 3 })).toBe(3);
    expect(concurrentOf(vllm, { ...auto, contextLength: 131_072, maxSeqs: 8, parallel: 3 })).toBe(8);
    expect(concurrentOf(textModel("embed", 1, { kind: "embedding" }), auto)).toBeNull();
  });
});

it("saves Vision and MTP turned off for a model whose files for them have gone, and drops that drafter's limit", () => {
  const off = { placement: { mode: "auto" as const }, vision: false, mtp: false };
  expect(validate(textModel("m", 4), { ...off, draftMax: 15 }, [gpu(0, 24)], all)).toEqual(off);
  expect(() => validate(textModel("m", 4), { ...off, vision: true }, [gpu(0, 24)], all)).toThrow("no vision projector");
});

describe("Muse Glimmer on Strata", () => {
  // The IQ3_XXS file, its drafter and projector, as the host reads them, on a CMP 100-210: 200K at f16 ran there with
  // 15.5 GiB in use, 256K at q4_1 ran, and 256K at f16 ran out of memory.
  const muse = textModel("muse.gguf", 1, {
    engine: "strata", architecture: "muse-glimmer", size: 12_627_774_976, inputBytes: 2_689_597_440, contextLength: 1_048_576, kvPerToken: 6656,
    kvWindows: [{ elements: 19_968, window: 2048 }], mmproj: "mmproj.gguf", mmprojSize: 1_664_293_760, mtp: "dflash.gguf", mtpSize: 1_645_665_280, draftTokens: 15,
  });
  const auto = { placement: { mode: "auto" as const } };
  const card = [{ ...gpu(0, 16, "CMP 100-210"), used: 0 }];

  it("takes 200K by itself, 256K with a q4_1 cache, and refuses what ran out of memory", () => {
    expect(autoContext(muse, auto, card, all)).toBe(204_800);
    expect(autoContext(muse, { ...auto, kvCacheType: "q4_1" }, card, all)).toBe(262_144);
    expect(() => validate(muse, { ...auto, contextLength: 262_144 }, card, all)).toThrow(/A context of 262144 tokens needs about .* GB more than GPU 0 has/);
    expect(() => validate(muse, { ...auto, contextLength: 262_144, kvCacheType: "q4_1" }, card, all)).not.toThrow();
    // Pictures are read on the processor: the projector takes nothing from the context.
    expect(autoContext(muse, { ...auto, vision: true }, card, all)).toBe(204_800);
    expect([usesVision(muse, auto), usesVision(muse, { ...auto, vision: true })]).toEqual([false, true]);
  });

  it("reads pictures on the GPU of a card with room, beside the drafter and 256K at f16", () => {
    const big = [{ ...gpu(0, 32, "Tesla V100-SXM2-32GB"), used: 0 }];
    expect([readsOnGpu(muse, auto, card, all), readsOnGpu(muse, auto, big, all), readsOnGpu({ ...muse, mmproj: null }, auto, big, all)]).toEqual([false, true, false]);
    // Pinned to the small card of a host with both, the processor would read them.
    expect(readsOnGpu(muse, { placement: { mode: "gpus", gpus: [0] } }, [...card, { ...big[0]!, index: 1 }], all)).toBe(false);
    expect(autoContext(muse, { ...auto, vision: true, visionDevice: "gpu" }, big, all)).toBe(262_144);
  });

  it("answers one request at a time on one GPU, which it fills", () => {
    expect(concurrentOf(muse, { ...auto, contextLength: 204_800, parallel: 2 })).toBe(1);
    const two = [...card, { ...card[0]!, index: 1 }];
    expect(options(muse, { ...auto, contextLength: 32_768 }, two, all).map((o) => o.need)).toEqual([{ 0: 15.5 * GIB }, { 1: 15.5 * GIB }]);
    expect(() => validate(muse, { placement: { mode: "gpus", gpus: [0, 1] } }, two, all)).toThrow("Strata runs a model on one GPU.");
    expect(() => validate(muse, { ...auto, parallel: 2 }, card, all)).toThrow("parallel is for llama.cpp; Strata serves this model.");
  });

  it("takes its own cache types only, and leaves out what was saved for llama.cpp", () => {
    const llama = { ...muse, engine: undefined }, two = [...card, { ...card[0]!, index: 1 }];
    expect(() => validate(muse, { ...auto, kvCacheType: "q4_0" }, card, all)).toThrow("kvCacheType must be one of f16, q8_0, q4_1.");
    expect(() => validate(llama, { ...auto, kvCacheType: "q4_1" }, [{ ...card[0]!, total: 32 * GIB }], all)).toThrow("kvCacheType must be one of f16, q8_0, q4_0.");
    const saved: ModelSettings = { placement: { mode: "gpus", gpus: [0, 1], split: [1, 1] }, contextLength: 65_536, kvCacheType: "q4_0", flashAttention: "on", parallel: 2, vision: true };
    expect(settingsFor(muse, saved, two)).toEqual({ ...auto, contextLength: 65_536, vision: true });
    expect(settingsFor(muse, { placement: { mode: "gpus", gpus: [1] }, kvCacheType: "q4_1" }, two)).toEqual({ placement: { mode: "gpus", gpus: [1] }, kvCacheType: "q4_1" });
    // A GPU Strata can't use, and the way back once Strata is gone.
    expect(settingsFor(muse, { placement: { mode: "gpus", gpus: [2] } }, two)).toEqual(auto);
    expect(settingsFor(llama, saved, two)).toEqual(saved);
    expect(settingsFor(llama, { ...auto, kvCacheType: "q4_1" }, two)).toEqual(auto);
    expect(options(muse, saved, two, all).map((o) => o.gpus)).toEqual([[0], [1]]);
  });
});

describe("placements, as they are saved", () => {
  const gpus = [gpu(0, 24), gpu(1, 24), gpu(2, 96, "RTX PRO 6000")];
  const llama = textModel("llama", 20, { contextLength: 131072, kvPerToken: 2 * 64 * 8 * 128 });
  const vllm = textModel("vllm", 20, { server: "vllm", format: "safetensors", contextLength: 131072 });

  it("subtracts memory used by other programs at save time", () => {
    const m = textModel("near-limit", 21);
    const body = { placement: { mode: "auto" } };
    expect(() => validate(m, body, [{ ...gpu(0, 24), used: 0 }], all)).not.toThrow();
    expect(() => validate(m, body, [{ ...gpu(0, 24), used: GIB }], all)).toThrow();
  });

  it("accepts Auto, one GPU, or several with a split", () => {
    expect(validate(llama, { placement: { mode: "auto" } }, gpus, all).placement).toEqual({ mode: "auto" });
    expect(() => validate(llama, { placement: { mode: "gpus", gpus: [2] }, contextLength: 65536 }, gpus, all)).not.toThrow();
    expect(() => validate(llama, { placement: { mode: "gpus", gpus: [0, 1], split: [1, 1] } }, gpus, all)).not.toThrow();
  });

  it("refuses GPUs that don't allow the server, or are left out", () => {
    const noVllm = (i: number): GpuSettings => (i === 2 ? { ...defaultGpu(), servers: ["llamacpp"] } : defaultGpu());
    expect(() => validate(vllm, { placement: { mode: "gpus", gpus: [2] } }, gpus, noVllm)).toThrow("GPU 2 doesn't allow vLLM.");
    const out = (i: number): GpuSettings => ({ ...defaultGpu(), excluded: i === 0 });
    expect(() => validate(llama, { placement: { mode: "gpus", gpus: [0] } }, gpus, out)).toThrow("GPU 0 is left out.");
  });

  it("refuses a model too big for its GPUs even when empty, and a context too big for them", () => {
    expect(() => validate(textModel("huge", 40), { placement: { mode: "gpus", gpus: [0] } }, gpus, all)).toThrow(/needs about .* GB on GPU 0, which has 22\.5 GB to give/);
    // 20 GB of weights fit on a 24 GB GPU; 128k of KV cache (32 GB) doesn't.
    expect(() => validate(llama, { placement: { mode: "gpus", gpus: [0] }, contextLength: 131072 }, gpus, all)).toThrow(/A context of 131072 tokens needs about .* GB more than GPU 0 has; lower the context length\./);
    expect(() => validate(llama, { placement: { mode: "auto" }, contextLength: 262144 }, gpus, all)).toThrow("trained for 131072 tokens");
  });

  it("refuses tensor parallel over GPUs that don't match", () => {
    expect(() => validate(vllm, { placement: { mode: "gpus", gpus: [0, 2], parallel: "tensor" } }, gpus, all)).toThrow("Tensor parallel needs matching GPUs");
    expect(() => validate(vllm, { placement: { mode: "gpus", gpus: [0, 2], parallel: "pipeline" } }, gpus, all)).not.toThrow();
  });

  it("refuses a vLLM context that doesn't fit in its memory share", () => {
    const one = { mode: "gpus", gpus: [0] };
    expect(() => validate(vllm, { placement: one, memoryShare: 0.5 }, gpus, all)).toThrow(/weights need about .* more than vLLM's share of 12\.0 GB; raise the memory share/);
    // 20 GB of weights fit in 95% of 24 GB; 128k of KV cache beside them doesn't.
    expect(() => validate(vllm, { placement: one, memoryShare: 0.95, contextLength: 8192 }, gpus.map((g) => ({ ...g, used: 0 })), all)).not.toThrow();
    expect(() => validate(vllm, { placement: one, memoryShare: 0.95, contextLength: 131072 }, gpus, all)).toThrow(/A context of 131072 tokens needs about .* GB more than vLLM's share of GPU 0; lower the context length\./);
  });

  it("bounds split ratios, and needs flash attention for a quantized KV cache", () => {
    for (const split of [[1e400, 1], [0, 1], [0.001, 1], [1, -1]]) {
      expect(() => validate(llama, { placement: { mode: "gpus", gpus: [0, 1], split } }, gpus, all)).toThrow("split must give a ratio from 0.01 to 1000");
    }
    expect(() => validate(llama, { placement: { mode: "auto" }, kvCacheType: "q8_0" }, gpus, all)).not.toThrow();
    for (const flashAttention of ["off", "auto"]) {
      expect(() => validate(llama, { placement: { mode: "auto" }, kvCacheType: "q8_0", flashAttention }, gpus, all)).toThrow("needs flashAttention set to on");
    }
    expect(() => validate(llama, { placement: { mode: "auto" }, kvCacheType: "q4_0", flashAttention: "on" }, gpus, all)).not.toThrow();
  });

  it("refuses settings for the other server, and unknown ones", () => {
    expect(() => validate(vllm, { placement: { mode: "auto" }, gpuLayers: 40 }, gpus, all)).toThrow("gpuLayers is for llama.cpp models.");
    expect(() => validate(llama, { placement: { mode: "auto" }, memoryShare: 0.5 }, gpus, all)).toThrow("memoryShare is for vLLM models.");
    expect(() => validate(llama, { placement: { mode: "auto" }, rope: 2 }, gpus, all)).toThrow("Unknown setting: rope.");
  });
});

describe("the context with none saved", () => {
  // 20 GB of weights and 256 KB of f16 KV cache a token: 1 GB per 4096 tokens.
  const llama = textModel("llama", 20, { contextLength: 131072, kvPerToken: 2 * 64 * 8 * 128 });
  const auto = { placement: { mode: "auto" as const } };
  const empty = (gb: number) => [{ ...gpu(0, gb), used: 0 }];

  it("is the largest that fits, up to what the model was trained for", () => {
    // 23.5 GB to give, less 21 GB of weights and 0.5 GB for the server: 2 GB of cache.
    expect(autoContext(llama, auto, empty(24), all)).toBe(8192);
    expect(autoContext(llama, auto, empty(96), all)).toBe(131072);
    // A save with no context is checked at that one, so it passes where 32k wouldn't.
    expect(() => validate(llama, auto, empty(24), all)).not.toThrow();
    expect(() => validate(llama, { ...auto, contextLength: 32768 }, empty(24), all)).toThrow("lower the context length");
  });

  it("splits over GPUs by what each has free, so a GPU another program half fills takes less", () => {
    // 80 GB of weights over two 96 GB GPUs, one holding a 52 GB image model: 43 GB free there, 95 on the other.
    const big = textModel("big", 80, { contextLength: 262144, kvPerToken: 2 * 64 * 8 * 128 });
    const two = [{ ...gpu(0, 96), used: 52 * GIB }, { ...gpu(1, 96), used: 0 }];
    // Split evenly, 42 GB of weights would land on the GPU with 43 free; split by free room, 50 GB of cache fit.
    expect(autoContext(big, auto, two, all)).toBeGreaterThan(131072);
    const [both] = options(big, { ...auto, contextLength: 131072 }, two, all).filter((o) => o.gpus.length === 2);
    expect(both!.need[0]!).toBeLessThanOrEqual(43.5 * GIB);
    expect(both!.split![1]! / both!.split![0]!).toBeGreaterThan(2);
  });

  it("tries fewer GPUs together before all of them, a matching pair first for vLLM", () => {
    const four = [gpu(0, 24), gpu(1, 24), gpu(2, 24), gpu(3, 48, "RTX PRO 5000")];
    const m = textModel("m", 40, { server: "vllm", format: "safetensors", contextLength: 8192, kvPerToken: 2 * 64 * 8 * 128 });
    const ways = options(m, auto, four, all);
    expect(ways.map((o) => o.gpus.length)).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 4]);
    expect(ways[4]).toMatchObject({ gpus: [0, 1], parallel: "tensor" });
    expect(ways[7]).toMatchObject({ gpus: [0, 3], parallel: "pipeline" });
    // Two GPUs have no groups between one and both.
    expect(options(m, auto, four.slice(0, 2), all).map((o) => o.gpus)).toEqual([[0], [1], [0, 1]]);
  });

  it("splits by free room over any number of GPUs, and by size when none is free", () => {
    const three = [{ ...gpu(0, 24), used: 12 * GIB }, { ...gpu(1, 24), used: 0 }, { ...gpu(2, 24), used: 0 }];
    const m = textModel("m", 40, { contextLength: 8192, kvPerToken: 2 * 64 * 8 * 128 });
    const [all3] = options(m, auto, three, all).filter((o) => o.gpus.length === 3);
    expect(all3!.split).toEqual([11, 23, 23]);
    const full = three.map((g) => ({ ...g, used: 24 * GIB }));
    expect(options(m, auto, full, all).find((o) => o.gpus.length === 3)!.split).toEqual([23, 23, 23]);
  });

  it("uses system RAM for context only when the model's System RAM is on, up to its limit", () => {
    const layered = textModel("layered", 20, { contextLength: 131072, kvPerToken: 2 * 64 * 8 * 128, layers: 40 });
    // Off: what its 24 GB GPU holds, whatever the host allows.
    const gpuOnly = autoContext(layered, auto, empty(24), all, 64 * GIB);
    expect(gpuOnly).toBeLessThan(131072);
    // On: the rest goes to RAM, so the context it was trained for.
    expect(autoContext(layered, { ...auto, systemRam: 64 * GIB }, empty(24), all, 64 * GIB)).toBe(131072);
    // 30 GB of weights never fit 24 GB: off, it doesn't load at all.
    const big = textModel("big", 30, { contextLength: 131072, kvPerToken: 2 * 64 * 8 * 128, layers: 40 });
    expect(() => validate(big, auto, empty(24), all, false, 64 * GIB)).toThrow(/needs about/);
    // On with a 12 GB limit: the largest context the GPU and 12 GB hold, even though the host allows 64.
    const capped = { ...auto, systemRam: 12 * GIB };
    const withRam = autoContext(big, capped, empty(24), all, 64 * GIB);
    expect(withRam).toBeGreaterThan(8192);
    expect(withRam).toBeLessThan(131072);
    expect(options(big, { ...capped, contextLength: withRam }, empty(24), all, 64 * GIB)[0]!.ram).toBeLessThanOrEqual(12 * GIB);
    expect(() => validate(big, capped, empty(24), all, false, 64 * GIB)).not.toThrow();
    // A context typed past the limit is refused with the model's limit, not the host's.
    expect(() => validate(big, { ...capped, contextLength: 131072 }, empty(24), all, false, 64 * GIB)).toThrow(/System RAM limit of 12/);
    // The host's allowance still binds when it is smaller than the model's limit.
    expect(autoContext(big, { ...auto, systemRam: 64 * GIB }, empty(24), all, 12 * GIB)).toBe(withRam);
  });

  it("takes System RAM as whole bytes from 1 GiB, or left out", () => {
    const m = textModel("m", 4, { layers: 32 });
    expect(validate(m, { ...auto, systemRam: 8 * GIB }, empty(24), all).systemRam).toBe(8 * GIB);
    for (const bad of [false, 0, 1.5, GIB - 1, "8"]) expect(() => validate(m, { ...auto, systemRam: bad } as never, empty(24), all)).toThrow(/systemRam/);
  });

  it("stays at 32k when nothing fits or the model's length is unknown", () => {
    expect(autoContext(textModel("huge", 40, { contextLength: 131072 }), auto, empty(24), all)).toBe(32768);
    expect(autoContext(textModel("small", 4, { contextLength: null }), auto, empty(24), all)).toBe(32768);
    expect(autoContext(textModel("short", 4, { contextLength: 8192 }), auto, empty(24), all)).toBe(8192);
  });
});

describe("Maya's placement", () => {
  it("fits the cache to the available memory in 1K steps, including every parallel chat", () => {
    const glm = textModel("glm.gguf", 158, { engine: "maya", architecture: "glm-dsa", mayaQuant: true, contextLength: 1_048_576 });
    const pair = [gpu(0, 96), gpu(1, 96)];
    const auto = { placement: { mode: "auto" as const } };
    const single = { placement: { mode: "gpus" as const, gpus: [0] } };
    expect(autoContext(glm, auto, pair, all)).toBe(1_048_576);
    const one = autoContext(glm, single, pair, all);
    expect(one).toBeGreaterThan(524_288);
    expect(one).toBeLessThan(600_000);
    expect(one % 1024).toBe(0);
    expect(autoContext(glm, { ...single, parallel: 4 }, pair, all)).toBe(Math.floor(one / 2048) * 1024);
    expect(autoContext(glm, auto, pair, () => ({ ...defaultGpu(), keepFree: 70 * GIB }))).toBe(262_144);
    expect(autoContext({ ...glm, contextLength: 400_000 }, auto, pair, all)).toBe(400_000);
    expect(autoContext({ ...glm, contextLength: 131_072 }, auto, pair, all)).toBe(131_072);
    // Flash streams the long part of its cache through RAM. Full GLM keeps its cache on the GPUs.
    const flash = { ...glm, architecture: "glm5-next" };
    expect(autoContext(flash, auto, pair, all, 0)).toBe(262_144);
    expect(autoContext(flash, auto, pair, all, 16 * GIB)).toBe(1_048_576);
  });

  it("serves Mistral 5 Nano one request at a time so its MTP block stays on, at any context", () => {
    const nano = textModel("nano.gguf", 56, { engine: "maya", architecture: "nemochonk", mayaQuant: true, builtInMtp: true, contextLength: 1_048_576 });
    const auto = { placement: { mode: "auto" as const } };
    expect(autoContext(nano, auto, [gpu(0, 96), gpu(1, 96)], all)).toBe(1_048_576);
    expect(concurrentOf(nano, { ...auto, contextLength: 1_048_576 })).toBe(1);
    expect(concurrentOf(nano, { ...auto, contextLength: 1_048_576, mtp: false })).toBe(4);
    expect(concurrentOf(nano, { ...auto, parallel: 2 })).toBe(2);
    // A card its weights fill gets the floor, not a cache that pushes experts out.
    expect(autoContext(nano, auto, [gpu(0, 48)], all, 64 * GIB)).toBe(262_144);
  });

  it("takes every GPU that allows llama.cpp whole, with none of llama.cpp's own settings", () => {
    const ds = textModel("ds/DS-Maya-S-00001-of-00006.gguf", 316, { engine: "maya", architecture: "deepseek41", contextLength: 1_048_576, layers: 43 });
    const pair = [gpu(0, 95.6, "RTX PRO 6000 Blackwell Workstation Edition"), gpu(1, 95.6, "RTX PRO 6000 Blackwell Max-Q Workstation Edition")];
    const all = (): GpuSettings => ({ servers: ["llamacpp", "vllm", "images", "speech"], keepFree: GIB, excluded: false });
    // One way to run: both cards, all they have free but their keep-free (the fake cards' other programs hold 1 GB), so
    // nothing else loads beside it; Maya puts what they don't hold in RAM and on the SSD itself, so no System RAM is planned.
    const found = options(ds, { placement: { mode: "auto" } }, pair, all, 64 * GIB);
    expect(found).toEqual([{ gpus: [0, 1], split: null, parallel: null, share: null, need: { 0: 93.6 * GIB, 1: 93.6 * GIB } }]);
    expect(neverFits(ds, { placement: { mode: "auto" } }, found[0]!, pair, all)).toBeNull();
    expect(autoContext(ds, { placement: { mode: "auto" } }, pair, all)).toBe(262144);
    expect(contextOf(ds, { placement: { mode: "auto" } })).toBe(262144);
    expect(contextOf({ ...ds, contextLength: 131072 }, { placement: { mode: "auto" } })).toBe(131072);
    expect(() => validate(ds, { placement: { mode: "auto" }, kvCacheType: "q8_0" }, pair, all)).toThrow(/kvCacheType is for llama.cpp; Maya serves this model/);
    expect(validate(ds, { placement: { mode: "auto" }, parallel: 2, contextLength: 131072 }, pair, all)).toMatchObject({ parallel: 2, contextLength: 131072 });
    const full = { ...ds, mayaParts: { dspark: true, vision: true, direction: "refusal.bin" } };
    expect(autoContext(full, { placement: { mode: "auto" } }, pair, all)).toBe(1_048_576);
    const controls = { placement: { mode: "auto" }, dspark: "off", vision: false };
    expect(validate(full, controls, pair, all)).toMatchObject(controls);
    for (const bad of [{ dspark: "yes" }, { ablate: true }, { vision: "no" }]) {
      expect(() => validate(full, { ...controls, ...bad }, pair, all)).toThrow();
    }
    for (const m of [ds, { ...full, engine: undefined }]) {
      for (const setting of [{ dspark: "on" }, { ablate: true }]) {
        expect(() => validate(m, { placement: controls.placement, ...setting }, pair, all)).toThrow();
      }
    }
    expect(() => validate(ds, { placement: { mode: "auto" }, parallel: 9 }, pair, all)).toThrow(/8 requests at once at most/);
    expect(() => validate(ds, { placement: { mode: "auto" }, memoryShare: 0.5 }, pair, all)).toThrow(/memoryShare/);
  });
});
