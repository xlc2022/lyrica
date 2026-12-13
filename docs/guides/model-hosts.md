# Model hosts: deploying a GPU machine for Lyrica

A model host is a Linux machine with a GPU that you control. It runs text,
image, video and speech models for Lyrica.

1. Make sure that the machine is sufficient: [The machine](#the-machine).
2. Install the host software: [Install](#install).
3. Pair the host with Lyrica: [Pair it with Lyrica](#pair-it-with-lyrica).

The host software is the stack in `host/`. It runs on NVIDIA and AMD GPUs.
The stack has these parts:

- llama.cpp and vLLM for text.
- ComfyUI for images and video.
- A small speech server for voices.
- `host-api`. After you pair the host one time, `lyricad` connects to
  `host-api` with mutual TLS.

This guide follows `host/install.sh`. These documents are the reference:

- [host/README.md](../../host/README.md) describes the stack.
- [host/PAIRING.md](../../host/PAIRING.md) describes the pairing.
- [host/API.md](../../host/API.md) describes the API.
- [docs/models.md](../models.md) ("Model hosts") describes how Lyrica uses
  a host.

**What has and hasn't been exercised.** CI installs the stack with
`install.sh --no-gpu` on pull requests that touch `host/`, and checks its
network layout on the running containers. The CUDA and ROCm images build
only when the files that go into them change. Real hardware so far: an
RTX 3090 (chat and Wan 2.2 5B clips), the development deployment's host
(Qwen-Image 2.1 edits) and a CMP 100-210 (chat, dictation, voices and
stable-diffusion.cpp images, with starters from the hub); the briefs
record each run. The voice and dictation choices below come from a
benchmark the owner ran on a Windows machine with an RTX 3090, outside
this stack. Expect a new machine to turn something up; the checklist at
the end is for that.

## What a host is to Lyrica

- An **endpoint** of kind local, with a list of addresses tried in order
  and the host's key fingerprint pinned at pairing. Trust is in the key:
  addresses can change freely, and a host whose key changes is refused
  until it is paired again.
- Either **shared** (in `self.db`, every user can use it, only an
  administrator pairs or manages it) or **personal** (in one user's
  `user.db`, seen by nobody else).
- Every model file on it is an **offering** you can put in a preset's
  list, like a model on any other endpoint. Its context length, tool and
  vision support, and voices are read from the host.

A host that is off, paused or busy is skipped for the next model in the
list, so several hosts (or a host and a cloud model, in a general preset)
back each other up. When a host is busy, `lyricad` waits for the GPU up to
15 minutes on a text request (chat, sleep, subagents), since a very large
model can take minutes to load. A chat thread says what it waits for.
The daemon waits up to 30 minutes in all, including the GPU wait, for an
answer to start, so a slow model still has time to read a long prompt.

## The machine

- Linux: Debian or Ubuntu, or NixOS with the flake's `model-host` module
  first ([host/README.md](../../host/README.md), "On NixOS"). It has run on
  one NixOS machine with an NVIDIA card. With `gpu = "nvidia"` on a machine
  still running nouveau, the first `nixos-rebuild switch` exits with code 4
  because the CDI generator finds no driver loaded; reboot once and it
  passes. The harness's units start either way.
- The GPU driver: NVIDIA's, or `amdgpu` (with ROCm kernel support,
  `/dev/kfd`, for the ROCm backend). An NVIDIA driver from 525 to 569 is
  fine: `install.sh` gives the containers its own CUDA library through CDI,
  which needs Docker 28 or later (host/README.md).
- Docker with the compose plugin, using its **iptables** firewall backend
  (the default). Podman and Docker's nftables backend are refused: the
  rules that keep `host-api` from connecting out need the `DOCKER-USER`
  chain.
- The container runtime's GPU support: `nvidia-container-toolkit` for
  NVIDIA (`nvidia-ctk runtime configure --runtime=docker`, then restart
  Docker). AMD needs only the `render` group and `/dev/dri`.
- `iptables` and `git`. systemd keeps the egress rules across reboots;
  without it you run `sudo host/egress.sh apply` after every boot and
  Docker restart.
- **Internet at install and update:** the image registries, GitHub (the
  ComfyUI image's pinned nodes) and, for vLLM, PyPI (`pypi.org` and
  `files.pythonhosted.org`), since its image is built here over the pinned
  vLLM image with two hash-pinned packages. A proxy or firewall that
  allows only the registries fails the vLLM build.
- A user in the `docker` group to run the script as: it runs `docker
  compose` as you, and uses `sudo` only for the egress rules, their unit
  and the updater (its state folder, any deploy key, script and units).
- A **models folder**, `/srv/models` by default, on a disk with room for
  what you'll download. It must exist before the script runs, and you must
  be able to create its `lyrica/` subfolder:

  ```sh
  sudo mkdir -p /srv/models && sudo chown "$USER" /srv/models
  ```

  On NixOS the module creates it instead: `services.lyrica-host.modelsDir`,
  `/srv/models` by default, with its `lyrica/` subfolder. Give the script
  the same folder.

  It can be one another program already uses, such as LM Studio's; the
  stack mounts it read-only and writes only into `lyrica/`. To move to
  another folder later, see [Operating a host](#operating-a-host).

  On a disk of its own, Docker must start after that disk is mounted: a
  container started first sees an empty folder until it restarts, and
  every ComfyUI recipe fails with `prompt_outputs_failed_validation`. Add
  `RequiresMountsFor=/mnt/models` (your mount point) to `docker.service`
  with `sudo systemctl edit docker`, or on NixOS:

  ```nix
  systemd.services.docker.unitConfig.RequiresMountsFor = [ "/mnt/models" ];
  ```

  If it has already happened, restart the stack's containers:
  `docker restart $(docker ps -q --filter
  label=com.docker.compose.project=lyrica-host)`.
- A **private LAN address** (10/8, 172.16/12, 192.168/16, or a tailnet
  address). Docker's published ports bypass the machine's firewall, so the
  script never publishes on every interface, and a detected address that
  isn't private is dropped rather than offered. An address you type, or
  give with `--lan`, is used as given, so don't give it a public one.
  Optionally Tailscale: the stack can join your tailnet as a device of its
  own, with no Tailscale installed on the machine.
- **Memory beside the GPU:** each loaded llama.cpp model keeps recent
  prompts in the machine's own memory (`cache-ram`), an eighth of it up
  to 64 GiB, where that is more than llama.cpp's own 8 GiB.
- **Swap encrypted, or none:** the model servers keep prompts and images
  only in memory (host/README.md, "What a request leaves behind"), but the
  kernel can write that memory to swap. Encrypt the host's swap as on
  Lyrica's own server: on NixOS, `randomEncryption.enable = true` on its
  `swapDevices` entry; on Debian or Ubuntu, a swap line in `/etc/crypttab`
  keyed from `/dev/urandom`.

### AMD GPUs

ROCm runs everything, but only on the GPUs its images are built for. For
any other AMD GPU, such as Vega or a Radeon 780M, the script picks
**Vulkan**, which serves llama.cpp (GGUF) models only: no vLLM, no images,
and voices on the CPU. `--amd-backend` chooses yourself; `--hsa-override
11.0.0` runs a 780M on ROCm as a gfx1100, which AMD doesn't support and
which works on some machines and not others. An integrated GPU beside a
discrete one is left out until you untick **Left out** in its **Edit** on
the dashboard. The supported GPUs and the memory an integrated GPU can use
are in [host/README.md](../../host/README.md#amd-gpus). None of the AMD
paths has been tried on hardware.

### A CMP 100-210

The CMP 100-210 (PCI ID `10de:1df4` or `10de:1d84`) is a mining card with
throttled FP16 tensor cores. The script detects it and uses a llama.cpp
that checks the tensor cores at each start: throttled, quantized models
use its int8 units and flash attention avoids the tensor cores, which
reads prompts about three times as fast as the stock image. It downloads
the image CI built (a few GB) when the host's GPUs are among those it
covers, and otherwise builds it here, which took 25 minutes on a 4-core
machine; it says which. `LYRICA_HOST_REGISTRY` points it at another
registry, such as a Forgejo instance's. On a machine with another NVIDIA
card besides the CMP, a first install puts images on that card with
ComfyUI, which edits too, and a `COMFY_GPU` list naming both drops the
CMP, since ComfyUI can't run on it. Only when the image GPUs are CMPs
alone (`COMFY_GPU`, the first one listed) is ComfyUI not started and
stable-diffusion.cpp, downloaded the same way (or built, 18 minutes),
makes the images instead: create only, for Z-Image, Qwen-Image, Krea 2,
FLUX and SDXL recipes without LoRAs. The first image after a load takes
about 2.5 minutes while it converts the weights to Q8_0; a GGUF keeps its
own quantisation. Krea 2 has its own starter there, Krea 2 Turbo Q5
(GGUFs, about 13.4 GB), which fits the card's 16 GB: about 70 seconds an
image once loaded, 2.5 minutes cold. vLLM models can't run on the card (with
only CMPs, the installer doesn't install vLLM at all), so
dictation runs on whisper.cpp instead, with its own starter
(large-v3-turbo q8_0). Voices run on it with an older cuDNN, so on such a
host a Blackwell card can't run voices. Details are in
[host/README.md](../../host/README.md#image-models).

The card can be unlocked at every boot
([cmp100-unlock](https://github.com/mintoriakamoto/CMP100-210xFULLTENSORSxGEN3x1)):
full-rate tensor cores and PCIe Gen3, lost at power-off. Unlocked, prompts
read about twice as fast again, images take about 20 seconds instead of
27 (Z-Image Turbo, 1024×1024, 8 steps), and a model already in memory loads
about 3 times as fast. A recipe whose parts fit in the card's memory at
F16 runs at F16; Z-Image's don't on a 16 GB card, so it stays at Q8_0 with
flash attention on. The images notice it by themselves at each start.

- **Debian or Ubuntu:** `install.sh` offers it, or run `host/cmp-unlock.sh`.
  It needs NVIDIA's proprietary driver (not `-open`) from a branch
  between 525 and 580 (580 is the last for Volta; below 570 the host
  needs Docker 28 or later, as above), Secure Boot off and the kernel's
  headers, builds a kernel module, and blacklists `nouveau` and
  `nvidia_drm`, so a desktop drawn by an NVIDIA card would lose its
  display. Then reboot.
- **NixOS:** `services.lyrica-host.cmpUnlock.enable = true;`, then
  `nixos-rebuild boot` and reboot. It uses the 580 driver with the
  proprietary modules.
- **Check:** `journalctl -u cmp100-unlock -b` ends with `PASS`, and
  `cmp100-bench` reports about 37 cycles per instruction (512 when locked).
  Without root, `docker exec lyrica-host-llamacpp-1 /app/tensor-probe`
  prints `full` or `throttled`; nothing means CUDA itself fails in the
  container, so no model would use the GPU either.
- **A card with its Gen3 fuses blown:** the boot run fails with
  `OPT_PCIE_BOOT_GEN23/GEN3_DISABLE fused`. Set `CMP100_PCIE=2` in
  `/etc/cmp100-unlock.conf` (the file overrides the unit's `--gen2`), run
  `sudo cmp100-unlock --force` once or reboot, and check the journal again.
- **Skip or undo:** add `cmp100.skip` to the kernel command line for one
  boot; `host/cmp-unlock.sh --remove`, or set the option false, to undo.
  A run started by hand refuses while the host's containers hold the GPU.

### Full-rate tensor math

GeForce cards run FP16, BF16 and TF32 tensor math at half the rate of the
same chip sold as a workstation card.
[gpu-unlock](https://github.com/Zagitta/gpu-unlock), a kernel module,
lifts that cap at every boot, before the NVIDIA driver loads. Upstream
reports faster prompt reading on vLLM (25 to 55%), image and video
making, and little change for quantized GGUF models or for writing
tokens. On an RTX 3090 under NixOS, a warm Krea 2 image went from 14.9
to 9.4 seconds, a Qwen-Image edit from 11.1 to 7.0, and a 5-second Wan
14B clip from 427 to 283. It's optional and off by default.

- **Cards:** GeForce RTX 30 (stable upstream); RTX 20 and 40 are
  experimental. Not RTX 50, workstation cards or the CMP 100-210 (its own
  unlock is above). Tried here on one RTX 3090 with NixOS; the Debian
  script hasn't run yet.
- **Debian or Ubuntu:** `host/gpu-unlock.sh`. It lists the cards it would
  unlock and asks first, then fetches the pinned upstream commit and two
  files from NVIDIA's driver (checked against pinned checksums), builds
  DKMS packages, installs them and adds `gpu_unlock.targets=all` to GRUB's
  kernel command line through `/etc/default/grub.d/lyrica-gpu-unlock.cfg`.
  Without GRUB, add that parameter yourself. Keep your distribution's
  headers package (`linux-headers-amd64`, `linux-headers-generic`)
  installed so DKMS builds it for new kernels; with Secure Boot, enroll
  DKMS's key the first time (`mokutil --import`).
- **NixOS:** `services.lyrica-host.gpuUnlock.enable = true;`, then
  `nixos-rebuild boot`. The firmware is unfree: with an
  `allowUnfreePredicate`, also allow `gpu-unlock-firmware`.
- **Reboot**, then check: `journalctl -k -b | grep gpu_unlock` says
  `unlocked` for each card.
- **Undo:** `host/gpu-unlock.sh --remove` and reboot; on NixOS, set it
  false and rebuild, or boot the previous generation. For one boot,
  delete `gpu_unlock.targets=all` in the boot menu's editor.

It runs as root before the driver, on the machine that holds Lyrica's
memory if `lyricad` runs there too. At the pinned commit it opens no network
connection and writes no files; it touches only the cards it supports,
through their registers and NVIDIA's own signed firmware. A suspend
resets the unlock and the module redoes it on resume; hibernation isn't
covered.

## Install

Lyrica can do this for you on a Debian or Ubuntu machine over SSH. Give a
thread access to the machine and ask Lyrica to install a model host there.
The agent checks the machine, asks before changing anything system-wide,
and shows the two steps that need root on cards. Run them with your sudo
password on the card or in your own terminal; with passwordless sudo the
agent runs them after you approve. Lyrica pulls the images in the background
and ends with a pairing code. If the GPU has no driver yet, the agent offers
to install your distribution's driver, which adds a root step and a reboot.
With Secure Boot on, you enroll the driver's key at the machine's screen.
If someone else uses the GPU, Lyrica leaves the host paused. For a CMP
100-210, the agent also asks whether to install its unlock and has you reboot
before the pairing code. On NixOS, Lyrica stops and says the module comes
first. If you want the host on your tailnet, Lyrica asks for a Tailscale auth
key on a card: make it one-off and short-lived in Tailscale's admin console
and type it there, never in chat. It goes only to the script's input, which joins the host's own tailnet device and
starts its container again without the key. The steps below are the
same ones, by hand.

```sh
git clone https://github.com/xlc2022/lyrica && cd lyrica
host/install.sh
```

On NixOS, add the `model-host` module to your system flake and rebuild it
first, from your configuration's own folder (`sudo nixos-rebuild switch
--flake .#<machine>`; [host/README.md](../../host/README.md), "On NixOS"),
then clone into its `checkout` folder. The clone has a `flake.nix` of its
own that is not a system configuration: never run `nixos-rebuild` or `nix
flake update` from it, only `host/install.sh`. `/srv` belongs to root, so
make the folder yours first:

```sh
sudo mkdir -p /srv/lyrica-host && sudo chown "$USER" /srv/lyrica-host
git clone https://github.com/xlc2022/lyrica /srv/lyrica-host && cd /srv/lyrica-host
host/install.sh
```

It first checks the GPU, the driver and Docker's GPU support, and for AMD
picks ROCm or Vulkan. Then it asks three questions, each with a default:
the host's name (lower-case letters, digits and dashes;
`lyrica-<hostname>`), the LAN address to publish on (detected, if the
detected one is private), and the models folder. Then it:

1. Writes `host/.env` (mode 0600) with the answers, the compose files to
   use, and the fixed address of `host-api`'s own bridge.
2. Applies the egress rules (`egress.sh`, with sudo) and installs
   `lyrica-host-egress.service`, which applies them again at boot and after
   every Docker restart. At boot it waits up to a minute for the LAN
   address, so on a DHCP machine Docker doesn't start before the address
   exists; since 2026-11-15 a Docker drop-in you added to order it after
   the network is no longer needed and can go once the host is updated.
   It also installs `lyrica-host-lan.timer`: when DHCP or a move gives
   the machine another LAN address, host-api is published on the new one
   within 5 minutes (`host/lan.sh`), so the dashboard and Update… keep
   working. If Lyrica reaches the host by its LAN address, put the new
   one in the host's Edit → Addresses; a host reached over Tailscale needs
   nothing. A DHCP reservation for the machine avoids both.
3. On a systemd machine, installs the updater (see Upgrade below); on
   NixOS the module declares it, and this step sets up the rest. While the
   repository is public the updater fetches over
   HTTPS and needs no key. If it isn't, the first run makes a key and
   prints it from `/etc/lyrica-host/deploy-key.pub`: add it to the GitHub
   repository as a read-only deploy key (Settings → Deploy keys). The
   updater needs `jq` and `git`, and `ssh` for a deploy key; without them
   the host reports it unavailable and says which to install.
4. Builds the `host-api` and speech images and starts the stack
   (`docker compose up -d`). The ComfyUI image is large and builds here
   too, from pinned commits.
5. Checks that `host-api` can't open a connection to the internet, by
   address or by name, and stops it if it can.
6. Offers to set a dashboard password.
7. Prints the dashboard addresses and the host's **key fingerprint**. Keep
   the fingerprint: you check it against what Lyrica shows after pairing.

Options, for a second run or a non-interactive one (`host/install.sh --help`):

| Option | Use |
|---|---|
| `--name NAME`, `--lan ADDRESS`, `--models DIR` | The three answers, as flags. |
| `--tailscale NAME` | Also join the tailnet as device `NAME`. Asks once for an auth key; the key is dropped from `.env` and from the tailscale container's environment once the device has joined. The device sends Tailscale no client logs (`TS_NO_LOGS_NO_SUPPORT`), so Tailscale support can't read them; an older host gets this with its next Update…. |
| `--no-lan` | Reachable over Tailscale only (needs `--tailscale`). |
| `--no-tailscale` | Leave the tailnet. |
| `--tailscale-ssh`, `--no-tailscale-ssh` | With `--tailscale`: the host's tailnet device also forwards port 22 to the machine's own sshd, so a machine with no Tailscale of its own can be added to Lyrica as a machine at `NAME.<tailnet>.ts.net`. Kept in `.env` (`TS_SSH=1`) until `--no-tailscale-ssh`. Your tailnet's access rules decide who can reach that port 22. sshd sees every such login come from the container's Docker bridge address, so a `Match Address` rule for private ranges, or fail2ban, treats tailnet logins as local ones; sshd must listen on that bridge (the default, all addresses, does). |
| `--vendor nvidia\|amd`, `--amd-backend rocm\|vulkan`, `--hsa-override VER` | Override what was detected. |
| `--yes` | No questions: defaults and flags. |
| `--cmp-unlock` | On a CMP 100-210, install the unlock without asking (`--yes` alone skips it). |
| `--glm5.3f-sglang`, `--no-glm5.3f-sglang` | A trial, NVIDIA RTX PRO 6000 (sm_120) cards only: also run SGLang for the starter GLM 5.3 Flash NVFP4, named "GLM-SGLang" in Lyrica and the dashboard. Kept in `.env` (`SGLANG=1`) until `--no-glm5.3f-sglang`. The first start compiles its kernels (10 to 20 minutes). See host/README.md, SGLang. |
| `--no-gpu-p2p`, `--gpu-p2p` | Turn off direct copies between GPUs for a model split across them (vLLM, SGLang), for a board where they hang, such as one whose IOMMU translates (`dmesg` says "Default domain type: Translated"). Slower; the kernel option `iommu=pt` often fixes P2P instead. Kept in `.env` (`NCCL_P2P_DISABLE=1`) until `--gpu-p2p`. See host/README.md, GPU P2P. |
| `--no-start` | Write `.env` only. |
| `--no-gpu` | `host-api` alone, no model servers. What CI uses. |

Running the script again keeps `.env`'s values as defaults, rebuilds, and
restarts the stack in place, also on a machine with many network
interfaces (Docker's, for one). That is how you change a setting.

## The dashboard

- From Lyrica: the **Dashboard** link on the host's card in Models opens
  it in a new tab.
- At the machine: `http://127.0.0.1:7236`, no login.
- From the LAN: `https://<LAN address>:7236`, with the password. The
  certificate is the host's own, so the browser warns; check its
  fingerprint against the one the script printed.
- Over Tailscale: `https://NAME.<tailnet>.ts.net`, with the password and
  Tailscale's certificate.

Until a password is set (by the script, or on the dashboard at the
machine) it opens only at the machine. It looks like Lyrica's own pages:
the host's state with **Pause** at the top, and sections down the left:
**Overview** (the GPUs and what is loaded on them), **Text models** (each
model's **Settings** opens a drawer), **Image models**, **Downloads** (the
queue only), **API access** (below), usage, paired Lyrica servers and the
password. Text models and Image models each open their own Download page,
with Starters, Hugging Face, ModelScope and Link. A host shows this layout
from its 2026-11-16 update.

### Use a model from your own programs

Your own programs can use one model on the host through the OpenAI API.
Run Update… on the host first: it brings the new port and Tailscale
settings. Then, at the machine or signed in with the password, open **API
access** on the dashboard, pick the **Model**, press **Turn on** and copy
the key, which is shown only once. Anyone with the key can use that model,
so keep it like the password. **Regenerate key…** makes a new one, and
**Turn off…** stops it.

Point the program at one of the section's **Address** lines:

- On the LAN: `https://<LAN address>:7237/v1`. Port 7237 answers only
  while API access is on. Download the host's certificate under
  **Certificate** and have the client trust it: `curl --cacert`,
  `SSL_CERT_FILE` for Python's OpenAI SDK, `NODE_EXTRA_CA_CERTS` for Node.
- Over Tailscale: `https://NAME.<tailnet>.ts.net/v1`, with Tailscale's
  certificate, so nothing needs installing.

The served model stays loaded, and Unload is refused while it is served;
to serve another model, turn API access off first. Its requests don't
share the prompt cache with Lyrica's chats unless you tick **Share prompt
cache**; a vLLM, SGLang or embedding model can only be picked with it
ticked. Details are in [host/README.md](../../host/README.md#api-access)
and [host/API.md](../../host/API.md#api-access).

## Pair it with Lyrica

Pairing is once per host and per Lyrica server. It binds Lyrica's key and
the host's key to a short-lived code, so neither side ever trusts an
address.

1. On the dashboard choose **Pair with Lyrica**. A code like
   `7KQ2-M9XD-4RTB-W1HZ` appears there; it is never logged. It works once,
   for 10 minutes, and 5 wrong tries void it.
2. In Lyrica, open Models, Hosts and endpoints, **Add model host**. Give
   the host a name, its addresses one per line in the order to try them
   (LAN address first, tailnet name second, say) and the pairing code.
   A tailnet address or name works when the Lyrica server is on that tailnet
   (Administration, Tailnet): it connects through its own `tailscaled`.
   The tailnet name is the host's own device from `--tailscale NAME`, not
   the machine's: the host doesn't listen on the machine's own Tailscale
   address, so pairing there fails with "nothing there takes connections
   on port 7236".
   On a Debian install from before 2026-10-22, re-run `install.sh` once
   so Lyrica's `tailscaled` gets that proxy; NixOS gets it with the next rebuild.
   Turn on **Shared** for a host every user may use (administrators only);
   leave it off for one of your own. Then **Pair**.
3. Lyrica shows the host's fingerprint: compare it with the one the install
   printed. The host's dashboard now lists this Lyrica server, and Lyrica
   has read its model library. A plain reason comes back for no active
   code, a wrong code, or no address reachable.

The same is `POST /api/u/<user id>/hosts` with `name`, `addresses`, `code`
and `shared` ([docs/contracts.md](../contracts.md)).

If the host's key ever changes (a rebuilt `data` volume), Lyrica refuses it
with "This host's identity changed. Pair it again." Make a new code on the
dashboard, choose **Pair again…** in the host's ⋯ menu and enter it on
the page that opens; every id stays. New addresses go in with **Edit** on
the host card.

## Put models on it

Three ways a model gets into the library:

- **Copy files into the models folder** and **Scan the folder** on the
  dashboard, or **Scan** in Lyrica's Models, Image models, which has every
  host you manage read its folder again (the host also scans at start and
  after each download). GGUF
  files are served by llama.cpp; a folder with a `config.json` and
  safetensors by vLLM (a model whose config asks for remote code is listed
  but never loaded).
  vLLM gets tool calling only for families the host knows (Qwen2.5,
  Qwen3.x, Llama 3.x, Mistral and Mixtral, DeepSeek; see `host/API.md`);
  any other family shows tools off and chats without them.
- **Download on the dashboard** (Download text model or Download image
  model, from Text models or Image models) from Hugging Face, ModelScope or
  an https link, into `lyrica/<source>/<repository>/` in the models folder.
  Only GGUF, safetensors and ONNX files (and the small files a model folder
  needs, and OTF or TTF fonts) are taken; pickles and code are
  refused; every file is checked against the hub's checksum. A gated
  repository's token is used for that download and never kept.
- **Download from Lyrica**: in Models, Text models, **Download model**
  opens Download text model. Name a repository on Hugging Face or
  ModelScope, or paste its link, pick a host and a GGUF file (or the whole
  repository when it has none), and it starts on that host. Ticking a
  GGUF model also ticks its vision projector and MTP file, marked
  **Vision** and **MTP**. A link to one `.gguf` or `.safetensors` file,
  with an optional SHA-256, works too. Image models, **Download model**
  also takes a **Civitai** model by its number or page link; its files are
  listed per version and checked against Civitai's SHA-256. A Civitai
  token, if a model needs one, goes under Downloads → Accounts.
  Models, **Downloads** shows every host's queue, with Cancel, Clear
  finished and Add to the group. A download that loses its connection,
  stalls or meets a busy server retries by itself from where it stopped,
  for about four minutes of waits, and fails only when five tries in a
  row get nowhere. Downloading the same file again while the failed one is
  still listed resumes it; cancelling or clearing a failed download
  deletes its partial file. Its **Accounts** section holds hub
  tokens: a user's own, or a shared one an administrator adds, sent to the
  host per request. A token typed for a gated repository is saved for next
  time unless you untick **Save it for next time**. The page takes a
  repository's `main` branch; the same download API (`…/hosts/<endpoint
  id>/downloads`) also takes a revision.
- **Upload from your computer**: both Download pages have **Upload**. Pick
  `.gguf` or `.safetensors` files and the host in **Download to**; each
  goes up in 32 MiB pieces through Lyrica to `lyrica/upload/<name>` and
  shows in Downloads as "from your computer". Keep the tab open until it
  finishes (the browser asks before closing it). An upload that stopped
  shows **Paused**; choose the same file again for the same host to carry
  on. It is checked like a download, but has no checksum to compare with.
  A host from before 2026-11-07 takes uploads only once it is updated
  (**Upgrade** in [Operating a host](#operating-a-host)).
- **Bring a model up to its starter's settings**: a starter's settings
  change with Lyrica's updates (steps, size, its negative prompt), but a
  model installed before keeps its own, and installing the starter again
  doesn't change them. **Reset to starter settings…** at the foot of the
  model's block for its host sets them to the starter's as that host
  ships it now (update the host first); the model's files and LoRAs stay.
  When the starter's settings need a LoRA the model lacks (the Wan 2.2 5B
  starter's FastWan), it shows as missing: **Download the missing parts**
  fetches it, and the model runs again once it is here.
  A copy made from a model has no starter to go back to.
- **Copy a model to another host**: in Models, Image models, use **Copy
  to host…** at the foot of the model's block for its host (shown when you
  manage another host). The dialog shows
  where each file would come from: already on the other host, downloaded
  again from its hub, or copied from this host through Lyrica (32 MiB at a
  time, to `lyrica/upload/<name>`, shown in Downloads as "from <host>").
  The model, its custom workflow, LoRAs and settings arrive at once and it
  is ready when the files have. Lyrica carries the copies while it runs: if
  it restarts, or a host goes away for long, the copy shows **Paused**;
  **Copy to host…** again carries on. Both hosts need an update from
  2026-11-09 or later.

### The voice and dictation starters

The owner chose the voice and Whisper after the benchmark; Voxtral came
later. The host's README names them and the exact revisions. Lyrica's
**Download text model** (Models, Downloads) and the dashboard's own
**Download text model** (under Text models) offer them under **Starters**,
at these revisions, beside the chat and embedding starters; picking one
and **Download** there is the quickest way. Lyrica
lists a host's starters only once that host is on a 2026-11-16 or later
release (Update…). A starter shows only where the host runs its server:
the voice on every host (on the CPU except on NVIDIA), dictation on hosts
that run vLLM (not Vulkan) or, beside a CMP 100-210, whisper.cpp. The
voice starter takes three voices, `zm_010`, `zf_001` and `af_maple`. For
other voices, or where a starter doesn't show, do the same by hand, from
the machine, where the dashboard port needs no password: list a
repository's files first, then ask for the ones you want by name:

```sh
curl -sS 'http://127.0.0.1:7236/host/v1/hub/files?source=huggingface&repo=onnx-community/Kokoro-82M-v1.1-zh-ONNX&revision=6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3'
```

- **The voice**, `onnx-community/Kokoro-82M-v1.1-zh-ONNX` at revision
  `6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3`: `onnx/model.onnx`,
  `config.json`, `tokenizer.json`, `tokenizer_config.json` and the
  `voices/*.bin` you want (all 103 are about 330 MB). `zm_010` was the best
  voice for English words in Mandarin text.
- **Dictation**, `openai/whisper-large-v3-turbo` at revision
  `41f01f3fe87f28c78e2fbf8b568835947dd65ed9`: `model.safetensors` and
  every `.json` and `.txt` file the listing shows (about 1.6 GB).
- **Dictation**, a larger choice: `mistralai/Voxtral-Mini-4B-Realtime-2602`
  at revision `2769294da9567371363522aac9bbcfdd19447add`:
  `consolidated.safetensors`, `params.json`, `tekken.json`, `config.json`,
  `generation_config.json` and `processor_config.json` (about 8.9 GB; skip
  `model.safetensors`, the same weights again). It needs about 14 GB of a
  GPU whatever its context (dictation's default, 16k, is about 20 minutes
  of audio), so a 16 GB card holds it alone.
- **A warmer voice**, on an NVIDIA host only: Qwen3-TTS. It sounds more
  natural than Kokoro and handles Mandarin and English with one voice, but
  is about ten times slower (still faster than it speaks) and takes about
  5 GB of a GPU. Two starters, about 4.5 GB each:
  `Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` (voices Vivian, Ryan, Sohee and
  six more) and `Qwen/Qwen3-TTS-12Hz-1.7B-Base` (the voice Friend). By
  hand, take `model.safetensors`, every `.json` and `.txt` file, and
  `speech_tokenizer/`. Pick the voice in the model's Settings, as for
  Kokoro. Its server's image (about 7.4 GB) comes with the host's next
  Update… or `install.sh` run, on NVIDIA hosts only.

```sh
curl -sS -H 'content-type: application/json' -d '{
  "source": "huggingface", "repo": "onnx-community/Kokoro-82M-v1.1-zh-ONNX",
  "revision": "6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3",
  "files": ["onnx/model.onnx", "config.json", "tokenizer.json", "tokenizer_config.json", "voices/zm_010.bin", "voices/zf_001.bin", "voices/af_maple.bin"] }' \
  http://127.0.0.1:7236/host/v1/downloads
```

The answer is `202` with the downloads; `GET /host/v1/downloads` follows
them, and the dashboard shows the same. A sharded or multi-file model
appears in the library once every file is here.

Pin both (**Pin** in the model's ⋯ in the library, or `POST
/host/v1/models/pin`) if the GPU has room, so neither waits for a load
when someone speaks or listens. Together they take about 4.2 GB of VRAM
on an NVIDIA host; on AMD or without CUDA the voice runs on the CPU,
where Kokoro is quick enough.
Warm, on an RTX 3090, a 24-second reply is spoken in 0.7 s and transcribed
in 0.25 s; on the CPU alone Kokoro takes about 1.3 s for a 5-second
sentence. Unpinned, the host swaps models in and out, and the first use
after a swap takes about 30 s. Put Whisper in the Private column's
`speech.transcribe` list; general threads use it too until the General
column has a Dictation list of its own.

### Placements and settings

Each model has a placement (Automatic, or a custom allocation of chosen GPUs) and serving settings
such as its context length, KV-cache type and, for vLLM, its share of the
GPU's memory. Set them in the model's **Settings** on the dashboard, or
from Lyrica with `PUT /api/u/<user id>/offerings/<offering id>/serving`.
A placement that can't work is refused when saved, with the reason. Each
GPU says which servers it may run and how much memory to keep free.

A host can also give llama.cpp models part of its system RAM, so a model
or quant bigger than its GPUs still runs, slower. It is off until you set
**System RAM** in GB: in the host's **Edit** drawer under Models, Hosts
and endpoints, or on its dashboard's Overview. A 96 GB machine allows up
to 76 GB, leaving room for llama.cpp's prompt cache and the system. A
model uses it only when you tick its own **System RAM** setting (on
the **Serving** tab of its Settings drawer in Lyrica, or in the dashboard's model Settings) and give it a
limit in GB. Then an automatic context is the longest its GPUs and that
much RAM hold, and a context you type fills the GPUs first and puts the
rest in RAM. Unticked, the model stays on its GPUs, and a context they
can't hold isn't saved. Models that already spilled keep a limit of the
whole allowance after the update. Rebuild Lyrica, then run Update… on each
host; until a host is updated, ticking a model's System RAM there is
refused, and every other save works.

Some models have a table that llama.cpp keeps off the GPUs and reads from
the model file as it goes. Qwen3.8-Flash-Next and Gemma 4 have a per-layer
embedding table, and Qwen 4 an 11.5 GB n-gram table (the second part of
its starters). When downloads or other files fill the machine's memory,
long prompts then crawl with the GPUs idle. The model's **Embedding
table** setting moves it: RAM loads it into memory (from the System RAM
allowance, so one must be set), and GPU loads it onto the model's first
GPU, taking that room from its context and other models. What each setting
means, and how models are placed and unloaded, is in
[host/README.md](../../host/README.md#models-and-gpus) and
[host/API.md](../../host/API.md#placement-and-serving-settings).

A GGUF chat model loads the vision projector whose name is closest to its
own. For a fine-tune named unlike its base, pick another in **Projector**
in the model's drawer under Models, Text models: it lists every `mmproj`
file on the host, and applies at the next load. A model downloaded without
its projector or MTP file shows **Missing files** there, which downloads
the file from the model's own Hugging Face repository beside it. A
projector takes about its size in GPU memory, so a model that only just
fits may need a shorter context. Hosts get both on their next update.

A chat model can serve more context than it was trained for with a YaRN
stretch: in the model's **Settings** on the dashboard, or the **Serving**
tab of its Settings drawer in Lyrica, set **Stretch** to the factor (4, say) and **Context
length** to what it should serve. You can also ask Lyrica to do it: the
`models` tool asks you on a card before it changes anything. The stretch
raises the most the model may serve (the trained length times the factor;
**Original context**, the length YaRN scales from, defaults to the trained
length); Context length still picks what it serves. Unset, a chat model
gets the largest context that fits its GPUs, up to its trained length (32k
when the host can't tell); only a model with its own System RAM ticked
keeps part of itself in RAM, with the largest context the GPUs and its
limit hold. So it may fill a GPU and be unloaded whenever another model
needs the room; set a smaller context to keep both loaded. The editor's
hint shows what the model's card recommends; **Look up** in the model's
Settings reads the card (it asks for the repository when the host doesn't
know it). A factor above the card's asks "<publisher> documents N. Save
anyway?". Each model row shows "stretched ×N" and the size of its KV
cache, which grows with the context length, so a stretched model may need
a lower context or more memory. The host reports a stretch on any vLLM
model as untested (vllm#58870) until its image carries the fix; llama.cpp
is the safer choice for it. Details are in
[host/API.md](../../host/API.md#recommended-settings).

A llama.cpp chat model can also load text LoRAs. Run Update… on the host
first, then put a GGUF LoRA adapter (one converted with llama.cpp's
`convert_lora_to_gguf.py`; PEFT safetensors aren't supported yet) anywhere
under the host's models folder, with no "," or ":" in its path. Under
**LoRAs** in the model's Settings, **Add…** lists the adapters for its
architecture; give each a **Strength** from 0 to 2. Saving reloads the
model, and each adapter takes room on its first GPU. Details are in
[host/API.md](../../host/API.md#placement-and-serving-settings).

On a host with one large GPU, voice and a big chat model compete for
memory. On 24 GB, the 27B below at 128k leaves no room for pinned voice:
either leave voice unpinned and accept the 30-second first use after a
swap, or pin it and serve the chat model at a shorter context. An image
recipe such as Z-Image takes 19–22 GB on its own, so on 24 GB chat, voice
and images take turns: pin only what must answer at once. The Krea 2
Turbo starter (fp8, about 18.6 GB of files) loads one stage at a time,
about 13.5 GB at its largest; beside a 27B chat model on 24 GB it runs
only once the host unloads the chat model, which it never does to a
pinned or busy one. The Krea 2 Raw starter is Krea 2's undistilled model
at the same size, sharing Turbo's encoder and VAE (about 13.1 GB more to
download beside Turbo); it takes 52 steps at CFG 3.5 instead of 8, so an
image takes several times as long. The Krea 2 Turbo Uncensored starter
(ComfyUI hosts) follows a community workflow: Turbo's diffusion model with
an abliterated Qwen3-VL 4B encoder from Civitai, the Krea2T-Enhancer patch
and a second pass for detail (a little more time per image). It needs a
host on a commit from 2026-11-08 or later (an Update, or `git pull &&
host/install.sh`), which rebuilds its ComfyUI image: an older image can't
load the RES4LYF node. The two Realism by Stable Yogi v3 starters are a
community fine-tune of Krea 2 from Civitai, sharing one 14.1 GB model file
with Turbo Uncensored's encoder and Krea 2's VAE: the quality one takes
about 100 seconds for a 1152×1536 image on a 3090, the fast one about 15.
Install both, and put the fast one in the **Fast images** task list and
the quality one in **Quality images**: Lyrica makes fast images unless
it requests quality. The quality one runs on
ComfyUI only; the fast one is listed for stable-diffusion.cpp hosts too,
untried there. If Civitai refuses the download, add a Civitai token under
Downloads → Accounts and try again. The Qwen-Image 2.1 Turbo starter,
which edits and creates (bf16 diffusion model, int8 Qwen3-VL 8B encoder,
about 24.3 GB of files), is 14.9 GB at its largest stage at 1024×1024 and takes turns
the same way. It creates at its native 2K (2048×2048) by default, which
looks far more natural than 1 megapixel: on a 3090 an image takes about
29 seconds and peaks near 24 GB of VRAM, so on a smaller card ask for
1024×1024.
It replaces Qwen-Image-Edit 2509 for edits: once installed, put it first
in a column's Image edits list, and in its Fast images or Quality images
list too if you like its images. A masked edit on it runs through
LanPaint (a pinned ComfyUI node, GPL-3.0), which takes about two and a
half times as long as a plain edit.

Three FLUX klein starters (ComfyUI hosts) create and edit: given an
image, they change it as asked and keep the rest, and they take up to
three more images as references ("put the woman from the second image
on this bed"). An edit comes out at about 1 MP in the image's shape. On
a 3090 each takes seconds:
- **FLUX.2 klein 4B** (Apache 2.0; 4.1 GB, sharing Z-Image's Qwen3 4B
  encoder): 4 steps at CFG 1, an image in 2 to 4 seconds.
- **FLUX.2 klein 9B** (FLUX Non-Commercial License, gated; 9.4 GB and an
  8.7 GB Qwen3 8B encoder): 4 steps, 8 to 11 seconds.
- **FLUX.3 image klein** (FLUX Kommunity License, gated; 5.8 GB and a
  4.9 GB Qwen3-VL 4B encoder): 16 steps at CFG 1, 5 to 16 seconds, the
  most photographic of the three.
The gated ones need a Hugging Face token whose account accepted their
licence (Downloads → Accounts); more steps or a 2 MP edit don't help.

Three more Krea 2 fine-tunes from Civitai each have a quality and a fast
starter, like Realism by Stable Yogi: the quality one at 1280×1280 with a
4-step second pass at 0.2 (ComfyUI hosts), the fast one at 1024×1024.
They share Krea 2's own encoder and VAE, need a Civitai token (Downloads
→ Accounts), and run at CFG 1 at their makers' steps:
- **Kroma v0.3.1 Turbo** (lodestones' fine-tune, a 13.5 GB W8A8 file;
  ComfyUI hosts only): 8 steps, euler. On a 3090 about 14 seconds fast,
  30 quality. It draws people a little older than asked.
- **GonzaLomo Krea 2 v4** (12.8 GB fp8): 6 steps, euler with the beta
  scheduler; about 10 and 35 seconds.
- **CyberRealistic Krea 2 v4** (13.5 GB fp8), the most photographic:
  12 steps, euler; about 20 and 46 seconds.
Their Civitai licences allow selling images (Kroma's and
CyberRealistic's also allow commercial use of the model; GonzaLomo's
images only), and as Krea 2 derivatives they carry the Krea 2 Community
License's content-filtering requirement, which the host doesn't meet by
itself.

The **MOSS-Image** starters (ComfyUI hosts; OpenMOSS's 5B model, Apache
2.0, a 5.4 GB int8 model with a 7.3 GB Qwen3.5 9B encoder) are good at
text in pictures and long, detailed prompts. **MOSS-Image** creates, at
ComfyUI's 25 steps of er_sde and CFG 2.5 (about 16 to 22 seconds at
1 MP on a 3090; the authors' 50 steps of euler at CFG 3 looked the same
in twice the time). **MOSS-Image Edit** adds a community edit LoRA (its
author states no licence; Comfy-Org rehosts it) and edits one image at
about 1 MP in 25 seconds; it follows "Change only the X to Y. Keep …
unchanged." best.

**Realism by Stable Yogi Moss v2** is a photoreal fine-tune of
MOSS-Image from Civitai (its 3.6 GB INT4-ConvRot file, with MOSS-Image's
encoder and small VAE; ComfyUI hosts; a Civitai token): at its maker's
8 steps of er_sde with the beta scheduler and CFG 1, a 1024×1536 photo
takes about 5 seconds on a 3090, far more photographic than MOSS-Image
itself. Its licence allows no commercial use and asks for credit.

The Qwen-Image 2512 starter is Qwen-Image's December 2025 release
(Apache 2.0, a 20.4 GB fp8 model with the same encoder and VAE as the
original): at the same 20 steps and CFG 4, about 70 seconds a 1328×1328
image on a 3090, its people, skin and light look far more like a photo
than **Qwen-Image (original)**'s soft, washed-out look, though they
tend to look older than asked. The original stays listed; a model
installed from it keeps its link to it.

Qwen-Image 2.1 also comes in bf16 throughout, for ComfyUI hosts: the
**Qwen-Image 2.1** starter is the base model, not distilled, for the
Quality images list, and **Qwen-Image 2.1 Turbo**'s **bf16** variant
swaps the int8 encoder for the bf16 one. Each is about 30.2 GiB of
files, and the second adds only its 13.3 GiB model; the largest stage is
the 16.3 GiB encoder, so they fit a 24 GB card. Both create and edit. A
stable-diffusion.cpp host doesn't list them, nor any edit starter.

Their settings come from a realism test at 2048×2048 on an RTX PRO 6000
(two prompts, two seeds). The base starter runs 25 steps at CFG 3 with
a negative prompt, APG and FreSca, about 70 seconds an image, with
clearly more skin texture than CFG 1; 40 steps looked barely better
than 25. **Qwen-Image 2.1 Max Realism**, also for Quality images, is the
same model on the res_2s sampler with the beta scheduler at CFG 3: the
most lifelike skin of the test, at about 150 seconds an image, and it
sometimes over-sharpens. Turbo, at about 9 seconds, looked nearly as
real as the base. Every 2.1 starter decodes with a texture-fix VAE
(0.6 GiB, the same licence as the model), which cleans up the stock
decoder's fine checkerboard at no extra time. A model installed from a
2.1 starter before these settings keeps its own: **Reset to starter
settings…** in its drawer brings the new ones, but keeps its files.
For the texture-fix VAE, install the Max Realism starter (it downloads
only the VAE when the model and encoder are there), then pick that VAE
in the older model's drawer.

A recipe installed from the Qwen-Image 2.1 Translate starter, which is
gone, is no longer used for translation: delete it (**Delete…** in its ⋯
under the dashboard's Image models).

**Headless Koharu** translates the text in pictures: comics and manga, and
signs, documents and photos. It is its own container, `koharu`, which
`install.sh` adds on an NVIDIA host with a card of compute capability 7.5
(Turing) or newer. Without such a card (for example, with a CMP 100-210
alone), installation or update continues without Koharu. On a supported
host, Update… installs it, pulling the prebuilt image (`KOHARU_IMAGE` in
`.env`) or building it if the image is unavailable, which takes a long
while. Its models come from the **Headless Koharu** starter (Download
image model, **Does: Translate**, about 1.8 GB with Koharu's
font catalog, which is for your own use and not yours to pass on): on
Lyrica's **Models → Image models**, its **Translation** group then shows
the model with each part, **Download the missing parts** and **Delete
model…**. Put it on the **Image translation** list (Tasks): that list
takes only translation pipelines. Lyrica reads the picture's lines with
it, translates them, and sends them back for lettering. **Style
detection**, a checkbox at the foot of that group (off by default, per
host), reads each comic line's lettering style and matches it; off, every
comic line is set in one comic face. Signs, documents and photos are
always lettered in Helvetica Neue. A sign, document or photo's lines are
read by the first model on the **Look at images** list, so keep a vision
model there (Qwen3.5 4B reads them well): without one, the read fails.
After a host update that adds a part (the picture detector, PP-OCRv5,
about 88 MB, the picture clean-up, Big-LaMa, about 204 MB, and the three
Helvetica Neue font files, about 114 KB, came after the first release),
the model is missing until you **Download the missing parts** again. Until
then, lettering a picture fails, naming the file that is missing and
telling you to download Headless Koharu's missing parts.

The RealVisXL V5.0 starter (one 6.9 GB SDXL checkpoint) is the one to
pick for SDXL photos: it looks far more like a photograph than base
SDXL with the same prompt, in about 10 seconds a 1 MP image on a 3090.
Juggernaut XL v9 (7.1 GB) is the other photoreal SDXL starter, a little
glossier; its makers say not to serve it behind a paid API without their
licence. Like any SDXL model they read short comma-separated phrases best.

The FLUX.1 schnell starter (one 17.2 GB fp8 checkpoint) creates at
1536×1536 by default, which looks more natural than 1024×1024: on a 3090
an image takes about 13 seconds (4 at 1024×1024), with ComfyUI holding
about 23 GB of VRAM. Past about 2.4 megapixels it starts repeating the
subject in wide images, so don't raise it further.

The P-H3-Image starters (ComfyUI hosts) create and edit pictures with
PrunaAI's fine-tune of MiniMax H3: the int8 one is about 29.5 GB of files
and peaks near 31 GB of VRAM, so it wants a 32 GB or larger card; the w4a8
one is about 20 GB and peaks near 21 GB, so it fits 24 GB when nothing
else is loaded (on a 3090 a 2912×2912 image takes about 25 seconds at a 19
GB peak). It makes one image per request, at 8 megapixels by default, as
PrunaAI recommends: smaller ones look oversharpened. Both need ComfyUI
0.44 or later, so update the host before adding them (an Update, or `git
pull && host/install.sh`), which rebuilds its ComfyUI image (now 0.46.2);
an older image doesn't have their nodes. Their weights are under the
MiniMax H3 Community License, as H3 Turbo's are.

The MiniMax-H3-Image starters (ComfyUI hosts) create and edit pictures
with MiniMax's own picture model: 4096×4096 by default, 6 steps, up to 3
references, one image per request. MiniMax's model card says it works
from about 4 to 20 megapixels and best near 16, so new pictures keep 16
megapixels in any shape (16:9 is 5456×3072) and a picture to edit is
scaled to 16 megapixels first; a host refuses more than 20. A recipe
added before this keeps 2048×2048 until **Reset to starter settings…**.
On a 3090 the w4a8 makes a 4096×4096 picture in about 38 seconds warm
(8 at 2048×2048), with a peak of 23.3 GiB of VRAM and 29 of 30 GB of RAM,
so a 24 GB card with 30 GB of RAM has almost nothing to spare. They share H3 Turbo's text encoder
(14.6 GiB), so with Turbo installed the int8 one fetches about 20 GiB and
the w4a8 one about 12.8 GiB; the int8 one is for a large card, the w4a8
one for a 24 GB card if the machine's RAM holds the encoder and model
(about 27 GiB). They need ComfyUI 0.45, so update the host first. Their
licence, the MiniMax-H3-Image Community License, excludes the same places
as H3's and also needs MiniMax's written consent above $1M yearly revenue
or to offer it as a hosted service to others.

Whisper on vLLM wants a memory share of about 0.1 of a 24 GB
card.

Krea 2's weights (Turbo and Raw) are under the Krea 2 Community License: free for
non-commercial use and for commercial use under $1M a year in revenue,
and section 4.2 requires content filtering wherever it runs. The host
filters nothing, so an operator who installs it sets up that filter.
Qwen-Image 2.1's weights are under the Qwen Research License: research
and evaluation only, no commercial use without a separate licence from
Qwen, and a notice with their attribution wherever it is passed on. An
operator who installs that starter takes that on.

Measured on an RTX 3090 (24 GB) with Qwen3.8-27B Q4_K_M on llama.cpp:

| Context | KV cache | Result |
|---|---|---|
| 128k | q8_0 | Fits: about 22 GB; 41–55 tokens/s out, about 750 tokens/s prompt |
| 336k (stretch factor 2) | q4_0 | Loads: 23.8 GB |
| 352k | q4_0 | Refused at load, too big |
| 384k and up | q4_0 | Refused when saved |
| 600k | q4_0 | Refused when saved: 3.6 GB short; needs 48 GB |

So the 600k stretch needs a 48 GB GPU; on 24 GB, stay at 336k or below.
A night's sleep ran cleanly on this model at 128k in 7.5 minutes.

## Use it from Lyrica

Once paired, the host's models are offerings named `<host>/<model id>`
(with `shared.` in front for a shared host). Put them in a preset's lists,
from Models, Tasks, or from a terminal on the
Lyrica server (`lyrica` runs as the `lyrica` user automatically):

```sh
lyrica admin models preset set private chat 'shared.blackwell/lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf' --user ada
lyrica admin models preset set private speech.speak 'shared.blackwell/lyrica/huggingface/onnx-community/Kokoro-82M-v1.1-zh-ONNX' --user ada
lyrica admin models preset set private speech.transcribe 'shared.blackwell/lyrica/huggingface/openai/whisper-large-v3-turbo' --user ada
lyrica admin models preset list --user ada
```

A model id is its path under the models folder, as the dashboard and
`GET /host/v1/models` show it. Private and local-only threads use the
Private column, so a host is how private threads get a model at all. Each user
picks their own voice and speed per language with the speech model's
**Settings**, in its host's "N models" list under Models, Hosts and
endpoints; without one, the model's first voice for the language is used.
In that same list, untick **Enabled** beside a model to keep it out of
every list and picker (its managers only; others see an "off" pill), or
tick or untick **All** above the list to switch every model shown (just
the matches after a search). The
setting survives a rescan of the host's models folder.

### Recall by meaning

Memory recall searches by words, and by meaning too once the
**Embeddings** row of Models, Tasks has a model; without one nothing
breaks, recall is keyword-only. Download the **Qwen3 Embedding 0.6B**
starter (Q8_0) under Starters in Download text model, Lyrica's or the
host dashboard's; the host
serves it with llama.cpp as an embedding model by itself, on a GPU or the
CPU. Put it in the Embeddings row for both the General and the Private
column, since private and local-only threads only use the Private one.
With two hosts, list the GPU copy first and a CPU copy after it as the
fallback, and keep every host in the row on the same model file: the
vectors are stored per model, so a different model drops the index and
embeds the pool again from the start, with keyword recall working
meanwhile. Each memory is embedded once, in the background, and each
question once per turn; a general pool whose model is on a cloud endpoint
leaves local-only threads' words out ([docs/memory.md](../memory.md),
"Recall by meaning").

### Reranking

Optional, and worth having once recall by meaning is on: recall then shows
only the memories a small judge model says are about the message, so fewer
than five come up, or none, in place of five that are merely near it. Run
Update… on the host first, then download a **Qwen3 Reranker** starter under
Starters, Memory in Download text model: the 4B is right more often and takes
about 4.4 GiB of GPU memory and up to a second or two a turn on an RTX 3090;
the 0.6B takes under 1 GiB and a quarter of the time. Put it in the
**Reranking** row of Models, Tasks, in the General and the Private column. The
host keeps a loaded reranker loaded, as it does an embedding model, but it
never unloads a chat model for one, so on a GPU the chat model already fills
the reranker isn't used until you pin it (tick **Pinned** in its drawer in
Models, Text models; the chat model's context is then sized around it) or list
a copy on another host in the Reranking row. Once it is in use,
Administration, Status, Memory shows "reranked by" and the model for each
pool. With the row empty, or the model away, recall works as it did
([docs/memory.md](../memory.md), "Reranking").

### Eyes for a model without vision

A chat model that can't see images (DeepSeek V4 Flash, say) gets the
**look** tool, which shows images, clip stills and screenshots to the
first model in the **Look at images** row of Models, Tasks and hands back
its words. Download the **Qwen3.5 4B** starter (Q4_K_M with its projector,
about 3.4 GB, 6.5 GB of GPU memory at a 32K context) under Starters
(Download text model, Lyrica's or the dashboard's) and put it first in
that row for both columns. It names files with one clean name and copies a
screenshot's text word for word; on a CMP 100-210 it answers a 1080p
screenshot in about 1.2 s and a 12 MP photo in about 3.3 s. On a card with
4 GB, use **Qwen3.5 2B** (about 2 GB, 4 GB of GPU memory) instead: as
fast, but it tends to offer a list of names and to summarise text rather
than copy it. A photo takes up to about 4,000 tokens of the model's
context and a 1080p screenshot about 2,000, so give it a context of 16K or
more.

## Images

Confirmed, ready recipes can go in the `image.fast` (Fast images),
`image.create` (Quality images), `image.edit`, `image.translate` (Image
translation: translation pipelines only, such as Headless Koharu, above) and
`image.upscale` lists, like any other model (see "Use it from Lyrica").
Set each host recipe's **Use for** in **Models → Image models** to
**Fast**, **Quality** or **Both** (default). A create goes down Fast
images unless the call requests quality; each of the two lists shows and uses
only recipes tagged for its tier or Both, including on fallback, and Fast
images reads Quality images' list until you give it its own. Edits and
upscaling use their lists as before. The `image` tool keeps a recipe's
defaults unless the agent gives a size or count, and never picks parts or
LoRAs itself. A count runs from 1 to 16 (a host refuses more than 4 until its
Update… from 2026-12-08), and 16 large images on a big model can run out
of GPU memory. Each list is an ordered fallback, and private threads only
use local models. SeedVR2 recipes upscale images, and whole clips, from
the same **Image upscaling** list. They need a host on a commit from
2026-11-08 or later (an Update, or `git pull && host/install.sh`), which
rebuilds its ComfyUI image; an older image can't write SeedVR2's model
folder, so upscaling fails. OpenAI setup and offline diagrams are in the
[getting-started guide](getting-started.md#image-models). Qwen-Image 2.1
edits (masked too) and Z-Image and Krea 2 Q5 on stable-diffusion.cpp have
made real images; other starters haven't yet: item 9 of the checklist
below. ComfyUI runs only while an image recipe is loaded, and stops once
none is. A recipe too big for every image GPU even with nothing else
loaded, or whose template the host lacks (one a newer release made, after
a rollback), is unsupported: `GET /host/v1/recipes` lists it with no
actions and the reason, Lyrica never offers it for a task, and a job for
it fails as too big. A host gets this with its next Update or
`host/install.sh`.

### Custom workflows

To use a workflow you built in ComfyUI on your own machine, export it there
with **Export (API)** (not the plain Save, which Lyrica refuses), then in
**Models → Image models → Download model** pick the host and **Workflow**:
give it a name, say what it does (Create, Edit, Video or Animate), paste the
file or choose it, and **Import**. Edit workflow shows what the host made of
it: model files it couldn't find on the host (download them first, under
the same file names), and each node's settings, where Prompt, Seed, Steps
and the like mark what each image fills in. Check them, change what you
want, and **Save**; it becomes an image model like the others.

A built-in model's **Edit workflow** opens the workflow it runs on, and
Save keeps your version for that model alone: the other models on the same
template and future updates are untouched. **Reset to template…** puts it
back on the shipped workflow. **Save as new workflow…** makes a second
model on a copy of the workflow instead, leaving the first as it is.

**Graph** shows the workflow as nodes and links, as ComfyUI does. On a
computer you move nodes, drag from an output to an input to link them
(only matching types connect), select a link and press Delete to remove
it, add a node from **Add node** (the nodes this host's ComfyUI has; it
needs ComfyUI to have run once), set each setting on the node itself
(Fixed with its value, or a blank such as Seed), and select a node to
**Delete node** below the graph. Where the nodes sit is saved with the
workflow. On a phone the graph only shows; edit in Form. The host checks a
graph like any save, so a node that writes files is still refused.

Each save keeps the version before it, under **Revisions**. You can also ask
Lyrica in a thread to change a workflow's settings ("raise the second pass
to 0.3 on my Krea workflow"); the agent saves it as a new revision.

A workflow that needs a custom node the host's ComfyUI doesn't have saves
but does nothing until a host update brings the node. **Copy request**
copies a request to add it: give it to Lyrica, who opens a pull request
pinning the node, and update the host once that is merged. The first time
after an update, the node check happens when ComfyUI next runs a job.

Workflows are per host and only on a host you manage (an administrator
for a shared host). A ComfyUI host from before 2026-11-07 takes them only
once it is updated, and editing a built-in model's workflow needs one
from 2026-11-08 on (**Upgrade** in [Operating a host](#operating-a-host)).

### Video recipes

ComfyUI hosts list these video starters (more H3 ones below): Wan 2.2 TI2V 5B (about 19 GB of
files with its FastWan speed LoRA, fits a 24 GB card; on a 3090 a 5-second
clip takes about a minute at its 6 steps, where 20 steps without the LoRA
took four), Wan 2.2 T2V 14B and I2V 14B (about 37 GB each),
the same two as Q5 GGUF quants, **Wan 2.2 T2V 14B Q5** and **I2V 14B Q5**
(about 30 GB each, for a 24 GB card and less system memory; all four 14B
starters also fetch a small RIFE model that turns their 16 fps into 32
fps, and installing one again adds it to a recipe made before it), LTX-2.5
Distilled (about 40 GB) and MiniMax H3 Turbo (about 42 GB); H3 and LTX-2.5
fit a 96 GB card (on an RTX PRO 6000, H3 Turbo makes a 5-second clip at
its default 1920×1088 in about 2 minutes: sharper than 1344×768, which
takes 1 to 1½; more steps or another sampler don't help). A host on
stable-diffusion.cpp doesn't list them. Once
one is confirmed, put it in the **Videos** row of Models, Tasks (the last
row under Images, whose picker lists only model hosts' video recipes), or
`lyrica admin models preset set private video '<host>/<recipe>' --user ada`.
Until a column has one, the `image` tool can't make clips. A clip is 1
second up to its model's longest (8 for Wan 2.2, 10 for LTX-2.5, 15 for
H3; up to 60 for H3, which joins clips of up to 15 s into one, and can
make an existing clip of any length longer: the tool sends the host only
its last seconds and joins the new ones on in the sandbox, so run Update… on
each host before extending clips with a `lyricad` from 2026-11-22 or
later, since an older host refuses the request), from a prompt or, with a
recipe that animates (Wan 2.2 I2V, for one), from an image as its first
frame; it is saved encrypted in the thread's folder under `videos/`, and
Files shows its poster. Cloud models and plain endpoints in the list are
passed over. A clip takes from a few minutes to most of an hour and holds
its ComfyUI's GPU until it is done; with two GPUs, `COMFY_GPU` picks the
one for images
and videos, or `COMFY_GPU=0,1` in `host/.env` (then `host/install.sh`)
runs a ComfyUI on each, so two clips or images run at once, one per GPU.
Each GPU then loads its own copy of a recipe, so leave room in system RAM
for each running clip's frames (about 10 GB for 16 s, 36 GB for 60 s at
H3 Turbo's 1920×1088, half that at 1344×768, and up to 18 GB for a clip
SeedVR2 upscales, which the host
caps there). A recipe is then measured afresh on each GPU, since each GPU's
copy is its own model (a SeedVR2 recipe is never measured: it frees its
models after each job, so the host plans it from its file sizes). When the call requests a shape (16:9, say), the host keeps the recipe's area
and fits the size to its template's step. Ask Lyrica for a number of steps
and the agent passes it on for that clip; a recipe's own steps
are **Steps** in its block under Models, Image models. A host from before
that refuses such a clip as invalid, so update the host whenever you
update `lyricad`.

The 14B starters take lightx2v's 4-step LoRAs from its Wan2.2-Distill-Loras
repository (T2V 1217, I2V 1022), which move and follow camera directions
far better than the first ones (a recipe installed before keeps its
first LoRAs; the host's `swap` change moves it over). On a 3090 a
5-second 1280×720 clip takes about 4½ minutes; more steps or another
shift change little. With 32 GB of system memory, a 14B Q5 clip was
sometimes stopped for lack of memory (about one in six), so give the
machine more if you can.

Wan 2.2 is Apache 2.0. LTX-2.5's repository is gated: installing it
needs a Hugging Face token whose account accepted the LTX-2.x Community
License (free under $10M yearly revenue), and its files are checked
against the hub's checksums at download, since none are pinned. MiniMax
H3's licence forbids using, hosting or running it, or using what it
makes, in the US, the EU, the UK and South Korea: check where the host
and its users are before installing it. The ComfyUI image gained a
video-saving node, so the next Update or `host/install.sh` rebuilds it.

ComfyUI hosts also list a **SCAIL-2** starter (about 28 GB of files),
which moves an image's subject as the person in a driving clip moves.
Lyrica's `image` tool uses it from the **Videos** list like any video recipe:
given an image and a driving clip (an MP4 of at most 1 GiB, or 64 MB until
the host has run Update… since 2026-11-23), the image's subject moves as
the person in the clip moves. On a 3090 a 5 s clip at 1280×704 took 9 to
14 minutes at 21 GB of VRAM and nearly 30 GB of system memory, so give the
machine room beyond the card. Its weights are MIT; it finds
people with SAM 3.1, under Meta's SAM License (commercial use allowed,
with an acknowledgement in publications, lawful use including privacy
law, and trade controls). Its frame-reading node is another addition to
the ComfyUI image, so the next Update rebuilds it again.

For a 24 GB card, **MiniMax H3 Turbo w6a8** is H3 Turbo with Comfy-Org's
w6a8 model (about 15 GiB) and lightx2v's 4-step 768p LoRA, at 1344×768.
Two community H3 models come as starters too, each int8 (large cards) and
a 24 GB size (Cobijada w4a8, Singularity w6a8): **Cobijada H3 Hybrid**, a
merge of H3's two checkpoints (uncensored) that takes Turbo's LoRA and, as
int8, chains up to 60 s, and **Singularity H3 v2**, the most used
fine-tune, which is ref2va only: it runs on its own template at 6 steps
with its speed LoRA at 0.7, makes clips from text or animates an image,
and as int8 chains to 60 s as Turbo does. Singularity's 24 GB file is
WAS's w6a8 r2 (16 GB): on a 3090 it runs as fast as the w4a8 (about 155 s
for a 5 s clip) and stays closer to the int8. Each has a **Realism** twin
that also fetches fal's Realism People LoRA (0.12 GiB) for faces, skin and
gestures that hold up in close-up (at strength 0.7, or 0.5 on Singularity,
below the card's 1, which smeared faces in our tests); the host starts its
prompts with the LoRA's trigger word, r34l1sm. The w6a8 and w4a8 video
starters make one clip of up to 5 s and don't extend: on a 24 GB card with
30 GB of RAM a chained clip ran out of memory. Use the int8 starters on a
large card for longer videos. A recipe installed from one of them before
2026-11-15 gets that 5 s cap only after **Reset to starter settings…**,
and an installed Singularity recipe keeps 4 steps instead of 6 until then
too. A recipe from the old Singularity w4a8 starter still runs, but Reset
to starter settings refuses it, since that starter is gone: install the
w6a8 one instead. Their repositories say Apache 2.0, but they are H3
derivatives under H3's licence. Any H3 LoRA file on the host now counts as
H3's even when its name doesn't say so (fal's Realism People, Pika's H3
Flex), so it can be added to an H3 recipe or asked for per clip, and since
2026-11-15 a w6a8 H3 file (Comfy-Org's Turbo w6a8, Singularity's w6a8_r2)
counts as H3 rather than P-H3-Image; update the host to get it.

ComfyUI hosts also list **MiniMax H3 VFX Edit** (about 42 GB of files; the
text encoder and VAEs are H3 Turbo's, so with Turbo installed it fetches
about 24 GB). Put it in the **Videos** list too: given a clip (an MP4 of
at most 1 GiB, or 64 MB until the host has run Update… since 2026-11-23)
and an instruction ("make it night"), the `image` tool changes the clip
and keeps its motion, timing, camera and sound, for up to 15 s of
it. It is H3's ref2va checkpoint with a 4-step turbo LoRA and the
community VFX Edit LoRA, an experimental research release under H3's
licence, so the same places are excluded. It fits a 96 GB card. Its
clip-reading node is new in the ComfyUI image, so update the host (the
Update menu, or `git pull && host/install.sh`) before installing it.

## More than one host

Deploying a second host is the same install, with a name of its own, and a
second pairing. Then:

- **Order the lists.** A task's list is tried in order; the first model
  whose host is up and not paused answers. Put the same model on two hosts
  one after the other, and a host that is off, paused, restarting or busy
  is passed over within 30 seconds. Lyrica's group suggestions (see
  [docs/models.md](../models.md)) find the same file on two hosts by its
  checksum, and Clean up finds the same model on another endpoint by name.
- **Shared or personal** is per host. A host every persona should use is
  shared; a host only one user may reach is personal, and no other user
  sees its addresses or models.
- **One hub token** saved in Lyrica serves downloads on every host.
- A host **can be paired with several Lyrica servers** at once, each
  with its own code; its dashboard lists them and revokes any one. Every
  paired server has the same rights: it sees the same models, recipes and
  GPUs, and can load, pin, pause, change settings, delete downloads and
  update the host. Only the dashboard makes codes and revokes other servers.
  Their jobs share one queue on the same GPUs, so one busy server slows
  the others, and a pause from any of them pauses the host for all.
  **Update** moves the host to the asking server's release, so keep the
  servers on the same release. Each Lyrica keeps its own lists, users and
  shared or personal setting, and neither sees the other's threads; the
  dashboard's Usage counts all servers together.

## Operating a host

- **Pause** on the dashboard (or from Lyrica, `…/hosts/<endpoint
  id>/pause`) refuses new work, finishes the current job, unloads every
  model, stops vLLM and ComfyUI, and restarts the speech server if it
  used a GPU, so nothing of the host's stays in VRAM while you use the GPU
  for something else. Resume loads the pinned models again.
  Pause survives a restart. Lyrica falls back to the next model meanwhile.
- **Logs:** `docker compose logs host-api` in `host/`. They hold event
  names, ids and counts; never a pairing code or a prompt. The model
  servers log nothing at all, so `docker logs` on them fails. To see what
  holds the GPU, `nvidia-smi --query-compute-apps=pid,process_name,used_memory
  --format=csv`. When a llama.cpp server dies while loading ("exited with
  code 1"), host-api logs `load died` with each of its GPUs' memory in use
  once it had gone beside what the plan gave it there: memory in use that
  none of the host's loaded models (Models, the dashboard) accounts for is
  held by something else, such as a server the llama.cpp router lost track
  of, and `docker restart lyrica-host-llamacpp-1` clears it.
- **Upgrade:** **Update…** in the host's ⋯ on Models (an administrator, for
  a shared host) moves it to the tagged release or latest merge that
  Lyrica runs, after a dialog confirms it. It works when Lyrica runs a
  release from its updater (Administration → Updates), the host has the
  updater, and the host runs another commit; otherwise it's greyed out and
  its tooltip says which is missing. A latest merge also needs an updater
  from 2026-11-08 or later: on an older one, run `git pull &&
  host/install.sh` once more. By hand, `sudo lyrica-host-update --tag
  update/<name>` or `--commit <whole commit on main>`; a latest merge
  shows as version `main-<commit>`. The card's state word follows the
  steps: Fetching, Draining, Building, and Rolling back if it goes back.
  When the ComfyUI image is rebuilt, each custom node's download gives up
  after 2 minutes below 10 KB/s and tries again, 3 tries in all, so a
  stalled one fails the build instead of hanging the Update.
  The host pauses (running jobs finish first), installs the release into a
  root-owned tree, `/opt/lyrica-host/<commit>`, and is rolled back if
  host-api doesn't report the new commit within 5 minutes; a host paused
  before stays paused. From the first update on, the host runs from that
  tree, so its settings are in `/opt/lyrica-host/<commit>/host/.env`,
  carried to each new tree. Only the running tree and the one it replaced
  are kept. Your checkout is no longer what runs, and Updates don't touch
  it, so it stays on the commit you first installed; the running folder is
  the one named in `/var/lib/lyrica-host-update/current`. To change a
  setting, run `sudo ./install.sh` in that folder. Running
  `install.sh` from the checkout instead installs the checkout's commit and
  its `.env` again, so `git pull` first and bring over any setting changed
  since (a models folder moved from Lyrica, say); `git pull` takes it to the
  newest commit on `main`, which can be ahead of Lyrica's own release.
  Either way the `data` volume keeps the host's key, so pairing survives.
  Each install or Update then removes the Docker images this stack ran
  before and no longer runs: only its own, never a prune, and a rollback
  builds or pulls its own again. Docker's build cache stays; free it
  yourself, and on a machine others use Docker on, never with a global
  prune.
  Details are in [host/README.md](../../host/README.md#updates).
- **Move to another models folder:** **Edit** on the host's card under
  Models → Hosts and endpoints, then **Models folder** and Save, or `sudo
  lyrica-host-update --models <folder>` on the host. The updater pauses the
  host (running jobs finish first), installs the same commit again with
  the new folder, and goes back to the old one if host-api doesn't answer
  on the new one within 5 minutes. No files move: models not in the new
  folder leave the lists. It refuses a folder that doesn't exist, a system
  folder (all of `/var/lib` included), one holding the host's own files,
  or one that someone else could change: the folder and every folder above
  it must belong to root or the current folder's owner with no group or
  other write, though a sticky folder such as `/tmp` above it is fine. A
  `lyrica/` subfolder must be a folder, not a link or a file. An updater
  installed before this was added can't move the folder, and an update
  never replaces the updater, so run `host/install.sh` once more; until
  then the card's tooltip says "Run install.sh on the host again". Any
  host can also change it with `host/install.sh --models <folder>`. On
  NixOS, set the module's `modelsDir` to the new folder at the next
  rebuild too: it only creates the folder, so nothing breaks meanwhile.
  Details are
  in [host/README.md](../../host/README.md#the-models-folder).
- **Hosts installed before the updater** need `git pull &&
  host/install.sh` once more: it installs the updater (printing a deploy
  key to add only while the repository isn't public), and brings the
  host-api image that opens from Lyrica's Dashboard link, recognises a
  model's vision projector and MTP file, and waits for a model's memory
  to free before loading the next. A host
  installed before the image server got its `/triton` scratch space needs
  this too, or image jobs fail with an `ImportError` (seen on NVIDIA).
- **On NixOS** the module declares the updater (since 2026-11-08), so
  **Update…** works as above. A host set up before that needs, in your
  system configuration's folder and never in the Lyrica checkout, `nix
  flake update <input>` (`<input>` is the name your flake gives the Lyrica
  input; `nix flake metadata` lists them) and `sudo nixos-rebuild switch
  --flake .#<machine>`, then one `git pull && host/install.sh` in its
  `checkout` folder; until then Update… is greyed
  out with "Set services.lyrica-host.updates.enable and rebuild, or update
  with git pull and install.sh in the host's folder." as its tooltip. The
  updater itself comes from the Nix store and changes only with a rebuild,
  never with an update. `git pull && host/install.sh` in the checkout
  still works at any time. A Lyrica deployment built from the flake
  (`services.lyrica`) also needs a rebuild to a flake from 2026-11-08 on.
  Earlier NixOS starts recorded a shortened commit, so Update… on every
  host reports that Lyrica is not running a release from the updater.
- **Restarting host-api alone** (a re-run of `install.sh` that leaves
  llama.cpp running): host-api unloads whatever llama.cpp still holds when
  it starts, then loads pinned models again. If llama.cpp wasn't answering
  then and a model is refused as too big, `docker restart
  lyrica-host-llamacpp-1` clears it.
- **After a firewall reload** that flushes `INPUT`, `sudo systemctl
  restart lyrica-host-egress`. `host/test/stack/network.sh` checks the network
  layout on the running stack whenever you doubt it.
- **Revoke** a Lyrica server on the dashboard; it must pair again.
  **Unpair** from Lyrica's side by removing the endpoint (`DELETE
  …/endpoints/<endpoint id>`): Lyrica asks the host to forget it too,
  unless another endpoint on that Lyrica server still uses the host. If
  the host can't be reached then, or runs a release from before hosts
  could unpair a server, Lyrica says so and the host keeps it listed
  until you revoke it on the dashboard.
- **Deleting a file** (`DELETE /host/v1/files?path=<path>`) removes only
  a file the host itself downloaded, unchanged since; nothing else in the
  models folder is ever touched. The dashboard's Delete is for image
  recipes.
- **Tear down:** `docker compose down -v` in `host/` removes the stack and
  its volumes, including the host's key (a new pairing afterwards), and
  `sudo systemctl disable --now lyrica-host-egress lyrica-host-lan.timer` with `sudo
  host/egress.sh remove` takes the rules out. The models folder stays.
  The updater, its key and its folders stay too; `host/install.sh
  --uninstall` (below) removes everything.

## Uninstall

In Lyrica, remove the host under Models, Hosts and endpoints. Then, on the
host machine, from its checkout:

```sh
host/install.sh --uninstall
```

It says what it will remove and asks first. It removes:

- the stack's containers, volumes and network, with the host's key, so
  every paired Lyrica loses it;
- its images, by ID or name, without `--force`: one another container
  uses stays, and nothing is pruned, so other programs' images and
  Docker's build cache are left alone (on a shared machine, leave the
  build cache too);
- the egress rules, `/usr/local/sbin/lyrica-host-update`,
  `/etc/lyrica-host` (a deploy key, if one was made),
  `/var/lib/lyrica-host-update` and the release trees in
  `/opt/lyrica-host`, and on Debian or Ubuntu the egress and updater
  units (on NixOS the module owns the units and the updater).

It asks before deleting the models folder's `lyrica/` downloads; your own
model files beside them stay. `--delete-downloads` deletes them without
asking, and `--yes` skips the questions and keeps them. On NixOS, also
remove `services.lyrica-host` (with `gpuUnlock` or `cmpUnlock`) from the
configuration and rebuild. On Debian or Ubuntu, gpu-unlock stays until
`host/gpu-unlock.sh --remove` and a reboot, and the CMP unlock until
`host/cmp-unlock.sh --remove` and a reboot. The checkout itself stays;
delete it when you're done. Remove the deploy key from the repository
on GitHub too, if you added one.

## Checklist for the first host on your GPU machine

The model host brief lists the same steps in more detail ("Try it on the
workstation"). Note what goes wrong against each.

1. `host/install.sh` ends with the dashboard address and the fingerprint,
   and its own egress check passed. Then `host/test/stack/network.sh`.
2. Set the dashboard password and open the dashboard from another machine.
3. Pair from Lyrica with Add model host; the fingerprints match; the
   dashboard lists the server.
4. A GGUF in the models folder: Scan, put it in the local chat list, chat
   with it from a private thread. Check the context length, that it
   unloads when idle, and the VRAM measured after its first load.
5. Download the Kokoro and Whisper starters, pin them, then dictate and
   Read aloud in a thread.
6. A vLLM model (a safetensors folder), with a memory share, and a context
   too long for the share refused when saved.
7. Pause while something else uses the GPU: `nvidia-smi` shows nothing of
   the host's, then Resume brings the pinned models back.
8. A download of a gated repository with a token, and one from a link.
9. An image: install the Z-Image Turbo starter recipe (Image models,
   **Download image model**, which opens on Starter recipes; missing parts
   download after you confirm), make an image, edit and upscale. Then
   install Krea 2 Turbo and make an image beside an unpinned chat model:
   the chat model unloads first and loads again on the next chat. Edit
   an image with Qwen-Image 2.1 Turbo, then a masked edit: only the
   masked part should change. Templates no real job has used yet may
   need node or input names in `host/workflows/` fixed.
10. Download the Qwen3 Embedding 0.6B starter, put it in the Embeddings
    row of Models, Tasks for both columns, and ask in a thread about
    something said in other words earlier: recall should find it.
    Optionally add a Qwen3 Reranker starter to the Reranking row, and
    check that Status, Memory says "reranked by" it.
11. Optional, on a GeForce RTX 20, 30 or 40 card: turn on gpu-unlock
    ("Full-rate tensor math"), reboot, and check the kernel log says
    `unlocked`. Time the same prompt and the same image before and
    after, and check that a suspend and resume keeps it.

Report what fails, with the `host-api` log lines, in the Operator docs
thread.
