import { once } from "node:events";
import https from "node:https";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LlamaCpp, Vllm } from "../src/backends.ts";
import { ggufBytes } from "../src/gguf.ts";
import { familyParsers, scanTextModels, templateCapabilities } from "../src/library.ts";
import { stdoutLog, type Logger } from "../src/log.ts";
import { readRaw, Runtime, withEffort, withinImageLimit, withoutResume, withSeed } from "../src/runtime.ts";
import { HostError } from "../src/http.ts";
import { Scheduler } from "../src/scheduler.ts";
import { StateFile } from "../src/state.ts";
import { TEXT_STARTERS } from "../src/text-starters.ts";
import { FakeBackend, FakeGpus, fakeLlamaRouter, textModel } from "./fakes.ts";
import { call, lyrica, pair, startHost } from "./helpers.ts";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) await o.close();
});

const MARKER = "zebra-marmalade-4417";
// The lines of GLM-5.3-Flash's chat template that matter here.
// Qwen 4's lines that read the switch and the effort (llama.cpp models/templates/Qwen4-35B-A3B.jinja).
const QWEN4_TEMPLATE = "{%- set enable_thinking = enable_thinking | default(none) -%}\n{%- set reasoning_effort = reasoning_effort | default(none) -%}\n{%- if reasoning_effort is not none and reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}{%- endif -%}\n{%- set effort = reasoning_effort if reasoning_effort is not none else 'high' -%}\n{%- if tools -%}{%- endif -%}<think>";
const GLM_TEMPLATE = "[gMASK]<sop>\n{%- set effective_reasoning_effort = reasoning_effort if reasoning_effort is defined and reasoning_effort in ['low', 'high'] else 'max' -%}\n{%- if tools -%}{%- endif -%}\n{%- if add_generation_prompt -%}<|assistant|>{{- '<think>' -}}{%- endif -%}";

function modelsFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-models-"));
  mkdirSync(join(dir, "lyrica/huggingface/Qwen/Qwen3-8B-GGUF"), { recursive: true });
  writeFileSync(
    join(dir, "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf"),
    ggufBytes({
      "general.architecture": "qwen3",
      "general.basename": "Qwen3",
      "general.size_label": "8B",
      "general.base_model.count": 1,
      "general.base_model.0.name": "Qwen3 8B Base",
      "general.base_model.0.organization": "Qwen",
      "qwen3.context_length": 40960,
      "tokenizer.ggml.model": "gpt2",
      "tokenizer.chat_template": "{% if tools %}...{% endif %}{% if enable_thinking %}<think>{% endif %}",
      "general.sampling.temp": 0.7,
      "general.sampling.top_p": 0.8,
      "general.sampling.top_k": 20,
    }),
  );
  mkdirSync(join(dir, "shared"), { recursive: true });
  writeFileSync(join(dir, "shared/embed-Q8_0.gguf"), ggufBytes({ "general.architecture": "qwen3", "qwen3.pooling_type": 3, "tokenizer.ggml.model": "gpt2" }));
  // A reranker by its rank pooling, and one converted as a plain language model, known only by its name.
  mkdirSync(join(dir, "z"), { recursive: true });
  writeFileSync(join(dir, "z/judge-Q8_0.gguf"), ggufBytes({ "general.architecture": "qwen3", "qwen3.pooling_type": 4, "tokenizer.ggml.model": "gpt2", "tokenizer.chat_template": "{% if tools %}{% endif %}" }));
  writeFileSync(join(dir, "z/Qwen3-Reranker-4B.Q8_0.gguf"), ggufBytes({ "general.architecture": "qwen3", "general.name": "Models", "tokenizer.ggml.model": "gpt2", "tokenizer.chat_template": "{% if tools %}{% endif %}" }));
  // An image model's GGUF has no tokenizer: not a text model.
  writeFileSync(join(dir, "shared/flux-Q4.gguf"), ggufBytes({ "general.architecture": "flux" }));
  mkdirSync(join(dir, "vllm/Qwen3-32B"), { recursive: true });
  writeFileSync(join(dir, "vllm/Qwen3-32B/config.json"), JSON.stringify({ architectures: ["Qwen3ForCausalLM"], max_position_embeddings: 32768 }));
  writeFileSync(join(dir, "vllm/Qwen3-32B/model-00001-of-00001.safetensors"), Buffer.alloc(16));
  writeFileSync(join(dir, "vllm/Qwen3-32B/model.safetensors.index.json"), JSON.stringify({ weight_map: { a: "model-00001-of-00001.safetensors" } }));
  // The same weights again, as Mistral publishes them: vLLM loads only what the index lists.
  writeFileSync(join(dir, "vllm/Qwen3-32B/consolidated.safetensors"), Buffer.alloc(16));
  writeFileSync(join(dir, "vllm/Qwen3-32B/generation_config.json"), JSON.stringify({ temperature: 0.6, top_p: 0.95, top_k: 20, repetition_penalty: 1.05, do_sample: true }));
  mkdirSync(join(dir, "vllm/remote"), { recursive: true });
  writeFileSync(join(dir, "vllm/remote/config.json"), JSON.stringify({ architectures: ["X"], auto_map: { AutoModel: "x.X" } }));
  writeFileSync(join(dir, "vllm/remote/model.safetensors"), Buffer.alloc(16));
  // A sharded model with a shard still missing isn't offered yet.
  mkdirSync(join(dir, "vllm/half"), { recursive: true });
  writeFileSync(join(dir, "vllm/half/config.json"), JSON.stringify({ architectures: ["Qwen3ForCausalLM"] }));
  writeFileSync(join(dir, "vllm/half/model-00001-of-00002.safetensors"), Buffer.alloc(16));
  writeFileSync(join(dir, "vllm/half/model.safetensors.index.json"), JSON.stringify({ weight_map: { a: "model-00001-of-00002.safetensors", b: "model-00002-of-00002.safetensors" } }));
  // Nor one whose shards arrive before the index that lists them.
  mkdirSync(join(dir, "vllm/early"), { recursive: true });
  writeFileSync(join(dir, "vllm/early/config.json"), JSON.stringify({ architectures: ["Qwen3ForCausalLM"] }));
  writeFileSync(join(dir, "vllm/early/model-00001-of-00088.safetensors"), Buffer.alloc(16));
  // GLM-5.3's template: no thinking switch, an effort of low or high, max otherwise, and <think> opened every reply.
  writeFileSync(join(dir, "shared/glm-Q3_K_XL.gguf"), ggufBytes({ "general.architecture": "glm4moe", "glm4moe.context_length": 32768, "tokenizer.ggml.model": "gpt2", "tokenizer.chat_template": GLM_TEMPLATE }));
  writeFileSync(join(dir, "z/qwen4-Q3_K_XL.gguf"), ggufBytes({ "general.architecture": "qwen4exp", "qwen4exp.context_length": 32768, "tokenizer.ggml.model": "gpt2", "tokenizer.chat_template": QWEN4_TEMPLATE }));
  writeFileSync(join(dir, "shared/big-00001-of-00002.gguf"), ggufBytes({ "general.architecture": "llama", "tokenizer.ggml.model": "gpt2" }));
  return dir;
}

it("gives a DeepSeek V4.1 or GLM-5.3 GGUF to Maya where install.sh added it, and to llama.cpp elsewhere", () => {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-models-"));
  mkdirSync(join(dir, "ds"));
  for (const n of [1, 2]) writeFileSync(join(dir, `ds/DS-Maya-S-0000${n}-of-00002.gguf`), ggufBytes({ "general.architecture": "deepseek41", "general.name": "DeepSeek-V4.1-Flash-1214 Maya-S", "tokenizer.ggml.model": "gpt2" }));
  mkdirSync(join(dir, "glm"));
  for (const n of [1, 2]) writeFileSync(join(dir, `glm/GLM-5.3-Maya-XS-0000${n}-of-00002.gguf`), ggufBytes({ "general.architecture": "glm-dsa", "glm-dsa.nextn_predict_layers": 1, "tokenizer.ggml.model": "gpt2" }));
  // GLM-5.3-Flash: Maya's own quant (its header has maya.recipe) goes to Maya; another keeps llama.cpp (and its projector).
  writeFileSync(join(dir, "glm/Flash-Maya-L.gguf"), ggufBytes({ "general.architecture": "glm5-next", "glm5-next.nextn_predict_layers": 1, "maya.recipe": "{}", "tokenizer.ggml.model": "gpt2" }));
  writeFileSync(join(dir, "glm/Flash-UD-Q3.gguf"), ggufBytes({ "general.architecture": "glm5-next", "tokenizer.ggml.model": "gpt2" }));
  writeFileSync(join(dir, "qwen.gguf"), ggufBytes({ "general.architecture": "qwen3", "tokenizer.ggml.model": "gpt2" }));
  const vllm = new Vllm({ url: "http://127.0.0.1:1/{port}", serving: mkdtempSync(join(tmpdir(), "lyrica-serving-")), models: "/models" });
  const llamacpp = new LlamaCpp({ url: "http://127.0.0.1:1", serving: mkdtempSync(join(tmpdir(), "lyrica-serving-")), models: "/models", device: (i) => `CUDA${i}` });
  const state = { get: () => ({}) } as never;
  mkdirSync(join(dir, "vision"));
  writeFileSync(join(dir, "vision/vision.bin"), "");
  truncateSync(join(dir, "vision/vision.bin"), 970_536_960);
  expect(scanTextModels(dir)[0]?.mayaParts?.vision).toBeFalsy();
  writeFileSync(join(dir, "vision/vision.json"), Buffer.alloc(19_786));
  const direction = (model: string) => ggufBytes({ "general.architecture": "controlvector", "maya.ablate.model": model });
  const shared = "lyrica/huggingface/peasantsmith/GLM-5.3-Maya-GGUF/refusal-directions";
  mkdirSync(join(dir, shared), { recursive: true });
  writeFileSync(join(dir, shared, "GLM-5.3-refusal-direction.gguf"), direction("GLM-5.3-Flash"));
  expect(scanTextModels(dir).find((m) => m.architecture === "glm-dsa")?.mayaParts?.direction).toBeUndefined();
  writeFileSync(join(dir, shared, "GLM-5.3-refusal-direction.gguf"), direction("GLM-5.3"));
  for (const [file, size] of [["GLM-5.3-Flash-vocab.gguf", 9_426_880], ["mmproj-GLM-5.3-Flash-F16.gguf", 1_128_046_944]] as const) {
    const path = join(dir, "vision", file);
    writeFileSync(path, ggufBytes({ "general.architecture": "glm5-next", "tokenizer.ggml.model": "gpt2" }));
    truncateSync(path, size);
  }
  const models = scanTextModels(dir);
  const without = new Scheduler({ monitor: new FakeGpus([]), backends: { llamacpp, vllm }, state, log: stdoutLog });
  expect(models.map((m) => without.withEngine(m).engine)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  const maya = new Vllm({ url: "http://127.0.0.1:1/{port}", serving: mkdtempSync(join(tmpdir(), "lyrica-serving-")), models: "/models", engine: "maya" });
  const withIt = new Scheduler({ monitor: new FakeGpus([]), backends: { llamacpp, vllm, maya }, state, log: stdoutLog });
  const [ds, flashMaya, flashUd, glm, qwen] = models.map((m) => withIt.withEngine(m));
  // One model for the split, by its first shard; still a llama.cpp model to the GPUs' Servers.
  expect(ds).toMatchObject({ id: "ds/DS-Maya-S-00001-of-00002.gguf", server: "llamacpp", engine: "maya" });
  expect(ds!.capabilities.vision).toBe(true);
  expect(without.withEngine(models[0]!).capabilities.vision).toBe(false);
  expect(ds!.sampling).toEqual({ temperature: 1, topP: 1 });
  expect(glm).toMatchObject({ architecture: "glm-dsa", engine: "maya", builtInMtp: true, capabilities: { ablate: true, vision: false } });
  expect(flashMaya).toMatchObject({ builtInMtp: true, capabilities: { vision: true } });
  expect(flashMaya!.capabilities.ablate).toBeUndefined();
  expect(flashUd!.mayaParts).toBeUndefined();
  expect(flashMaya).toMatchObject({ id: "glm/Flash-Maya-L.gguf", mayaQuant: true, engine: "maya" });
  expect(flashUd!.id).toBe("glm/Flash-UD-Q3.gguf");
  expect(flashUd!.engine).toBeUndefined();
  expect(qwen!.engine).toBeUndefined();
  expect(withIt.engines).toEqual(["maya"]);
  expect(maya.statePath.endsWith("maya.json")).toBe(true);
  // Maya's server writes an answer asked for with strata_resume to disk: the host never passes it on, nor to Strata.
  expect(withoutResume({ model: ds!.id, strata_resume: true, stream: true }, ds!)).toEqual({ model: ds!.id, stream: true });
  expect(withoutResume({ model: "m", strata_resume: true, stream: true }, { ...qwen!, engine: "strata" })).toEqual({ model: "m", stream: true });
  expect(withoutResume({ model: "q", strata_resume: true }, qwen!)).toEqual({ model: "q", strata_resume: true });
});

it("sends Strata the four newest images of a conversation, and says so in place of the older ones", () => {
  const image = (n: number) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${n}` } });
  const body = { model: "m", messages: [
    { role: "system", content: "Be brief." },
    { role: "user", content: [{ type: "text", text: "Two" }, image(1), image(2)] },
    { role: "assistant", content: "Seen." },
    { role: "user", content: [image(3), image(4), image(5), image(6)] },
  ] };
  const strata = { engine: "strata" } as Parameters<typeof withinImageLimit>[1];
  const left = { type: "text", text: expect.stringContaining("this model takes up to four") };
  const sent = withinImageLimit(body, strata);
  expect(sent.messages).toEqual([body.messages[0], { role: "user", content: [{ type: "text", text: "Two" }, left, left] }, body.messages[2], body.messages[3]]);
  // At the limit, and for any other model, as it came.
  expect(withinImageLimit(sent, strata)).toBe(sent);
  expect(withinImageLimit(body, {} as Parameters<typeof withinImageLimit>[1])).toBe(body);
  // More than four new ones in one message.
  const five = withinImageLimit({ messages: [{ role: "user", content: [1, 2, 3, 4, 5].map(image) }] }, strata);
  expect(five.messages[0]!.content).toEqual([left, image(2), image(3), image(4), image(5)]);
});

it("gives a Strata request without a seed one of its own", () => {
  const strata = { engine: "strata" } as Parameters<typeof withSeed>[1];
  const seed = () => (withSeed({ model: "m" }, strata) as { seed?: number }).seed;
  expect(seed()).toBeGreaterThan(0);
  expect(seed()).not.toBe(seed());
  const own = { seed: 7 };
  expect(withSeed(own, strata)).toBe(own);
});

it("lists a split model only with all its own parts, beside another whose name starts the same", () => {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-models-"));
  const gguf = ggufBytes({ "general.architecture": "llama", "tokenizer.ggml.model": "gpt2" });
  const add = (name: string) => writeFileSync(join(dir, name), gguf);
  for (const n of [1, 2]) add(`M-Q6_K_L-0000${n}-of-00002.gguf`);
  add("M-Q6_K-00001-of-00003.gguf");
  expect(scanTextModels(dir).map((m) => m.id)).toEqual(["M-Q6_K_L-00001-of-00002.gguf"]);
  for (const n of [2, 3]) add(`M-Q6_K-0000${n}-of-00003.gguf`);
  expect(scanTextModels(dir).map((m) => [m.id, m.size])).toEqual([["M-Q6_K-00001-of-00003.gguf", 3 * gguf.length], ["M-Q6_K_L-00001-of-00002.gguf", 2 * gguf.length]]);
});

it("gives Maya's own Mistral 5 Nano files to Maya with vision, MTP and the refusal direction, and others to llama.cpp", () => {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-models-"));
  const family = "NemoChonk-Nano-95B-A7B-Preview";
  for (const d of ["nano/Maya-S", "nano/vision", "nano/refusal-directions"]) mkdirSync(join(dir, d), { recursive: true });
  // The published header: no maya.recipe and no nextn_predict_layers.
  const header = { "general.architecture": "nemochonk", "general.name": family, "nemochonk.params.mtp.n_layers": 1, "tokenizer.ggml.model": "gpt2" };
  writeFileSync(join(dir, `nano/Maya-S/${family}-Maya-S-IQ2_M.gguf`), ggufBytes({ ...header, "general.quantized_by": "Maya" }));
  writeFileSync(join(dir, "other.gguf"), ggufBytes(header));
  writeFileSync(join(dir, `nano/refusal-directions/${family}-refusal-direction.bin`), ggufBytes({ "general.architecture": "controlvector", "maya.ablate.model": family }));
  const projector = join(dir, `nano/vision/mmproj-${family}-BF16.gguf`);
  writeFileSync(projector, ggufBytes({ "general.architecture": "clip" }));
  truncateSync(projector, 3_339_266_208);
  const backend = (engine?: "maya") => new Vllm({ url: "http://127.0.0.1:1/{port}", serving: mkdtempSync(join(tmpdir(), "lyrica-serving-")), models: "/models", ...(engine ? { engine } : {}) });
  const llamacpp = new LlamaCpp({ url: "http://127.0.0.1:1", serving: mkdtempSync(join(tmpdir(), "lyrica-serving-")), models: "/models", device: (i) => `CUDA${i}` });
  const host = new Scheduler({ monitor: new FakeGpus([]), backends: { llamacpp, vllm: backend(), maya: backend("maya") }, state: { get: () => ({}) } as never, log: stdoutLog });
  const [nano, other] = scanTextModels(dir).map((m) => host.withEngine(m));
  expect(nano).toMatchObject({ engine: "maya", builtInMtp: true, capabilities: { vision: true, ablate: true } });
  expect(other!.engine).toBeUndefined();
  // Neither file names its sampling. Maya sets its own; llama.cpp's gets Mistral's in each request.
  expect(nano!.starterSampling).toBeUndefined();
  expect(other!.starterSampling).toEqual({ temperature: 1, topP: 1, topK: 0, minP: 0.005 });
});

describe("the models folder", () => {
  it("finds GGUF and vLLM text models with their identity and capabilities", () => {
    const models = scanTextModels(modelsFolder());
    expect(models.map((m) => [m.id, m.kind, m.server])).toEqual([
      ["lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf", "chat", "llamacpp"],
      ["shared/embed-Q8_0.gguf", "embedding", "llamacpp"],
      ["shared/glm-Q3_K_XL.gguf", "chat", "llamacpp"],
      ["vllm/Qwen3-32B", "chat", "vllm"],
      ["vllm/remote", "chat", "vllm"],
      ["z/Qwen3-Reranker-4B.Q8_0.gguf", "rerank", "llamacpp"],
      ["z/judge-Q8_0.gguf", "rerank", "llamacpp"],
      ["z/qwen4-Q3_K_XL.gguf", "chat", "llamacpp"],
    ]);
    expect(models[3]!.size).toBe(16);
    const qwen = models[0]!;
    expect(qwen.identity).toEqual({ basename: "Qwen3", sizeLabel: "8B", finetune: null, baseModels: [{ name: "Qwen3 8B Base", organization: "Qwen", repoUrl: null }], sourceRepo: null });
    expect(qwen.capabilities).toEqual({ tools: true, vision: false, embedding: false, reasoning: ["off", "on"], opensThinking: true });
    expect(qwen.contextLength).toBe(40960);
    // The sampling its publisher recommends, which its server uses when a request sets none.
    expect(qwen.sampling).toEqual({ temperature: 0.7, topP: 0.8, topK: 20 });
    expect(models[3]!.sampling).toEqual({ temperature: 0.6, topP: 0.95, topK: 20, repeatPenalty: 1.05 });
    expect(models[1]!.sampling).toBeUndefined();
    expect(models[4]!.remoteCode).toBe(true);
  });

  it("lists a model's vision projector and MTP file as its companions, never as models of their own", () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-models-"));
    const repo = join(dir, "lyrica/huggingface/org/Model-GGUF");
    mkdirSync(join(repo, "Q4_K_M"), { recursive: true });
    mkdirSync(join(repo, "MTP"), { recursive: true });
    const chat = { "general.architecture": "qwen3", "qwen3.context_length": 40960, "tokenizer.ggml.model": "gpt2" };
    writeFileSync(join(repo, "Q4_K_M/Model-Q4_K_M.gguf"), ggufBytes(chat));
    writeFileSync(join(repo, "Model-Q8_0.gguf"), ggufBytes(chat));
    writeFileSync(join(repo, "mmproj-F32.gguf"), ggufBytes({ "general.architecture": "clip" }));
    writeFileSync(join(repo, "mmproj-F16.gguf"), ggufBytes({ "general.architecture": "clip" }));
    writeFileSync(join(repo, "MTP/mtp-Model-Q4_K_M.gguf"), ggufBytes(chat));
    writeFileSync(join(repo, "MTP/mtp-Model-Q8_0.gguf"), ggufBytes(chat));
    // A model with its own MTP layers needs no file.
    writeFileSync(join(dir, "Built-in-MTP.gguf"), ggufBytes({ ...chat, "qwen3.nextn_predict_layers": 1 }));
    const models = scanTextModels(dir);
    const base = "lyrica/huggingface/org/Model-GGUF";
    expect(models.map((m) => [m.id, m.mmproj, m.mtp ?? null, !!m.builtInMtp, m.capabilities.vision])).toEqual([
      ["Built-in-MTP.gguf", null, null, true, false],
      [`${base}/Model-Q8_0.gguf`, `${base}/mmproj-F16.gguf`, `${base}/MTP/mtp-Model-Q8_0.gguf`, false, true],
      [`${base}/Q4_K_M/Model-Q4_K_M.gguf`, `${base}/mmproj-F16.gguf`, `${base}/MTP/mtp-Model-Q4_K_M.gguf`, false, true],
    ]);
  });
});

describe("DFlash drafts", () => {
  const auto = { placement: { mode: "auto" as const } };

  it("gives a GGUF its DFlash file, drafts its whole block, and counts it where llama.cpp's measurement leaves it out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-models-"));
    mkdirSync(join(dir, "dflash"));
    writeFileSync(join(dir, "Model-Q8_0.gguf"), ggufBytes({ "general.architecture": "muse-glimmer", "muse-glimmer.context_length": 40960, "tokenizer.ggml.model": "gpt2" }));
    writeFileSync(join(dir, "dflash/dflash-Model-Q8_0.gguf"), ggufBytes({ "general.architecture": "dflash", "dflash.block_size": 16 }));
    const models = scanTextModels(dir);
    expect(models.map((m) => [m.id, m.mtp, m.draftTokens])).toEqual([["Model-Q8_0.gguf", "dflash/dflash-Model-Q8_0.gguf", 15]]);
    const model = { ...models[0]!, mtpSize: 10 * 2 ** 30 };

    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    const router = await fakeLlamaRouter("loaded", { serving });
    open.push({ close: () => router.server.close() });
    const llama = new LlamaCpp({ url: router.url, serving, models: "/models", device: (i) => `CUDA${i}` });
    const at = { gpus: [0, 1], split: [3, 1], parallel: null, share: null, need: {} };
    const off = await llama.measure(model, at, { ...auto, mtp: false });
    const on = await llama.measure(model, at, auto);
    expect([0, 1].map((g) => on[g]!.bytes - off[g]!.bytes)).toEqual([8.25 * 2 ** 30, 2.75 * 2 ** 30]);
    const ini = readFileSync(join(serving, "llamacpp.ini"), "utf8");
    expect(ini).toContain("model-draft = /models/dflash/dflash-Model-Q8_0.gguf\n");
    expect(ini).toContain("spec-type = draft-dflash\nspec-draft-n-max = 15\n");
  });

  it("leaves unrelated GGUFs alone when a DFlash file is in a shared folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-models-"));
    const chat = { "general.architecture": "qwen3", "tokenizer.ggml.model": "gpt2", "qwen3.nextn_predict_layers": 1 };
    mkdirSync(join(dir, "other"));
    writeFileSync(join(dir, "Qwen3-8B-Q8_0.gguf"), ggufBytes(chat));
    writeFileSync(join(dir, "other/Qwen3-4B-Q8_0.gguf"), ggufBytes(chat));
    writeFileSync(join(dir, "dflash-Muse-Glimmer-1.5-30B-Q8_0.gguf"), ggufBytes({ "general.architecture": "dflash", "dflash.block_size": 16 }));
    expect(scanTextModels(dir).map((m) => [m.mtp, m.builtInMtp])).toEqual([[null, true], [null, true]]);
  });

  it("gives a safetensors model and its fine-tune the draft folder made for them, and never lists that folder as a model", () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-models-"));
    const folder = (name: string, config: object) => {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "config.json"), JSON.stringify(config));
      writeFileSync(join(dir, name, "model.safetensors"), Buffer.alloc(64));
    };
    const target = (hidden: number) => ({ architectures: ["MuseGlimmerForConditionalGeneration"], model_type: "muse_glimmer", text_config: { hidden_size: hidden, num_hidden_layers: 4, num_attention_heads: 8, num_key_value_heads: 8, max_position_embeddings: 40960 } });
    folder("Model-NVFP4", target(1024));
    folder("Model-NVFP4-Tuned", target(1024));
    folder("Other", target(2048));
    folder("Model-NVFP4-assistant", { architectures: ["DFlash2DraftModel"], hidden_size: 1024, num_hidden_layers: 5, num_attention_heads: 8, num_key_value_heads: 8, sliding_window: 2048, dflash_config: { block_size: 16 } });
    expect(scanTextModels(dir).map((m) => [m.id, m.mtp ?? null, m.draftTokens ?? null]).sort()).toEqual([
      ["Model-NVFP4", "Model-NVFP4-assistant", 15],
      ["Model-NVFP4-Tuned", "Model-NVFP4-assistant", 15],
      ["Other", null, null],
    ]);
  });
});

describe("Nemotron 3.5 Super VL on vLLM", () => {
  it("loads without its repository's code, drafts with its own MTP layers and gets NVIDIA's settings", () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-models-"));
    const config = (model_type: string) => JSON.stringify({ architectures: ["NemotronH_Omni_Reasoning_V3"], auto_map: { AutoConfig: "configuration.X" }, model_type, vision_config: {},
      llm_config: { model_type: "nemotron_h", hidden_size: 4096, num_attention_heads: 32, num_key_value_heads: 2, head_dim: 128, num_nextn_predict_layers: 1, max_position_embeddings: 1048576,
        layers_block_type: ["mamba", "moe", "mamba", "attention", "moe", "attention"] } });
    for (const [name, type] of [["super", "nemotron_h_omni"], ["unknown", "something_else"]] as const) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "config.json"), config(type));
      writeFileSync(join(dir, name, "model.safetensors"), Buffer.alloc(64));
      writeFileSync(join(dir, name, "chat_template.jinja"), "{% if tools %}<function={% endif %}{% if enable_thinking %}{% endif %}");
    }
    const [model, unknown] = scanTextModels(dir);
    expect(model).toMatchObject({ remoteCode: false, builtInMtp: true, contextLength: 1048576, kvPerToken: 2 * 2 * 2 * 128, toolCallParser: "qwen3_coder", reasoningParser: "nemotron_v3", capabilities: { vision: true, tools: true } });
    expect(unknown!.remoteCode).toBe(true);

    const argv = (mtp?: boolean) => {
      const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
      const vllm = new Vllm({ url: "http://127.0.0.1:{port}", serving, models: dir });
      void vllm.load(model!, { gpus: [0], split: null, parallel: null, share: 0.9, need: {} }, { placement: { mode: "auto" }, ...(mtp === undefined ? {} : { mtp }) }, undefined, AbortSignal.abort()).catch(() => {});
      const spec = JSON.stringify(Object.values(JSON.parse(readFileSync(join(serving, "vllm.json"), "utf8")).servers)[0]);
      const run = spawnSync("python3", ["-c", "import json,sys; sys.path.insert(0, sys.argv[1]); import supervisor; print(' '.join(supervisor.argv(json.loads(sys.argv[2]))))", new URL("../vllm", import.meta.url).pathname, spec], { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
      return run.stdout;
    };
    expect(argv()).toContain('--mamba-backend flashinfer --mamba-ssm-cache-dtype float16 --enable-mamba-cache-stochastic-rounding --mamba-cache-philox-rounds 5 --enable-mamba-shared-prefix-checkpoint --block-size 64 --prefix-match-unit 64 --speculative-config {"method":"mtp","num_speculative_tokens":5}');
    expect(argv(false)).not.toContain("--speculative-config");
    expect(argv()).not.toContain("trust-remote-code");
  });
});

describe("routing /v1 to the model servers", () => {
  async function stack(logger?: Logger, models = modelsFolder()) {
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    const router = await fakeLlamaRouter("loaded", { serving });
    open.push({ close: () => router.server.close() });
    const lines: string[] = [];
    const log: Logger = logger ?? ((event, fields) => void lines.push(JSON.stringify({ event, ...fields })));
    const h = await startHost({ log, modelsDir: models });
    open.push(h.host);
    const gpus = new FakeGpus([24]);
    const llamacpp = new LlamaCpp({ url: router.url, serving, models: "/models", device: (i) => `CUDA${i}` });
    const vllm = new Vllm({ url: "http://127.0.0.1:1/{port}", serving, models: "/models" });
    const scheduler = new Scheduler({ monitor: gpus, backends: { llamacpp, vllm }, state: h.host.state, log });
    h.host.runtime = new Runtime({ scheduler, modelsDir: models, state: h.host.state, log });
    await h.host.runtime.start();
    return { ...h, me: lyrica(), lines, serving, router, gpus, models };
  }

  async function paired(s: Awaited<ReturnType<typeof stack>>) {
    const http = await import("node:http");
    const code: string = await new Promise((resolve) => {
      const r = http.request({ host: "127.0.0.1", port: s.local, path: "/dashboard/pairing", method: "POST", headers: { host: "127.0.0.1:7236" } }, (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => resolve(JSON.parse(d).code));
      });
      r.end();
    });
    return pair(s.tls, s.me, code);
  }

  // Hold a real result at the worker boundary. No timing assumptions about the
  // traversal, and the host cannot publish until the test releases the result.
  function holdResult(runtime: Runtime) {
    const worker = runtime["scanner"]["worker"]!;
    const [deliver] = worker.listeners("message");
    worker.removeAllListeners("message");
    return new Promise<() => void>((resolve) => {
      worker.once("message", (data) => resolve(() => {
        worker.on("message", deliver as (data: unknown) => void);
        worker.emit("message", data);
      }));
    });
  }

  it("lists the old catalogue, streams and cancels while a real rescan is pending", async () => {
    const s = await stack();
    const auth = { port: s.tls, identity: s.me, pinned: await paired(s) };
    const list = async () => (await call({ ...auth, path: "/host/v1/models" })).body.models.map((m: { id: string }) => m.id);
    const before = await list();
    writeFileSync(join(s.models, "new.gguf"), ggufBytes({ "tokenizer.ggml.model": "gpt2" }));
    const result = holdResult(s.host.runtime!);
    const pending = call({ ...auth, path: "/host/v1/scan", method: "POST" });
    const release = await result;
    expect(await list()).toEqual(before);
    const cancelled = new Promise<void>((resolve) => {
      s.router.server.on("request", (req, res) => {
        if (req.url === "/v1/chat/completions") res.once("close", resolve);
      });
    });
    const req = https.request({
      host: "127.0.0.1", port: s.tls, key: s.me.key, cert: s.me.cert, rejectUnauthorized: false,
      path: "/v1/chat/completions", method: "POST", headers: { "content-type": "application/json" },
    });
    const answer = once(req, "response");
    const model = "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf";
    req.end(JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "HOLD" }] }));
    const [res] = await answer;
    const [chunk] = await once(res, "data");
    res.destroy();
    expect(chunk.toString()).toContain("HOLD");
    await cancelled;
    expect(s.host.runtime!.models.map((m) => m.id)).toEqual(before);
    release();
    expect((await pending).body).toEqual({ models: before.length + 1, parts: 0, proposals: 0 });
    expect(await list()).toContain("new.gguf");
  });

  it("discards a scan overtaken by deletion and publishes one follow-up for all callers", async () => {
    const s = await stack();
    const runtime = s.host.runtime!;
    let publications = 0;
    runtime.afterScan = () => ({ parts: 0, proposals: ++publications });
    const result = holdResult(runtime);
    const pending = runtime.scan();
    const release = await result;
    const id = "shared/embed-Q8_0.gguf";
    unlinkSync(join(s.models, id));
    runtime.changed(id);
    const burst = Array.from({ length: 8 }, () => runtime.scan());
    release();
    expect(publications).toBe(0);
    expect(runtime.models.some((m) => m.id === id)).toBe(false);
    const counts = await Promise.all([pending, ...burst]);
    expect(publications).toBe(1);
    expect(counts.every((r) => r.proposals === 1)).toBe(true);
    expect(runtime.models.some((m) => m.id === id)).toBe(false);
  });

  it("keeps the catalogue after worker loss, recovers and rejects outstanding scans on close", async () => {
    const s = await stack();
    const runtime = s.host.runtime!;
    const before = runtime.models;
    const result = holdResult(runtime);
    const lost = expect(runtime.scan()).rejects.toMatchObject({ code: "unavailable" });
    await result;
    await runtime["scanner"]["worker"]!.terminate();
    await lost;
    expect(runtime.models).toBe(before);
    await expect.poll(async () => runtime.scan().catch(() => null), { timeout: 5000 }).toMatchObject({ models: before.length });
    const closing = holdResult(runtime);
    const pending = [runtime.scan(), runtime.scan()].map((scan) => expect(scan).rejects.toMatchObject({ code: "unavailable" }));
    await closing;
    await runtime.close();
    await Promise.all(pending);
  });

  it("leaves out a model folder with a dead link to its weights, names it in the log and lists the rest", async () => {
    const models = modelsFolder();
    mkdirSync(join(models, "broken"));
    writeFileSync(join(models, "broken/config.json"), JSON.stringify({ architectures: ["LlamaForCausalLM"] }));
    symlinkSync("/nowhere", join(models, "broken/model.safetensors"));
    const s = await stack(undefined, models);
    expect(s.host.runtime!.models.length).toBeGreaterThan(0);
    expect(s.lines).toContain(JSON.stringify({ event: "model skipped", path: "broken", error: "ENOENT" }));
  });

  it("keeps waiting for a slow scan while it reaches files, and stops one that has stalled", async () => {
    const s = await stack();
    const runtime = s.host.runtime!;
    const result = holdResult(runtime);
    const pending = expect(runtime.scan()).rejects.toMatchObject({ code: "unavailable" });
    await result;
    const { timer } = runtime["scanner"]["active"]!;
    const refresh = vi.spyOn(timer, "refresh");
    const worker = runtime["scanner"]["worker"]!;
    // The worker's listener, held back above, gets its progress message.
    runtime["scanner"]["received"](worker, "progress");
    expect(refresh).toHaveBeenCalledOnce();
    (timer as unknown as { _onTimeout(): void })._onTimeout();
    await pending;
    expect(s.lines).toContain(JSON.stringify({ event: "scan failed", reason: "timeout" }));
  });

  it("puts the old projector back after a failed reload, even when a scan replaced the model meanwhile", async () => {
    const s = await stack();
    const runtime = s.host.runtime!;
    const pinned = await paired(s);
    const id = "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf";
    const api = (path: string, body: object, method = "POST") => call({ port: s.tls, path, method, identity: s.me, pinned, body });
    writeFileSync(join(s.models, "shared/finetune-mmproj-F16.gguf"), ggufBytes({ "general.architecture": "clip" }));
    await runtime.scan();
    await api("/host/v1/models/load", { model: id });
    await api("/host/v1/models/settings", { model: id, settings: { placement: { mode: "auto" }, mmproj: "shared/finetune-mmproj-F16.gguf" } }, "PUT");
    const reload = runtime.scheduler.reload.bind(runtime.scheduler);
    vi.spyOn(runtime.scheduler, "reload").mockImplementation(async (model) => {
      const load = vi.spyOn(runtime.scheduler["o"].backends.llamacpp!, "load").mockImplementationOnce(async () => {
        await runtime.scan();
        throw new Error("bad projector");
      });
      await reload(model).finally(() => load.mockRestore());
    });
    expect((await api("/host/v1/models/reload", { model: id })).status).not.toBe(200);
    expect(runtime.models.find((m) => m.id === id)).toMatchObject({ mmproj: null, capabilities: { vision: false } });
  });

  it("forgets a client's chats by erasing the slots of each model that served them, which stays loaded", async () => {
    const s = await stack();
    const pinned = await paired(s);
    const id = "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf";
    const forget = () => call({ port: s.tls, path: "/host/v1/forget", method: "POST", identity: s.me, pinned, body: {} });
    // Nothing served yet: nothing to erase.
    expect((await forget()).status).toBe(202);
    await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: id, messages: [{ role: "user", content: MARKER }] } });
    // Only what the request names is taken: a field is refused.
    expect((await call({ port: s.tls, path: "/host/v1/forget", method: "POST", identity: s.me, pinned, body: { all: true } })).status).toBe(400);
    expect((await forget()).status).toBe(202);
    // Its one slot (parallel 1) is erased, and the model stays loaded.
    await expect.poll(() => s.router.erased).toEqual([`${id} 0`]);
    expect(s.router.status.get(id)).toBe("loaded");
    // The preset turns the slot routes on, with saves on the container's tmpfs.
    expect(readFileSync(join(s.serving, "llamacpp.ini"), "utf8")).toMatch(/\[\*\]\n[^[]*\nslot-save-path = \/tmp\n/);
    // The log says how many, never what.
    await expect.poll(() => s.lines.some((l) => l.includes('"event":"forgot"'))).toBe(true);
    expect(s.lines.join("\n")).not.toContain(MARKER);
    // A forget with nothing served since erases nothing more.
    await forget();
    await new Promise((r) => setTimeout(r, 50));
    expect(s.router.erased).toHaveLength(1);
    // An erase llama.cpp refuses is counted in the log, not passed over.
    await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: id, messages: [{ role: "user", content: "x" }] } });
    s.router.refuseErase(true);
    await forget();
    await expect.poll(() => s.lines.some((l) => l.includes('"event":"forgot"') && l.includes('"failed":1'))).toBe(true);
  });

  it("erases a chat whose model was still loading when the client's last forget came", async () => {
    const s = await stack();
    const pinned = await paired(s);
    const id = "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf";
    const forget = () => call({ port: s.tls, path: "/host/v1/forget", method: "POST", identity: s.me, pinned, body: {} });
    const load = LlamaCpp.prototype.load;
    let go!: () => void, loading!: () => void;
    const hold = new Promise<void>((r) => (go = r)), began = new Promise<void>((r) => (loading = r));
    const spy = vi.spyOn(LlamaCpp.prototype, "load").mockImplementation(async function (this: LlamaCpp, ...a) { loading(); await hold; return load.apply(this, a); });
    try {
      const reply = call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: id, messages: [{ role: "user", content: MARKER }] } });
      await began;
      await forget();
      await expect.poll(() => s.lines.filter((l) => l.includes('"event":"forgot"')).length).toBe(1);
      go();
      expect((await reply).status).toBe(200);
      await forget();
      await expect.poll(() => s.router.erased).toEqual([`${id} 0`]);
    } finally {
      spy.mockRestore();
    }
  });

  it("loads the model, streams the answer and counts tokens, with no text in logs or on disk", async () => {
    const s = await stack();
    const pinned = await paired(s);
    const id = "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf";

    const listed = await call({ port: s.tls, path: "/v1/models", identity: s.me, pinned });
    expect(listed.body.data.map((m: { id: string }) => m.id)).toContain(id);

    const streamed = await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: id, stream: true, messages: [{ role: "user", content: MARKER }] } });
    expect(streamed.status).toBe(200);
    expect(streamed.body).toContain(MARKER);
    expect(streamed.body).toContain("[DONE]");

    const plain = await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: id, messages: [{ role: "user", content: MARKER }] } });
    expect(plain.body.choices[0].message.content).toBe(`echo: ${MARKER}`);


    s.router.status.set(id, "unloaded");
    const missing = await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: id, stream: true, messages: [{ role: "user", content: "retry" }] } });
    expect(missing.status).toBe(503);
    expect(missing.body.error.code).toBe("model_unavailable");
    expect(s.host.runtime!.scheduler.placement(id)).toBeNull();
    await s.host.runtime!.scheduler.loadNow(scanTextModels(modelsFolder()).find((m) => m.id === id)!);

    // llama.cpp got a preset for the model on GPU 0, at its trained 40960 tokens: with none saved, the largest that fits.
    expect(readFileSync(join(s.serving, "llamacpp.ini"), "utf8")).toContain(`[${id}]\nmodel = /models/${id}\ndevice = CUDA0\nsplit-mode = none\nc = 40960\nn-gpu-layers = 999\nflash-attn = on\nparallel = 1\nkv-unified = true`);
    const status = await call({ port: s.tls, path: "/host/v1/status", identity: s.me, pinned });
    expect(status.body.gpus[0].models[0]).toMatchObject({ id, state: "loaded", busy: false });

    const usage = await call({ port: s.tls, path: "/host/v1/usage", identity: s.me, pinned });
    expect(usage.body.models).toEqual([{ id, requests: 2, promptTokens: 14, completionTokens: 6, images: 0, audioSeconds: 0, seconds: expect.any(Number) }]);

    expect(s.lines.join("\n")).not.toContain(MARKER);
    for (const f of readdirSync(s.dataDir)) expect(readFileSync(join(s.dataDir, f), "utf8")).not.toContain(MARKER);
    for (const f of readdirSync(s.serving)) expect(readFileSync(join(s.serving, f), "utf8")).not.toContain(MARKER);

    // GLM-5.3's template takes the effort as a template argument, in its words: Lyrica's high is its max.
    const glm = "shared/glm-Q3_K_XL.gguf";
    await s.host.runtime!.scheduler.loadNow(scanTextModels(modelsFolder()).find((m) => m.id === glm)!);
    await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: glm, reasoning_effort: "high", messages: [{ role: "user", content: "x" }] } });
    expect(s.router.chats.at(-1)).toMatchObject({ chat_template_kwargs: { reasoning_effort: "max" } });
    expect(s.router.chats.at(-1)).not.toHaveProperty("reasoning_effort");
    // Qwen 4's template has both: an effort in its words (Lyrica's high is its xhigh), and off is its switch.
    const qwen4 = "z/qwen4-Q3_K_XL.gguf";
    await s.host.runtime!.scheduler.loadNow(scanTextModels(modelsFolder()).find((m) => m.id === qwen4)!);
    await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: qwen4, reasoning_effort: "high", messages: [{ role: "user", content: "x" }] } });
    expect(s.router.chats.at(-1)).toMatchObject({ chat_template_kwargs: { reasoning_effort: "xhigh" } });
    await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: qwen4, reasoning_effort: "none", messages: [{ role: "user", content: "x" }] } });
    expect(s.router.chats.at(-1)).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
    expect(s.router.chats.at(-1)).not.toHaveProperty("reasoning_effort");
    // GLM has no off: none passes through as sent.
    await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: glm, reasoning_effort: "none", messages: [{ role: "user", content: "x" }] } });
    expect(s.router.chats.at(-1)).toMatchObject({ reasoning_effort: "none" });
    // Qwen3's switch template keeps the request as sent.
    await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: id, reasoning_effort: "high", messages: [{ role: "user", content: "x" }] } });
    expect(s.router.chats.at(-1)).toMatchObject({ reasoning_effort: "high" });
  });

  it("gives a starter's model its publisher's sampling for what a request leaves out, by whether it thinks", async () => {
    const dir = modelsFolder();
    const starter = TEXT_STARTERS.find((x) => x.id === "qwen3.5-9b")!;
    mkdirSync(join(dir, `lyrica/huggingface/${starter.repo}`), { recursive: true });
    // As its real file: no general.sampling keys, and a thinking switch.
    writeFileSync(join(dir, starter.model), ggufBytes({
      "general.architecture": "qwen3", "qwen3.context_length": 40960, "tokenizer.ggml.model": "gpt2",
      "tokenizer.chat_template": "{% if tools %}{% endif %}{%- if enable_thinking is defined and enable_thinking is true %}<think>{% endif %}",
    }));
    const s = await stack(undefined, dir);
    const pinned = await paired(s);
    const send = async (model: string, body: object) => {
      await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model, messages: [{ role: "user", content: "x" }], ...body } });
      const { temperature, top_p, top_k, min_p, presence_penalty } = s.router.chats.at(-1) as Record<string, number>;
      return [temperature, top_p, top_k, min_p, presence_penalty];
    };
    // Qwen's card: thinking (llama.cpp's default without the switch), then non-thinking.
    expect(await send(starter.model, {})).toEqual([1, 0.95, 20, 0, 1.5]);
    expect(await send(starter.model, { chat_template_kwargs: { enable_thinking: true } })).toEqual([1, 0.95, 20, 0, 1.5]);
    expect(await send(starter.model, { chat_template_kwargs: { enable_thinking: false } })).toEqual([0.7, 0.8, 20, 0, 1.5]);
    expect(await send(starter.model, { reasoning_effort: "none" })).toEqual([0.7, 0.8, 20, 0, 1.5]);
    // A value the request sets stays.
    expect(await send(starter.model, { temperature: 0.2, presence_penalty: 0 })).toEqual([0.2, 0.95, 20, 0, 0]);
    // Any other model's request goes as sent.
    expect(await send("lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf", {})).toEqual([undefined, undefined, undefined, undefined, undefined]);
    const listed = await call({ port: s.tls, path: "/host/v1/models", identity: s.me, pinned });
    expect(listed.body.models.find((m: { id: string }) => m.id === starter.model).sampling).toEqual({ temperature: 1, topP: 0.95, topK: 20, minP: 0, presencePenalty: 1.5 });
  });

  it("writes no prompt text to its real output or anywhere on disk, on success and on errors", async () => {
    // Capture what the process itself prints, with host-api's real logger.
    const printed: string[] = [];
    const out = process.stdout.write.bind(process.stdout);
    const err = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array) => (printed.push(String(chunk)), true)) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => (printed.push(String(chunk)), true)) as typeof process.stderr.write;
    try {
      const s = await stack(stdoutLog);
      const pinned = await paired(s);
      const id = "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf";
      const ask = (content: string, extra = {}) => call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: id, messages: [{ role: "user", content }], ...extra } });
      expect((await ask(MARKER)).status).toBe(200);
      expect((await ask(`${MARKER} FAIL`)).status).toBe(500);
      await ask(`${MARKER} BREAK`, { stream: true }).catch(() => null);
      // A cut-off answer doesn't leave the model busy.
      await new Promise((r) => setTimeout(r, 50));
      expect(((await s.host.runtime!.scheduler.status())[0] as any).models[0].busy).toBe(false);
      expect((await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: `${MARKER}.gguf`, messages: [] } })).status).toBe(404);
      expect((await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: id, messages: [{ content: MARKER }], [MARKER]: 1 } })).status).toBe(200);
      await new Promise((r) => setTimeout(r, 50));
      s.host.runtime!.flush();
      for (const dir of [s.dataDir, s.serving]) {
        for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) {
          if (f.isFile()) expect(await readFile(join(f.parentPath, f.name), "latin1")).not.toContain(MARKER);
        }
      }
    } finally {
      process.stdout.write = out;
      process.stderr.write = err;
    }
    expect(printed.join("")).toContain('"event":"loaded"');
    expect(printed.join("")).not.toContain(MARKER);
  });

  it("refuses work while paused, and says so plainly", async () => {
    const s = await stack();
    const pinned = await paired(s);
    expect((await call({ port: s.tls, path: "/host/v1/pause", identity: s.me, pinned, body: {} })).status).toBe(200);
    const reply = await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: "shared/embed-Q8_0.gguf", input: "x" } });
    expect(reply.status).toBe(400); // the wrong endpoint for an embedding model is checked first
    // A raw prompt is a reranker's alone.
    expect((await call({ port: s.tls, path: "/v1/completions", identity: s.me, pinned, body: { model: "shared/embed-Q8_0.gguf", prompt: "x" } })).status).toBe(400);
    expect((await call({ port: s.tls, path: "/v1/completions", identity: s.me, pinned, body: { model: "z/judge-Q8_0.gguf", prompt: "x" } })).status).toBe(503);
    const embed = await call({ port: s.tls, path: "/v1/embeddings", identity: s.me, pinned, body: { model: "shared/embed-Q8_0.gguf", input: "x" } });
    expect(embed.status).toBe(503);
    expect(embed.body.error).toEqual({ code: "paused", message: "The model host is paused." });
    expect(s.host.state.get().paused).toBe(true);
  });

  it("serves /v1 to paired clients only, not to the dashboard", async () => {
    const s = await stack();
    const http = await import("node:http");
    const status: number = await new Promise((resolve) => {
      const r = http.request({ host: "127.0.0.1", port: s.local, path: "/v1/models", headers: { host: "127.0.0.1:7236" } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      r.end();
    });
    expect(status).toBe(403);
  });

  it("shares display names without changing the inference ID or requiring a reload", async () => {
    const s = await stack();
    const pinned = await paired(s);
    const model = "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf";
    const auth = { port: s.tls, identity: s.me, pinned };
    const put = (displayName: unknown) => call({ ...auth, path: "/host/v1/models/display-name", method: "PUT", body: { model, displayName } });
    const read = async () => (await call({ ...auth, path: "/host/v1/models" })).body.models.find((m: { id: string }) => m.id === model);
    const original = await read();
    expect((await put("  Qwen at home  ")).status).toBe(200);
    expect(await read()).toEqual({ ...original, displayName: "Qwen at home" });
    for (const invalid of [true, "a".repeat(121), "two\nlines", "shared/embed-Q8_0.gguf"]) expect((await put(invalid)).status).toBe(400);
    expect((await put(null)).status).toBe(200);
    expect(await read()).toEqual(original);
  });

  it("saves a model's settings, refuses an impossible placement, and applies them on Reload", async () => {
    const s = await stack();
    const pinned = await paired(s);
    const id = "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf";
    const put = (settings: object) => call({ port: s.tls, path: "/host/v1/models/settings", method: "PUT", identity: s.me, pinned, body: { model: id, settings } });
    expect((await put({ placement: { mode: "gpus", gpus: [3] } })).body.error.message).toBe("There's no GPU 3.");
    const saved = await put({ placement: { mode: "gpus", gpus: [0] }, contextLength: 16384, kvCacheType: "q8_0", flashAttention: "on", parallel: 2 });
    expect(saved.body).toMatchObject({ contextLength: 16384, maxContextLength: 40960, placement: { mode: "gpus", gpus: [0] } });
    const got = await call({ port: s.tls, path: `/host/v1/models/settings?model=${encodeURIComponent(id)}`, identity: s.me, pinned });
    expect(got.body.settings).toEqual({ placement: { mode: "gpus", gpus: [0] }, contextLength: 16384, kvCacheType: "q8_0", flashAttention: "on", parallel: 2 });
    await call({ port: s.tls, path: "/host/v1/models/load", identity: s.me, pinned, body: { model: id } });
    await put({ placement: { mode: "gpus", gpus: [0] }, contextLength: 8192, flashAttention: "off" });
    // Saved settings wait for the next load; Reload applies them now.
    expect(readFileSync(join(s.serving, "llamacpp.ini"), "utf8")).toContain("c = 16384");
    await call({ port: s.tls, path: "/host/v1/models/reload", identity: s.me, pinned, body: { model: id } });
    expect(readFileSync(join(s.serving, "llamacpp.ini"), "utf8")).toContain("c = 8192");
    expect(readFileSync(join(s.serving, "llamacpp.ini"), "utf8")).toContain("flash-attn = off");
    expect(readFileSync(join(s.serving, "llamacpp.ini"), "utf8")).not.toContain("cache-type-k");
  });

  it("loads a projector picked by hand from anywhere in the models folder, instead of none matched by name", async () => {
    const s = await stack();
    const pinned = await paired(s);
    const id = "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf";
    writeFileSync(join(s.models, "shared/finetune-mmproj-F16.gguf"), ggufBytes({ "general.architecture": "clip" }));
    await call({ port: s.tls, path: "/host/v1/scan", identity: s.me, pinned, body: {} });
    const get = async () => (await call({ port: s.tls, path: `/host/v1/models/settings?model=${encodeURIComponent(id)}`, identity: s.me, pinned })).body;
    expect(await get()).toMatchObject({ projector: null, matchedProjector: null, projectors: [{ path: "shared/finetune-mmproj-F16.gguf" }], extras: { vision: false } });
    const put = (settings: object) => call({ port: s.tls, path: "/host/v1/models/settings", method: "PUT", identity: s.me, pinned, body: { model: id, settings } });
    expect((await put({ placement: { mode: "auto" }, mmproj: "shared/none.gguf" })).body.error.message).toMatch(/no projector at that path/);
    // The choice made while the scan is in flight must win over the automatic match.
    const result = holdResult(s.host.runtime!);
    const scan = s.host.runtime!.scan();
    const release = await result;
    expect((await put({ placement: { mode: "auto" }, mmproj: "shared/finetune-mmproj-F16.gguf" })).body.capabilities.vision).toBe(true);
    release();
    await scan;
    expect(await get()).toMatchObject({ projector: "shared/finetune-mmproj-F16.gguf", extras: { vision: true } });
    await call({ port: s.tls, path: "/host/v1/models/load", identity: s.me, pinned, body: { model: id } });
    expect(readFileSync(join(s.serving, "llamacpp.ini"), "utf8")).toContain("mmproj = /models/shared/finetune-mmproj-F16.gguf");
    // Kept across a rescan; gone with its setting.
    await call({ port: s.tls, path: "/host/v1/scan", identity: s.me, pinned, body: {} });
    expect((await get()).projector).toBe("shared/finetune-mmproj-F16.gguf");
    await put({ placement: { mode: "auto" } });
    expect(await get()).toMatchObject({ projector: null, extras: { vision: false } });
  });

  it("loads LoRAs made for the model's architecture, counts them, and turns a chat's strengths by file into llama.cpp's ids", async () => {
    const s = await stack();
    const pinned = await paired(s);
    const id = "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf";
    mkdirSync(join(s.models, "loras"), { recursive: true });
    const lora = (arch: string, size: number) => Buffer.concat([ggufBytes({ "general.architecture": arch, "general.type": "adapter", "adapter.type": "lora", "adapter.lora.alpha": 32 }), Buffer.alloc(size)]);
    writeFileSync(join(s.models, "loras/a.gguf"), lora("qwen3", 1000));
    writeFileSync(join(s.models, "loras/b.gguf"), lora("qwen3", 2000));
    writeFileSync(join(s.models, "loras/other.gguf"), lora("llama", 10));
    // llama.cpp's lora-scaled can't carry a "," or ":" in a path, so such a file isn't listed.
    writeFileSync(join(s.models, "loras/style, v2.gguf"), lora("qwen3", 10));
    await call({ port: s.tls, path: "/host/v1/scan", identity: s.me, pinned, body: {} });
    const models = (await call({ port: s.tls, path: "/host/v1/models", identity: s.me, pinned })).body.models;
    // An adapter is never a model of its own.
    expect(models.some((m: { id: string }) => m.id.startsWith("loras/"))).toBe(false);
    const get = async () => (await call({ port: s.tls, path: `/host/v1/models/settings?model=${encodeURIComponent(id)}`, identity: s.me, pinned })).body;
    expect((await get()).adapters).toEqual([
      { path: "loras/a.gguf", size: expect.any(Number), architecture: "qwen3", alpha: 32 },
      { path: "loras/b.gguf", size: expect.any(Number), architecture: "qwen3", alpha: 32 },
    ]);
    const put = (settings: object) => call({ port: s.tls, path: "/host/v1/models/settings", method: "PUT", identity: s.me, pinned, body: { model: id, settings } });
    expect((await put({ placement: { mode: "auto" }, loras: [{ file: "loras/none.gguf", strength: 1 }] })).body.error.message).toMatch(/no LoRA at that path/);
    expect((await put({ placement: { mode: "auto" }, loras: [{ file: "loras/other.gguf", strength: 1 }] })).body.error.message).toBe("That LoRA is for llama models.");
    expect((await put({ placement: { mode: "auto" }, loras: [{ file: "loras/style, v2.gguf", strength: 1 }] })).body.error.message).toMatch(/no LoRA at that path/);
    expect((await put({ placement: { mode: "auto" }, loras: [{ file: "loras/a.gguf", strength: 3 }] })).body.error.message).toMatch(/strength from 0 to 2/);
    const saved = await put({ placement: { mode: "auto" }, loras: [{ file: "loras/b.gguf", strength: 0.5 }, { file: "loras/a.gguf", strength: 1 }] });
    expect(saved.body.loras).toEqual([{ file: "loras/b.gguf", strength: 0.5 }, { file: "loras/a.gguf", strength: 1 }]);
    const model = s.host.runtime!.models.find((m) => m.id === id)!;
    expect(model.loraBytes).toBe(statSync(join(s.models, "loras/a.gguf")).size + statSync(join(s.models, "loras/b.gguf")).size);
    await call({ port: s.tls, path: "/host/v1/models/load", identity: s.me, pinned, body: { model: id } });
    expect(readFileSync(join(s.serving, "llamacpp.ini"), "utf8")).toContain("lora-scaled = /models/loras/b.gguf:0.5,/models/loras/a.gguf:1");
    // Every adapter is sent: one the chat leaves out keeps the model's strength, and a file it no longer loads is dropped.
    const chat = (loras: object) => call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: id, loras, messages: [{ role: "user", content: "x" }] } });
    await chat([{ file: "loras/a.gguf", strength: 0 }, { file: "loras/gone.gguf", strength: 1 }]);
    expect(s.router.chats.at(-1)).toMatchObject({ lora: [{ id: 0, scale: 0.5 }, { id: 1, scale: 0 }] });
    expect(s.router.chats.at(-1)).not.toHaveProperty("loras");
    expect((await chat([{ file: "loras/a.gguf", strength: 5 }])).status).toBe(400);
    // One saved away applies at the next load: until then the ids are the running server's, and its preset section
    // stays as it is when another model loads, as the router stops a running model whose section changed.
    const section = () => readFileSync(join(s.serving, "llamacpp.ini"), "utf8").split("\n[").find((x) => x.startsWith(id));
    const loadedWith = section();
    await put({ placement: { mode: "auto" }, loras: [{ file: "loras/a.gguf", strength: 1 }] });
    await chat([{ file: "loras/a.gguf", strength: 2 }]);
    expect(s.router.chats.at(-1)).toMatchObject({ lora: [{ id: 0, scale: 0.5 }, { id: 1, scale: 2 }] });
    expect((await call({ port: s.tls, path: "/v1/embeddings", identity: s.me, pinned, body: { model: "shared/embed-Q8_0.gguf", input: "x" } })).status).toBe(200);
    expect(section()).toBe(loadedWith);
    await call({ port: s.tls, path: "/host/v1/models/reload", identity: s.me, pinned, body: { model: id } });
    expect(section()).toContain("lora-scaled = /models/loras/a.gguf:1\n");
    await put({ placement: { mode: "auto" }, loras: [{ file: "loras/b.gguf", strength: 0.5 }, { file: "loras/a.gguf", strength: 1 }] });
    // Gone from the preset once the file is.
    unlinkSync(join(s.models, "loras/b.gguf"));
    await call({ port: s.tls, path: "/host/v1/scan", identity: s.me, pinned, body: {} });
    expect(s.host.runtime!.models.find((m) => m.id === id)!.loras).toEqual([{ file: "loras/a.gguf", strength: 1 }]);
    // Still saved, so the model's other settings can change around it.
    expect((await put({ placement: { mode: "auto" }, contextLength: 8192, loras: [{ file: "loras/b.gguf", strength: 0.5 }, { file: "loras/a.gguf", strength: 1 }] })).status).toBe(200);
  });

  it("serves a stretched model with llama.cpp's YaRN flags, and a stretch past the card's only when asked for anyway", async () => {
    const s = await stack();
    const pinned = await paired(s);
    const id = "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf";
    const put = (settings: object, anyway?: boolean) => call({ port: s.tls, path: "/host/v1/models/settings", method: "PUT", identity: s.me, pinned, body: { model: id, settings, ...(anyway ? { anyway } : {}) } });
    const stretch = (factor: number) => ({ placement: { mode: "auto" }, contextLength: 65536, stretch: { type: "yarn", factor, originalContext: 32768 } });
    expect((await put(stretch(2))).status).toBe(200);
    const got = await call({ port: s.tls, path: `/host/v1/models/settings?model=${encodeURIComponent(id)}`, identity: s.me, pinned });
    expect(got.body).toMatchObject({ contextLength: 65536, maxContextLength: 81920, trainedContextLength: 40960, recommended: null, stretchUntested: false });
    await call({ port: s.tls, path: "/host/v1/models/load", identity: s.me, pinned, body: { model: id } });
    expect(readFileSync(join(s.serving, "llamacpp.ini"), "utf8")).toContain("c = 65536\nrope-scaling = yarn\nrope-scale = 2\nyarn-orig-ctx = 32768\n");
    // The card documents 2: a stretch of 3 is refused until asked for anyway.
    s.host.state.update((st) => {
      st.recommended[id] = { native: 32768, factor: 2, originalContext: 32768, stretched: 65536, source: { hub: "huggingface", repo: "Qwen/Qwen3-8B", revision: "r1", at: "2026-10-12T00:00:00Z" } };
    });
    const above = await put(stretch(3));
    expect(above.body.error).toEqual({ code: "above_recommended", message: "Qwen documents 2." });
    expect((await put(stretch(3), true)).status).toBe(200);
  });

  it("refuses a model that would need remote code", async () => {
    const s = await stack();
    const pinned = await paired(s);
    const reply = await call({ port: s.tls, path: "/v1/chat/completions", identity: s.me, pinned, body: { model: "vllm/remote", messages: [] } });
    expect(reply.body.error.code).toBe("refused");
  });
});

describe("a request larger than the host takes", () => {
  it("is refused with 413, which Pi reads as a request too big for the model, so it compacts and tries again", async () => {
    const chunk = Buffer.alloc(1 << 20);
    const big = (async function* () { for (let i = 0; i <= 64; i++) yield chunk; })();
    const err = await readRaw(big).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostError);
    expect(err).toMatchObject({ status: 413, code: "too_large" });
    expect((await readRaw((async function* () { yield chunk; })())).length).toBe(1 << 20);
  });
});

it("starts Strata with F16 in place of a cache type saved for llama.cpp", async () => {
  const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
  const strata = new Vllm({ url: "http://127.0.0.1:1/{port}", serving, models: "/models", engine: "strata" });
  const model = textModel("muse.gguf", 9, { engine: "strata", architecture: "muse-glimmer" });
  for (const [saved, sent] of [["q4_0", "fp16"], [undefined, "fp16"], ["q8_0", "q8_0"], ["q4_1", "q4_1"]] as const) {
    const stop = new AbortController();
    const load = strata.load(model, { gpus: [0], split: null, parallel: null, share: null, need: {} }, { placement: { mode: "auto" }, ...(saved ? { kvCacheType: saved } : {}) }, undefined, stop.signal);
    expect(JSON.parse(readFileSync(strata.statePath, "utf8")).servers[model.id].kvType).toBe(sent);
    stop.abort();
    await expect(load).rejects.toThrow();
  }
});

it("keeps a chat off a short Maya context unless the user selected it", async () => {
  const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
  const id = "Maya-S/chat.gguf";
  const requests: number[] = [];
  let reported: number | undefined = 32768;
  const server = createServer((_req, res) => {
    const entry = JSON.parse(readFileSync(join(serving, "maya.json"), "utf8")).servers[id];
    // The supervisor closes the port when the host removes the entry during reload.
    if (!entry) return res.destroy();
    requests.push(entry.maxModelLen);
    res.end(JSON.stringify({ data: [{ id, status: { value: "loaded" }, context_length: reported, meta: { n_ctx: reported } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push({ close: () => new Promise<void>((resolve) => server.close(() => resolve())) });
  const maya = new Vllm({ engine: "maya", serving, models: "/models", url: "http://127.0.0.1:{port}",
    basePort: (server.address() as AddressInfo).port, loadTimeoutMs: 2500 });
  const monitor = new FakeGpus([96, 96]);
  const scheduler = new Scheduler({ monitor, state: new StateFile(serving), log: () => {},
    backends: { maya, llamacpp: new FakeBackend(monitor), vllm: new FakeBackend(monitor) } });
  const model = scheduler.withEngine(textModel(id, 316, { architecture: "deepseek41", contextLength: 1048576, mayaParts: { direction: undefined } }));
  await scheduler.start([model]);
  let calls = 0;
  const chat = () => scheduler.run(model, "chat", async () => ++calls);
  await expect(chat()).rejects.toMatchObject({ code: "model_unavailable" });
  expect(requests).toEqual([1048576]);
  expect(scheduler.placement(id)).toBeNull();
  expect(JSON.parse(readFileSync(maya.statePath, "utf8")).servers).toEqual({});
  reported = undefined;
  await expect(chat()).rejects.toMatchObject({ code: "model_unavailable" });
  expect(calls).toBe(0);
  scheduler.saveSettings(model, { placement: { mode: "auto" }, contextLength: 32768 });
  reported = 32768;
  await expect(chat()).resolves.toBe(1);
  expect(requests).toEqual([1048576, 1048576, 32768]);
  // Clearing the length takes effect on reload. The running server still has only 32K.
  scheduler.saveSettings(model, { placement: { mode: "auto" } });
  expect(scheduler.contextFor(model)).toBe(32768);
  reported = 1048576;
  await scheduler.reload(model);
  expect(requests.at(-1)).toBe(1048576);
  expect(scheduler.contextFor(model)).toBe(1048576);
  expect(scheduler.served(model).parallel).toBe(2);
  expect(scheduler.cacheBytes(model, scheduler.served(model))).toBe(1126 * 2 * 2 * 1048576);
  expect(scheduler.settings(model)).toEqual({ placement: { mode: "auto" } });
});

describe("the vLLM backend", () => {
  const model = { id: "m", kind: "chat", server: "vllm", format: "safetensors", size: 1, contextLength: 4096, remoteCode: false } as never;
  const at = { gpus: [0], split: null, parallel: null, share: 0.5, need: { 0: 1 } };

  it("shares one budget of host memory for prompts among vLLM's chat models, and gives an embedding model none", async () => {
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    let free = 100 * 2 ** 30, allowance = 0;
    const vllm = new Vllm({ url: "http://127.0.0.1:1/{port}", serving, models: "/models", memoryBytes: 96 * 2 ** 30, freeBytes: () => free, allowance: () => allowance });
    const kept = () => Object.fromEntries(Object.entries(JSON.parse(readFileSync(vllm.statePath, "utf8")).servers).map(([id, x]) => [id, (x as { cacheRam?: number }).cacheRam]));
    const stop = new AbortController();
    const load = (id: string, kind: "chat" | "embedding") =>
      vllm.load({ id, kind, server: "vllm", capabilities: {}, contextLength: 4096 } as never, { gpus: [0], share: 0.4 } as never, {} as never, undefined, stop.signal);
    const loads = [load("e", "embedding")];
    free = 16 * 2 ** 30;
    loads.push(load("a", "chat"));
    free = 100 * 2 ** 30;
    loads.push(load("b", "chat"), load("c", "chat"));
    expect(kept()).toEqual({ e: undefined, a: 8, b: 4, c: undefined });
    stop.abort();
    await Promise.allSettled(loads);
    // What the System RAM allowance leaves beside llama.cpp's own cache, near its maximum of 76 GiB.
    allowance = 70 * 2 ** 30;
    const near = new Vllm({ url: "http://127.0.0.1:1/{port}", serving, models: "/models", memoryBytes: 96 * 2 ** 30, freeBytes: () => free, allowance: () => allowance });
    const load2 = near.load({ id: "d", kind: "chat", server: "vllm", capabilities: {}, contextLength: 4096 } as never, { gpus: [0], share: 0.4 } as never, {} as never, undefined, AbortSignal.timeout(50));
    expect(kept()).toEqual({ d: 6 });
    await load2.catch(() => {});
  });

  it("erases a chat model's text through the server's forget, asking again while it is busy; Maya has none", async () => {
    let asked = 0;
    let then = 204;
    const server = createServer((req, res) => {
      if (req.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "m", context_length: 4096 }] }));
      res.writeHead(req.url === "/lyrica/forget" && req.method === "POST" && ++asked > 1 ? then : 503).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const [engine, status, calls, failed] of [["vllm", 204, 2, 0], ["vllm", 500, 2, 1], ["maya", 204, 0, 0]] as const) {
        asked = 0;
        then = status;
        const v = new Vllm({ url, serving: mkdtempSync(join(tmpdir(), "lyrica-serving-")), models: "/models", engine });
        await v.load(model, at as never, {} as never);
        expect(await v.eraseText(model)).toBe(failed);
        expect(asked).toBe(calls);
      }
    } finally {
      server.close();
    }
  });

  it("stops waiting as soon as the supervisor says the server exited", async () => {
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    const statusPath = join(serving, "status.json");
    const vllm = new Vllm({ url: "http://127.0.0.1:1/{port}", serving, models: "/models", statusPath });
    const started = Date.now();
    const loading = vllm.load(model, at, { placement: { mode: "auto" } });
    const { attempt, maxNumSeqs } = JSON.parse(readFileSync(join(serving, "vllm.json"), "utf8")).servers.m;
    // Served at 4096 tokens, it takes one request at a time.
    expect(maxNumSeqs).toBe(1);
    writeFileSync(statusPath, JSON.stringify({ failed: { m: { attempt, exitCode: 1, crashes: 1 } } }));
    await expect(loading).rejects.toThrow("vLLM couldn't start m");
    expect(Date.now() - started).toBeLessThan(10_000);
    // It is taken out of the supervisor's file, so it isn't retried.
    expect(JSON.parse(readFileSync(join(serving, "vllm.json"), "utf8")).servers).toEqual({});
  });

  it("waits at start for the servers of before a restart to be gone, but not for one loaded meanwhile", async () => {
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    const statusPath = join(serving, "status.json");
    const report = (running: object) => writeFileSync(statusPath, JSON.stringify({ failed: {}, running }));
    report({ m: "before" });
    const vllm = new Vllm({ url: "http://127.0.0.1:1/{port}", serving, models: "/models", statusPath });
    let done = false;
    const reset = vllm.reset().then(() => (done = true));
    await new Promise((r) => setTimeout(r, 700));
    expect(done).toBe(false);
    report({ m: "after" });
    await reset;
  });

  it("says what vLLM printed when the supervisor caught why a start failed", async () => {
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    const statusPath = join(serving, "status.json");
    const vllm = new Vllm({ url: "http://127.0.0.1:1/{port}", serving, models: "/models", statusPath });
    const loading = vllm.load(model, at, { placement: { mode: "auto" } });
    const { attempt } = JSON.parse(readFileSync(join(serving, "vllm.json"), "utf8")).servers.m;
    writeFileSync(statusPath, JSON.stringify({ failed: { m: { attempt, exitCode: 1, crashes: 1, error: "ImportError: soundfile is not installed" } } }));
    await expect(loading).rejects.toThrow("vLLM couldn't start m: ImportError: soundfile is not installed");
  });

  it("keeps prompts in an eighth of host memory, where that is more than llama.cpp's own 8 GiB", () => {
    const preset = (gib: number) => {
      const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
      new LlamaCpp({ url: "http://127.0.0.1:1", serving, models: "/models", device: (i) => `CUDA${i}`, memoryBytes: gib * 2 ** 30 });
      return readFileSync(join(serving, "llamacpp.ini"), "utf8");
    };
    expect(preset(128)).toContain("[*]\njinja = true\nno-webui = true\ncache-ram = 16384\n");
    expect(preset(1024)).toContain("cache-ram = 65536\n");
    expect(preset(32)).not.toContain("cache-ram");
  });

  it("names the exit code when llama.cpp's server dies while loading, and the wait when it never finishes", async () => {
    const m = { ...(model as object), server: "llamacpp", format: "gguf" } as never;
    const crashed = await fakeLlamaRouter("crashed");
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    try {
      const logged: [string, unknown][] = [];
      const gpus = async () => [{ index: 0, name: "GPU", vendor: "nvidia" as const, total: 96 * 2 ** 30, used: 40 * 2 ** 30 }];
      const llama = new LlamaCpp({ url: crashed.url, serving, models: "/models", device: (i) => `CUDA${i}`, loadTimeoutMs: 2000, log: (e, f) => logged.push([e, f]), gpus });
      await expect(llama.load(m, { ...at, need: { 0: 30 * 2 ** 30 } }, { placement: { mode: "auto" } })).rejects.toMatchObject({ code: "model_unavailable", message: "llama.cpp's server for this model exited with code 134 while loading." });
      // The log says what the GPU still held once the server had gone, beside the plan, so memory something else holds shows.
      expect(logged).toContainEqual(["load died", { model: (model as { id: string }).id, exit_code: 134, ram_gib: 0, others: "", gpu0: "40 of 96 GiB used, planned 30 GiB" }]);
      // Nothing is left half loaded.
      expect(readFileSync(join(serving, "llamacpp.ini"), "utf8")).not.toContain(`[${(model as { id: string }).id}]`);
    } finally {
      crashed.server.close();
    }
    const stuck = await fakeLlamaRouter("loading");
    try {
      const llama = new LlamaCpp({ url: stuck.url, serving, models: "/models", device: (i) => `CUDA${i}`, loadTimeoutMs: 600 });
      await expect(llama.load(m, at, { placement: { mode: "auto" } })).rejects.toMatchObject({ code: "model_unavailable", message: "llama.cpp was still loading this model after 0 minutes." });
    } finally {
      stuck.server.close();
    }
  });

  it("stops a llama.cpp load when its signal aborts, leaving the router unloaded", async () => {
    const m = { ...(model as object), server: "llamacpp", format: "gguf" } as never;
    const stuck = await fakeLlamaRouter("loading");
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    try {
      const llama = new LlamaCpp({ url: stuck.url, serving, models: "/models", device: (i) => `CUDA${i}` });
      const abort = new AbortController();
      const load = llama.load(m, at, { placement: { mode: "auto" } }, undefined, abort.signal);
      await new Promise((r) => setTimeout(r, 200));
      abort.abort();
      await expect(load).rejects.toMatchObject({ code: "load_cancelled" });
      expect(stuck.status.get((model as { id: string }).id)).toBe("unloaded");
      expect(readFileSync(join(serving, "llamacpp.ini"), "utf8")).not.toContain(`[${(model as { id: string }).id}]`);
    } finally {
      stuck.server.close();
    }
  });

  it("gives a llama.cpp load time while it keeps reading, and names what was read when it stops", async () => {
    const m = { ...(model as object), server: "llamacpp", format: "gguf" } as never;
    const stuck = await fakeLlamaRouter("loading");
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    try {
      const llama = new LlamaCpp({ url: stuck.url, serving, models: "/models", device: (i) => `CUDA${i}`, loadTimeoutMs: 400 });
      // Reads 1 GB per poll up to 3 of 10 GB, then nothing: the load outlives its fixed time and fails naming the bytes.
      let read = 0;
      const started = Date.now();
      await expect(llama.load(m, at, { placement: { mode: "auto" } }, { read: () => (read = Math.min(read + 2 ** 30, 3 * 2 ** 30)), of: 10 * 2 ** 30 })).rejects.toMatchObject({
        code: "model_unavailable",
        message: "llama.cpp read 3.0 GB of this model's 10.0 GB, then nothing more for 0 minutes.",
      });
      // Three polls of growth (two waits of 500 ms) before the 400 ms without any ran out.
      expect(Date.now() - started).toBeGreaterThan(1300);
      // Read whole, the server gets the time once more to finish.
      await expect(llama.load(m, at, { placement: { mode: "auto" } }, { read: () => 10 * 2 ** 30, of: 10 * 2 ** 30 })).rejects.toMatchObject({
        message: "llama.cpp read all 10.0 GB of this model but hadn't finished loading it 0 minutes later.",
      });
    } finally {
      stuck.server.close();
    }
  });

  it("refuses a load the router gives no measurement for, and says why in the log", async () => {
    const router = await fakeLlamaRouter();
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    const logged: [string, unknown][] = [];
    try {
      const llama = new LlamaCpp({ url: router.url, serving, models: "/models", device: (i) => `CUDA${i}`, measureTimeoutMs: 200, log: (event, fields) => void logged.push([event, fields]) });
      // The fake router reports no memory for a model, as a stuck router does.
      await expect(llama.measure(model, at, { placement: { mode: "auto" } })).rejects.toMatchObject({ code: "not_measured", message: expect.stringContaining("restart its container") });
      expect(logged).toEqual([["not measured", { model: "m", reason: "gave no measurement of this model" }]]);
    } finally {
      router.server.close();
    }
  });

  it("refuses a load whose measurement failed, and measures afresh next time", async () => {
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    const router = await fakeLlamaRouter("crashed", { serving });
    const logged: string[] = [];
    try {
      const llama = new LlamaCpp({ url: router.url, serving, models: "/models", device: (i) => `CUDA${i}`, measureTimeoutMs: 200, log: (event, f) => logged.push(`${event} ${f?.reason}`) });
      const long = { ...(model as object), contextLength: 1_000_000 } as never;
      const settings = { placement: { mode: "auto" as const }, contextLength: 500000 };
      router.memory.set("m", { status: "failed" });
      await expect(llama.measure(long, at, settings)).rejects.toMatchObject({ code: "not_measured", message: expect.stringContaining("a context of 500000 tokens") });
      expect(logged).toContain("not measured failed");
      // The router has re-read the preset without the section, so the failure isn't read back on the next try.
      expect(router.memory.has("m")).toBe(false);
      expect(readFileSync(join(serving, "llamacpp.ini"), "utf8")).not.toContain("[m]");
    } finally {
      router.server.close();
    }
  });

  it("reads a model larger than system RAM straight from disk instead of mapping it", async () => {
    const router = await fakeLlamaRouter();
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    try {
      const llama = new LlamaCpp({ url: router.url, serving, models: "/models", device: (i) => `CUDA${i}`, memoryBytes: 96 * 2 ** 30 });
      const m = (id: string, size: number) => ({ ...(model as object), id, server: "llamacpp", format: "gguf", size }) as never;
      await llama.load(m("big", 200 * 10 ** 9), at, { placement: { mode: "auto" } });
      await llama.load(m("small", 30 * 10 ** 9), at, { placement: { mode: "auto" } });
      const ini = readFileSync(join(serving, "llamacpp.ini"), "utf8");
      expect(ini).toMatch(/\[big\][^[]*load-mode = dio\n/);
      expect(ini.match(/load-mode/g)).toHaveLength(1);
    } finally {
      router.server.close();
    }
  });

  it("removes chat templates no model uses any more", async () => {
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    const llama = new LlamaCpp({ url: "http://127.0.0.1:1", serving, models: "/models", device: (i) => `CUDA${i}`, loadTimeoutMs: 50 });
    await llama.load({ ...(model as object), server: "llamacpp", format: "gguf" } as never, at, { placement: { mode: "auto" }, chatTemplate: "{{ x }}" }).catch(() => {});
    expect(readdirSync(join(serving, "templates", "llamacpp"))).toEqual([]);
  });
});

describe("the compose files", () => {
  const HARDENED = ["    read_only: true\n", "    cap_drop: [ALL]\n", '    security_opt: ["no-new-privileges:true"]\n'];

  it("cap every tmpfs, which would otherwise grow to half the RAM", () => {
    for (const f of readdirSync(new URL("..", import.meta.url)).filter((f) => /^compose.*\.yaml$/.test(f))) {
      for (const [, mounts] of readFileSync(new URL(`../${f}`, import.meta.url), "utf8").matchAll(/^ +tmpfs: \[(.*)\]/gm)) {
        for (const mount of mounts!.match(/\/[^"\]]*/g)!) expect(mount, f).toMatch(/size=\d+g/);
      }
    }
  });

  it("give every model server the none log driver, no core dumps and scratch space in memory", () => {
    for (const vendor of ["nvidia", "amd", "vulkan"]) {
      const text = readFileSync(new URL(`../compose.${vendor}.yaml`, import.meta.url), "utf8");
      const anchor = text.split("\nservices:")[0]!;
      expect(anchor, vendor).toMatch(/logging: \{ driver: none \}/);
      expect(anchor, vendor).toMatch(/ulimits: \{ core: 0 \}/);
      // Every service but host-api takes the anchor, and has tmpfs for its scratch space.
      const services = text.split("\nservices:")[1]!.split(/\n  (?=[a-z-]+:\n)/).slice(1);
      for (const block of services) {
        const name = block.split(":")[0]!;
        if (name === "host-api") continue;
        expect(block, `${vendor} ${name}`).toContain("<<: *server");
        expect(block, `${vendor} ${name}`).toMatch(/tmpfs:/);
        // The rest of what compose.yaml's own speech service sets is there.
        if (name !== "speech") for (const line of HARDENED) expect(block, `${vendor} ${name}`).toContain(line);
      }
      expect(services.length, vendor).toBeGreaterThanOrEqual(vendor === "vulkan" ? 1 : 2);
    }
    // stable-diffusion.cpp on a CMP: the same.
    const sdcpp = readFileSync(new URL("../compose.sdcpp.yaml", import.meta.url), "utf8");
    expect(sdcpp).toMatch(/\n  sdcpp:\n[\s\S]*logging: \{ driver: none \}[^\n]*\n    ulimits: \{ core: 0 \}[\s\S]*tmpfs:/);
    const whisper = readFileSync(new URL("../compose.whisper.yaml", import.meta.url), "utf8");
    expect(whisper).toMatch(/\n  whispercpp:\n[\s\S]*logging: \{ driver: none \}[^\n]*\n    ulimits: \{ core: 0 \}/);
    // install.sh --no-gpu-p2p reaches every server that splits a model across GPUs.
    for (const f of ["compose.nvidia.yaml", "compose.amd.yaml"]) expect(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"), f).toContain("NCCL_P2P_DISABLE: ${NCCL_P2P_DISABLE:-0}");
    // Maya (the engine maya): the same, built from one commit of its repository, its count of tokens kept in memory only.
    const maya = readFileSync(new URL("../compose.maya.yaml", import.meta.url), "utf8").split("\n  maya:\n")[1]!;
    expect(maya).toMatch(/logging: \{ driver: none \}[^\n]*\n[\s\S]*ulimits: \{ core: 0[,} ]/);
    expect(maya).toMatch(/\n    networks: \[models\]\n/);
    expect(maya).toMatch(/maya-context: https:\/\/github\.com\/mw00\/project-maya\.git#[0-9a-f]{40}\n/);
    expect(maya).toMatch(/MAYA_SAVINGS_PATH: "off"/);
    for (const line of HARDENED) expect(maya).toContain(line);
    // host-api and speech hold prompts in memory too.
    const base = readFileSync(new URL("../compose.yaml", import.meta.url), "utf8");
    for (const name of ["host-api", "speech"]) expect(base.split(`\n  ${name}:\n`)[1]!.split(/\n  [a-z-]+:\n/)[0], name).toMatch(/ulimits: \{ core: 0 \}/);
  });
});

it("refuses a llama.cpp child that died during loading", async () => {
  const router = await fakeLlamaRouter("unloaded");
  open.push({ close: () => new Promise<void>((r) => router.server.close(() => r())) });
  const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
  const backend = new LlamaCpp({ url: router.url, serving, models: "/models", device: () => "CUDA0", loadTimeoutMs: 1000 });
  const model = scanTextModels(modelsFolder())[0]!;
  await expect(backend.load(model, { gpus: [0], split: null, parallel: null, share: null, need: {} }, { placement: { mode: "auto" } })).rejects.toMatchObject({ code: "model_unavailable" });
});

it("unloads at start what llama.cpp still holds from before host-api restarted", async () => {
  const router = await fakeLlamaRouter();
  open.push({ close: () => new Promise<void>((r) => router.server.close(() => r())) });
  router.status.set("left-over.gguf", "loaded");
  router.status.set("gone.gguf", "unloaded");
  const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
  const backend = new LlamaCpp({ url: router.url, serving, models: "/models", device: () => "CUDA0" });
  await backend.reset();
  expect(router.status.get("left-over.gguf")).toBe("unloaded");
});

it("reads prompts in steps of 2048 tokens on a CMP 100-210, up to the model's batch size", async () => {
  const router = await fakeLlamaRouter();
  open.push({ close: () => new Promise<void>((r) => router.server.close(() => r())) });
  const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
  const backend = new LlamaCpp({ url: router.url, serving, models: "/models", device: (i) => `CUDA${i}`, cmp: (i) => i === 1 });
  const model = scanTextModels(modelsFolder())[0]!;
  const section = async (gpus: number[], batchSize?: number) => {
    await backend.load(model, { gpus, split: gpus.length > 1 ? [0.5, 0.5] : null, parallel: null, share: null, need: {} }, { placement: { mode: "auto" }, batchSize });
    return readFileSync(join(serving, "llamacpp.ini"), "utf8").split(`[${model.id}]`)[1]!;
  };
  expect(await section([0])).not.toContain("ubatch-size");
  expect(await section([1])).toContain("ubatch-size = 2048\n");
  expect(await section([0, 1], 1024)).toContain("batch-size = 1024\nubatch-size = 1024\n");
  expect(await section([1], 4096)).toContain("batch-size = 4096\nubatch-size = 2048\n");
});

it("reads each text of an embedding model whole, unless the model takes its last token", async () => {
  const router = await fakeLlamaRouter();
  open.push({ close: () => new Promise<void>((r) => router.server.close(() => r())) });
  const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
  const models = mkdtempSync(join(tmpdir(), "lyrica-models-"));
  const backend = new LlamaCpp({ url: router.url, serving, models, device: () => "CUDA0" });
  const section = async (pooling: number) => {
    const file = `embed-${pooling}.gguf`;
    writeFileSync(join(models, file), ggufBytes({ "general.architecture": "bert", "bert.pooling_type": pooling, "bert.context_length": 2048, "tokenizer.ggml.model": "bert" }));
    const model = scanTextModels(models).find((m) => m.id === file)!;
    await backend.load(model, { gpus: [0], split: null, parallel: null, share: null, need: {} }, { placement: { mode: "auto" } });
    return readFileSync(join(serving, "llamacpp.ini"), "utf8").split(`[${file}]`)[1]!.split("\n[")[0]!;
  };
  expect(await section(1)).toContain("batch-size = 2048\nubatch-size = 2048\n");
  expect(await section(3)).not.toContain("batch-size");
});

it("selects family parsers without advertising unknown tool formats", () => {
  expect(familyParsers("Qwen3_5ForConditionalGeneration")).toEqual({ toolCallParser: "hermes", reasoningParser: "qwen3" });
  expect(familyParsers("qwen2")).toEqual({ toolCallParser: "hermes" });
  expect(familyParsers("Unknown")).toEqual({});
});

it("uses DeepSeek reasoning only for R1 models", () => {
  expect(familyParsers("deepseek_v3")).toEqual({ toolCallParser: "deepseek_v3" });
  expect(familyParsers("deepseek_r1")).toEqual({ toolCallParser: "deepseek_v3", reasoningParser: "deepseek_r1" });
  expect(familyParsers("deepseek_v3", "DeepSeek-R1-Distill")).toEqual({ toolCallParser: "deepseek_v3", reasoningParser: "deepseek_r1" });
});

it("offers a thinking switch only for templates that read enable_thinking, and says which open the tag", () => {
  // GLM-5.3 reads an effort instead: three levels, in its own words, and no off.
  expect(templateCapabilities(GLM_TEMPLATE)).toMatchObject({ reasoning: ["low", "medium", "high"], opensThinking: true, efforts: { low: "low", medium: "high", high: "max" } });
  // gpt-oss names only its default: the levels as they are.
  // Mistral 5 Flash reads it through a variable, and refuses any word but these three.
  expect(templateCapabilities("{%- set effort = reasoning_effort | default('high', true) -%}\n{%- if effort not in ['low', 'high', 'max'] -%}\n{%- endif -%}").efforts).toEqual({ low: "low", medium: "high", high: "max" });
  expect(templateCapabilities("{%- if reasoning_effort is not defined %}{%- set reasoning_effort = \"medium\" %}{%- endif %}Reasoning: {{ reasoning_effort }}").efforts).toEqual({ low: "low", medium: "medium", high: "high" });
  expect(templateCapabilities("{% if enable_thinking %}<think>{% endif %}").reasoning).toEqual(["off", "on"]);
  // Qwen 4 has both, with off among its efforts: off, then three levels in its words (its default, high, is medium).
  expect(templateCapabilities(QWEN4_TEMPLATE)).toMatchObject({ reasoning: ["off", "low", "medium", "high"], efforts: { low: "low", medium: "high", high: "xhigh" } });
  // Muse Glimmer 1.5 looks its effort up in a map, and refuses any word outside it.
  expect(templateCapabilities("{%- set reasoning_effort = reasoning_effort | default('xhigh', true) -%}\n{%- set reasoning_effort_map = {'low': 8, 'medium': 32, 'high': 256, 'xhigh': 512} -%}\n{%- if not (reasoning_effort is string and reasoning_effort in reasoning_effort_map) -%}\n{%- endif -%}").efforts).toEqual({ low: "low", medium: "high", high: "xhigh" });
  // DeepSeek V4 reads the switch and only max: still a switch.
  expect(templateCapabilities("{%- if enable_thinking is defined -%}{%- endif -%}{%- if thinking and reasoning_effort is defined and reasoning_effort == 'max' -%}{%- endif -%}")).toMatchObject({ reasoning: ["off", "on"] });
  expect(templateCapabilities("{%- if enable_thinking is defined -%}{%- endif -%}{%- if thinking and reasoning_effort is defined and reasoning_effort == 'max' -%}{%- endif -%}")).not.toHaveProperty("efforts");
  // Hy4.1 Flash toggles thinking on/off via reasoning_effort ('no_think' / 'high'): reported as a switch with no efforts.
  const hy41 = "{%- if not reasoning_effort is defined -%}\n{%- set reasoning_effort = 'high' -%}\n{%- elif reasoning_effort not in ['no_think', 'high'] -%}\n{%- endif -%}";
  expect(templateCapabilities(hy41)).toMatchObject({ reasoning: ["off", "on"] });
  expect(templateCapabilities(hy41)).not.toHaveProperty("efforts");
  // DeepSeek R1's template opens <think> itself: the model always thinks, so there's nothing to switch.
  expect(templateCapabilities("{{ '<|Assistant|>' }}<think>\n")).toMatchObject({ reasoning: null, opensThinking: true });
  expect(templateCapabilities("{{ messages }}").reasoning).toBeNull();
});

it("discovers Hy4.1 Flash with SWA, pooled indexer, Engram table and no_think/high toggle", () => {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-hy41-"));
  const pattern = Array.from({ length: 42 }, (_, i) => i >= 2 && i % 4 !== 1);
  const template = "{%- if not reasoning_effort is defined -%}\n{%- set reasoning_effort = 'high' -%}\n{%- elif reasoning_effort not in ['no_think', 'high'] -%}\n{%- endif -%}\n{%- if tools -%}tools{%- endif -%}";
  writeFileSync(join(dir, "Hy4.1-flash-Q4_K_M-00001-of-00002.gguf"), ggufBytes({
    "general.architecture": "hy_v4_flash",
    "tokenizer.ggml.model": "gpt2",
    "tokenizer.chat_template": template,
    "hy_v4_flash.block_count": 42,
    "hy_v4_flash.context_length": 1048576,
    "hy_v4_flash.embedding_length": 3072,
    "hy_v4_flash.attention.head_count_kv": 1,
    "hy_v4_flash.attention.key_length": 576,
    "hy_v4_flash.attention.sliding_window": 512,
    "hy_v4_flash.attention.sliding_window_pattern": pattern,
    "hy_v4_flash.attention.indexer.key_length": 128,
  }, { "token_embd.weight": [120832, 3072], "blk.1.ffn_down_exps.weight": [512, 1536] }, { "token_embd.weight": 0, "blk.1.ffn_down_exps.weight": 1024 }));
  const shard2 = ggufBytes({ "split.no": 1, "split.count": 2 }, { "per_layer_token_embd.weight": [650000000, 96] }, { "per_layer_token_embd.weight": 0 });
  writeFileSync(join(dir, "Hy4.1-flash-Q4_K_M-00002-of-00002.gguf"), Buffer.concat([shard2, Buffer.alloc(4096)]));
  const [model] = scanTextModels(dir);
  expect(model).toBeDefined();
  const fullLayers = pattern.filter((p) => !p).length;
  const swaLayers = pattern.filter(Boolean).length;
  expect(model!.kvPerToken).toBe(2 * fullLayers * 576 + fullLayers * 128 * 2);
  expect(model!.kvWindows).toEqual([{ elements: 2 * swaLayers * 576, window: 512 }]);
  expect(model!.layerTable).toBeGreaterThan(0);
  expect(model!.capabilities).toMatchObject({ tools: true, reasoning: ["off", "on"] });
  expect(model!.capabilities.efforts).toBeUndefined();
  expect(withEffort({ chat_template_kwargs: { enable_thinking: false } }, model!)).toEqual({ chat_template_kwargs: { reasoning_effort: "no_think" } });
  expect(withEffort({ chat_template_kwargs: { enable_thinking: true } }, model!)).toEqual({ chat_template_kwargs: { reasoning_effort: "high" } });
  expect(withEffort({ reasoning_effort: "none" }, model!)).toEqual({ chat_template_kwargs: { reasoning_effort: "no_think" } });
  expect(withEffort({ reasoning_effort: "medium" }, model!)).toEqual({ chat_template_kwargs: { reasoning_effort: "high" } });
});

it("uses the Llama tool parser only for Llama 3.x families", () => {
  for (const family of ["llama3", "llama-3", "llama3.1", "Llama_3_2ForCausalLM"]) {
    expect(familyParsers(family)).toEqual({ toolCallParser: "llama3_json" });
  }
  for (const family of ["llama", "llama2", "llama-2"]) expect(familyParsers(family)).toEqual({});
  // Llama 3's config.json says only "llama": the model's name decides.
  expect(familyParsers("llama", "Meta-Llama-3.1-8B-Instruct")).toEqual({ toolCallParser: "llama3_json" });
  expect(familyParsers("llama", "Llama-2-7b-chat-hf")).toEqual({});
});

it("reads vLLM parsers and tool support from config families", () => {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-families-"));
  for (const [name, config] of Object.entries({ qwen25: { model_type: "qwen2", architectures: ["Qwen2ForCausalLM"] }, qwen3: { architectures: ["Qwen3ForCausalLM"] }, llama2: { model_type: "llama2", architectures: ["LlamaForCausalLM"] }, llama: { model_type: "llama", architectures: ["LlamaForCausalLM"] }, "DeepSeek-R1": { model_type: "deepseek_v3", architectures: ["DeepseekV3ForCausalLM"] }, unknown: { model_type: "unknown", architectures: ["UnknownForCausalLM"] } })) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "config.json"), JSON.stringify(config));
    writeFileSync(join(dir, name, "model.safetensors"), Buffer.alloc(16));
    writeFileSync(join(dir, name, "chat_template.jinja"), "{% if tools %}tools{% endif %}");
  }
  // As Qwen3.5-4B's own template writes a call.
  mkdirSync(join(dir, "qwen35"));
  writeFileSync(join(dir, "qwen35/config.json"), JSON.stringify({ model_type: "qwen3_5", architectures: ["Qwen3_5ForConditionalGeneration"], text_config: { model_type: "qwen3_5_text" } }));
  writeFileSync(join(dir, "qwen35/model.safetensors"), Buffer.alloc(16));
  writeFileSync(join(dir, "qwen35/chat_template.jinja"), "{% if tools %}{{- '<tool_call>\\n<function=' + tool_call.name + '>\\n' }}{% endif %}");
  const models = scanTextModels(dir);
  expect(models.find((m) => m.id === "qwen25")).toMatchObject({ toolCallParser: "hermes", capabilities: { tools: true } });
  expect(models.find((m) => m.id === "qwen25")!.reasoningParser).toBeUndefined();
  expect(models.find((m) => m.id === "qwen3")).toMatchObject({ toolCallParser: "hermes", reasoningParser: "qwen3", capabilities: { tools: true } });
  expect(models.find((m) => m.id === "qwen35")).toMatchObject({ toolCallParser: "qwen3_coder", reasoningParser: "qwen3", capabilities: { tools: true } });
  for (const id of ["unknown", "llama2", "llama"]) {
    expect(models.find((m) => m.id === id)!.capabilities.tools).toBe(false);
    expect(models.find((m) => m.id === id)!.toolCallParser).toBeUndefined();
  }
  expect(models.find((m) => m.id === "DeepSeek-R1")!.reasoningParser).toBe("deepseek_r1");
});
