#!/bin/sh
# Writes requirements.txt: the packages of Strata's Python server, pinned with
# their hashes, for Python 3.12 on x86-64 Linux.
set -eu
cd "$(dirname "$0")"
uv pip compile requirements.in --python-version 3.12 --python-platform x86_64-manylinux_2_28 \
  --generate-hashes --no-header --no-annotate -o requirements.txt
