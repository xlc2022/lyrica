#!/usr/bin/env bash
# Installs or upgrades the Lyrica model host on this machine.
# Run it again at any time (after `git pull`, or to change a setting): it keeps
# .env's values as defaults, rebuilds and restarts the stack in place.
set -euo pipefail
cd "$(dirname "$0")"

usage() {
  cat <<'EOF'
Usage: host/install.sh [options]
  --name NAME          This host's name, shown in Lyrica (default: lyrica-<hostname>)
  --lan ADDRESS        The LAN address to publish host-api on (default: detected)
  --no-lan             Don't publish on the LAN (Tailscale only)
  --models DIR         The models folder (default: /srv/models)
  --models-extra NAME=DIR
                       An extra models folder on another drive, read with the
                       models folder as one (repeat for more, at most 8; the
                       name is a label, DIR alone names it by its last part).
                       --models-extra '' removes them all
  --vendor nvidia|amd  The GPU vendor (default: detected)
  --amd-backend rocm|vulkan
                       AMD only: ROCm (llama.cpp, vLLM and images) or Vulkan
                       (llama.cpp only, for GPUs ROCm doesn't support, such as
                       Vega or the Radeon 780M). Default: ROCm if it supports
                       every GPU, else Vulkan
  --hsa-override VER   AMD with ROCm only: run the GPU as a close one ROCm
                       supports, e.g. 11.0.0 for a 780M. "none" to clear
  --tailscale NAME     Also join the tailnet as device NAME (asks for an auth key)
  --no-tailscale       Leave the tailnet
  --tailscale-ssh      With --tailscale: the tailnet device also forwards port
                       22 to this machine's sshd, for a machine with no
                       Tailscale of its own. Kept until --no-tailscale-ssh
  --no-gpu             No GPU and no model servers: host-api alone (for testing)
  --cmp-unlock         CMP 100-210 only: install its unlock (cmp-unlock.sh)
                       without asking
  --engines LIST       The engines besides llama.cpp, by ID with commas between
                       (engines.conf lists them): comfyui, vllm, whispercpp,
                       kokoro, qwen-tts, koharu, maya, strata. '' is none.
                       Kept until changed. Default on a new host: comfyui. maya builds its
                       image here, which takes 20 to 40 minutes the first time
  --no-gpu-p2p         No direct transfers between GPUs for a model split
                       across them (vLLM), where they hang, as with
                       the IOMMU translating; slower. Kept until --gpu-p2p
  --yes                Don't ask questions; use defaults and flags
  --no-start           Write .env only
  --prepare            Write .env and download or build the engines' images, only
                       if the disk has room for the new ones (the updater's)
  --uninstall          Remove the host from this machine (asks first)
  --delete-downloads   With --uninstall: also delete the models folder's
                       lyrica/ downloads (asked otherwise; kept with --yes)
EOF
}

say() { printf '%s\n' "$*"; }
fail() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }
ask() { # ask VAR "question" default
  local answer
  if [[ $YES == 1 ]]; then printf -v "$1" '%s' "$3"; return; fi
  read -r -p "$2 [$3]: " answer
  printf -v "$1" '%s' "${answer:-$3}"
}

# Defaults from an existing .env, so running again keeps the settings.
env_value() { [[ -f .env ]] && sed -n "s/^$1=//p" .env | tail -n 1 || true; }
NAME=$(env_value HOST_NAME)
LAN=$(env_value LAN_ADDRESS)
EDGE_SUBNET=$(env_value EDGE_SUBNET)
HOST_API_IP=$(env_value HOST_API_IP)
INTERNAL_BRIDGES=$(env_value INTERNAL_BRIDGES)
LAN_GIVEN=0
MODELS=$(env_value MODELS_DIR)
EXTRA=$(env_value MODELS_EXTRA) EXTRA_GIVEN=0
# The list before this run: a folder already on it gets no new marker (below).
OLD_EXTRA=$EXTRA
VENDOR=$(env_value GPU_VENDOR)
AMD_BACKEND=$(env_value GPU_BACKEND)
HSA_OVERRIDE=$(env_value HSA_OVERRIDE_GFX_VERSION)
AMD_FLAGS=0 APU_ONLY=0 DISCRETE_SUPPORTED=0
NVIDIA_CDI=0 NO_CUDA_COMPAT=0
# The NVIDIA images are built on CUDA 12.8 (llamacpp/Dockerfile), which a driver runs natively from branch 570.
CUDA_DRIVER=570
COMFY_GPU=$(env_value COMFY_GPU)
TS_HOSTNAME=$(env_value TS_HOSTNAME)
TS_AUTHKEY=$(env_value TS_AUTHKEY)
TS_SSH=$(env_value TS_SSH)
ENGINES= ENGINES_GIVEN=0
# What of the engines ran before this run, and what was chosen; whether the choice waits for the dashboard.
OLD_ACTIVE=$(env_value COMPOSE_PROFILES) OLD_WANTED=$(env_value ENGINES) ENGINES_ASK=$(env_value ENGINES_ASK)
HAD_ENV=0; [[ -f .env ]] && HAD_ENV=1
P2P_OFF=$(env_value NCCL_P2P_DISABLE)
WANT_LAN=1
[[ -f .env && -z $LAN ]] && WANT_LAN=0
YES=0 START=1 PREPARE=0 CHECK_GPU=1 CMP=0 CMP_UNLOCK=0 UNINSTALL=0 DELETE_DOWNLOADS=0

while [[ $# -gt 0 ]]; do
  case $1 in
    --name) NAME=$2; shift ;;
    --lan) LAN=$2; WANT_LAN=1; LAN_GIVEN=1; shift ;;
    --no-lan) WANT_LAN=0; LAN= ;;
    --models) MODELS=$2; shift ;;
    --models-extra) [[ $EXTRA_GIVEN == 1 ]] || EXTRA=; EXTRA_GIVEN=1; [[ -z $2 ]] || EXTRA+=${EXTRA:+:}$2; shift ;;
    --vendor) VENDOR=$2; shift ;;
    --amd-backend) AMD_BACKEND=$2; AMD_FLAGS=1; shift ;;
    --hsa-override) HSA_OVERRIDE=$2; AMD_FLAGS=1; [[ $HSA_OVERRIDE == none ]] && HSA_OVERRIDE=; shift ;;
    --tailscale) TS_HOSTNAME=$2; shift ;;
    --no-tailscale) TS_HOSTNAME= TS_AUTHKEY= ;;
    --tailscale-ssh) TS_SSH=1 ;;
    --no-tailscale-ssh) TS_SSH= ;;
    --no-gpu) CHECK_GPU=0; VENDOR=none ;;
    --cmp-unlock) CMP_UNLOCK=1 ;;
    --engines) ENGINES=$2 ENGINES_GIVEN=1; shift ;;
    --no-gpu-p2p) P2P_OFF=1 ;;
    --gpu-p2p) P2P_OFF= ;;
    --yes) YES=1 ;;
    --no-start) START=0 ;;
    --prepare) PREPARE=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --delete-downloads) DELETE_DOWNLOADS=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done

[[ $(uname -s) == Linux ]] || fail "the model host runs on Linux only."

# The container engine: Docker, with its iptables firewall backend.
if docker compose version >/dev/null 2>&1; then COMPOSE=(docker compose)
elif podman compose version >/dev/null 2>&1; then
  fail "Podman isn't supported yet: host-api's egress rules need Docker's DOCKER-USER chain. Install Docker with the compose plugin."
else fail "install Docker (with the compose plugin) first."
fi
# Every check below asks the daemon: one that can't be reached would read as a missing feature.
docker info >/dev/null 2>&1 ||
  fail "this account can't reach Docker's daemon. Start Docker, or run this as root or a docker group member (a group just added needs a new login: sg docker -c './install.sh …')."

# Removes what this script and the updater installed: the stack's containers,
# volumes (with the host's key, so every pairing ends), network and images, the
# egress rules, the units and the updater's files. Images go by ID without
# --force, so one another container uses stays; nothing is pruned, since the
# machine's Docker may hold other programs' images and build cache. The
# models folder's own files stay; its lyrica/ downloads go only when asked.
uninstall() {
  local SUDO=() project=lyrica-host dir=$PWD images ids answer
  [[ $(id -u) == 0 ]] || SUDO=(sudo)
  # The folder the host runs from: an update's tree once updates have run.
  if [[ -f /var/lib/lyrica-host-update/current ]]; then
    dir=$(sudo_cat /var/lib/lyrica-host-update/current)
    [[ -f $dir/.env ]] || dir=$PWD
  fi
  local models
  models=$(sed -n 's/^MODELS_DIR=//p' "$dir/.env" 2>/dev/null | tail -n 1) || true # no .env in a fresh clone
  say "This removes the Lyrica model host from this machine: its containers, its"
  say "data (the host's key, so every paired Lyrica loses it), its images, its"
  say "firewall rules, units and updater. Docker's build cache and other programs'"
  say "images stay.${models:+ The models in $models stay unless you choose to delete its lyrica/ downloads.}"
  if [[ $YES == 0 ]]; then
    read -r -p "Remove the model host? [y/N]: " answer
    [[ $answer == [yY]* ]] || { say "Nothing removed."; exit 0; }
  fi

  # Images: every image the stack's containers use, and every one its
  # configuration names (a service that hasn't run yet has no container).
  ids=$(docker ps -aq --filter "label=com.docker.compose.project=$project")
  images=$( { [[ -n $ids ]] && docker inspect -f '{{.Image}}' $ids 2>/dev/null
    [[ -f $dir/.env ]] && (cd "$dir" && "${COMPOSE[@]}" config --images 2>/dev/null); } | sort -u) || true
  [[ -n $ids ]] && docker rm -f $ids >/dev/null
  ids=$(docker volume ls -q --filter "label=com.docker.compose.project=$project")
  [[ -n $ids ]] && docker volume rm $ids >/dev/null
  ids=$(docker network ls -q --filter "label=com.docker.compose.project=$project")
  [[ -n $ids ]] && docker network rm $ids >/dev/null
  local kept=0 image
  for image in $images; do docker image rm "$image" >/dev/null 2>&1 || kept=$((kept + 1)); done
  say "Removed the containers, volumes, network and images."
  [[ $kept == 0 ]] || say "  $kept image(s) stayed: another container uses them, or they were already gone."

  # remove needs no address, but egress.sh wants one when .env has none.
  "${SUDO[@]}" ./egress.sh remove none
  if [[ -e /etc/NIXOS ]]; then
    say "On NixOS, remove services.lyrica-host (with its updates, gpuUnlock and cmpUnlock) from this machine's configuration and rebuild: the module owns the units and the updater."
  elif [[ -d /run/systemd/system ]]; then
    local unit
    for unit in lyrica-host-update.path lyrica-host-update.service lyrica-host-lan.timer lyrica-host-lan.service lyrica-host-egress.service; do
      "${SUDO[@]}" systemctl disable --now "$unit" >/dev/null 2>&1 || true
      "${SUDO[@]}" rm -f "/etc/systemd/system/$unit"
    done
    "${SUDO[@]}" systemctl daemon-reload
  fi
  "${SUDO[@]}" rm -rf /usr/local/sbin/lyrica-host-update /etc/lyrica-host /var/lib/lyrica-host-update /opt/lyrica-host
  rm -f .env .tailscale-joined
  say "Removed the egress rules, units, updater, deploy key and release trees."

  if [[ -n $models && -d $models/lyrica ]]; then
    if [[ $DELETE_DOWNLOADS == 0 && $YES == 0 ]]; then
      read -r -p "Delete the downloads in $models/lyrica ($(du -sh "$models/lyrica" 2>/dev/null | cut -f1))? [y/N]: " answer
      [[ $answer == [yY]* ]] && DELETE_DOWNLOADS=1
    fi
    if [[ $DELETE_DOWNLOADS == 1 ]]; then
      "${SUDO[@]}" rm -rf "${models:?}/lyrica"
      say "Deleted $models/lyrica."
    else
      say "Kept $models/lyrica."
    fi
  fi
  if [[ -f /etc/default/grub.d/lyrica-gpu-unlock.cfg ]]; then
    say "gpu-unlock is still installed: host/gpu-unlock.sh --remove, then reboot."
  fi
  if [[ -e /etc/systemd/system/cmp100-unlock.service.d/lyrica.conf ]]; then
    say "cmp100-unlock is still installed: host/cmp-unlock.sh --remove, then reboot."
  fi
  say "In Lyrica, remove the host under Models, Hosts and endpoints. This checkout stays; delete it if you like."
  exit 0
}
sudo_cat() { if [[ -r $1 ]]; then cat "$1"; else sudo cat "$1"; fi; }
[[ $UNINSTALL == 1 ]] && uninstall

# The gfx targets the llama.cpp ROCm image is built for (its
# .devops/rocm.Dockerfile at the pinned build). vLLM's and ComfyUI's ROCm
# images cover no more than these.
ROCM_TARGETS=" gfx908 gfx90a gfx942 gfx1030 gfx1100 gfx1101 gfx1102 gfx1150 gfx1151 gfx1200 gfx1201 "
# Integrated GPUs (as in host/src/gpus.ts). With a discrete GPU beside them,
# host-api leaves them out by default, so they don't decide ROCm or Vulkan.
APU_TARGETS=" gfx902 gfx909 gfx90c gfx1033 gfx1035 gfx1036 gfx1037 gfx1103 gfx1150 gfx1151 gfx1152 gfx1153 "

# Each AMD GPU's gfx target, from the KFD topology (gfx_target_version 110003 is gfx1103).
amd_targets() {
  local f v
  for f in /sys/class/kfd/kfd/topology/nodes/*/properties; do
    v=$(awk '$1 == "gfx_target_version" { print $2 }' "$f" 2>/dev/null)
    [[ -n $v && $v != 0 ]] || continue
    printf 'gfx%d%x%x\n' $((v / 10000)) $((v / 100 % 100)) $((v % 100))
  done
}

# ROCm or Vulkan: ROCm when it supports every GPU (or an override is set),
# else Vulkan, which runs llama.cpp on any of them.
choose_amd_backend() {
  local targets unsupported=() t discrete=0
  targets=$(amd_targets)
  for t in $targets; do
    [[ $APU_TARGETS == *" $t "* ]] && continue
    discrete=1
    [[ $ROCM_TARGETS == *" $t "* ]] && DISCRETE_SUPPORTED=1
  done
  [[ -n $targets && $discrete == 0 ]] && APU_ONLY=1
  for t in $targets; do
    [[ $ROCM_TARGETS == *" $t "* ]] && continue
    [[ $discrete == 1 && $APU_TARGETS == *" $t "* ]] && { say "The integrated $t is left out by default (it can be included on the dashboard)."; continue; }
    unsupported+=("$t")
  done
  [[ -n $targets ]] && say "AMD GPUs: $(paste -sd, - <<<"$targets")"
  if [[ -z $AMD_BACKEND ]]; then
    if [[ ! -e /dev/kfd ]]; then AMD_BACKEND=vulkan; say "No /dev/kfd (no ROCm kernel support): using Vulkan."
    elif [[ ${#unsupported[@]} -eq 0 || -n $HSA_OVERRIDE ]]; then AMD_BACKEND=rocm
    else
      AMD_BACKEND=vulkan
      say "ROCm doesn't support ${unsupported[*]}: using Vulkan, which serves llama.cpp models only (no vLLM, no images)."
      [[ " ${unsupported[*]} " == *" gfx1103 "* ]] && say "  A 780M (gfx1103) may run ROCm as gfx1100: install.sh --amd-backend rocm --hsa-override 11.0.0"
      [[ ${#unsupported[@]} -lt $(wc -w <<<"$targets") ]] && say "  For ROCm on the supported GPUs only: install.sh --amd-backend rocm, then leave the others out on the dashboard."
    fi
  fi
  case $AMD_BACKEND in
    rocm) [[ -e /dev/kfd ]] || fail "ROCm needs /dev/kfd: install the amdgpu driver with ROCm support, or use --amd-backend vulkan." ;;
    vulkan) [[ -z $HSA_OVERRIDE ]] || { say "--hsa-override is for ROCm; ignoring it with Vulkan."; HSA_OVERRIDE=; } ;;
    *) fail "--amd-backend must be rocm or vulkan." ;;
  esac
  [[ -z $HSA_OVERRIDE || $HSA_OVERRIDE =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "--hsa-override looks like 11.0.0."
  [[ -n $HSA_OVERRIDE && $DISCRETE_SUPPORTED == 1 ]] &&
    say "Warning: the override applies to every GPU, including the discrete GPU ROCm already supports, which it may break. Leave it unset unless every GPU needs it."
  say "AMD backend: $AMD_BACKEND${HSA_OVERRIDE:+ (HSA_OVERRIDE_GFX_VERSION=$HSA_OVERRIDE)}"
}

# An update keeps a host with no GPU (--no-gpu) as it is.
[[ -n ${LYRICA_HOST_UPDATING:-} && $VENDOR == none ]] && CHECK_GPU=0

# On an older 12.x driver the container toolkit puts CUDA's forward-compat library ahead of the
# driver's, and it runs only on datacenter cards: on a GeForce or a CMP 100-210 every CUDA call in
# the containers fails while nvidia-smi works. CUDA 12 runs the images on the driver's own library,
# so such a host gets the GPU through CDI, with the toolkit's enable-cuda-compat hook left out
# (the spec is written as root, below).
driver_cuda() { # the images' CUDA, and the driver branch that runs it natively
  [[ ! -e /etc/NIXOS && $NO_CUDA_COMPAT == 0 && ${DRIVER%%.*} -ge 525 && ${DRIVER%%.*} -lt $2 ]] || return 0
  command -v nvidia-ctk >/dev/null || fail "driver $DRIVER needs nvidia-container-toolkit's nvidia-ctk, to give the containers the driver's own CUDA library."
  [[ $(docker info --format '{{json .CDISpecDirs}}' 2>/dev/null) == \[*\"* ]] ||
    fail "driver $DRIVER needs Docker's CDI support, which this Docker lacks or has turned off. Docker 28 or later has it on."
  NVIDIA_CDI=1 NO_CUDA_COMPAT=1
  say "Driver $DRIVER is older than $1: the containers use its own CUDA library, through CDI."
}

# The GPU, its driver, and the container engine's GPU support.
if [[ $CHECK_GPU == 1 ]]; then
  if [[ -z $VENDOR || $VENDOR == none ]]; then
    if command -v nvidia-smi >/dev/null; then VENDOR=nvidia
    elif [[ -e /dev/kfd ]] || lsmod | grep '^amdgpu' >/dev/null; then VENDOR=amd
    else fail "no NVIDIA or AMD GPU found (no nvidia-smi, no amdgpu driver). Install the GPU driver first."
    fi
  fi
  case $VENDOR in
    nvidia)
      nvidia-smi -L >/dev/null 2>&1 || fail "nvidia-smi can't talk to the driver. Install or fix the NVIDIA driver."
      # Docker's nvidia runtime, or else the toolkit's CDI devices (NixOS).
      if ! docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q nvidia; then
        compgen -G '/etc/cdi/nvidia*' >/dev/null || compgen -G '/var/run/cdi/nvidia*' >/dev/null ||
          fail "Docker has no NVIDIA support. Install nvidia-container-toolkit and run: sudo nvidia-ctk runtime configure --runtime=docker && sudo systemctl restart docker"
        NVIDIA_CDI=1
      fi
      DRIVER=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -n 1)
      driver_cuda "the images' CUDA 12.8" $CUDA_DRIVER
      say "GPUs: $(nvidia-smi --query-gpu=name --format=csv,noheader | paste -sd, -)" ;;
    amd)
      compgen -G '/dev/dri/renderD*' >/dev/null || fail "no /dev/dri/renderD*: install the amdgpu driver."
      lsmod | grep '^amdgpu' >/dev/null || fail "the amdgpu kernel module isn't loaded."
      choose_amd_backend ;;
    *) fail "--vendor must be nvidia or amd." ;;
  esac
fi

# Settings.
[[ -n $NAME ]] || NAME="lyrica-$(hostname -s | tr '[:upper:]' '[:lower:]')"
ask NAME "Host name" "$NAME"
[[ $NAME =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || fail "the name must be lower-case letters, digits and dashes."

# A private, ULA or CGNAT (tailnet) address: what "the LAN" can mean.
private() {
  [[ $1 =~ ^10\. || $1 =~ ^192\.168\. || $1 =~ ^172\.(1[6-9]|2[0-9]|3[01])\. || $1 =~ ^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\. || ${1,,} =~ ^f[cd][0-9a-f]{2}: ]]
}

if [[ $WANT_LAN == 1 ]]; then
  # The saved address is gone (DHCP gave another, or the machine moved): detect it again.
  if [[ -n $LAN && $LAN_GIVEN == 0 ]] && ! ip -o addr show 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | grep -qxF "$LAN"; then
    say "$LAN is no longer an address of this machine: detecting its LAN address again."
    LAN=
  fi
  if [[ -z $LAN ]]; then
    LAN=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}')
    # Docker's published ports skip the firewall, so a guess must be private.
    private "${LAN:-}" || LAN=
  fi
  ask LAN "LAN address to publish host-api on" "${LAN:-}"
  [[ $LAN_GIVEN == 1 || $YES == 0 ]] || private "$LAN" || fail "$LAN isn't a private address. Give it with --lan if you mean it."
  [[ -n $LAN && $LAN != 0.0.0.0 && $LAN != "::" ]] || fail "give a LAN address (--lan), never every interface."
  [[ $LAN =~ ^127\. ]] && fail "a loopback address isn't a LAN address. The dashboard is always on 127.0.0.1:7236."
  # grep -q stops reading early; under pipefail the writer's SIGPIPE would fail the check on a busy machine.
  ip -o addr show 2>/dev/null | grep -w "inet ${LAN}" >/dev/null || ip -o addr show 2>/dev/null | grep "inet6 ${LAN}/" >/dev/null ||
    fail "$LAN isn't an address of this machine."
fi
# Its interface, so lan.sh follows a new DHCP address on the same network.
LAN_INTERFACE=
[[ $WANT_LAN == 1 ]] && LAN_INTERFACE=$(ip -o addr show 2>/dev/null | awk -v a="$LAN" '{split($4, p, "/"); if (p[1] == a) {print $2; exit}}')

[[ -n $MODELS ]] || MODELS=/srv/models
ask MODELS "Models folder" "$MODELS"
[[ -d $MODELS ]] || fail "$MODELS doesn't exist. Create it, or give another with --models."
MODELS=$(cd "$MODELS" && pwd -P)
[[ ! -L $MODELS/lyrica && ( ! -e $MODELS/lyrica || -d $MODELS/lyrica ) ]] || fail "$MODELS/lyrica must be a folder, not a link or a file."

# The extra models folders (docs/briefs/models-folders.md): name=path, in order,
# each mounted at /models-extra/<n> and read with the models folder as one.
inside() { [[ $1 == "$2" || $1 == "${2%/}"/* ]]; } # path, folder
# On NixOS the module's extraModelsDirs sets them (nix/host-module.nix).
SET_BY=
if [[ -f /etc/lyrica-host-folders ]]; then
  nix_extra=$(tr -d '\n' </etc/lyrica-host-folders)
  [[ $EXTRA_GIVEN == 0 ]] || say "services.lyrica-host.extraModelsDirs sets the extra models folders here: --models-extra is left out."
  EXTRA=$nix_extra SET_BY=nixos
fi
EXTRA_DIRS=() EXTRA_NAMES=() checked=
IFS=: read -r -a entries <<<"$EXTRA"
(( ${#entries[@]} <= 8 )) || fail "at most 8 extra models folders."
for entry in "${entries[@]}"; do
  [[ -n $entry ]] || continue
  if [[ $entry == *=* ]]; then name=${entry%%=*} dir=${entry#*=}
  else dir=$entry name=$(basename "$entry" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9_\n-' '-' | sed 's/^-*//' | cut -c1-32)
  fi
  [[ $name =~ ^[a-z0-9][a-z0-9_-]{0,31}$ ]] || fail "\"$name\" isn't a folder name: 1 to 32 of a-z, 0-9, - and _, starting with a letter or digit."
  [[ $name != main ]] || fail "\"main\" is the models folder's own name: give $dir another."
  [[ $dir == /* && -d $dir ]] || fail "$dir doesn't exist. Create it, or mount its drive."
  dir=$(cd "$dir" && pwd -P)
  [[ $dir != *[:\$\#\"\'\\]* && $dir != *[[:cntrl:]]* ]] || fail "$dir has a character .env and compose files can't hold (: \$ # \" ' or \\)."
  [[ ! -L $dir/lyrica && ( ! -e $dir/lyrica || -d $dir/lyrica ) ]] || fail "$dir/lyrica must be a folder, not a link or a file."
  for other in "$MODELS" "${EXTRA_DIRS[@]}"; do
    { inside "$dir" "$other" || inside "$other" "$dir"; } && fail "$dir and $other overlap: no models folder may be inside another."
  done
  [[ " $checked " != *" $name "* ]] || fail "two extra models folders are named $name."
  EXTRA_DIRS+=("$dir") EXTRA_NAMES+=("$name") checked+=" $name"
done
EXTRA=
for i in "${!EXTRA_DIRS[@]}"; do EXTRA+=${EXTRA:+:}${EXTRA_NAMES[$i]}=${EXTRA_DIRS[$i]}; done
# Which folders get a marker. Every update runs this, and a listed folder with
# no marker is a drive that isn't mounted: its empty mount point stays
# unmarked, so nothing fills the drive under it. Only a folder new to the list
# gets one; MARKED is every folder that has or gets one.
NEW_EXTRA=() MARKED=()
for i in "${!EXTRA_DIRS[@]}"; do
  dir=${EXTRA_DIRS[$i]}
  if [[ -f $dir/lyrica/.lyrica-folder ]]; then MARKED+=("$i")
  elif [[ ":$OLD_EXTRA:" == *"=$dir:"* ]]; then
    say "Models folder ${EXTRA_NAMES[$i]} isn't mounted at $dir: mount its drive, then restart the host."
  else NEW_EXTRA+=("$i") MARKED+=("$i")
  fi
done

# What this machine's cards decide about its engines (engines.sh).
# shellcheck source=prebuilt.sh
. ./prebuilt.sh
# shellcheck source=engines.sh
. ./engines.sh
if [[ $VENDOR != amd ]]; then
  [[ $AMD_FLAGS == 0 ]] || fail "--amd-backend and --hsa-override are for AMD GPUs only."
  AMD_BACKEND= HSA_OVERRIDE=
fi
CAPS= CMP_ONLY=0 CMP_IMAGES=0 CUDA_ARCHS= CUDA_COMPAT=0
DRIVER=${DRIVER:-}
if [[ $VENDOR == nvidia ]]; then
  CAPS=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader | tr -d ' ' | sort -u | paste -sd' ' -)
  # What an image built here for these cards is compiled for.
  [[ -z $CAPS ]] || CUDA_ARCHS=$(tr ' ' '\n' <<<"$CAPS" | tr -d . | sort -u | sed 's/$/-real/' | paste -sd';' -)
  # CUDA's forward-compat library runs on data-center cards and some workstation ones, never on these.
  CUDA_COMPAT=$(nvidia-smi --query-gpu=compute_cap,name --format=csv,noheader | awk -F', *' '$1 >= 7.5 && $2 !~ /GeForce|TITAN|CMP/ { some = 1 } END { print some + 0 }')
  # A CMP 100-210: PCI ID 10de:1df4 or 10de:1d84.
  if nvidia-smi --query-gpu=pci.device_id --format=csv,noheader 2>/dev/null | grep -qiE '^0x(1df4|1d84)10de$'; then
    CMP=1
    # Beside another card, images go there (image_gpus); only with CMPs alone does stable-diffusion.cpp make
    # them, on the first, in ComfyUI's place (compose.sdcpp.yaml).
    GPU_IDS=$(nvidia-smi --query-gpu=index,pci.device_id --format=csv,noheader 2>/dev/null)
    COMFY_GPU=$(image_gpus "$COMFY_GPU" "$(grep -iE ',[[:space:]]*0x(1df4|1d84)10de$' <<<"$GPU_IDS" | cut -d, -f1 | paste -sd' ' -)" \
      "$(grep -viE ',[[:space:]]*0x(1df4|1d84)10de$' <<<"$GPU_IDS" | cut -d, -f1 | paste -sd' ' -)")
    cmp_only "$GPU_IDS" && CMP_ONLY=1
    grep -iE "^${COMFY_GPU%%,*},[[:space:]]*0x(1df4|1d84)10de$" <<<"$GPU_IDS" >/dev/null && CMP_IMAGES=1
  fi
fi
load_engines
choose_engines "$ENGINES_GIVEN" "$ENGINES" /etc/lyrica-host-engines "$HAD_ENV"
[[ $YES == 1 || $ENGINES_GIVEN == 1 || -f /etc/lyrica-host-engines ]] || ask_engines
[[ $ENGINES_GIVEN == 0 && ! -f /etc/lyrica-host-engines ]] || ENGINES_ASK=
activate_engines
# Strata's image is CUDA 12.9, which a driver runs natively from branch 575. A V100 may use the forward-compat library.
if [[ $CMP == 1 ]] && engine_on strata; then driver_cuda "Strata's CUDA 12.9" 575; fi
[[ $PREPARE == 0 ]] || engines_fit
names=; [[ $VENDOR == none ]] || names=", llama.cpp"
for id in "${ACTIVE[@]}"; do names+=", ${ENGINE_NAME[$id]}"; done
[[ -n $names ]] || names=", none"
say "Engines: ${names#, }"

if [[ -n $TS_HOSTNAME && -z $TS_AUTHKEY && $YES == 0 && ! -f .tailscale-joined ]]; then
  read -r -s -p "Tailscale auth key for $TS_HOSTNAME (from the admin console; used once): " TS_AUTHKEY
  echo
fi
[[ $WANT_LAN == 1 || -n $TS_HOSTNAME ]] || fail "with --no-lan, use --tailscale: otherwise nothing can reach the host."

FILES=compose.yaml
# An APU alone on ROCm: llama.cpp uses unified memory to reach the shared memory.
UNIFIED=
[[ $VENDOR == amd && $AMD_BACKEND == rocm && $APU_ONLY == 1 ]] && UNIFIED=1
[[ $VENDOR == nvidia ]] && FILES+=:compose.nvidia.yaml
[[ $VENDOR == nvidia && $NVIDIA_CDI == 1 ]] && FILES+=:compose.cdi.yaml
[[ $VENDOR == amd && $AMD_BACKEND == vulkan ]] && FILES+=:compose.vulkan.yaml
[[ $VENDOR == amd && $AMD_BACKEND != vulkan ]] && FILES+=:compose.amd.yaml
[[ -n $HSA_OVERRIDE ]] && FILES+=:compose.hsa.yaml
[[ -n $UNIFIED ]] && FILES+=:compose.apu.yaml
# A CMP 100-210: llama.cpp built to use int8
# (compose.cmp.yaml). Its image, and sd-server's, are pulled when this host's
# GPUs are among those CI built them for (prebuilt.sh); otherwise they're
# built here for this host's GPUs, which takes a while the first time.
# An engine that isn't chosen has nothing pulled or built; compose reads its
# image's name all the same, so that is "none".
LLAMACPP_CMP_IMAGE= SDCPP_IMAGE= WHISPER_IMAGE= SPEECH_QWEN_IMAGE=none KOHARU_IMAGE=none COMFYUI_IMAGE=none SPEECH_IMAGE=none SPEECH_FLAVOUR= MAYA_ARCHS= STRATA_IMAGE=
if [[ $CMP == 1 ]]; then
  FILES+=:compose.cmp.yaml
  prebuilt_pick llamacpp "$CUDA_ARCHS" "$START"
  LLAMACPP_CMP_IMAGE=${PREBUILT:-lyrica-host-llamacpp:cmp}
  [[ -n $PREBUILT ]] || FILES+=:compose.cmp.build.yaml
fi
# ComfyUI's CUDA image and Kokoro's speech server hold the same packages on every card: nothing to match.
# AMD's ComfyUI is built here (compose.amd.yaml), and so is the CPU's speech server.
if engine_on comfyui && [[ $VENDOR == nvidia ]]; then
  prebuilt_pick comfyui "" "$START"
  COMFYUI_IMAGE=${PREBUILT:-lyrica-host-comfyui:cuda}
  [[ -n $PREBUILT ]] || FILES+=:compose.comfyui.build.yaml
fi
if engine_on kokoro; then
  SPEECH_FLAVOUR=cpu PREBUILT=
  if [[ $VENDOR == nvidia ]]; then
    # cuDNN dropped Volta: a CMP 100-210, or a V100 with no newer card, gets the last release tested with its kernels.
    SPEECH_FLAVOUR=cuda; ! volta_speech || SPEECH_FLAVOUR=cuda-volta
    prebuilt_pick "speech-$SPEECH_FLAVOUR" "" "$START"
  fi
  SPEECH_IMAGE=${PREBUILT:-lyrica-host-speech:$SPEECH_FLAVOUR}
  [[ -n $PREBUILT ]] || FILES+=:compose.speech.build.yaml
fi
# Dictation through whisper.cpp, which also runs on a CMP, where vLLM can't (compose.whisper.yaml).
if engine_on whispercpp; then
  FILES+=:compose.whisper.yaml
  [[ $NVIDIA_CDI == 1 ]] && FILES+=:compose.whisper.cdi.yaml
  prebuilt_pick whispercpp "$CUDA_ARCHS" "$START"
  WHISPER_IMAGE=${PREBUILT:-lyrica-host-whispercpp:cuda}
  [[ -n $PREBUILT ]] || FILES+=:compose.whisper.build.yaml
fi
if engine_on sdcpp; then
  FILES+=:compose.sdcpp.yaml
  [[ $NVIDIA_CDI == 1 ]] && FILES+=:compose.sdcpp.cdi.yaml
  say "CMP 100-210 for images: stable-diffusion.cpp makes them in ComfyUI's place."
  prebuilt_pick sdcpp 70-real "$START"
  SDCPP_IMAGE=${PREBUILT:-lyrica-host-sdcpp:cmp}
  [[ -n $PREBUILT ]] || FILES+=:compose.sdcpp.build.yaml
fi
# Qwen3-TTS voices (compose.nvidia.yaml's speech-qwen):
# PyTorch's CUDA 12.6 build, which still runs Volta, or its CUDA 13 build for
# Blackwell (qwen_flavour). The image CI publishes is pulled, or it's built here.
if engine_on qwen-tts; then
  QWEN_FLAVOUR=$(qwen_flavour "$CAPS")
  # Only the cards this flavour runs on are asked of the published image.
  QWEN_ARCHS=$(prebuilt_matching_archs "speech-qwen-$QWEN_FLAVOUR" "$CAPS")
  prebuilt_pick "speech-qwen-$QWEN_FLAVOUR" "${QWEN_ARCHS:-75-real}" "$START"
  SPEECH_QWEN_IMAGE=${PREBUILT:-lyrica-host-speech-qwen:$QWEN_FLAVOUR}
  [[ -n $PREBUILT ]] || FILES+=:compose.speech-qwen.build.yaml
fi
# Headless Koharu, the picture reader and letterer (compose.nvidia.yaml's koharu):
# the image CI publishes is pulled, or it's built here, which compiles
# libtorch's shim and Koharu's crates.
if engine_on koharu; then
  KOHARU_ARCHS=$(prebuilt_matching_archs koharu "$CAPS")
  prebuilt_pick koharu "${KOHARU_ARCHS:-75-real}" "$START"
  KOHARU_IMAGE=${PREBUILT:-lyrica-host-koharu:local}
  [[ -n $PREBUILT ]] || FILES+=:compose.koharu.build.yaml
fi
# Project Maya (docs/briefs/maya-engine.md): its image is built here on
# CUDA 13.0, which needs driver 580 or newer, for this host's cards (one architecture each, e.g. 120).
# CUDA 13 can't compile for a card below 7.5.
if engine_on maya; then
  MAYA_ARCHS=$(tr ' ' '\n' <<<"$CAPS" | awk '$1 >= 7.5' | tr -d . | sort -un | paste -sd';' -)
  FILES+=:compose.maya.yaml
  [[ $NVIDIA_CDI == 1 ]] && FILES+=:compose.maya.cdi.yaml
fi
# Strata (docs/briefs/strata-engine.md), for the V100-class cards alone.
if engine_on strata; then
  FILES+=:compose.strata.yaml
  [[ $NVIDIA_CDI == 1 ]] && FILES+=:compose.strata.cdi.yaml
  prebuilt_pick strata "$(prebuilt_archs strata)" "$START"
  STRATA_IMAGE=${PREBUILT:-lyrica-host-strata:cuda}
  [[ -n $PREBUILT ]] || FILES+=:compose.strata.build.yaml
fi
RENDER_GID=$(getent group render 2>/dev/null | cut -d: -f3 || true)
[[ $WANT_LAN == 1 ]] && FILES+=:compose.lan.yaml
# The extra models folders' mounts, for the services that run here (folder_mounts, below).
(( ${#EXTRA_DIRS[@]} )) && FILES+=:compose.folders.yaml
[[ -n $TS_HOSTNAME ]] && FILES+=:compose.tailscale.yaml
if [[ $TS_SSH == 1 ]]; then
  if [[ -n $TS_HOSTNAME ]]; then FILES+=:compose.tailscale-ssh.yaml
  else say "--tailscale-ssh needs --tailscale NAME: left out."
  fi
fi
# The updater installs a tree without .git, and names its commit. Run again
# by hand in that tree, it keeps the release .env records.
if git rev-parse HEAD >/dev/null 2>&1; then
  # The newest update tag, the commits since and the commit, update/ left out (lyricad's rule: daemon/src/build.ts).
  VERSION=$(git describe --tags --match 'update/*' --always --dirty 2>/dev/null || echo dev) COMMIT=$(git rev-parse HEAD)
  VERSION=${VERSION#update/}
else
  VERSION=$(env_value HOST_VERSION) COMMIT=$(env_value HOST_COMMIT)
fi
VERSION=${LYRICA_HOST_VERSION:-${VERSION:-dev}}
COMMIT=${LYRICA_HOST_COMMIT:-$COMMIT}
LAN_BIND=$LAN
[[ $LAN == *:* ]] && LAN_BIND="[$LAN]"

# host-api's own bridge, alone on it, at a fixed address the egress rules name.
if [[ -z $EDGE_SUBNET ]]; then
  for net in 172.31.236 10.236.236 192.168.236; do
    ip route 2>/dev/null | grep -q "^$net\." && continue
    EDGE_SUBNET=$net.0/29 HOST_API_IP=$net.2
    break
  done
  [[ -n $EDGE_SUBNET ]] || fail "no free subnet for host-api's bridge; set EDGE_SUBNET and HOST_API_IP in host/.env."
fi

umask 077
cat > .env <<EOF
# Written by install.sh. Edit, then run install.sh again to apply.
HOST_NAME=$NAME
LAN_ADDRESS=$LAN
LAN_BIND=$LAN_BIND
LAN_INTERFACE=$LAN_INTERFACE
EDGE_SUBNET=$EDGE_SUBNET
HOST_API_IP=$HOST_API_IP
INTERNAL_BRIDGES=$INTERNAL_BRIDGES
MODELS_DIR=$MODELS
MODELS_EXTRA=$EXTRA
GPU_VENDOR=$VENDOR
GPU_BACKEND=$AMD_BACKEND
HSA_OVERRIDE_GFX_VERSION=$HSA_OVERRIDE
LLAMA_UNIFIED_MEMORY=$UNIFIED
COMFY_GPU=${COMFY_GPU:-0}
CUDA_ARCHS=$CUDA_ARCHS
LLAMACPP_CMP_IMAGE=$LLAMACPP_CMP_IMAGE
SDCPP_IMAGE=$SDCPP_IMAGE
WHISPER_IMAGE=$WHISPER_IMAGE
SPEECH_QWEN_IMAGE=$SPEECH_QWEN_IMAGE
SPEECH_QWEN_FLAVOUR=${QWEN_FLAVOUR:-}
COMFYUI_IMAGE=$COMFYUI_IMAGE
SPEECH_IMAGE=$SPEECH_IMAGE
SPEECH_FLAVOUR=$SPEECH_FLAVOUR
KOHARU_IMAGE=$KOHARU_IMAGE
MAYA_ARCHS=$MAYA_ARCHS
STRATA_IMAGE=$STRATA_IMAGE
NCCL_P2P_DISABLE=$P2P_OFF
RENDER_GID=${RENDER_GID:-}
ENGINES=$(joined "${WANTED[@]}")
ENGINES_ASK=$ENGINES_ASK
COMPOSE_PROFILES=$(joined "${ACTIVE[@]}")
COMPOSE_FILE=$FILES
HOST_VERSION=$VERSION
HOST_COMMIT=$COMMIT
TS_HOSTNAME=$TS_HOSTNAME
TS_AUTHKEY=$TS_AUTHKEY
TS_SSH=$TS_SSH
EOF
say "Wrote host/.env."

# compose.folders.yaml: each extra models folder, read-only at /models-extra/<n>
# in every service that mounts /models and runs here, and its lyrica/ for
# fetch, which writes only there. A drive that isn't mounted leaves an empty
# folder: its lyrica/ then has no marker (.lyrica-folder), so host-api reads
# nothing from it and fetch writes nothing to it.
READS_MODELS="host-api speech speech-qwen llamacpp vllm maya strata comfyui sdcpp whispercpp koharu"
folder_mounts() {
  local services s i
  services=$(COMPOSE_FILE=${FILES/:compose.folders.yaml/} "${COMPOSE[@]}" config --services)
  echo "# Written by install.sh from MODELS_EXTRA; not in git."
  echo "services:"
  for s in $READS_MODELS; do
    grep -qx "$s" <<<"$services" || continue
    echo "  $s:"
    echo "    volumes:"
    for i in "${!EXTRA_DIRS[@]}"; do echo "      - \"${EXTRA_DIRS[$i]}:/models-extra/$((i + 1)):ro\""; done
    [[ $s == host-api ]] && printf '    environment:\n      MODELS_EXTRA: ${MODELS_EXTRA:-}\n      MODELS_EXTRA_SET_BY: "%s"\n' "$SET_BY"
  done
  echo "  fetch:"
  echo "    volumes:"
  for i in "${!EXTRA_DIRS[@]}"; do echo "      - \"${EXTRA_DIRS[$i]}/lyrica:/models-extra/$((i + 1))/lyrica\""; done
  echo "    environment:"
  echo "      MODELS_EXTRA: \${MODELS_EXTRA:-}"
}
if (( ${#EXTRA_DIRS[@]} )); then folder_mounts > compose.folders.yaml; else rm -f compose.folders.yaml; fi
[[ $START == 1 ]] || exit 0
if [[ $PREPARE == 1 ]]; then "${COMPOSE[@]}" build; exit 0; fi

SUDO=()
[[ $(id -u) == 0 ]] || SUDO=(sudo)

# The driver's own CUDA library in the containers (NO_CUDA_COMPAT, above): a CDI spec without the
# forward-compat hook, and the same for the spec the toolkit's refresh service writes at every boot.
if [[ $NO_CUDA_COMPAT == 1 ]]; then
  "${SUDO[@]}" mkdir -p /etc/nvidia-container-toolkit /etc/cdi
  printf '%s\n' NVIDIA_CTK_CDI_GENERATE_DISABLED_HOOKS=enable-cuda-compat | "${SUDO[@]}" tee /etc/nvidia-container-toolkit/nvidia-cdi-refresh.env >/dev/null
  # Before the first install /etc/cdi/nvidia.yaml doesn't exist: a missing spec reads as empty.
  specs() { "${SUDO[@]}" cat /etc/cdi/nvidia.yaml /var/run/cdi/nvidia.yaml 2>/dev/null || true; }
  before=$(specs | sha256sum)
  "${SUDO[@]}" nvidia-ctk cdi generate --disable-hook enable-cuda-compat --output=/etc/cdi/nvidia.yaml >/dev/null 2>&1 ||
    fail "nvidia-ctk couldn't write a CDI spec without the enable-cuda-compat hook. Update nvidia-container-toolkit."
  if systemctl cat nvidia-cdi-refresh.service >/dev/null 2>&1; then "${SUDO[@]}" systemctl restart nvidia-cdi-refresh.service || true; fi
  # Docker reads the specs again only when it restarts.
  [[ $before == "$(specs | sha256sum)" ]] || "${SUDO[@]}" systemctl restart docker
fi

# host-api may start no connection: apply the rules before it starts, and keep
# them across reboots and Docker restarts with a systemd unit.
command -v iptables >/dev/null || fail "iptables is needed to keep host-api without a route out."
[[ $(docker info --format '{{.FirewallBackend.Driver}}' 2>/dev/null) == nftables ]] &&
  fail "Docker uses its nftables firewall backend, which egress.sh doesn't support yet. Use the iptables backend."
"${SUDO[@]}" ./egress.sh apply "$HOST_API_IP"
if [[ -e /etc/NIXOS ]]; then
  # NixOS's /etc is read-only: services.lyrica-host declares the unit (nix/host-module.nix).
  # It runs egress.sh from the folder the host runs from (the updater's `current`,
  # else `checkout`), so an update's tree is followed; run from a checkout, this
  # checks that `checkout` names it.
  systemctl cat lyrica-host-egress.service >/dev/null 2>&1 ||
    fail "add services.lyrica-host to this machine's NixOS configuration (host/README.md, \"On NixOS\"), rebuild, and run install.sh again."
  CHECKOUT=$(systemctl show -p Environment --value lyrica-host-egress.service | tr ' ' '\n' | sed -n 's/^LYRICA_HOST_CHECKOUT=//p')
  [[ -n ${LYRICA_HOST_UPDATING:-} || $CHECKOUT == "$(dirname "$PWD")" ]] ||
    fail "services.lyrica-host.checkout doesn't name this clone ($(dirname "$PWD")). Set it, rebuild, and run install.sh again."
  "${SUDO[@]}" systemctl restart lyrica-host-egress.service
elif [[ -d /run/systemd/system ]]; then
  sed "s#@HOST_DIR@#$PWD#g" lyrica-host-egress.service | "${SUDO[@]}" tee /etc/systemd/system/lyrica-host-egress.service >/dev/null
  # lan.sh follows a new DHCP address (it does nothing without a LAN address).
  sed "s#@HOST_DIR@#$PWD#g" lyrica-host-lan.service | "${SUDO[@]}" tee /etc/systemd/system/lyrica-host-lan.service >/dev/null
  "${SUDO[@]}" install -m 0644 lyrica-host-lan.timer /etc/systemd/system/lyrica-host-lan.timer
  "${SUDO[@]}" systemctl daemon-reload
  "${SUDO[@]}" systemctl enable --now lyrica-host-egress.service >/dev/null
  "${SUDO[@]}" systemctl enable --now lyrica-host-lan.timer >/dev/null
else
  say "No systemd here: run host/egress.sh apply after every reboot or Docker restart, and host/lan.sh when the LAN address changes."
fi

# The CMP's unlock (cmp-unlock.sh), offered until it is installed: it keeps
# nouveau and nvidia_drm off this machine. The images notice it at every start.
if [[ $CMP == 1 ]] && ! systemctl cat cmp100-unlock.service >/dev/null 2>&1; then
  if [[ -e /etc/NIXOS ]]; then
    say "For full-rate tensor cores on the CMP, set services.lyrica-host.cmpUnlock.enable and rebuild."
  elif [[ $CMP_UNLOCK == 1 || $YES == 0 ]]; then
    [[ $CMP_UNLOCK == 1 ]] || say "This CMP 100-210's tensor cores run at a fraction of their speed until it is" \
      "unlocked at boot, which makes models and images about twice as fast."
    ./cmp-unlock.sh $([[ $CMP_UNLOCK == 1 ]] && echo --yes) ||
      say "The unlock wasn't installed; the host runs without it. host/cmp-unlock.sh tries again."
  fi
fi

# Updates from Lyrica (README.md, "Updates"): host-api may write a request into
# inbox/ and read status/; the updater runs as root, outside it, from a copy in
# /usr/local/sbin that an update never replaces (on NixOS, from the store:
# services.lyrica-host.updates declares it and its units, and this script
# installs neither). It fetches into its own
# repository, over HTTPS while the repository is public and otherwise with a
# read-only deploy key, and installs root-owned trees from it.
# Run by the updater (LYRICA_HOST_UPDATING), this leaves the updater alone.
UPDATER=/var/lib/lyrica-host-update
"${SUDO[@]}" mkdir -p "$UPDATER/inbox" "$UPDATER/status"
"${SUDO[@]}" chown 10001:10001 "$UPDATER/inbox"
"${SUDO[@]}" chmod 0700 "$UPDATER/inbox"
"${SUDO[@]}" chmod 0755 "$UPDATER" "$UPDATER/status"
updater_status() { # available, then the reason when it isn't
  local json
  if [[ $1 == true ]]; then json='{"available":true}'; else json=$(jq -cn --arg r "$2" '{available:false, reason:$r}' 2>/dev/null || printf '{"available":false}'); fi
  if [[ -f $UPDATER/status/state.json ]] && command -v jq >/dev/null; then
    json=$("${SUDO[@]}" jq -c --argjson a "$json" 'del(.available, .reason) + $a' "$UPDATER/status/state.json")
  fi
  printf '%s\n' "$json" | "${SUDO[@]}" tee "$UPDATER/status/state.json" >/dev/null
  "${SUDO[@]}" chmod 0644 "$UPDATER/status/state.json"
}
# Run by hand while no update runs (nothing holds its lock), a step left in
# the status by one that died (a reboot, a kill) is cleared: host-api refuses
# requests while it shows one, and this install is what the host runs now.
if [[ -z ${LYRICA_HOST_UPDATING:-} && -f $UPDATER/status/state.json ]] && command -v jq >/dev/null &&
  "${SUDO[@]}" flock -n "$UPDATER/update.lock" true 2>/dev/null; then
  json=$("${SUDO[@]}" jq -c --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    'if (.state // "") | IN("fetching", "downloading", "draining", "building", "rolling-back") then .state = "idle" | .since = $at | del(.tag, .error, .models, .engines) else . end' \
    "$UPDATER/status/state.json") &&
    printf '%s\n' "$json" | "${SUDO[@]}" tee "$UPDATER/status/state.json" >/dev/null
fi
GITHUB_HOST_KEY="github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"
NEW_DEPLOY_KEY=0
# Where the updater fetches from: LYRICA_REPO as given, otherwise the public
# repository over HTTPS when it answers without credentials, otherwise SSH
# with a deploy key. Either way the trust is that the fetch reached GitHub:
# its certificate over HTTPS, its pinned host key over SSH.
repo_url() {
  if [[ -n ${LYRICA_REPO:-} ]]; then printf '%s\n' "$LYRICA_REPO"; return; fi
  if GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false timeout 60 git ls-remote --exit-code -q https://github.com/xlc2022/lyrica.git refs/heads/main >/dev/null 2>&1; then
    printf '%s\n' https://github.com/xlc2022/lyrica.git
  else
    printf '%s\n' git@github.com:xlc2022/lyrica.git
  fi
}
if [[ -e /etc/NIXOS ]] && ! systemctl cat lyrica-host-update.path >/dev/null 2>&1; then
  updater_status false "Set services.lyrica-host.updates.enable and rebuild, or update with git pull and install.sh in the host's folder."
elif [[ ! -d /run/systemd/system ]]; then
  updater_status false "This host has no systemd: update it with git pull and install.sh."
elif ! command -v jq >/dev/null || ! command -v git >/dev/null; then
  updater_status false "Install jq and git on the host, then run install.sh again."
elif [[ -n ${LYRICA_HOST_UPDATING:-} ]]; then
  :
elif REPO_URL=$(repo_url) && [[ $REPO_URL != https://* ]] && ! command -v ssh >/dev/null; then
  updater_status false "Install ssh on the host for its deploy key, then run install.sh again."
else
  "${SUDO[@]}" mkdir -p /etc/lyrica-host
  if [[ $REPO_URL != https://* ]]; then
    if ! "${SUDO[@]}" test -f /etc/lyrica-host/deploy-key; then
      "${SUDO[@]}" ssh-keygen -q -t ed25519 -N "" -C "lyrica-host-update@$(hostname)" -f /etc/lyrica-host/deploy-key
      NEW_DEPLOY_KEY=1
    fi
    "${SUDO[@]}" chmod 0600 /etc/lyrica-host/deploy-key
    printf '%s\n' "$GITHUB_HOST_KEY" | "${SUDO[@]}" tee /etc/lyrica-host/known_hosts >/dev/null
  fi
  if ! "${SUDO[@]}" test -d "$UPDATER/repo.git"; then
    "${SUDO[@]}" git init -q --bare "$UPDATER/repo.git"
    "${SUDO[@]}" git --git-dir="$UPDATER/repo.git" remote add origin "$REPO_URL"
  else
    # Running install.sh again moves an existing updater to HTTPS, or back to
    # SSH, when it shows the key again: it may never have been added.
    OLD_URL=$("${SUDO[@]}" git --git-dir="$UPDATER/repo.git" remote get-url origin 2>/dev/null || true)
    [[ $OLD_URL != "$REPO_URL" && $REPO_URL != https://* ]] && NEW_DEPLOY_KEY=1
    "${SUDO[@]}" git --git-dir="$UPDATER/repo.git" remote set-url origin "$REPO_URL"
  fi
  if [[ -e /etc/NIXOS ]]; then
    # The module's updater and units; its path unit starts at boot.
    "${SUDO[@]}" systemctl start lyrica-host-update.path >/dev/null 2>&1 || true
  else
    "${SUDO[@]}" install -m 0755 update.sh /usr/local/sbin/lyrica-host-update
    "${SUDO[@]}" install -m 0644 lyrica-host-update.service /etc/systemd/system/lyrica-host-update.service
    "${SUDO[@]}" install -m 0644 lyrica-host-update.path /etc/systemd/system/lyrica-host-update.path
    "${SUDO[@]}" systemctl daemon-reload
    "${SUDO[@]}" systemctl enable --now lyrica-host-update.path >/dev/null
  fi
  # The folder the updater carries the settings from.
  printf '%s\n' "$PWD" | "${SUDO[@]}" tee "$UPDATER/current" >/dev/null
  updater_status true
fi
# What host-api may offer to install and uninstall (engines.sh).
engines_json | "${SUDO[@]}" tee "$UPDATER/status/engines.json.new" >/dev/null
"${SUDO[@]}" chmod 0644 "$UPDATER/status/engines.json.new"
"${SUDO[@]}" mv -f "$UPDATER/status/engines.json.new" "$UPDATER/status/engines.json"

mkdir -p "$MODELS/lyrica"
# Each extra folder's lyrica/, with its marker (NEW_EXTRA, above): the folder's
# own path, which host-api and fetch check before they read or write there.
for i in "${NEW_EXTRA[@]}"; do
  dir=${EXTRA_DIRS[$i]}
  "${SUDO[@]}" mkdir -p "$dir/lyrica"
  printf '%s\n' "$dir" | "${SUDO[@]}" tee "$dir/lyrica/.lyrica-folder" >/dev/null
  "${SUDO[@]}" chmod 644 "$dir/lyrica/.lyrica-folder"
done
# The images this stack's containers run now. Once the new ones answer, those
# no container runs any more are removed (below): an update would otherwise
# leave every image it replaced on disk. Only this stack's own images, never a
# prune, which would take other programs' images too.
stack_images() { docker ps -aq --filter label=com.docker.compose.project=lyrica-host | { xargs -r docker inspect -f '{{.Image}}' 2>/dev/null || true; } | sort -u; }
BEFORE_IMAGES=$(stack_images)
"${COMPOSE[@]}" build
# fetch writes downloads as its own user (10001), into lyrica/ only.
"${COMPOSE[@]}" run --rm --no-deps -T --user 0 --cap-add CHOWN --entrypoint chown fetch 10001:10001 /models/lyrica
# The model servers run as other users and read it: 755, whatever the umask made it.
"${COMPOSE[@]}" run --rm --no-deps -T --entrypoint chmod fetch 755 /models/lyrica
for i in "${MARKED[@]}"; do
  "${COMPOSE[@]}" run --rm --no-deps -T --user 0 --cap-add CHOWN --entrypoint chown fetch 10001:10001 "/models-extra/$((i + 1))/lyrica"
  "${COMPOSE[@]}" run --rm --no-deps -T --entrypoint chmod fetch 755 "/models-extra/$((i + 1))/lyrica"
done
# An engine taken out leaves its service running.
# Remove its container so its image goes with the others below.
SERVICES=$("${COMPOSE[@]}" config --services)
for s in $(docker ps -a --filter label=com.docker.compose.project=lyrica-host --format '{{.Label "com.docker.compose.service"}}' | sort -u); do
  grep -qx "$s" <<<"$SERVICES" || docker ps -aq --filter label=com.docker.compose.project=lyrica-host --filter "label=com.docker.compose.service=$s" | xargs -r docker rm -f >/dev/null
done
"${COMPOSE[@]}" up -d --remove-orphans

# The internal networks' bridges, for egress.sh: Docker names each by its network's ID, which stays until the network is removed.
bridges=$(docker network ls -q --no-trunc --filter label=com.docker.compose.project=lyrica-host |
  xargs -r docker network inspect -f '{{if .Internal}}{{.Id}}{{end}}' | sed -n 's/^\([0-9a-f]\{12\}\).*/br-\1/p' | sort | paste -sd' ' -)
[[ -n $bridges ]] || fail "Docker doesn't list the stack's internal networks, so egress.sh can't guard them."
if [[ $bridges != "$INTERNAL_BRIDGES" ]]; then
  sed -i "s/^INTERNAL_BRIDGES=.*/INTERNAL_BRIDGES=$bridges/" .env
  "${SUDO[@]}" ./egress.sh apply "$HOST_API_IP"
fi

# Once Tailscale has joined, the auth key isn't needed: drop it from .env.
if [[ -n $TS_HOSTNAME && -n $TS_AUTHKEY ]]; then
  JOINED=0
  for _ in $(seq 60); do
    if "${COMPOSE[@]}" exec -T tailscale tailscale status --json 2>/dev/null | grep -q '"BackendState": *"Running"'; then JOINED=1; break; fi
    sleep 2
  done
  if [[ $JOINED == 1 ]]; then
    sed -i 's/^TS_AUTHKEY=.*/TS_AUTHKEY=/' .env
    # The running container still has the key in its environment (docker inspect);
    # recreate it from the blanked .env. Its state volume keeps it joined.
    "${COMPOSE[@]}" up -d --force-recreate tailscale >/dev/null
    touch .tailscale-joined
  else
    say "Tailscale hasn't joined yet; the auth key stays in host/.env until it does. See: ${COMPOSE[*]} logs tailscale"
  fi
fi

# Self-test: host-api must not reach anything outside, by address or by name.
for target in "host:'1.1.1.1',port:443" "host:'example.com',port:443"; do
  if "${COMPOSE[@]}" exec -T host-api node -e "require('net').connect({${target},timeout:5000}).on('connect',()=>process.exit(0)).on('error',()=>process.exit(1)).on('timeout',()=>process.exit(1))" 2>/dev/null; then
    "${COMPOSE[@]}" stop host-api >/dev/null
    fail "host-api could open a connection to the internet (${target}), so it was stopped. Check host/egress.sh's rules."
  fi
done
# Nor this machine, by its address on an internal network: a refused connection got there too, a dropped one times out.
for bridge in $bridges; do
  address=$(ip -4 -o addr show dev "$bridge" 2>/dev/null | awk '{sub("/.*", "", $4); print $4; exit}')
  [[ -n $address ]] || continue
  if "${COMPOSE[@]}" exec -T host-api node -e "require('net').connect({host:'$address',port:7236,timeout:3000}).on('connect',()=>process.exit(0)).on('error',(e)=>process.exit(e.code==='ECONNREFUSED'?0:1)).on('timeout',()=>process.exit(1))" 2>/dev/null; then
    "${COMPOSE[@]}" stop host-api >/dev/null
    fail "host-api could reach this machine at $address, so it was stopped. Check host/egress.sh's rules."
  fi
done

for _ in $(seq 30); do
  ME=$(curl -fsS http://127.0.0.1:7236/dashboard/me 2>/dev/null) && break
  sleep 1
done
[[ -n ${ME:-} ]] || fail "host-api didn't start. See: ${COMPOSE[*]} logs host-api"

# One still tagged elsewhere, or used by another container, stays: rm without --force refuses it.
for image in $(comm -23 <(printf '%s\n' "$BEFORE_IMAGES") <(stack_images)); do
  docker image rm "$image" >/dev/null 2>&1 || true
done
forget_engines

if [[ $ME == *'"passwordSet":false'* && $YES == 0 ]]; then
  say "Set a dashboard password, for opening it from another machine (Enter to skip)."
  read -r -s -p "Password (10 or more characters): " PASSWORD
  echo
  if [[ -n $PASSWORD ]]; then
    ESCAPED=${PASSWORD//\\/\\\\}
    ESCAPED=${ESCAPED//\"/\\\"}
    printf '{"password":"%s"}' "$ESCAPED" |
      curl -fsS -X POST -H 'content-type: application/json' --data @- http://127.0.0.1:7236/dashboard/password >/dev/null ||
      say "Couldn't set it; set it on the dashboard instead."
  fi
fi

FINGERPRINT=$(printf '%s' "$ME" | sed -n 's/.*"fingerprint":"\([0-9a-f]*\)".*/\1/p')
say ""
say "The model host is running."
say "  Dashboard here:   http://127.0.0.1:7236"
[[ $WANT_LAN == 1 ]] && say "  From the LAN:     https://$LAN:7236"
[[ -n $TS_HOSTNAME ]] && say "  Over Tailscale:   https://$TS_HOSTNAME.<your tailnet>.ts.net"
[[ -n $TS_HOSTNAME && $TS_SSH == 1 ]] && say "  SSH to this machine: $TS_HOSTNAME.<your tailnet>.ts.net, port 22"
say "  Key fingerprint:  $FINGERPRINT"
say "To pair, open the dashboard, choose Pair with Lyrica, and paste the code into Lyrica's Add model host."
if [[ $NEW_DEPLOY_KEY == 1 ]]; then
  say ""
  say "The repository didn't answer over HTTPS without credentials: it isn't public, or the network is down (run install.sh again once it's up)."
  say "For updates from Lyrica's Models page, add this as a read-only deploy key of $REPO_URL:"
  "${SUDO[@]}" cat /etc/lyrica-host/deploy-key.pub
fi
