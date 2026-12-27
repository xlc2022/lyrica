# Lyrica model host

Run text, speech, image and video models on a Linux GPU machine.
The host runs as a Docker Compose stack. You can connect several Lyrica
servers and Linux desktop clients to the same host. Each client pairs
separately and connects with mutual TLS.

[Set up your first host](../docs/guides/model-hosts.md) ·
[Connect Lyrica Local](../docs/guides/local-client.md#first-start) ·
[Manage a host](../docs/guides/host-operations.md)

| Reference | Contents |
| --- | --- |
| [Dashboard](#the-dashboard) | Sign in, configure models and manage downloads |
| [Models and GPUs](#models-and-gpus) | Placement, memory and scheduling |
| [Pairing](PAIRING.md) | Verify keys and establish trust |
| [Host API](API.md) | Routes, credentials and request formats |
| [Data retention](#what-a-request-leaves-behind) | Prompt caches, temporary files and swap |

## Install

On Debian or Ubuntu, install the GPU driver, Git, iptables and Docker
with the Compose plugin. Use Docker's iptables firewall backend. The
stack requires Docker. For NVIDIA, install `nvidia-container-toolkit`.
On [NixOS](#on-nixos), enable the host module first.

Check the [storage and network requirements](../docs/guides/host-installation.md).
Then run these commands on the GPU machine.

```sh
git clone https://github.com/xlc2022/lyrica && cd lyrica
host/install.sh
```

The installer checks the GPU, driver and container runtime. Enter a
host name, private LAN address and models directory, then choose the
[engines](#engines). The installer
saves these values in `host/.env`, builds and starts the stack, then
offers to set a dashboard password. Record the dashboard address and
certificate fingerprint.

[Open the dashboard](#the-dashboard) and [pair a client](#pairing).
To change the configuration, rerun `install.sh` in the active release
directory. Run `host/install.sh --help` to list the options.

Updates discard obsolete images from this stack. A rollback rebuilds
or downloads them again.

### Engines

An engine is a server that runs one kind of model. `engines.conf` lists
them, with the sizes `install.sh` shows. llama.cpp is on every host with a
GPU. The others are a choice:

| ID | Runs | Needs |
|---|---|---|
| `comfyui` | Images and videos | NVIDIA of compute capability 7.5 or newer with driver 580 or newer, or AMD with ROCm. On a host with only CMP 100-210s, stable-diffusion.cpp (`sdcpp`) takes its place. |
| `vllm` | Safetensors models, dictation | NVIDIA of compute capability 7.5 or newer with driver 580 or newer (570 or newer on a data-center card), or AMD with ROCm |
| `whispercpp` | Dictation | NVIDIA, compute capability 7.0 or newer |
| `kokoro` | Kokoro voices | Any host. It runs on the CPU without an NVIDIA GPU. An NVIDIA GPU needs compute capability 7.0 or newer. |
| `qwen-tts` | Qwen3-TTS voices | NVIDIA, compute capability 7.0 or newer. A Blackwell card needs driver 580 or newer. |
| `koharu` | Image translation | NVIDIA, compute capability 7.5 or newer, with driver 580 or newer |
| `maya` | Large GGUF models ([Project Maya](#project-maya)) | NVIDIA, compute capability 7.5 or newer, with driver 580 or newer |
| `strata` | Muse Glimmer 1.5 30B ([Strata](#strata)) | A V100-class NVIDIA card: compute capability 7.0, such as a V100 or an unlocked CMP 100-210 |

CUDA 13 needs driver 580, and has no kernels for a card below 7.5. On an
older driver or card, llama.cpp, dictation with whisper.cpp and voices
still run. With a data-center card and a GeForce card on driver 570 to 579,
only the data-center card can run vLLM.

- `install.sh` shows a numbered list with sizes. A number adds or removes
  an engine. Enter installs. A new host starts with images only. On a new
  host, `d` leaves the choice for later: llama.cpp alone runs, `.env` gets
  `ENGINES_ASK=1`, and the dashboard and Lyrica's pairing page ask.
- `--engines comfyui,vllm` sets the full list with no question, and
  `--engines ''` is llama.cpp alone. `--yes` keeps the current list.
- To install or uninstall an engine later, use **Engines** on the dashboard,
  or **N engines** on the host card in Lyrica (Models → Hosts and
  endpoints). [What the updater does](#a-change-of-engines) is below. Or run
  `install.sh` again.
- An uninstalled engine's container, image and cache volume (`vllm-cache`,
  `maya-packs`) go. So do the layers in Docker's build cache that were built
  on its base images, unless another engine here uses the same base. Other
  build cache stays. Model files and their settings stay. A request to such
  a model fails and says which engine is not installed. Its row on the
  dashboard and in Lyrica says so too, with **Install <engine>…**.
- The download pages also list the starters of engines that can be installed.
  One confirmation downloads such a starter and installs its engine.
- `ENGINES` in `.env` keeps the choice, and each update keeps it. A host
  from before this choice keeps each engine it had.
- `COMPOSE_PROFILES` in `.env` has the engines of the choice that this
  machine can run. Each engine's service is behind the profile of its ID,
  thus the others are neither pulled, built nor started. host-api gets the
  same list as `ENGINES` (`src/engines.ts`).
- If the hardware cannot run an engine of the choice, `install.sh` says why
  and omits it. The choice stays for when the hardware can.
- On NixOS, `services.lyrica-host.engines` can set the list. Run
  `install.sh` again after a rebuild that changes it.

To add an engine to the harness: a row in `engines.conf`, its service with
the profile, its hardware needs in `engines.sh`, its ID in
`src/engines.ts` and its backend in `src/main.ts`.

### Updates

The harness updates a host to match its own build: a tagged release, or the
latest merge (a commit on `main` with no tag).

#### The updater

On systemd machines, `install.sh` installs the updater:

- a copy of `update.sh` at `/usr/local/sbin/lyrica-host-update` (an update
  never replaces it)
- `lyrica-host-update.path`, which runs the updater as root when host-api
  writes a request into `/var/lib/lyrica-host-update/inbox/`: an update
  (`request.json`) or the person's delete of a model file outside
  `lyrica/` (`delete.json`, `{ "id", "path", "root"? }`; `root` is an
  extra folder's host path, which must be a `MODELS_EXTRA` path in `.env`
  whose marker names it). For a delete, root
  checks the path again (relative to that models folder, not in
  `lyrica/`, no `..`, no symlink on any part, a regular file, still inside
  the folder once resolved), removes it, and answers in
  `status/delete.json` with the id and any error. Each folder from the
  models folder down to the file must belong to root or the models
  folder's owner, with no group or other write, so nobody else can swap a
  folder for a link between the check and the delete. `lyrica/` is
  fetch's, so fetch deletes there. A delete runs nothing else.
- The updater never replaces itself, so an existing host gets deletes
  outside `lyrica/` only after `install.sh` runs again (on NixOS, a
  rebuild).

On NixOS, the module declares the same updater from the Nix store, with a
fixed PATH, and its units (On NixOS below). `install.sh` sees the path unit
and does the other steps.

#### Where the updater gets the code

host-api keeps no route out. The updater fetches `main` and the `update/*`
tags into its own repository there.

- **Public repository.** While the repository is public, the updater
  fetches through HTTPS with no key. `install.sh` checks this with
  `git ls-remote` without credentials.
- **Private repository.** In other cases, the updater uses SSH with a
  read-only deploy key, `/etc/lyrica-host/deploy-key`. `install.sh` makes
  the key and prints it the first time. Add it to the repository as a
  deploy key.
- `LYRICA_REPO` sets a different repository URL. An `ssh` URL gets the key.
- A new run of `install.sh` moves an existing updater between the two.

#### What an update does

1. The updater refuses these: a tag that is not annotated or is not on
   `main`, a tag that does not point at the commit that Lyrica named with
   it, and a commit that is not on `main`. A commit alone (the latest
   merge) gets the label `main` and is installed as version
   `main-<commit>`. A tag `update/<name>` is installed as version
   `<name>`. A host that install.sh installs from a checkout gets the
   version from `git describe --tags --match 'update/*'`, without
   `update/`. This is the same rule as lyricad (docs/daemon.md,
   "Updates").
2. It pauses the host. Jobs in progress complete, in a maximum of 10
   minutes. If they do not, nothing changes.
3. It unpacks the release from its own repository into a root-owned tree,
   `/opt/lyrica-host/<commit>`.
4. It copies `.env` from the installed folder.
5. It runs the `install.sh --yes` of that tree.
6. It waits a maximum of 5 minutes until host-api answers with the new
   commit. If host-api does not, the updater installs the commit before
   from its own tree in the same manner.
7. The host resumes unless it was paused before.

Root never runs code from your checkout. It only reads the `.env` of the
checkout. Root trusts the settings in it (the models folder, the addresses)
as you selected them at install.

#### A change of engines

host-api asks the updater for the full list, by ID (`{ "engines":
"comfyui,kokoro" }` in `request.json`). By hand: `sudo lyrica-host-update
--engines comfyui,kokoro`.

1. The updater refuses a name that is not in the `engines.conf` of the
   installed release, and a host whose NixOS configuration sets the list.
2. For a new engine, it unpacks the running commit into a tree of its own
   and runs `install.sh --prepare` there. This checks that the drive with
   Docker's images (the folder of containerd with its image store) has room
   for the new engines, then downloads or builds their images. The host
   continues to serve. If this fails, nothing changes.
3. It pauses the host and installs the same commit with the new list, as an
   update does. If host-api does not answer with those engines in 5 minutes,
   the updater goes back to the list before.

A run that is cut off can leave the new list in `.env` while the old engines
run. The same request then installs them again, because the updater and
host-api compare the list with the engines that run also.

`install.sh` writes `status/engines.json`: the engines that this machine
offers, their sizes, why it cannot run some of them, and whether the choice
can be changed from host-api. It cannot when the NixOS configuration sets it,
or when the installed updater is from before these requests. The updater
never replaces itself, so on an existing host run `install.sh` by hand once
(on NixOS, rebuild with this release first).

#### After an update

Only the tree in operation and the tree that it replaced are kept. The tree
in operation is the installed folder from then on.

- To change a setting, run `sudo ./install.sh` there. The tree belongs to
  root, and it keeps the release records of `.env`.
- To go back to your checkout, run `git pull && host/install.sh` in the
  checkout.

#### Progress and failures

- The progress is in `/var/lib/lyrica-host-update/status/state.json` and in
  the status of the host.
- To run an update by hand: `sudo lyrica-host-update --tag update/<name>`,
  or `--commit <sha>`.
- A run that is stopped before it completes (`systemctl stop`, a kill)
  records `failed` with `stopped` and resumes the host.
- host-api refuses requests while the file shows a step. A run that died
  fully (a reboot) can leave a step, and the host paused. It also leaves
  the file `/var/lib/lyrica-host-update/running`, which makes
  `lyrica-host-update.path` start the updater again, after a reboot also.
  That run records `failed` with `stopped`, and resumes the host unless it
  was paused before the update. If the host came up on the new release, that
  run also records its tree as the installed one. A run of `install.sh` by hand clears the
  step also, when no update holds the lock of the updater.

### On NixOS

On NixOS, a script cannot install packages or units. Thus the `model-host`
module of the flake declares what `install.sh` needs:

- Docker (iptables backend), the GPU driver, `iptables`, `git`, `curl` and
  `jq`
- the models folder
- `lyrica-host-egress.service`, `lyrica-host-lan.service` and `.timer`
- the updater (Updates above): `lyrica-host-update` from the store,
  `lyrica-host-update.service` and `.path`, and the folders of the updater

The updater has a fixed PATH that holds each command that `update.sh` and
`install.sh` run (`host/test/updater-path.test.ts` checks it).
`services.lyrica-host.updates.enable = false` omits the updater.

#### Set up the host

1. Add the module to the flake configuration of the machine, adjacent to
   `services.lyrica` if Lyrica also runs there:

   ```nix
   inputs.lyrica.url = "github:xlc2022/lyrica";
   # in nixosSystem's modules:
   lyrica.nixosModules.model-host
   {
     services.lyrica-host.enable = true;
     services.lyrica-host.gpu = "nvidia";      # or "amd", or "none"
     services.lyrica-host.checkout = "/srv/lyrica-host"; # where you clone the repo
     services.lyrica-host.modelsDir = "/srv/models";     # the default; created if missing
     # services.lyrica-host.extraModelsDirs = [ { name = "nvme2"; path = "/mnt/nvme2/models"; } ];
     nixpkgs.config.allowUnfree = true;        # NVIDIA's driver is unfree
     users.users.you.extraGroups = [ "docker" ]; # the user who runs install.sh
   }
   ```

2. Run `sudo nixos-rebuild switch --flake .#<machine>` from the folder of
   your system configuration.
3. Clone the repo to `checkout`. Never use `/opt/lyrica`, which belongs to
   lyricad.
4. Run `host/install.sh` from the checkout, as on Debian. Give it the same
   models folder as `modelsDir`. The module creates that folder and its
   `lyrica/` subfolder. With `extraModelsDirs`, install.sh reads the extra
   folders from the module (`/etc/lyrica-host-folders`) and makes their
   `lyrica/` and markers; Docker waits at boot for their drives to mount
   (`WantsMountsFor=`). Run install.sh again after a rebuild that changes
   them.

Keep the two folders apart. The Lyrica checkout has a `flake.nix` of its
own, which is not a system configuration. Thus never run `nixos-rebuild` or
`nix flake update` from it.

#### GPUs

- **`gpu = "nvidia"`.** The driver uses the open kernel modules of NVIDIA
  (Turing or newer). Set `hardware.nvidia.open = false` for older cards
  (`cmpUnlock` does this). Docker reaches the GPUs through the CDI devices
  of the container toolkit: `install.sh` sees the CDI spec and adds
  `compose.cdi.yaml`.
- **`gpu = "amd"`.** `amdgpu` loads at boot. ROCm and Vulkan come in the
  images.
- **In a VM.** Pass the full GPU through. On Proxmox, this is a PCI device
  with All Functions and PCI-Express on a q35 machine.

#### Upgrades on NixOS

To upgrade, use **Update** in the Models page of Lyrica, as on Debian, or
run `git pull && host/install.sh` in the checkout.

- After the first update, the host runs from `/opt/lyrica-host/<commit>`.
  The egress unit runs the `egress.sh` of that tree. It reads
  `/var/lib/lyrica-host-update/current`, and falls back to `checkout`.
- The updater itself changes only with a `nixos-rebuild`, never with an
  update.

### gpu-unlock

This is optional, for GeForce RTX 20/30/40 cards. It gives full-rate
FP16/BF16 tensor math, unlocked at boot by the kernel module of
[gpu-unlock](https://github.com/Zagitta/gpu-unlock).

- **On NixOS,** `services.lyrica-host.gpuUnlock.enable = true` builds the
  module for the configured kernel. It adds the firmware of NVIDIA and the
  module to the initrd. Thus the module runs before `nvidia`, which loads
  in stage 2. It also sets `gpu_unlock.targets=all`.
- **On Debian or Ubuntu,** `host/gpu-unlock.sh` builds the DKMS packages of
  upstream and adds the parameter to GRUB. `--remove` undoes it.
- `install.sh` and updates never run it.
- The two pin the same upstream commit and NVIDIA inputs
  (`nix/gpu-unlock.nix`). Change them together.

See [Full-rate tensor math](../docs/guides/host-gpus.md#full-rate-tensor-math).

### CMP 100-210 unlock

This is optional, for a CMP 100-210 (`10de:1df4` or `10de:1d84`). It gives
full-rate tensor cores and PCIe Gen3. It is applied at each boot by
[cmp100-unlock](https://github.com/mintoriakamoto/CMP100-210xFULLTENSORSxGEN3x1)
and lost at power-off.

**How it operates.** Its unit runs before Docker. It gives the card to
nouveau with signed firmware payloads that are derived from the stock
payloads. Then it gives the card back to `nvidia`.

- It needs the proprietary kernel modules of NVIDIA, and Secure Boot off.
- It prevents `nouveau` and `nvidia_drm` from loading by themselves. Thus
  the CMP cannot drive a display.
- The images check the rate at each start (above). Thus nothing else
  changes.

**On Debian or Ubuntu,** `host/cmp-unlock.sh` fetches the pinned commit and
runs the `install.sh` of upstream. It adds a drop-in that starts
`nvidia-persistenced` again after a run that it refuses (upstream leaves it
stopped). `--remove` undoes it.

- `install.sh` offers it on such a host until it is installed. With
  `--yes`, it offers it only when `--cmp-unlock` is given.
- Updates never run it.

**On NixOS,** `services.lyrica-host.cmpUnlock.enable = true` does these
things:

- It builds the hook for the configured kernel.
- It builds the payloads from the firmware of nixpkgs (checked against the
  hashes of upstream).
- It selects the 580 driver (the last for Volta) with the proprietary
  modules.
- It runs the script while the kernel reads firmware from a copy in `/run`
  for the run, because the store is read-only.

The two pin the same upstream commit (`nix/cmp-unlock.nix`). Change them
together.

### Project Maya

This is optional, for DeepSeek V4.1 Flash, GLM-5.3 (744B), GLM-5.3-Flash
and Mistral 5 Nano on NVIDIA cards ([engine notes](../docs/briefs/maya-engine.md)).

**DeepSeek V4.1 Flash 1214 Maya-S** includes six
[GGUF shards](https://huggingface.co/peasantsmith/DeepSeek-V4.1-Flash-1214-Maya-GGUF/tree/318f8d53de5c915e23bdbf1c9cb1d5e7336a256e),
the vision tower, DSpark XS2 drafter and refusal direction. The 11 files
total 315.8 GB. Use a fast SSD for the 161.3 GB Engram tables Maya reads
on demand. Allow about 155 GiB for the other weights, the 256K context
cache and working space. Two 96 GiB cards should suffice. Allow more
memory for longer contexts or simultaneous requests.

The [Maya-S defaults](https://github.com/mw00/project-maya/blob/48e7fc22b7821641eaef1f323f15aa414a63a418/tools/maya_quants.py)
are temperature 1.0, top-p 1.0 and high reasoning. Maya's Balanced
preset for 1214 applies only to Maya-XS. A request can override the
defaults.

The GLM starters are "GLM 5.3 Flash Maya-L" (Maya's largest quant of GLM-5.3-Flash, 157.5 GB, which two
96 GB cards hold whole) and "GLM 5.3", in two
variants: Maya-XS (Maya's own quant, 170.0 GB) and IQ2_M (unsloth's,
238.6 GB, closer to the original). On two 96 GB cards Maya-XS stays in
VRAM, and IQ2_M keeps about 57 GB of its experts in Maya's own RAM, which is
slower.

**Mistral 5 Nano** (Mistral's NemoChonk-Nano-95B-A7B-Preview) has three
variants from
[one repository](https://huggingface.co/peasantsmith/NemoChonk-Nano-95B-A7B-Preview-Maya-GGUF/tree/89cb2ae0efe74029f0112f2d41bcd91a1a1f5025).
Each includes the built-in MTP block, and its download adds the 3.3 GB
vision projector and the refusal direction, which all three share.

| Variant | Weights | Memory, GPUs and RAM together | Against the original weights |
|---|---|---|---|
| Maya-L | 60.0 GB | 72-80 GB | The original weights |
| Maya-M | 45.9 GB | 56-64 GB | Same next token 95.0% of the time |
| Maya-S | 38.6 GB | 48-56 GB | Same next token 92.7% of the time |

The memory is from Maya's
[MEMORY.md](https://github.com/mw00/project-maya/blob/48e7fc22b7821641eaef1f323f15aa414a63a418/docs/MEMORY.md),
the agreement from the model card.

**Companions.** The extra files Maya wants beside a family's models (the
vision files, the DSpark drafter and the refusal direction) are listed in
[starters/companions/](starters/companions/), one file per family. A Maya
starter names its companion; its download fetches the companion's files
too, and the size it shows includes them. When a model loads, the host
reads the same files to see whether the drafter and vision are complete
and where the direction is. Maya-XS and IQ2_M share GLM-5.3's direction
from the Maya-XS repository.

**Install.**

- Choose the engine `maya` ([Engines](#engines)). `install.sh` adds
  `compose.maya.yaml`, and `.env` keeps the CUDA architectures of the GPUs
  of compute capability 7.5 or newer (`MAYA_ARCHS`).
- It needs such a GPU and NVIDIA driver 580 or newer (CUDA 13). On another host
  `install.sh` says why and omits it.

**The image.** The host uses [Dockerfile.maya](vllm/Dockerfile.maya) to build the three
language engines and the Flash image encoder from
[mw00/project-maya](https://github.com/mw00/project-maya), pinned to one
commit (v1.2.35), for the GPUs of this host. The image runs below
`vllm/supervisor.py` (`ENGINE=maya`): models network, no logs, no core
dumps, the savings ledger off (`MAYA_SAVINGS_PATH=off`) and no update check.

**Which models it serves.** On a host with Maya, a DeepSeek V4.1 GGUF
(`general.architecture` `deepseek41`), a GLM-5.3 GGUF (`glm-dsa`) and
Maya's own quants of GLM-5.3-Flash (`glm5-next` with a `maya.recipe` key)
and Mistral 5 Nano (`nemochonk` with `general.quantized_by` "Maya")
are served by Maya, not by llama.cpp. Other GLM-5.3-Flash and Mistral 5
GGUFs, Mistral 5 Flash included, stay on llama.cpp, which reads their
vision projector.

- The first load packs the GGUF into the `maya-packs` volume. A later load
  reuses the pack while the files and the Maya commit are unchanged.
- DeepSeek V4.1 runs on Maya's `maya-ds4` engine, packed by its
  `pack_gguf.py`, with `--tp 1` (layers split across the cards). The pack
  indexes the vision tower and drafter when both files of each are present.
- GLM-5.3 uses `maya` and `iq_pack.py`. Its pack sits beside links to the
  shards. The attention cache stays in VRAM (INT8, 64,352 bytes a token).
  The defaults are temperature 1.0, top-p 0.95 and Max thinking.
- GLM-5.3-Flash uses the same engine with a window of its RAM cache in
  VRAM (`--kv-streaming on`). Maya-L includes a vocabulary file and
  projector for the separate `maya-vision` encoder.
- Mistral 5 Nano uses `maya-nemochonk`, which reads the GGUF in place: its
  folder in `maya-packs` holds only the tokenizer. The engine reads
  pictures itself, and holds no GPU memory for that between pictures. The
  attention cache takes 11,520 bytes a token on each GPU at most. Past
  256K, a blank context length uses only the VRAM the weights leave free.
  The defaults are temperature 1.0, top-p 1.0, min-p 0.005 and High
  thinking.
- It takes the GPUs that allow llama.cpp, whole, and fits itself to their
  free memory. Thus nothing else loads beside it: load or pin the
  embedding and reranker models first, or a later one unloads it.
- The GPU selection, context length and Parallel (1–8) apply to all Maya
  models. Clear **Context length** to fit the largest window at the
  next load. The host budgets one full cache per parallel chat.
  **Vision** starts on where supported. **MTP drafting** follows
  Maya's GPU policy for GLM models with NextN layers. Forcing it on needs
  Parallel set to 1. For Mistral 5 Nano, Automatic is on, except
  on a single card under 60 GiB, where Maya measured slower replies.
  A blank Parallel gives one slot when drafting and follows the usual
  context thresholds when drafting is off. Setting Parallel above 1
  disables automatic drafting.
- **DSpark drafter → Automatic** runs Maya's calibration on the first
  load. It keeps drafting if it gains more than 5%. Allow 10–30 minutes.
  The host caches the decision and both speeds in `maya-status` for the
  same files, GPUs and engine arguments. A failed calibration turns off
  drafting for that load. **On** and **Off** skip calibration.
- Each starter includes a matching refusal direction. The two full GLM
  variants share one. Maya, Lyrica and Lyrica Local default to ablation
  on. A request can turn it off. See [Maya settings and upgrades](../docs/guides/host-library.md#set-up-a-maya-model).
- Lyrica and the dashboard name its server "Maya".
- Maya plans its own system RAM (locked, `memlock` unlimited). The host's
  System RAM allowance does not limit it.
- Compose sets `MAYA_DS4_SLOT_KEEP=0` to keep DeepSeek from saving
  conversation checkpoints to disk. Those files would include the
  conversation's token IDs. With refusal ablation on, DeepSeek skips
  these checkpoints even if the engine allows them. A matching chat
  can still reuse its live state. After a restart or when another chat
  replaces that state, DeepSeek reads the prompt again.
  `MAYA_NC_SLOT_KEEP=0` does the same for Mistral 5 Nano.
- Mistral 5 Nano's engine is under the Project Maya Attribution License
  1.0. Its notice: "Mistral 5 Nano engine by Peasant Smith / Project Maya -
  https://github.com/mw00/project-maya".
- The commit pin does not make the image reproducible: the build
  installs its Python packages without versions and takes the CUDA base
  image by tag.

### Strata

The engine `strata` runs Muse Glimmer 1.5 30B on one card of compute
capability 7.0, with 16 GB or more. Its settings are for this V100 build only. The reasons, sources and open tests are in
[its brief](../docs/briefs/strata-engine.md).

- **Which models.** A Muse Glimmer GGUF (`muse-glimmer`) that one such card
  holds whole with its drafter. The card must allow llama.cpp and not be
  excluded. Larger quants keep llama.cpp. The
  starters are Muse Glimmer 1.5 30B IQ3_XXS and Abliterated IQ3_XXS.
- **The image** ([strata/Dockerfile](strata/Dockerfile)) holds Strata at one
  commit, the V100 patch of strata-v100 and our `checkpoint.patch`. CI
  publishes it. `install.sh` builds it only when it cannot be pulled.
- **It runs** through `vllm/supervisor.py` (`ENGINE=strata`), as Maya does:
  the models network, no logs, no core dumps, a read-only root.
- **Context length.** Left blank: up to 200K with **KV cache** F16, or 256K
  with Q4_1. A card with room, such as a 32 GB V100, gets 256K with F16 too.
  Q8_0 is slow on these cards. The host refuses a context that
  the card cannot hold.
- **Vision** starts on when the card has room to read pictures (5 GiB beside
  the model, its drafter and its context). On a 16 GB card only the processor
  can read them, which takes minutes, so Vision starts off there. The drafter
  is on by itself on every card.
- **With other GPUs.** Exclude the V100-class card, or stop it from allowing
  llama.cpp, and llama.cpp serves these files on your other GPUs. This applies
  at once, without a restart. A loaded model stays where it is until it unloads.
- **Settings saved for llama.cpp** stay saved when Strata takes the file.
  Strata does not use those that it cannot take: a Q4_0 cache becomes F16, and
  a placement on several GPUs becomes Auto. Saving new settings drops them.
- **One request at a time.** Others wait. The model runs alone on its card: the
  host unloads the other models on it first, and unloads Strata before it loads
  another model there. Pinned models and a loaded embedding model or reranker
  stay, and shorten the automatic context.
- **Pictures on the processor** take no GPU memory, but they are slow. On a
  four-core processor, 256 px took 77 seconds and
  512 px took 5 minutes. Larger pictures are scaled down to 896 px, which
  takes approximately 26 minutes. The same picture is not read twice.
- **Picture limits.** A request takes up to four pictures of 8 MiB each, and no
  GIFs. host-api sends the four newest of a conversation, and puts a line that
  says so in the place of each older one. Strata ends an engine that says nothing for 300 seconds, so the host
  sets four hours (`engine_silence_s: 14400`). An engine that has stopped
  working is still ended after 90 seconds.
- **All layers on the GPU.** `GLIMMER_KV_RESIDENT=13` keeps the 13 layers with a
  full cache there. The engine would otherwise put some in system RAM.
- **Drafting** uses the DFlash drafter and is exact: it changes the speed and
  not the text.
- **Conversations.** The engine keeps one. A request from another chat
  replaces it, and the first chat is then read again from the start. So is a
  chat with a picture, on each turn.
- **A copy in system RAM.** `checkpoint.patch` keeps the last tokens of the
  conversation's cache, approximately 180 MiB of locked RAM and never on disk.
  Thus a changed reply or a **Stop** does not make the engine read everything
  again.
- The host cannot erase the conversation or that copy on request. They stay in
  memory until the next conversation or an unload.

### GPU P2P

A model that is divided across GPUs (vLLM, tensor parallel or
pipeline parallel) has its cards copy to each other directly.

On some machines those copies hang. An example is a desktop board whose
IOMMU translates ("Default domain type: Translated" in `dmesg`). A load
then stops at "Init parallel begin".

- `host/install.sh --no-gpu-p2p` sets the copies to off. `.env` keeps
  `NCCL_P2P_DISABLE=1`. vLLM runs with `--disable-custom-all-reduce`. The
  cards exchange data through host memory, which is slower.
- `--gpu-p2p` sets P2P to on again.
- As an alternative, the kernel option `iommu=pt` frequently lets P2P
  operate.

### Uninstall

`host/install.sh --uninstall` removes the host:

- the containers of the stack
- its volumes (the key of the host with them, thus each pairing ends)
- its network and its images
- the egress rules
- the updater, its deploy key and the release trees below
  `/opt/lyrica-host`
- on Debian or Ubuntu, the units

**What stays.**

- Images are removed by ID or name without `--force`. Thus an image that a
  different container uses stays.
- Nothing is pruned: the build cache of Docker and the images of other
  programs are not touched.
- The own model files of the operator stay.

**Questions.** The script asks before it starts, and before it deletes the
`lyrica/` downloads of the models folder. `--delete-downloads` deletes
them. `--yes` keeps them unless `--delete-downloads` is also given.

**On NixOS,** the module owns the units and the updater. Remove
`services.lyrica-host` and rebuild.

gpu-unlock and the CMP unlock have their own `--remove`.

### AMD GPUs

ROCm runs llama.cpp, vLLM and images, but only on the GPUs for which its
images are built: gfx908, gfx90a, gfx942, gfx1030 (RX 6800/6900),
gfx1100–1102 (RX 7000), gfx1150–1151 and gfx1200–1201 (RX 9000).

For all other AMD GPUs, such as Vega or a Radeon 780M, `install.sh` selects
**Vulkan**. Vulkan serves llama.cpp models only: no vLLM and no images.

- **`--amd-backend rocm|vulkan`** lets you select one. It is kept in `.env`
  as `GPU_BACKEND`. To go back to the automatic selection, empty it and run
  `install.sh` again.
- **`--hsa-override 11.0.0`** runs a GPU on ROCm as a near GPU that ROCm
  supports: a 780M (gfx1103) as gfx1100. AMD does not support this. It
  operates on some machines and not on others. It applies to each GPU. Thus
  `install.sh` warns when a discrete GPU that ROCm already supports is also
  there. `--hsa-override none` clears it.

#### Integrated GPUs

An integrated GPU has a small BIOS carve-out and can also use shared system
memory (GTT). Which memory a server can use:

| Server | Memory |
|---|---|
| llama.cpp on Vulkan | The two. |
| llama.cpp on ROCm | The two on an APU without a discrete GPU (`install.sh` sets unified memory to on, `compose.apu.yaml`). In other cases, the carve-out. |
| vLLM and images | The carve-out only. |

- On ROCm, an integrated GPU runs llama.cpp only, unless you permit more on
  the dashboard.
- Set what it keeps free on the dashboard, to leave the system sufficient
  memory.
- Adjacent to a discrete GPU, an integrated GPU is omitted until you
  include it.

#### Tailscale options

With `--tailscale NAME`, the stack joins your tailnet as a device of its
own, with the name `NAME`.

- It asks one time for an auth key. The key is removed from `.env` and from
  the environment of the tailscale container after the device joined.
- With `--no-lan` also, the host can be reached only through Tailscale.
- Without `--tailscale`, the host is not on the tailnet, also when the
  machine is. It does not listen on the own Tailscale address of the
  machine.

**SSH.** With `--tailscale-ssh` also (kept in `.env` as `TS_SSH=1` until
`--no-tailscale-ssh`), the device also forwards port 22 to the own sshd of
the machine (`compose.tailscale-ssh.yaml`, `tailscale/serve-ssh.json`).

- This is for a machine with no Tailscale of its own. Lyrica can then add
  it as a machine at `NAME.<tailnet>.ts.net`.
- sshd sees each such login come from the bridge address of the tailscale
  container.
- sshd must listen on the Docker bridge. The default (all addresses) does.

## The dashboard

| Network | Address | Sign-in |
| --- | --- | --- |
| GPU machine | `http://127.0.0.1:7236` | No password |
| LAN | `https://<LAN address>:7236` | Dashboard password |
| Tailscale | `https://NAME.<tailnet>.ts.net` | Dashboard password |

On the LAN, compare the certificate fingerprint with the one printed
by `install.sh`. The tailnet address uses a Tailscale certificate.
The **Dashboard** link in Lyrica opens the same site in a new tab.

### The password

Set the dashboard password on the GPU machine, either during installation
or under **Password**. Until you set a password, only local access works.

After five failed attempts from one address or 20 in total in a
15-minute window, sign-in is locked for the rest of that window.
The dashboard checks the Host and Origin of requests. A link can open
the page from another site. Actions on it require the same origin.

### The page

Use the navigation on the left or scroll the row of tabs on a phone.
The header shows host status. Use **Pause** to free the GPUs or **Resume**
to accept requests. **⋯** contains **Restart…** and **Sign out**.

| Task | Location |
| --- | --- |
| Set the GPU's servers, reserve memory or exclude the GPU | **Overview → Edit** |
| Rename a copy for all clients | **Text models → ⋯ → Rename…** |
| Change placement, context length or batch size | **Text models → Settings** |
| Install or uninstall an engine | **Engines** |
| Check transfers or resume a download | **Downloads** |
| View model use | **Usage** |
| Revoke a pairing | **Lyrica servers** |

A display name takes effect on the next refresh. It leaves the file,
model ID and running server alone. Clear the field to restore the file
name. Lyrica and Lyrica Local read the same name from the host.

Model settings open with focus on **Close**. Escape returns to the
model list. **Save** applies changes on the next load. For an active
model, **Save and reload** applies the changes immediately.

**Deleting a model removes that copy for all connected clients.**
Unpin the model and turn off API access for it first. In **Text models**,
choose **⋯ → Delete from host…**. This also works for models you installed
by hand. Check the host, folder, files and total size before you confirm.
The row shows **Deleting** while the host unloads the model and removes
its files. If the folder or files have changed, open the dialog again
and review the new list.

For an image or video recipe, use **Image models → ⋯ → Delete…**.
Other recipes keep the parts they share. See
[Delete a model](../docs/guides/model-hosts.md#delete-a-model) for
partial deletions and deletion from Lyrica.

### API access

To use one model from an OpenAI-compatible program, open **API access**,
choose the model and select **Turn on**. Copy the key before leaving
the page. Anyone with this key can use the model. The dashboard displays
it only once.

- On the LAN, use `https://<LAN address>:7237/v1`. Download the host
  certificate and configure your client to trust it. Use `curl --cacert`,
  `SSL_CERT_FILE` for the Python OpenAI SDK or `NODE_EXTRA_CA_CERTS`
  for Node.js.
- On the tailnet, use `https://NAME.<tailnet>.ts.net/v1`. Tailscale
  supplies the certificate.

The model stays loaded while API access is on. The API uses a separate
prompt cache unless you select **Share prompt cache**. On an older
installation, run **Update…** to enable the port in Docker Compose.
See [API access](API.md#api-access) for model-specific requirements.

### Text starters

In **Text models → Download text model**, open **Starters** to select
a model. The host and Lyrica use the same list, one file per starter in
[starters/text/](starters/text/) ([Starter files](#starter-files)). Each
download uses a pinned revision. The Qwen3.5, Qwen3.8 27B and Qwen4
35B-A3B starters run with the sampling of Qwen's cards, one set for
thinking and one for thinking off. Mistral 5 Flash runs with that of
Mistral's card, the Muse starters with that of Meta's cards, and Hy4.1
Flash with that of Tencent's card. The Nemotron starters run with that of
NVIDIA's cards for text.

If a projector or draft download stops, select the starter again and
use the folder that holds the weights. The host downloads the missing
files for that variant. Choosing another projector in **Serving** leaves
the starter’s file list unchanged. A vLLM assistant can live on a separate
drive. Keep all files of the assistant together.

| Starter | What it is |
|---|---|
| Qwen3.8 27B | The UD-Q4_K_M of Unsloth with its vision projector, for a 24 GB GPU. |
| Qwen4 35B-A3B Q3, IQ4_XS and Q4 | The UD-Q3_K_XL, UD-IQ4_XS and UD-Q4_K_XL of Unsloth, each in two parts with the projector, approximately 32, 33 and 37 GB. The second part is the 11.5 GB n-gram table, which llama.cpp reads from the file as necessary. Thus Q3 and IQ4_XS fit a 24 GB GPU (IQ4_XS needs 23 GiB and is closer to the original) and Q4 fits a 32 GB GPU. Each drafts with its own MTP layers. |
| Qwen4 35B-A3B BF16 | The weights without quantisation, in three parts with the projector, approximately 114 GB. The third part is the n-gram table, 41 GB. Thus it needs approximately 71 GiB of GPU memory, a 96 GB card. |
| Qwen4 35B-A3B Unbound Q3, IQ4_XS, Q4, Q6 and Q8 | Unbound 1.4 of nokeep labs: Qwen4 without refusals, with fewer replies in the wrong language and steadier tool calls. Its own GGUFs, each in two parts with the projector: approximately 31, 33, 38, 54 and 61 GB. The second part is the n-gram table. Each drafts with its own MTP layers. They need 21, 23.5, 26, 34 and 40 GiB. Thus Q3 and IQ4_XS fit a 24 GB GPU. A hosted service that offers it must name "Qwen4-35B-A3B-Unbound by nokeep" (its NOTICE). |
| Hy4.1 Flash IQ2_M, IQ3_XXS, Q3, IQ4_XS, Q4, Q6 and Q8 | Tencent Hy4.1 Flash (220B-A12B multimodal MoE, Tencent Hy License 1.0) on llama.cpp, from Xylolabs's GGUFs with the BF16 vision projector: approximately 93, 102, 115, 124, 134, 167 and 203 GB on disk. The second part is the 35.6 GB IQ4_NL Engram table, which llama.cpp reads from SSD as necessary. Thus they need 56, 64, 77, 85, 95, 126 and 160 GiB of memory (IQ2_M and IQ3_XXS fit 16–24 GB GPUs with a system RAM allowance, IQ4_XS fits one 96 GB card, and Q4–Q8 fit two 96 GB cards). |
| GLM 5.3 Flash Q3 | The UD-Q3_K_XL of Unsloth in four parts with its projector, approximately 149 GB, for two 96 GB GPUs. |
| GLM 5.3 Flash Q4 | UD-Q4_K_XL in six parts, approximately 201 GB, for two 96 GB GPUs with a system RAM allowance. |
| GLM 5.3 Flash Maya-L | Four shards, image projector, vocabulary and refusal direction. About 157.5 GB for two 96 GB GPUs. Supports MTP on Maya. |
| GLM 5.3 Maya-XS and IQ2_M | Text only, with built-in MTP and a shared refusal direction. Maya-XS uses four shards (170 GB). Unsloth IQ2_M uses six (239 GB) and keeps some experts in RAM on two 96 GB GPUs. |
| DeepSeek V4.1 Flash 1214 Maya-S | [Project Maya](#project-maya) only. Eleven files, 315.8 GB on SSD, with vision, DSpark XS2 and a refusal direction. |
| Mistral 5 Nano Maya-L, Maya-M and Maya-S | [Project Maya](#project-maya) only. NemoChonk-Nano-95B-A7B-Preview at 63.3, 49.3 and 42.0 GB, with vision, built-in MTP and a refusal direction. |
| Mistral 5 Flash IQ3_XXS | NemoChonk-Flash-422B-A24B-Preview at 3 bits on llama.cpp, with its projector and built-in MTP. Approximately 179 GB, for two 96 GB GPUs. No refusal direction is published for it. The file names no sampling, so the host sets that of Mistral's card: temperature 1.0, top-p 1.0, min-p 0.005, top-k off. |
| Muse Glimmer 1.5 30B Q4, Q8 and BF16 | On llama.cpp, with the vision projector and the DFlash drafter: approximately 19, 36 and 65 GB. Q4 is the quant of Meta, for a 24 GB GPU. Q8 (Unsloth) needs approximately 37 GiB and BF16 65 GiB. |
| Muse Glimmer 1.5 30B IQ3_XXS, and Abliterated IQ3_XXS | [Strata](#strata) only, for a 16 GB V100 or an unlocked CMP 100-210. The 3-bit GSQ-RCO file of ISTA-DASLab, and the edit of Kujirachan with refusals removed from the weights, each with the DFlash drafter and the INT4 projector of Meta: approximately 16 GB. The abliterated one has not been run on Strata yet. |
| Muse Glimmer 1.5 30B Unbound Q4 and Q8 | The same sizes from nokeep labs, with refusals removed in the weights. The refusal direction published for this model needs an option that llama.cpp does not have. |
| Muse Glimmer 1.5 30B NVFP4 and Uncensored NVFP4 | On vLLM, listed only on hosts with NVIDIA GPUs, for a 24 GB GPU: approximately 17 GB with the DFlash drafter of Meta. NVFP4 is fastest on Blackwell. The uncensored one has refusals removed in the weights. |
| Muse Spark Open UD-IQ1_S, and Abliterated | The 816B-A42B at 1 bit on llama.cpp, with its projector. Approximately 178 GB, for two 96 GB GPUs. The abliterated one has refusals removed in the weights. No DFlash drafter that llama.cpp reads is published for it. |
| Nemotron Cascade 3 30B-A3B IQ4_NL and Q8 | NVIDIA's text-only mixture of experts on llama.cpp, from Xylolabs's GGUFs: approximately 19 and 34 GB with a DFlash drafter from another repository. IQ4_NL fits a 24 GB GPU and Q8 needs approximately 34 GiB. NVIDIA publishes no vision encoder or MTP layers for this model. |
| Nemotron Cascade 3 30B-A3B Uncensored IQ4_NL and Q8 | The same sizes and drafter, with refusals removed in the weights (Heretic). |
| Nemotron 3.5 Bolt 74B-A9B IQ2_XXS, Q4 and Q8 | On llama.cpp, with the vision projector and NVIDIA's LiLiCorr drafter, which runs as a DFlash draft: approximately 25, 53 and 82 GB. IQ2_XXS is NVIDIA's own quant for 24 GB. With Vision and MTP both on it needs approximately 25 GiB, so on a 24 GB GPU turn one off or set a system RAM allowance. Q4 needs 52 GiB and Q8 needs 79 GiB. |
| Nemotron 3.5 Bolt 74B-A9B Uncensored IQ1_M, IQ2_XS and Q4 | AtomicChat's GGUFs with their projector, and the same drafter from Unsloth's repository: approximately 25, 32 and 54 GB. Refusals are removed in the weights. IQ1_M needs the same care on a 24 GB GPU. |
| Nemotron 3.5 Super VL 120B-A12B NVFP4 and Q8 | On llama.cpp, with the vision projector and the MTP file: approximately 83 GB, for one 96 GB GPU, and 134 GB, for two. |
| Nemotron 3.5 Super VL 120B-A12B NVFP4 (vLLM) and Uncensored NVFP4 (vLLM) | On vLLM, listed only on hosts with NVIDIA GPUs, for one 96 GB GPU: approximately 75 GB, with the vision encoder and MTP layers inside. The host runs them with the vLLM settings of NVIDIA's card. NVFP4 is fastest on Blackwell. The uncensored one has refusals removed in the weights. |
| Nemotron 3.5 Super VL 120B-A12B Uncensored IQ4_XS and Q8 | The same parts from spiritfather, with refusals removed in the weights: approximately 72 GB, for one 96 GB GPU, and 134 GB, for two. |
| Qwen3.5 9B | Q4_K_M with its projector. |
| Qwen3.5 4B and 2B | Q4_K_M with their projectors, for Look at images. The 2B has the sampling of its card for vision tasks. |
| Qwen3 Embedding 0.6B | Q8_0. |
| Qwen3 Reranker 0.6B and 4B | Q8_0. The 4B is from the conversion of QuantFactory. |
| Voice and dictation models | See [Dictation and read aloud](../docs/guides/host-speech.md). |

Only the starters that the servers of the host run are listed, on a GPU or
on the CPU. A starter with `"vendor": "nvidia"` is listed only on a host with
NVIDIA GPUs. A starter that is too large says so:

- For llama.cpp, it is too large for all the GPUs that permit it together,
  because llama.cpp divides a model across them. The system RAM allowance
  can hold part of the model.
- Maya checks the GPUs and system RAM together. It manages RAM separately.
- For the other servers, it is too large for each one of them.

## The models folder

The models folder is given at install (`--models`, default `/srv/models`)
and mounted read-only into the containers.

- It can be a folder that a different program also uses, such as that of
  LM Studio.
- Its `lyrica/` subfolder must be a folder, not a link.
- It can't be or hold a system folder (`/etc`, `/var/lib`, `/nix` and the like),
  nor be `/home`, `/srv`, `/opt`, `/mnt` or `/media` itself: the updater
  deletes model files under it as root.
- To delete a file outside `lyrica/` from Lyrica, the folders from the
  models folder down to it must belong to root or the models folder's
  owner, with no group or other write. Otherwise the delete is refused.
- `install.sh` gives `lyrica/` to the user of the download service (10001)
  with mode 755. Thus the model servers, which run as other users, can read
  it.

### Extra models folders

A host can read models from up to 8 extra folders on other drives, with
the models folder as one (docs/briefs/models-folders.md):

```sh
host/install.sh --models /srv/models --models-extra nvme2=/mnt/nvme2/models --models-extra /mnt/sata/models
```

- Each `--models-extra` is `name=folder`, or a folder alone, named by its
  last part. A name is a label: 1 to 32 of `a-z 0-9 - _`. The main folder
  is **Main**. `--models-extra ''` removes them all; given once, the list
  replaces the one in `.env` (`MODELS_EXTRA`).
- install.sh refuses a folder that doesn't exist, one inside another, a
  `:` in a path and a `lyrica/` that is a link.
- A model's ID is its path inside whichever folder holds it, so a model
  keeps its ID on any drive. When two folders hold one path, the first
  folder's copy is used and the dashboard lists the duplicates.
- The extra folders mount read-only at `/models-extra/<n>` in every
  service that reads models (`compose.folders.yaml`, which install.sh
  writes), and their `lyrica/` read-write in the download service.
- install.sh writes a marker, `lyrica/.lyrica-folder`, into each folder
  new to the list (every update runs install.sh, so a listed folder with
  no marker stays unmarked and install.sh says it isn't mounted). A drive
  that isn't mounted at start leaves an empty mount point without it:
  the host reads and writes nothing there, Lyrica and the dashboard say
  "Models folder <name> not mounted at <folder>", and its models come back
  once the drive is mounted and the host restarts.
- Downloads go into the folder with the most free space, or the one picked
  in **Folder** (Lyrica's download pages, Upload, Copy to host, the
  dashboard). Headless Koharu's files always go into the main folder.
- Lyrica's Edit on the host card changes the list (as Change below). On
  NixOS, set `services.lyrica-host.extraModelsDirs` instead (On NixOS
  above); Lyrica then shows the folders read-only.

### Change the folder

To change the folder or the extra folders, run `host/install.sh --models
/new/path --models-extra …`, or use **Edit** on the card of the host in the
Models page of Lyrica: its **Models folders** list, then **Change** in the
dialog that says what will change.

host-api cannot mount containers again itself, because it has no access to
the Docker socket. Thus Change goes through the updater (Updates above), as
root.

**Refused folders.** The updater refuses a folder in these cases:

- It does not exist.
- It is a system folder or is in one (`/`, `/etc`, `/usr`, `/var/lib` and
  such folders).
- It holds the own files of the host, or is in them (the installed folder,
  that of the updater, its trees and `/etc/lyrica-host`).
- A different person could change it before it is mounted. The folder and
  each folder above it must have root, or the owner of the current models
  folder, as owner, with no group write or other write. Above it, a sticky
  folder such as `/tmp` is permitted.

The last rule also refuses anything below a `lyrica/` subfolder. All other
folders are for the paired server to select. The model servers and host-api
then read the folder.

The updater checks each extra folder by the same rules, and refuses a
bad name, more than 8 folders and one folder inside another. On NixOS with
`extraModelsDirs` it refuses a change to the extra folders.

**What Change does.** Every change, a rename too, restarts the host.

1. It pauses the host.
2. It installs the commit in operation again from its own tree, with
   `install.sh --yes --models <folder> --models-extra <list>`.
3. It goes back to the old folders if host-api does not answer with the new
   ones in 5 minutes.

No files move. By hand: `sudo lyrica-host-update --models <folder>`.

**Which updaters accept a folder.** Only an updater that a
`host/install.sh` run from this release or later installed accepts a folder
(an update never replaces the updater). On NixOS, the updater of the module
also accepts one. Its `modelsDir` then names the old folder, which the
module only creates if it is missing. Thus set `modelsDir` to the new
folder at the next rebuild.

## Downloads

Downloads come from Hugging Face, ModelScope, Civitai or an https link.
Lyrica or the dashboard asks for them. They go into the `lyrica/` subfolder
of the models folder, below `lyrica/<source>/<repository>/`.

### What is downloaded

- Install only trusted files. The host accepts GGUF, safetensors, ONNX,
  `.bin` and supporting files. It checks the formats of voice arrays and
  whisper.cpp models. Other `.bin` files can contain arbitrary data,
  including pickles that execute code in a loader.
- The host refuses code and `.pt`, `.pth`, `.ckpt`, `.pkl` and `.pickle` files.
- Each file arrives with a temporary name. It is checked against the
  checksum of the hub (SHA-256, or the git hash for small files) before it
  appears.
- A link without a checksum is kept, with the mark unverified.

### Links

- Links and redirects must go to public addresses: never this machine, the
  LAN or the tailnet.
- A link must say its size.
- The query string of a signed link is never written down.
- Links are short (1024 characters), one at a time.
- Downloads shows each link in full while it downloads. A link is a path by
  which data could leave this machine. Thus check the links that you do not
  recognise.

### Gated repositories

The token of a gated repository is used for that download only, and is
never written down. A gated download that a restart interrupts must be
started again. It resumes from its partial file.

### Space, retries and resume

- Free space is checked first, with the downloads that are already queued
  counted. No file becomes larger than its size.
- **What is tried again:** a broken connection, a stalled transfer, or a
  busy server. A transfer is stalled after a minute without data, or when a
  connection falls below a tenth of its own best speed across 30 s, as a
  CDN connection sometimes does.
- **How:** the download continues from where it stopped. It continues its
  checksum and does not read the partial file again. The waits are 5 s,
  15 s, 30 s, 1 and 2 minutes.
- The count starts again each time that a try got further. The download
  fails only after five tries in sequence get nowhere.
- While it waits, it still shows as downloading, and the other queued
  downloads continue.
- Downloads resume after a restart (a busy server or a broken connection
  keeps the partial file).
- A link without a checksum starts from its first byte again when the file
  behind it changed: another ETag, another date or another size.
- When the drive of the models folder is full or cannot be written, the
  download fails at once and says so. It keeps its partial file.
- A failed download resumes when the same file is downloaded again while
  the failed one is still listed. It continues in the folder that holds its
  partial file and needs free space only for the missing bytes.
- If the disk of the download list is full, downloads continue and the log
  says `download list not saved`. A file whose line in the download record
  cannot be written stays partial.
- Downloads can be cancelled, which deletes the partial file.
- To clear a failed download also deletes its partial file. On start, fetch
  deletes each partial file that no listed download can resume.
- A sharded model appears when all its shards are here.
- A file that is no longer in a models folder can be downloaded again. If
  the drive of its folder is only not mounted, the file still counts as
  installed.

### Uploads

An uploaded `.gguf`, `.safetensors` or `.bin` file comes
through Lyrica in pieces of a maximum of 64 MiB to `lyrica/upload/<name>`.

- Fetch writes it as it writes a download, and it is listed with the
  downloads.
- It waits for its next piece across restarts until it is complete or
  cancelled.
- Then it is checked as a download is and recorded, unverified (API.md,
  "Uploads").

### The download record

The **download record** (`GET /host/v1/files`) lists each file that was
downloaded, with its size and checksum.

### Scanning the library

The host scans at startup, after downloads and deletions, and when you
request a scan. You can keep chatting, stop a reply or browse the last
complete model list while a scan runs. A deleted model drops out of that
list as soon as its file is removed. If a scan fails, you can scan again.

A single worker thread in `host-api` reads model folders, GGUF headers and
image parts. It skips large tokenizer arrays and reads tensor offsets in
the same pass as the metadata. It keeps at most 512 serialized GGUF headers
or 32 MiB, whichever limit comes first. Path, device, inode, size and
nanosecond modification and change times identify an unchanged file. The
cache lives in memory and starts empty when the worker starts.

The host applies current serving settings, proposes image recipes and
publishes the catalogue together. If the recipes cannot be saved, for
example on a full disk, the text models are still published and the scan
reports the error. A safetensors or speech model folder that cannot be
read, such as one with a dead link to its weights, is left out. The log
names it (`model skipped`).

Requests arriving during a scan share the next pass. A download, deletion
or mount change can invalidate a pending result. The host discards it and
waits for a fresh pass before answering. A scan takes as long as the disk
needs, but one that reaches no new file for two minutes is stopped. A
failed worker is replaced on the next scan after a short delay.

### Deleting a model

The host deletes a model from the folder that supplied it in the scan.
It checks file metadata without reading the model weights again.

- `GET /host/v1/models/files?model=<id>` lists the model's files: its
  folder's files, a split GGUF's numbered shards (the first one first, so
  a model in use refuses before any file goes), or its one file. Symlinks
  are left out. Separate projectors, drafts and adapters stay.
  The response includes the folder name and a `preview` value.
- `DELETE /host/v1/models/files?model=<id>&preview=<value>` checks the
  preview and unloads the model before removing any files. A host with
  several folders refuses a request without the preview. Fetch deletes
  files in `lyrica/` and their download records. The updater deletes
  files elsewhere in the same models folder as root (see Updates).
  A host without the updater refuses files outside `lyrica/`.
- Nothing but a model's own files and an image recipe's unused parts is
  deleted.
- In the dashboard, **Delete from host…** lists the files first. While it
  deletes, the row shows "Deleting" with a spinner in place of its
  controls. A refusal after a file went is reported with the file and how
  many went.

## Starter files

Every starter is one JSON file in [starters/](starters/). The file name
is the starter's id.

| Folder | What it holds | Schema |
|---|---|---|
| `image/` | Image and video starters: known-good recipes ([Starters](#starters)) | `image.schema.json` |
| `text/` | Chat, embedding, reranker, voice and dictation starters ([Text starters](#text-starters)). `text-order.json` lists every one's id once, in the order lists show them. | `text.schema.json` |
| `companions/` | The files a family's models share: what Maya wants beside them ([Project Maya](#project-maya)), and the DFlash drafter of a vLLM or llama.cpp model whose own repository has none, and the projector of Strata's starters. A llama.cpp starter without `engine` takes one, with one draft file. | `companion.schema.json` |
| `koharu/` | Headless Koharu's files, a group per repository, and the optional Manga OCR AR reader ([Headless Koharu](#headless-koharu)) | `koharu.schema.json` |

- Each file names its schema in `$schema`, so an editor completes and
  checks its fields. `notes` holds where its values come from.
- A text starter, companion or Koharu group pins a repository at a
  revision and lists each file with its size, and its SHA-256 when the
  file is in Git LFS. The host works out a text starter's model id (its
  first file for llama.cpp and whisper.cpp, its repository folder for
  vLLM and speech) and its size (its files and its companions').
- A chat starter's `sampling` holds its publisher's temperature, top-p,
  top-k, min-p, repeat and presence penalties, with `thinkingOff` for the
  values that apply when thinking is off. The host adds them to a chat
  request for each one the request leaves out (`withSampling` in
  `src/runtime.ts`). Without them llama.cpp uses the GGUF's
  `general.sampling.*`, then its own defaults: temperature 0.8, top-p 0.95,
  top-k 40, min-p 0.05. Give a new starter this field unless its GGUF names
  every value its card does. No GGUF key holds a presence penalty.
- `host-api` checks every file when it starts (`src/starters.ts`): the
  fields and their values, an image starter's template and defaults, and
  each companion a starter names. A file that fails stops the host with
  the file's name and the field. `test/starters.test.ts` loads every
  shipped file, so CI catches it first.
- `starters/check.ts` compares every file with its hub. CI runs it in
  `starters.yml` when `starters/` changes.

**To add a starter:**

1. Copy a similar file in the same folder, and name it for the new
   starter's id (lower-case letters, digits, dots and dashes).
2. Change the name, repository, revision, files and settings. Leave out
   `sha256` and `size`. Write in `notes` where each value comes from.
   For a text starter, add its id to `text-order.json` where lists
   should show it.
3. Run `node host/starters/check.ts --write`. It fills in each file's
   SHA-256 and size from the hub and reports a missing file. For an image
   part that the hub gives only to an account, it sets `token`.
4. Run `npx vitest run host/test/starters.test.ts`, then open a pull
   request.

## Image models

ComfyUI makes images from **recipes**. A recipe is a diffusion model (or a
checkpoint), its text encoders and VAE, LoRAs if there are some, and
default settings.

- Lyrica asks for an image by recipe, never by file or workflow.
- host-api fills the template of the recipe in `workflows/`. There is one
  template for each architecture. A `-continue` file chains the clips of a
  video template. `seedvr2-clip.json` upscales full clips with SeedVR2.
- Recipes are in `recipes.json`.
- The optional `useFor` tag is `fast`, `quality` or `both`. Older recipes
  are read as both. Models → Image models saves the tag for each host, and
  the router of Lyrica filters create tiers by it.

### Custom workflows

**Custom workflows** (`<data>/workflows/custom-<id>.json`, with
`custom-<id>.revisions.json`, which holds a maximum of 50 earlier versions)
are templates that the manager of the host added. A custom workflow is one
of these:

- an import of the Export (API) file of ComfyUI
- the own revision of one model of a built-in template. It is made on the
  first save of the model through `recipes/<id>/workflow`, with the
  built-in template as its base. A copy that Save as new workflow makes is
  the same.

**Import.** Import changes saves into the websocket outputs. It changes
standard loaders into the parts of the recipe (anything else loads its own
files). It matches file names to the files of this host. Each save is
checked (API.md, "Custom workflows").

**The node list.** The node list of ComfyUI is read each time that ComfyUI
starts, before its first job. It is kept in `<data>/comfy-nodes.json`.

- The job of a custom workflow is checked against the list again, and
  refused without it. Thus a workflow that was saved before the list was
  known cannot keep a node that writes files.
- A workflow that uses a node that is not on the list does nothing until a
  ComfyUI image update brings the node. The node is added to
  `comfyui/Dockerfile` at a reviewed commit, as the others are.

### Starters

**Starters** (`starters/image/`, [Starter files](#starter-files)) are
known-good recipes, with the checksum of each part.

- Install downloads only the parts that are not here.
- Each starter names its `family`. A variant of a different model names
  `variantOf` and `variant`. Thus Lyrica groups them and puts variants into
  one row.
- A starter can be for one method of image generation only. Krea 2 Turbo Q5
  (GGUFs, approximately 13.4 GB, for 16 GB cards) is listed only on hosts
  that use stable-diffusion.cpp.
- A host that uses stable-diffusion.cpp lists no starter whose template it
  cannot run (edits, Qwen-Image 2.1, SeedVR2).
- An older version of a model has no starter when a newer one has
  (removed 2026-12-14: Qwen-Image and 2512, Qwen-Image-Edit 2509, FLUX.1
  schnell, FLUX.2 klein 4B and 9B, Wan 2.2 TI2V 5B). Their templates are
  gone too, on ComfyUI and stable-diffusion.cpp hosts alike. Their files
  can still run from a custom workflow.

#### Qwen-Image 2.1

Qwen-Image 2.1 comes in bf16 for each part (ComfyUI hosts only). There are
three starters:

| Starter | Settings |
|---|---|
| The base model | 25 steps of euler/simple at CFG 1. These are the settings of the Qwen-Image 2.1 template of ComfyUI (docs.comfy.org). 2048×2048. Tag `quality`. |
| Max Realism | The same model at 25 steps of res_2s on beta at CFG 1. The sampler and the scheduler are those of the civitaxian Qwen 2.1 workflow. Tag `quality`. It takes approximately two times as long as the base model. |
| Turbo with the bf16 Qwen3-VL 8B encoder | A variant of the Turbo starter that has the int8 encoder. |

- **VAE.** Each 2.1 starter decodes with the texture-fix VAE of
  madebyollin. It is a finetune of the stock decoder. The Qwen-Image 2.1
  tutorial of ComfyUI names it as the fix for the fine checkerboard of the
  stock decoder. It decodes the same latents. Thus it changes only fine
  texture.
- **Size.** Each starter is approximately 30.2 GiB (13.3 GiB model, 16.3
  GiB encoder, 0.6 GiB VAE). The second adds only its 13.3 GiB model.
- **Fit.** The largest stage is the encoder, approximately 17 GiB. Thus the
  starters fit a 24 GB card.
- **Sampling.** The `qwen-image-2.1` template samples on the `sigmas` of a
  recipe when the recipe has them (Turbo). In other cases it samples on
  `steps` and `scheduler` (the base model).
- **CFG.** CFG above 1 runs the model two times for each step. In a test
  on an RTX 3090 at 2048×2048, CFG 1 took half the time of CFG 3 with APG
  and FreSca (approximately 90 s, not 174 s), and the skin had the same
  detail. At CFG 1, a negative prompt has no effect.
- **Edit size.** Under **Models → Image models**, the host manager can
  set **Edit resolution limit** for each copy. An unmasked edit uses the
  photo's size between 1 MP and that limit (`editMegapixels`, 1 to 4 MP,
  default 4). In a test on four photos, an edit at 4 megapixels kept 89 to
  109% of the fine skin and fur detail, and at 2 megapixels 75 to 87%.
  Turbo took approximately 62 s at 4 megapixels and 23 s at 2 megapixels on
  an RTX 3090. The pipeline of Qwen edits at 1 megapixel by default.
- **Edit seed.** The noise of an edit comes from the seed together with the
  image. When an image was edited with the seed that made it, at the same
  size, the contrast and texture became too hard and the pose did not
  change.
- A recipe can put the APG and the FreSca of ComfyUI on the model path
  (`apg` and `fresca`, API.md). They have an effect only at CFG above 1.
- A recipe can replace its VAE with a different one of the same
  architecture (`swap`, API.md).

#### Video starters

The video starters (Wan 2.2 T2V 14B and I2V 14B, LTX-2.5 Distilled,
MiniMax H3 Turbo) are for ComfyUI hosts only.

- **Wan 2.2** is Apache 2.0. It fits a 24 GB card.
- **LTX-2.5.** Its repository is gated. To install it, you need a Hugging
  Face token whose account accepted its licence, the LTX-2.x Community
  License (free below $10M yearly revenue). The hub hides the checksums of
  a gated repository. Thus that starter has none pinned: the host checks
  each file against the checksum of the hub when it downloads the file with
  the token.
- **MiniMax H3.** Its licence forbids these in the US, the EU, the UK and
  South Korea: to use, host or run the model, or to use what it makes. The
  operator checks where the host and its users are before the install.
- H3 and LTX-2.5 fit a 96 GB card.

**SCAIL-2** (ComfyUI hosts only, approximately 28 GB of files) moves the
subject of an image as the person in a driving clip moves.

- On a 3090, a 5 s clip at 1280×704 took approximately 14 minutes at 21 GB.
- Its weights are MIT.
- It finds people with SAM 3.1, which has the SAM License of Meta. That
  licence permits commercial use. It asks that publications acknowledge
  SAM, that use obeys the law (privacy law included) and trade controls,
  and that SAM is not reverse engineered.

**MiniMax H3 VFX Edit** (ComfyUI hosts only, approximately 42 GB, of which
the text encoder and the VAEs are those of H3 Turbo) edits a clip as an
instruction says.

- It uses the ref2va checkpoint of H3, its 4-step turbo LoRA and the
  community VFX Edit LoRA (Alissonerdx, an experimental research release
  made on H3, with the licence of H3).
- It fits a 96 GB card.

#### H3 picture models

**P-H3-Image** (ComfyUI hosts only) is the fine-tune of H3 by PrunaAI for
still pictures.

- It creates at its native 8 megapixels (2912×2912 by default). Its
  template permits sides to a maximum of 4096, where others stop at 2048,
  because below 8 MP its pictures look oversharpened.
- It edits, with a maximum of 3 references.
- It runs in 8 fixed steps without CFG, one image for each request.
- It has two starters: int8 (approximately 29.5 GB, approximately 31 GB of
  VRAM at its peak) and w4a8 (approximately 20 GB, approximately 21 GB).
- Its weights have the MiniMax H3 Community License, as those of H3 do.
- It needs ComfyUI 0.44 or later, which the ComfyUI image of the host has.

**MiniMax-H3-Image** (ComfyUI hosts only) is the own picture model of
MiniMax on H3.

- It creates at 16 megapixels, as its model card recommends (4096×4096 by
  default, sides to a maximum of 6272 for 21:9, a maximum of 20
  megapixels).
- It edits (the picture is scaled to 16 megapixels first) with a maximum of
  3 references.
- It runs in 6 steps without CFG, one image for each request.
- Its text encoder is the file of H3 Turbo.
- It has two starters: int8 (approximately 21 GB of its own) and w4a8
  (approximately 12.5 GB).
- Its licence, the MiniMax-H3-Image Community License, excludes the same
  places as that of H3. It also needs the written consent of MiniMax above
  $1M yearly revenue, or to host it as a service for other persons.
- It needs ComfyUI 0.45 or later.

#### More H3 video starters

- **MiniMax H3 Turbo w6a8:** the 16 GB w6a8 file of Comfy-Org with the
  4-step 768p LoRA of lightx2v, at 1344×768, sized for a 24 GB card.
- **Cobijada H3 Hybrid** (int8 and w4a8): a community merge of the fl2va
  and ref2va checkpoints, uncensored, on the H3 Turbo template. Thus it
  chains to 60 s.
- **Singularity H3 v2** (int8 and w6a8 r2): the most used community
  fine-tune, ref2va only. On a 3090, the w6a8 r2 is as fast as the w4a8 and
  nearer to the int8. It is on the `minimax-h3-ref2va` template with the
  ref2v 4-step LoRA at 0.7 and 6 steps, as the comparison renders of its
  repository use. This gives fewer melted limbs than 4 steps at 1. It
  chains to 60 s as Turbo does.

**Realism starters.** Each of these also comes as a Realism starter with
the Realism People LoRA of fal (0.12 GiB).

- The strength is 0.7 on fl2va models and 0.5 on the ref2va of Singularity.
  Its card says 1, but in our tests full strength smeared faces or put a
  halo around the hair.
- The host puts its trigger word r34l1sm at the start of each prompt.

**Clip length.** The w6a8 and w4a8 video starters make one clip of a
maximum of 5 s (`longestSeconds`). So does a recipe that a scan makes from
their files. A chained clip causes a 30 GB host to
have no memory left.

**Licence.** The community files say Apache 2.0. But as H3 derivatives they
come below the licence of H3.

#### Krea 2

- **Krea 2 Raw** is the undistilled model of Krea 2 adjacent to Turbo. It
  shares the encoder and the VAE of Turbo. It uses 52 steps at CFG 4.5 (the
  own figures of Krea) with a negative prompt, against the 8 steps at CFG 1
  of Turbo. Thus an image takes some times as long.
  - Krea's guidance of 3.5 is CFG 4.5 in ComfyUI and sd.cpp, because its
    code adds the guidance to the prompt's own prediction.
  - Its shift follows the size, as Krea's code has it: 0.5 at 256×256, 0.91
    at 1024×1024 and 1.15 at 1280×1280 (`shift` and `minShift` in the
    starter). sd.cpp takes one shift, thus it uses 0.91 at every size.
- **Krea 2 Turbo Uncensored** (ComfyUI hosts only) is the community
  workflow that the operator selected. It has the diffusion model of Turbo
  with an abliterated Qwen3-VL 4B encoder from Civitai (a model without the
  refusals of Krea 2). It has the Krea2T-Enhancer patch at 1.5 for prompt
  adherence. It has a second pass at denoise 0.2 on the `res_2s` sampler of
  RES4LYF for detail.
- The ComfyUI image has the two custom nodes at pinned commits.
- RES4LYF is AGPL-3.0, with a clause that forbids its use for a commercial
  image service without the licence of its author.
- Krea2T-Enhancer is MIT. It is fetched from a copy at the own commit of
  its author, because the repository of the author is gone.
- Civitai can ask for a token. Save one below Models → Downloads →
  Accounts.

**Realism by Stable Yogi v3** is a community fine-tune of Krea 2 from
Civitai (its fp8-scaled file, approximately 14.1 GB), with the same
abliterated encoder and the VAE of Krea 2. Two starters share its files:

- the quality starter: 12 steps at CFG 1.5 (its maker's Best) and a 4-step
  second pass at denoise 0.2 on the `res_2s` of RES4LYF, 1280×1280,
  ComfyUI hosts only
- a fast starter: 8 steps at CFG 1, 1024×1024

They have the tags `quality` and `fast` for the create tiers of Lyrica. The
card of its maker says never to go above CFG 2.5, because higher values
look harsh. Its Civitai licence asks for credit, permits the sale of images
made with it, and forbids derivatives of the model.

**Kroma v0.3.1 Turbo, GonzaLomo Krea 2 v4 and CyberRealistic Krea 2 v4**
are Civitai fine-tunes of Krea 2.

- Each has a quality starter (1280×1280, a 0.2 second pass; ComfyUI only)
  and a fast starter (1024×1024; the W8A8 file of Kroma is ComfyUI only).
- They use the steps of their makers (8, 6 with the beta scheduler, 8) and
  CFG 1, on the own encoder and VAE of Krea 2.

**Licences.** The weights of Krea 2 (Turbo and Raw) have the Krea 2
Community License, which requires content filtering wherever the model
runs. The host filters nothing. Thus the operator who installs it sets that
up. The weights of Qwen-Image 2.1 Turbo have the Qwen Research License
(research and evaluation only, no commercial use without the separate
licence of Qwen).

#### FLUX

FLUX.3 image klein (FLUX Kommunity License, gated) creates and edits with
a maximum of three references (`flux3-klein` template, ComfyUI only).

- An edit is the image scaled to approximately 1 MP and encoded as a
  reference latent. The output gets its size.
- The references of a create guide it in the same way (the
  `ReferenceMultiLatent` node of ComfyUI's own klein template). The output
  has the size that the job asks for.
- The checksums of the gated files are pinned from copies that were
  downloaded with the token of an account that accepted the licence.

#### MOSS-Image

- **MOSS-Image** (Apache 2.0, the 5B of OpenMOSS with a Qwen3.5 9B encoder
  and the small VAE of FLUX.2) has two starters on the `moss-image`
  templates. One creates (with layer-skip guidance on layer 22, as the
  template of ComfyUI does, and the shift of 5 that ComfyUI gives the model).
  The other edits through a community edit LoRA
  whose author states no licence.
- **Realism by Stable Yogi Moss v2** is a Civitai fine-tune of MOSS-Image
  (INT4-ConvRot, 3.6 GB; no commercial use, credit asked). It is on the
  `moss-image` template at the 8 steps of its maker, er_sde/beta, CFG 1.

#### SDXL

- **RealVisXL V5.0** is a photoreal fine-tune of SDXL. Its fp16 file is
  approximately 6.9 GB, on Hugging Face with CreativeML Open RAIL++-M, the
  own licence of SDXL. It uses CFG 5 and the card's 50 steps of
  dpmpp_2m karras. Its negative prompt keeps the anatomy terms and leaves
  facial expression and symmetry to the prompt. It is better than base SDXL at
  photos and runs on the two backends.
- **Juggernaut XL v9** (approximately 7.1 GB, CreativeML Open RAIL-M) is
  the other, glossier photoreal SDXL. Its makers ask for a licence before
  it is served behind a paid API. It uses the 35 steps of dpmpp_2m karras
  of its card, CFG 4.5 and no negative prompt.

### Scanning

**Scanning** reads each safetensors header (tensor names only) to find the
role, the slot, the architecture and the precision of a part. It proposes
recipes from parts that match.

- GGUFs are read by their metadata. The GGUF of a text model is not a part.
  The exception is Qwen3-VL 4B, which is also the text encoder of Krea 2.
- A proposal does nothing until it is confirmed.
- A file whose architecture has no template stays a file. FLUX.1, FLUX.2
  klein, Qwen-Image and Wan 2.2 5B files are still told apart by their
  tensors, so they stay files and are not proposed under another template.
- When a starter is installed and a scan already proposed its main file,
  that proposal becomes the recipe of the starter.

### Recipes that cannot run, and deleting

- A recipe that is too large for each image GPU, also when the GPU is
  empty, does nothing and says why. The same applies to a recipe whose
  template this host does not have. Thus Lyrica never offers it.
- To delete a recipe deletes only the parts that the host downloaded, that
  are not changed, that no other recipe uses, and that are not also a chat
  model.

### The ComfyUI image

ComfyUI is our image (`comfyui/Dockerfile`, CUDA or ROCm). It is built from
pinned commits of ComfyUI, ComfyUI-GGUF, the SeedVR2 upscaler and LanPaint
(masked edits on Qwen-Image 2.1), with no plugin manager.

**Our own nodes.**

- `comfyui/websocket_video_save.py` sends a clip and its poster back
  through the websocket.
- `comfyui/video_frames.py` selects the frames of a driving clip at the
  frame rate of the model.
- `comfyui/clip_chain.py` gets the last frames of a clip and joins the next
  clip onto it, for longer videos. When it extends a clip of which Lyrica
  sent only the end, it gives only the new frames.
- `comfyui/mask_crop.py` cuts out the part of an image around a mask. Thus
  a masked edit on Qwen-Image 2.1 has the detail of the original. It first
  scales the mask to the image, then grows it by 24 pixels of the image.

Each clip of a chain uploads the clip until then. Thus ComfyUI accepts
uploads of a maximum of 1 GiB (`--max-upload-size`). Its default of 100 MB
stopped long extends.

**What it loads and keeps.**

- Only those nodes load.
- Their Python packages go into a venv, each pinned with its hash in
  `comfyui/requirements.txt` (`comfyui/lock.sh` makes it again). torch is
  that of the base image.
- ComfyUI has no route out and logs nothing.
- It keeps its input, output and temp folders in memory, and saves no
  metadata. Its history is cleared after each job.
- The container is read-only. The upscaler of SeedVR2 needs its own
  `models/SEEDVR2` folder before it reads a file. Thus the image links that
  folder to the SeedVR2 links of host-api on the serving volume.
- The uploads of a job are overwritten with a blank image after the job.
  `gate.py` empties those folders each time that it starts or stops
  ComfyUI. Thus a crash in the middle of a job also leaves no photo.
- After a crash, `gate.py` starts ComfyUI again. The next job waits a
  maximum of 5 minutes for it.

#### One ComfyUI for each image GPU

The host runs one ComfyUI for each image GPU. `COMFY_GPU` in `.env` is one
GPU or a list such as `0,1`. Each ComfyUI sees only its own GPU, on port
8188 plus its position in the list, with its own folders.

**Start and stop.** Each ComfyUI runs only while a recipe is loaded on it.
The cause is that when its models are freed, its CUDA context (some hundred
MiB) stays until the process exits.

- `comfyui/gate.py`, the entry point of its container, starts and stops
  each ComfyUI as host-api asks in `serving/comfyui-<gpu>.json`. It names
  the run that it started in the `comfyui-status` volume. Thus host-api
  waits for that run.
- Each ComfyUI stops two seconds after its last recipe unloads (ten idle
  minutes after a job).
- It stops immediately on Pause, or when its recipe is unloaded to make
  room for the model of a different server. That load then waits until
  `gate.py` says that ComfyUI stopped. Thus the new server never sizes
  itself around what ComfyUI left.
- It starts for the next job on its GPU, which then waits while it starts.

**Jobs.**

- Each ComfyUI runs one job at a time.
- A job goes to the image GPU with the fewest jobs. On a tie, it goes to
  one that has its recipe loaded, then to the first listed.
- With two or more image GPUs, the copy of a recipe on each GPU is its own
  model to the scheduler (`recipe:<id>@gpu<g>`). Thus two jobs of one
  recipe can run at the same time, each with its own memory.

**Failures.**

- A ComfyUI that is off, or does not answer a request in 30 seconds, fails
  that job as `unavailable`. The next job still runs.
- The workflow itself can take as long as the job to be accepted. ComfyUI
  checks it first, slowly while the machine swaps.
- The host sends the ID of the job with the workflow. Thus a job that fails
  in that time is still stopped in ComfyUI and does not continue there.

### Videos

**Videos** come from video recipes, through the same ComfyUI, one clip for
each job (API.md, "Making videos").

- A clip can take from some minutes to most of an hour. It holds the GPU of
  its ComfyUI until it is done.
- On a host with two GPUs, `COMFY_GPU` names one for images and videos (the
  other serves chat), or the two, for two clips at the same time.
- One clip is not divided across two GPUs, and a chained clip stays on one.

### The kernel check at start

At start, the gate checks that the PyTorch of the image has kernels for
each image GPU (its compute capability against
`torch.cuda.get_arch_list()`). The check is in a process that holds the GPU
only for those seconds.

On a GPU for which it has none:

- that ComfyUI never starts
- the container reports unhealthy
- jobs go to the other image GPUs (with none left, they fail immediately
  and say why)
- the dashboard and the status list it below problems

### Memory of a recipe

A recipe uses the memory of its largest stage plus its VAEs. A stage is one
of these:

- the text encoders
- the diffusion model or the checkpoint with its LoRAs (one of the two
  experts of a video model at a time)
- an upscaler

ComfyUI runs the stages in sequence. It frees the models of one stage when
the next needs the room. Thus a recipe whose parts are together larger than
the GPU can still run.

### Beside a CMP 100-210

Adjacent to a CMP 100-210 (PCI ID `10de:1df4` or `10de:1d84`),
`install.sh` selects the image GPUs with `image_gpus` (`prebuilt.sh`).

- With a different NVIDIA card in the machine, a first install (no
  `COMFY_GPU` in `.env`) uses the first other card.
- A list that names the two drops the CMPs, because ComfyUI has no kernels
  for a CMP.
- A `COMFY_GPU` of only CMPs stays (for example, the `0` of an existing
  install). The script says how to move the images to the other card.

#### stable-diffusion.cpp

When `COMFY_GPU` (the first listed) is a CMP, `install.sh` adds
`compose.sdcpp.yaml`, and ComfyUI is not started. The `sd-server` of
stable-diffusion.cpp makes the images. It is built from `sdcpp/Dockerfile`:
a pinned commit built with `GGML_CUDA_FORCE_MMQ`, pulled or built as the
llama.cpp of the CMP below.

**Precision.**

- **While the FP16 tensor cores of the card are throttled,** it converts
  the parts of the recipe to Q8_0 as it loads them, and runs with flash
  attention off. Thus the work goes to the int8 units of the card.
- **After the card is unlocked** (see "CMP 100-210 unlock"), it sets flash
  attention to on. It converts the parts to F16, which is approximately 2.5
  times as fast, when all of them fit in the memory of the card with 2 GB
  spare (the sizes of their files against the total of the card).
- In other cases the parts stay Q8_0. The cause is that sd.cpp would move
  the text encoder and the VAE to system memory and copy them across the x1
  link for each image.
- A GGUF diffusion model keeps its own quantisation in the two cases,
  because a larger copy possibly does not fit.
- `gate.sh` runs `tensor-probe` when the container starts and reports the
  rate with each run. host-api selects the arguments from it.

**What it does.** It only creates, for Z-Image, Krea 2 and SDXL recipes
without LoRAs. The recipe list shows edit, upscale and
other recipes as unsupported, and says why.

**How it runs.**

- It gets its model as start-up arguments. Thus `sdcpp/gate.sh` starts it
  for the recipe that host-api names in `serving/sdcpp.json`, reports the
  run in the `sdcpp-status` volume, and stops it when the recipe unloads.
- A job for a different recipe starts it again first.
- It runs as the user that downloads the models (10001). Thus it reads
  them, whichever mode `lyrica/` has.
- As ComfyUI, it has no route out, logs nothing and saves nothing. The
  images of its jobs stay in its memory for ten minutes.

## Dictation and voice

### Dictation

Two engines run **Dictation** models, on `/v1/audio/transcriptions`. A host
can have one of them or the two:

- **vLLM** runs safetensors folders (Whisper, Voxtral), placed as each vLLM
  model is. It has no kernels for a CMP 100-210.
- **whisper.cpp** (`whispercpp`, `compose.whisper.yaml`) runs whisper.cpp
  model files on NVIDIA GPUs, a CMP 100-210 included. Its download is
  much smaller.

How whisper.cpp runs:

- `whisper-server` (`whispercpp/Dockerfile`, v1.9.6 built with
  `GGML_CUDA_FORCE_MMQ`, pulled, or built for the GPUs of the host)
  serves whisper.cpp model files with flash attention on. The files are
  `ggml-*.bin`, checked for the magic of ggml when they are downloaded and
  listed.
- It gets its model as start-up arguments. Thus `whispercpp/gate.sh` starts
  it for the model and the GPU that host-api names in
  `serving/whisper.json`, and stops it when the model unloads.
- It holds one model at a time. Thus the load of a different model unloads
  the first.
- It accepts WAV only.
- It detects the language when a request names none. host-api
  removes the line breaks that it puts between stretches of speech.
- The speech setting of the GPUs applies to it.
- It runs as 10001, has no route out, logs nothing and saves nothing.
- On the CMP of danube, large-v3-turbo q8_0 transcribes 180 s of English in
  approximately 6 s.
- Only the models of the own dictation server of that host are listed.

**When each NVIDIA card is a CMP 100-210,** the host cannot have the engine
`vllm`. Adjacent to a different NVIDIA card, vLLM stays, for that card.

### Kokoro voices

**Voice** models are the ONNX export of Kokoro: a folder with its `.onnx`
file, its vocabulary and `voices/`.

- The speech server (`speech/`, our image) reads them in English and
  Mandarin, English words in Mandarin text included.
- It streams the audio on `/v1/audio/speech`.
- Voices in other languages are omitted.

**Where it runs.**

- It runs on one GPU on an NVIDIA host (CUDA), and on the CPU in other
  cases. Kokoro is small enough for the two.
- On a host with a CMP 100-210, or where a V100 is the newest card, `install.sh` selects the image with an older
  cuDNN that still has Volta kernels (`requirements.cuda-volta.txt`). Thus a Blackwell card adjacent to the
  CMP cannot run voices.
- It runs as the user that downloads the models (10001). Thus it reads
  them, whichever mode `lyrica/` has.
- When nothing is loaded, a server that used a GPU exits, and Docker starts
  it again. The cause is that ONNX Runtime keeps its CUDA context until the
  process exits.

**Isolation.**

- As the model servers, it is on the `models` network only, logs nothing,
  runs read-only with no capabilities, and writes only to its `/tmp` tmpfs.
- That tmpfs permits files to run, because the phonemizer loads espeak-ng
  from a copy that it makes there.
- Text that it reads is never kept.
- Each package is pinned with its hash (`speech/requirements.*.txt`;
  `speech/lock.sh` makes them again). Thus nothing is fetched at run time.

### Qwen3-TTS voices

**Qwen3-TTS voice** models are CustomVoice and Base. A model is a folder
with a `config.json` of `model_type` `qwen3_tts`, `model.safetensors` and
`speech_tokenizer/`. A second speech server (`speech-qwen/`, our image)
serves them, on NVIDIA hosts only, one GPU for each model, through
faster-qwen3-tts (PyTorch with CUDA graphs).

**Voices.**

- The voices of a CustomVoice model are its nine speakers (Vivian, Serena,
  Uncle_Fu, Dylan, Eric, Ryan, Aiden, Ono_Anna, Sohee).
- The voices of a Base model are the clips that are built into the image
  (`speech-qwen/voices/<name>.wav`, with the transcript in `<name>.txt`),
  which it clones. There is one: Friend, a voice that was designed with the
  VoiceDesign model of Qwen. It is not the voice of a real person.
- Each voice reads Mandarin and English. Thus each is listed below the two.
- A piece with Han characters is read as Chinese. All other pieces are read
  as English.

**Speed and tone.**

- Qwen3-TTS has no speed input. Thus the server stretches its audio to the
  requested speed and does not change the pitch.
- A CustomVoice speaker reads in the tone that the `instruct` of a request
  asks for (Read aloud sends the tone note of the agent for the paragraph).
  Without one, it reads in one fixed instruction (a warm, calm, natural
  tone at an even pace).
- Base copies the delivery of its clip and accepts no tone.
- The two kinds sample a little tighter than the default of the model
  (temperature 0.7, top-p 0.9). Thus the pieces of one reply sound alike.

**PyTorch flavours.** There are two flavours of PyTorch 2.14.1:

| Flavour | For |
|---|---|
| CUDA 12.6 (`cu126`) | The last build with Volta kernels, for a CMP 100-210 or a V100 through Hopper. |
| CUDA 13 (`cu130`) | Turing and newer, Blackwell included. |

- `install.sh` selects `cu130` when a card is Blackwell and none is a CMP
  (`qwen_flavour`). In other cases it selects `cu126`. Thus a Blackwell
  card adjacent to a CMP cannot run these voices.
- Models load in bf16, or in fp16 on Volta, which has no bf16, with the own
  attention of PyTorch.
- CI publishes the two (`prebuilt.sh`). `install.sh` pulls the one for the
  host. It builds the image here (`compose.speech-qwen.build.yaml`) only
  when it cannot pull.

**Load and speed.**

- A load reads the weights and captures the CUDA graphs with two warm-up
  sentences, approximately 30 s.
- On the unlocked CMP of danube, CustomVoice used 4.9 GB and Base used 5.6
  GB. They started to speak in approximately 0.45 s and made a second of
  audio in 0.6 s. Kokoro is approximately ten times as fast.

**The letterer.** The letterer draws with wgpu on Vulkan
(`WGPU_BACKEND=vulkan`, no GL fallback).

- The image has the Vulkan loader, the ICD json of NVIDIA, libX11, libXext
  and the libEGL of glvnd with the EGL vendor file of NVIDIA (the ICD loads
  the EGL library of the driver through it).
- It asks the container toolkit for the `graphics` capability, which mounts
  the `libGLX_nvidia.so.0` of the driver.
- It uses the default adapter of wgpu. On a host with two or more GPUs,
  that adapter is possibly not the one on which libtorch runs.

**Isolation and runtime.**

- It runs as 10001, on the `models` network only, read-only with no
  capabilities. It logs nothing and writes only to its `/tmp` tmpfs (which
  permits files to run, for the kernels of Triton).
- As that of Kokoro, it exits when nothing is loaded.
- Hub access is off (`HF_HUB_OFFLINE`).
- torchaudio has no 2.14 build, thus 2.11 is installed with it. Only the 25
  Hz tokenizer uses it, which these 12 Hz models do not load.
- The Triton overrides of PyTorch for its own ops are set to off, because
  Triton needs a C compiler that the image does not have.
- The load, the warm-up and the readings of each model run on one thread of
  its own, where its CUDA graphs were captured.
- A reading stops at four times the length that its text should take. Thus
  a rare sampling runaway babbles for seconds, not minutes.
- Each package is pinned with its hash (`speech-qwen/requirements.*.txt`;
  `speech-qwen/lock.sh` makes them again).

### Headless Koharu

**Headless Koharu** (`koharu/`, our image; docs/briefs/headless-koharu.md)
is the translation pipeline. It has the detection, the OCR (Hayai OCR
v2.7), the LaMa clean-up and the lettering crates of Koharu 0.117.0, with
our own small server. It runs on NVIDIA hosts only (the CUDA 13.2 libtorch
of PyTorch 2.15, Turing and newer).

It reads the text in a picture and letters the translations of a caller
back in. It never translates.

**Two types of picture.**

- **A comic.** The own models of Koharu find and read the lines.
- **All other pictures** (a sign, a document, a photo). The PP-OCRv5 server
  detector of PaddleOCR finds the lines. ONNX Runtime runs it on the CPU.
  Its library is from the official `onnxruntime` 1.32.0 wheel, pinned by
  hash in `koharu/onnxruntime.txt`, with telemetry off. The lines are
  cleaned with Big-LaMa. The caller reads those lines
  (`koharu/textfind/`).

**The model.** The library lists one model, `koharu` (kind `translate`),
when each pinned file is in the models folder at its size. The files are
listed in `starters/koharu/headless-koharu.json`, a group per repository
with its role; the optional Manga OCR AR reader's are in
`starters/koharu/manga-ocr-ar.json` ([Starter files](#starter-files)).

- host-api places it on one GPU that permits **images** and has compute
  capability 7.5 or newer (approximately 2.5 GB). A CMP 100-210 can run
  images through sd.cpp but never Koharu.
- It exits when it is unloaded or moved (Docker starts it again), unless
  no model was loaded in it yet.
- Without the engine `koharu`, or with no such card, host-api lists neither
  the model nor its starter.

**Its files.** Its files are the image starter `headless-koharu` (Download
image model, Does: Translate; approximately 1.8 GB with the fonts of
Koharu). They are downloaded at pinned commits and checked against the
hashes of the hub. The server has the models folder read-only and no
network. It reads the files as they are, and a missing file fails loudly.

**Isolation.**

- It runs as 10001, on the `models` network only, read-only with no
  capabilities.
- It logs only stage names, timings and counts (never the text of a
  picture).
- It reads models read-only. It keeps the scan of a read in memory for 15
  minutes after its last use, never on disk. A check each minute removes
  the scans that are older.
- Nothing is downloaded at run time. libtorch comes from the official wheel
  of PyTorch by hash. The C shim of Koharu is built from source in the
  image.
- The image holds no fonts. Its letters use the font catalog of Koharu
  (`mayocream/fonts`), a starter part. A font that does not load fails the
  letter call.
- CI publishes it (`prebuilt.sh`), and `install.sh` pulls it. It builds the
  image here (`compose.koharu.build.yaml`) only when it cannot pull.

### Voice and dictation starters

The **starters** are pinned to the revisions that were benchmarked.
Download them on the dashboard, from the Download text model of Lyrica, or
with `POST /host/v1/text-starters/<id>/download`.

**The voice** (the selection of the owner from the benchmark):
`onnx-community/Kokoro-82M-v1.1-zh-ONNX` at
`6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3`.

- Files: `onnx/model.onnx`, `config.json`, `tokenizer.json`,
  `tokenizer_config.json` and three voices, `voices/zm_010.bin`,
  `zf_001.bin` and `af_maple.bin` (approximately 330 MB).
- Each of its 103 voices can be downloaded with them.

**Qwen3-TTS voices,** on NVIDIA hosts:
`Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` at
`0c0e3051f131929182e2c023b9537f8b1c68adfe` and
`Qwen/Qwen3-TTS-12Hz-1.7B-Base` at
`fd4b254389122332181a7c3db7f27e918eec64e3`.

- Files: `model.safetensors`, its JSON and text files and
  `speech_tokenizer/` (approximately 4.5 GB each).

**Dictation:** `openai/whisper-large-v3-turbo` at
`41f01f3fe87f28c78e2fbf8b568835947dd65ed9`.

- Files: `model.safetensors` and its JSON and text files (approximately 1.6
  GB).
- For whisper.cpp: `ggerganov/whisper.cpp` at
  `5359861c739e955e79d9a303bcbc70fb988958b1`, with
  `ggml-large-v3-turbo-q8_0.bin` (approximately 874 MB).

**Dictation, on hosts that run vLLM:**
`mistralai/Voxtral-Mini-4B-Realtime-2602` at
`2769294da9567371363522aac9bbcfdd19447add`, in the format of Mistral.

- Files: `consolidated.safetensors`, `params.json`, `tekken.json`,
  `config.json`, `generation_config.json` and `processor_config.json`
  (approximately 8.9 GB). The `model.safetensors` of the repository is the
  same weights again and is not necessary.
- It uses approximately 14 GB of a GPU (13.4 GiB) at each context. Its
  decoder and its audio encoder keep sliding windows.
- The host runs it with a batch of 512 tokens unless one is set. The 2,048
  of vLLM would hold 5.7 GiB of cache, not 2.3.
- Dictation has a default context of 16k, approximately 20 minutes of
  audio.
- vLLM serves a full clip with it, as Lyrica sends one.

### Keeping them loaded

Pin the two. Thus speech and dictation never wait for a load.

- Whisper uses approximately 2.2 GB of a GPU, and Kokoro approximately 1
  GB.
- On a host with one large GPU, place the two on it (Whisper with a vLLM
  memory share of 0.1 on a 24 GB card) and leave the remainder for chat.
- On an RTX 3090, Kokoro starts to speak in approximately 0.3 s. It is also
  fast enough on the CPU only: approximately 1.3 s for a 5-second sentence.

### The benchmark

`bench/speech/` compares voice models and dictation models on a Windows
machine with an NVIDIA GPU, and makes samples for you to hear.
`bench/dictation/` compares whisper.cpp and vLLM for Dictation on a Linux
host, for speed and accuracy on public speech. On an RTX 3090 (2026-12-25,
one run, the two Whisper large-v3 turbo starters, vLLM 0.35.0), with no
language named, as Lyrica asks:

| | whisper.cpp | vLLM |
|---|---|---|
| Errors, English, 150 clips (words) | 1.7% | 1.6% |
| Errors, Mandarin, 150 clips (characters) | 7.6% | 7.6% |
| Time for a short clip, English / Mandarin | 0.14 s / 0.17 s | 0.10 s / 0.11 s |
| Time for 5 minutes in one clip | 2.4 s | 0.7 s |
| GPU memory, highest | 1.4 GiB | 3.7 GiB (a share of 0.15) |
| Start of the server | 2 s | 25 s |

Whisper leaves the capitals and punctuation out of some audiobook clips.
Its reference implementation does the same with the same clips.

## Pairing

1. On the dashboard, choose **Pair with Lyrica**. The code expires in
   ten minutes and works once. The host omits it from logs.
2. On the client, choose [Add model host](../docs/guides/model-hosts.md#pair-it-with-lyrica)
   in Lyrica or [Pair host…](../docs/guides/local-client.md#first-start)
   in Lyrica Local. Enter the LAN address or the name you configured
   with `--tailscale NAME`, then enter the code.
3. Check that the client appears under **Lyrica servers** on the dashboard.

[Revoke the pairing](../docs/guides/host-operations.md#revoke-and-unpair)
to block the client. It will need a new code to reconnect.

## Models and GPUs

### Text models

**Text models** are found by a scan of the models folder.

**GGUF files** are served by llama.cpp.

- A starter names its projector and draft. For manual imports, keep the
  `mmproj` projector near the GGUF and preserve the published draft name.
  For example, `dflash-Model-Q8_0.gguf` goes with `Model-Q8_0.gguf`.
  An unrelated DFlash file in the same folder stays unused.
- Split files count as one model.
- A GGUF LoRA adapter (`general.type` `adapter`) is never a model. A chat
  model of its architecture can load it (`loras` in its settings,
  host/API.md).

**Folders with a `config.json` and safetensors** are served by vLLM.

- A model whose config asks for remote code is listed but never loaded.
  Nemotron 3.5 Super VL is the exception: vLLM has its own code for the
  model, so it loads and nothing from its repository runs.

**Voice models** (see above) are served by the speech server, on one GPU or
the CPU. Qwen3-TTS voice models are served by the Qwen3-TTS speech server,
on one NVIDIA GPU. Their only setting is the placement.

### Placement and serving settings

**Each model has a placement** and serving settings, set on the dashboard
or through the API.

**Placement.**

- **Auto** (the default): one GPU with room, with a preference for one
  where nothing must be unloaded. If there is none, the model is divided
  across as few GPUs as can hold it (with more than six GPUs, across all).
  vLLM uses GPUs that match first.
- **Selected GPUs:** one, or two or more. The model is divided by ratio
  (llama.cpp) or by tensor parallel or pipeline parallel (vLLM).

**Serving settings.**

| Setting | Notes |
|---|---|
| Context length | Leave blank to fit a chat model to the available memory. [Maya starters](../docs/guides/host-serving.md#maya-context-length) fit between 256K and 1M. Set a length if the model files omit the trained limit. Dictation defaults to 16K. |
| KV-cache type, flash attention (on by default), GPU layers | |
| System RAM | A limit in GB, off unless set: how much of the allowance of the host the model can use. |
| Embedding table | Disk, RAM or GPU: where llama.cpp reads an embedding table for each layer that is larger than 4 GiB. RAM takes it from the allowance. GPU puts all of it on the first GPU of the model. |
| Parallel requests | |
| Batch size | The default of the server. For a vLLM model whose cache holds sliding windows, 512 for dictation and 2048 for chat. |
| Chat template | |
| Memory share (vLLM) | Thus two or more vLLM models can share one GPU (each is its own server). |

**Experts in system RAM.** A llama.cpp model whose experts are partly in
system RAM reads prompts in steps of its full batch (`ubatch-size` = the
batch size, 2048 unless set).

- llama.cpp calculates a step of 32 tokens or more on the GPU. Thus the
  experts in RAM go across to the GPU one time for each step. A larger step
  moves them fewer times for the same prompt.
- A larger batch size reads prompts faster, but needs larger compute
  buffers on the GPUs, which the measurement below counts.

**Embedding models.** Most embedding GGUFs read each text in one step, and
llama.cpp refuses a text that is longer than a step (512 tokens unless
set). For these, the host sets `batch-size` and `ubatch-size` to the batch
size, or to the context up to 8192. Models that take the last token (Qwen3
Embedding) read a text in many steps and keep the default.

**Models larger than system RAM.** A llama.cpp model that is larger than
the system RAM of the host is read directly from disk (the
`load-mode = dio` of llama.cpp).

- Smaller models are mapped. If such a model was mapped, the kernel would
  pull all of it through a page cache that cannot hold it, before anything
  reached the GPUs. It would do this one time for the measurement and again
  for the load.
- A 200 GB model on a 96 GB machine stayed for a very long time at 80 GB of
  RAM with the GPUs empty.

**Requests at the same time.** A chat model serves 1 request at a time
below a 200k context, 2 from 200k and 4 from 500k (Mistral 5 Nano on Maya uses one slot while drafting, and Strata always has one). The requests share one
cache of its context. Its parallel requests (llama.cpp) or max sequences
(vLLM) override this.

**When host-api starts.** It first clears its model servers. Requests that
arrive meanwhile wait, because what the old servers still hold is not known
yet. A host that was paused refuses them.

**When settings apply.** Settings apply at the next load, or immediately
with Reload. A change during the measurement before a load applies to that
load. Until then the model runs with, and the host reports, the
settings it loaded with. A placement that cannot work is refused when it is
saved, with the reason.

### GPUs, pins and room

**Each GPU** says which servers it can run (llama.cpp, vLLM, images,
speech), how much memory to keep free, or that it is left out.

- It can hold two or more models of all types.
- A divided model loads only when all its GPUs have room, and unloads from
  all at the same time.

**Pinned** models are loaded at start and never unloaded to make room.

**Making room.** When a model needs room, idle models are unloaded, least
recently used first. Embedding models and rerankers go last, because each
turn uses them.

- Only the models that must go are unloaded. A small one stays when a
  larger one makes the room.
- A pinned model or a model in use is never unloaded.
- After an unload, the host waits until the memory is back (a maximum of 30
  seconds) before it plans the next load on that GPU. Thus it unloads no
  more than it must, and an automatic context gets all the room.
- A model that can never fit fails immediately. It says why, for the
  placement that uses the most GPUs.
- ComfyUI can hold more than its recipes count (a recipe whose first job
  failed has only its estimate). Thus, before an image model is called too
  large, each idle recipe on its GPU is unloaded and the plan is made
  again.

### Queues

Requests wait in a queue for each GPU: chat first, then images, then
background work. While a model loads, requests for models already loaded on
other GPUs start immediately. Those for models on the GPUs of the load wait
for it. A request that waits too long fails with "The GPU is busy
with …".

A request for a loaded model also waits its turn when one ahead of it needs
room on that GPU. Thus images that never stop do not keep a chat waiting.
Embedding models, rerankers and the operator's own Load do not wait for this.

There are two exceptions to the wait limit:

- A request with the tag `X-Lyrica-Job` (`/v1`, an image job or a video
  job) waits a maximum of 15 minutes (API.md, "Job progress").
- The Load or the Pin of the dashboard waits for the full load (also a
  maximum of 15 minutes) and shows why it failed.

A load that fails is logged as `load failed` with its reason, never a
prompt.

### VRAM planning

**VRAM** is planned from the own measurement of llama.cpp where it has one.

#### The measurement

Before a llama.cpp model loads, the measure child of the router reads the
GGUF and the preset. It reports, for each GPU, the weights, the cache and
the compute buffers at that context. It allocates nothing
(`--models-memory-margin`, llama.cpp's README "Memory-based unloading").

- The measurement omits the vision projector and the LoRA adapters. They
  are added on the first GPU.
- It also omits the own context of the driver. Thus 0.5 GiB is added for
  each GPU.

#### When a GPU is short

When the measurement finds a GPU short, what it measured above the weights
and the cache of the estimate becomes the overhead of that GPU in the
planner.

- The planner adds its own cache estimate for each context that it tries.
  Thus the measured cache is not counted two times.
- Cache above that of the estimate counts for each token of context. Thus a
  shorter context removes it. The remainder counts at each context.
- The load is planned again from the top. Thus idle models are unloaded,
  more of the model moves to system RAM, or an automatic context becomes
  smaller to fit. The new placement is measured.
- After two such rounds, a short GPU refuses the load and names the
  measured need.
- Reload uses the same path.

#### When the measurement fails

A measurement fails when the measure child was not able to build the model.
The router does not say why. It can be the context or the batch size, or a
router that has stopped measuring at all (seen on mystria, where a restart
of the container fixed it).

- The failure drops the preset of the model, and the router reads the file
  again. Thus the next try measures again and does not read that failure
  back.
- The load is refused (`not_measured`). The message says to lower the
  context or the batch size, and, when every model is refused this way, to
  restart the llama.cpp container.

**Without a measurement** (failed, not done in a minute, or no figure for a
GPU), the load is refused the same way, and the log says `not measured`
with the reason. The host does not load on its estimate: a load on the
estimate hid a stuck router before.

If the router then unloads an idle model of the host to make its own room,
the host learns of it at the next request of that model. That request fails
one time ("try again") and loads the model again.

#### Loads that die or stall

- **A server that dies.** A llama.cpp server that dies during a load fails
  the load in a second, and the error names its exit code. The log says
  `load died`. For each of its GPUs, it gives the memory in use after the
  server was gone and what the plan gave it there. It also gives the other
  models of the router, because the own output of llama.cpp is off.
- **Time limit.** A load gets 10 minutes from the last time that the server
  read more of the model from disk (`/proc/diskstats` for the device of the
  models folder), and 10 more after it read all of it. Thus a 200 GB model
  on a slow disk loads, while a stuck load fails and says how much was
  read. Where that device is not listed (a multi-device filesystem such as
  btrfs or ZFS), the host does not count another disk's reads instead:
  loads show no progress and get 10 minutes in all, and the log says
  `no load progress` with the reason when host-api starts.
- **Progress.** The status reports the bytes that were read until then as
  the progress of the load.
- **Unload during a load.** To unload a model while it loads stops the load
  (`models/unload`). The server is told to unload it. Its GPUs count as
  releasing, as after each unload. The requests that wait for it end with
  `load_cancelled`.

#### GPU memory readings

The host reads GPU memory again for each status answer and before each load.
A request for a loaded model does not wait for a read. When the read fails
(`nvidia-smi` busy or gone), the last reading applies, and the log says so
one time for each outage.

VRAM use is then measured for each GPU at load and after the first
attributable request, completed or failed. A reading is kept only when
nothing else loaded or ran on that GPU meanwhile.

- For an image recipe, this is on its first job.
- This is not done for a SeedVR2 recipe. Its node frees its models after
  each job. Thus the reading would be only the CUDA context, and its
  estimate applies.
- The host keeps the larger measurement, buffers that became larger on
  first use included, until settings change.
- If a different model serves, or memory changes, during the request, the
  host tries the measurement again on a later request.
- A measurement larger than the room of a GPU (its memory minus what it
  keeps free) is put aside for the estimate. The model loaded in that room,
  thus the measurement included the full card or the memory of a different
  program.
- A GPU that holds an image recipe is planned as one that uses a minimum of
  what its models were measured to use. The cause is that between jobs
  ComfyUI holds less than its next job will use.

### At start

**At start,** host-api unloads each model that llama.cpp still holds and
that host-api did not load itself. Examples are models that were loaded
before host-api restarted alone (a new run of `install.sh` that does not
restart llama.cpp). Thus their memory is not counted as that of other
programs. If llama.cpp does not answer then,
`docker restart lyrica-host-llamacpp-1` clears it. In the same way, the
vLLM and Maya servers from before the restart are stopped. Pinned models
load after they are gone. A server that could not be cleared is logged as
`not reset`.

### Pause

**Pause** does these steps:

1. It refuses new work.
2. It lets the current job complete.
3. It unloads each model and stops vLLM and ComfyUI. The speech server
   restarts if it used a GPU.

Thus nothing of the host stays in VRAM. What was not unloaded shows on the
dashboard. Until Resume, new work gets "The model host is paused." Pause
stays after a restart.

## How it's put together

### `host-api`

`host-api` (the `src/` of this folder) is TypeScript that Node 24 runs,
with no npm dependencies. It is the only service with published ports:

| Port | Use |
|---|---|
| `127.0.0.1:7236` | The dashboard at the machine. The container accepts that listener only from the gateway address of Docker, which is where published loopback traffic arrives. |
| `<LAN address>:7236` | Everything else, through TLS 1.3. It is never published on each interface, because the published ports of Docker bypass the firewall of the machine. |
| `<LAN address>:7237` | API access (host/API.md, "API access"). It listens only while the operator has API access on. |

### The model servers

The model servers are the official llama.cpp and vLLM images, pinned by
digest.

- The vLLM image gets one layer on top of it here (`vllm/Dockerfile`): the
  audio libraries `soundfile` and `soxr`, pinned by hash. The dictation of
  Voxtral needs them, and the image does not have them.
- The servers log nothing (the `none` log driver of Docker).

**Compose files.** `install.sh` selects one of these:

| File | Images |
|---|---|
| `compose.nvidia.yaml` | CUDA. |
| `compose.amd.yaml` | ROCm. |
| `compose.vulkan.yaml` | Vulkan (llama.cpp only). |

For ROCm, it adds `compose.hsa.yaml` for `--hsa-override`, and
`compose.apu.yaml` (unified memory) on an APU alone.

**CDI.** For NVIDIA without the nvidia runtime of Docker (NixOS),
`compose.cdi.yaml` replaces the GPU reservations with CDI devices.

It does the same on a driver from 525 to 569, which is older than the CUDA
12.8 of the images. On a CMP 100-210 with Strata, whose image is CUDA 12.9,
it does this on a driver up to 574. The cause: the container toolkit would put the
forward-compat library of CUDA before that of the driver, and that library
runs only on datacenter cards. `install.sh` then does these steps:

1. It writes `/etc/cdi/nvidia.yaml` without the `enable-cuda-compat` hook
   of the toolkit.
2. It sets `NVIDIA_CTK_CDI_GENERATE_DISABLED_HOOKS=enable-cuda-compat` in
   `/etc/nvidia-container-toolkit/nvidia-cdi-refresh.env`, for the spec
   that the toolkit writes at each boot.
3. It restarts Docker when a spec changed.

The CUDA 12 images then run on the own library of the driver: llama.cpp,
whisper.cpp and voices. The engines on CUDA 13 need driver 580
([Engines](#engines)). This needs
`nvidia-ctk` and the CDI support of Docker (on by default from Docker 28).

#### On a host with a CMP 100-210

On a host with a CMP 100-210 (PCI ID `10de:1df4` or `10de:1d84`),
`install.sh` adds `compose.cmp.yaml`.

- Its llama.cpp (`llamacpp/Dockerfile`) is built at the tag of the stock
  image.
- host-api reads prompts on the CMP in steps of 2048 tokens
  (`ubatch-size`).

**The tensor probe.** The FP16 tensor cores of the card are throttled until
the card is unlocked (see "CMP 100-210 unlock"). Thus, at each start,
`entrypoint.sh` runs `tensor-probe`, which times the tensor cores on each
sm_70 GPU (approximately 512 cycles for each instruction when throttled, 37
when unlocked).

- **Throttled, or when it cannot tell:** it sets the two switches that
  `throttled-tensor.patch` adds. Quantized models use int8, as
  `GGML_CUDA_FORCE_MMQ` would. Flash attention on sm_70 uses the tile
  kernel wherever llama.cpp has one for the head size. That reads prompts
  approximately three times as fast as the stock image. It changes nothing
  on Turing and newer cards.
- **Unlocked:** llama.cpp makes its own selections, which read prompts
  approximately two times as fast again.

**Prebuilt images.** CI publishes this image, the images of sd-server and
whisper-server, ComfyUI on CUDA, the two CUDA flavours of the Kokoro speech
server and the two of the Qwen3-TTS one
(`.github/workflows/prebuilt-images.yml`). The tag is a hash of their build
folder and CUDA capabilities. The registry is the one that `prebuilt.sh`
names (one line, or `LYRICA_HOST_REGISTRY`).

- `install.sh` pulls the tag that matches its own code when the image
  covers the compute capability of each GPU. ComfyUI and Kokoro have no such
  list, because an image built on the host would hold the same packages.
- It checks the content label of the image. Then it runs the image by the
  digest that it checked. Thus a tag that is pushed again later changes
  nothing.
- When the registry cannot be reached, it uses the image that it pulled
  before, after the same checks.
- In other cases it adds `compose.cmp.build.yaml` (or
  `compose.sdcpp.build.yaml`, `compose.whisper.build.yaml`,
  `compose.comfyui.build.yaml`, `compose.speech.build.yaml`) and builds the
  image on the host. This takes some time, and the script says
  why.

#### llama.cpp

llama.cpp runs in router mode.

- host-api writes its preset file (the file, the GPU and the context of
  each model). It reads the measurement of the router for the preset
  (above). Then it loads and unloads models through the API of the router.
- Each loaded model keeps prompts in host memory (`cache-ram`). The size is
  an eighth of the memory of the machine, to a maximum of 64 GiB, where
  that is more than the own 8 GiB of llama.cpp. Thus threads that take
  turns on a model do not each read their full conversation again. An
  embedding model and a reranker keep none.
- host-api leaves the CPU threads of llama.cpp to llama.cpp, which uses one
  for each physical core. The `machine` of the status names the CPU and
  counts the cores.

#### vLLM and Maya

vLLM runs below `vllm/supervisor.py`. The supervisor starts one server for
each vLLM model on its GPUs, as host-api asks in a file, each in its own
process group.

- A server that crashes is restarted after a wait that increases (10
  seconds, doubled each time, to a maximum of 5 minutes).
- The supervisor reports the servers that it runs, until their processes are
  gone, and servers that exited, in the `vllm-status` volume.
  Thus a load that cannot start fails immediately, with the exception that
  vLLM printed (such as a missing library) when there was one.
- Until the server answers, the supervisor keeps only the last exception
  line that the server printed, in memory. It skips the closing "see root
  cause above" of vLLM. After that, the output of the server is read and
  dropped.
- Chat models keep prompts in host memory when their GPUs have no more room
  (`--kv-offloading-size`). Thus threads that take turns on a model do not
  each read their full conversation again. vLLM takes this memory when it
  starts. Thus its models share one budget: an eighth of the memory of the
  machine, to a maximum of 64 GiB. The first model gets all of it, or half
  of the free memory if that is less. Below 1 GiB, a model gets none.
- This cache is in the `/dev/shm` of the container (`shm_size`), never on
  disk. vLLM deletes the name of the file after it opens it, so the memory
  is free when the server stops.

Maya (the engine `maya`) runs below the same supervisor in its own container, from
`maya.json`. It reports to the `maya-status` volume. Each launch requires
the host's selected context in `maxModelLen`. The host checks the live
window in Maya's `/v1/models` response before accepting a chat. If the
window is missing or too short, the host stops the load. See
[Maya context length](../docs/guides/host-serving.md#maya-context-length).

Strata (the engine `strata`) runs the same way, from `strata.json`, with the
`strata-status` volume and the same check of its context.

#### VRAM readings

host-api reads VRAM with `nvidia-smi`, through the `utility` capability of
NVIDIA, or from the sysfs of AMD (with GTT for an integrated GPU).

- With ROCm, AMD GPUs have the numbers that ROCm gives them. With Vulkan,
  they are numbered by PCI address.
- Without a KFD topology (no `/dev/kfd`), integrated GPUs cannot be
  recognised. Thus their shared memory is not counted.

### `speech`

`speech` (`speech/`) is our image. It is a small Python server around ONNX
Runtime that loads and unloads voice models as host-api asks. CI
publishes the two CUDA images (`speech-cuda` and `speech-cuda-volta`).
`install.sh` builds the CPU image on the host (`compose.speech.build.yaml`),
and a CUDA image only when it cannot pull it.

### `fetch`

`fetch` (`src/fetch/`) does the downloads. It is the same image as
host-api, with a different command.

- It is the only container that goes out, on the `egress` network, alone.
- host-api calls it through the internal `fetch-api` network, and it is not
  on `models`. If it calls host-api, it gets no more than a device on the
  LAN: a request needs a paired client, the password or an API key.
- It mounts only `lyrica/`, read-write, and has no GPU.
- It answers only the address of host-api.
- The download record and the download list are in its own `fetch-data`
  volume.

### host-api has no route out

host-api sees each prompt. Thus it must not start a connection to any
place, and neither must anything on the `models` network.

**`models`** is internal: host-api and the model servers. It has no route
out, and nothing outside can reach it.

**`edge`** holds only host-api, at a fixed address (`HOST_API_IP` in
`.env`). The published ports arrive there. Docker does not masquerade it.

#### The egress rules

- `egress.sh` adds iptables rules (a `LYRICA-HOST-API` chain, called from
  `DOCKER-USER` and `INPUT`). The rules let replies through. They drop each
  connection that host-api starts, to the internet or to this machine, DNS
  for outside names included.
- This machine also has an address on the bridge of each internal network
  (`models`, `fetch-api` and `tailscale-api`). A second chain on `INPUT`
  (`LYRICA-HOST-INNER`) drops each connection that a container starts to
  this machine there. The containers still reach each other.
- `install.sh` applies the rules before it starts the stack. On the first
  install, it adds the rules for the internal networks immediately after
  Docker makes them, and keeps the names of their bridges in `.env`
  (`INTERNAL_BRIDGES`).
- Docker names a bridge by its network. Thus, after you remove the networks
  of the stack (`docker compose down`), run `install.sh` to start it again,
  not `docker compose up`: the new bridges have no rules until then.
- `install.sh` installs `lyrica-host-egress.service`. The service applies
  the rules before Docker starts at boot, and again on each Docker restart.
- At boot, the service also waits a maximum of a minute for the LAN address
  to appear. Thus, on a DHCP machine, Docker does not try to publish the
  port of host-api before the address exists. The bind would fail, and
  Docker does not try it again.
- The DNS server of host-api is a blackhole address. Container names still
  resolve, and outside names never do. Its networks have no IPv6.
- Without systemd, run `host/egress.sh apply` yourself after each boot and
  each Docker restart.
- `install.sh` checks that host-api cannot connect out, or to this machine
  through an internal network, and stops host-api if it can.

#### A LAN address that changes

`install.sh` also installs `lyrica-host-lan.timer`, which runs `lan.sh` 30
seconds after boot and each 5 minutes.

- When DHCP or a move to a different network gives the machine a new
  address, Docker starts host-api with no published port (127.0.0.1:7236
  included, thus the updater cannot pause it).
- `lan.sh` then gets the new private IPv4 address on the interface that
  install.sh recorded (`LAN_INTERFACE` in `.env`). It writes the address to
  `.env` and starts host-api again on it.
- It never uses a public address, and does not change an IPv6 LAN address.
- It does not start a host-api that `install.sh` or the operator stopped.
- A paired Lyrica that reaches the host by its old LAN address needs the
  new one below Edit → Addresses. One that reaches it through Tailscale
  does not.
- A new run of `install.sh` also detects the address again when the saved
  one is gone.

#### The tailscale service

With Tailscale, the `tailscale` service has its own network out
(`tailnet`). It reaches host-api through an internal network
(`tailscale-api`).

- It runs with no capabilities and uploads no client logs to Tailscale
  (`TS_NO_LOGS_NO_SUPPORT`).
- All sign-ins through Tailscale come from its address. Thus they share one
  rate limit.
- With `--tailscale-ssh`, only this service also reaches port 22 of the
  machine (through `host.docker.internal`, the host gateway of Docker). The
  egress rules of host-api do not change.

### The Docker socket and the volumes

No container mounts the Docker socket.

| Volume | What it holds |
|---|---|
| `data` | The key, the certificate and the state of host-api (below). |
| `fetch-data` | The download record and the download list of fetch. |
| `serving` | What host-api asks of the model servers (the preset of llama.cpp, the wanted servers of vLLM, chat templates, the links of SeedVR2). It is read-only for them. |
| `vllm-status` | The report of the vLLM supervisor of the servers that it runs and those that exited. It is read-only for host-api. |
| `vllm-cache` | Compiled TorchInductor, Triton and FlashInfer GPU kernels for vLLM (`/root/.cache`). Keeps cold starts fast across restarts; holds no prompts or user data. |
| `strata-status` (with Strata only) | The same report, for Strata. It is read-only for host-api. |
| `comfyui-status` (and `sdcpp-status`, `whisper-status` where those run) | The run that each gate started. It is read-only for host-api. |
| `tailscale` (with Tailscale only) | The node state of the tailscale container. Thus the machine keeps its tailnet identity across restarts. |

The models folder is mounted read-only in all containers. The exception is
its `lyrica/` subfolder, which only fetch writes.

### Keys and state

The key, the certificate and the state of the host are in the `data`
volume. Only the user of host-api can read them.

- The state is: paired clients, the password hash, pause, GPU settings,
  model placements and serving settings, pins, measured VRAM and usage
  counts.
- If the state file is damaged, the host sets it aside as
  `state.json.damaged`, starts with no saved state and says so on its
  dashboard.
- Prompts are never stored.
- The log of host-api has no text: only event names, IDs and counts, never
  the pairing code.

### What a request leaves behind

The host keeps usage counts and pairing records. It keeps request content
in memory. Encrypt swap to keep that content off unencrypted storage.

- The model servers log nothing (the `none` driver of Docker) and write
  request data only to `tmpfs` (only compiled vLLM kernels in `vllm-cache`
  and Maya shard packs in `maya-packs` use volumes).
- Each model server runs with a read-only root file system and no
  capabilities. Thus a write anywhere else fails.
- Each `tmpfs` has a size limit: 8 GiB for the `/tmp` of ComfyUI and Maya, 1
  GiB for that of Strata, 2 GiB for all others. A server that fills one gets a "no space" error and
  cannot take the memory of the models.
- No container leaves a core dump when it crashes (`ulimits: core: 0`). On
  a machine with `systemd-coredump` (the default of NixOS), a core dump
  would keep the memory of a crashed server on disk, prompts and images
  included.

The lifetime of cached data depends on the model server.

| Service | What stays |
|---|---|
| host-api | Only while the request runs. |
| llama.cpp | A [cleanup request](API.md#forget) asks to erase the slots of each model used by the client. Copies in the RAM prompt cache remain until replaced or the model unloads. `--no-slots` disables the status view. The erase route uses `slot-save-path` on the container's `/tmp` (tmpfs). |
| vLLM | Its prefix cache, on the GPUs and in host memory (never on disk), until newer prompts replace it, the model unloads, or a [cleanup request](API.md#forget) drops it (`vllm/lyrica_forget.py`). Its output is dropped after it answers. |
| Strata | Its last conversation, on the GPU, and the copy that `checkpoint.patch` keeps of its newest tokens, approximately 180 MiB of locked system RAM (never swapped, never on disk). Both stay until another conversation replaces them or the model unloads. A cleanup request does not erase them. |
| ComfyUI | Its node cache of the last job, and its last 300 console lines (the exception of a node that fails can contain prompt text). Its history is cleared after each job, and its uploads are blanked. Its folders are emptied each time that it starts or stops. It stops after its recipes were idle for 10 minutes. |
| sd-server | A completed job, its prompt and its images, for ten minutes. It has no call to clear one. |
| speech and whisper-server | Nothing after the request. |

The kernel can swap out memory, including `tmpfs`. See
[network, memory and swap](../docs/guides/host-installation.md#network-memory-and-swap)
for configuration and [Forget](API.md#forget) for client cache handling.

### Images, CI and tests

- Images are pinned by digest.
- `install.sh` builds `host-api` from this checkout.
- CI builds the stack on pull requests that touch `host/`.
- `test/stack/network.sh` checks the network layout on a stack in
  operation.

### Firewall reloads

The address check of the local dashboard and the egress rules assume the
port publishing of Docker and its iptables firewall backend. After a
firewall reload that flushes INPUT, run
`systemctl restart lyrica-host-egress`.
