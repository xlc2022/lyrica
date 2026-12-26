# Install the model host software

Check the GPU driver, Docker runtime, storage and network on the GPU
machine. For NixOS, enable the [host module](../../host/README.md#on-nixos)
before running the installer. See [GPU-specific configuration](host-gpus.md)
for AMD and CMP hardware.

## Requirements

### Operating system and driver

Use Debian, Ubuntu or NixOS with the NVIDIA driver or `amdgpu`. ROCm
requires `/dev/kfd`. On NixOS, switching from nouveau to the NVIDIA
driver can cause the first rebuild to exit with code 4. Reboot to load
the driver, then repeat the rebuild.

- **NVIDIA driver version.** Use driver 580 or later for all engines.
  ComfyUI, vLLM, Headless Koharu and Project Maya need it. vLLM also runs
  on a data-center card from driver 570. On a driver from 525 to 579, chat
  in GGUF files, whisper.cpp and voices run, but Qwen3-TTS on a Blackwell
  card does not. Below 570, and below 575 for Strata on a CMP 100-210,
  `install.sh` gives the containers the CUDA
  library of the driver through CDI, which needs Docker 28 or later
  (host/README.md).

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
  read-only and downloads only into `lyrica/`. If you delete a model from
  Lyrica, the updater deletes its files there as root.
- **Folders that you cannot use.** The script refuses a system folder, a
  folder that holds one (such as `/nix` or `/var`), and `/home`, `/srv`,
  `/opt`, `/mnt` or `/media` itself. Use a subfolder such as
  `/srv/models`.
- **A different folder later.** Refer to
  [Operating a host](host-operations.md).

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

### Extra models folders

A host can read models from up to 8 extra folders, for example on other
drives. Downloads go to the folder with the most free space, unless you
select a different **Folder**.

1. Give each folder a name. A name has 1 to 32 characters from `a-z`,
   `0-9`, `-` and `_`. The name `main` is taken by the models folder.
2. On Debian, add one `--models-extra NAME=DIR` for each folder:

   ```sh
   host/install.sh --models /srv/models --models-extra nvme2=/mnt/nvme2/models
   ```

3. On NixOS, set `services.lyrica-host.extraModelsDirs` and rebuild:

   ```nix
   services.lyrica-host.extraModelsDirs = [
     { name = "nvme2"; path = "/mnt/nvme2/models"; }
   ];
   ```

4. Check that the dashboard lists each folder.

Obey these rules:

- A path cannot contain `:`, `$`, `#`, quotes or backslashes.
- Each folder must exist and cannot be inside a different one.
- A given `--models-extra` list replaces the stored list.
  `--models-extra ''` removes all extra folders.
- An existing host must run `install.sh` again (NixOS: rebuild) one time
  before extra folders work.

**A drive that is not mounted.** The script writes a marker file,
`lyrica/.lyrica-folder`, into each new folder. If the marker is missing at
start, the host does not use that folder. Lyrica and the dashboard show
"Models folder NAME not mounted at PATH". Mount the drive and restart the
host. On NixOS, Docker waits for these mounts.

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
- **System RAM.** Each loaded llama.cpp model can cache recent prompts
  in RAM. The host sets `cache-ram` to one eighth of system memory,
  bounded by the 8 GiB default and a 64 GiB maximum. The chat models of
  vLLM share one cache of up to one eighth of system memory, with the same
  maximum.
- **Swap.** Encrypt swap or disable it. The kernel can write prompts and
  images from memory to disk. On NixOS, set `randomEncryption.enable = true`
  on the `swapDevices` entry. On Debian or Ubuntu, configure encrypted
  swap in `/etc/crypttab` with a key from `/dev/urandom`. See
  [host data retention](../../host/README.md#what-a-request-leaves-behind).

## Install

Choose one of the following methods. The installer writes its settings to
`host/.env`. Running it again uses the existing values as defaults.

### Install over SSH

On Debian or Ubuntu, [connect the machine](remote-machines.md) and grant
it to a thread. Ask the agent to install a model host on that machine.
Review the proposed system changes before approving the privileged steps.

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
For AMD, it selects ROCm or Vulkan. Then it asks four questions. Each
question has a default:

| Question | Default |
|---|---|
| The name of the host (lower-case letters, digits and dashes) | `lyrica-<hostname>` |
| The LAN address on which to publish | The detected address, if it is private |
| The models folder | `/srv/models` |
| The engines ([Choose the engines](#choose-the-engines)) | ComfyUI on a new host, or the current engines |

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
5. **Images.** It builds the `host-api` image, downloads or builds the
   image of each engine and starts the stack (`docker compose up -d`).
6. **Egress check.** It makes sure that `host-api` cannot open a connection
   to the internet, by address or by name. If `host-api` can, the script
   stops it.
7. **Password.** It offers to set a dashboard password.
8. **Result.** It prints the dashboard addresses and the **key
   fingerprint** of the host. Keep the fingerprint. After the pairing, you
   compare it with the fingerprint that Lyrica shows.

#### Choose the engines

An engine is a server that runs one kind of model. llama.cpp is always
installed. It runs chat, embedding and reranker models in GGUF files. The
installer shows the other engines with their download and disk sizes:

| Engine | Runs |
|---|---|
| ComfyUI | Images and videos. On a host with only CMP 100-210 cards, stable-diffusion.cpp takes its place. |
| vLLM | Safetensors models, and dictation |
| whisper.cpp | Dictation, on NVIDIA. It is much smaller than vLLM. |
| Kokoro, Qwen3-TTS | Voices |
| Headless Koharu | The translation of text in pictures |
| Project Maya | DeepSeek V4.1, GLM-5.3 and Maya’s GLM-5.3-Flash and Mistral 5 Nano files. The image build takes 20 to 40 minutes the first time. On DeepSeek, the first load also does a 10–30 minute [drafter test](host-library.md#set-up-a-maya-model). Pin the embedding and reranker models you need before you load a Maya model. |
| Strata | Muse Glimmer 1.5 30B with a long context, on a V100 or an unlocked CMP 100-210 with 16 GB. Refer to [Set up Muse Glimmer on Strata](host-library.md#set-up-muse-glimmer-on-strata). |

1. Type the number of an engine to add it or remove it.
2. Press Enter to install the engines with an `x`. On a new host, `d` installs
   llama.cpp only, and you choose the others on the dashboard or when you
   pair the host in Lyrica.

An engine that the machine cannot run has no number and shows the reason.

ComfyUI, vLLM, Headless Koharu and Project Maya need an NVIDIA card of
compute capability 7.5 (Turing) or newer. ComfyUI and vLLM also run on AMD
with ROCm. On a host with only V100 or CMP 100-210 cards, llama.cpp,
whisper.cpp, the voices and Strata run.

To change the engines later, refer to
[Install or uninstall an engine](host-operations.md#install-or-uninstall-an-engine).
Updates keep the engines. A host from before 2026-12-25 keeps all the engines
that it had.

On NixOS, you can set `services.lyrica-host.engines` in the configuration.
Then the installer does not ask.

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
| `--models-extra NAME=DIR` | Adds an extra models folder. Repeat it for up to 8 folders. `--models-extra ''` removes them all. Refer to [Extra models folders](#extra-models-folders). |
| `--tailscale NAME` | Also joins the tailnet as the device `NAME`. Asks one time for an auth key. After the device joins, the script removes the key from `.env` and from the environment of the tailscale container. The device sends no client logs to Tailscale (`TS_NO_LOGS_NO_SUPPORT`), thus Tailscale support cannot read them. |
| `--no-lan` | Available through Tailscale only (needs `--tailscale`). |
| `--no-tailscale` | Leaves the tailnet. |
| `--tailscale-ssh`, `--no-tailscale-ssh` | With `--tailscale`: the tailnet device of the host also sends port 22 to the sshd of the machine. Thus you can add a machine that has no Tailscale to Lyrica as a machine at `NAME.<tailnet>.ts.net`. Kept in `.env` (`TS_SSH=1`) until `--no-tailscale-ssh`. The access rules of your tailnet control who can connect to that port 22. For sshd, each such login comes from the Docker bridge address of the container. Thus a `Match Address` rule for private ranges, or fail2ban, sees tailnet logins as local logins. sshd must listen on that bridge. The default, all addresses, does. |
| `--vendor nvidia\|amd`, `--amd-backend rocm\|vulkan`, `--hsa-override VER` | Override the detected values. |
| `--yes` | No questions: defaults and flags. |
| `--cmp-unlock` | On a CMP 100-210, installs the unlock and does not ask (`--yes` alone skips the unlock). |
| `--engines LIST` | The engines besides llama.cpp, with commas between: `comfyui`, `vllm`, `whispercpp`, `kokoro`, `qwen-tts`, `koharu`, `maya`, `strata`. `--engines ''` is none. Refer to [Choose the engines](#choose-the-engines). |
| `--no-gpu-p2p`, `--gpu-p2p` | Turns off direct copies between GPUs for a model that is split across them (vLLM). Use it on a board where the copies hang, such as a board whose IOMMU translates (`dmesg` shows "Default domain type: Translated"). It is slower. The kernel option `iommu=pt` frequently repairs P2P and is the better solution. Kept in `.env` (`NCCL_P2P_DISABLE=1`) until `--gpu-p2p`. Refer to host/README.md, GPU P2P. |
| `--no-start` | Writes `.env` only. |
| `--no-gpu` | `host-api` only, no model servers. CI uses this. Updates keep it. |

After the installer finishes, [open the dashboard and pair the host](model-hosts.md#the-dashboard).
For GPU placement and memory allocation, see [Model serving settings](host-serving.md).
