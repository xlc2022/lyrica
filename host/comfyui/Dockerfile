# ComfyUI for the model host: pinned ComfyUI and custom nodes, no plugin
# manager, and only these nodes load. Build from the repository root:
#   docker build -f host/comfyui/Dockerfile --build-arg BASE=<cuda or rocm base> .
# The bases are pinned by digest in host/compose.nvidia.yaml and compose.amd.yaml.
ARG BASE=pytorch/pytorch:2.14.0-cuda13.0-cudnn9-runtime@sha256:9c99fafa01edfaa3d16da8c209b38b5970bb6fd6e72725ef60efc901489f70c6
FROM ${BASE}

ARG COMFYUI_COMMIT=10cdd12609eb17e8a90f2a2dd811b1c82f6107e7
ARG GGUF_COMMIT=6ea2651e7df66d7585f6ffee804b20e92fb38b8a
ARG SEEDVR2_COMMIT=4490bd1f482e026674543386bb2a4d176da245b9
# LanPaint 2.2.0: masked edits on models without an inpainting checkpoint (Qwen-Image 2.1).
ARG LANPAINT_COMMIT=2d7912f9a5efe5ece8de334c7ca18317b8288c39
# RES4LYF (AGPL-3.0 plus a no-commercial-service clause): its ClownsharKSampler
# and res_2s / bong_tangent, for Krea 2. Krea2T-Enhancer (MIT): Krea 2's prompt
# adherence patch. Its author's repository is gone; the commit is the author's
# own, fetched from a copy. RES4LYF rewrites its config each time it loads,
# and the container is read-only, so the config is a link into /tmp (a tmpfs)
# and starts from its defaults file, written here: sampler names without
# folders (res_2s, not exponential/res_2s).
ARG RES4LYF_COMMIT=cb2c312d979b3ab4aaca97a3b70f892f4be554f4
ARG KREA2T_COMMIT=958898e947ce691dc66218bcb655f0a4615b07aa

RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*

# One fetch per repository at an exact commit; nothing else from the network at run time. A fetch slower than
# 10 KB/s for two minutes is given up and tried again, three times in all, so a stalled one fails the build
# instead of hanging the update; a slow one (RES4LYF is about 200 MB) runs on.
RUN set -eux; \
    fetch() { mkdir -p "$2"; cd "$2"; git init -q; git remote add origin "https://github.com/$1"; \
      for try in 1 2 3; do git -c http.lowSpeedLimit=10000 -c http.lowSpeedTime=120 fetch -q --depth 1 origin "$3" && break; [ "$try" -lt 3 ]; sleep 10; done; \
      git checkout -q FETCH_HEAD; rm -rf .git; }; \
    fetch comfyanonymous/ComfyUI /opt/comfyui "$COMFYUI_COMMIT"; \
    fetch city96/ComfyUI-GGUF /opt/comfyui/custom_nodes/ComfyUI-GGUF "$GGUF_COMMIT"; \
    fetch numz/ComfyUI-SeedVR2_VideoUpscaler /opt/comfyui/custom_nodes/ComfyUI-SeedVR2_VideoUpscaler "$SEEDVR2_COMMIT"; \
    fetch scraed/LanPaint /opt/comfyui/custom_nodes/LanPaint "$LANPAINT_COMMIT"; \
    fetch ClownsharkBatwing/RES4LYF /opt/comfyui/custom_nodes/RES4LYF "$RES4LYF_COMMIT"; \
    fetch Titof974/ComfyUI-Krea2T-Enhancer /opt/comfyui/custom_nodes/ComfyUI-Krea2T-Enhancer "$KREA2T_COMMIT"; \
    printf '{"name": "RES4LYF", "topClownDog": true, "enableDebugLogs": false, "displayCategory": false}\n' > /opt/comfyui/custom_nodes/RES4LYF/web/js/res4lyf.default.json; \
    ln -s /tmp/res4lyf.config.json /opt/comfyui/custom_nodes/RES4LYF/res4lyf.config.json; \
    rm -f /opt/comfyui/custom_nodes/example_node.py.example

# The packages go into a venv that also sees the base image's torch. Every
# package is pinned with its hash in requirements.txt (made by lock.sh), and
# none is resolved here. The system pip installs into the venv (--python), so
# the venv needs no pip of its own.
COPY host/comfyui/requirements.txt /tmp/requirements.txt
RUN set -eux; \
    python3 -m venv --system-site-packages --without-pip /opt/venv; \
    python3 -m pip --python /opt/venv/bin/python install --no-cache-dir --require-hashes --no-deps -r /tmp/requirements.txt; \
    rm /tmp/requirements.txt; \
    /opt/venv/bin/python -c "import torch, torchsde, spandrel, kornia, gguf, diffusers, cv2, av"; \
    /opt/venv/bin/python -m compileall -q /opt/comfyui
ENV PATH=/opt/venv/bin:$PATH

COPY host/comfyui/extra_model_paths.yaml /opt/comfyui/extra_model_paths.yaml
# Our own nodes: a clip and its poster go back over the websocket, never to disk; a
# driving clip's frames are picked at the model's frame rate.
COPY host/comfyui/websocket_video_save.py /opt/comfyui/custom_nodes/websocket_video_save.py
COPY host/comfyui/video_frames.py /opt/comfyui/custom_nodes/video_frames.py
COPY host/comfyui/clip_chain.py /opt/comfyui/custom_nodes/clip_chain.py
COPY host/comfyui/mask_crop.py /opt/comfyui/custom_nodes/mask_crop.py
COPY host/comfyui/gate.py /opt/gate.py
# /status is a volume gate.py writes to; a new volume takes this folder's owner.
# The SeedVR2 node's upscaler creates models/SEEDVR2 under ComfyUI's models
# folder before it looks for its files (os.makedirs, uncaught), and the
# container is read-only: an OSError on every upscale unless the folder
# already exists. A link to host-api's SeedVR2 links on the serving volume
# makes it exist, and points its fallback at the same files.
RUN useradd --uid 10002 --no-create-home --home-dir /tmp comfy && mkdir /status && chown 10002 /status \
    && mkdir -p /opt/comfyui/models && ln -s /serving/seedvr2 /opt/comfyui/models/SEEDVR2
USER 10002
WORKDIR /opt/comfyui
ENV HOME=/tmp HF_HUB_OFFLINE=1 DO_NOT_TRACK=1

# Folders in /tmp are tmpfs (see the compose files): prompts and images live in memory only.
# Only these custom nodes load; metadata saving and previews are off;
# API nodes (paid cloud services) are disabled. gate.py runs one ComfyUI per
# image GPU, each only while host-api asks, with its own port and folders
# under /tmp/comfy, so a paused or idle host holds no GPU memory here.
# Each clip of a chain uploads the clip so far, which outgrows ComfyUI's default
# 100 MB upload cap partway through a long extend: the cap is 1 GiB instead.
ENTRYPOINT ["python3", "/opt/gate.py", "/opt/venv/bin/python", "main.py", \
  "--listen", "0.0.0.0", "--disable-auto-launch", "--disable-metadata", "--disable-api-nodes", "--preview-method", "none", "--max-upload-size", "1024", \
  "--disable-all-custom-nodes", "--whitelist-custom-nodes", "websocket_image_save.py", "websocket_video_save.py", "video_frames.py", "clip_chain.py", "mask_crop.py", "ComfyUI-GGUF", "ComfyUI-SeedVR2_VideoUpscaler", "LanPaint", "RES4LYF", "ComfyUI-Krea2T-Enhancer", \
  "--extra-model-paths-config", "/opt/comfyui/extra_model_paths.yaml"]
