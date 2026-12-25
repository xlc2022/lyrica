# Which engines this host has (README.md, "Engines"). Sourced by install.sh,
# from host/, after it knows the GPUs: VENDOR, AMD_BACKEND, CAPS (the NVIDIA
# cards' compute capabilities), DRIVER, CMP, CMP_ONLY and CMP_IMAGES (images go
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

# An engine that isn't a choice here: llama.cpp always runs, a CMP 100-210
# decides which of ComfyUI and stable-diffusion.cpp makes images, and
# whisper.cpp is for hosts with a CMP, which vLLM can't use.
engine_hidden() {
  case $1 in
    llamacpp) return 0 ;;
    comfyui) [[ $CMP_IMAGES == 1 ]] ;;
    sdcpp) [[ $CMP_IMAGES == 0 ]] ;;
    whispercpp) [[ $CMP == 0 ]] ;;
    *) return 1 ;;
  esac
}

# Why this machine can't run engine $1; nothing when it can.
engine_refused() {
  case $1 in
    kokoro) return 0 ;;
    comfyui|vllm) [[ $VENDOR == nvidia || $VENDOR:$AMD_BACKEND == amd:rocm ]] || { echo "needs an NVIDIA GPU, or AMD with ROCm"; return 0; } ;;
    *) [[ $VENDOR == nvidia ]] || { echo "needs an NVIDIA GPU"; return 0; } ;;
  esac
  case $1 in
    whispercpp) [[ $CMP == 1 ]] || echo "runs beside a CMP 100-210 only" ;;
    vllm) [[ $CMP_ONLY == 0 ]] || echo "can't run on a CMP 100-210" ;;
    koharu)
      # No capability read isn't a reason: nvidia-smi may not name it.
      [[ -z $CAPS ]] || awk -v caps="$CAPS" 'BEGIN { n = split(caps, c, " "); for (i = 1; i <= n; i++) if (c[i] + 0 >= 7.5) exit 0; exit 1 }' ||
        echo "needs an NVIDIA GPU of compute capability 7.5 or newer" ;;
    maya) [[ -n $DRIVER && ${DRIVER%%.*} -ge 580 ]] || echo "needs NVIDIA driver 580 or newer (this host has ${DRIVER:-none})" ;;
  esac
}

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
      elif ! engine_hidden "$id" && [[ -z $(engine_refused "$id") ]]; then want_engine "$id"
      fi
    done
  elif [[ -z $(engine_refused comfyui) ]]; then want_engine comfyui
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
  local root
  root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null) || return 0
  [[ -n $root ]] && df -Pk "$root" 2>/dev/null | awk 'NR == 2 { print int($4 / 1048576) }'
}

# The question: a list to tick by number, until Enter. A host that has engines
# already isn't told a download size, since they may be here.
ask_engines() {
  local id reason mark size n answer total free choices line='%4s  %s %-21s%-31s%8s%8s%s\n'
  free=$(docker_free) || free=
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
    read -r -p "Number to change, Enter to install: " answer || answer=
    [[ -n $answer ]] || return 0
    if [[ ! $answer =~ ^[1-9][0-9]?$ ]] || (( answer > ${#choices[@]} )); then say "Type a number from 1 to ${#choices[@]}, or Enter."; continue; fi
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
