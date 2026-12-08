#!/bin/sh
# Writes requirements.txt: PyTorch 2.15.0's CUDA 13.2 wheel and the NVIDIA
# wheels it needs, pinned with their hashes, for x86-64 Linux. Only their
# libraries are used; Python itself isn't in the running image.
set -eu
cd "$(dirname "$0")"
uv pip compile requirements.in \
  --python-version 3.12 --python-platform x86_64-manylinux_2_28 \
  --index-url https://pypi.org/simple --extra-index-url https://download.pytorch.org/whl/cu132 \
  --index-strategy unsafe-best-match \
  --emit-index-url --generate-hashes --no-header --no-annotate -o requirements.txt
