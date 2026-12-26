# Strata's engine for Muse Glimmer 1.5 30B on a V100 or an unlocked CMP
# 100-210 (compose.strata.yaml; docs/briefs/strata-engine.md). Strata v0.2.38
# with the V100 kernels of Abdelhayali/strata-v100 and checkpoint.patch, which
# keeps a long conversation from being read again; all three are MIT, and their
# licences are in the image. Built for compute capability 7.0 alone.
# host/vllm/supervisor.py, mounted beside it, runs one server per model.
ARG DEVEL=nvidia/cuda:12.9.1-devel-ubuntu24.04@sha256:020bc241a628776338f4d4053fed4c38f6f7f3d7eb5919fecb8de313bb8ba47c
ARG RUNTIME=nvidia/cuda:12.9.1-runtime-ubuntu24.04@sha256:1287141d283b8f06f45681b56a48a85791398c615888b1f96bfb9fc981392d98

FROM ${DEVEL} AS build
# v0.2.38, and the commit of strata-v100 whose patch is made for it.
ARG STRATA_COMMIT=91eb3c22e7e3986030e2304a5d6c77d7672c3494
ARG V100_COMMIT=5e30172adbca721b9226221dc34b5b2d1aff5bf2
ARG V100_SHA256=3c346e0ca6f9fa0998e3977453fd6bb45c9277c578535b353c5ea36c4f737925
# As install.sh passes it; nothing but 70-real has been built or run.
ARG CUDA_ARCHS=70-real
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates cmake curl git python3-venv && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git init -q && git remote add origin https://github.com/Niko1221/Strata && \
    git fetch -q --depth 1 origin "$STRATA_COMMIT" && git checkout -q FETCH_HEAD
COPY checkpoint.patch /patches/
RUN fork=https://raw.githubusercontent.com/Abdelhayali/strata-v100/$V100_COMMIT && \
    curl -fsSL -o /patches/v100.patch "$fork/muse/patches/strata-0.2.38-v100-muse.patch" && \
    echo "$V100_SHA256  /patches/v100.patch" | sha256sum -c - && \
    curl -fsSL -o /patches/LICENSE.strata-v100 "$fork/LICENSE-Strata.txt" && \
    echo "949b9b0aada7476006469e58ee4ffb0e0f68c2d9137e90a356757b61a09d37f0  /patches/LICENSE.strata-v100" | sha256sum -c - && \
    git apply /patches/v100.patch && git apply /patches/checkpoint.patch
# The rule that picks what of a conversation is kept, before the long build.
RUN g++ -std=c++20 -Wall -Wextra -o /tmp/checkpoint-test engine/src/glimmer/tests/glimmer_checkpoint_test.cpp && /tmp/checkpoint-test
RUN test -n "$CUDA_ARCHS" && \
    cmake -S engine/src/glimmer -B /build -DCMAKE_BUILD_TYPE=Release -DSTRATA_ENABLE_CUDA=ON -DGLIMMER_VOLTA_TEST=ON \
      -DCMAKE_CUDA_ARCHITECTURES="$CUDA_ARCHS" && \
    cmake --build /build --target strata-glimmer -j"$(nproc)"
# Strata's own pins, with hashes (lock.sh).
COPY requirements.txt /tmp/requirements.txt
RUN python3 -m venv /opt/strata/venv && \
    /opt/strata/venv/bin/pip install --no-cache-dir --require-hashes --no-deps -r /tmp/requirements.txt
RUN mkdir -p /opt/strata/licenses && cp -r notices LICENSE /opt/strata/licenses/ && \
    cp /patches/LICENSE.strata-v100 /opt/strata/licenses/ && \
    cp -r terminal /opt/strata/terminal && install -m 755 /build/strata-glimmer /opt/strata/strata-glimmer

FROM ${RUNTIME}
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*
COPY --from=build /opt/strata /opt/strata
# It runs as the user that downloads the models (fetch, 10001), so it can read
# them however the models folder's lyrica/ is set; /status becomes the volume's.
RUN install -d -o 10001 -g 10001 /status
USER 10001:10001
WORKDIR /opt/strata/terminal
ENTRYPOINT ["/opt/strata/venv/bin/python", "/lyrica/supervisor.py"]
