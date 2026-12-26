# The images CI builds (.github/workflows/prebuilt-images.yml) and install.sh
# pulls, building them here only when a pull can't be had: the CMP 100-210's
# own (llamacpp/, sdcpp/, whispercpp/), Strata (strata/), ComfyUI on CUDA (comfyui/), the Kokoro
# speech server's two CUDA flavours (speech/ as speech-cuda and
# speech-cuda-volta), the Qwen3-TTS one's two (speech-qwen/ as
# speech-qwen-cu126 and speech-qwen-cu130) and Headless Koharu (koharu/). Sourced by both, so they agree on where the images are, what they're built for and
# what they're tagged.

# The registry and namespace: the one line to change for another registry,
# such as a Forgejo instance's.
PREBUILT_REGISTRY=${LYRICA_HOST_REGISTRY:-ghcr.io/xlc2022}

# The CUDA capabilities each published image is built for. llama.cpp and
# whisper-server run on any GPU of the host, so their list covers the cards a
# CMP is likely to sit beside; sd-server runs on the CMP alone. ComfyUI and
# Kokoro have no list: built here, they would hold the same packages.
prebuilt_archs() {
  case $1 in
    llamacpp) echo "70-real;75-real;80-real;86-real;89-real;120-real" ;;
    sdcpp|strata) echo "70-real" ;;
    whispercpp) echo "70-real;75-real;80-real;86-real;89-real;120-real" ;;
    # The cards PyTorch 2.14's wheels run on: CUDA 12.6's still have Volta;
    # CUDA 13's start at Turing and add Blackwell.
    speech-qwen-cu126) echo "50-real;52-real;60-real;61-real;70-real;75-real;80-real;86-real;87-real;89-real;90-real" ;;
    speech-qwen-cu130) echo "75-real;80-real;86-real;87-real;89-real;90-real;100-real;103-real;110-real;120-real;121-real" ;;
    # PyTorch 2.15's CUDA 13.2 libtorch, which Headless Koharu runs on, likewise.
    koharu) echo "75-real;80-real;86-real;87-real;89-real;90-real;100-real;103-real;110-real;120-real;121-real" ;;
  esac
}

# The architectures in image $1 that match the GPU capabilities in $2
# (space-separated, like "7.0 8.6"). No matches is a successful empty result.
prebuilt_matching_archs() {
  local have cap arch matching=
  have=$(prebuilt_archs "$1") || return
  for cap in $2; do
    arch="${cap/./}-real"
    if [[ ";$have;" == *";$arch;"* ]]; then matching+="${matching:+;}$arch"; fi
  done
  printf '%s\n' "$matching"
}

# An image's build folder and its FLAVOUR build argument: a speech server's flavours share one folder.
prebuilt_dir() { case $1 in speech-qwen-*) echo speech-qwen ;; speech-*) echo speech ;; *) echo "$1" ;; esac; }
prebuilt_flavour() { case $1 in speech-qwen-*) echo "${1#speech-qwen-}" ;; speech-*) echo "${1#speech-}" ;; esac; }

# An image's tag: a hash of its build context (the Dockerfile, which pins its
# base images and source commit, and the files beside it) and the
# capabilities it's built for (for a Qwen3-TTS flavour, which flavour). Run
# from host/.
prebuilt_tag() {
  {
    (cd "$(prebuilt_dir "$1")" && find . -type f | LC_ALL=C sort | while IFS= read -r f; do printf '%s %s\n' "$f" "$(sha256sum <"$f" | cut -d' ' -f1)"; done)
    prebuilt_archs "$1"
  } | sha256sum | cut -c1-16
}

prebuilt_image() { echo "$PREBUILT_REGISTRY/lyrica-host-$1:$(prebuilt_tag "$1")"; }

# Sets PREBUILT to the published image of $1 when it covers CUDA $2 and, if
# $3 is 1, it pulls and carries its own tag as its content label; else to
# nothing, saying why it will be built here instead. A pulled image is named
# by its digest, so every later start runs exactly the image checked here
# even if the tag is pushed again. When the registry can't be reached, an
# image pulled before passes the same checks. Without a pull (--no-start: CI, on hosts
# with no CMP, and Lyrica's model-host skill before its install step) it
# stays the unchecked tag, which the next run without --no-start pulls and
# checks, or builds.
prebuilt_pick() {
  PREBUILT=$(prebuilt_image "$1")
  local why= pulled=pulled repo=${PREBUILT%:*} label digest
  if ! prebuilt_covers "$1" "$2"; then why="the published image isn't built for CUDA $2"
  elif [[ $3 != 1 ]]; then return
  else
    # A pull is quiet and can take many minutes: say so first, so the install doesn't look stuck.
    echo "$(prebuilt_for "$1"): pulling $PREBUILT, which can take a while."
    docker pull -q "$PREBUILT" >/dev/null 2>&1 || pulled=
    label=$(docker image inspect -f '{{index .Config.Labels "org.lyrica.content"}}' "$PREBUILT" 2>/dev/null) || label=
    digest=$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$PREBUILT" 2>/dev/null | grep -m1 "^$repo@") || digest=
    if [[ $label == "${PREBUILT##*:}" && -n $digest ]]; then
      if [[ -n $pulled ]]; then echo "$(prebuilt_for "$1"): pulled $digest."
      else echo "$(prebuilt_for "$1"): $PREBUILT couldn't be pulled, so the copy already here is used."
      fi
      PREBUILT=$digest
      return
    fi
    if [[ -z $pulled ]]; then why="$PREBUILT couldn't be pulled"
    elif [[ $label != "${PREBUILT##*:}" ]]; then why="$PREBUILT doesn't carry its own tag as its content label"
    else why="the pulled image has no digest from $repo"
    fi
  fi
  echo "$(prebuilt_for "$1"): building $1 here from source, which takes a while the first time: $why."
  PREBUILT=
}

# What an image is for, to begin its messages.
prebuilt_for() {
  case $1 in
    speech-qwen-*) echo "Qwen3-TTS voices" ;;
    koharu) echo "Headless Koharu" ;;
    comfyui) echo "ComfyUI" ;;
    strata) echo "Strata" ;;
    speech-*) echo "Kokoro voices" ;;
    *) echo "CMP 100-210" ;;
  esac
}

# The Qwen3-TTS speech image for a host's NVIDIA cards, $1 their compute
# capabilities like "7.0 8.6": cu130 when one is Blackwell (10.0 or newer),
# unless a CMP's Volta (7.0) is there too, which only cu126 runs; then
# Blackwell can't run Qwen3-TTS voices, as it can't run Kokoro's Volta build.
qwen_flavour() {
  local cap blackwell= volta=
  for cap in $1; do
    [[ ${cap%%.*} -ge 10 ]] && blackwell=1
    [[ $cap == 7.0 ]] && volta=1
  done
  if [[ -n $blackwell && -z $volta ]]; then echo cu130; else echo cu126; fi
}

# Whether every capability in a list like "61-real;70-real" is in the image's.
prebuilt_covers() {
  local have=";$(prebuilt_archs "$1");" a want
  IFS=';' read -ra want <<<"$2"
  for a in "${want[@]}"; do [[ $have == *";$a;"* ]] || return 1; done
}

# The image GPUs (COMFY_GPU) on a host with a CMP 100-210: $1 is .env's
# COMFY_GPU (empty on a first install), $2 the CMPs' indices and $3 the other
# NVIDIA cards', each space-separated. ComfyUI can't run on a CMP, and
# stable-diffusion.cpp makes images on one GPU only, creating but never
# editing, so beside another card the images go there: on a first install
# the first other card; a list naming both drops its CMPs. A list of CMPs
# alone stays, and sd.cpp makes the images on the first. Prints the list.
image_gpus() {
  local g kept=() dropped=() others
  read -ra others <<<"$3"
  if [[ ${#others[@]} -eq 0 ]]; then echo "${1:-0}"; return; fi
  if [[ -z $1 ]]; then
    echo "CMP 100-210 beside another card: images on GPU ${others[0]} with ComfyUI." >&2
    echo "${others[0]}"; return
  fi
  for g in ${1//,/ }; do
    if [[ " $2 " == *" $g "* ]]; then dropped+=("$g"); else kept+=("$g"); fi
  done
  if [[ ${#kept[@]} -eq 0 ]]; then
    echo "Images on the CMP 100-210 (GPU $1) with stable-diffusion.cpp, which creates but doesn't edit; COMFY_GPU=${others[0]} in host/.env puts them on GPU ${others[0]} with ComfyUI." >&2
    echo "$1"; return
  fi
  [[ ${#dropped[@]} -eq 0 ]] || echo "COMFY_GPU leaves out GPU ${dropped[*]}: ComfyUI can't run on a CMP 100-210." >&2
  (IFS=,; echo "${kept[*]}")
}

# Whether every NVIDIA card is a CMP 100-210: $1 is nvidia-smi's
# "index, pci.device_id" lines. vLLM can't run on one, so such a host
# doesn't offer it (engines.sh). No lines (nvidia-smi failed) isn't.
cmp_only() {
  [[ -n $1 ]] && ! grep -qviE ',[[:space:]]*0x(1df4|1d84)10de$' <<<"$1"
}
