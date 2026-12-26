import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ggufBytes, isCompanion } from "../src/gguf.ts";
import { scanTextModels } from "../src/library.ts";
import { describe, expect, it, onTestFinished } from "vitest";
import { TEXT_STARTERS, listStarters, starterFiles, starterFolder, starterGroups, type StarterHost } from "../src/text-starters.ts";

const GiB = 2 ** 30;
const gpu = (gb: number, servers = ["llamacpp", "vllm", "speech"], index = 0) => ({ index, vram: { total: gb * GiB }, settings: { servers, keepFree: 0, excluded: false } });
const host = (o: Partial<StarterHost> = {}): StarterHost => ({ servers: ["llamacpp", "vllm", "speech"], cpuServers: [], gpus: [gpu(24)], systemRam: { allowance: 0 }, ...o });
const byId = (list: ReturnType<typeof listStarters>) => new Map(list.map((s) => [s.id, s]));

describe("text starters", () => {
  it("lists only what the host's servers run", () => {
    const ids = listStarters(host({ servers: ["llamacpp"] }), [], new Set()).map((s) => s.id);
    expect(ids).toContain("qwen3.8-27b");
    expect(ids).not.toContain("kokoro-82m");
    expect(ids).not.toContain("voxtral-mini-4b-realtime");
    const dictation = (o: Partial<StarterHost>) => listStarters(host(o), [], new Set()).filter((s) => s.kind === "transcribe").map((s) => s.server);
    expect(new Set(dictation({ servers: ["llamacpp"], installed: ["llamacpp", "whispercpp"] }))).toEqual(new Set(["whispercpp"]));
    expect(new Set(dictation({ installed: ["llamacpp", "vllm"] }))).toEqual(new Set(["vllm"]));
    expect(new Set(dictation({ installed: ["llamacpp", "vllm", "whispercpp"] }))).toEqual(new Set(["vllm", "whispercpp"]));
  });

  it("lists the voices of the speech engine that's installed", () => {
    const on = (installed: string[]) => byId(listStarters(host({ installed }), [], new Set()));
    expect(on(["llamacpp", "kokoro"]).has("kokoro-82m")).toBe(true);
    expect(on(["llamacpp", "kokoro"]).has("qwen3-tts-1.7b-base")).toBe(false);
    expect(on(["llamacpp", "qwen-tts"]).has("kokoro-82m")).toBe(false);
    expect(on(["llamacpp", "qwen-tts"]).has("qwen3-tts-1.7b-base")).toBe(true);
  });

  it("lists Strata's Muse Glimmer where it's installed, on one 16 GB card, each with its drafter and projector", () => {
    const two = { gpus: [gpu(16), gpu(8, undefined, 1)] }, ids = ["muse-glimmer-1.5-30b-iq3-xxs", "muse-glimmer-1.5-30b-abliterated-iq3-xxs"];
    const on = byId(listStarters(host({ ...two, engines: ["strata"], strataGpus: [0] }), [], new Set()));
    const small = byId(listStarters(host({ gpus: [gpu(12), gpu(12)], engines: ["strata"], strataGpus: [0, 1] }), [], new Set()));
    // Beside an RTX 3090, a V100 that is excluded leaves Strata no GPU.
    const out = { ...gpu(16, undefined, 1), settings: { ...gpu(16).settings, excluded: true } };
    const mixed = byId(listStarters(host({ gpus: [gpu(24), out], engines: ["strata"], strataGpus: [1] }), [], new Set()));
    for (const id of ids) {
      expect(byId(listStarters(host(two), [], new Set())).has(id)).toBe(false);
      expect(on.get(id)).toMatchObject({ engine: "strata", vision: true, fits: "gpu", size: 12_627_774_976 + 1_645_665_280 + 1_664_293_760 });
      expect(small.get(id)!.fits).toBe("too_big");
      expect(mixed.get(id)!.fits).toBe("too_big");
      expect(TEXT_STARTERS.find((s) => s.id === id)).toMatchObject({
        draft: { path: "lyrica/huggingface/ISTA-DASLab/Muse-Glimmer-1.5-30B-GSQ-RCO-GGUF/dflash-Muse-Glimmer-1.5-30B-Q4_K.gguf" },
        projector: { path: "lyrica/huggingface/meta-models/Muse-Glimmer-1.5-30B-GGUF/mmproj-Muse-Glimmer-1.5-30B-INT4.gguf" },
      });
    }
  });

  it("lists the starters of an engine that could be installed here, each naming it", () => {
    const servers = ["llamacpp"], gpus = [gpu(24, servers)];
    const on = (o: Partial<StarterHost>) => byId(listStarters(host({ servers, gpus, installed: ["llamacpp"], backend: "cuda", ...o }), [], new Set()));
    expect(on({}).has("kokoro-82m")).toBe(false);
    const could = on({ installable: ["kokoro", "vllm"] });
    expect(could.get("kokoro-82m")).toMatchObject({ missing: "kokoro", state: "available", fits: "gpu" });
    expect(could.get("whisper-large-v3-turbo")).toMatchObject({ missing: "vllm", fits: "gpu" });
    expect(could.has("qwen3-tts-1.7b-base")).toBe(false);
    expect(could.get("qwen3.8-27b")).not.toHaveProperty("missing");
    // Without CUDA, Kokoro's voices run on the CPU.
    expect(on({ installable: ["kokoro"], backend: "vulkan" }).get("kokoro-82m")!.fits).toBe("cpu");
    const both = on({ installed: ["llamacpp", "whispercpp"], installable: ["vllm"] });
    expect(both.get("whisper-large-v3-turbo")).toMatchObject({ missing: "vllm" });
    expect(both.get("whisper-large-v3-turbo-cpp")).not.toHaveProperty("missing");
  });

  it("lists a starter that AMD's vLLM image can't read only on a host with NVIDIA GPUs", () => {
    const on = (vendor: string) => byId(listStarters(host({ gpus: [{ ...gpu(24), vendor }] }), [], new Set()));
    expect(on("nvidia").get("muse-glimmer-1.5-30b-nvfp4")!.fits).toBe("gpu");
    expect(on("amd").has("muse-glimmer-1.5-30b-nvfp4")).toBe(false);
    expect(on("amd").has("muse-glimmer-1.5-30b-q4")).toBe(true);
  });

  it("says where each would run: GPUs, GPUs and system RAM, the CPU, or too big", () => {
    const one = byId(listStarters(host(), [], new Set()));
    expect(one.get("qwen3.8-27b")!.fits).toBe("gpu");
    expect(one.get("glm-5.3-flash-q3")!.fits).toBe("too_big");
    expect(one.get("qwen4-35b-a3b-iq4-xs")).toMatchObject({ variantOf: "Qwen4 35B-A3B", variant: "IQ4_XS", vision: true, fits: "gpu" });
    expect(one.get("qwen4-35b-a3b-q4")!.fits).toBe("too_big");
    expect(one.get("qwen4-35b-a3b-unbound-iq4-xs")).toMatchObject({ variantOf: "Qwen4 35B-A3B Unbound", variant: "IQ4_XS", vision: true, fits: "gpu" });
    expect(one.get("qwen4-35b-a3b-unbound-q4")!.fits).toBe("too_big");
    // llama.cpp splits over both GPUs and can spill into the allowance; the others use one GPU.
    const two = byId(listStarters(host({ gpus: [gpu(96), gpu(96)], systemRam: { allowance: 64 * GiB } }), [], new Set()));
    expect(two.get("glm-5.3-flash-q3")!.fits).toBe("gpu");
    expect(two.get("glm-5.3-flash-q4")!.fits).toBe("ram");
    const cpu = byId(listStarters(host({ cpuServers: ["speech"] }), [], new Set()));
    expect(cpu.get("kokoro-82m")!.fits).toBe("cpu");
  });

  it("lists the Maya starters only where Maya runs, fitting across the GPUs that allow llama.cpp, then Maya's own RAM", () => {
    // Two 96 GB cards with 96 GB of RAM and a 32 GB allowance, as the two-card Blackwell host.
    const two = { gpus: [gpu(96), gpu(96)], systemRam: { allowance: 32 * GiB }, machine: { memory: 96 * GiB } };
    expect(listStarters(host(two), [], new Set()).map((s) => s.id)).not.toContain("glm-5.3-maya-xs");
    const maya = byId(listStarters(host({ ...two, engines: ["maya"] }), [], new Set()));
    expect(maya.get("glm-5.3-flash-maya-l")).toMatchObject({ variantOf: "GLM 5.3 Flash", engine: "maya", vision: true, fits: "gpu", size: 157_456_704_160 });
    expect(maya.get("glm-5.3-maya-xs")).toMatchObject({ variantOf: "GLM 5.3", server: "llamacpp", engine: "maya", vision: false, fits: "gpu", size: 169_990_292_448 });
    // The allowance alone wouldn't hold IQ2_M's rest; Maya's RAM, the machine's, does.
    expect(maya.get("glm-5.3-iq2-m")).toMatchObject({ variantOf: "GLM 5.3", variant: "IQ2_M", fits: "ram", size: 238_577_610_693 });
    // IQ2_M and Maya-XS share GLM-5.3's direction, from the Maya-XS repository.
    const [companion] = TEXT_STARTERS.find((s) => s.id === "glm-5.3-iq2-m")!.companions;
    expect(companion).toMatchObject({ repo: "peasantsmith/GLM-5.3-Maya-GGUF", files: ["refusal-directions/GLM-5.3-refusal-direction.gguf"] });
    expect(TEXT_STARTERS.find((s) => s.id === "glm-5.3-maya-xs")!.companions).toEqual([companion]);
    const small = byId(listStarters(host({ gpus: [gpu(96), gpu(48)], machine: { memory: 64 * GiB }, engines: ["maya"] }), [], new Set()));
    expect(small.get("glm-5.3-maya-xs")!.fits).toBe("ram");
    expect(small.get("glm-5.3-iq2-m")!.fits).toBe("too_big");
  });

  it("offers the 1214 Maya-S split only with Maya and keeps the SSD tables out of the memory estimate", () => {
    const id = "deepseek-v4.1-flash-1214-maya-s";
    expect(TEXT_STARTERS.filter((s) => s.name.startsWith("DeepSeek")).map((s) => s.id)).toEqual([id]);
    const two = host({ gpus: [gpu(96), gpu(96)] });
    expect(byId(listStarters(two, [], new Set())).has(id)).toBe(false);
    const maya = { ...two, engines: ["maya"] };
    const s = TEXT_STARTERS.find((x) => x.id === id)!;
    expect(starterFolder(s, "SSD", undefined, () => undefined)).toBe("SSD");
    expect(starterFolder(s, undefined, "Main", () => undefined)).toBe("Main");
    expect(() => starterFolder(s, "SSD", "Main", () => undefined)).toThrow(/SSD/);
    const paths = [1, 2, 3, 4, 5, 6].map((i) => `Maya-S/DeepSeek-V4.1-Flash-1214-Maya-S-IQ2_XXS-0000${i}-of-00006.gguf`);
    const extras = ["dspark/dspark-xs2.bin", "dspark/dspark-xs2.json", "vision/vision.bin", "vision/vision.json",
      "refusal-directions/DeepSeek-V4.1-Flash-1214-refusal-direction.bin"];
    expect(s.companions).toEqual([{ repo: s.repo, revision: s.revision, files: extras }]);
    expect(starterFiles(s.companions[0]!, { files: extras.map((path) => ({ path })) })).toEqual(extras);
    const listed = byId(listStarters(maya, [], new Set())).get(id);
    expect(listed).toMatchObject({ kind: "chat", server: "llamacpp", engine: "maya", vision: true, fits: "gpu",
      repo: "peasantsmith/DeepSeek-V4.1-Flash-1214-Maya-GGUF", size: 315_822_570_040 });
    expect(s.model).toBe(`lyrica/huggingface/${s.repo}/${paths[0]}`);
    const files = [...paths, ...extras, "Maya-XS/other.gguf", "dspark/dspark.bin"].map((path) => ({ path }));
    expect(starterFiles(s, { files })).toEqual(paths);
    expect(starterFiles(s, { files: files.map((f, i) => ({ ...f, present: i < 3 })) })).toEqual(paths.slice(3));
    expect(() => starterFiles(s, { files: files.map((f) => ({ ...f, allowed: !f.path.endsWith("00002-of-00006.gguf") })) })).toThrow(/00002-of-00006/);
    expect(() => starterFiles(s, { files: files.slice(0, 5) })).toThrow(/00006-of-00006/);
    expect(byId(listStarters(maya, [{ id: s.model, mmproj: null }], new Set())).get(id)?.state).toBe("here");
  });

  it("marks a starter here once its model is in the folder, and downloading while its files are on the way", () => {
    const qwen = TEXT_STARTERS.find((s) => s.id === "qwen3.5-9b")!;
    const list = byId(listStarters(host(), [{ id: qwen.model, mmproj: qwen.projector!.path }], new Set(["lyrica/huggingface/Qwen/Qwen3-Embedding-0.6B-GGUF/Qwen3-Embedding-0.6B-Q8_0.gguf"])));
    expect(list.get("qwen3.5-9b")!.state).toBe("here");
    expect(list.get("qwen3-embedding-0.6b")!.state).toBe("downloading");
    expect(list.get("qwen3.5-4b")!.state).toBe("available");
    expect(list.get("qwen3.5-9b")).toMatchObject({ variantOf: "Qwen3.5", variant: "9B", vision: true });
  });

  it("offers just the missing Flash projector beside the weights", () => {
    const s = TEXT_STARTERS.find((x) => x.id === "mistral-5-flash-iq3-xxs")!;
    const weight = { id: s.model, mmproj: null };
    const projector = `lyrica/huggingface/${s.repo}/${s.files[1]}`;
    const state = (mmproj: string | null, paths: string[]) => byId(listStarters(host(), [{ ...weight, mmproj }], new Set(paths))).get(s.id);
    expect(state(null, [])).toMatchObject({ state: "available", size: 3_394_326_528 });
    expect(state(null, [projector])?.state).toBe("downloading");
    expect(state(projector, [])?.state).toBe("here");
    expect(starterFolder(s, "SSD", undefined, () => undefined)).toBe("SSD");
    expect(starterFiles(s, { files: s.files.map((path, i) => ({ path, present: i === 0 })) })).toEqual([s.files[1]]);
  });

  it("repairs only the missing files of an Unbound variant, regardless of the selected projector", () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-starters-"));
    onTestFinished(() => rmSync(dir, { recursive: true }));
    const variant = (q: string) => TEXT_STARTERS.find((s) => s.id === `muse-glimmer-1.5-30b-unbound-${q}`)!;
    const q4 = variant("q4"), q8 = variant("q8");
    mkdirSync(dirname(join(dir, q8.model)), { recursive: true });
    for (const s of [q4, q8]) writeFileSync(join(dir, s.model), ggufBytes({ "general.architecture": "muse-glimmer", "tokenizer.ggml.model": "gpt2" }));
    const install = (s: typeof q8) => {
      writeFileSync(join(dir, s.projector!.path), ggufBytes({ "general.architecture": "clip" }));
      writeFileSync(join(dir, s.draft!.path), ggufBytes({ "general.architecture": "dflash", "dflash.block_size": 16 }));
    };
    install(q4);
    const models = scanTextModels(dir);
    const eight = models.find((m) => m.id === q8.model)!;
    expect(eight).toMatchObject({ mmproj: null, mtp: null });
    eight.mmproj = q4.projector!.path;
    const listing = byId(listStarters(host(), models, new Set()));
    expect(listing.get(q4.id)?.state).toBe("here");
    expect(listing.get(q8.id)).toMatchObject({ state: "available", size: q8.projector!.size + q8.draft!.size });
    install(q8);
    const complete = scanTextModels(dir).find((m) => m.id === q8.model)!;
    expect(complete).toMatchObject({ mmproj: q8.projector!.path, mtp: q8.draft!.path, draftTokens: 15 });
    complete.mmproj = q4.projector!.path;
    expect(byId(listStarters(host(), [complete], new Set(), new Set([q8.projector!.path]))).get(q8.id)?.state).toBe("here");
  });

  it("pairs a llama.cpp model with the drafter of another repository, and offers a drafter that is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-starters-"));
    onTestFinished(() => rmSync(dir, { recursive: true }));
    const put = (path: string, meta: Parameters<typeof ggufBytes>[0]) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), ggufBytes({ "tokenizer.ggml.model": "gpt2", ...meta }));
    };
    const drafts = {
      "nemotron-cascade-3-30b-uncensored-iq4-nl": { "general.architecture": "dflash", "dflash.block_size": 8 },
      "nemotron-3.5-bolt-74b-uncensored-iq1-m": { "general.architecture": "dflash", "dflash.block_size": 8 },
      "nemotron-3.5-super-vl-120b-uncensored-iq4-xs": { "general.architecture": "nemotron_h_moe" },
    };
    for (const [id, draft] of Object.entries(drafts)) {
      const s = TEXT_STARTERS.find((x) => x.id === id)!;
      const [, , owner, repo] = s.model.split("/");
      for (const f of s.files.filter((x) => !isCompanion(x))) put(`lyrica/huggingface/${owner}/${repo}/${f}`, { "general.architecture": "nemotron_h_moe" });
      if (s.projector) put(s.projector.path, { "general.architecture": "clip" });
      const bare = scanTextModels(dir).filter((m) => m.id === s.model);
      expect(byId(listStarters(host(), bare, new Set())).get(id)).toMatchObject({ state: "available", size: s.draft!.size });
      put(s.draft!.path, draft);
      const model = scanTextModels(dir).find((m) => m.id === s.model)!;
      expect(model).toMatchObject({ mtp: s.draft!.path, mmproj: s.projector?.path ?? null });
      expect(model.draftTokens).toBe("dflash.block_size" in draft ? 7 : undefined);
      expect(byId(listStarters(host(), [model], new Set())).get(id)?.state).toBe("here");
    }
    // A drafter is never a model of its own, whatever its file is called.
    expect(scanTextModels(dir)).toHaveLength(3);
  });

  it("downloads Nano together with its companions without claiming the other weights", () => {
    const s = TEXT_STARTERS.find((x) => x.id === "mistral-5-nano-maya-s")!;
    expect(starterGroups(s)).toEqual([{ repo: s.repo, revision: s.revision, files: [...s.companions[0]!.files, ...s.files] }]);
    const shared = `lyrica/huggingface/${s.repo}/${s.companions[0]!.files[0]}`;
    expect(starterFolder(s, undefined, undefined, (path) => path === shared ? "SSD" : undefined)).toBe("SSD");
    const paths = new Set([s.model, ...s.companions[0]!.files.map((f) => `lyrica/huggingface/${s.repo}/${f}`)]);
    const list = byId(listStarters(host({ engines: ["maya"] }), [], paths));
    expect(list.get(s.id)?.state).toBe("downloading");
    for (const size of ["m", "l"]) expect(list.get(`mistral-5-nano-maya-${size}`)?.state).toBe("available");
  });

  it("downloads the files not here yet, and refuses a starter whose repository lost one", () => {
    const s = TEXT_STARTERS.find((x) => x.id === "whisper-large-v3-turbo")!;
    // Every file the starter names, the config already here, and a README it doesn't name.
    const listing = [...s.files, "README.md"].map((path) => ({ path, allowed: true, present: path === "config.json" }));
    expect(starterFiles(s, { files: listing })).toEqual(s.files.filter((f) => f !== "config.json"));
    expect(s.files).toContain("tokenizer.json");
    expect(() => starterFiles(s, { files: [] })).toThrow(/no longer has model.safetensors/);
  });
});
