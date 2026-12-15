#!/usr/bin/env python3
"""Runs one vLLM server per model, as host-api asks in /serving/vllm.json;
with ENGINE=sglang, SGLang servers from /serving/sglang.json instead, and
with ENGINE=maya, Project Maya's servers from /serving/maya.json.

The vLLM, SGLang and Maya images have only Python, so this small part of the
host is Python. host-api writes the file; this script starts, stops and restarts
servers to match it. It has no listener of its own and never sees the Docker
socket.
"""
import glob
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time

ENGINE = os.environ.get("ENGINE", "vllm")
STATE = os.environ.get("VLLM_STATE", f"/serving/{ENGINE}.json")
# What failed to start, for host-api: it stops waiting on a load that crashed.
STATUS = os.environ.get("VLLM_STATUS", f"/status/{ENGINE}.json")
COMMAND = os.environ.get("VLLM_COMMAND", ENGINE).split()
# The server's line once it answers: after it, nothing a server prints is kept.
# SGLang prints uvicorn's line before its warm-up, and this one after.
READY = {"sglang": "The server is fired up and ready to roll", "maya": "ready: http://"}.get(ENGINE, "Application startup complete")
# An exception's last line, such as "ImportError: soundfile is not installed".
EXCEPTION = re.compile(r"\b([A-Za-z_][\w.]*(?:Error|Exception)): (\S.*)")


def watch(proc):
    """Reads a server's output. Until it answers, the last exception line it
    printed is kept in memory, so a start that fails can say why; no request
    has reached it then. vLLM ends a failed start with one that points back at
    the cause, after a long traceback: skipped. Once it answers, its output is
    read and dropped, never kept."""
    for raw in proc.stdout:
        if proc.lyrica_ready:
            continue
        line = raw.decode("utf-8", "replace").rstrip()
        if READY in line:
            proc.lyrica_ready = True
            proc.lyrica_cause = None
            continue
        m = EXCEPTION.search(line)
        if m and "root cause above" not in line:
            proc.lyrica_cause = f"{m.group(1)}: {m.group(2)}"[:300]


def why(proc):
    """The last exception a server printed before it answered, or None."""
    return None if proc.lyrica_ready else proc.lyrica_cause


def rope_override(spec):
    """--hf-overrides for YaRN: the model's own RoPE settings with the YaRN
    fields merged in, under the key its config uses (rope_parameters, or the
    older rope_scaling), and in text_config when that holds them. Nothing
    else changes, so rope_theta and mrope_section stay the publisher's."""
    o = spec.get("ropeOverride")
    if not o:
        return None
    try:
        with open(os.path.join(spec["model"], "config.json")) as f:
            config = json.load(f)
    except (OSError, ValueError):
        config = {}
    nested = isinstance(config.get("text_config"), dict) and any(
        k in config["text_config"] for k in ("rope_parameters", "rope_scaling", "rope_theta"))
    text = config["text_config"] if nested else config
    key = "rope_scaling" if "rope_scaling" in text and "rope_parameters" not in text else "rope_parameters"
    rope = dict(text.get(key) or {})
    rope.update({
        "rope_type": "yarn",
        "factor": float(o["factor"]),
        "original_max_position_embeddings": int(o["originalContext"]),
    })
    return {"text_config": {key: rope}} if nested else {key: rope}


def argv(spec):
    args = COMMAND + [
        "serve", spec["model"],
        "--served-model-name", spec["name"],
        "--host", "0.0.0.0",
        "--port", str(spec["port"]),
        "--gpu-memory-utilization", str(spec.get("memoryShare") or 0.9),
        "--tensor-parallel-size", str(spec.get("tensorParallel") or 1),
        "--pipeline-parallel-size", str(spec.get("pipelineParallel") or 1),
        "--disable-uvicorn-access-log",
        "--load-format", "safetensors",
    ]
    if spec.get("embedding"):
        args += ["--runner", "pooling"]
    else:
        # The usage's prompt_tokens_details.cached_tokens, which vLLM leaves out unless asked: the share of a
        # prompt read from its prefix cache (Tokens' Cached, and the prompt speed of what it actually read).
        args += ["--enable-prompt-tokens-details"]
    if not spec.get("embedding") and spec.get("toolCallParser"):
        args += ["--enable-auto-tool-choice", "--tool-call-parser", spec["toolCallParser"]]
    if not spec.get("embedding") and spec.get("reasoningParser"):
        args += ["--reasoning-parser", spec["reasoningParser"]]
    if spec.get("maxModelLen"):
        args += ["--max-model-len", str(int(spec["maxModelLen"]))]
    if spec.get("maxNumSeqs"):
        args += ["--max-num-seqs", str(int(spec["maxNumSeqs"]))]
    if spec.get("maxNumBatchedTokens"):
        args += ["--max-num-batched-tokens", str(int(spec["maxNumBatchedTokens"]))]
    if spec.get("dtype"):
        args += ["--dtype", spec["dtype"]]
    if spec.get("chatTemplate"):
        args += ["--chat-template", spec["chatTemplate"]]
    if P2P_OFF:
        # vLLM's own all-reduce copies between the cards directly.
        args += ["--disable-custom-all-reduce"]
    override = rope_override(spec)
    if override:
        args += ["--hf-overrides", json.dumps(override, separators=(",", ":"))]
    return args


# SGLang: the TP2 profile of ormandj/sglang-glm53-flash-sm120's examples/serve-glm53-flash.sh at v0.6.1,
# the only one its image (built for GLM 5.3 Flash on sm_120) was measured with. Its environment, then its flags.
SGLANG_ENV = {
    "SGLANG_ENABLE_HEALTH_ENDPOINT_GENERATION": "0",
    "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True",
    "SGLANG_DRAFT_LM_HEAD_FP8": "1",
    "SGLANG_PREFILL_MBO": "0",
    "TORCHINDUCTOR_CACHE_DIR": "/root/.cache/torchinductor",
    "TILELANG_CACHE_DIR": "/root/.cache/tilelang",
    "TRITON_CACHE_DIR": "/root/.cache/triton",
    "SGLANG_KDA_EXTEND_BLOCK_TOKENS": "2048",
    "SGLANG_BCG_RAGGED_SHAPES": "1",
    "SGLANG_BCG_RAGGED_MAX_BS": "1",
    "SGLANG_BCG_SEPARATE_CAPTURE_SESSIONS": "1",
}

# install.sh --no-gpu-p2p: no direct transfers between the cards, for a board where they hang (with the
# IOMMU translating, NCCL's setup stopped at "Init parallel begin"). The cards talk through host memory.
P2P_OFF = os.environ.get("NCCL_P2P_DISABLE") == "1"


def sglang_argv(spec):
    # Requests at once; GLM's recurrent state takes up to five slots each (28 for the profile's four).
    seqs = int(spec.get("maxNumSeqs") or 4)
    context = int(spec.get("maxModelLen") or 32768)
    return COMMAND + [
        "serve",
        "--model-path", spec["model"],
        "--served-model-name", spec["name"],
        "--tp", str(len(spec["gpus"])),
        "--enable-multimodal",
        "--warmups", "serving_coverage",
        "--image-processor-backend", "torchvision",
        "--mm-preprocessing-device", "cpu",
        "--quantization", "modelopt_mixed",
        "--moe-runner-backend", "flashinfer_cutlass",
        "--disable-shared-experts-fusion",
        "--disable-custom-all-reduce",
        "--attention-backend", "dsa",
        "--linear-attn-backend", "triton",
        "--context-length", str(context),
        "--max-total-tokens", str(context),
        "--kv-cache-dtype", "fp8_e4m3",
        "--mem-fraction-static", str(spec.get("memoryShare") or 0.99),
        "--chunked-prefill-size", "4096", "--max-prefill-tokens", "4096",
        "--max-running-requests", str(seqs),
        "--max-mamba-cache-size", str(7 * seqs),
        "--mamba-ssm-dtype", "bfloat16",
        "--cuda-graph-backend-prefill", "breakable",
        "--cuda-graph-bs-prefill", "64", "128",
        "--cuda-graph-backend-decode", "full",
        "--cuda-graph-bs-decode", *[str(n) for n in range(1, seqs + 1)],
        "--dsa-prefill-backend", "flashinfer_sparse_mla",
        "--dsa-decode-backend", "flashinfer_sparse_mla",
        "--speculative-algorithm", "EAGLE",
        "--speculative-num-steps", "3",
        "--speculative-eagle-topk", "1",
        "--speculative-num-draft-tokens", "4",
        "--reasoning-parser", spec.get("reasoningParser") or "glm45",
        "--tool-call-parser", spec.get("toolCallParser") or "glm47",
        # The profile's, as above: the usage's prompt_tokens_details.cached_tokens, which SGLang leaves out
        # otherwise. Its --enable-metrics (a Prometheus /metrics nothing here reads) stays off.
        "--enable-cache-report",
        *(["--chat-template", spec["chatTemplate"]] if spec.get("chatTemplate") else []),
        "--host", "0.0.0.0",
        "--port", str(spec["port"]),
    ]


# Project Maya (install.sh --maya; docs/briefs/maya-engine.md): its own servers for DeepSeek V4.1 Flash's GGUFs
# (maya-ds4) and GLM-5.3's and GLM-5.3-Flash's (maya, glm-dsa and glm5-next), built from mw00/project-maya at the commit compose.maya.yaml names. A model
# is the GGUF split host-api names by its first shard, with its architecture; Maya reads it through a pack, a small
# index of the shards, kept in the maya-packs volume because the models folder is read-only here. The run configs are
# the ones maya.py's write_config_ds4 and write_config write.
MAYA = os.environ.get("MAYA_ROOT", "/opt/maya")
MAYA_PYTHON = os.environ.get("MAYA_PYTHON", f"{MAYA}/.venv/bin/python")
PACKS = os.environ.get("MAYA_PACKS", "/packs")
SHARD = re.compile(r"-(\d{5})-of-(\d{5})\.gguf$")


def maya_shards(first):
    """The split's files, in order: the first shard and its siblings, or the one file."""
    m = SHARD.search(first)
    if not m:
        return [first]
    prefix = first[: m.start()]
    return sorted(f for f in glob.glob(glob.escape(prefix) + "-*-of-" + m.group(2) + ".gguf") if SHARD.search(f))


def maya_pack_dir(name):
    """The pack's folder: the model's ID made safe as one name, with a short hash so two IDs never share one."""
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", name)[-80:]
    return os.path.join(PACKS, f"{safe}-{hashlib.sha256(name.encode()).hexdigest()[:12]}")


def maya_stamp(shards):
    """What the pack was built from: each shard's name, size and time, and the Maya tree it was built with."""
    files = [[os.path.basename(f), os.stat(f).st_size, int(os.stat(f).st_mtime)] for f in shards]
    return {"files": files, "maya": os.environ.get("MAYA_COMMIT", "")}


GLM_DSA = "glm-dsa"
# GLM-5.3-Flash (llama.cpp's spelling and unsloth's older one), on the same engine as GLM-5.3.
GLM_FLASH = ("glm5-next", "glm5next")


def maya_ds4_config(spec, pack):
    """Maya's run config for a DeepSeek V4.1 model, as write_config_ds4 writes it: the pack, the context, the layers split across
    the GPUs (--tp 1: a GGUF's experts split only in whole blocks), vision and the drafter off for now."""
    args = ["--pack", os.path.join(pack, "maya-ds4"), "--max-context", str(int(spec.get("maxModelLen") or 32768)), "--tp", "1"]
    if len(spec["gpus"]) <= 1:
        args += ["--threads", "on"]
    seqs = int(spec.get("maxNumSeqs") or 1)
    if seqs > 1:
        args += ["--parallel", str(min(seqs, 8))]
    args += ["--vision", "off", "--dspark", "none"]
    return {
        "exe": f"{MAYA}/build/maya-ds4", "args": args, "cwd": MAYA,
        "tokenizer": os.path.join(pack, "maya-ds4", "tokenizer"), "model_name": spec["name"],
        "gpu": list(spec["gpus"]), "port": int(spec["port"]),
        # An API server alone: no web page, no model management, no MCP.
        "web_ui": False, "model_management": False,
    }


def maya_glm_pack(pack):
    """GLM-5.3's pack: Maya finds the GGUF files at <pack>/.. (src/core/glm_model.cu), so the pack sits in a folder of
    links to the read-only shards."""
    return os.path.join(pack, "gguf", "pack")


def maya_glm_build(shards, pack, dsa):
    """Links the shards into the pack's folder, then packs them as maya.py's pack_step does: tools/iq_pack.py with
    --compat-bf16, and the model's own template when the GGUF carries none (its base_template: Z.ai's GLM-5.3 one,
    or GLM-5's for GLM-5.3-Flash)."""
    folder = os.path.dirname(maya_glm_pack(pack))
    os.makedirs(folder)
    for f in shards:
        os.symlink(f, os.path.join(folder, os.path.basename(f)))
    env = dict(os.environ, MAYA_GGUF_PY=f"{MAYA}/third_party/llama.cpp/gguf-py")
    done = subprocess.run([MAYA_PYTHON, f"{MAYA}/tools/iq_pack.py", "--gguf", os.path.join(folder, os.path.basename(shards[0])),
                           "--out", maya_glm_pack(pack), "--compat-bf16"], cwd=MAYA, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    template = os.path.join(maya_glm_pack(pack), "tokenizer", "chat_template.jinja")
    if done.returncode == 0 and not os.path.isfile(template):
        shutil.copyfile(f"{MAYA}/data/glm-dsa/templates/glm-5.3.official.jinja" if dsa else f"{MAYA}/serve/glm5_chat_template.jinja", template)
    return done


def maya_glm_config(spec, pack, dsa):
    """Maya's run config for GLM-5.3 and GLM-5.3-Flash, as write_config writes it on CUDA: the expert pool and prompt
    chunk sized by the engine, the attention cache wholly in VRAM for GLM-5.3 (--kv-streaming off, its default) and in
    RAM with a window in VRAM for GLM-5.3-Flash (on, its default), the model cards' sampling and default thinking
    level (Max), drafting with the model's own MTP block, the expert profile Maya picks for the pack, no vision."""
    glm = maya_glm_pack(pack)
    args = ["--glm-pack", glm, "--max-context", str(int(spec.get("maxModelLen") or 32768)),
            "--expert-cache", "auto", "--prefill", "auto", "--kv-streaming", "off" if dsa else "on"]
    sys.path.insert(0, f"{MAYA}/tools/strata")
    import maya_sync  # noqa: E402 - Maya's own choice of profile (tools/strata/maya_sync.py)
    profile = maya_sync.profile_for(glm, f"{MAYA}/data/expert-profile-glm.bin", f"{MAYA}/data/expert-profile-glm53.bin")
    if profile is not None:
        args += ["--expert-profile", str(profile)]
    seqs = int(spec.get("maxNumSeqs") or 1)
    if seqs > 1:
        args += ["--parallel", str(min(seqs, 8))]
    return {
        "exe": f"{MAYA}/build/maya", "args": args, "cwd": MAYA,
        "tokenizer": os.path.join(glm, "tokenizer"), "model_name": spec["name"],
        "gpu": list(spec["gpus"]), "port": int(spec["port"]),
        # zai-org/GLM-5.3's and GLM-5.3-Flash's cards (maya_quants' "glm53", "glm"): temperature 1.0, top-p 0.95, Max.
        "sampling": {"temperature": 1.0, "top_p": 0.95}, "reasoning_effort": "max", "lib_dirs": [],
        # An API server alone: no web page, no model management, no MCP.
        "web_ui": False, "model_management": False,
    }


def maya_run(spec):
    """Builds the model's pack if it is missing or older than its shards, writes the run config, then becomes Maya's
    server. A failure ends with one "MayaError: ..." line, which watch() keeps for host-api."""
    try:
        shards = maya_shards(spec["model"])
        if not shards or not all(os.path.isfile(f) for f in shards):
            raise RuntimeError(f"{spec['name']}: its GGUF files aren't all here")
        pack = maya_pack_dir(spec["name"])
        stamp = maya_stamp(shards)
        stamp_file = os.path.join(pack, "lyrica-stamp.json")
        try:
            with open(stamp_file) as f:
                built = json.load(f) == stamp
        except (OSError, ValueError):
            built = False
        arch = spec.get("architecture")
        glm, dsa = arch == GLM_DSA or arch in GLM_FLASH, arch == GLM_DSA
        if not built:
            shutil.rmtree(pack, ignore_errors=True)
            os.makedirs(pack)
            done = maya_glm_build(shards, pack, dsa) if glm else subprocess.run(
                [MAYA_PYTHON, f"{MAYA}/tools/ds4/pack_gguf.py", "--model", os.path.dirname(shards[0]),
                 "--out", os.path.join(pack, "maya-ds4"), "--shards", *[os.path.basename(f) for f in shards]],
                cwd=MAYA, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            if done.returncode != 0:
                lines = [ln for ln in done.stdout.decode("utf-8", "replace").splitlines() if ln.strip()]
                raise RuntimeError("its pack couldn't be built: " + (lines[-1][:240] if lines else f"exit {done.returncode}"))
            with open(stamp_file, "w") as f:
                json.dump(stamp, f)
        config = os.path.join(pack, "run.json")
        with open(config, "w") as f:
            json.dump(maya_glm_config(spec, pack, dsa) if glm else maya_ds4_config(spec, pack), f)
    except Exception as e:  # noqa: BLE001 - said once, for host-api
        print(f"MayaError: {e}", flush=True)
        sys.exit(1)
    os.chdir(MAYA)
    os.execvp(MAYA_PYTHON, [MAYA_PYTHON, f"{MAYA}/serve/server.py", "--engine", "maya", "--config", config,
                           "--host", "0.0.0.0", "--port", str(int(spec["port"]))])


def maya_argv(spec):
    return [sys.executable, os.path.abspath(__file__), "--maya-run", json.dumps(spec)]


def start(spec):
    env = dict(os.environ)
    if ENGINE == "sglang":
        env.update(SGLANG_ENV)
        if P2P_OFF:
            # The image's PCIe all-reduce copies between the cards directly.
            env["SGLANG_ENABLE_PCIE_IPC_ALLREDUCE"] = "0"
    # Its lines as it prints them, not when a buffer fills or it exits.
    env["PYTHONUNBUFFERED"] = "1"
    gpus = ",".join(str(g) for g in spec["gpus"])
    for var in ("CUDA_VISIBLE_DEVICES", "HIP_VISIBLE_DEVICES", "ROCR_VISIBLE_DEVICES"):
        env[var] = gpus
    # A stretched model is served past its config's max_position_embeddings.
    if spec.get("ropeOverride"):
        env["VLLM_ALLOW_LONG_MAX_MODEL_LEN"] = "1"
    # Its own process group, so stopping it also stops vLLM's engine processes.
    command = sglang_argv(spec) if ENGINE == "sglang" else maya_argv(spec) if ENGINE == "maya" else argv(spec)
    proc = subprocess.Popen(command, env=env, start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    proc.lyrica_ready = False
    proc.lyrica_cause = None
    proc.lyrica_reader = threading.Thread(target=watch, args=(proc,), daemon=True)
    proc.lyrica_reader.start()
    return proc


def stop(proc):
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(30)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
        except ProcessLookupError:
            pass
    # Whatever the group left behind.
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def report(failed):
    """Writes {name: {"attempt", "exitCode", "crashes", "error"?}} for servers that exited."""
    try:
        tmp = STATUS + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"failed": failed}, f)
        os.replace(tmp, STATUS)
    except OSError:
        pass


def wanted():
    try:
        with open(STATE) as f:
            state = json.load(f)
        return state.get("generation", 0), state.get("servers", {})
    except (OSError, ValueError):
        return None


def main():
    running = {}  # model name -> (spec, process, started)
    failures = {}  # model name -> crashes in a row, for the backoff
    failed = {}  # model name -> what host-api is told about its last exit
    generation = None
    report(failed)
    stopping = []
    signal.signal(signal.SIGTERM, lambda *_: stopping.append(True))
    while not stopping:
        want = wanted()
        if want is not None:
            gen, servers = want
            for name in list(running):
                spec, proc, _ = running[name]
                if gen != generation or servers.get(name) != spec:
                    stop(proc)
                    del running[name]
            generation = gen
            before = dict(failed)
            for name in list(failed):
                if name not in running and name not in servers:
                    del failed[name]
            for name, spec in servers.items():
                current = running.get(name)
                if current is None:
                    failures.pop(name, None)
                    failed.pop(name, None)
                    running[name] = (spec, start(spec), time.time())
                elif current[1].poll() is not None:
                    failed[name] = {"attempt": spec.get("attempt"), "exitCode": current[1].returncode, "crashes": failures.get(name, 0) + 1}
                    # Its last lines may still be on their way to the output thread.
                    current[1].lyrica_reader.join(0.5)
                    error = why(current[1])
                    if error:
                        failed[name]["error"] = error
                    # Restart a crashed server, waiting longer each time: 10 s, 20 s, ... up to 5 minutes.
                    wait = min(10 * 2 ** failures.get(name, 0), 300)
                    if time.time() - current[2] > wait:
                        failures[name] = failures.get(name, 0) + 1
                        running[name] = (spec, start(spec), time.time())
            if failed != before:
                report(failed)
        time.sleep(1)
    for _, proc, _ in running.values():
        stop(proc)
    sys.exit(0)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--maya-run":
        maya_run(json.loads(sys.argv[2]))
    else:
        main()
