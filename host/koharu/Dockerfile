# Headless Koharu, the model host's picture translator (docs/briefs/headless-koharu.md):
# Koharu's detection, OCR, clean-up and lettering crates at a pinned commit,
# assembled with our runtime, server and patches (assemble.sh), against
# PyTorch's official libtorch and Koharu's C shim built here from source.
# Nothing prebuilt by Koharu is used, and nothing is fetched at run time.
# Build from host/ (prebuilt.sh tags it by this folder's content):
#   docker build -f koharu/Dockerfile koharu
ARG RUST=rust:1.97.0-slim-bookworm@sha256:6d220bf85c74e842a79da63997af8d2e74455c0b8847d8bb3a5888572334991d
ARG RUNTIME=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
ARG PYTHON=python:3.12.16-slim-bookworm@sha256:e697c81897302a4c4333bade000d98038fbb21eb064f8ee1fd42d02ebcd9d337

# libtorch: the official wheel and NVIDIA's libraries, by hash, into a plain
# folder; only their shared libraries and headers are used.
FROM ${PYTHON} AS torch
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --require-hashes --no-deps --target /opt/koharu/site -r /tmp/requirements.txt \
    && test -f /opt/koharu/site/torch/lib/libtorch_cuda.so \
    && test -d /opt/koharu/site/torch/include/ATen
COPY onnxruntime.txt /tmp/onnxruntime.txt
RUN pip install --no-cache-dir --require-hashes --no-deps --target /opt/onnxruntime -r /tmp/onnxruntime.txt \
    && test -f /opt/onnxruntime/onnxruntime/capi/libonnxruntime.so.1.32.0
COPY tools.txt /tmp/tools.txt
RUN pip install --no-cache-dir --require-hashes --no-deps --target /opt/tools -r /tmp/tools.txt \
    && /opt/tools/cmake/data/bin/cmake --version

FROM ${RUST} AS build
# Koharu 0.117.0; koharu-rs/torch's shim source; PyTorch v2.15.0, for the
# shim's generator (torchgen and two YAML files).
ARG KOHARU_COMMIT=d72fc4d71d12d7cb9663a49bbac49522e3942d5a
ARG SHIM_COMMIT=a6db5ed4abf1d24374c4de472c96f9c1f4bd9e0f
ARG PYTORCH_COMMIT=31a77fc9c0a7c6fff15a1ff58c743f53b1a9d457

RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates clang libclang-dev ninja-build pkg-config libfontconfig-dev python3 python3-yaml python3-typing-extensions \
    && rm -rf /var/lib/apt/lists/*

COPY --from=torch /opt/koharu/site /opt/koharu/site
COPY --from=torch /opt/tools/cmake/data /opt/cmake
ENV PATH=/opt/cmake/bin:$PATH

# One fetch per repository at an exact commit, as host/comfyui/Dockerfile does.
RUN set -eux; \
    fetch() { mkdir -p "$2"; cd "$2"; git init -q; git remote add origin "https://github.com/$1"; \
      for try in 1 2 3; do git -c http.lowSpeedLimit=10000 -c http.lowSpeedTime=120 fetch -q --depth 1 origin "$3" && break; [ "$try" -lt 3 ]; sleep 10; done; \
      git checkout -q FETCH_HEAD; rm -rf .git; }; \
    fetch koharu-rs/koharu /src/koharu "$KOHARU_COMMIT"; \
    fetch koharu-rs/torch /src/torch "$SHIM_COMMIT"; \
    mkdir -p /src/pytorch && cd /src/pytorch && git init -q && git remote add origin https://github.com/pytorch/pytorch \
      && git sparse-checkout set --no-cone /torchgen/ /aten/src/ATen/native/native_functions.yaml /aten/src/ATen/native/tags.yaml \
      && git fetch -q --depth 1 --filter=blob:none origin "$PYTORCH_COMMIT" && git checkout -q FETCH_HEAD && rm -rf .git

# The shim, from source, against the wheel's libtorch. Its generated operator
# header must be the one koharu-torch-sys was written against, or the Rust
# bindings wouldn't match the library.
RUN set -eux; \
    cmake -S /src/torch/shim -B /src/shim-build -G Ninja -DCMAKE_BUILD_TYPE=Release \
      -DLIBTORCH=/opt/koharu/site/torch -DPYTORCH_SOURCE=/src/pytorch; \
    cmake --build /src/shim-build; \
    cmp /src/shim-build/koharu_torch_aten.h /src/koharu/crates/koharu-torch-sys/include/koharu_torch_aten.h; \
    cmp /src/torch/shim/koharu_torch.h /src/koharu/crates/koharu-torch-sys/include/koharu_torch.h; \
    cp /src/shim-build/libkoharu-torch.so /opt/koharu/site/torch/

# Headless Koharu's workspace, then the server, with every crate checked against
# Cargo.lock.
COPY . /src/koharu-headless
RUN set -eux; \
    /src/koharu-headless/assemble.sh /src/koharu; \
    cd /src/koharu; \
    cargo fetch --locked; \
    cargo build --release --locked --offline -p koharu-headless; \
    strip target/release/koharu-headless; \
    cp target/release/koharu-headless /opt/koharu/koharu-headless; \
    mkdir -p /opt/koharu/doc; \
    cp LICENSE-MIT LICENSE-APACHE /opt/koharu/doc/; \
    cp /src/torch/LICENSE-MIT /opt/koharu/doc/koharu-torch-LICENSE-MIT; \
    cp /src/koharu-headless/NOTICE /opt/koharu/doc/

FROM ${RUNTIME}
# No fonts: the host downloads Koharu's own (mayocream/fonts) with the models.
RUN apt-get update && apt-get install -y --no-install-recommends \
      fontconfig libgomp1 libvulkan1 libx11-6 libxext6 libegl1 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 10001 --no-create-home --home-dir /tmp koharu
# libtorch keeps its layout (torch/lib beside nvidia/), which its RPATHs use.
COPY --from=build /opt/koharu/site/torch/lib /opt/koharu/site/torch/lib
COPY --from=build /opt/koharu/site/torch/libkoharu-torch.so /opt/koharu/site/torch/libkoharu-torch.so
COPY --from=build /opt/koharu/site/nvidia /opt/koharu/site/nvidia
COPY --from=build /opt/koharu/koharu-headless /usr/local/bin/koharu-headless
# The picture text finder's runtime, with its telemetry off in the server.
COPY --from=torch /opt/onnxruntime/onnxruntime/capi/libonnxruntime.so.1.32.0 /opt/koharu/onnxruntime/libonnxruntime.so.1.32.0
COPY --from=torch /opt/onnxruntime/onnxruntime/LICENSE /usr/share/doc/koharu-headless/onnxruntime-LICENSE
COPY --from=build /opt/koharu/doc /usr/share/doc/koharu-headless
# The letterer draws with wgpu on Vulkan: the loader above, and the NVIDIA
# driver's ICD, whose library (libGLX_nvidia.so.0) the container toolkit
# mounts with the graphics capability (compose) or the CDI spec; neither
# always brings this json.
# NVIDIA's Vulkan ICD needs libX11 and libXext, and dlopens glvnd's
# libEGL.so.1, which finds libEGL_nvidia.so.0 (mounted with the driver)
# through this vendor file; without them it offers no vkCreateInstance.
COPY nvidia_icd.json /usr/share/vulkan/icd.d/nvidia_icd.json
COPY 10_nvidia.json /usr/share/glvnd/egl_vendor.d/10_nvidia.json
USER 10001
# /tmp is a tmpfs (compose): the only place it can write. Models are read
# from the models folder, mounted read-only at /models.
# WGPU_BACKEND: Vulkan only, so a missing driver fails the letter call rather
# than drawing on some other adapter.
ENV HOME=/tmp KOHARU_TORCH=/opt/koharu/site/torch KOHARU_MODELS=/models/lyrica/huggingface \
    HF_HUB_OFFLINE=1 HF_HUB_DISABLE_IMPLICIT_TOKEN=1 WGPU_BACKEND=vulkan \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics
ENTRYPOINT ["/usr/local/bin/koharu-headless"]
