# Which engines this host has (README.md, "Engines"). Sourced by install.sh,
# from host/ after prebuilt.sh, once it knows the GPUs: VENDOR, AMD_BACKEND, CAPS (the NVIDIA
# cards' compute capabilities), DRIVER, CUDA_COMPAT (1 when CUDA's forward-compat library may run on a
# card of 7.5 or newer), CMP, CMP_ONLY and CMP_IMAGES (images go
# to a CMP 100-210, where stable-diffusion.cpp makes them in ComfyUI's place).
#
# WANTED is the choice, kept as ENGINES in .env. ACTIVE is what of it this
# machine can run, written as COMPOSE_PROFILES. A choice the hardware can't
# run now stays, and runs again when the hardware can.

ENGINE_IDS=()
declare -A ENGINE_NAME ENGINE_RUNS ENGINE_SIZE
load_engines() {
  local id name runs nvidia rocm vulkan
  while IFS='|' read -r id name runs nvidia rocm vulkan; do
    [[ -n $id && $id != \#* ]] || continue
    ENGINE_IDS+=("$id") ENGINE_NAME[$id]=$name ENGINE_RUNS[$id]=$runs
    case $VENDOR:$AMD_BACKEND in
      nvidia:*) ENGINE_SIZE[$id]=$nvidia ;;
      amd:rocm) ENGINE_SIZE[$id]=$rocm ;;
      *) ENGINE_SIZE[$id]=$vulkan ;;
    esac
  done <engines.conf
}

# An engine that isn't a choice here: llama.cpp always runs, and a CMP 100-210
# decides which of ComfyUI and stable-diffusion.cpp makes images.
engine_hidden() {
  case $1 in
    llamacpp) return 0 ;;
    comfyui) [[ $CMP_IMAGES == 1 ]] ;;
    sdcpp) [[ $CMP_IMAGES == 0 ]] ;;
    *) return 1 ;;
  esac
}

# Why no card here is of compute capability $1 or newer; nothing when one is.
# No capability read isn't a reason: nvidia-smi may not name it.
card_refused() {
  [[ -z $CAPS ]] || awk -v caps="$CAPS" -v min="$1" 'BEGIN { n = split(caps, c, " "); for (i = 1; i <= n; i++) if (c[i] + 0 >= min) exit 0; exit 1 }' ||
    echo "needs an NVIDIA GPU of compute capability $1 or newer"
}
# Why the driver is too old for CUDA 13, when it is known.
driver_refused() { [[ -z $DRIVER || ${DRIVER%%.*} -ge 580 ]] || echo "needs NVIDIA driver 580 or newer (this host has $DRIVER)"; }

# Why this machine can't run engine $1; nothing when it can.
engine_refused() {
  local reason=
  case $1 in
    kokoro) [[ $VENDOR == nvidia ]] || return 0 ;;
    comfyui|vllm) [[ $VENDOR == nvidia || $VENDOR:$AMD_BACKEND == amd:rocm ]] || { echo "needs an NVIDIA GPU, or AMD with ROCm"; return 0; } ;;
    *) [[ $VENDOR == nvidia ]] || { echo "needs an NVIDIA GPU"; return 0; } ;;
  esac
  [[ $VENDOR == nvidia ]] || return 0
  case $1 in
    # ComfyUI stands for stable-diffusion.cpp where a CMP 100-210 makes the images (want_engine).
    comfyui) [[ $CMP_IMAGES == 1 ]] || { reason=$(card_refused 7.5); reason=${reason:-$(driver_refused)}; } ;;
    vllm)
      if [[ $CMP_ONLY == 1 ]]; then reason="can't run on a CMP 100-210"
      else reason=$(card_refused 7.5)
      fi
      # Its image has CUDA's forward-compat library, which runs on data-center cards from driver 570:
      # below that install.sh leaves the library out (NO_CUDA_COMPAT).
      [[ -n $reason || ( $CUDA_COMPAT == 1 && ${DRIVER%%.*} -ge 570 ) ]] || reason=$(driver_refused) ;;
    koharu) reason=$(card_refused 7.5); reason=${reason:-$(driver_refused)} ;;
    # Their images have Volta's kernels, or an image that has them is chosen where no card is newer (volta_speech).
    kokoro|whispercpp) reason=$(card_refused 7.0) ;;
    qwen-tts)
      reason=$(card_refused 7.0)
      [[ -n $reason || $(qwen_flavour "$CAPS") != cu130 ]] || reason=$(driver_refused) ;;
    # Its kernels are built for Volta alone: a V100, or a CMP 100-210.
    strata) [[ $CMP == 1 || " $CAPS " == *" 7.0 "* ]] || reason="needs a V100-class NVIDIA GPU (compute capability 7.0)" ;;
    maya)
      reason=$(card_refused 7.5)
      [[ -n $reason || -n $DRIVER ]] || reason="needs NVIDIA driver 580 or newer (this host has none)"
      reason=${reason:-$(driver_refused)} ;;
  esac
  [[ -z $reason ]] || echo "$reason"
}

# Whether Kokoro's speech server needs Volta's kernels: beside a CMP 100-210,
# or where no card is newer (host-api's main.ts has the same rule).
volta_speech() { [[ $CMP == 1 || -n $(card_refused 7.5) ]]; }

# The choice before this run, from: the --engines flag, the NixOS module, .env,
# everything a host from before the choice had, or a new host's default.
choose_engines() { # given, the flag's list, the module's file, .env existed
  local id reason list
  WANTED=()
  if [[ $1 == 1 || -f $3 ]]; then
    [[ $1 == 1 ]] && list=$2
    if [[ -f $3 ]]; then
      [[ $1 == 0 ]] || say "services.lyrica-host.engines sets the engines here: --engines is left out."
      list=$(tr -d '\n' <"$3")
    fi
    for id in ${list//,/ }; do
      [[ $id != llamacpp ]] || continue
      # The updater checked the names, and passes on the ones already chosen that can't run here now.
      if [[ -n ${LYRICA_HOST_UPDATING:-} ]]; then want_engine "$id"; continue; fi
      [[ -n ${ENGINE_NAME[$id]:-} ]] || fail "\"$id\" isn't an engine. The engines are: $(printf '%s\n' "${ENGINE_IDS[@]:1}" | paste -sd' ' -)."
      reason=$(engine_refused "$id")
      [[ -z $reason || -f $3 ]] || fail "${ENGINE_NAME[$id]} $reason."
      want_engine "$id"
    done
  elif grep -q '^ENGINES=' .env 2>/dev/null; then
    list=$(env_value ENGINES)
    for id in ${list//,/ }; do want_engine "$id"; done
  elif [[ $4 == 1 ]]; then
    for id in "${ENGINE_IDS[@]}"; do
      # Maya was the one that had to be asked for: that choice stays, whatever the driver.
      if [[ $id == maya ]]; then [[ $(env_value MAYA) != 1 ]] || want_engine maya
      # Strata is newer than the choice.
      elif [[ $id == strata ]]; then continue
      # whisper.cpp was there beside a CMP 100-210 only.
      elif [[ $id == whispercpp && $CMP == 0 ]]; then continue
      elif ! engine_hidden "$id" && [[ -z $(engine_refused "$id") ]]; then want_engine "$id"
      fi
    done
  else
    reason=$(engine_refused comfyui)
    if [[ -z $reason ]]; then want_engine comfyui
    elif [[ $VENDOR == nvidia ]]; then say "ComfyUI left out: it $reason."
    fi
  fi
}

# Adds engine $1 to WANTED once. ComfyUI and stable-diffusion.cpp are one
# choice, images: the one this machine uses.
want_engine() {
  local id=$1
  [[ $id == sdcpp && $CMP_IMAGES == 0 ]] && id=comfyui
  [[ $id == comfyui && $CMP_IMAGES == 1 ]] && id=sdcpp
  [[ " ${WANTED[*]} " == *" $id "* ]] || WANTED+=("$id")
}

# Free GiB on the drive Docker keeps its images on; nothing when unknown.
docker_free() {
  local root status socket conf
  root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null) || return 0
  # With the containerd image store (Docker 29's default), they are in containerd's own folder, unless
  # Docker runs its containerd itself, inside its root.
  status=$(docker info --format '{{json .DriverStatus}}' 2>/dev/null) || status=
  if [[ $status == *io.containerd.snapshotter* ]]; then
    socket=$(docker info --format '{{.Containerd.Address}}' 2>/dev/null) || socket=
    if [[ $socket != */docker/* ]]; then
      conf=$(sed -n "s/^root *= *[\"']\([^\"']*\)[\"'].*/\1/p" /etc/containerd/config.toml 2>/dev/null) || conf=
      root=${conf:-/var/lib/containerd}
    fi
  fi
  [[ -n $root ]] && df -Pk "$root" 2>/dev/null | awk 'NR == 2 { print int($4 / 1048576) }'
}

# The question: a list to tick by number, until Enter. A host that has engines
# already isn't told a download size, since they may be here.
ask_engines() {
  local id reason mark size n answer total free choices later= line='%4s  %s %-21s%-31s%8s%8s%s\n'
  free=$(docker_free) || free=
  # On a host that hasn't chosen yet, the updater can install them from the dashboard later.
  [[ ( $HAD_ENV == 1 && $ENGINES_ASK != 1 ) || ! -d /run/systemd/system ]] || later=", d to choose on the dashboard"
  while :; do
    choices=() total=()
    say ""
    # shellcheck disable=SC2059
    printf "$line" "" "   " Engines "" download disk ""
    for id in "${ENGINE_IDS[@]}"; do
      size=${ENGINE_SIZE[$id]}
      if [[ $id == llamacpp ]]; then
        [[ $VENDOR != none ]] || continue
        n='' mark='[x]' reason="  always installed"
        total+=("$size")
      elif engine_hidden "$id"; then continue
      else
        reason=$(engine_refused "$id")
        if [[ -n $reason ]]; then
          printf '%4s  [ ] %-21s%s\n' "" "${ENGINE_NAME[$id]}" "$reason"
          continue
        fi
        choices+=("$id") n=${#choices[@]} mark='[ ]'
        [[ " ${WANTED[*]} " == *" $id "* ]] && { mark='[x]'; total+=("$size"); }
      fi
      # shellcheck disable=SC2059
      printf "$line" "$n" "$mark" "${ENGINE_NAME[$id]}" "${ENGINE_RUNS[$id]}" "$(gb "${size%/*}")" "$(gb "${size#*/}")" "$reason"
    done
    say ""
    say "Selected: $(printf '%s\n' "${total[@]}" | awk -F/ -v new=$((1 - HAD_ENV)) '{ d += $1; k += $2; if ($2 == "?") more = " or more" } END { if (new) printf "%.1f GiB to download, ", d; printf "%d GiB on disk%s", k, more }')${free:+, $free GiB free}"
    read -r -p "Number to change, Enter to install$later: " answer || answer=
    if [[ -z $answer ]]; then ENGINES_ASK=; return 0; fi
    if [[ $answer == d && -n $later ]]; then WANTED=() ENGINES_ASK=1; return 0; fi
    if [[ ! $answer =~ ^[1-9][0-9]?$ ]] || (( answer > ${#choices[@]} )); then say "Type a number from 1 to ${#choices[@]}${later:+, d}, or Enter."; continue; fi
    id=${choices[$((answer - 1))]}
    if [[ " ${WANTED[*]} " == *" $id "* ]]; then
      local kept=() w
      for w in "${WANTED[@]}"; do [[ $w == "$id" ]] || kept+=("$w"); done
      WANTED=("${kept[@]}")
    else WANTED+=("$id")
    fi
  done
}
gb() { if [[ $1 == \? ]]; then echo "?"; else echo "$1 GiB"; fi; }

# What of the choice runs here. A name this release doesn't know (chosen on a
# newer one, before going back) is kept in the choice too.
activate_engines() {
  local id reason
  ACTIVE=()
  for id in "${WANTED[@]}"; do
    if [[ -z ${ENGINE_NAME[$id]:-} ]]; then say "Engine $id left out: this release doesn't have it."; continue; fi
    reason=$(engine_refused "$id")
    if [[ -n $reason ]]; then say "${ENGINE_NAME[$id]} left out: it $reason."; continue; fi
    ACTIVE+=("$id")
  done
}
engine_on() { [[ " ${ACTIVE[*]} " == *" $1 "* ]]; }
joined() { (IFS=,; echo "$*"); }

# --prepare: the disk has room for the engines this run adds, or the run ends
# with status 3 before anything is downloaded. A size nobody has measured
# counts as three times the download.
engines_fit() {
  local id size need=0 free
  for id in "${ACTIVE[@]}"; do
    [[ ,$OLD_ACTIVE, != *",$id,"* ]] || continue
    size=${ENGINE_SIZE[$id]}
    need=$(awk -F/ -v n="$need" '{ print n + ($2 == "?" ? 3 * $1 : $2) }' <<<"$size")
  done
  free=$(docker_free) || free=
  [[ -n $free ]] || fail "the free space on Docker's drive can't be read."
  awk -v n="$need" -v f="$free" 'BEGIN { exit !(n > f) }' || return 0
  say "The new engines need $need GiB on Docker's drive, which has $free GiB free."
  exit 3
}

# Why the engines can't be changed from Lyrica or the dashboard, for the person; nothing when they can.
engines_locked() {
  local unit
  if [[ -f /etc/lyrica-host-engines ]]; then echo "Set by services.lyrica-host.engines on the host."; return; fi
  # The updater this machine runs, which an update never replaces: update.sh says it takes engine requests.
  unit=$(systemctl show -p ExecStart --value lyrica-host-update.service 2>/dev/null | sed -n 's/^{ path=\([^ ;]*\).*/\1/p' | head -n 1) || unit=
  [[ -n $unit ]] && grep -q '^ENGINE_REQUESTS=1$' "$unit" 2>/dev/null && return
  if [[ -e /etc/NIXOS ]]; then echo "Rebuild the host's NixOS configuration on this release, then run install.sh on the host, to change engines from here."
  else echo "Run install.sh on the host once to change engines from here."
  fi
}

# status/engines.json for host-api (src/engines.ts): every engine this machine
# offers, with its sizes in GiB (null when nobody has measured it) and why it
# can't run here, and the choice. The words are this file's and engines.conf's
# own; a driver's version is the only thing read from the machine.
engines_json() {
  local id size reason locked list= wanted=
  for id in "${ENGINE_IDS[@]}"; do
    if [[ $id == llamacpp ]]; then [[ $VENDOR != none ]] || continue
    elif engine_hidden "$id" && [[ " ${WANTED[*]} " != *" $id "* ]]; then continue
    fi
    reason=; [[ $id == llamacpp ]] || reason=$(engine_refused "$id")
    size=${ENGINE_SIZE[$id]}; [[ $size != - ]] || size='?/?'
    size=${size//\?/null}
    list+="${list:+,}$(printf '{"id":"%s","name":"%s","runs":"%s","download":%s,"disk":%s%s}' "$id" "${ENGINE_NAME[$id]}" "${ENGINE_RUNS[$id]}" "${size%/*}" "${size#*/}" "${reason:+,\"reason\":\"$(tr -cd '[:alnum:] .,()-' <<<"$reason")\"}")"
  done
  for id in "${WANTED[@]}"; do wanted+="${wanted:+,}\"$id\""; done
  locked=$(engines_locked)
  printf '{"asked":%s,%s"engines":[%s],"wanted":[%s]}\n' "$([[ $ENGINES_ASK == 1 ]] && echo false || echo true)" "${locked:+\"locked\":\"$locked\",}" "$list" "$wanted"
}

# The base images engine $1 is built on, by digest: its Dockerfile's and its
# service's in the compose files. Maya's are pinned by tag.
engine_bases() {
  local dir=$1 service=$1
  case $1 in
    kokoro) dir=speech service=speech ;;
    qwen-tts) dir=speech-qwen service=speech-qwen ;;
    maya) echo "nvidia/cuda:$(sed -n 's/^ARG CUDA_VERSION=//p' vllm/Dockerfile.maya)-"; return ;;
  esac
  {
    cat "$dir"/Dockerfile
    awk -v s="$service" '/^  [a-z-]+:/ { on = $1 == s ":" } /^[a-z]/ { on = 0 } on' compose*.yaml
  } | grep -oE 'sha256:[0-9a-f]{64}' | sort -u || true # one that names no digest has no base to look for
}

# An engine taken out leaves more than its image, which install.sh removes:
# its volume of caches, and the layers it was built from in Docker's build
# cache, which hold as much as the image did. Only layers built on this
# engine's own base images go, never a prune, which would take other
# programs' cache too; a base another engine here is built on stays.
forget_engines() {
  local id gone=() bases keep ids volume
  for id in ${OLD_WANTED//,/ }; do [[ " ${WANTED[*]} " == *" $id "* || -z ${ENGINE_NAME[$id]:-} ]] || gone+=("$id"); done
  (( ${#gone[@]} )) || return 0
  for id in "${gone[@]}"; do
    case $id in vllm) volume=vllm-cache ;; maya) volume=maya-packs ;; *) continue ;; esac
    volume=$(docker volume ls -q --filter label=com.docker.compose.project=lyrica-host --filter "label=com.docker.compose.volume=$volume")
    [[ -z $volume ]] || docker volume rm $volume >/dev/null || say "The volume $volume stayed: something still uses it."
  done
  keep=$({ cat Dockerfile llamacpp/Dockerfile | grep -oE 'sha256:[0-9a-f]{64}'; for id in "${ACTIVE[@]}"; do engine_bases "$id"; done; } | sort -u)
  bases=$(comm -23 <(for id in "${gone[@]}"; do engine_bases "$id"; done | sort -u) <(printf '%s\n' "$keep"))
  [[ -n $bases ]] || return 0
  if ! ids=$(docker buildx du --verbose | build_cache_on $bases); then
    say "Docker's build cache couldn't be read, so the layers ${gone[*]} was built from stay in it. docker builder prune removes them."
    return 0
  fi
  for id in $ids; do docker builder prune -af --filter "id=$id" >/dev/null || say "Build cache $id stayed."; done
}

# Of `docker buildx du --verbose`, the records pulled from the base images given and every one built on them, the latest first:
# a record goes only once none builds on it.
build_cache_on() {
  awk -v want="$*" '
    BEGIN { n = split(want, base, " ") }
    /^ID:/ { id = $2; order[++count] = id; listing = 0; next }
    /^Parents:/ { listing = 1; next }
    listing && $1 == "-" { parents[id] = parents[id] " " $2; next }
    { listing = 0 }
    /^Description:[ \t]*pulled from/ { for (i = 1; i <= n; i++) if (index($0, base[i])) { if (!(id in mine)) found[++f] = id; mine[id] = 1 } }
    END {
      do {
        more = 0
        for (i = 1; i <= count; i++) {
          if (order[i] in mine) continue
          k = split(parents[order[i]], p, " ")
          for (j = 1; j <= k; j++) if (p[j] in mine) { mine[order[i]] = 1; found[++f] = order[i]; more = 1; break }
        }
      } while (more)
      for (i = f; i; i--) print found[i]
    }'
}
