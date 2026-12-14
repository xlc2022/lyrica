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

**What has and hasn't been exercised.**

- **CI.** On pull requests that touch `host/`, CI installs the stack with
  `install.sh --no-gpu` and checks its network layout on the containers
  that run. The CUDA and ROCm images build only when their source files
  change.
- **Real hardware.** These machines ran the stack: an RTX 3090 (chat and
  Wan 2.2 5B clips), the host of the development deployment (Qwen-Image 2.1
  edits) and a CMP 100-210 (chat, dictation, voices and
  stable-diffusion.cpp images, with starters from the hub). The briefs
  record each run.
- **Voices and dictation.** The voice and dictation selections below come
  from a benchmark that the owner ran on a Windows machine with an RTX
  3090. That benchmark did not use this stack.
- **New machines.** A new machine can show a new problem. The checklist at
  the end is for that.

## What a host is to Lyrica

- **An endpoint.** A host is an endpoint of the type local. It has a list
  of addresses that `lyricad` tries in sequence, and the key fingerprint of
  the host, which is pinned at the pairing. The trust is in the key.
  Addresses can change freely. `lyricad` refuses a host whose key changes
  until you pair it again.
- **Shared or personal.** A shared host is in `self.db`. All users can use
  it, and only an administrator pairs or manages it. A personal host is in
  the `user.db` of one user, and no other user can see it.
- **Offerings.** Each model file on the host is an **offering**. You can
  put it in the list of a preset, as you do with a model on any other
  endpoint. `lyricad` reads its context length, its tool and vision support
  and its voices from the host.

**Fallback.** `lyricad` skips a host that is off, paused or busy and uses
the next model in the list. Thus two or more hosts are a backup for each
other. In a general preset, a host and a cloud model are too.

**Waits.**

- When a host is busy, `lyricad` waits for the GPU for a maximum of 15
  minutes on a text request (chat, sleep, subagents). A very large model
  can take minutes to load.
- A chat thread shows what it waits for.
- The daemon waits a maximum of 30 minutes in total, GPU wait included, for
  the start of an answer. Thus a slow model has time to read a long prompt.

## The machine

### Operating system and driver

- **Linux.** Use Debian or Ubuntu. On NixOS, first add the `model-host`
  module of the flake ([host/README.md](../../host/README.md), "On NixOS").
  The stack ran on one NixOS machine with an NVIDIA card.
- **NixOS with nouveau.** With `gpu = "nvidia"` on a machine that still
  runs nouveau, the first `nixos-rebuild switch` stops with code 4, because
  the CDI generator finds no loaded driver. Restart the machine one time,
  and the rebuild passes. The units of the harness start in the two cases.
- **GPU driver.** Use the NVIDIA driver, or `amdgpu`. The ROCm backend
  needs ROCm kernel support (`/dev/kfd`).
- **Older NVIDIA drivers.** An NVIDIA driver from 525 to 569 is
  satisfactory. `install.sh` gives the containers the CUDA library of the
  driver through CDI, which needs Docker 28 or later (host/README.md).

### Docker and tools

- **Docker.** Use Docker with the compose plugin and its **iptables**
  firewall backend (the default). The script refuses Podman and the
  nftables backend of Docker. The rules that prevent outgoing connections
  from `host-api` need the `DOCKER-USER` chain.
- **GPU support of the container runtime.** NVIDIA needs
  `nvidia-container-toolkit`. Run
  `nvidia-ctk runtime configure --runtime=docker`, then restart Docker. AMD
  needs only the `render` group and `/dev/dri`.
- **`iptables` and `git`.** systemd keeps the egress rules after a restart
  of the machine. Without systemd, run `sudo host/egress.sh apply` after
  each boot and each Docker restart.
- **User.** Run the script as a user in the `docker` group. The script runs
  `docker compose` as you. It uses `sudo` only for the egress rules, their
  unit and the updater (its state folder, a deploy key, its script and its
  units).

### Internet at install and update

The machine needs access to these servers:

- the image registries
- GitHub, for the pinned nodes of the ComfyUI image
- PyPI (`pypi.org` and `files.pythonhosted.org`), for vLLM

The vLLM image is built on the machine, from the pinned vLLM image and two
hash-pinned packages. Thus a proxy or a firewall that permits only the
registries makes the vLLM build fail.

### The models folder

The **models folder** is `/srv/models` by default. Put it on a disk with
sufficient space for your downloads. The folder must be there before the
script runs, and you must have permission to create its `lyrica/`
subfolder:

```sh
sudo mkdir -p /srv/models && sudo chown "$USER" /srv/models
```

- **NixOS.** The module creates the folder:
  `services.lyrica-host.modelsDir`, `/srv/models` by default, with its
  `lyrica/` subfolder. Give the same folder to the script.
- **A shared folder.** The folder can be one that a different program
  already uses, such as the folder of LM Studio. The stack mounts it
  read-only and writes only into `lyrica/`.
- **A different folder later.** Refer to
  [Operating a host](#operating-a-host).

**A folder on its own disk.** Docker must start after that disk is mounted.
A container that starts first gets an empty folder until it restarts, and
each ComfyUI recipe fails with `prompt_outputs_failed_validation`.

- Add `RequiresMountsFor=/mnt/models` (your mount point) to
  `docker.service` with `sudo systemctl edit docker`.
- On NixOS, use this line:

  ```nix
  systemd.services.docker.unitConfig.RequiresMountsFor = [ "/mnt/models" ];
  ```

- If the problem already occurred, restart the containers of the stack:
  `docker restart $(docker ps -q --filter
  label=com.docker.compose.project=lyrica-host)`.

### Network, memory and swap

- **A private LAN address.** Use an address in 10/8, 172.16/12 or
  192.168/16, or a tailnet address. The published ports of Docker bypass
  the firewall of the machine. Thus the script never publishes on all
  interfaces. It discards a detected address that is not private and does
  not offer it.
- **An address that you type.** The script uses an address that you type,
  or give with `--lan`, as given. Do not give a public address.
- **Tailscale.** As an option, the stack can join your tailnet as its own
  device. The machine does not need Tailscale installed.
- **Memory adjacent to the GPU.** Each loaded llama.cpp model keeps recent
  prompts in the memory of the machine (`cache-ram`). The quantity is one
  eighth of the memory, to a maximum of 64 GiB, where that is more than the
  8 GiB default of llama.cpp.
- **Swap.** Encrypt the swap, or use no swap. The model servers keep
  prompts and images only in memory (host/README.md, "What a request leaves
  behind"). But the kernel can write that memory to swap. Encrypt the swap
  of the host as on the Lyrica server. On NixOS, set
  `randomEncryption.enable = true` on its `swapDevices` entry. On Debian or
  Ubuntu, use a swap line in `/etc/crypttab` with a key from
  `/dev/urandom`.

### AMD GPUs

ROCm runs all functions, but only on the GPUs for which its images are
built. No AMD configuration was tested on hardware.

- **Vulkan.** For all other AMD GPUs, such as Vega or a Radeon 780M, the
  script selects **Vulkan**. Vulkan runs only llama.cpp (GGUF) models.
  There is no vLLM and no image model, and voices run on the CPU.
- **Your own selection.** `--amd-backend` lets you select the backend.
- **A 780M on ROCm.** `--hsa-override 11.0.0` runs a 780M on ROCm as a
  gfx1100. AMD does not support this. It operates on some machines and not
  on others.
- **Integrated GPUs.** The host does not use an integrated GPU adjacent to
  a discrete GPU until you clear **Left out** in its **Edit** on the
  dashboard.

[host/README.md](../../host/README.md#amd-gpus) lists the supported GPUs
and the memory that an integrated GPU can use.

### A CMP 100-210

The CMP 100-210 (PCI ID `10de:1df4` or `10de:1d84`) is a mining card with
throttled FP16 tensor cores. The details are in
[host/README.md](../../host/README.md#image-models).

**llama.cpp.** The script detects the card and uses a llama.cpp that checks
the tensor cores at each start. If the cores are throttled, quantized
models use the int8 units of the card, and flash attention does not use the
tensor cores. This reads prompts approximately three times as fast as the
stock image.

**The image.** If the image that CI built includes the GPUs of the host,
the script downloads it (some GB). If not, the script builds the image on
the machine, which took 25 minutes on a 4-core machine. The script tells
you which of the two it does. `LYRICA_HOST_REGISTRY` points the script to a
different registry, such as the registry of a Forgejo instance.

**Images with a second NVIDIA card.** On a machine with a CMP and a
different NVIDIA card, a first install puts images on the other card with
ComfyUI, which also edits. A `COMFY_GPU` list that names the two cards
drops the CMP, because ComfyUI cannot run on it.

**Images with only CMPs.** If the image GPUs are only CMPs (`COMFY_GPU`,
the first card in the list), the host does not start ComfyUI.
stable-diffusion.cpp makes the images. The script downloads it in the same
way, or builds it in 18 minutes.

- stable-diffusion.cpp only creates images. It runs Z-Image, Qwen-Image,
  Krea 2, FLUX and SDXL recipes without LoRAs.
- The first image after a load takes approximately 2.5 minutes, while the
  server converts the weights to Q8_0. A GGUF keeps its own quantisation.
- Krea 2 has its own starter there, Krea 2 Turbo Q5 (GGUFs, approximately
  13.4 GB), which goes into the 16 GB of the card. It needs approximately
  70 seconds for an image after the load, and 2.5 minutes cold.

**Dictation and voices.**

- vLLM models cannot run on the card. With only CMPs, the installer does
  not install vLLM.
- Thus dictation runs on whisper.cpp, with its own starter (large-v3-turbo
  q8_0).
- Voices run on the card with an older cuDNN. Thus, on such a host, a
  Blackwell card cannot run voices.

#### Unlock the card

You can unlock the card at each boot
([cmp100-unlock](https://github.com/mintoriakamoto/CMP100-210xFULLTENSORSxGEN3x1)).
The unlock gives full-rate tensor cores and PCIe Gen3. The card loses the
unlock at power-off.

- Prompts read approximately two times as fast again.
- An image takes approximately 20 seconds, not 27 (Z-Image Turbo,
  1024×1024, 8 steps).
- A model that is already in memory loads approximately 3 times as fast.
- A recipe whose parts go into the memory of the card at F16 runs at F16.
  The parts of Z-Image do not on a 16 GB card. Thus Z-Image stays at Q8_0
  with flash attention on.
- The images find the unlock automatically at each start.

**Debian or Ubuntu.** `install.sh` offers the unlock. You can also run
`host/cmp-unlock.sh`. Then restart the machine. The unlock has these
requirements and effects:

- It needs the proprietary NVIDIA driver (not `-open`) from a branch
  between 525 and 580. Branch 580 is the last for Volta. Below 570, the
  host needs Docker 28 or later.
- It needs Secure Boot off and the headers of the kernel.
- It builds a kernel module.
- It blacklists `nouveau` and `nvidia_drm`. Thus a desktop that an NVIDIA
  card draws loses its display.

**NixOS.** Set `services.lyrica-host.cmpUnlock.enable = true;`. Then run
`nixos-rebuild boot` and restart the machine. NixOS uses the 580 driver
with the proprietary modules.

**Check.**

- `journalctl -u cmp100-unlock -b` must end with `PASS`.
- `cmp100-bench` must report approximately 37 cycles for each instruction.
  A locked card reports 512.
- Without root, run `docker exec lyrica-host-llamacpp-1 /app/tensor-probe`.
  It prints `full` or `throttled`. If it prints nothing, CUDA itself fails
  in the container, and no model can use the GPU.

**A card with blown Gen3 fuses.** The boot run fails with
`OPT_PCIE_BOOT_GEN23/GEN3_DISABLE fused`.

1. Set `CMP100_PCIE=2` in `/etc/cmp100-unlock.conf`. The file overrides the
   `--gen2` of the unit.
2. Run `sudo cmp100-unlock --force` one time, or restart the machine.
3. Check the journal again.

**Skip or undo.**

- To skip the unlock for one boot, add `cmp100.skip` to the kernel command
  line.
- To undo it, run `host/cmp-unlock.sh --remove`, or set the option to
  false.
- A manual run refuses while the containers of the host hold the GPU.

### Full-rate tensor math

GeForce cards run FP16, BF16 and TF32 tensor math at half the rate of the
same chip in a workstation card.
[gpu-unlock](https://github.com/Zagitta/gpu-unlock) is a kernel module that
removes that limit at each boot, before the NVIDIA driver loads. It is
optional and off by default.

**Effect.**

- Upstream reports faster prompt reads on vLLM (25 to 55%) and faster image
  and video generation. It reports a small change for quantized GGUF
  models and for token output.
- On an RTX 3090 with NixOS, a warm Krea 2 image changed from 14.9 to 9.4
  seconds. A Qwen-Image edit changed from 11.1 to 7.0 seconds. A 5-second
  Wan 14B clip changed from 427 to 283 seconds.

**Cards.**

- GeForce RTX 30 is stable upstream. RTX 20 and RTX 40 are experimental.
- RTX 50, workstation cards and the CMP 100-210 are not supported. The CMP
  has its own unlock ([Unlock the card](#unlock-the-card)).
- The module was tested here on one RTX 3090 with NixOS. The Debian script
  has not run.

**Debian or Ubuntu.** Run `host/gpu-unlock.sh`. The script does these
steps:

1. It lists the cards that it can unlock and asks for your approval.
2. It fetches the pinned upstream commit and two files from the NVIDIA
   driver. It checks them against pinned checksums.
3. It builds DKMS packages and installs them.
4. It adds `gpu_unlock.targets=all` to the kernel command line of GRUB,
   through `/etc/default/grub.d/lyrica-gpu-unlock.cfg`.

- Without GRUB, add that parameter yourself.
- Keep the headers package of your distribution installed
  (`linux-headers-amd64`, `linux-headers-generic`). Then DKMS builds the
  module for new kernels.
- With Secure Boot, enroll the key of DKMS the first time
  (`mokutil --import`).

**NixOS.** Set `services.lyrica-host.gpuUnlock.enable = true;`, then run
`nixos-rebuild boot`. The firmware is unfree. If you use an
`allowUnfreePredicate`, also permit `gpu-unlock-firmware`.

**Check.** Restart the machine. `journalctl -k -b | grep gpu_unlock` must
show `unlocked` for each card.

**Undo.**

- Run `host/gpu-unlock.sh --remove` and restart the machine.
- On NixOS, set the option to false and rebuild, or start the previous
  generation.
- For one boot, delete `gpu_unlock.targets=all` in the editor of the boot
  menu.

**Security.** The module runs as root before the driver. If `lyricad` runs
on the same machine, this is the machine that contains the memory of
Lyrica.

- At the pinned commit, the module opens no network connection and writes
  no files.
- It changes only the cards that it supports, through their registers and
  the signed firmware of NVIDIA.
- A suspend removes the unlock, and the module applies it again on resume.
  Hibernation is not included.

## Install

### With the agent

The agent can do the install for you on a Debian or Ubuntu machine through
SSH. Give a thread access to the machine and ask the agent to install a
model host there. The manual steps below are the same steps.

- The agent checks the machine. It asks before it changes system-wide
  settings.
- It shows the two steps that need root on cards. Run them with your sudo
  password on the card, or in your own terminal. With passwordless sudo,
  the agent runs them after you approve.
- It pulls the images in the background and gives you a pairing code at the
  end.
- **No driver.** If the GPU has no driver, the agent offers to install the
  driver of your distribution. This adds a root step and a restart. With
  Secure Boot on, you enroll the key of the driver at the screen of the
  machine.
- **A GPU in use.** If a different user uses the GPU, the agent keeps the
  host paused.
- **A CMP 100-210.** The agent also asks if it must install the unlock. You
  restart the machine before you get the pairing code.
- **NixOS.** The agent stops and tells you that the module comes first.
- **Tailnet.** If you want the host on your tailnet, the agent asks for a
  Tailscale auth key on a card. Make a one-time key with a short life in
  the Tailscale admin console. Type it on the card, never in the chat.

The auth key goes only to the input of the script. The script joins the
tailnet device of the host and starts its container again without the key.

### Manually

```sh
git clone https://github.com/xlc2022/lyrica && cd lyrica
host/install.sh
```

**NixOS.**

1. Add the `model-host` module to your system flake.
2. Rebuild from the folder of your configuration: `sudo nixos-rebuild
   switch --flake .#<machine>`
   ([host/README.md](../../host/README.md), "On NixOS").
3. Clone the repository into the `checkout` folder of the module. `/srv`
   belongs to root, thus first make the folder yours:

   ```sh
   sudo mkdir -p /srv/lyrica-host && sudo chown "$USER" /srv/lyrica-host
   git clone https://github.com/xlc2022/lyrica /srv/lyrica-host && cd /srv/lyrica-host
   host/install.sh
   ```

The clone has its own `flake.nix`, which is not a system configuration.
Never run `nixos-rebuild` or `nix flake update` from the clone. Run only
`host/install.sh` there.

### What install.sh does

The script first checks the GPU, the driver and the GPU support of Docker.
For AMD, it selects ROCm or Vulkan. Then it asks three questions. Each
question has a default:

| Question | Default |
|---|---|
| The name of the host (lower-case letters, digits and dashes) | `lyrica-<hostname>` |
| The LAN address on which to publish | The detected address, if it is private |
| The models folder | `/srv/models` |

Then the script does these steps:

1. **`.env`.** It writes `host/.env` (mode 0600). The file contains the
   answers, the compose files to use and the fixed address of the bridge of
   `host-api`.
2. **Egress rules.** It applies the egress rules (`egress.sh`, with sudo).
   It installs `lyrica-host-egress.service`, which applies them again at
   boot and after each Docker restart.
3. **LAN timer.** It installs `lyrica-host-lan.timer`
   ([A changed LAN address](#a-changed-lan-address)).
4. **Updater.** On a systemd machine, it installs the updater
   ([The updater](#the-updater)). On NixOS, the module declares the
   updater, and this step sets up the other parts.
5. **Images.** It builds the `host-api` image and the speech image and
   starts the stack (`docker compose up -d`). The ComfyUI image is large.
   It is also built on the machine, from pinned commits.
6. **Egress check.** It makes sure that `host-api` cannot open a connection
   to the internet, by address or by name. If `host-api` can, the script
   stops it.
7. **Password.** It offers to set a dashboard password.
8. **Result.** It prints the dashboard addresses and the **key
   fingerprint** of the host. Keep the fingerprint. After the pairing, you
   compare it with the fingerprint that Lyrica shows.

#### A changed LAN address

- At boot, `lyrica-host-egress.service` waits a maximum of one minute for
  the LAN address. Thus, on a DHCP machine, Docker does not start before
  the address is there.
- Since 2026-11-15, you do not need a Docker drop-in that puts Docker after
  the network. You can remove such a drop-in after you update the host.
- DHCP or a move can give the machine a different LAN address.
  `lyrica-host-lan.timer` then publishes `host-api` on the new address in
  less than 5 minutes (`host/lan.sh`). Thus the dashboard and Update…
  continue to operate.
- If Lyrica connects to the host by its LAN address, put the new address in
  Edit → Addresses of the host. A host that Lyrica connects to through
  Tailscale needs no change.
- A DHCP reservation for the machine prevents the two problems.

#### The updater

- While the repository is public, the updater fetches through HTTPS and
  needs no key.
- If the repository is not public, the first run makes a key and prints it
  from `/etc/lyrica-host/deploy-key.pub`. Add it to the GitHub repository
  as a read-only deploy key (Settings → Deploy keys).
- The updater needs `jq` and `git`. For a deploy key, it also needs `ssh`.
  Without them, the host reports the updater as unavailable and tells you
  which program to install.

### Options

Use these options for a second run or a run without questions
(`host/install.sh --help`):

| Option | Use |
|---|---|
| `--name NAME`, `--lan ADDRESS`, `--models DIR` | The three answers, as flags. |
| `--tailscale NAME` | Also joins the tailnet as the device `NAME`. Asks one time for an auth key. After the device joins, the script removes the key from `.env` and from the environment of the tailscale container. The device sends no client logs to Tailscale (`TS_NO_LOGS_NO_SUPPORT`), thus Tailscale support cannot read them. An older host gets this with its next Update…. |
| `--no-lan` | Available through Tailscale only (needs `--tailscale`). |
| `--no-tailscale` | Leaves the tailnet. |
| `--tailscale-ssh`, `--no-tailscale-ssh` | With `--tailscale`: the tailnet device of the host also sends port 22 to the sshd of the machine. Thus you can add a machine that has no Tailscale to Lyrica as a machine at `NAME.<tailnet>.ts.net`. Kept in `.env` (`TS_SSH=1`) until `--no-tailscale-ssh`. The access rules of your tailnet control who can connect to that port 22. For sshd, each such login comes from the Docker bridge address of the container. Thus a `Match Address` rule for private ranges, or fail2ban, sees tailnet logins as local logins. sshd must listen on that bridge. The default, all addresses, does. |
| `--vendor nvidia\|amd`, `--amd-backend rocm\|vulkan`, `--hsa-override VER` | Override the detected values. |
| `--yes` | No questions: defaults and flags. |
| `--cmp-unlock` | On a CMP 100-210, installs the unlock and does not ask (`--yes` alone skips the unlock). |
| `--glm5.3f-sglang`, `--no-glm5.3f-sglang` | A trial, for NVIDIA RTX PRO 6000 (sm_120) cards only: also runs SGLang for the starter GLM 5.3 Flash NVFP4. Lyrica and the dashboard show it as "GLM-SGLang". Kept in `.env` (`SGLANG=1`) until `--no-glm5.3f-sglang`. The first start compiles its kernels (10 to 20 minutes). Refer to host/README.md, SGLang. |
| `--maya`, `--no-maya` | NVIDIA only, driver 580 or newer: also builds and runs Project Maya, which then serves DeepSeek V4.1 Flash GGUFs in place of llama.cpp. Lyrica and the dashboard show it as "Maya". Kept in `.env` (`MAYA=1`) until `--no-maya`. The first build of the image and the first load of a model (it packs the model) take a long time. Maya uses all of its GPUs, and a model that loads after it unloads it. Thus, pin the embedding and reranker models before you load a Maya model. Refer to host/README.md, Project Maya. |
| `--no-gpu-p2p`, `--gpu-p2p` | Turns off direct copies between GPUs for a model that is split across them (vLLM, SGLang). Use it on a board where the copies hang, such as a board whose IOMMU translates (`dmesg` shows "Default domain type: Translated"). It is slower. The kernel option `iommu=pt` frequently repairs P2P and is the better solution. Kept in `.env` (`NCCL_P2P_DISABLE=1`) until `--gpu-p2p`. Refer to host/README.md, GPU P2P. |
| `--no-start` | Writes `.env` only. |
| `--no-gpu` | `host-api` only, no model servers. CI uses this. |

To change a setting, run the script again. It keeps the values of `.env` as
defaults, builds again and restarts the stack in its location. This also
operates on a machine with many network interfaces, such as those of
Docker.

## The dashboard

You can open the dashboard in four ways:

| From | Address | Login |
|---|---|---|
| Lyrica | The **Dashboard** link on the card of the host in Models. It opens in a new tab. | |
| The machine | `http://127.0.0.1:7236` | No login |
| The LAN | `https://<LAN address>:7236` | The password |
| Tailscale | `https://NAME.<tailnet>.ts.net` | The password |

- On the LAN, the certificate is the certificate of the host, thus the
  browser shows a warning. Compare its fingerprint with the fingerprint
  that the script printed.
- Through Tailscale, the dashboard uses the certificate of Tailscale.
- Until a password is set, the dashboard opens only at the machine. The
  script can set the password, or you can set it on the dashboard at the
  machine.

The dashboard has the same style as the pages of Lyrica. The state of the
host and **Pause** are at the top. The sections are on the left:

- **Overview**: the GPUs and the models that are loaded on them.
- **Text models**: the **Settings** of each model opens a drawer.
- **Image models**.
- **Downloads**: the queue only.
- **API access**: refer to the next section.
- Usage, paired Lyrica servers and the password.

Text models and Image models each open their own Download page, with
Starters, Hugging Face, ModelScope and Link. A host shows this layout from
its 2026-11-16 update.

### Use a model from your own programs

Your own programs can use one model on the host through the OpenAI API.

1. Run Update… on the host. The update installs the new port and the
   Tailscale settings.
2. Open **API access** on the dashboard, at the machine or with the
   password.
3. Select the **Model** and select **Turn on**.
4. Copy the key. The dashboard shows it only one time.

A person who has the key can use that model. Thus keep the key as
carefully as the password. **Regenerate key…** makes a new key, and **Turn
off…** stops the access.

Point the program to one of the **Address** lines of the section:

- **LAN:** `https://<LAN address>:7237/v1`. Port 7237 answers only while
  API access is on. Download the certificate of the host below
  **Certificate** and make the client trust it: `curl --cacert`,
  `SSL_CERT_FILE` for the OpenAI SDK of Python, `NODE_EXTRA_CA_CERTS` for
  Node.
- **Tailscale:** `https://NAME.<tailnet>.ts.net/v1`. This uses the
  certificate of Tailscale, thus you install nothing.

These rules apply:

- The served model stays loaded. The host refuses Unload while the model is
  served. To serve a different model, first turn API access off.
- The requests of your programs do not share the prompt cache with the
  chats of Lyrica, unless you select **Share prompt cache**.
- You can select a vLLM model, an SGLang model or an embedding model only
  with **Share prompt cache** selected.

The details are in [host/README.md](../../host/README.md#api-access) and
[host/API.md](../../host/API.md#api-access).

## Pair it with Lyrica

You pair one time for each host and each Lyrica server. The pairing binds
the key of Lyrica and the key of the host to a code with a short life. Thus
no side ever trusts an address.

1. **Get a code.** On the dashboard, select **Pair with Lyrica**. A code
   such as `7KQ2-M9XD-4RTB-W1HZ` shows there. The host never logs it. The
   code operates one time, for 10 minutes. Five incorrect tries cancel it.
2. **Add the host.** In Lyrica, open Models, Hosts and endpoints, **Add
   model host**. Enter a name for the host. Enter its addresses, one on
   each line, in the sequence in which to try them (for example, the LAN
   address first and the tailnet name second). Enter the pairing code.
3. **Select the scope.** Turn on **Shared** for a host that all users can
   use (administrators only). Keep it off for your own host. Then select
   **Pair**.
4. **Compare the fingerprint.** Lyrica shows the fingerprint of the host.
   Compare it with the fingerprint that the install printed.

After the pairing, the dashboard of the host lists this Lyrica server, and
Lyrica has the model library of the host. If the pairing fails, Lyrica
gives a clear reason: no active code, an incorrect code, or no address that
answers.

**Tailnet addresses.**

- A tailnet address or name operates when the Lyrica server is on that
  tailnet (Administration, Tailnet). Lyrica connects through its own
  `tailscaled`.
- The tailnet name is the device of the host from `--tailscale NAME`. It is
  not the name of the machine. The host does not listen on the Tailscale
  address of the machine. A pairing there fails with "nothing there takes
  connections on port 7236".
- On a Debian install from before 2026-10-22, run `install.sh` again one
  time. Then the `tailscaled` of Lyrica gets the necessary proxy. NixOS
  gets it with the next rebuild.

**API.** The same operation is `POST /api/u/<user id>/hosts` with `name`,
`addresses`, `code` and `shared`
([docs/contracts.md](../contracts.md)).

**A changed host key.** The key of the host can change, for example after
you build the `data` volume again. Lyrica then refuses the host with "This
host's identity changed. Pair it again."

1. Make a new code on the dashboard.
2. Select **Pair again…** in the ⋯ menu of the host.
3. Enter the code on the page that opens.

All IDs stay the same. To add new addresses, use **Edit** on the host card.

## Put models on it

### Copy files into the models folder

1. Copy the files into the models folder.
2. Select **Scan the folder** on the dashboard. As an alternative, select
   **Scan** in Models, Image models in Lyrica. This makes each host that
   you manage read its folder again.

The host also scans at its start and after each download.

- llama.cpp serves GGUF files.
- vLLM serves a folder with a `config.json` and safetensors. The host lists
  a model whose configuration asks for remote code, but it never loads that
  model.
- vLLM gets tool calls only for the families that the host knows: Qwen2.5,
  Qwen3.x, Llama 3.x, Mistral and Mixtral, and DeepSeek (see
  `host/API.md`). All other families show tools off and chat without tools.

### Download on the dashboard

Use Download text model or Download image model, from Text models or Image
models. The source can be Hugging Face, ModelScope or an https link. The
files go into `lyrica/<source>/<repository>/` in the models folder.

- The host accepts only GGUF, safetensors and ONNX files, the small files
  that a model folder needs, and OTF or TTF fonts. It refuses pickles and
  code.
- The host checks each file against the checksum of the hub.
- The host uses the token of a gated repository for that download and never
  keeps it.

### Download from Lyrica

**Text models.** In Models, Text models, **Download model** opens Download
text model.

1. Give the name of a repository on Hugging Face or ModelScope, or paste
   its link.
2. Select a host.
3. Select a GGUF file. If the repository has no GGUF file, select the full
   repository.

The download starts on that host.

- When you select a GGUF model, Lyrica also selects its vision projector
  and its MTP file. They have the marks **Vision** and **MTP**.
- A link to one `.gguf` or `.safetensors` file, with an optional SHA-256,
  also operates.

**Image models.** In Image models, **Download model** also accepts a
**Civitai** model by its number or its page link. Lyrica lists the files of
each version and checks them against the SHA-256 of Civitai. If a model
needs a Civitai token, put the token in Downloads → Accounts.

**The queue.** Models, **Downloads** shows the queue of each host, with
Cancel, Clear finished and Add to the group.

- A download can lose its connection, stall or find a busy server. It then
  tries again automatically from the point where it stopped, for
  approximately four minutes of waits.
- It fails only when five tries in sequence make no progress.
- If you download the same file again while the failed download is still
  in the list, the download continues.
- If you cancel or clear a failed download, the host deletes its partial
  file.

**Accounts.** The **Accounts** section contains hub tokens. A token belongs
to one user, or an administrator adds a shared token. Lyrica sends the
token to the host with each request. Lyrica saves a token that you type for
a gated repository, unless you clear **Save it for next time**.

**Revisions.** The page uses the `main` branch of a repository. The same
download API (`…/hosts/<endpoint id>/downloads`) also accepts a revision.

### Upload from your computer

The two Download pages have **Upload**.

1. Select `.gguf` or `.safetensors` files.
2. Select the host in **Download to**.
3. Keep the tab open until the upload is complete. The browser asks before
   it closes the tab.

- Each file goes through Lyrica in 32 MiB pieces to `lyrica/upload/<name>`.
  Downloads shows it as "from your computer".
- An upload that stopped shows **Paused**. Select the same file again for
  the same host to continue.
- The host checks the file as it checks a download, but there is no
  checksum with which to compare it.
- A host from before 2026-11-07 accepts uploads only after an update
  (**Upgrade** in [Operating a host](#operating-a-host)).

### Bring a model up to its starter's settings

The settings of a starter change with the updates of Lyrica: the steps, the
size and the negative prompt. A model that you installed before keeps its
own settings. A second install of the starter does not change them.

- **Reset to starter settings…** is at the bottom of the block of the model
  for its host. It sets the settings to those of the starter in the current
  release of that host. Update the host first. The files and the LoRAs of
  the model stay.
- The settings of a starter can need a LoRA that the model does not have,
  such as FastWan for the Wan 2.2 5B starter. The LoRA then shows as
  missing. **Download the missing parts** fetches it, and the model runs
  again when the file is there.
- A copy of a model has no starter to which it can go back.

### Copy a model to another host

In Models, Image models, use **Copy to host…** at the bottom of the block
of the model for its host. The button shows when you manage a second host.

The dialog shows the source of each file:

- The file is already on the other host.
- The other host downloads it again from its hub.
- Lyrica copies it from this host, 32 MiB at a time, to
  `lyrica/upload/<name>`. Downloads shows it as "from <host>".

The model, its custom workflow, its LoRAs and its settings arrive together.
The model is ready when the files are there.

Lyrica moves the copies while it runs. If Lyrica restarts, or a host is
away for a long time, the copy shows **Paused**. Select **Copy to host…**
again to continue. The two hosts need an update from 2026-11-09 or later.

### The voice and dictation starters

The owner selected the voice and Whisper after the benchmark. Voxtral came
later. The README of the host gives their names and the exact revisions.

**Starters.** **Download text model** in Lyrica (Models, Downloads) and
**Download text model** on the dashboard (below Text models) offer these
models below **Starters**, at these revisions, together with the chat and
embedding starters. The quickest procedure is to select a starter and
select **Download** there.

- Lyrica lists the starters of a host only when that host is on a release
  from 2026-11-16 or later (Update…).
- A starter shows only where the host runs its server.
- The voice starter shows on all hosts. It runs on the CPU, except on
  NVIDIA.
- The dictation starter shows on hosts that run vLLM (not Vulkan). With a
  CMP 100-210, it shows for whisper.cpp.
- The voice starter includes three voices: `zm_010`, `zf_001` and
  `af_maple`.

**Manual download.** For other voices, or where a starter does not show, do
the download manually from the machine. The dashboard port needs no
password there. First list the files of a repository:

```sh
curl -sS 'http://127.0.0.1:7236/host/v1/hub/files?source=huggingface&repo=onnx-community/Kokoro-82M-v1.1-zh-ONNX&revision=6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3'
```

Then ask for the necessary files by name:

```sh
curl -sS -H 'content-type: application/json' -d '{
  "source": "huggingface", "repo": "onnx-community/Kokoro-82M-v1.1-zh-ONNX",
  "revision": "6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3",
  "files": ["onnx/model.onnx", "config.json", "tokenizer.json", "tokenizer_config.json", "voices/zm_010.bin", "voices/zf_001.bin", "voices/af_maple.bin"] }' \
  http://127.0.0.1:7236/host/v1/downloads
```

The answer is `202` with the downloads. `GET /host/v1/downloads` shows
their progress, and the dashboard shows the same. A model with shards or
with more than one file shows in the library when all files are there.

**The models.**

| Model | Repository and revision | Files | Size |
|---|---|---|---|
| The voice | `onnx-community/Kokoro-82M-v1.1-zh-ONNX` at `6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3` | `onnx/model.onnx`, `config.json`, `tokenizer.json`, `tokenizer_config.json` and the `voices/*.bin` that you want | All 103 voices are approximately 330 MB |
| Dictation | `openai/whisper-large-v3-turbo` at `41f01f3fe87f28c78e2fbf8b568835947dd65ed9` | `model.safetensors` and each `.json` and `.txt` file in the list | Approximately 1.6 GB |
| Dictation, larger | `mistralai/Voxtral-Mini-4B-Realtime-2602` at `2769294da9567371363522aac9bbcfdd19447add` | `consolidated.safetensors`, `params.json`, `tekken.json`, `config.json`, `generation_config.json`, `processor_config.json` | Approximately 8.9 GB |

- **The voice.** `zm_010` was the best voice for English words in Mandarin
  text.
- **Voxtral.** Do not download `model.safetensors`, which contains the same
  weights again. Voxtral needs approximately 14 GB of a GPU with any
  context. The default context of dictation, 16k, is approximately 20
  minutes of audio. Thus a 16 GB card holds only this model.

**A warmer voice: Qwen3-TTS.** This voice is for NVIDIA hosts only.

- It sounds more natural than Kokoro, and one voice speaks Mandarin and
  English.
- It is approximately ten times slower, but still faster than speech. It
  uses approximately 5 GB of a GPU.
- There are two starters of approximately 4.5 GB each:
  `Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` (the voices Vivian, Ryan, Sohee
  and six more) and `Qwen/Qwen3-TTS-12Hz-1.7B-Base` (the voice Friend).
- For a manual download, get `model.safetensors`, each `.json` and `.txt`
  file, and `speech_tokenizer/`.
- Select the voice in the Settings of the model, as for Kokoro.
- The image of its server (approximately 7.4 GB) comes with the next
  Update… or `install.sh` run of the host, on NVIDIA hosts only.

**Pins.** If the GPU has space, pin the voice model and the dictation
model. Use **Pin** in the ⋯ menu of the model in the library, or `POST
/host/v1/models/pin`. Then no model waits for a load when a person speaks
or listens.

- Together, the two models use approximately 4.2 GB of VRAM on an NVIDIA
  host.
- On AMD or without CUDA, the voice runs on the CPU, where Kokoro is
  sufficiently quick.
- Warm, on an RTX 3090, the host speaks a 24-second reply in 0.7 s and
  transcribes it in 0.25 s.
- On the CPU only, Kokoro needs approximately 1.3 s for a 5-second
  sentence.
- Without pins, the host moves models in and out. The first use after such
  a change takes approximately 30 s.

**The task list.** Put Whisper in the `speech.transcribe` list of the
Private column. General threads also use it, until the General column has
its own Dictation list.

### Placements and settings

Each model has a placement and serving settings.

- The placement is Automatic, or a custom allocation of GPUs that you
  select.
- The serving settings include the context length, the KV-cache type and,
  for vLLM, the share of the memory of the GPU.
- A chat model with no saved context length takes the largest context that
  fits on its GPU. Two such models on one GPU unload each other each time
  the agent changes between them. Give one of them a smaller context length
  to keep both loaded.
- Set them in the **Settings** of the model on the dashboard, or from
  Lyrica with `PUT /api/u/<user id>/offerings/<offering id>/serving`.
- The host refuses a placement that cannot operate when you save it, and it
  gives the reason.
- Each GPU has a setting for the servers that it can run and for the memory
  that it keeps free.

#### System RAM

A host can give a part of its system RAM to llama.cpp models. Then a model
or a quant that is larger than the GPUs still runs, but more slowly.

1. Set **System RAM** in GB for the host. It is off until you set it. The
   setting is in the **Edit** drawer of the host in Models, Hosts and
   endpoints, or on the Overview of its dashboard. A 96 GB machine permits
   a maximum of 76 GB. The remainder is for the prompt cache of llama.cpp
   and the system.
2. Select the **System RAM** setting of the model and give it a limit in
   GB. The setting is on the **Serving** tab of its Settings drawer in
   Lyrica, or in the model Settings of the dashboard.

- With the setting selected, an automatic context is the longest context
  that the GPUs and that quantity of RAM can hold. A context that you type
  fills the GPUs first and puts the remainder in RAM.
- With the setting cleared, the model stays on its GPUs. The host does not
  save a context that the GPUs cannot hold.
- Models that already used RAM keep a limit of the full allowance after the
  update.
- Rebuild Lyrica, then run Update… on each host. Until you update a host,
  it refuses the System RAM setting of a model. All other saves operate.

#### Embedding table

Some models have a table that llama.cpp keeps off the GPUs and reads from
the model file during operation.

- Qwen3.8-Flash-Next and Gemma 4 have an embedding table for each layer.
- Qwen 4 has an 11.5 GB n-gram table, which is the second part of its
  starters.

When downloads or other files fill the memory of the machine, long prompts
become very slow while the GPUs are idle. The **Embedding table** setting
of the model moves the table:

- **RAM** loads the table into memory. The memory comes from the System RAM
  allowance, thus you must set an allowance.
- **GPU** loads the table onto the first GPU of the model. This uses space
  that the context and other models can no longer use.

[host/README.md](../../host/README.md#models-and-gpus) and
[host/API.md](../../host/API.md#placement-and-serving-settings) give the
meaning of each setting and tell you how the host places and unloads
models.

#### Projector

A GGUF chat model loads the vision projector whose name is nearest to its
own name.

- For a fine-tune with a name that is different from its base, select a
  different projector in **Projector**, in the drawer of the model in
  Models, Text models. The list shows each `mmproj` file on the host. The
  selection applies at the next load.
- A model that you downloaded without its projector or its MTP file shows
  **Missing files** there. This downloads the file from the Hugging Face
  repository of the model into the same folder.
- A projector uses approximately its file size in GPU memory. Thus a model
  that only just goes into the memory can need a shorter context.
- Hosts get these two functions on their next update.

#### Stretch

A chat model can serve more context than its trained context with a YaRN
stretch. The details are in
[host/API.md](../../host/API.md#recommended-settings).

1. Open the **Settings** of the model on the dashboard, or the **Serving**
   tab of its Settings drawer in Lyrica.
2. Set **Stretch** to the factor, for example 4.
3. Set **Context length** to the context that the model must serve.

You can also ask the agent to do this. The `models` tool asks you on a card
before it changes a setting.

- The stretch increases the maximum that the model can serve: the trained
  length multiplied by the factor. Context length still selects the context
  that the model serves.
- **Original context** is the length from which YaRN scales. Its default is
  the trained length.
- With no setting, a chat model gets the largest context that goes onto its
  GPUs, to a maximum of its trained length. If the host cannot find the
  trained length, the maximum is 32k.
- Only a model with its own System RAM selected keeps a part of itself in
  RAM. Its context is then the largest that the GPUs and its limit hold.
- Thus a model can fill a GPU, and the host unloads it when a different
  model needs the space. Set a smaller context to keep the two models
  loaded.

**Recommended values.** The hint of the editor shows the values that the
model card recommends. **Look up** in the Settings of the model reads the
card. It asks for the repository when the host does not know it. For a
factor above the value of the card, it asks "<publisher> documents N. Save
anyway?".

**Memory.** Each model row shows "stretched ×N" and the size of its KV
cache. The KV cache grows with the context length. Thus a stretched model
can need a lower context or more memory.

**vLLM.** The host reports a stretch on a vLLM model as not tested
(vllm#58870) until its image has the correction. llama.cpp is the safer
selection for a stretch.

#### Text LoRAs

A llama.cpp chat model can also load text LoRAs. The details are in
[host/API.md](../../host/API.md#placement-and-serving-settings).

1. Run Update… on the host.
2. Put a GGUF LoRA adapter in the models folder of the host, in any
   subfolder. Its path must not contain "," or ":". The adapter must be
   converted with the llama.cpp `convert_lora_to_gguf.py`. PEFT safetensors
   are not supported at this time.
3. In **LoRAs** in the Settings of the model, select **Add…**. The list
   shows the adapters for the architecture of the model.
4. Give each adapter a **Strength** from 0 to 2.

A save loads the model again. Each adapter uses space on the first GPU of
the model.

### One large GPU

On a host with one large GPU, voice, a large chat model and images compete
for memory.

- On 24 GB, the 27B model in the table below at 128k leaves no space for a
  pinned voice. You have two options. Keep the voice without a pin and
  accept the 30-second first use after a change. Or pin the voice and serve
  the chat model at a shorter context.
- An image recipe such as Z-Image uses 19–22 GB alone. Thus, on 24 GB,
  chat, voice and images run one after the other. Pin only the models that
  must answer immediately.
- Whisper on vLLM needs a memory share of approximately 0.1 of a 24 GB
  card.

### Image starters

The times in this section are for an RTX 3090, unless the text gives a
different card.

#### Krea 2

- **Krea 2 Turbo** (fp8, approximately 18.6 GB of files). It loads one
  stage at a time. The largest stage is approximately 13.5 GB. Adjacent to
  a 27B chat model on 24 GB, it runs only after the host unloads the chat
  model. The host never unloads a pinned model or a busy model.
- **Krea 2 Raw.** This is the undistilled model of Krea 2 at the same size.
  It shares the encoder and the VAE of Turbo, thus the download adds
  approximately 13.1 GB to Turbo. It uses 52 steps at CFG 3.5, not 8. Thus
  an image takes some times as long.
- **Krea 2 Turbo Uncensored** (ComfyUI hosts). This starter follows a
  community workflow. It uses the diffusion model of Turbo with an
  abliterated Qwen3-VL 4B encoder from Civitai, the Krea2T-Enhancer patch
  and a second pass for detail. The second pass adds a small time to each
  image.

Krea 2 Turbo Uncensored needs a host on a commit from 2026-11-08 or later.
Do an Update, or run `git pull && host/install.sh`. This builds the ComfyUI
image again. An older image cannot load the RES4LYF node.

**Realism by Stable Yogi v3.** The two starters are a community fine-tune
of Krea 2 from Civitai. They share one 14.1 GB model file, the encoder of
Turbo Uncensored and the VAE of Krea 2.

- The quality starter needs approximately 100 seconds for a 1152×1536
  image. The fast starter needs approximately 15 seconds.
- Install the two. Put the fast starter in the **Fast images** task list
  and the quality starter in **Quality images**. The agent makes fast
  images, unless it asks for quality.
- The quality starter runs on ComfyUI only. The fast starter is also listed
  for stable-diffusion.cpp hosts, but it was not tested there.
- If Civitai refuses the download, add a Civitai token in Downloads →
  Accounts and try again.

**Three more Krea 2 fine-tunes.** These fine-tunes from Civitai each have a
quality starter and a fast starter, as Realism by Stable Yogi has. The
quality starter makes 1280×1280 images with a 4-step second pass at 0.2
(ComfyUI hosts). The fast starter makes 1024×1024 images. They share the
encoder and the VAE of Krea 2, and they need a Civitai token (Downloads →
Accounts). They run at CFG 1 with the steps of their makers:

| Starter | File | Steps and sampler | Fast | Quality | Note |
|---|---|---|---|---|---|
| **Kroma v0.3.1 Turbo** (fine-tune by lodestones) | 13.5 GB W8A8 | 8, euler | Approximately 14 s | 30 s | ComfyUI hosts only. It draws people a small quantity older than you ask. |
| **GonzaLomo Krea 2 v4** | 12.8 GB fp8 | 6, euler with the beta scheduler | Approximately 10 s | 35 s | |
| **CyberRealistic Krea 2 v4** | 13.5 GB fp8 | 12, euler | Approximately 20 s | 46 s | The most photographic. |

Their Civitai licences permit the sale of images. The licences of Kroma and
CyberRealistic also permit commercial use of the model. The licence of
GonzaLomo permits images only. As derivatives of Krea 2, they have the
content-filter requirement of the Krea 2 Community License, which the host
does not satisfy by itself.

#### Qwen-Image

**Qwen-Image 2.1 Turbo.** This starter edits and creates. It has a bf16
diffusion model and an int8 Qwen3-VL 8B encoder, approximately 24.3 GB of
files.

- Its largest stage is 14.9 GB at 1024×1024. It shares the GPU with a chat
  model in the same way as Krea 2 Turbo.
- By default, it creates at its native 2K (2048×2048), which looks much
  more natural than 1 megapixel. An image takes approximately 29 seconds
  and uses almost 24 GB of VRAM at its maximum. On a smaller card, ask for
  1024×1024.
- It replaces Qwen-Image-Edit 2509 for edits. After the install, put it
  first in the Image edits list of a column. If you like its images, also
  put it in the Fast images list or the Quality images list.
- A masked edit on it runs through LanPaint (a pinned ComfyUI node,
  GPL-3.0). This takes approximately two and a half times as long as a
  plain edit.

**Qwen-Image 2512.** This is the December 2025 release of Qwen-Image
(Apache 2.0). It has a 20.4 GB fp8 model with the same encoder and VAE as
the original.

- At the same 20 steps and CFG 4, a 1328×1328 image takes approximately 70
  seconds.
- Its people, skin and light look much more like a photo than the soft,
  pale look of **Qwen-Image (original)**. But its people frequently look
  older than you ask.
- The original stays in the list. A model that you installed from the
  original keeps its link to it.

**Qwen-Image 2.1 in bf16.** For ComfyUI hosts, Qwen-Image 2.1 is also
available fully in bf16.

- The **Qwen-Image 2.1** starter is the base model, not distilled, for the
  Quality images list.
- The **bf16** variant of **Qwen-Image 2.1 Turbo** uses the bf16 encoder,
  not the int8 encoder.
- Each is approximately 30.2 GiB of files. The second one that you install
  adds only its 13.3 GiB model.
- The largest stage is the 16.3 GiB encoder. Thus they go onto a 24 GB
  card.
- The two create and edit.
- A stable-diffusion.cpp host does not list them, and it lists no edit
  starter.

**Settings of the 2.1 starters.** The settings come from a realism test at
2048×2048 on an RTX PRO 6000, with two prompts and two seeds.

| Starter | Settings | Time for an image | Result |
|---|---|---|---|
| Qwen-Image 2.1 (base) | 25 steps, CFG 3, a negative prompt, APG and FreSca | Approximately 70 s | Clearly more skin texture than CFG 1. 40 steps looked only a small quantity better than 25. |
| **Qwen-Image 2.1 Max Realism** (also for Quality images) | The same model, res_2s sampler, beta scheduler, CFG 3 | Approximately 150 s | The most lifelike skin of the test. It sometimes sharpens too much. |
| Qwen-Image 2.1 Turbo | | Approximately 9 s | Almost as real as the base. |

- Each 2.1 starter decodes with a texture-fix VAE (0.6 GiB, the same
  licence as the model). The VAE removes the fine checkerboard of the stock
  decoder and adds no time.
- A model that you installed from a 2.1 starter before these settings keeps
  its own settings. **Reset to starter settings…** in its drawer applies
  the new settings and keeps the files.
- To get the texture-fix VAE for an older model, install the Max Realism
  starter. It downloads only the VAE when the model and the encoder are
  there. Then select that VAE in the drawer of the older model.

**Qwen-Image 2.1 Translate.** This starter is gone. The harness no longer
uses a recipe from it for translation. Delete the recipe with **Delete…**
in its ⋯ menu, in Image models on the dashboard.

#### FLUX

**FLUX klein.** Three FLUX klein starters (ComfyUI hosts) create and edit.

- With an image, they change it as you ask and keep the remainder.
- They accept a maximum of three more images as references ("put the woman
  from the second image on this bed").
- An edit has approximately 1 MP, in the shape of the image.
- More steps or a 2 MP edit do not help.

| Starter | Licence | Files | Steps | Time |
|---|---|---|---|---|
| **FLUX.2 klein 4B** | Apache 2.0 | 4.1 GB. It shares the Qwen3 4B encoder of Z-Image. | 4 at CFG 1 | 2 to 4 s |
| **FLUX.2 klein 9B** | FLUX Non-Commercial License, gated | 9.4 GB and an 8.7 GB Qwen3 8B encoder | 4 | 8 to 11 s |
| **FLUX.3 image klein** | FLUX Kommunity License, gated | 5.8 GB and a 4.9 GB Qwen3-VL 4B encoder | 16 at CFG 1 | 5 to 16 s. The most photographic of the three. |

The gated starters need a Hugging Face token from an account that accepted
their licence (Downloads → Accounts).

**FLUX.1 schnell.** This starter is one 17.2 GB fp8 checkpoint.

- By default, it creates at 1536×1536, which looks more natural than
  1024×1024.
- An image takes approximately 13 seconds (4 seconds at 1024×1024), and
  ComfyUI holds approximately 23 GB of VRAM.
- Above approximately 2.4 megapixels, it starts to repeat the subject in
  wide images. Do not increase the size more.

#### MOSS-Image

The **MOSS-Image** starters (ComfyUI hosts) use the 5B model of OpenMOSS
(Apache 2.0): a 5.4 GB int8 model with a 7.3 GB Qwen3.5 9B encoder. They
are good at text in pictures and at long, detailed prompts.

- **MOSS-Image** creates. It uses the ComfyUI settings: 25 steps of er_sde
  and CFG 2.5. An image at 1 MP takes approximately 16 to 22 seconds. The
  settings of the authors (50 steps of euler at CFG 3) looked the same and
  took two times as long.
- **MOSS-Image Edit** adds a community edit LoRA. The author of the LoRA
  gives no licence, and Comfy-Org hosts a copy. It edits one image at
  approximately 1 MP in 25 seconds. It follows "Change only the X to Y.
  Keep … unchanged." best.
- **Realism by Stable Yogi Moss v2** is a photoreal fine-tune of MOSS-Image
  from Civitai. It has a 3.6 GB INT4-ConvRot file and uses the encoder and
  the small VAE of MOSS-Image. It is for ComfyUI hosts and needs a Civitai
  token.

Realism by Stable Yogi Moss v2 uses the settings of its maker: 8 steps of
er_sde with the beta scheduler and CFG 1. A 1024×1536 photo takes
approximately 5 seconds, and it is much more photographic than MOSS-Image
itself. Its licence permits no commercial use and asks for credit.

#### SDXL

- **RealVisXL V5.0** (one 6.9 GB SDXL checkpoint) is the starter to select
  for SDXL photos. With the same prompt, it looks much more like a
  photograph than base SDXL. A 1 MP image takes approximately 10 seconds.
- **Juggernaut XL v9** (7.1 GB) is the other photoreal SDXL starter. It is
  a small quantity glossier. Its makers tell you not to serve it behind a
  paid API without their licence.
- As all SDXL models do, they read short phrases with commas between them
  best.

#### H3 image models

**P-H3-Image** (ComfyUI hosts). These starters create and edit pictures
with the PrunaAI fine-tune of MiniMax H3.

- The int8 starter is approximately 29.5 GB of files. Its maximum is almost
  31 GB of VRAM, thus it needs a card of 32 GB or more.
- The w4a8 starter is approximately 20 GB. Its maximum is almost 21 GB,
  thus it goes onto 24 GB when no other model is loaded. A 2912×2912 image
  takes approximately 25 seconds at a maximum of 19 GB.
- It makes one image for each request, at 8 megapixels by default, as
  PrunaAI recommends. Smaller images look too sharp.
- The two starters need ComfyUI 0.44 or later. Update the host before you
  add them (an Update, or `git pull && host/install.sh`). This builds the
  ComfyUI image again (now 0.46.2). An older image does not have their
  nodes.
- Their weights use the MiniMax H3 Community License, as the weights of H3
  Turbo do.

**MiniMax-H3-Image** (ComfyUI hosts). These starters create and edit
pictures with the picture model of MiniMax.

- The defaults are 4096×4096, 6 steps, a maximum of 3 references and one
  image for each request.
- The model card of MiniMax says that the model operates from approximately
  4 to 20 megapixels, and best near 16. Thus new pictures have 16
  megapixels in all shapes (16:9 is 5456×3072). The host scales a picture
  to 16 megapixels before an edit. The host refuses more than 20
  megapixels.
- A recipe from before this change keeps 2048×2048 until **Reset to starter
  settings…**.
- The w4a8 starter makes a warm 4096×4096 picture in approximately 38
  seconds (8 seconds at 2048×2048). Its maximum is 23.3 GiB of VRAM and 29
  of 30 GB of RAM. Thus a 24 GB card with 30 GB of RAM has almost no spare
  memory.
- The starters share the text encoder of H3 Turbo (14.6 GiB). With Turbo
  installed, the int8 starter fetches approximately 20 GiB and the w4a8
  starter approximately 12.8 GiB.
- The int8 starter is for a large card. The w4a8 starter is for a 24 GB
  card, if the RAM of the machine holds the encoder and the model
  (approximately 27 GiB).
- They need ComfyUI 0.45, thus update the host first.
- Their licence is the MiniMax-H3-Image Community License. It excludes the
  same places as the H3 licence. It also needs the written consent of
  MiniMax above $1M of revenue each year, or to offer the model as a hosted
  service to other persons.

#### Headless Koharu

**Headless Koharu** translates the text in pictures: comics and manga, and
signs, documents and photos.

**Install.** It is its own container, `koharu`.

- `install.sh` adds it on an NVIDIA host with a card of compute capability
  7.5 (Turing) or newer.
- Without such a card (for example, with only a CMP 100-210), the install
  or the update continues without Koharu.
- On a supported host, Update… installs it. The update pulls the prebuilt
  image (`KOHARU_IMAGE` in `.env`). If the image is not available, the
  update builds it, which takes a long time.

**Models.** The models come from the **Headless Koharu** starter (Download
image model, **Does: Translate**). The starter is approximately 1.8 GB with
the font catalog of Koharu. The font catalog is for your own use, and you
must not give it to other persons.

- In **Models → Image models** in Lyrica, the **Translation** group then
  shows the model with each part, **Download the missing parts** and
  **Delete model…**.
- Put the model on the **Image translation** list (Tasks). That list
  accepts only translation pipelines.
- The agent reads the lines of the picture with the model, translates them
  and sends them back for lettering.

**Lettering.**

- **Style detection** is a checkbox at the bottom of the Translation group.
  It is off by default and set for each host. With it on, the model reads
  the lettering style of each comic line and uses the same style. With it
  off, all comic lines get one comic typeface.
- Signs, documents and photos always get Helvetica Neue.
- The first model on the **Look at images** list reads the lines of a sign,
  a document or a photo. Thus keep a vision model there (Qwen3.5 4B reads
  them well). Without one, the read fails.

**New parts.** A host update can add a part. These parts came after the
first release: the picture detector (PP-OCRv5, approximately 88 MB), the
picture clean-up (Big-LaMa, approximately 204 MB) and the three Helvetica
Neue font files (approximately 114 KB).

- After such an update, the model is missing until you select **Download
  the missing parts** again.
- Until then, the lettering of a picture fails. The error gives the name of
  the missing file and tells you to download the missing parts of Headless
  Koharu.

#### Licences

- **Krea 2 (Turbo and Raw).** The weights use the Krea 2 Community License.
  They are free for non-commercial use and for commercial use below $1M of
  revenue each year. Section 4.2 requires a content filter at each location
  where the model runs. The host filters nothing. Thus an operator who
  installs the model must set up that filter.
- **Qwen-Image 2.1.** The weights use the Qwen Research License. It permits
  research and evaluation only. Commercial use needs a separate licence
  from Qwen. A notice with their attribution is necessary where a person
  passes the model on. An operator who installs that starter accepts these
  conditions.

### Measured context limits

These values were measured on an RTX 3090 (24 GB) with Qwen3.8-27B Q4_K_M
on llama.cpp:

| Context | KV cache | Result |
|---|---|---|
| 128k | q8_0 | Fits: about 22 GB; 41–55 tokens/s out, about 750 tokens/s prompt |
| 336k (stretch factor 2) | q4_0 | Loads: 23.8 GB |
| 352k | q4_0 | Refused at load, too big |
| 384k and up | q4_0 | Refused when saved |
| 600k | q4_0 | Refused when saved: 3.6 GB short; needs 48 GB |

Thus the 600k stretch needs a 48 GB GPU. On 24 GB, stay at 336k or below.
One sleep run of a night was completed correctly on this model at 128k in
7.5 minutes.

## Use it from Lyrica

After the pairing, the models of the host are offerings with the name
`<host>/<model id>`. A shared host has `shared.` in front. Put them in the
lists of a preset, from Models, Tasks, or from a terminal on the Lyrica
server. `lyrica` runs as the `lyrica` user automatically:

```sh
lyrica admin models preset set private chat 'shared.blackwell/lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf' --user ada
lyrica admin models preset set private speech.speak 'shared.blackwell/lyrica/huggingface/onnx-community/Kokoro-82M-v1.1-zh-ONNX' --user ada
lyrica admin models preset set private speech.transcribe 'shared.blackwell/lyrica/huggingface/openai/whisper-large-v3-turbo' --user ada
lyrica admin models preset list --user ada
```

- A model ID is the path of the model in the models folder, as the
  dashboard and `GET /host/v1/models` show it.
- Private threads and local-only threads use the Private column. Thus a
  host is the only source of models for private threads.

**Voices.** Each user selects their own voice and speed for each language.
Use the **Settings** of the speech model, in the "N models" list of its
host in Models, Hosts and endpoints. Without a selection, the harness uses
the first voice of the model for the language.

**Enabled models.** In that same list, clear **Enabled** adjacent to a
model to keep it out of all lists and pickers. Only the managers of the
host can do this. Other users see an "off" pill. Select or clear **All**
above the list to change all models that the list shows, or only the
matches after a search. The setting stays after a new scan of the models
folder of the host.

### Recall by meaning

Memory recall searches by words. It also searches by meaning when the
**Embeddings** row of Models, Tasks has a model. Without a model, nothing
fails: recall uses keywords only. The reference is
[docs/memory.md](../memory.md), "Recall by meaning".

1. Download the **Qwen3 Embedding 0.6B** starter (Q8_0). It is below
   Starters in Download text model, in Lyrica or on the dashboard of the
   host.
2. Put it in the Embeddings row for the General column and the Private
   column. Private threads and local-only threads use only the Private
   column.

- The host serves the starter with llama.cpp as an embedding model, on a
  GPU or on the CPU.
- With two hosts, put the GPU copy first and a CPU copy after it as the
  fallback.
- Keep all hosts in the row on the same model file. The harness stores the
  vectors for each model. Thus a different model discards the index and
  embeds the pool again from the start. Keyword recall operates during that
  time.
- The harness embeds each memory one time, in the background. It embeds
  each question one time for each turn.
- If the model of a general pool is on a cloud endpoint, the harness does
  not send the words of local-only threads to it.

### Reranking

Reranking is optional. It is useful when recall by meaning is on. Recall
then shows only the memories that a small judge model says are about the
message. Thus it shows fewer than five memories, or none, and not five
memories that are only near the message. The reference is
[docs/memory.md](../memory.md), "Reranking".

1. Run Update… on the host.
2. Download a **Qwen3 Reranker** starter. It is below Starters, Memory in
   Download text model.
3. Put it in the **Reranking** row of Models, Tasks, in the General column
   and the Private column.

| Starter | GPU memory | Time for each turn on an RTX 3090 | Note |
|---|---|---|---|
| 4B | Approximately 4.4 GiB | A maximum of one or two seconds | Correct more frequently |
| 0.6B | Less than 1 GiB | One quarter of the 4B time | |

- The host keeps a loaded reranker loaded, as it does an embedding model.
  But it never unloads a chat model for a reranker.
- Thus, on a GPU that the chat model already fills, the harness does not
  use the reranker. To use it, pin it: select **Pinned** in its drawer in
  Models, Text models. The host then sets the context of the chat model
  around it. As an alternative, put a copy on a different host in the
  Reranking row.
- When the reranker is in use, Administration, Status, Memory shows
  "reranked by" and the model for each pool.
- With an empty row, or when the model is away, recall operates as before.

### Eyes for a model without vision

A chat model that cannot see images (for example, DeepSeek V4 Flash) gets
the **look** tool. The tool shows images, clip stills and screenshots to
the first model in the **Look at images** row of Models, Tasks. It gives
the words of that model back to the chat model.

1. Download the **Qwen3.5 4B** starter. It is below Starters in Download
   text model, in Lyrica or on the dashboard.
2. Put it first in the Look at images row for the two columns.

| Starter | Files | GPU memory | Behaviour |
|---|---|---|---|
| **Qwen3.5 4B** (Q4_K_M with its projector) | Approximately 3.4 GB | 6.5 GB at a 32K context | Gives each file one clean name. Copies the text of a screenshot word for word. |
| **Qwen3.5 2B**, for a card with 4 GB | Approximately 2 GB | 4 GB | As fast. It frequently offers a list of names and summarises text. |

- On a CMP 100-210, the 4B model answers a 1080p screenshot in
  approximately 1.2 s and a 12 MP photo in approximately 3.3 s.
- A photo uses a maximum of approximately 4,000 tokens of the context of
  the model. A 1080p screenshot uses approximately 2,000. Thus give the
  model a context of 16K or more.

## Images

You can put confirmed, ready recipes in these lists, as you do with all
other models ([Use it from Lyrica](#use-it-from-lyrica)):

| Task | Name in the UI |
|---|---|
| `image.fast` | Fast images |
| `image.create` | Quality images |
| `image.edit` | Image edits |
| `image.translate` | Image translation: only translation pipelines, such as [Headless Koharu](#headless-koharu) |
| `image.upscale` | Image upscaling |

**Use for.** Set the **Use for** of each host recipe in **Models → Image
models** to **Fast**, **Quality** or **Both** (the default).

- A create uses Fast images, unless the call asks for quality.
- Each of the two lists shows and uses only the recipes for its tier or for
  Both. This also applies to the fallback.
- Fast images reads the Quality images list until you give it its own list.
- Edits and upscales use their lists as before.

**The `image` tool.**

- The tool keeps the defaults of a recipe, unless the agent gives a size or
  a count. It never selects parts or LoRAs itself.
- A count is from 1 to 16. A host refuses more than 4 until its Update…
  from 2026-12-08. 16 large images on a large model can use all the GPU
  memory.
- Each list is an ordered fallback. Private threads use only local models.

**Upscaling.** SeedVR2 recipes upscale images and full clips, from the same
**Image upscaling** list. They need a host on a commit from 2026-11-08 or
later (an Update, or `git pull && host/install.sh`). This builds the
ComfyUI image again. An older image cannot write the model folder of
SeedVR2, thus the upscale fails.

**OpenAI and diagrams.** The OpenAI setup and offline diagrams are in the
[getting-started guide](getting-started.md#image-models).

**Tested starters.** These starters made real images: Qwen-Image 2.1 edits
(masked edits included), and Z-Image and Krea 2 Q5 on stable-diffusion.cpp.
The other starters did not yet: item 9 of the checklist below.

**ComfyUI.** ComfyUI runs only while an image recipe is loaded. It stops
when no recipe is loaded.

**Unsupported recipes.** A recipe is unsupported in two conditions:

- It is too large for each image GPU, also when nothing else is loaded.
- The host does not have its template. This occurs after a rollback, for a
  template from a newer release.

`GET /host/v1/recipes` lists an unsupported recipe with no actions and the
reason. Lyrica never offers it for a task, and a job for it fails as too
large. A host gets this behaviour with its next Update or
`host/install.sh`.

### Custom workflows

You can use a workflow that you built in ComfyUI on your own machine.

1. In ComfyUI, export the workflow with **Export (API)**. Do not use the
   plain Save: Lyrica refuses that file.
2. In **Models → Image models → Download model**, select the host and
   **Workflow**.
3. Give the workflow a name and select its function: Create, Edit, Video or
   Animate.
4. Paste the file or select it, then select **Import**.
5. Check the result in Edit workflow, change the settings that you want and
   select **Save**.

Edit workflow shows how the host read the workflow:

- the model files that the host did not find. Download them first, with
  the same file names.
- the settings of each node. Prompt, Seed, Steps and similar marks show the
  values that each image fills in.

After the save, the workflow is an image model as the others are.

**Built-in models.** **Edit workflow** on a built-in model opens the
workflow of that model.

- Save keeps your version for that model only. The other models on the same
  template and future updates do not change.
- **Reset to template…** puts the model back on the shipped workflow.
- **Save as new workflow…** makes a second model on a copy of the workflow.
  The first model stays as it is.

**Graph.** **Graph** shows the workflow as nodes and links, as ComfyUI
does. On a computer, you can do these things:

- Move nodes.
- Drag from an output to an input to link them. Only types that agree
  connect.
- Select a link and press Delete to remove it.
- Add a node from **Add node**. The list shows the nodes of the ComfyUI of
  this host. ComfyUI must have run one time.
- Set each setting on the node: Fixed with its value, or a blank such as
  Seed.
- Select a node and select **Delete node** below the graph.

The workflow saves the positions of the nodes. On a phone, the graph is
read-only. Edit in Form there. The host checks a graph as it checks any
save. Thus it still refuses a node that writes files.

**Revisions.** Each save keeps the version before it, in **Revisions**. You
can also ask the agent in a thread to change the settings of a workflow
("raise the second pass to 0.3 on my Krea workflow"). The agent saves the
change as a new revision.

**Custom nodes.** A workflow can need a custom node that the ComfyUI of the
host does not have. The workflow saves, but it does nothing until a host
update adds the node.

1. Select **Copy request**. This copies a request to add the node.
2. Give the request to the agent. The agent opens a pull request that pins
   the node.
3. Update the host after the pull request is merged.

The first time after an update, the node check occurs when ComfyUI next
runs a job.

**Scope.** Workflows belong to one host. You can use them only on a host
that you manage. For a shared host, you must be an administrator. A ComfyUI
host from before 2026-11-07 accepts workflows only after an update. To edit
the workflow of a built-in model, the host needs an update from 2026-11-08
or later (**Upgrade** in [Operating a host](#operating-a-host)).

### Video recipes

#### Starters

ComfyUI hosts list these video starters. A host on stable-diffusion.cpp
does not list them. The H3 starters for a 24 GB card are in
[More H3 starters](#more-h3-starters).

| Starter | Files | Note |
|---|---|---|
| Wan 2.2 TI2V 5B | Approximately 19 GB, with its FastWan speed LoRA | Goes onto a 24 GB card. On a 3090, a 5-second clip takes approximately one minute at its 6 steps. 20 steps without the LoRA took four minutes. |
| Wan 2.2 T2V 14B, Wan 2.2 I2V 14B | Approximately 37 GB each | |
| **Wan 2.2 T2V 14B Q5**, **Wan 2.2 I2V 14B Q5** | Approximately 30 GB each | The same two models as Q5 GGUF quants, for a 24 GB card and less system memory. |
| LTX-2.5 Distilled | Approximately 40 GB | Goes onto a 96 GB card. |
| MiniMax H3 Turbo | Approximately 42 GB | Goes onto a 96 GB card. |

- All four 14B starters also fetch a small RIFE model that changes their 16
  fps to 32 fps. A second install of a starter adds RIFE to a recipe from
  before it.
- On an RTX PRO 6000, H3 Turbo makes a 5-second clip at its default
  1920×1088 in approximately 2 minutes. This is sharper than 1344×768,
  which takes 1 to 1½ minutes. More steps or a different sampler do not
  help.

#### Use a video recipe

After a recipe is confirmed, put it in the **Videos** row of Models, Tasks.
This is the last row below Images, and its picker lists only the video
recipes of model hosts. As an alternative, run
`lyrica admin models preset set private video '<host>/<recipe>' --user ada`.
Until a column has a video recipe, the `image` tool cannot make clips.

- The tool skips cloud models and plain endpoints in the list.
- The harness saves a clip encrypted in the folder of the thread, in
  `videos/`. Files shows its poster.
- A clip can start from a prompt. With a recipe that animates (for example
  Wan 2.2 I2V), it can start from an image as its first frame.

**Clip length.** A clip is from 1 second to the maximum of its model:

| Model | Maximum |
|---|---|
| Wan 2.2 | 8 s |
| LTX-2.5 | 10 s |
| H3 | 15 s for one clip, and 60 s for joined clips |

H3 joins clips of a maximum of 15 s into one clip. It can also make a clip
of any length longer. For that, the tool sends only the last seconds of the
clip to the host and joins the new seconds to it in the sandbox. Run
Update… on each host before you extend clips with a `lyricad` from
2026-11-22 or later. An older host refuses the request.

**Time and GPUs.** A clip takes from some minutes to most of an hour. It
holds the GPU of its ComfyUI until it is complete.

- With two GPUs, `COMFY_GPU` selects the GPU for images and videos.
- `COMFY_GPU=0,1` in `host/.env` (then `host/install.sh`) runs one ComfyUI
  on each GPU. Then two clips or images run at the same time, one on each
  GPU.
- Each GPU then loads its own copy of a recipe. Thus keep system RAM free
  for the frames of each clip that runs. H3 Turbo at 1920×1088 needs
  approximately 10 GB for 16 s and 36 GB for 60 s, and half of that at
  1344×768. A clip that SeedVR2 upscales needs a maximum of 18 GB, which is
  the limit that the host sets.
- The host measures a recipe again on each GPU, because the copy on each
  GPU is its own model. The host never measures a SeedVR2 recipe. SeedVR2
  releases its models after each job, thus the host plans it from its file
  sizes.

**Shape and steps.**

- When the call asks for a shape (for example 16:9), the host keeps the
  area of the recipe and adjusts the size to the step of its template.
- If you ask the agent for a number of steps, the agent sends that number
  for that clip. The steps of a recipe itself are **Steps** in its block in
  Models, Image models.
- A host from before this function refuses such a clip as invalid. Thus
  update the host each time you update `lyricad`.

#### The Wan 2.2 14B starters

- The 14B starters use the 4-step LoRAs of lightx2v from its
  Wan2.2-Distill-Loras repository (T2V 1217, I2V 1022). These LoRAs move
  and follow camera directions much better than the first LoRAs.
- A recipe from before this change keeps its first LoRAs. The `swap` change
  of the host moves it to the new LoRAs.
- On a 3090, a 5-second 1280×720 clip takes approximately 4½ minutes. More
  steps or a different shift change little.
- With 32 GB of system memory, the system sometimes stopped a 14B Q5 clip
  because memory was not sufficient (approximately one in six). Give the
  machine more memory if you can.

#### Licences and gates

- **Wan 2.2** is Apache 2.0.
- **LTX-2.5.** Its repository is gated. The install needs a Hugging Face
  token from an account that accepted the LTX-2.x Community License (free
  below $10M of revenue each year). The host checks its files against the
  checksums of the hub at the download, because no checksum is pinned.
- **MiniMax H3.** Its licence prohibits these things in the US, the EU, the
  UK and South Korea: to use, host or run the model, and to use its output.
  Before you install it, find where the host and its users are.

The ComfyUI image got a new node that saves video. Thus the next Update or
`host/install.sh` builds the image again.

#### SCAIL-2

ComfyUI hosts also list a **SCAIL-2** starter (approximately 28 GB of
files). It moves the subject of an image as the person in a driving clip
moves.

- The `image` tool uses it from the **Videos** list, as it uses any video
  recipe. It needs an image and a driving clip.
- The driving clip is an MP4 of a maximum of 1 GiB. The maximum is 64 MB
  until the host has run Update… since 2026-11-23.
- On a 3090, a 5 s clip at 1280×704 took 9 to 14 minutes, with 21 GB of
  VRAM and almost 30 GB of system memory. Thus give the machine more memory
  than the card has.
- Its weights are MIT. It finds people with SAM 3.1, which uses the SAM
  License of Meta. That licence permits commercial use. It requires an
  acknowledgement in publications, lawful use (privacy law included) and
  obedience to trade controls.
- Its node that reads frames is one more addition to the ComfyUI image.
  Thus the next Update builds the image again.

#### More H3 starters

**MiniMax H3 Turbo w6a8.** This starter is for a 24 GB card. It is
H3 Turbo with the w6a8 model of Comfy-Org (approximately 15 GiB) and the
4-step 768p LoRA of lightx2v. It runs at 1344×768.

**Community models.** Two community H3 models are also starters. Each has
an int8 size for large cards and a 24 GB size (Cobijada w4a8, Singularity
w6a8).

- **Cobijada H3 Hybrid** is a merge of the two checkpoints of H3
  (uncensored). It uses the LoRA of Turbo. As int8, it chains clips to a
  maximum of 60 s.
- **Singularity H3 v2** is the most used fine-tune. It is ref2va only. It
  runs on its own template at 6 steps, with its speed LoRA at 0.7. It makes
  clips from text or animates an image. As int8, it chains to 60 s as Turbo
  does.
- The 24 GB file of Singularity is the w6a8 r2 of WAS (16 GB). On a 3090,
  it runs as fast as the w4a8 (approximately 155 s for a 5 s clip) and
  stays nearer to the int8.

**Realism twins.** Each community model has a **Realism** twin. The twin
also fetches the Realism People LoRA of fal (0.12 GiB). This LoRA gives
faces, skin and gestures that stay good in close-up.

- The strength is 0.7, or 0.5 on Singularity. This is below the value 1 of
  the card, which smeared faces in our tests.
- The host starts the prompts of a twin with the trigger word of the LoRA,
  r34l1sm.

**Limits of the 24 GB starters.** The w6a8 and w4a8 video starters make one
clip of a maximum of 5 s and do not extend it. On a 24 GB card with 30 GB
of RAM, a chained clip used all the memory. For longer videos, use the int8
starters on a large card.

- A recipe that you installed from one of them before 2026-11-15 gets that
  5 s limit only after **Reset to starter settings…**.
- Until then, an installed Singularity recipe also keeps 4 steps, not 6.
- A recipe from the old Singularity w4a8 starter still runs. But Reset to
  starter settings refuses it, because that starter is gone. Install the
  w6a8 starter.

**Licences.** The repositories of the community models say Apache 2.0. But
the models are derivatives of H3 and use the licence of H3.

**H3 LoRA files.**

- The host now counts each H3 LoRA file as an H3 file, also when its name
  does not say so. Examples are the Realism People of fal and the H3 Flex
  of Pika. Thus
  you can add it to an H3 recipe or ask for it for one clip.
- Since 2026-11-15, the host counts a w6a8 H3 file (the Turbo w6a8 of
  Comfy-Org, the w6a8_r2 of Singularity) as H3, not as P-H3-Image. Update
  the host to get this.

#### MiniMax H3 VFX Edit

ComfyUI hosts also list **MiniMax H3 VFX Edit** (approximately 42 GB of
files). The text encoder and the VAEs are those of H3 Turbo. Thus, with
Turbo installed, it fetches approximately 24 GB.

- Put it in the **Videos** list too.
- The `image` tool gets a clip and an instruction ("make it night"). It
  changes the clip and keeps its motion, timing, camera and sound, for a
  maximum of 15 s of the clip.
- The clip is an MP4 of a maximum of 1 GiB. The maximum is 64 MB until the
  host has run Update… since 2026-11-23.
- The starter is the ref2va checkpoint of H3 with a 4-step turbo LoRA and
  the community VFX Edit LoRA. It is an experimental research release with
  the licence of H3, thus the same places are excluded.
- It goes onto a 96 GB card.
- Its node that reads clips is new in the ComfyUI image. Update the host
  before you install it (the Update menu, or `git pull &&
  host/install.sh`).

## More than one host

To add a second host, do the same install with a different name, and a
second pairing. Then these rules apply.

**The sequence of the lists.**

- `lyricad` tries the list of a task in sequence. The first model whose
  host is up and not paused answers.
- Put the same model on two hosts, one after the other. `lyricad` then
  skips a host that is off, paused, in a restart or busy in less than 30
  seconds.
- The group suggestions of Lyrica ([docs/models.md](../models.md)) find the
  same file on two hosts by its checksum. Clean up finds the same model on
  a different endpoint by name.

**Shared or personal.** This setting is for each host. A host that all
users use is shared. A host that only one user can connect to is personal,
and no other user sees its addresses or its models.

**Hub token.** One hub token that is saved in Lyrica is sufficient for the
downloads on all hosts.

**Two or more Lyrica servers.** You can pair a host with two or more Lyrica
servers at the same time. Each server has its own code. The dashboard lists
the servers and can revoke each one.

- Each paired server has the same rights. It gets the same models, recipes
  and GPUs. It can load, pin, pause, change settings, delete downloads and
  update the host.
- Only the dashboard makes codes and revokes other servers.
- The jobs of all servers share one queue on the same GPUs. Thus one busy
  server makes the others slow. A pause from one server pauses the host for
  all.
- **Update** moves the host to the release of the server that asks. Thus
  keep the servers on the same release.
- Each Lyrica server keeps its own lists, its own users and its own shared
  or personal setting. No server gets the threads of a different server.
  The Usage section of the dashboard counts all servers together.

## Operating a host

### Pause

Select **Pause** on the dashboard, or call `…/hosts/<endpoint id>/pause`
from Lyrica. The host then does these steps:

1. It refuses new work.
2. It completes the current job.
3. It unloads all models.
4. It stops vLLM and ComfyUI.
5. It restarts the speech server if that server used a GPU.

Thus no data of the host stays in VRAM while you use the GPU for a
different task. Resume loads the pinned models again. Pause stays in effect
after a restart. During the pause, Lyrica uses the next model in each list.

### Logs

- Run `docker compose logs host-api` in `host/`. The logs contain event
  names, IDs and counts. They never contain a pairing code or a prompt.
- The model servers log nothing. Thus `docker logs` fails on them.
- To find what holds the GPU, run `nvidia-smi
  --query-compute-apps=pid,process_name,used_memory --format=csv`.

**A llama.cpp server that stops during a load.** The error is "exited with
code 1". `host-api` logs `load died`. The log has two values for each
GPU of the server. The first is the memory in use after the server was
gone. The second is the memory that the plan gave to the server there.

If memory is in use that no loaded model of the host (Models, on the
dashboard) accounts for, a different process holds it. An example is a
server that the llama.cpp router lost. `docker restart
lyrica-host-llamacpp-1` releases the memory.

### Upgrade

**Update…** is in the ⋯ menu of the host on Models. For a shared host, only
an administrator can use it. After you confirm in a dialog, it moves the
host to the tagged release or the latest merge that Lyrica runs. The
details are in [host/README.md](../../host/README.md#updates).

**Conditions.** Update… operates when these three conditions are true:

- Lyrica runs a release from its updater (Administration → Updates).
- The host has the updater.
- The host runs a different commit.

If not, the menu item is disabled, and its tooltip tells you which
condition is not satisfied. A latest merge also needs an updater from
2026-11-08 or later. On an older updater, run `git pull &&
host/install.sh` one more time.

**In a terminal.** Run `sudo lyrica-host-update --tag update/<name>` or
`--commit <whole commit on main>`. A latest merge shows as the version
`main-<commit>`.

**Sequence.** The state word of the card follows the steps: Fetching,
Draining, Building, and Rolling back if the update goes back.

1. The host pauses. Jobs that run are completed first.
2. The updater installs the release into a tree that root owns,
   `/opt/lyrica-host/<commit>`.
3. If `host-api` does not report the new commit in less than 5 minutes, the
   updater goes back to the old release.

A host that was paused before the update stays paused.

**The ComfyUI build.** When the update builds the ComfyUI image again, it
monitors the download of each custom node. A download stops after 2 minutes
below 10 KB/s and tries again, for a total of 3 tries. Thus a stalled download makes the build
fail, and the Update does not hang.

**The release tree.**

- From the first update, the host runs from that tree. Its settings are in
  `/opt/lyrica-host/<commit>/host/.env`, and the updater moves them to each
  new tree.
- The updater keeps only the tree that runs and the tree that it replaced.
- Your checkout is no longer the code that runs, and Updates do not change
  it. Thus it stays on the commit that you first installed.
- The folder that runs is the folder in
  `/var/lib/lyrica-host-update/current`.
- To change a setting, run `sudo ./install.sh` in that folder.

**install.sh from the checkout.** If you run `install.sh` from the
checkout, it installs the commit of the checkout and its `.env` again.

- Thus run `git pull` first. Copy each setting that changed since the
  install, such as a models folder that you moved from Lyrica.
- `git pull` moves the checkout to the newest commit on `main`. This commit
  can be ahead of the release of Lyrica.

In the two cases, the `data` volume keeps the key of the host. Thus the
pairing stays.

**Old images.** Each install or Update then removes the Docker images that
this stack ran before and no longer runs.

- It removes only its own images. It never does a prune.
- A rollback builds or pulls its own images again.
- The build cache of Docker stays. Release it yourself. On a machine where
  other users use Docker, never use a global prune.

### Move to another models folder

Use one of these procedures:

- In Lyrica, select **Edit** on the card of the host in Models → Hosts and
  endpoints. Set **Models folder** and select Save.
- On the host, run `sudo lyrica-host-update --models <folder>`.
- On any host, run `host/install.sh --models <folder>`.

The updater pauses the host, and jobs that run are completed first. It
installs the same commit again with the new folder. If `host-api` does not
answer on the new folder in less than 5 minutes, the updater goes back to
the old folder. No files move. Models that are not in the new folder go out
of the lists.

**Refused folders.** The updater refuses these folders:

- a folder that is not there
- a system folder (all of `/var/lib` included)
- a folder that contains the files of the host itself
- a folder that a different user can change

For the last rule, the folder and each folder above it must belong to root
or to the owner of the current folder. The group and others must have no
write permission. A sticky folder such as `/tmp` above it is permitted.
A `lyrica/` subfolder must be a folder, not a link and not a file.

**Old updaters.** An updater from before this function cannot move the
folder. An update never replaces the updater. Thus run `host/install.sh`
one more time. Until then, the tooltip of the card shows "Run install.sh on
the host again".

**NixOS.** Also set the `modelsDir` of the module to the new folder at the
next rebuild. The module only creates the folder, thus nothing fails
before that.

The details are in
[host/README.md](../../host/README.md#the-models-folder).

### Hosts installed before the updater

These hosts need `git pull && host/install.sh` one more time. This run does
these things:

- It installs the updater. It prints a deploy key that you add only while
  the repository is not public.
- It installs the `host-api` image that opens from the Dashboard link of
  Lyrica.
- That image finds the vision projector and the MTP file of a model.
- That image waits until the memory of a model is released before it loads
  the next model.

A host from before the image server got its `/triton` scratch space also
needs this run. Without it, image jobs fail with an `ImportError` (found on
NVIDIA).

### On NixOS

Since 2026-11-08, the module declares the updater. Thus **Update…**
operates as described above.

**A host from before that date.** Do these steps:

1. Go to the folder of your system configuration. Never do this step in the
   Lyrica checkout.
2. Run `nix flake update <input>`. `<input>` is the name that your flake
   gives to the Lyrica input. `nix flake metadata` lists the inputs.
3. Run `sudo nixos-rebuild switch --flake .#<machine>`.
4. Run `git pull && host/install.sh` one time in the `checkout` folder of
   the host.

Until then, Update… is disabled. Its tooltip shows "Set
services.lyrica-host.updates.enable and rebuild, or update with git pull
and install.sh in the host's folder."

- The updater itself comes from the Nix store. It changes only with a
  rebuild, never with an update.
- `git pull && host/install.sh` in the checkout still operates at all
  times.
- A Lyrica deployment that is built from the flake (`services.lyrica`) also
  needs a rebuild to a flake from 2026-11-08 or later. Earlier NixOS starts
  recorded a shortened commit. Then Update… on each host reports that
  Lyrica does not run a release from the updater.

### Restarting host-api alone

A second run of `install.sh` can restart `host-api` and keep llama.cpp in
operation. When `host-api` starts, it unloads the models that llama.cpp
still holds. Then it loads the pinned models again.

If llama.cpp did not answer at that time, the host can refuse a model as
too large. `docker restart lyrica-host-llamacpp-1` corrects this.

### After a firewall reload

After a firewall reload that flushes `INPUT`, run `sudo systemctl restart
lyrica-host-egress`. When you are not sure about the network layout, run
`host/test/stack/network.sh`. It checks the layout on the stack that runs.

### Revoke and unpair

- **Revoke.** Revoke a Lyrica server on the dashboard. The server must then
  pair again.
- **Unpair.** In Lyrica, remove the endpoint (`DELETE …/endpoints/<endpoint
  id>`). Lyrica also asks the host to forget the server, unless a different
  endpoint on that Lyrica server still uses the host.
- **A failed unpair.** The host can be unavailable at that time, or it can
  run a release from before hosts were able to unpair a server. Lyrica then
  tells you. The host keeps the server in its list until you revoke it on
  the dashboard.

### Deleting a file

`DELETE /host/v1/files?path=<path>` removes only a file that the host
itself downloaded and that did not change since. The host never changes
other files in the models folder. The Delete of the dashboard is for image
recipes.

### Tear down

1. Run `docker compose down -v` in `host/`. This removes the stack and its
   volumes. The volumes include the key of the host, thus a new pairing is
   necessary later.
2. Run `sudo systemctl disable --now lyrica-host-egress
   lyrica-host-lan.timer`.
3. Run `sudo host/egress.sh remove`. This removes the rules.

The models folder stays. The updater, its key and its folders also stay.
`host/install.sh --uninstall` ([Uninstall](#uninstall)) removes all items.

## Uninstall

1. In Lyrica, remove the host in Models, Hosts and endpoints.
2. On the host machine, run this command from the checkout:

   ```sh
   host/install.sh --uninstall
   ```

The script tells you what it removes and asks for your approval. It removes
these items:

- **The stack.** The containers, the volumes and the network of the stack,
  with the key of the host. Thus each paired Lyrica loses the host.
- **The images.** The script removes the images of the stack by ID or name,
  without `--force`. An image that a different container uses stays. The
  script does no prune. Thus the images of other programs and the build
  cache of Docker stay. On a shared machine, do not remove the build cache.
- **System files.** The egress rules, `/usr/local/sbin/lyrica-host-update`,
  `/etc/lyrica-host` (with a deploy key, if one was made),
  `/var/lib/lyrica-host-update` and the release trees in
  `/opt/lyrica-host`.
- **Units.** On Debian or Ubuntu, the egress units and the updater units.
  On NixOS, the module owns the units and the updater.

**Downloads.** The script asks before it deletes the `lyrica/` downloads in
the models folder. Your own model files adjacent to them stay.
`--delete-downloads` deletes the downloads and does not ask. `--yes` skips
the questions and keeps the downloads.

**After the script.**

- On NixOS, also remove `services.lyrica-host` (with `gpuUnlock` or
  `cmpUnlock`) from the configuration and rebuild.
- On Debian or Ubuntu, gpu-unlock stays until `host/gpu-unlock.sh --remove`
  and a restart of the machine. The CMP unlock stays until
  `host/cmp-unlock.sh --remove` and a restart.
- The checkout stays. Delete it when you no longer need it.
- If you added a deploy key, also remove it from the repository on GitHub.

## Checklist for the first host on your GPU machine

The model host brief lists the same steps in more detail ("Try it on the
workstation"). Record the problems that you find for each item.

1. **Install.** `host/install.sh` stops with the dashboard address and the
   fingerprint, and its own egress check passed. Then run
   `host/test/stack/network.sh`.
2. **Dashboard.** Set the dashboard password and open the dashboard from a
   different machine.
3. **Pairing.** Pair from Lyrica with Add model host. The fingerprints
   agree. The dashboard lists the server.
4. **A GGUF model.** Put a GGUF in the models folder and select Scan. Put
   the model in the local chat list and chat with it from a private thread.
   Check the context length, that the model unloads when idle, and the VRAM
   that the host measured after its first load.
5. **Speech.** Download the Kokoro and Whisper starters and pin them. Then
   dictate and use Read aloud in a thread.
6. **A vLLM model.** Use a safetensors folder with a memory share. The host
   must refuse a context that is too long for the share when you save it.
7. **Pause.** Pause the host while a different program uses the GPU.
   `nvidia-smi` shows no process of the host. Then Resume loads the pinned
   models again.
8. **Downloads.** Download a gated repository with a token, and one file
   from a link.
9. **Images.** Install the Z-Image Turbo starter recipe (Image models,
   **Download image model**, which opens on Starter recipes). Missing parts
   download after you confirm. Make an image, edit it and upscale it. Then
   install Krea 2 Turbo and make an image adjacent to a chat model that is
   not pinned. The chat model unloads first and loads again on the next
   chat. Edit an image with Qwen-Image 2.1 Turbo, then do a masked edit.
   Only the masked part must change. Templates that no real job used yet
   can need corrections to node names or input names in `host/workflows/`.
10. **Recall.** Download the Qwen3 Embedding 0.6B starter. Put it in the
    Embeddings row of Models, Tasks for the two columns. In a thread, ask
    about a subject that an earlier conversation gave in different words.
    Recall must find it. As an option, add a Qwen3 Reranker starter to the
    Reranking row. Make sure that Status, Memory shows "reranked by" that
    model.
11. **gpu-unlock.** This item is optional, for a GeForce RTX 20, 30 or 40
    card. Turn on gpu-unlock
    ([Full-rate tensor math](#full-rate-tensor-math)) and restart the
    machine. Make sure that the kernel log shows `unlocked`. Measure the
    time of the same prompt and the same image before and after. Make sure
    that the unlock stays after a suspend and resume.

Report the failures, with the `host-api` log lines, in the Operator docs
thread.
