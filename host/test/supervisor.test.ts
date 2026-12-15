import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const python = spawnSync("python3", ["--version"]).status === 0;
const SUPERVISOR = new URL("../vllm/supervisor.py", import.meta.url).pathname;

async function until(check: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!python)("the vLLM supervisor", () => {
  it("starts a server per model on its GPUs, side by side, from the state file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-vllm-"));
    const fake = join(dir, "fake-vllm");
    // Records its arguments and GPU, then waits to be stopped.
    writeFileSync(fake, `#!/bin/sh\necho "$CUDA_VISIBLE_DEVICES $*" >> ${dir}/runs\nexec sleep 1000\n`);
    chmodSync(fake, 0o755);
    const state = join(dir, "vllm.json");
    const write = (servers: object, generation = 0) => writeFileSync(state, JSON.stringify({ generation, servers }));
    const a = { model: "/models/a", name: "a", port: 8000, gpus: [0, 1], embedding: false, tensorParallel: 2, pipelineParallel: 1, memoryShare: 0.4, maxModelLen: 32768, maxNumSeqs: 16, maxNumBatchedTokens: null, dtype: "bfloat16", chatTemplate: null, toolCallParser: "hermes", reasoningParser: "qwen3" };
    write({ a });
    const proc = spawn("python3", [SUPERVISOR], { env: { ...process.env, VLLM_STATE: state, VLLM_COMMAND: fake }, stdio: "ignore" });
    try {
      const runs = () => (existsSync(join(dir, "runs")) ? readFileSync(join(dir, "runs"), "utf8").trim().split("\n") : []);
      await until(() => runs().length === 1);
      expect(runs()[0]).toBe("0,1 serve /models/a --served-model-name a --host 0.0.0.0 --port 8000 --gpu-memory-utilization 0.4 --tensor-parallel-size 2 --pipeline-parallel-size 1 --disable-uvicorn-access-log --load-format safetensors --enable-prompt-tokens-details --enable-auto-tool-choice --tool-call-parser hermes --reasoning-parser qwen3 --max-model-len 32768 --max-num-seqs 16 --dtype bfloat16");
      // A second model beside it on GPU 1: its own server; the first keeps running.
      write({ a, b: { model: "/models/b", name: "b", port: 8001, gpus: [1], embedding: true, tensorParallel: 1, pipelineParallel: 1, memoryShare: 0.3, maxModelLen: null } });
      await until(() => runs().length === 2);
      expect(runs()[1]).toBe("1 serve /models/b --served-model-name b --host 0.0.0.0 --port 8001 --gpu-memory-utilization 0.3 --tensor-parallel-size 1 --pipeline-parallel-size 1 --disable-uvicorn-access-log --load-format safetensors --runner pooling");
      await new Promise((r) => setTimeout(r, 1500));
      expect(runs()).toHaveLength(2);
      expect(runs().join("\n")).not.toMatch(/trust-remote-code/);
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
    }
  });

  it("runs SGLang with its measured profile from sglang.json, tensor parallel over the model's GPUs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-sglang-"));
    const fake = join(dir, "fake-sglang");
    writeFileSync(fake, `#!/bin/sh\necho "$CUDA_VISIBLE_DEVICES|$SGLANG_DRAFT_LM_HEAD_FP8 $NCCL_P2P_DISABLE $SGLANG_ENABLE_PCIE_IPC_ALLREDUCE|$*" >> ${dir}/runs\nexec sleep 1000\n`);
    chmodSync(fake, 0o755);
    const state = join(dir, "sglang.json");
    writeFileSync(state, JSON.stringify({ generation: 0, servers: { glm: { model: "/models/glm", name: "glm", port: 8000, gpus: [0, 1], memoryShare: 0.99, maxModelLen: 65536, maxNumSeqs: 2 } } }));
    const proc = spawn("python3", [SUPERVISOR], { env: { ...process.env, ENGINE: "sglang", NCCL_P2P_DISABLE: "1", VLLM_STATE: state, VLLM_COMMAND: fake, VLLM_STATUS: join(dir, "status.json") }, stdio: "ignore" });
    try {
      const runs = () => (existsSync(join(dir, "runs")) ? readFileSync(join(dir, "runs"), "utf8").trim().split("\n") : []);
      await until(() => runs().length === 1);
      const [gpus, env, args] = runs()[0]!.split("|");
      // With the profile's environment; with install.sh --no-gpu-p2p, the image's PCIe all-reduce is off too.
      expect([gpus, env]).toEqual(["0,1", "1 1 0"]);
      expect(args).toMatch(/^serve --model-path \/models\/glm --served-model-name glm --tp 2 /);
      for (const flag of ["--quantization modelopt_mixed", "--context-length 65536", "--max-total-tokens 65536", "--mem-fraction-static 0.99", "--max-running-requests 2", "--max-mamba-cache-size 14", "--cuda-graph-bs-decode 1 2 ", "--speculative-algorithm EAGLE", "--enable-cache-report", "--host 0.0.0.0 --port 8000"]) expect(args).toContain(flag);
      expect(args).not.toMatch(/trust-remote-code|enable-metrics/);
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
    }
  });

  it("gives a stretched model YaRN in its own RoPE settings, and allows the long context for that process only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-vllm-"));
    const fake = join(dir, "fake-vllm");
    writeFileSync(fake, `#!/bin/sh\necho "$VLLM_ALLOW_LONG_MAX_MODEL_LEN|$*" >> ${dir}/runs\nexec sleep 1000\n`);
    chmodSync(fake, 0o755);
    // A Qwen3.5-style config: RoPE settings in text_config, with M-RoPE sections that must stay.
    const model = join(dir, "hybrid");
    mkdirSync(model);
    writeFileSync(join(model, "config.json"), JSON.stringify({ text_config: { rope_parameters: { rope_type: "default", rope_theta: 10000000, mrope_section: [11, 11, 10], partial_rotary_factor: 0.25 } } }));
    const plain = { model: join(dir, "plain"), name: "plain", port: 8001, gpus: [1] };
    const state = join(dir, "vllm.json");
    writeFileSync(state, JSON.stringify({ generation: 0, servers: { hybrid: { model, name: "hybrid", port: 8000, gpus: [0], maxModelLen: 1010000, ropeOverride: { factor: 4, originalContext: 262144 } }, plain } }));
    const proc = spawn("python3", [SUPERVISOR], { env: { ...process.env, VLLM_STATE: state, VLLM_COMMAND: fake, VLLM_ALLOW_LONG_MAX_MODEL_LEN: "" }, stdio: "ignore" });
    try {
      const runs = () => (existsSync(join(dir, "runs")) ? readFileSync(join(dir, "runs"), "utf8").trim().split("\n") : []);
      await until(() => runs().length === 2);
      const hybrid = runs().find((r) => r.includes("--served-model-name hybrid"))!;
      expect(hybrid.split("|")[0]).toBe("1");
      const override = JSON.parse(hybrid.split("--hf-overrides ")[1]!);
      expect(override).toEqual({ text_config: { rope_parameters: { rope_type: "yarn", rope_theta: 10000000, mrope_section: [11, 11, 10], partial_rotary_factor: 0.25, factor: 4, original_max_position_embeddings: 262144 } } });
      expect(hybrid).toContain("--max-model-len 1010000");
      const other = runs().find((r) => r.includes("--served-model-name plain"))!;
      expect(other.split("|")[0]).toBe("");
      expect(other).not.toContain("--hf-overrides");
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
    }
  });

  it("says why a server failed to start, and keeps nothing it prints once it answers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-vllm-"));
    const state = join(dir, "vllm.json");
    const status = join(dir, "status.json");
    const run = async (script: string) => {
      const fake = join(dir, "fake-vllm");
      writeFileSync(fake, `#!/bin/sh\n${script}\n`);
      chmodSync(fake, 0o755);
      rmSync(status, { force: true });
      writeFileSync(state, JSON.stringify({ generation: 0, servers: { a: { model: "/models/a", name: "a", attempt: "x1", port: 8000, gpus: [0] } } }));
      const proc = spawn("python3", [SUPERVISOR], { env: { ...process.env, VLLM_STATE: state, VLLM_STATUS: status, VLLM_COMMAND: fake }, stdio: "ignore" });
      try {
        const read = () => (existsSync(status) ? JSON.parse(readFileSync(status, "utf8")) : {});
        await until(() => read().failed?.a !== undefined);
        return read().failed.a;
      } finally {
        proc.kill("SIGTERM");
        await new Promise((r) => proc.once("exit", r));
      }
    };
    // vLLM's engine prints the cause on stderr, then a long traceback and a summary that points back at it.
    expect(await run(`echo "loading" >&2; echo "(EngineCore pid=7) ImportError: soundfile is not installed (mistral-common[soundfile])" >&2; i=0; while [ $i -lt 80 ]; do echo '  File "x.py", line 1, in f' >&2; i=$((i+1)); done; echo "RuntimeError: Engine core initialization failed. See root cause above." >&2; exit 1`))
      .toMatchObject({ exitCode: 1, error: "ImportError: soundfile is not installed (mistral-common[soundfile])" });
    // Once it answered, what it printed isn't kept.
    const served = await run(`echo "INFO: Application startup complete."; echo "ValueError: quokka-lantern-9931"; exit 2`);
    expect(served).toMatchObject({ exitCode: 2 });
    expect(served.error).toBeUndefined();
  });

  it("reports a server that exited, with the attempt it was started for", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-vllm-"));
    const fake = join(dir, "fake-vllm");
    writeFileSync(fake, "#!/bin/sh\nexit 3\n");
    chmodSync(fake, 0o755);
    const state = join(dir, "vllm.json");
    const status = join(dir, "status.json");
    writeFileSync(state, JSON.stringify({ generation: 0, servers: { a: { model: "/models/a", name: "a", attempt: "x1", port: 8000, gpus: [0] } } }));
    const proc = spawn("python3", [SUPERVISOR], { env: { ...process.env, VLLM_STATE: state, VLLM_STATUS: status, VLLM_COMMAND: fake }, stdio: "ignore" });
    try {
      const read = () => (existsSync(status) ? JSON.parse(readFileSync(status, "utf8")) : {});
      await until(() => read().failed?.a !== undefined);
      expect(read().failed.a).toMatchObject({ attempt: "x1", exitCode: 3 });
      // Taken out of the state file, it is no longer reported.
      writeFileSync(state, JSON.stringify({ generation: 0, servers: {} }));
      await until(() => read().failed && read().failed.a === undefined);
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
    }
  });

  it("runs Maya from maya.json: builds the model's pack once from its shards, then its server with the run config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-maya-"));
    // Maya's tree as the image holds it: the pack builder and the server, here stand-ins that record their arguments.
    const root = join(dir, "maya");
    mkdirSync(join(root, "tools/ds4"), { recursive: true });
    mkdirSync(join(root, "serve"));
    writeFileSync(join(root, "tools/ds4/pack_gguf.py"), [
      "import sys, os",
      "a = sys.argv[1:]",
      `open(${JSON.stringify(join(dir, "packs.log"))}, "a").write(" ".join(a) + "\\n")`,
      "out = a[a.index('--out') + 1]",
      "if 'bad' in a[a.index('--model') + 1]:",
      "    print('SystemExit: not a DeepSeek-V4.1 GGUF'); sys.exit(1)",
      "os.makedirs(os.path.join(out, 'tokenizer'), exist_ok=True)",
    ].join("\n"));
    writeFileSync(join(root, "serve/server.py"), [
      "import sys, json, time",
      "a = sys.argv[1:]",
      "cfg = json.load(open(a[a.index('--config') + 1]))",
      `open(${JSON.stringify(join(dir, "runs"))}, "a").write(json.dumps({"args": a, "cfg": cfg}) + "\\n")`,
      "print('ready: http://0.0.0.0:8000/v1', flush=True)",
      "time.sleep(1000)",
    ].join("\n"));
    const models = join(dir, "models");
    mkdirSync(join(models, "ds/Maya-S"), { recursive: true });
    for (const n of [1, 2]) writeFileSync(join(models, `ds/Maya-S/DS-Maya-S-0000${n}-of-00002.gguf`), "x");
    // Another split in the same folder isn't this model's.
    writeFileSync(join(models, "ds/Maya-S/Other-00001-of-00001.gguf"), "x");
    const id = "ds/Maya-S/DS-Maya-S-00001-of-00002.gguf";
    const spec = { model: join(models, id), name: id, attempt: "a1", port: 8000, gpus: [0, 1], maxModelLen: 262144, maxNumSeqs: 2 };
    const state = join(dir, "maya.json");
    const status = join(dir, "status.json");
    const write = (servers: object, generation = 0) => writeFileSync(state, JSON.stringify({ generation, servers }));
    write({ [id]: spec });
    const env = { ...process.env, ENGINE: "maya", VLLM_STATE: state, VLLM_STATUS: status, MAYA_ROOT: root, MAYA_PYTHON: "python3", MAYA_PACKS: join(dir, "packs"), MAYA_COMMIT: "c1" };
    const proc = spawn("python3", [SUPERVISOR], { env, stdio: "ignore" });
    const lines = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8").trim().split("\n") : []);
    try {
      await until(() => lines("runs").length === 1);
      // The pack: this split's two shards, indexed in place, written to its own folder in the packs volume.
      expect(lines("packs.log")).toHaveLength(1);
      expect(lines("packs.log")[0]).toMatch(new RegExp(`^--model ${join(models, "ds/Maya-S")} --out ${join(dir, "packs")}/\\S+-[0-9a-f]{12}/maya-ds4 --shards DS-Maya-S-00001-of-00002.gguf DS-Maya-S-00002-of-00002.gguf$`));
      const run = JSON.parse(lines("runs")[0]!);
      expect(run.args).toEqual(["--engine", "maya", "--config", expect.stringMatching(/\/run\.json$/), "--host", "0.0.0.0", "--port", "8000"]);
      // Its run config as maya.py's setup writes one: served under the model's ID, an API server alone.
      expect(run.cfg).toMatchObject({
        exe: `${root}/build/maya-ds4`, model_name: id, gpu: [0, 1], port: 8000, web_ui: false, model_management: false,
        args: ["--pack", expect.stringMatching(/maya-ds4$/), "--max-context", "262144", "--tp", "1", "--parallel", "2", "--vision", "off", "--dspark", "none"],
      });
      // A new generation restarts the server, but the pack, still matching its shards, isn't built again.
      write({ [id]: { ...spec, attempt: "a2" } }, 1);
      await until(() => lines("runs").length === 2);
      expect(lines("packs.log")).toHaveLength(1);
      // A model whose pack can't be built fails with the builder's reason, for host-api.
      mkdirSync(join(models, "bad"));
      writeFileSync(join(models, "bad/x.gguf"), "x");
      write({ "bad/x.gguf": { ...spec, model: join(models, "bad/x.gguf"), name: "bad/x.gguf", attempt: "b1" } }, 2);
      await until(() => existsSync(status) && !!JSON.parse(readFileSync(status, "utf8")).failed?.["bad/x.gguf"]);
      expect(JSON.parse(readFileSync(status, "utf8")).failed["bad/x.gguf"]).toMatchObject({ attempt: "b1", error: "MayaError: its pack couldn't be built: SystemExit: not a DeepSeek-V4.1 GGUF" });
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
    }
  });

  it("runs GLM-5.3 on Maya's GLM engine: packs links to its shards, adds Z.ai's template, and takes Maya's expert profile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-maya-glm-"));
    const root = join(dir, "maya");
    for (const d of ["tools/strata", "serve", "data/glm-dsa/templates"]) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, "data/glm-dsa/templates/glm-5.3.official.jinja"), "z.ai template");
    writeFileSync(join(root, "serve/glm5_chat_template.jinja"), "glm-5 template");
    // iq_pack.py's stand-in: records its arguments and what it sees, and writes a pack with no template.
    writeFileSync(join(root, "tools/iq_pack.py"), [
      "import sys, os, json",
      "a = sys.argv[1:]",
      "g = a[a.index('--gguf') + 1]",
      `open(${JSON.stringify(join(dir, "packs.log"))}, "a").write(json.dumps({"args": a, "gguf_py": os.environ.get("MAYA_GGUF_PY"), "links": sorted(os.listdir(os.path.dirname(g))), "real": os.path.realpath(g)}) + "\\n")`,
      "out = a[a.index('--out') + 1]",
      "os.makedirs(os.path.join(out, 'tokenizer'))",
      // A glm-dsa pack says so in its index (glm_dsa_pack.py's header line); Maya's profile choice reads it.
      "if 'Flash' not in g: open(os.path.join(out, 'index.txt'), 'w').write('# glm-dsa: trunk 78\\n')",
    ].join("\n"));
    writeFileSync(join(root, "tools/strata/maya_sync.py"), "import os\ndef profile_for(pack, shipped, shipped_dsa=None):\n    return shipped_dsa if os.path.exists(os.path.join(pack, 'index.txt')) else shipped\n");
    writeFileSync(join(root, "serve/server.py"), [
      "import sys, json, time",
      "a = sys.argv[1:]",
      "cfg = json.load(open(a[a.index('--config') + 1]))",
      `open(${JSON.stringify(join(dir, "runs"))}, "a").write(json.dumps(cfg) + "\\n")`,
      "print('ready: http://0.0.0.0:8000/v1', flush=True)",
      "time.sleep(1000)",
    ].join("\n"));
    const models = join(dir, "models");
    mkdirSync(join(models, "glm/Maya-XS"), { recursive: true });
    for (const n of [1, 2]) writeFileSync(join(models, `glm/Maya-XS/GLM-5.3-Maya-XS-0000${n}-of-00002.gguf`), "x");
    const id = "glm/Maya-XS/GLM-5.3-Maya-XS-00001-of-00002.gguf";
    const state = join(dir, "maya.json");
    writeFileSync(state, JSON.stringify({ generation: 0, servers: { [id]: {
      model: join(models, id), name: id, attempt: "a1", port: 8000, gpus: [0, 1], maxModelLen: 262144, maxNumSeqs: 1, architecture: "glm-dsa" } } }));
    const env = { ...process.env, ENGINE: "maya", VLLM_STATE: state, VLLM_STATUS: join(dir, "status.json"), MAYA_ROOT: root, MAYA_PYTHON: "python3", MAYA_PACKS: join(dir, "packs"), MAYA_COMMIT: "c1" };
    const proc = spawn("python3", [SUPERVISOR], { env, stdio: "ignore" });
    const lines = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8").trim().split("\n") : []);
    try {
      await until(() => lines("runs").length === 1);
      const pack = JSON.parse(lines("packs.log")[0]!);
      // Maya finds the GGUF at <pack>/..: the pack's folder holds links to the read-only shards, and the pack beside them.
      expect(pack.links).toEqual(["GLM-5.3-Maya-XS-00001-of-00002.gguf", "GLM-5.3-Maya-XS-00002-of-00002.gguf"]);
      expect(pack.real).toBe(join(models, id));
      expect(pack.args).toEqual(["--gguf", expect.stringMatching(/\/gguf\/GLM-5\.3-Maya-XS-00001-of-00002\.gguf$/), "--out", expect.stringMatching(/\/gguf\/pack$/), "--compat-bf16"]);
      expect(pack.gguf_py).toBe(`${root}/third_party/llama.cpp/gguf-py`);
      const cfg = JSON.parse(lines("runs")[0]!);
      expect(cfg).toMatchObject({
        exe: `${root}/build/maya`, model_name: id, gpu: [0, 1], port: 8000, web_ui: false, model_management: false,
        args: ["--glm-pack", expect.stringMatching(/\/gguf\/pack$/), "--max-context", "262144", "--expert-cache", "auto", "--prefill", "auto",
          "--kv-streaming", "off", "--expert-profile", `${root}/data/expert-profile-glm53.bin`],
        sampling: { temperature: 1.0, top_p: 0.95 }, reasoning_effort: "max",
      });
      // The GGUF carried no template: Z.ai's, as maya.py's base_template adds.
      expect(readFileSync(join(cfg.tokenizer, "chat_template.jinja"), "utf8")).toBe("z.ai template");
      // GLM-5.3-Flash (Maya's own quant): the same engine, its cache in RAM with a window in VRAM, GLM-5's template and Flash's profile.
      for (const n of [1, 2]) writeFileSync(join(models, `glm/Maya-XS/GLM-5.3-Flash-Maya-L-IQ3_S-0000${n}-of-00002.gguf`), "x");
      const flash = "glm/Maya-XS/GLM-5.3-Flash-Maya-L-IQ3_S-00001-of-00002.gguf";
      writeFileSync(state, JSON.stringify({ generation: 1, servers: { [flash]: {
        model: join(models, flash), name: flash, attempt: "f1", port: 8000, gpus: [0, 1], maxModelLen: 262144, maxNumSeqs: 1, architecture: "glm5-next" } } }));
      await until(() => lines("runs").length === 2);
      const fcfg = JSON.parse(lines("runs")[1]!);
      expect(fcfg).toMatchObject({ exe: `${root}/build/maya`, model_name: flash,
        args: ["--glm-pack", expect.stringMatching(/\/gguf\/pack$/), "--max-context", "262144", "--expert-cache", "auto", "--prefill", "auto",
          "--kv-streaming", "on", "--expert-profile", `${root}/data/expert-profile-glm.bin`] });
      expect(readFileSync(join(fcfg.tokenizer, "chat_template.jinja"), "utf8")).toBe("glm-5 template");
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
    }
  });
});
