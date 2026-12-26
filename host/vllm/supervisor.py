#!/usr/bin/env python3
"""Runs one vLLM server per model, as host-api asks in /serving/vllm.json;
with ENGINE=maya, Project Maya's servers from /serving/maya.json instead, and
with ENGINE=strata, Strata's from /serving/strata.json.

The vLLM, Maya and Strata images have only Python, so this small part of the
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
READY = "ready: http://" if ENGINE in ("maya", "strata") else "Application startup complete"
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


# NVIDIA's vLLM settings for Nemotron 3.5 Super (its card, "vLLM"), less --trust-remote-code, which the host never
# passes: vLLM reads the model itself. FlashInfer's Mamba kernels round the FP16 states on every NVIDIA GPU.
NEMOTRON_H = ["--mamba-backend", "flashinfer", "--mamba-ssm-cache-dtype", "float16",
              "--enable-mamba-cache-stochastic-rounding", "--mamba-cache-philox-rounds", "5",
              "--enable-mamba-shared-prefix-checkpoint", "--block-size", "64", "--prefix-match-unit", "64"]
# Its card's draft length for one RTX PRO 6000.
NEMOTRON_H_DRAFT = 5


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
        # A client's forget: one call that drops the caches (lyrica_forget.py, beside this file).
        args += ["--middleware", "lyrica_forget.Forget"]
    if not spec.get("embedding") and spec.get("toolCallParser"):
        args += ["--enable-auto-tool-choice", "--tool-call-parser", spec["toolCallParser"]]
    if not spec.get("embedding") and spec.get("reasoningParser"):
        args += ["--reasoning-parser", spec["reasoningParser"]]
    if spec.get("cacheRam"):
        # Prompts the GPUs have no more room for, in host memory: a file in /dev/shm that vLLM unlinks once mapped,
        # so it is gone with the process. Never on disk.
        args += ["--kv-offloading-size", str(int(spec["cacheRam"])), "--kv-offloading-backend", "native"]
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
    if spec.get("draft"):
        # A DFlash draft in its own folder, guessing its whole block, as its publisher runs it.
        args += ["--speculative-config", json.dumps({"method": "dflash", "model": spec["draft"]["model"],
                                                     "num_speculative_tokens": int(spec["draft"]["tokens"])}, separators=(",", ":"))]
    if spec.get("architecture") == "nemotron_h":
        args += NEMOTRON_H
        if spec.get("mtpLayers"):
            args += ["--speculative-config", json.dumps({"method": "mtp", "num_speculative_tokens": NEMOTRON_H_DRAFT}, separators=(",", ":"))]
    if P2P_OFF:
        # vLLM's own all-reduce copies between the cards directly.
        args += ["--disable-custom-all-reduce"]
    override = rope_override(spec)
    if override:
        args += ["--hf-overrides", json.dumps(override, separators=(",", ":"))]
    return args


# install.sh --no-gpu-p2p: no direct transfers between the cards, for a board where they hang (with the
# IOMMU translating, NCCL's setup stopped at "Init parallel begin"). The cards talk through host memory.
P2P_OFF = os.environ.get("NCCL_P2P_DISABLE") == "1"


# Project Maya (the engine maya; docs/briefs/maya-engine.md): its own servers for DeepSeek V4.1 Flash's GGUFs
# (maya-ds4), GLM-5.3's and GLM-5.3-Flash's (maya, glm-dsa and glm5-next) and Mistral 5 Nano's (maya-nemochonk),
# built from mw00/project-maya at the commit compose.maya.yaml names. A model
# is the GGUF split host-api names by its first shard, with its architecture; Maya reads it through a pack, a small
# index of the shards, kept in the maya-packs volume because the models folder is read-only here. The run configs are
# the ones maya.py's write_config_ds4, write_config and write_config_nemochonk write. Mistral 5 Nano's GGUF is read in place:
# its folder holds only the tokenizer.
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
    files = [[f, os.stat(f).st_size, os.stat(f).st_mtime_ns] for f in shards]
    return {"files": files, "maya": os.environ.get("MAYA_COMMIT", "")}


GLM_DSA = "glm-dsa"
# GLM-5.3-Flash (llama.cpp's spelling and unsloth's older one), on the same engine as GLM-5.3.
GLM_FLASH = ("glm5-next", "glm5next")
NEMOCHONK = "nemochonk"


def maya_direction(spec, cfg):
    """Maya's ablate_step loads the direction at the file's scale. The client chooses per generation."""
    direction = spec.get("refusalDirection")
    if direction:
        cfg["ablate"] = {"file": direction, "default": False}
        cfg["args"] += ["--ablate", direction, "--ablate-default", "off"]


def maya_ds4_parts(spec):
    """The repo layout at the 1214 pin. The host only sets a control when its files are complete."""
    repo = os.path.dirname(os.path.dirname(spec["model"]))
    files, args = [], []
    if "dspark" in spec:
        stem = os.path.join(repo, "dspark", "dspark-xs2")
        files += [stem + ".json", stem + ".bin"]
        args += ["--drafter", stem + ".json"]
    if "vision" in spec:
        folder = os.path.join(repo, "vision")
        files += [os.path.join(folder, f) for f in ("vision.json", "vision.bin")]
        args += ["--vision", folder]
    return files, args


def maya_calibrate(spec, cfg, stamp):
    """Use Maya's own warm-up, requests and decision. Persist only the speeds and outcome in the status volume."""
    mode = spec.get("dspark")
    if mode != "auto":
        return mode == "on"
    path = STATUS + "." + hashlib.sha256(spec["name"].encode()).hexdigest()
    # GPU indices survive a card swap. Include the devices when the container has NVIDIA's utility.
    try:
        devices = subprocess.check_output(
            ["nvidia-smi", "-i", ",".join(map(str, cfg["gpu"])), "--query-gpu=uuid", "--format=csv,noheader"],
            timeout=5, stderr=subprocess.DEVNULL, text=True).splitlines()
    except (OSError, subprocess.SubprocessError):
        devices = []
    key = hashlib.sha256(json.dumps([stamp, cfg["gpu"], devices, cfg["args"]], sort_keys=True).encode()).hexdigest()

    def report(state, **result):
        try:
            with open(path + ".tmp", "w") as f:
                json.dump(dict(key=key, attempt=spec.get("attempt"), state=state, **result), f)
            os.replace(path + ".tmp", path)
        except OSError:
            pass

    try:
        with open(path) as f:
            previous = json.load(f)
        if previous.get("key") == key and previous.get("state") == "complete":
            return previous["enabled"] is True
    except (OSError, ValueError, KeyError, AttributeError):
        pass

    report("calibrating")
    try:
        sys.path.insert(0, f"{MAYA}/tools")
        import calibrate_ds4 as cds  # Maya's speed_calibration_ds4 in maya.py
        if not cds.has_drafter(cfg):
            raise RuntimeError("the pack contains no DSpark tensors")
        result = cds.run(cfg, say=lambda *args: None)
        keep = result["keep"] == "dspark"
        report("complete", enabled=keep, withDraft=result["dspark"]["tok_s"], withoutDraft=result["none"]["tok_s"])
        return keep
    except Exception:  # The model can still answer. The next automatic load can try again.
        report("failed")
        return False


def maya_ds4_config(spec, pack, stamp):
    """Maya's run config for a DeepSeek V4.1 model, as write_config_ds4 writes it: the pack, the context, the layers split across
    the GPUs (--tp 1: a GGUF's experts split only in whole blocks), and any companions the quant has."""
    args = ["--pack", os.path.join(pack, "maya-ds4"), "--max-context", str(spec["maxModelLen"]), "--tp", "1"]
    if len(spec["gpus"]) <= 1:
        args += ["--threads", "on"]
    seqs = int(spec.get("maxNumSeqs") or 1)
    if seqs > 1:
        args += ["--parallel", str(min(seqs, 8))]
    if not spec.get("vision"):
        args += ["--vision", "off"]
    cfg = {
        "exe": f"{MAYA}/build/maya-ds4", "args": args, "cwd": MAYA,
        "tokenizer": os.path.join(pack, "maya-ds4", "tokenizer"), "model_name": spec["name"],
        "gpu": list(spec["gpus"]), "port": int(spec["port"]),
        # Match maya.py's write_config_ds4. Requests can still override sampling or turn thinking off.
        **({"sampling": spec["sampling"]} if "sampling" in spec else {}), "reasoning_effort": "high",
        # An API server alone: no web page, no model management, no MCP.
        "web_ui": False, "model_management": False,
    }
    maya_direction(spec, cfg)
    args += ["--dspark", "on" if maya_calibrate(spec, cfg, stamp) else "none"]
    return cfg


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
    level (Max), drafting with the model's own MTP block, the expert profile Maya picks for the pack, and Flash's optional vision encoder."""
    glm = maya_glm_pack(pack)
    args = ["--glm-pack", glm, "--max-context", str(spec["maxModelLen"]),
            "--expert-cache", "auto", "--prefill", "auto", "--kv-streaming", "off" if dsa else "on"]
    sys.path.insert(0, f"{MAYA}/tools/strata")
    import maya_sync  # noqa: E402 - Maya's own choice of profile (tools/strata/maya_sync.py)
    profile = maya_sync.profile_for(glm, f"{MAYA}/data/expert-profile-glm.bin", f"{MAYA}/data/expert-profile-glm53.bin")
    if profile is not None:
        args += ["--expert-profile", str(profile)]
    seqs = int(spec.get("maxNumSeqs") or 1)
    if seqs > 1:
        args += ["--parallel", str(min(seqs, 8))]
    cfg = {
        "exe": f"{MAYA}/build/maya", "args": args, "cwd": MAYA,
        "tokenizer": os.path.join(glm, "tokenizer"), "model_name": spec["name"],
        "gpu": list(spec["gpus"]), "port": int(spec["port"]),
        # zai-org/GLM-5.3's and GLM-5.3-Flash's cards (maya_quants' "glm53", "glm"): temperature 1.0, top-p 0.95, Max.
        "sampling": {"temperature": 1.0, "top_p": 0.95}, "reasoning_effort": "max", "lib_dirs": [],
        # An API server alone: no web page, no model management, no MCP.
        "web_ui": False, "model_management": False,
    }
    if not dsa and spec.get("vision"):
        vision = os.path.join(os.path.dirname(os.path.dirname(spec["model"])), "vision")
        cfg["vision"] = {"exe": f"{MAYA}/build-vision/bin/maya-vision", "gpu": True,
                         "mmproj": os.path.join(vision, "mmproj-GLM-5.3-Flash-F16.gguf"),
                         "model": os.path.join(vision, "GLM-5.3-Flash-vocab.gguf")}
    if "mtp" in spec:
        # Without an override, Maya decides from the GPU count and parallelism (glm_mtp.cu).
        cfg["env"] = {"MAYA_GLM_MTP_DECODE" if spec["mtp"] else "MAYA_GLM_NO_MTP": "1"}
    maya_direction(spec, cfg)
    return cfg


def maya_nemochonk_build(shards, pack):
    """Mistral 5 Nano's tokenizer and chat template, as maya.py's nemochonk_tokenizer_step takes them from the first shard."""
    return subprocess.run([MAYA_PYTHON, f"{MAYA}/tools/nemochonk_extract_tokenizer.py", shards[0], os.path.join(pack, "tokenizer")],
                          cwd=MAYA, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)


def maya_nemochonk_config(spec, pack):
    """Maya's run config for Mistral 5 Nano, as write_config_nemochonk writes it on CUDA. The engine drafts only for one
    request at a time (--parallel 1)."""
    tokenizer = os.path.join(pack, "tokenizer")
    args = ["--backend", "cuda", "--model", spec["model"], "--max-context", str(spec["maxModelLen"]), "--kv", "auto"]
    if len(spec["gpus"]) > 1:
        args += ["--gpus", ",".join(str(i) for i in range(len(spec["gpus"])))]
    args += ["--drafting", ("on" if spec["mtp"] else "off") if "mtp" in spec else "auto"]
    if spec.get("vision"):
        args += ["--mmproj", os.path.join(os.path.dirname(os.path.dirname(spec["model"])), "vision",
                                          "mmproj-NemoChonk-Nano-95B-A7B-Preview-BF16.gguf")]
    seqs = int(spec.get("maxNumSeqs") or 1)
    if seqs > 1:
        args += ["--parallel", str(min(seqs, 8))]
    cfg = {
        "exe": f"{MAYA}/build/maya-nemochonk", "backend": "cuda", "args": args, "cwd": MAYA,
        "tokenizer": tokenizer, "chat_template": os.path.join(tokenizer, "chat_template.jinja"), "model_name": spec["name"],
        "gpu": list(spec["gpus"]), "port": int(spec["port"]),
        # Maya's MODEL_DEFAULTS["nemochonk"] (tools/maya_quants.py), from Mistral's card.
        "sampling": {"temperature": 1.0, "top_p": 1.0, "min_p": 0.005}, "reasoning_effort": "high", "lib_dirs": [],
        # An API server alone: no web page, no model management, no MCP.
        "web_ui": False, "model_management": False,
    }
    maya_direction(spec, cfg)
    return cfg


def maya_run(spec):
    """Builds the model's pack if it is missing or older than its shards, writes the run config, then becomes Maya's
    server. A failure ends with one "MayaError: ..." line, which watch() keeps for host-api."""
    try:
        # The host resolves Auto and explicit settings before launch. Never pack or calibrate for a guessed window.
        if type(spec.get("maxModelLen")) is not int or spec["maxModelLen"] <= 0:
            raise RuntimeError("Maya needs a positive context length from the host")
        shards = maya_shards(spec["model"])
        if not shards or not all(os.path.isfile(f) for f in shards):
            raise RuntimeError(f"{spec['name']}: its GGUF files aren't all here")
        pack = maya_pack_dir(spec["name"])
        arch = spec.get("architecture")
        glm, dsa = arch == GLM_DSA or arch in GLM_FLASH, arch == GLM_DSA
        parts, pack_args = ([], []) if glm or arch == NEMOCHONK else maya_ds4_parts(spec)
        stamp = maya_stamp(shards + parts)
        stamp_file = os.path.join(pack, "lyrica-stamp.json")
        try:
            with open(stamp_file) as f:
                built = json.load(f) == stamp
        except (OSError, ValueError):
            built = False
        if not built:
            shutil.rmtree(pack, ignore_errors=True)
            os.makedirs(pack)
            done = maya_glm_build(shards, pack, dsa) if glm else maya_nemochonk_build(shards, pack) if arch == NEMOCHONK else subprocess.run(
                [MAYA_PYTHON, f"{MAYA}/tools/ds4/pack_gguf.py", "--model", os.path.dirname(shards[0]),
                 "--out", os.path.join(pack, "maya-ds4"), "--shards", *[os.path.basename(f) for f in shards], *pack_args],
                cwd=MAYA, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            if done.returncode != 0:
                lines = [ln for ln in done.stdout.decode("utf-8", "replace").splitlines() if ln.strip()]
                raise RuntimeError("its pack couldn't be built: " + (lines[-1][:240] if lines else f"exit {done.returncode}"))
            with open(stamp_file, "w") as f:
                json.dump(stamp, f)
        config = os.path.join(pack, "run.json")
        with open(config, "w") as f:
            json.dump(maya_glm_config(spec, pack, dsa) if glm else maya_nemochonk_config(spec, pack) if arch == NEMOCHONK
                      else maya_ds4_config(spec, pack, stamp), f)
    except Exception as e:  # noqa: BLE001 - said once, for host-api
        print(f"MayaError: {e}", flush=True)
        sys.exit(1)
    os.chdir(MAYA)
    os.execvp(MAYA_PYTHON, [MAYA_PYTHON, f"{MAYA}/serve/server.py", "--engine", "maya", "--config", config,
                           "--host", "0.0.0.0", "--port", str(int(spec["port"]))])


# Strata (the engine strata; docs/briefs/strata-engine.md): its Python server and strata-glimmer, for Muse Glimmer
# 1.5 30B on one GPU of compute capability 7.0, from the image host/strata/Dockerfile builds.
STRATA = os.environ.get("STRATA_ROOT", "/opt/strata")
STRATA_PYTHON = os.environ.get("STRATA_PYTHON", f"{STRATA}/venv/bin/python")
# Nothing said how the model should sample: Meta's generation_config.json. Without it Strata writes greedily.
MUSE_SAMPLING = {"temperature": 1.0, "top_p": 0.95, "top_k": 64}


def strata_config(spec, tokenizer):
    """The config strata-v100's muse/run.py writes, with the settings its long runs on a CMP 100-210 used. They
    are this V100 build's: a build for other cards needs its own. --kv is always given (its own choice drops to q4_1 from 128K); --kv-spill-dir never is, as it writes the conversation to
    disk. There is no log: the engine's lines are dropped."""
    args = ["--model", spec["model"]]
    if spec.get("draft"):
        args += ["--draft", spec["draft"]["model"]]
    args += ["--parallel", "1", "--host-selector", "0", "--prefill-chunk", "2048",
             "--ctx", str(spec["maxModelLen"]), "--kv", spec["kvType"]]
    if spec.get("mmproj"):
        # On a card with room for it the GPU reads pictures; on a 16 GB one the processor does.
        args += ["--mmproj", spec["mmproj"], "--vision-mode", spec.get("visionDevice", "cpu")]
    return {
        "exe": f"{STRATA}/strata-glimmer", "args": args, "cwd": f"{STRATA}/terminal", "tokenizer": tokenizer,
        "model_name": spec["name"], "gpu": spec["gpus"], "cuda": 12, "arch": "muse-glimmer", "answer_room": False,
        "sampling": MUSE_SAMPLING,
        # The engine says nothing while the processor reads a picture, which can take half an hour, and a request
        # may carry four. Strata ends a silent engine after 300 s unless told otherwise; one that has stopped working
        # is still ended after 90 s.
        "engine_silence_s": 14400,
        # Without an API key it answers 403 to a name it wasn't told of; host-api calls http://strata:<port>.
        "allowed_hosts": ["strata"],
        # Its loop breaker rewrites what the model writes. All 13 layers with a full cache stay on the GPU.
        "env": {"GLIMMER_LOOP_BREAK": "0", "GLIMMER_KV_RESIDENT": "13"},
    }


def strata_run(spec):
    """Writes the model's tokenizer and the run config to /tmp (memory), then becomes Strata's server. A failure ends
    with one "StrataError: ..." line, which watch() keeps for host-api."""
    try:
        if not isinstance(spec.get("maxModelLen"), int) or spec["maxModelLen"] <= 0:
            raise ValueError("it was given no context length")
        folder = os.path.join(os.environ.get("TMPDIR", "/tmp"), "strata", hashlib.sha256(spec["name"].encode()).hexdigest()[:16])
        shutil.rmtree(folder, ignore_errors=True)
        os.makedirs(folder)
        tokenizer = os.path.join(folder, "tokenizer")
        done = subprocess.run([f"{STRATA}/strata-glimmer", "--export-tokenizer", spec["model"], tokenizer],
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        if done.returncode != 0:
            lines = [ln for ln in done.stdout.decode("utf-8", "replace").splitlines() if ln.strip()]
            raise RuntimeError("its tokenizer couldn't be read: " + (lines[-1][:240] if lines else f"exit {done.returncode}"))
        config = os.path.join(folder, "run.json")
        with open(config, "w") as f:
            json.dump(strata_config(spec, tokenizer), f)
        os.chdir(f"{STRATA}/terminal")
    except Exception as e:  # noqa: BLE001 - said once, for host-api
        print(f"StrataError: {e}", flush=True)
        sys.exit(1)
    # --offline: no picture is fetched from an address, and nothing is looked up or downloaded.
    os.execvp(STRATA_PYTHON, [STRATA_PYTHON, "-m", "serve.server", "--engine", "strata", "--config", config,
                              "--host", "0.0.0.0", "--port", str(int(spec["port"])), "--no-api-key", "--offline"])


# How each engine's server starts, where it isn't one command: this file again, which becomes the server.
RUNS = {"maya": ("--maya-run", maya_run), "strata": ("--strata-run", strata_run)}


def start(spec):
    env = dict(os.environ)
    # Its lines as it prints them, not when a buffer fills or it exits.
    env["PYTHONUNBUFFERED"] = "1"
    gpus = ",".join(str(g) for g in spec["gpus"])
    # Not ROCR_VISIBLE_DEVICES too: ROCr applies it first and numbers what is left from 0, and HIP then picks from those.
    for var in ("CUDA_VISIBLE_DEVICES", "HIP_VISIBLE_DEVICES"):
        env[var] = gpus
    # A stretched model is served past its config's max_position_embeddings.
    if spec.get("ropeOverride"):
        env["VLLM_ALLOW_LONG_MAX_MODEL_LEN"] = "1"
    if ENGINE not in RUNS:
        # Where vLLM finds lyrica_forget.
        env["PYTHONPATH"] = os.pathsep.join(filter(None, [os.path.dirname(os.path.abspath(__file__)), env.get("PYTHONPATH")]))
    # Its own process group, so stopping it also stops vLLM's engine processes.
    command = [sys.executable, os.path.abspath(__file__), RUNS[ENGINE][0], json.dumps(spec)] if ENGINE in RUNS else argv(spec)
    proc = subprocess.Popen(command, env=env, start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    proc.lyrica_ready = False
    proc.lyrica_cause = None
    proc.lyrica_ending = False
    proc.lyrica_stopped = False
    proc.lyrica_reader = threading.Thread(target=watch, args=(proc,), daemon=True)
    proc.lyrica_reader.start()
    return proc


def end(procs):
    """Asks each to stop before `stop` waits for any, so they end side by side."""
    for proc in procs:
        if not proc.lyrica_ending and proc.poll() is None:
            proc.lyrica_ending = True
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass


def stop(proc):
    # Once only: after it is reaped, its ID is free for another process.
    if proc.lyrica_stopped:
        return
    proc.lyrica_stopped = True
    end([proc])
    try:
        proc.wait(30)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()
    # Whatever the group left behind.
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def report(failed, running):
    """Writes {name: {"attempt", "exitCode", "crashes", "error"?}} for servers that exited, and {name: attempt} for
    those not stopped yet: once one is out of it, its process and its memory are gone."""
    try:
        tmp = STATUS + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"failed": failed, "running": running}, f)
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


def attempts(running):
    return {name: spec.get("attempt") for name, (spec, _, _) in running.items()}


def main():
    running = {}  # model name -> (spec, process, started)
    failures = {}  # model name -> crashes in a row, for the backoff
    failed = {}  # model name -> what host-api is told about its last exit
    generation = None
    report(failed, {})
    stopping = []
    signal.signal(signal.SIGTERM, lambda *_: stopping.append(True))
    while not stopping:
        want = wanted()
        if want is not None:
            gen, servers = want
            before = dict(failed), attempts(running)
            leaving = [name for name, (spec, _, _) in running.items() if gen != generation or servers.get(name) != spec]
            end(running[name][1] for name in leaving)
            for name in leaving:
                stop(running.pop(name)[1])
            generation = gen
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
                    # Its engine processes can outlive it, holding GPU memory.
                    stop(current[1])
                    # Restart a crashed server, waiting longer each time: 10 s, 20 s, ... up to 5 minutes.
                    wait = min(10 * 2 ** failures.get(name, 0), 300)
                    if time.time() - current[2] > wait:
                        failures[name] = failures.get(name, 0) + 1
                        running[name] = (spec, start(spec), time.time())
            if (failed, attempts(running)) != before:
                report(failed, attempts(running))
        time.sleep(1)
    end(proc for _, proc, _ in running.values())
    for _, proc, _ in running.values():
        stop(proc)
    report(failed, {})
    sys.exit(0)


if __name__ == "__main__":
    run = next((f for flag, f in RUNS.values() if sys.argv[1:2] == [flag] and len(sys.argv) == 3), None)
    if run:
        run(json.loads(sys.argv[2]))
    else:
        main()
