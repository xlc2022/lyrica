# Lyrica model host

Turns a Linux GPU machine (NVIDIA or AMD) into a model host for Lyrica: a
Docker Compose stack that Lyrica reaches over mutual TLS after pairing.

- [PAIRING.md](PAIRING.md): how Lyrica and a host come to trust each other.
- [API.md](API.md): what Lyrica can call.

## Install

The machine needs:
- Debian or Ubuntu (other Linux distributions should work), with iptables,
  or NixOS (see "On NixOS" below);
- the GPU driver;
- Docker with the compose plugin, and its iptables firewall backend (the
  default). Podman isn't supported;
- the container runtime's GPU support. For NVIDIA, that's
  `nvidia-container-toolkit`.

```sh
git clone https://github.com/xlc2022/lyrica && cd lyrica
host/install.sh
```

`install.sh` does the following:
- checks the GPU, the driver and the container runtime's GPU support;
- asks for the host's name, the LAN address and the models folder;
- writes `host/.env`;
- builds and starts the stack, then removes the images its containers ran
  before and no longer run (only this stack's, so an update leaves no old
  images behind; a rollback builds or pulls its own again);
- offers to set a dashboard password.

To change a setting, run it again. To upgrade, press **Update** in Lyrica's
Models page (see Updates below), or `git pull && host/install.sh`.
Options: `host/install.sh --help`.

### Updates

The harness updates a host to match its own build: a tagged release, or the
latest merge (a commit on `main` with no tag). On systemd machines,
`install.sh` installs the updater: a copy of `update.sh` at
`/usr/local/sbin/lyrica-host-update` (an update never replaces it) and
`lyrica-host-update.path`, which runs it as root when host-api writes a
request into `/var/lib/lyrica-host-update/inbox/`. On NixOS the module
declares the same updater from the Nix store, with a fixed PATH, and its
units (On NixOS below); `install.sh` sees the path unit and does the rest.
host-api keeps no route
out: the updater fetches `main` and the `update/*` tags into its own
repository there. While the repository is public it fetches over HTTPS
with no key: `install.sh` checks with `git ls-remote` without credentials.
Otherwise it uses SSH with a read-only deploy key,
`/etc/lyrica-host/deploy-key`, which `install.sh` makes and prints the
first time: add it to the repository as a deploy key. `LYRICA_REPO` sets
another repository URL, an `ssh` one getting the key. Running `install.sh`
again moves an existing updater between the two. Then the updater refuses a tag that isn't annotated or isn't on
`main`, a tag that doesn't point at the commit Lyrica named with it, and a
commit that isn't on `main` (a commit alone, the latest merge, is labelled
`main` and installed as version `main-<commit>`); pauses the host (running jobs finish, up to 10 minutes, or nothing
changes); unpacks the release from its own repository into a root-owned
tree, `/opt/lyrica-host/<commit>`; carries `.env` over from the installed
folder; runs that tree's `install.sh --yes`; and waits up to 5 minutes for
host-api to answer with the new commit. If it doesn't, it installs the
commit before from its own tree the same way. Root never runs code from your
checkout, only reads its `.env`, whose settings (the models folder, the
addresses) it trusts as you chose them at install. Only the running tree and the one it replaced are kept, and the running
one is the installed folder from then on: change a setting by running
`sudo ./install.sh` there (the tree is root's; it keeps the release `.env`
records), or `git pull && host/install.sh` in your checkout to go
back to it. The host resumes unless it was paused before. Its progress is in
`/var/lib/lyrica-host-update/status/state.json` and the host's status; by
hand: `sudo lyrica-host-update --tag update/<name>`, or `--commit <sha>`.
A run stopped partway (`systemctl stop`, a kill) records `failed` with
`stopped` and resumes the host. host-api refuses requests while the file
shows a step, so a step left by a run that died outright (a reboot) is
cleared by the next run of the updater or of `install.sh` by hand, when no
update holds the updater's lock.

### On NixOS

NixOS can't have packages or units installed by a script, so the flake's
`model-host` module declares what `install.sh` needs: Docker (iptables
backend), the GPU driver, `iptables`, `git`, `curl` and `jq`, the models
folder, `lyrica-host-egress.service`, `lyrica-host-lan.service` and
`.timer`, and the updater (Updates above):
`lyrica-host-update` from the store with a fixed PATH that holds every
command `update.sh` and `install.sh` run (`host/test/updater-path.test.ts`
checks it), `lyrica-host-update.service` and `.path`, and the updater's
folders. `services.lyrica-host.updates.enable = false` leaves the updater
out. Add it to the machine's flake
configuration, beside `services.lyrica` if Lyrica runs there too:

```nix
inputs.lyrica.url = "github:xlc2022/lyrica";
# in nixosSystem's modules:
lyrica.nixosModules.model-host
{
  services.lyrica-host.enable = true;
  services.lyrica-host.gpu = "nvidia";      # or "amd", or "none"
  services.lyrica-host.checkout = "/srv/lyrica-host"; # where you clone the repo
  services.lyrica-host.modelsDir = "/srv/models";     # the default; created if missing
  nixpkgs.config.allowUnfree = true;        # NVIDIA's driver is unfree
  users.users.you.extraGroups = [ "docker" ]; # the user who runs install.sh
}
```

Then `sudo nixos-rebuild switch --flake .#<machine>` from your system
configuration's folder, clone the repo to `checkout` (never `/opt/lyrica`,
which is lyricad's), and run `host/install.sh` from it as on Debian, giving
it the same models folder as `modelsDir` (the module creates it and its
`lyrica/` subfolder). Keep the two folders apart: the Lyrica checkout has a
`flake.nix` of its own, which is not a system configuration, so never run
`nixos-rebuild` or `nix flake update` from it. With `gpu = "nvidia"`, the driver
uses NVIDIA's open kernel modules (Turing or newer; set
`hardware.nvidia.open = false` for older cards; `cmpUnlock` does) and Docker reaches the GPUs
through the container toolkit's CDI devices: `install.sh` sees the CDI spec
and adds `compose.cdi.yaml`. With `gpu = "amd"`, `amdgpu` loads at boot;
ROCm and Vulkan come inside the images. In a VM, pass the whole GPU through
(on Proxmox, a PCI device with All Functions and PCI-Express on a q35
machine). Upgrading is **Update** in Lyrica's Models page, as on Debian, or
`git pull && host/install.sh` in the checkout. After the first update the
host runs from `/opt/lyrica-host/<commit>`, and the egress unit runs that
tree's `egress.sh` (it reads `/var/lib/lyrica-host-update/current`, and
falls back to `checkout`). The updater itself changes only with a
`nixos-rebuild`, never with an update. A host set up before the module
declared the updater needs, in your system configuration's folder (not the
Lyrica checkout), `nix flake update <input>` (the name your flake gives the
Lyrica input; `nix flake metadata` lists them) and `sudo nixos-rebuild
switch --flake .#<machine>`, then one `git pull && host/install.sh` in its
checkout, before **Update** works there; until then it's greyed out and
says so.

### gpu-unlock

Optional, for GeForce RTX 20/30/40 cards: full-rate FP16/BF16 tensor math,
unlocked at boot by [gpu-unlock](https://github.com/Zagitta/gpu-unlock)'s
kernel module. On NixOS, `services.lyrica-host.gpuUnlock.enable = true`
builds the module for the configured kernel, adds NVIDIA's firmware and the
module to the initrd (so it runs before `nvidia`, which loads in stage 2)
and sets `gpu_unlock.targets=all`. On Debian or Ubuntu, `host/gpu-unlock.sh`
builds upstream's DKMS packages and adds the parameter to GRUB;
`--remove` undoes it. `install.sh` and updates never run it. Both pin
the same upstream commit and NVIDIA inputs (`nix/gpu-unlock.nix`); change
them together. See docs/guides/model-hosts.md, "Full-rate tensor math".

### CMP 100-210 unlock

Optional, for a CMP 100-210 (`10de:1df4` or `10de:1d84`): full-rate tensor
cores and PCIe Gen3, applied at every boot by
[cmp100-unlock](https://github.com/mintoriakamoto/CMP100-210xFULLTENSORSxGEN3x1)
and lost at power-off. Its unit runs before Docker, hands the card to
nouveau with signed firmware payloads derived from the stock ones, and
hands it back to `nvidia`. It needs NVIDIA's proprietary kernel modules,
Secure Boot off, and keeps `nouveau` and `nvidia_drm` from loading on their
own, so the CMP can't drive a display. The images check the rate at each
start (above), so nothing else changes. On Debian or Ubuntu,
`host/cmp-unlock.sh` fetches the pinned commit and runs upstream's
`install.sh`, adding a drop-in that starts `nvidia-persistenced` again
after a run it refuses (upstream leaves it stopped); `--remove` undoes it.
`install.sh` offers it on such a host until it is installed (with `--yes`,
only given `--cmp-unlock`); updates never run it. On NixOS,
`services.lyrica-host.cmpUnlock.enable = true` builds the hook for the
configured kernel and the payloads from nixpkgs' firmware (checked against
upstream's hashes), picks the 580 driver (the last for Volta) with the
proprietary modules, and runs the script with the kernel reading firmware
from a copy in `/run` for the run, since the store is read-only. Both pin
the same upstream commit (`nix/cmp-unlock.nix`); change them together.

### SGLang

Optional, for GLM 5.3 Flash NVFP4 on RTX PRO 6000 cards (sm_120), a trial
(`docs/briefs/sglang-glm.md`): `host/install.sh --glm5.3f-sglang` adds
`compose.sglang.yaml`, and `--no-glm5.3f-sglang` takes it out again; `.env` keeps
the choice (`SGLANG=1`), so updates keep it. On a host without an sm_120
card it says so and leaves it out. On NixOS, run it once by hand, as for the
other flags. It runs
[ormandj/sglang-glm53-flash-sm120](https://github.com/ormandj/sglang-glm53-flash-sm120)'s
image (v0.6.1, pinned by digest: SGLang with that author's patches, built
for this one model on these cards) under `vllm/supervisor.py`
(`ENGINE=sglang`), with the flags of its TP2 launcher except `--enable-metrics`
(a `/metrics` page nothing here reads). Its `--enable-cache-report` puts the
prompt's cached tokens in each answer's usage (`prompt_tokens_details`), as
`--enable-prompt-tokens-details` does for vLLM's chat and dictation models. It compiles its
kernels into the `sglang-cache` volume the first time (10 to 20 minutes), and
some into its `/tmp`, a tmpfs that allows running files, since it loads them
from there.
It serves a safetensors model whose `quantization_config.quant_method` is
`modelopt_mixed`; a host without it leaves such a model out of its lists.
Such a model is otherwise a vLLM model: the GPUs that allow vLLM allow it.
It uses tools through GLM's parsers (`glm47` for tool calls, `glm45` for
thinking), as its launcher does; its template gives the thinking levels.
Lyrica and the dashboard name its server "GLM-SGLang".

### GPU P2P

A model split across GPUs (vLLM or SGLang, tensor or pipeline parallel) has
its cards copy to each other directly. Where those copies hang, as on a
desktop board whose IOMMU translates ("Default domain type: Translated" in
`dmesg`; a load then sits at "Init parallel begin"), `host/install.sh
--no-gpu-p2p` turns them off: `.env` keeps `NCCL_P2P_DISABLE=1`, vLLM runs
with `--disable-custom-all-reduce` and SGLang with its PCIe all-reduce off,
and the cards exchange data through host memory, which is slower.
`--gpu-p2p` turns P2P back on. The kernel option `iommu=pt` often lets P2P
work instead.

### Uninstall

`host/install.sh --uninstall` removes the host: the stack's containers,
volumes (the host's key with them, so every pairing ends), network and
images, the egress rules, the updater, its deploy key and the release
trees under `/opt/lyrica-host`, and on Debian or Ubuntu the units. Images
go by ID or name without `--force`, so one another container uses stays,
and nothing is pruned: Docker's build cache and other programs' images are
left alone.
It asks before starting and before deleting the models folder's `lyrica/`
downloads (`--delete-downloads` deletes them, `--yes` keeps them unless
given it); the operator's own model files stay. On NixOS the module owns
the units and the updater: remove `services.lyrica-host` and rebuild.
gpu-unlock and the CMP unlock have their own `--remove`.

### AMD GPUs

ROCm runs llama.cpp, vLLM and images, but only on the GPUs its images are
built for: gfx908, gfx90a, gfx942, gfx1030 (RX 6800/6900), gfx1100–1102 (RX
7000), gfx1150–1151 and gfx1200–1201 (RX 9000). For any other AMD GPU, such as
Vega or a Radeon 780M, `install.sh` picks **Vulkan**. It serves llama.cpp
models only: no vLLM and no images.
- `--amd-backend rocm|vulkan` chooses one yourself. It's kept in `.env` as
  `GPU_BACKEND`; empty it and run `install.sh` again to go back to choosing
  automatically.
- `--hsa-override 11.0.0` runs a GPU on ROCm as a close one it supports: a
  780M (gfx1103) as gfx1100. AMD doesn't support this; it works on some
  machines and not others. It applies to every GPU, so `install.sh` warns
  when a discrete GPU ROCm already supports is there too.
  `--hsa-override none` clears it.
- An integrated GPU has a small BIOS carve-out and can also use shared
  system memory (GTT). Which one a server can use:
  - llama.cpp on Vulkan: both.
  - llama.cpp on ROCm: both on an APU without a discrete GPU (`install.sh`
    turns on unified memory, `compose.apu.yaml`); otherwise the carve-out.
  - vLLM and images: the carve-out only. On ROCm an integrated GPU runs
    llama.cpp only unless you allow more on the dashboard.

  Set what it keeps free on the dashboard to leave the system enough memory.
  Beside a discrete GPU, an integrated one is left out until you include it.

With `--tailscale NAME`, the stack joins your tailnet as a device of its own,
named `NAME`. It asks once for an auth key, which is removed from `.env` and
from the tailscale container's environment once the device has joined. With
`--no-lan` as well, the host is reachable only over Tailscale. Without it,
the host isn't on the tailnet even when the machine is: it doesn't listen on
the machine's own Tailscale address.

With `--tailscale-ssh` as well (kept in `.env` as `TS_SSH=1` until
`--no-tailscale-ssh`), the device also forwards port 22 to the machine's own
sshd (`compose.tailscale-ssh.yaml`, `tailscale/serve-ssh.json`). That is for
a machine with no Tailscale of its own: Lyrica can then add it as a machine
at `NAME.<tailnet>.ts.net`. sshd sees every such login come from the
tailscale container's bridge address, and must listen on the Docker bridge
(the default, all addresses, does).

## The dashboard

- **At the machine:** `http://127.0.0.1:7236`, with no login.
- **From the LAN:** `https://<LAN address>:7236`, with the password. The
  certificate is the host's own: check its fingerprint against the one
  `install.sh` printed.
- **Over Tailscale:** `https://NAME.<tailnet>.ts.net`, with the password and
  Tailscale's certificate.

### API access

The dashboard's **API access** lets the operator's other programs use one
model here through the OpenAI API: pick the model, **Turn on**, and copy the
key, which is shown once. The model then stays loaded. Point a client at
`https://<LAN address>:7237/v1`, trusting the certificate the section
offers (`curl --cacert`, `SSL_CERT_FILE` for Python's OpenAI SDK,
`NODE_EXTRA_CA_CERTS` for Node), or on the tailnet at
`https://NAME.<tailnet>.ts.net/v1`, which needs nothing installed. A host
updated from before it needs its compose files from Update… for port 7237.
Anyone with the key can use that model, so treat it like the password.
Lyrica's chats and the key's requests don't share the prompt cache unless
**Share prompt cache** is ticked (host/API.md, "API access").

The password is set at the machine, either by `install.sh` or on the
dashboard. Until it is set, the dashboard opens only at the machine. Five
wrong tries in 15 minutes from one address, or 20 in all, lock the login
until the window passes. The dashboard refuses requests whose Host or
Origin isn't the host's own; only its page itself opens from a link
elsewhere, such as Lyrica's **Dashboard** link, and what the page then
asks for is same-origin.

The page has Lyrica's look (docs/ux.md), with its fonts served by the host
itself: the host's name, state and facts at the top, with **Pause** or
**Resume** and a ⋯ (Restart…, Sign out), and sections down the left (a
row on a phone): Overview (the GPUs and the host), Text models, Image
models, Downloads, Usage, Lyrica servers, API access and Password. A GPU's servers, the memory it keeps free and Left
out are edited in its drawer (**Edit**); a model's placement and serving
settings in its **Settings** drawer, where **Look up** reads its card.
Under the model list, **Starters** offers models to begin with (the list
in `host/src/text-starters.ts`, which Lyrica's Download text model shows
too), each downloaded at a pinned revision: Qwen3.8 27B (Unsloth's UD-Q4_K_M with its
vision projector, for a 24 GB GPU), Qwen4 35B-A3B Q3 and Q4 (Unsloth's
UD-Q3_K_XL and UD-Q4_K_XL, each in two parts with the projector, about 32 and
37 GB; the second part is the 11.5 GB n-gram table llama.cpp reads from the
file as needed, so Q3 fits a 24 GB GPU and Q4 a 32 GB one), Qwen4 35B-A3B
BF16 (the unquantised weights in three parts with the projector, about 114 GB;
the third part is the n-gram table, 41 GB, so it wants about 71 GiB of GPU
memory, a 96 GB card), Qwen4 35B-A3B Uncensored Q4, Q6 and Q8 (OpenUncensored's
own quants, one file each with the n-gram table inside, plus its projector and
MTP draft: about 38, 54 and 62 GB, wanting 26, 34 and 42 GiB of GPU memory),
Qwen4 35B-A3B Uncensored Q3 (bartowski's Q3_K_L, one file with the n-gram
table and MTP layers inside, plus the projector: about 31 GB, wanting 22 GiB,
so it fits a 24 GB GPU), Qwen4 35B-A3B Uncensored BF16 (bartowski's, in four parts with the projector,
about 114 GB, wanting 71 GiB as Unsloth's BF16 does), GLM 5.3 Flash Q3 (Unsloth's UD-Q3_K_XL in
four parts with its projector, about 149 GB, for two 96 GB GPUs), GLM 5.3
Flash Q4 (UD-Q4_K_XL in six parts, about 201 GB, for two 96 GB GPUs with
a system RAM allowance), GLM 5.3 Flash NVFP4 (ormandj's NVFP4 build in
90 parts, about 178 GB, for two RTX PRO 6000s, listed only where SGLang
runs), DeepSeek V4 Flash (Unsloth's UD-Q4_K_XL in
five parts, about 155 GB, text only, for two 96 GB GPUs), Qwen3.5 9B
(Q4_K_M with its projector), Qwen3.5 4B and 2B (Q4_K_M with their
projectors, for Look at images), Qwen3 Embedding 0.6B (Q8_0), Qwen3 Reranker
0.6B and 4B (Q8_0; the 4B from QuantFactory's conversion), and the voice and
dictation models named in docs/guides/model-hosts.md. Only those the host's
servers run are listed, on a GPU or the CPU, and one too big says so: for
llama.cpp, too big for all the GPUs that allow it together, since it splits
a model over them (SGLang's too, tensor parallel); for the other servers,
too big for every one of them.

## The models folder

The models folder is given at install (`--models`, default `/srv/models`) and
mounted read-only into the containers. It can be a folder another program
also uses, such as LM Studio's. Its `lyrica/` subfolder must be a folder, not
a link. `install.sh` gives it to the download service's user (10001) with
mode 755, so the model servers, which run as other users, can read it. To change it, run `host/install.sh --models /new/path`, or use
**Change** beside the folder on the host's card in Lyrica's Models page.
host-api can't remount containers itself, because it has no access to the
Docker socket, so Change goes through the updater (Updates above), as root:
it refuses a folder that doesn't exist, is or lies in a system folder (`/`,
`/etc`, `/usr`, `/var/lib` and the like), holds or lies in the host's own
files (the installed folder, the updater's, its trees and
`/etc/lyrica-host`), or that someone else could change before it is
mounted: the folder and every folder above it must be owned by root or by
the current models folder's owner, with no group or other write (above
it, a sticky folder such as `/tmp` is fine). That also refuses anything
under a `lyrica/` subfolder. Any other folder is the paired server's to
choose, and the model servers and host-api then read it. Then it pauses the host, installs the running commit
again from its own tree with `install.sh --yes --models <folder>`, and goes
back to the old folder if host-api doesn't answer with the new one within 5
minutes. No files move. By hand: `sudo lyrica-host-update --models <folder>`.
Only an updater installed by a `host/install.sh` run from this release on
takes a folder (an update never replaces the updater). On NixOS the
module's updater takes one too; its `modelsDir` then names the old folder,
which the module only creates if missing, so set it to the new one at the
next rebuild.

## Downloads

Downloads come from Hugging Face, ModelScope, Civitai or an https link, asked for by
Lyrica or on the dashboard. They go into the models folder's `lyrica/`
subfolder, under `lyrica/<source>/<repository>/`.
- Only GGUF, safetensors and ONNX files are downloaded, with the small
  files a model folder needs and a voice model's voices (plain arrays of
  numbers, checked when they arrive). Pickle formats and code are refused.
- Each file arrives under a temporary name and is checked against the
  hub's checksum (SHA-256, or the git hash for small files) before it
  appears. A link without a checksum is kept, marked unverified.
- Links and redirects must go to public addresses: never this machine, the
  LAN or the tailnet. A link must say its size, and a signed link's query
  string is never written down. Links are short (1024 characters), one at
  a time, and Downloads shows each in full while it downloads: a link is a
  way data could leave this machine, so check ones you don't recognise.
- A gated repository's token is used for that download only, and never
  written down. A gated download interrupted by a restart must be started
  again; it resumes from its partial file.
- Free space is checked first, counting downloads already queued, and no
  file grows past its size. A broken connection, a stalled transfer (a
  minute without data, or a connection that falls below a tenth of its own
  best speed over 30 s, as a CDN connection sometimes does) or a busy
  server is tried again from where it stopped, carrying on its checksum
  rather than reading the partial file again, after 5 s, 15 s, 30 s,
  1 and 2 minutes; the count starts over whenever a try got further, and
  the download fails only after five tries in a row get nowhere. While it
  waits it still shows as downloading. Downloads resume after a restart (a
  busy server or a broken connection keeps the partial file), and a failed
  one resumes when the same file is downloaded again while the failed one
  is still listed. They can be cancelled,
  which deletes the partial file. Clearing a failed download deletes its
  partial file too, and on start fetch deletes any partial file no listed
  download can resume. A sharded model appears once all its
  shards are here.
- **Uploads**: a GGUF or safetensors file from the user's computer comes
  through Lyrica in pieces of at most 64 MiB to `lyrica/upload/<name>`,
  written by fetch like a download, and is listed with the downloads. It
  waits for its next piece across restarts until it is whole or cancelled,
  then is checked like a download and recorded, unverified (API.md,
  "Uploads").
- The **download record** (`GET /host/v1/files`) lists each file downloaded,
  with its size and checksum. `DELETE /host/v1/files` removes only a file in
  it, inside `lyrica/` with no symlink on the way, unchanged since it was
  downloaded. A loaded model is unloaded first. Nothing else is ever
  deleted. (The dashboard's Delete is for image recipes.)

## Image models

Images are made by ComfyUI, from **recipes**: a diffusion model (or a
checkpoint), its text encoders and VAE, any LoRAs, and default settings.
Lyrica asks for an image by recipe, never by file or workflow; host-api
fills the recipe's template in `workflows/` (one per architecture; a
`-continue` file chains a video template's clips, and `seedvr2-clip.json`
upscales whole clips with SeedVR2). Recipes
live in `recipes.json`; the optional `useFor` tag is `fast`, `quality` or
`both`, with older recipes reading as both. Models → Image models saves it
per host, and Lyrica's router filters create tiers by it.
- **Custom workflows** (`<data>/workflows/custom-<id>.json`, with
  `custom-<id>.revisions.json` holding up to 50 earlier versions) are
  templates the host's manager added: an import of ComfyUI's Export (API)
  file, or one model's own revision of a built-in template (made on its
  first save through `recipes/<id>/workflow`, with the built-in as its
  base; a copy made by Save as new workflow the same). Import turns saves into the
  websocket outputs, standard loaders into the recipe's parts (anything
  else loads its own files) and matches file names to this host's files;
  every save is checked (API.md, "Custom workflows"). ComfyUI's node list is
  read each time it starts, before its first job, and kept in
  `<data>/comfy-nodes.json`. A custom workflow's job is checked against it
  again and refused without it, so a workflow saved before the list was
  known can't keep a node that writes files. A
  workflow using a node not on it does nothing until a ComfyUI image
  update brings the node, which is added to `comfyui/Dockerfile` at a
  reviewed commit like the others.
- **Starters** (`recipes/`) are known-good recipes, with each part's
  checksum. Install downloads only the parts that aren't here. Each names
  its `family`, and a variant of another model `variantOf` and `variant`,
  so Lyrica groups them and folds variants into one row.
  A starter can be for one way of making images only: Krea 2 Turbo Q5
  (GGUFs, about 13.4 GB, for 16 GB cards) is listed only on hosts using
  stable-diffusion.cpp. A host using stable-diffusion.cpp lists no
  starter whose template it can't run (edits, Qwen-Image 2.1, SeedVR2).
  Qwen-Image 2.1 comes in bf16 throughout (ComfyUI hosts only): the base
  model (25 steps of euler/simple at CFG 3 with a negative prompt, APG at
  eta 1, norm threshold 10 and momentum 0.3, then FreSca at 1, 2 and 8,
  as stablediffusion.fr's Qwen-Image 2.1 guide and the 2.1 Fix LoRA's
  workflow run it; 2048×2048; tagged `quality`), Max Realism (the same
  model at 25 steps of res_2s on beta at CFG 3 with the negative prompt
  and no APG or FreSca, as the civitaxian Qwen 2.1 workflow samples it;
  tagged `quality`; about twice the base's time) and Turbo with the bf16
  Qwen3-VL 8B encoder, a variant of the Turbo starter with the int8 one.
  Every 2.1 starter decodes with madebyollin's texture-fix VAE, a
  finetune of the stock decoder that ComfyUI's Qwen-Image 2.1 tutorial
  names for the stock one's fine checkerboard; it decodes the same
  latents, so it changes only fine texture.
  Each is about 30.2 GiB (13.3 GiB model, 16.3 GiB encoder, 0.6 GiB VAE);
  the second adds only its 13.3 GiB model. The largest stage is the
  encoder, about 17 GiB, so they fit a 24 GB card. The `qwen-image-2.1`
  template samples on a recipe's `sigmas` when it has them (Turbo) and on
  `steps` and `scheduler` otherwise (the base model). A recipe can put
  ComfyUI's APG and FreSca on the model path (`apg` and `fresca`,
  API.md), and can swap its VAE for another of the same architecture
  (`swap`, API.md).
  The video starters (Wan 2.2 TI2V 5B, T2V 14B and I2V 14B, LTX-2.5
  Distilled, MiniMax H3 Turbo) are for ComfyUI hosts only. Wan 2.2 is
  Apache 2.0. LTX-2.5's repository is gated: installing it needs a
  Hugging Face token whose account accepted its licence, the LTX-2.x
  Community License (free under $10M yearly revenue). The hub hides a
  gated repository's checksums, so that starter has none pinned: the host
  checks each file against the hub's checksum when it downloads it with the
  token. MiniMax H3's licence
  forbids using, hosting or running it, or using what it makes, in the US,
  the EU, the UK and South Korea; the operator checks where the host and
  its users are before installing it. H3 and LTX-2.5 fit a 96 GB card;
  Wan 2.2 fits a 24 GB one. SCAIL-2 (ComfyUI hosts only, about 28 GB of
  files) moves an image's subject as the person in a driving clip moves:
  on a 3090 a 5 s clip at 1280×704 took about 14 minutes at 21 GB. Its
  weights are MIT; it finds people with SAM 3.1, under Meta's SAM License,
  which allows commercial use but asks that publications acknowledge SAM,
  that use follows the law (privacy law included) and trade controls, and
  that SAM isn't reverse engineered. MiniMax H3 VFX Edit (ComfyUI hosts
  only, about 42 GB, of which the text encoder and VAEs are H3 Turbo's)
  edits a clip as an instruction says: H3's ref2va checkpoint, its 4-step
  turbo LoRA and the community VFX Edit LoRA (Alissonerdx, an
  experimental research release made on H3, under H3's licence). It
  fits a 96 GB card.
  P-H3-Image (ComfyUI hosts only) is PrunaAI's fine-tune of H3 for still
  pictures: it creates at its native 8 megapixels (2912×2912 by default;
  its template allows sides up to 4096, where others stop at 2048, since
  below 8 MP its pictures look oversharpened) and edits, with up to 3
  references, in 8 fixed steps without CFG, one image per request. Two
  starters: int8 (about 29.5 GB, about 31 GB of VRAM at its peak) and
  w4a8 (about 20 GB, about 21 GB). Its weights are under the MiniMax H3
  Community License, as H3's are. It needs ComfyUI 0.44 or later, which
  the host's ComfyUI image carries.
  MiniMax-H3-Image (ComfyUI hosts only) is MiniMax's own picture model on
  H3: it creates at 16 megapixels, as its model card recommends (4096×4096
  by default, sides up to 6272 for 21:9, at most 20 megapixels), and
  edits (the picture scaled to 16 megapixels first) with up to 3 references
  in 6 steps without CFG, one image per request. Its text encoder is H3
  Turbo's file. Two starters: int8 (about 21 GB of its own) and w4a8
  (about 12.5 GB). Its licence, the MiniMax-H3-Image Community License,
  excludes the same places as H3's and also needs MiniMax's written
  consent above $1M yearly revenue or to host it as a service for others.
  It needs ComfyUI 0.45 or later.
  More H3 video starters: MiniMax H3 Turbo w6a8 (Comfy-Org's 16 GB w6a8
  file with lightx2v's 4-step 768p LoRA, at 1344×768, sized for a 24 GB
  card), Cobijada H3 Hybrid (int8 and w4a8; a community merge of the
  fl2va and ref2va checkpoints, uncensored, on the H3 Turbo template so it
  chains to 60 s) and Singularity H3 v2 (int8 and w6a8 r2, which on a
  3090 is as fast as the w4a8 and closer to the int8; the most used
  community fine-tune, ref2va only, on the `minimax-h3-ref2va` template
  with the ref2v 4-step LoRA at 0.7 and 6 steps, as its repository's
  comparison renders use: fewer melted limbs than 4 steps at 1; it chains to 60 s as Turbo does). Each of
  these also comes as a Realism starter with fal's Realism People LoRA
  (0.12 GiB; strength 0.7 on fl2va models, 0.5 on Singularity's ref2va:
  its card says 1, but on our tests full strength smeared faces or ringed the hair with a halo), whose
  trigger word r34l1sm the host puts at the
  start of every prompt. The w6a8 and w4a8 video starters make one clip
  of at most 5 s (`longestSeconds`): a chained clip runs a 30 GB host out
  of memory. The community files say
  Apache 2.0, but as H3 derivatives they come under H3's licence.
  Krea 2 Raw is Krea 2's undistilled model beside Turbo, sharing its
  encoder and VAE: 52 steps at CFG 3.5 (Krea's own figures) with a negative prompt, against
  Turbo's 8 at CFG 1, so an image takes several times as long.
  Krea 2 Turbo Uncensored (ComfyUI hosts only) is the community workflow
  the operator picked: Turbo's diffusion model with an abliterated Qwen3-VL
  4B encoder from Civitai (a model without Krea 2's refusals), the
  Krea2T-Enhancer patch at 1.5 for prompt adherence, and a second pass at
  denoise 0.2 on RES4LYF's `res_2s` sampler for detail. The ComfyUI image
  carries both custom nodes at pinned commits. RES4LYF is AGPL-3.0 with a
  clause forbidding its use for a commercial image service without its
  author's licence; Krea2T-Enhancer is MIT, fetched from a copy at its
  author's own commit since the author's repository is gone. Civitai may
  ask for a token: save one under Models → Downloads → Accounts.
  Realism by Stable Yogi v3 is a community fine-tune of Krea 2 from Civitai
  (its fp8-scaled file, about 14.1 GB), with the same abliterated encoder
  and Krea 2's VAE. Two starters share its files: the quality one (16 steps
  at CFG 1.5 and a 4-step second pass at denoise 0.2 on RES4LYF's `res_2s`,
  1280×1280; ComfyUI hosts only) and a fast one (8 steps at CFG 1,
  1024×1024), tagged `quality` and `fast` for Lyrica's create tiers. Its
  maker's card says never to go above CFG 2.5; higher looks harsh. Its
  Civitai licence asks for credit, allows selling images made with it,
  and forbids derivatives of the model.
  FLUX.2 klein 4B (Apache 2.0) and 9B (FLUX Non-Commercial License,
  gated) and FLUX.3 image klein (FLUX Kommunity License, gated) create
  and edit with up to three references (`flux2-klein-4b`,
  `flux2-klein-9b` and `flux3-klein` templates, ComfyUI only): an edit
  is the image scaled to about 1 MP, encoded as a reference latent, and
  the output takes its size. The gated files' checksums are pinned from
  copies downloaded with an accepting account's token.
  Kroma v0.3.1 Turbo, GonzaLomo Krea 2 v4 and CyberRealistic Krea 2 v4
  are Civitai fine-tunes of Krea 2, each with a quality starter (1280×1280,
  a 0.2 second pass; ComfyUI only) and a fast one (1024×1024; Kroma's
  W8A8 file is ComfyUI only), at their makers' steps (8, 6 with the beta
  scheduler, 12) and CFG 1, on Krea 2's own encoder and VAE.
  Realism by Stable Yogi Moss v2 is a Civitai fine-tune of MOSS-Image
  (INT4-ConvRot, 3.6 GB; no commercial use, credit asked) on the
  `moss-image` template at its maker's 8 steps, er_sde/beta, CFG 1.
  MOSS-Image (Apache 2.0, OpenMOSS's 5B with a Qwen3.5 9B encoder and
  FLUX.2's small VAE) has two starters on the `moss-image` templates:
  one creates (with layer-skip guidance on layer 22, as ComfyUI's
  template does), the other edits through a community edit LoRA whose
  author states no licence.
  RealVisXL V5.0 is a photoreal fine-tune of SDXL (its fp16 file, about
  6.9 GB, on Hugging Face under CreativeML Open RAIL++-M, SDXL's own
  licence), at its card's negative prompt, 30 steps of dpmpp_2m karras and
  CFG 5; it beats base SDXL at photos and runs on either backend.
  Juggernaut XL v9 (about 7.1 GB, CreativeML Open RAIL-M; its makers ask
  for a licence before it is served behind a paid API) is the other,
  glossier photoreal SDXL, at its card's 35 steps of dpmpp_2m karras, CFG
  4.5 and no negative prompt.
  Krea 2's weights (Turbo and Raw) are under the Krea 2 Community License, which
  requires content filtering wherever it runs; the host filters nothing,
  so the operator who installs it sets that up. Qwen-Image 2.1 Turbo's
  weights are under the Qwen Research License (research and evaluation
  only, no commercial use without Qwen's separate licence).
- **Scanning** reads each safetensors header (tensor names only) to tell a
  part's role, slot, architecture and precision, and proposes recipes from
  matching parts (GGUFs by their metadata; a text model's GGUF is not a
  part, except Qwen3-VL 4B, which is also Krea 2's text encoder). A
  proposal does nothing until it is confirmed. A file whose architecture
  has no template stays a file. Installing a starter whose main file a
  scan already proposed makes that proposal the starter's recipe.
- A recipe too big for every image GPU, even empty, or whose template this
  host doesn't have, does nothing and says why, so Lyrica never offers it.
- Deleting a recipe deletes only parts the host downloaded, unchanged, that
  no other recipe uses and that aren't also a chat model.
- ComfyUI is our image (`comfyui/Dockerfile`, CUDA or ROCm), built from
  pinned commits of ComfyUI, ComfyUI-GGUF, the SeedVR2 upscaler and LanPaint
  (masked edits on Qwen-Image 2.1), with no plugin manager, plus our own
  `comfyui/websocket_video_save.py`, which sends a clip and its poster
  back over the websocket, and `comfyui/video_frames.py`, which picks a
  driving clip's frames at the model's frame rate, and `comfyui/clip_chain.py`,
  which takes a clip's last frames and joins the next clip onto it for
  longer videos (or, extending a clip Lyrica sent only the end of, gives
  the new frames alone). Each clip of a chain uploads the clip so far, so
  ComfyUI takes uploads of up to 1 GiB (`--max-upload-size`; its default of
  100 MB stopped long extends). Only those nodes load. Their Python packages go into a
  venv, each pinned with its hash in `comfyui/requirements.txt`
  (`comfyui/lock.sh` remakes it); torch is the base image's. It has no
  route out, logs nothing, keeps its input, output and temp folders in
  memory, saves no metadata, and its history is cleared after every job.
  The container is read-only; SeedVR2's upscaler insists on its own
  `models/SEEDVR2` folder before it reads a file, so the image links that
  folder to host-api's SeedVR2 links on the serving volume.
  A job's uploads are overwritten with a blank image after it, and
  `gate.py` empties those folders whenever it starts or stops ComfyUI, so a
  crash mid-job leaves no photo behind either.
  It runs one ComfyUI per image GPU: `COMFY_GPU` in `.env`, one GPU or a
  list such as `0,1`, each ComfyUI seeing only its own GPU, on port 8188
  plus its place in the list, with its own folders. Each runs only while
  a recipe is loaded on it: freeing its models leaves its CUDA context (a
  few hundred MiB) until the process exits. `comfyui/gate.py`, its
  container's entry point, starts and stops each as host-api asks in
  `serving/comfyui-<gpu>.json`, and names the run it started in the
  `comfyui-status` volume, so host-api waits for that one. Each stops two
  seconds after its last recipe unloads (ten idle minutes after a job), at
  once on Pause or when its recipe is unloaded to make room for another
  server's model (that load then waits until `gate.py` says it stopped, so
  the new server never sizes itself around ComfyUI's leftovers), and starts
  for the next job on its GPU, which then waits while it starts. Each ComfyUI runs one job at a time; a job goes to the
  image GPU with the fewest jobs, on a tie one that has its recipe loaded,
  then the first listed. With several image GPUs each GPU's copy of a
  recipe is its own model to the scheduler (`recipe:<id>@gpu<g>`), so two
  jobs of one recipe can run at once, each with its own memory.
  A ComfyUI that is off, or doesn't answer a request within 30 seconds,
  fails that job as `unavailable`, and the next job still runs. The
  workflow itself may take as long as the job to be accepted (ComfyUI
  checks it first, slowly while the machine swaps); the host sends the
  job's ID with it, so a job that fails anyway is still stopped in
  ComfyUI rather than left running there.
- **Videos** come from video recipes, through the same ComfyUI, one clip
  per job (API.md, "Making videos"). A clip can take from a few minutes
  to most of an hour, and holds its ComfyUI's GPU until it is done; on a
  host with two GPUs, `COMFY_GPU` names one for images and videos (the
  other serves chat) or both, for two clips at once. One clip isn't split
  over two GPUs, and a chained clip stays on one.
- At start the gate checks that the image's PyTorch has kernels for each
  image GPU (its compute capability against `torch.cuda.get_arch_list()`),
  in a process that holds the GPU only for those few seconds. On one it
  has none for, that ComfyUI never starts, the container reports
  unhealthy, jobs go to the other image GPUs (with none left, they fail at
  once saying why), and the dashboard and status list it under problems.
- A recipe takes the memory of its largest stage plus its VAEs: the text
  encoders, or the diffusion model or checkpoint with its LoRAs (one of a
  video model's two experts at a time), or an upscaler. ComfyUI runs them in turn and frees one stage's models when the
  next needs the room, so a recipe whose parts add up to more than the GPU
  can still run.
- Beside a CMP 100-210 (PCI ID `10de:1df4` or `10de:1d84`), `install.sh`
  picks the image GPUs with `image_gpus` (`prebuilt.sh`): with another
  NVIDIA card in the machine, a first install (no `COMFY_GPU` in `.env`)
  takes the first other card, and a list naming both drops the CMPs,
  since ComfyUI has no kernels for one. A `COMFY_GPU` of CMPs alone
  stays (an existing install's `0`, say), and the script says how to move
  the images to the other card. When `COMFY_GPU` (the first listed) is a
  CMP, `install.sh` adds `compose.sdcpp.yaml` and ComfyUI
  isn't started. stable-diffusion.cpp's `sd-server` (`sdcpp/Dockerfile`, a
  pinned commit built with `GGML_CUDA_FORCE_MMQ`, pulled or built like the
  CMP's llama.cpp below) makes the images instead. While the card's FP16
  tensor cores are throttled, it converts the recipe's parts to Q8_0 as it
  loads them and runs with flash attention off, so the work goes to the
  card's int8 units. Once the card is unlocked (see "CMP 100-210 unlock"),
  it turns flash attention on, and converts the parts to F16, about 2.5
  times as fast, when all of them fit in the card's memory with 2 GB to
  spare (their files' sizes against the card's total); otherwise they stay
  Q8_0, since sd.cpp would move the text encoder and VAE to system memory
  and copy them over the x1 link for every image. A GGUF diffusion model keeps its own quantisation either way, since
  a larger copy may not fit. `gate.sh` runs `tensor-probe` when the
  container starts and reports the rate with each run; host-api picks the
  arguments from it. It
  creates only, for Z-Image, Qwen-Image, Krea 2, FLUX and SDXL recipes without
  LoRAs; the recipe list shows edit, upscale and other recipes as unsupported, saying why. It takes its model
  as start-up arguments, so `sdcpp/gate.sh` starts it for the recipe
  host-api names in `serving/sdcpp.json`, reports the run in the
  `sdcpp-status` volume, and stops it when the recipe unloads. A job for
  another recipe starts it again first. It runs as the user that downloads
  the models (10001), so it reads them whatever the mode of `lyrica/`.
  Like ComfyUI it has no route out, logs nothing and saves nothing; its jobs' images stay in its memory for
  ten minutes.

## Dictation and voice

- **Dictation** models (Whisper, Voxtral) are safetensors folders, served by
  vLLM on `/v1/audio/transcriptions` and placed like any vLLM model.
  - On a host with a CMP 100-210, whose sm_70 vLLM has no kernels for,
    `install.sh` adds `compose.whisper.yaml` and dictation runs on
    whisper.cpp instead: `whisper-server` (`whispercpp/Dockerfile`, v1.9.5
    built with `GGML_CUDA_FORCE_MMQ`, pulled or built like the CMP's
    llama.cpp) serves whisper.cpp model files (`ggml-*.bin`, checked for
    ggml's magic when downloaded and listed) with flash attention on. It
    takes its model as start-up arguments, so `whispercpp/gate.sh` starts
    it for the model and GPU host-api names in `serving/whisper.json` and
    stops it when the model unloads. It holds one model at a time, so
    loading another unloads the first. It takes WAV only,
    falls under the GPUs' speech setting, runs as 10001, has no route out,
    logs nothing and saves nothing. On danube's CMP, large-v3-turbo q8_0
    transcribes 180 s of English in about 6 s. Only that host's own
    dictation server's models are listed.
  - When every NVIDIA card is a CMP 100-210, `install.sh` also adds
    `compose.novllm.yaml`: vLLM's service (a 33 GB image) is neither
    pulled nor started, and host-api leaves vLLM out of the servers it
    offers. Beside another NVIDIA card vLLM stays, for that card.
- **Voice** models are Kokoro's ONNX export: a folder with its `.onnx` file,
  its vocabulary and `voices/`. The speech server (`speech/`, our image)
  reads them in English and Mandarin, including English words in Mandarin
  text, and streams the audio on `/v1/audio/speech`. Voices in other
  languages are left out.
  - It runs on one GPU on an NVIDIA host (CUDA), and on the CPU elsewhere;
    Kokoro is small enough for either. On a host with a CMP 100-210,
    `compose.cmp.speech.yaml` builds it with an older cuDNN that still has
    Volta kernels (`requirements.cuda-volta.txt`), so a Blackwell card
    beside the CMP can't run voices. It runs as the user that
    downloads the models (10001), so it reads them whatever the mode of
    `lyrica/`. Once nothing is loaded, a server
    that has used a GPU exits and Docker starts it again, since ONNX
    Runtime keeps its CUDA context until the process exits.
  - Like the model servers, it is on the `models` network only, logs
    nothing, runs read-only with no capabilities, and writes only to its
    `/tmp` tmpfs. That tmpfs allows running files, because the phonemizer
    loads espeak-ng from a copy it makes there. Text it reads is never kept.
  - Every package is pinned with its hash (`speech/requirements.*.txt`;
    `speech/lock.sh` remakes them), so nothing is fetched at run time.
- **Qwen3-TTS voice** models (CustomVoice and Base, a folder with
  `config.json` of `model_type` `qwen3_tts`, `model.safetensors` and
  `speech_tokenizer/`) are served by a second speech server
  (`speech-qwen/`, our image), on NVIDIA hosts only, one GPU per model,
  through faster-qwen3-tts (PyTorch with CUDA graphs). A CustomVoice
  model's voices are its nine speakers (Vivian, Serena, Uncle_Fu, Dylan,
  Eric, Ryan, Aiden, Ono_Anna, Sohee); a Base model's are the clips built
  into the image (`speech-qwen/voices/<name>.wav`, its transcript in
  `<name>.txt`), which it clones: Friend, a voice designed with Qwen's
  VoiceDesign model, not a real person's. Every voice reads Mandarin and
  English, so each is listed under both. A piece with Han characters is
  read as Chinese, any other as English. Qwen3-TTS has no speed input, so
  the server stretches its audio to the asked speed without changing the
  pitch. A CustomVoice speaker reads in the tone a request's `instruct`
  asks for (Read aloud sends the agent's tone note for the paragraph), else in one
  fixed instruction (a warm, calm, natural tone at an even pace); Base
  copies its clip's delivery and takes none. Both kinds sample a little
  tighter than the model's default (temperature 0.7, top-p 0.9), so the
  pieces of one reply sound alike.
  - Two flavours of PyTorch 2.14.1: CUDA 12.6 (`cu126`), its last build
    with Volta kernels, for a CMP 100-210 through Hopper; and CUDA 13
    (`cu130`), Turing and newer, Blackwell included. `install.sh` picks
    `cu130` when a card is Blackwell and none is a CMP (`qwen_flavour`),
    else `cu126`, so a Blackwell card beside a CMP can't run these voices.
    Models load in bf16, or fp16 on Volta, which has no bf16, with
    PyTorch's own attention. CI publishes both (`prebuilt.sh`), and
    `install.sh` pulls the one for the host, building it here
    (`compose.speech-qwen.build.yaml`) only when it can't.
  - A load reads the weights and captures the CUDA graphs with two
    warm-up sentences, about 30 s. On danube's unlocked CMP, CustomVoice
    took 4.9 GB and Base 5.6 GB, started speaking in about 0.45 s and made
    a second of audio in 0.6 s; Kokoro is about ten times as fast.
  - The letterer draws with wgpu on Vulkan (`WGPU_BACKEND=vulkan`, no
    GL fallback): the image has the Vulkan loader, NVIDIA's ICD json,
    libX11, libXext and glvnd's libEGL with NVIDIA's EGL vendor file
    (the ICD loads the driver's EGL library through it),
    and asks the container toolkit for the `graphics` capability, which
    mounts the driver's `libGLX_nvidia.so.0`. It takes wgpu's default
    adapter, which on a host with several GPUs may not be the one
    libtorch runs on.
  - It runs as 10001, on the `models` network only, read-only with no
    capabilities, logs nothing and writes only to its `/tmp` tmpfs (which
    allows running files, for Triton's kernels); like Kokoro's, it exits
    once nothing is loaded. Hub access is off (`HF_HUB_OFFLINE`).
    torchaudio has no 2.14 build, so 2.11 is installed with it; it is only
    used by the 25 Hz tokenizer, which these 12 Hz models don't load. PyTorch's Triton overrides of its own ops are
    turned off, since Triton needs a C compiler the image doesn't have. Each
    model's load, warm-up and readings run on one thread of its own, where
    its CUDA graphs were captured. A reading stops at four times the length its
    text should take, so a rare sampling runaway babbles for seconds, not
    minutes.
    Every package is pinned with its hash (`speech-qwen/requirements.*.txt`;
    `speech-qwen/lock.sh` remakes them).
- **Headless Koharu** (`koharu/`, our image; docs/briefs/headless-koharu.md),
  the translation pipeline: Koharu 0.117.0's detection, OCR (Hayai OCR
  v2.7), LaMa clean-up and lettering crates with our own small server, on
  NVIDIA hosts only (PyTorch 2.15's CUDA 13.2 libtorch, Turing and newer).
  It reads the text in a picture and letters a caller's translations back
  in; it never translates. A comic's lines are found and read by Koharu's
  own models; any other picture's (a sign, a document, a photo) are found
  by PaddleOCR's PP-OCRv5 server detector, run on the CPU by ONNX Runtime
  (its library from the official `onnxruntime` 1.32.0 wheel, pinned by
  hash in `koharu/onnxruntime.txt`, telemetry off), and cleaned with
  Big-LaMa; the caller reads those lines (`koharu/textfind/`). The library lists one model, `koharu` (kind
  `translate`), once every pinned file is in the models folder at its
  size; host-api places it on one GPU that allows **images** and is of
  compute capability 7.5 or newer (about 2.5 GB; a CMP 100-210 may run
  images through sd.cpp but never Koharu), and it exits when unloaded or
  moved (Docker starts it again). On an NVIDIA host with no such card,
  `install.sh` reports the skip, adds `compose.nokoharu.yaml`, and
  continues with the rest of the installation. It neither pulls nor
  starts Koharu, and host-api lists neither the model nor its starter.
  - Its files are the image starter `headless-koharu` (Download image
    model, Does: Translate; about 1.8 GB with Koharu's fonts), downloaded at pinned commits
    and checked against the hub's hashes; the server, with the models
    folder read-only and no network, reads them as they are, and a missing
    one fails loudly.
  - It runs as 10001, on the `models` network only, read-only with no
    capabilities, logs only stage names, timings and counts (never a
    picture's text), reads models read-only and keeps a read's scan in
    memory for 15 minutes, never on disk. Nothing is downloaded at run
    time: libtorch comes from PyTorch's official wheel by hash, Koharu's C
    shim is built from source in the image, and the image holds no fonts:
    its letters use Koharu's font catalog (`mayocream/fonts`), a starter
    part, and a font that won't load fails the letter call. CI publishes it (`prebuilt.sh`), and
    `install.sh` pulls it, building it here (`compose.koharu.build.yaml`)
    only when it can't.
- **Starters**, pinned to the revisions that were benchmarked. Download
  them on the dashboard, from Lyrica's Download text model, or with
  `POST /host/v1/text-starters/<id>/download`:
  - the voice (the owner's pick from the benchmark):
    `onnx-community/Kokoro-82M-v1.1-zh-ONNX` at
    `6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3`: `onnx/model.onnx`,
    `config.json`, `tokenizer.json`, `tokenizer_config.json` and three
    voices, `voices/zm_010.bin`, `zf_001.bin` and `af_maple.bin` (about
    330 MB); any of its 103 voices can be downloaded with them;
  - Qwen3-TTS voices, on NVIDIA hosts: `Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice`
    at `0c0e3051f131929182e2c023b9537f8b1c68adfe` and
    `Qwen/Qwen3-TTS-12Hz-1.7B-Base` at
    `fd4b254389122332181a7c3db7f27e918eec64e3`: `model.safetensors`, its
    JSON and text files and `speech_tokenizer/` (about 4.5 GB each);
  - dictation: `openai/whisper-large-v3-turbo` at
    `41f01f3fe87f28c78e2fbf8b568835947dd65ed9`: `model.safetensors` and
    its JSON and text files (about 1.6 GB); on a host with a CMP,
    `ggerganov/whisper.cpp` at `5359861c739e955e79d9a303bcbc70fb988958b1`:
    `ggml-large-v3-turbo-q8_0.bin` (about 874 MB);
  - dictation, on hosts that run vLLM: `mistralai/Voxtral-Mini-4B-Realtime-2602` at
    `2769294da9567371363522aac9bbcfdd19447add`, in Mistral's format:
    `consolidated.safetensors`, `params.json`, `tekken.json`,
    `config.json`, `generation_config.json` and `processor_config.json`
    (about 8.9 GB; the repository's `model.safetensors` is the same weights
    again and isn't needed). It takes about 14 GB of a GPU (13.4 GiB) at
    any context: its decoder and its audio encoder keep sliding windows,
    and the host runs it with a batch of 512 tokens unless one is set
    (vLLM's 2,048 would hold 5.7 GiB of cache instead of 2.3). Dictation
    defaults to a 16k context, about 20 minutes of audio. vLLM serves a
    whole clip with it, as Lyrica sends one.
- **Keeping them loaded.** Pin both, so speaking and dictation never wait
  for a load. Whisper takes about 2.2 GB of a GPU and Kokoro about 1 GB.
  On a host with one large GPU, place both on it (Whisper with a vLLM
  memory share of 0.1 on a 24 GB card) and leave the rest for chat.
  On an RTX 3090 Kokoro starts speaking in about 0.3 s; it is quick
  enough on the CPU alone too, about 1.3 s for a 5-second sentence.
- `bench/speech/` compares voice and dictation models on a Windows machine
  with an NVIDIA GPU, and makes samples to listen to.

## Pairing

1. On the dashboard, choose **Pair with Lyrica**. A code like
   `7KQ2-M9XD-4RTB-W1HZ` appears there; it is never logged. It works once,
   for 10 minutes.
2. In Lyrica, add the host with its addresses (`192.168.1.20`, or the
   tailnet name from `--tailscale NAME`) and the code. The steps are in the
   [model hosts guide](../docs/guides/model-hosts.md#pair-it-with-lyrica).

Paired Lyrica servers are listed on the dashboard, where they can be
revoked. A revoked server must pair again. Removing the host in Lyrica
unpairs it here too, when the host can be reached.

## Models and GPUs

- **Text models** are found by scanning the models folder:
  - GGUF files are served by llama.cpp. A file whose name starts with
    `mmproj` next to one is its vision projector, and split files count as
    one model. A GGUF LoRA adapter (`general.type` `adapter`) is never a
    model: a chat model of its architecture can load it (`loras` in its
    settings, host/API.md).
  - Folders with a `config.json` and safetensors are served by vLLM. A model
    whose config asks for remote code is listed but never loaded. One in
    ModelOpt's mixed format is served by SGLang where it is installed
    (SGLang, above), tensor parallel over its GPUs whatever their names,
    with a memory share of 0.99 unless set (its launcher's), or less where
    the rest wouldn't cover keep-free, in whole percent. SGLang's
    `--mem-fraction-static` is a share of what is free when it starts, not
    of the card, so what other programs hold isn't taken off it again; the
    host counts the model as that share of each GPU's free memory, and sizes
    an automatic context to fit what is left of it after the weights.
  - Voice models (see above) are served by the speech server, on one GPU
    or the CPU, and Qwen3-TTS voice models by the Qwen3-TTS speech server,
    on one NVIDIA GPU. Their only setting is the placement.
- **Each model has a placement** and serving settings, set on the dashboard
  or through the API:
  - Auto (the default): one GPU with room, preferring one where nothing
    must be unloaded, else split over every GPU that allows its server.
  - Or chosen GPUs: one, or several, split by ratio (llama.cpp) or by
    tensor or pipeline parallel (vLLM).
  - Its context length (by default the largest that fits its GPUs, or 32k when nothing fits; 16k for dictation; more with a YaRN stretch),
    KV-cache type, flash attention, GPU layers, System RAM (a limit in GB,
    off unless set: how much of the host's allowance it may use), Embedding table (Disk,
    RAM or GPU: where llama.cpp reads a per-layer embedding table over 4 GiB
    from; RAM takes it from the allowance, GPU puts it whole on the model's
    first GPU), parallel requests, batch
    size (the server's default, or 512 for a vLLM model whose cache holds
    sliding windows), a chat template, and for vLLM a memory share, so several vLLM
    models can share one GPU (each is its own server).
  - A llama.cpp model whose experts partly sit in system RAM reads prompts
    in steps of its whole batch (`ubatch-size` = the batch size, 2048
    unless set): llama.cpp computes a step of 32 tokens or more on the GPU,
    so the experts in RAM cross to it once per step, and a bigger step
    crosses them fewer times for the same prompt. A larger batch size
    reads prompts faster still, at the cost of larger compute buffers on
    the GPUs, which the measurement below counts.
  - A llama.cpp model larger than the host's system RAM is read straight
    from disk (llama.cpp's `load-mode = dio`). Mapped, as smaller
    models are, the kernel would pull all of it through a page cache that
    can't hold it before anything reached the GPUs, once for the
    measurement and again for the load; a 200 GB model on a 96 GB machine
    sat for ages at 80 GB of RAM with the GPUs empty.
  - A chat model serves 1 request at a time below a 200k context, 2 from
    200k and 4 from 500k, sharing one cache of its context, unless its
    parallel requests (llama.cpp) or max sequences (vLLM) say otherwise.
  - Settings apply at the next load, or now with Reload. A placement that
    can't work is refused when it's saved, with the reason.
- **Each GPU** says which servers it may run (llama.cpp, vLLM, images,
  speech), how much memory to keep free, or that it is left out. It can
  hold several models of any mix; a split model loads only when all its GPUs have room
  and unloads from all at once.
- **Pinned** models are loaded at start and never unloaded to make room.
- **Making room.** When a model needs room, idle models are unloaded, least
  recently used first. A pinned model or one in use is never unloaded.
  A model that can never fit fails at once, saying why for the way that
  uses the most GPUs. ComfyUI can hold more than its recipes count (a
  recipe whose first job failed has only its estimate), so before an
  image model is called too big, every idle recipe on its GPU is unloaded
  and the plan made again.
- **Queues.** Requests wait in a queue per GPU: chat first, then images,
  then background work. A request that waits too long fails with "The GPU
  is busy with …", except a request tagged with `X-Lyrica-Job` (`/v1`, an
  image or a video job), which waits up to 15 minutes (API.md, "Job progress"), and the dashboard's
  Load or Pin, which waits for the whole load (also up to 15 minutes) and
  shows why it failed. A load that fails is logged as `load failed` with
  its reason, never a prompt.
- **VRAM** is planned from llama.cpp's own measurement where it has one:
  before a llama.cpp model loads, the router's measure child reads the GGUF
  and the preset and reports, per GPU, the weights, cache and compute
  buffers at that context without allocating anything (`--models-memory-margin`,
  llama.cpp's README "Memory-based unloading"; the vision projector and
  LoRA adapters, which it leaves out, are added on the first GPU), plus 0.5 GiB per GPU for the
  driver's own context, which the measurement leaves out. When it finds a
  GPU short, what it measured beyond the estimate's weights and cache
  becomes that GPU's overhead in the planner (the planner adds its own
  cache estimate for each context it tries, so the measured cache isn't
  counted twice): cache beyond the estimate's counts per token of context,
  so a shorter context sheds it, and the rest counts at any context. The load is planned again from the top, so idle
  models are unloaded, more of the model moves to system RAM, or an
  automatic context shrinks to fit, and the new placement is measured; after two such rounds a short GPU refuses the
  load, naming the measured need. Reload takes the same path. A measurement
  that fails (the measure child couldn't build the model; the router
  doesn't say why) drops the model's preset and has the router read the
  file again, so the next try measures afresh rather than reading that
  failure back. The load then goes ahead on the estimate, since on some
  hosts every measurement fails while loads work; only once such a load
  has died is the next one at the same placement and settings whose
  measurement fails refused, saying so, so a waiting chat doesn't start it
  again and again. Without a measurement (failed, not done within a
  minute, or a router without one) the estimate stands and the log says
  `not measured` with the reason:
  file size times 1.05, the cache for its context, and 0.5 GiB per GPU;
  should the router then unload an idle model of the host's to make its
  own room, the host learns of it at that model's next request, which
  fails once ("try again") and loads it afresh. A llama.cpp server that
  dies while loading fails the load within a second, and the error names
  its exit code; the log says `load died` with, for each of its GPUs, the
  memory in use once it had gone and what the plan gave it there, and the
  router's other models, since llama.cpp's own output is off. A load is given 10 minutes from the last time the server
  read more of the model from disk (`/proc/diskstats` for the models
  folder's device), and 10 more once it has read all of it, so a 200 GB
  model on a slow disk loads while a stuck one fails, saying how much was
  read; the status reports the bytes read so far as the load's progress.
  Unloading a model while it loads stops the load (`models/unload`): the
  server is told to unload it, its GPUs count as releasing as after any
  unload, and the requests waiting for it end with `load_cancelled`. The
  host reads GPU memory anew for every status answer; when the reading
  fails (`nvidia-smi` busy or gone) the last one stands and the log says
  so once per outage.
  VRAM use is then measured per GPU at load and after the first attributable
  request, completed or failed (an image recipe's on its first job; not a
  SeedVR2 recipe's, whose node frees its models after each job, so the
  reading would be the CUDA context alone and its estimate stands). The host keeps the
  larger measurement, including buffers grown on first use, until settings
  change. If another model serves or memory changes during the request, the
  host retries measurement on a later request. A measurement larger than a
  GPU's room (its memory less what it keeps free) is set aside for the
  estimate, since the model loaded within that room: it took the whole
  card or caught another program's memory. A GPU holding an image recipe
  is planned on as using at least what its models were measured to take,
  since between jobs ComfyUI holds less than its next job will.
- **At start** host-api unloads every model llama.cpp still holds that it
  didn't load itself, such as those loaded before host-api alone restarted
  (a re-run of `install.sh` that doesn't restart llama.cpp), so their memory
  isn't counted as other programs'. If llama.cpp isn't answering then,
  `docker restart lyrica-host-llamacpp-1` clears it.
- **Pause** refuses new work, lets the current job finish, then unloads
  every model and stops vLLM and ComfyUI, and the speech server restarts
  if it used a GPU, so nothing of the host's stays in VRAM. What
  couldn't be unloaded shows on the dashboard. Until Resume, new work gets
  "The model host is paused." Pause survives a restart.

## How it's put together

- `host-api` (this folder's `src/`): TypeScript run by Node 24, with no npm
  dependencies. It is the only service with published ports:
  - `127.0.0.1:7236` for the dashboard at the machine. The container accepts
    that listener only from Docker's gateway address, which is where
    published loopback traffic arrives.
  - `<LAN address>:7236` for everything else, over TLS 1.3. It is never
    published on every interface, because Docker's published ports bypass
    the machine's firewall.
  - `<LAN address>:7237` for API access (host/API.md, "API access"), which
    only listens while the operator has it on.
- The model servers are the official llama.cpp and vLLM images, pinned by
  digest; vLLM's gets one layer over it here (`vllm/Dockerfile`): the audio
  libraries `soundfile` and `soxr`, pinned by hash, which Voxtral's
  dictation needs and the image lacks. `compose.nvidia.yaml` uses CUDA images, `compose.amd.yaml` ROCm,
  and `compose.vulkan.yaml` Vulkan (llama.cpp only); `install.sh` picks one,
  and for ROCm adds `compose.hsa.yaml` for `--hsa-override` and
  `compose.apu.yaml` (unified memory) on an APU alone. For NVIDIA without
  Docker's nvidia runtime (NixOS), `compose.cdi.yaml` swaps the GPU
  reservations for CDI devices. So it does on a driver from 525 to 569,
  older than the images' CUDA 12.8: the container toolkit would put CUDA's
  forward-compat library ahead of the driver's, and that library runs only
  on datacenter cards. `install.sh` then writes `/etc/cdi/nvidia.yaml`
  without the toolkit's `enable-cuda-compat` hook, sets
  `NVIDIA_CTK_CDI_GENERATE_DISABLED_HOOKS=enable-cuda-compat` in
  `/etc/nvidia-container-toolkit/nvidia-cdi-refresh.env` for the spec the
  toolkit writes at every boot, and restarts Docker when a spec changed;
  CUDA 12 runs the images on the driver's own library. It needs `nvidia-ctk`
  and Docker's CDI support (on by default from Docker 28). They log nothing
  (Docker's `none` log driver).
  - On a host with a CMP 100-210 (PCI ID `10de:1df4` or `10de:1d84`),
    `install.sh` adds `compose.cmp.yaml`. Its llama.cpp
    (`llamacpp/Dockerfile`) is built at the stock image's tag, and
    host-api reads prompts on the CMP in steps of 2048 tokens
    (`ubatch-size`). The card's FP16 tensor cores are throttled until it is
    unlocked (see "CMP 100-210 unlock"), so at each start `entrypoint.sh`
    runs `tensor-probe`, which times the tensor cores on each sm_70 GPU
    (about 512 cycles an instruction throttled, 37 unlocked). Throttled, or
    when it can't tell, it sets the two switches `throttled-tensor.patch`
    adds: quantized models use int8, as `GGML_CUDA_FORCE_MMQ` would, and
    flash attention on sm_70 uses the tile kernel wherever llama.cpp has one
    for the head size; that reads prompts about
    three times as fast as the stock image, and changes nothing on Turing
    and newer cards. Unlocked, llama.cpp makes its own choices, which read
    prompts about twice as fast again. CI publishes it, sd-server's and
    whisper-server's images, and the Qwen3-TTS speech server's two flavours
    (`.github/workflows/prebuilt-images.yml`) under a tag that hashes their build
    folder and CUDA capabilities, in the registry `prebuilt.sh` names (one
    line, or `LYRICA_HOST_REGISTRY`). `install.sh` pulls the tag that matches
    its own code when the image covers every GPU's compute capability, and
    checks the image's content label, then runs it by the digest it
    checked, so a tag pushed again later changes nothing. Otherwise it adds
    `compose.cmp.build.yaml` (or `compose.sdcpp.build.yaml`,
    `compose.whisper.build.yaml`) and builds
    the image for the host's GPUs, which takes a while, saying why.
  - llama.cpp runs in router mode. host-api writes its preset file (each
    model's file, GPU and context), reads the router's measurement of it
    (above), then loads and unloads models through its API. Each loaded model keeps prompts in host memory (`cache-ram`),
    an eighth of the machine's memory up to 64 GiB, where that is more than
    llama.cpp's own 8 GiB, so threads taking turns on a model don't each
    re-read their whole conversation. It leaves llama.cpp's CPU threads to
    llama.cpp, which uses one per physical core (the status's `machine`
    names the CPU and counts them).
  - vLLM runs under `vllm/supervisor.py`, which starts one server per vLLM
    model on its GPUs, as host-api asks in a file, each in its own process
    group. A server that crashes is restarted after a growing wait (10
    seconds, doubling, up to 5 minutes). It reports servers that exited in
    the `vllm-status` volume, so a load that can't start fails at once,
    with the exception vLLM printed (such as a missing library) when there
    was one. Until the server answers it keeps only the last exception line
    it printed, in memory, skipping vLLM's closing "see root cause above";
    after that its output is read and dropped. SGLang (`--glm5.3f-sglang`) runs
    under the same supervisor in its own container, from `sglang.json`,
    reporting to the `sglang-status` volume; it answers once it prints "The
    server is fired up and ready to roll".
  - host-api reads VRAM with `nvidia-smi`, through NVIDIA's `utility`
    capability, or from AMD's sysfs (with GTT for an integrated GPU). With
    ROCm, AMD GPUs are numbered as ROCm numbers them; with Vulkan, by PCI
    address. Without a KFD topology (no `/dev/kfd`), integrated GPUs can't be
    recognised, so their shared memory isn't counted.
- `speech` (`speech/`): our image, a small Python server around ONNX
  Runtime that loads and unloads voice models as host-api asks. The CPU
  build is in `compose.yaml`; `compose.nvidia.yaml` builds it for CUDA.
- `fetch` (`src/fetch/`) does the downloads. It is the same image as
  host-api, with another command.
  - It is the only container that goes out, on the `egress` network,
    alone. It reaches nothing else: host-api calls it over the internal
    `fetch-api` network, and it isn't on `models`.
  - It mounts only `lyrica/`, read-write, and has no GPU.
  - It answers only host-api's address. The download record and list are
    in its own `fetch-data` volume.
- **host-api has no route out.** It sees every prompt, so it may not start
  a connection anywhere, and neither may anything on the `models` network.
  - `models` is internal: host-api and the model servers. No route out, and
    nothing outside can reach it.
  - `edge` holds host-api alone, at a fixed address (`HOST_API_IP` in
    `.env`). The published ports arrive there.
    - Docker doesn't masquerade it.
    - `egress.sh` adds iptables rules (a `LYRICA-HOST-API` chain, called
      from `DOCKER-USER` and `INPUT`) that let replies through and drop
      every connection host-api starts, to the internet or to this
      machine, including DNS for outside names.
    - `install.sh` applies the rules before starting the stack, and installs
      `lyrica-host-egress.service`, which applies them before Docker starts
      at boot, and again on every Docker restart. At boot it also waits up
      to a minute for the LAN address to appear, so on a DHCP machine
      Docker doesn't try to publish host-api's port before the address
      exists (the bind would fail, and Docker doesn't retry it).
    - `install.sh` also installs `lyrica-host-lan.timer`, which runs
      `lan.sh` 30 seconds after boot and every 5 minutes. When DHCP or a
      move to another network gives the machine a new address, Docker
      starts host-api with no published port at all (127.0.0.1:7236
      included, so the updater can't pause it); `lan.sh` then takes the
      new private IPv4 address on the interface install.sh recorded
      (`LAN_INTERFACE` in `.env`), writes it to `.env` and starts host-api
      again on it. It never takes a public address, and leaves an IPv6
      LAN address alone. A paired Lyrica that reaches the host by its old
      LAN address needs the new one under Edit → Addresses; one that
      reaches it over Tailscale doesn't. `install.sh` run again likewise
      detects the address afresh when the saved one is gone.
    - host-api's DNS server is a blackhole address: container names still
      resolve, outside names never do. Its networks have no IPv6.
    - Without systemd, run `host/egress.sh apply` yourself after each.
    - `install.sh` checks that host-api can't connect out, and stops it
      if it can.
  - With Tailscale, the `tailscale` service has its own network out
    (`tailnet`) and reaches host-api over an internal one
    (`tailscale-api`). It runs with no capabilities and uploads no
    client logs to Tailscale (`TS_NO_LOGS_NO_SUPPORT`). All sign-ins over
    Tailscale come from its address, so they share one rate limit.
    With `--tailscale-ssh`, it alone also reaches the machine's port 22
    (through `host.docker.internal`, Docker's host gateway); host-api's
    egress rules don't change.
- No container mounts the Docker socket.
- Volumes:
  - `data`: host-api's key, certificate and state (below).
  - `fetch-data`: fetch's download record and list.
  - `serving`: what host-api asks of the model servers (llama.cpp's preset,
    vLLM's wanted servers, chat templates, SeedVR2's links); read-only for
    them.
  - `vllm-status`: the vLLM supervisor's report of servers that exited;
    read-only for host-api.
  - `comfyui-status` (and `sdcpp-status`, `whisper-status` where those
    run): the run each gate started; read-only for host-api.
  - `tailscale` (with Tailscale only): the tailscale container's node
    state, so the machine keeps its tailnet identity across restarts.
  - The models folder is mounted read-only everywhere except its `lyrica/`
    subfolder, which only fetch writes.
- The host's key, certificate and state are in the `data` volume, readable
  only by host-api's user. The state is paired clients, the password hash,
  pause, GPU settings, model placements and serving settings, pins,
  measured VRAM and usage counts. Prompts are never stored, and host-api's
  log has no text: only event names, IDs and counts, never the pairing code.
- What a request leaves behind. Nothing reaches disk: the model servers
  log nothing (Docker's `none` driver), write only to `tmpfs`, and no
  container leaves a core dump when it crashes (`ulimits: core: 0`), which
  on a machine with `systemd-coredump` (NixOS's default) would otherwise
  keep a crashed server's memory, prompts and images included, on disk.
  In memory, until the process ends or the next job:
  - host-api: only while the request runs.
  - llama.cpp: the prompt cache (`cache-ram`, above); `--no-slots`, and no
    slot save path.
  - vLLM: its prefix cache; its output is dropped once it answers.
  - ComfyUI: its node cache of the last job, and its last 300 console
    lines (a failing node's exception can carry prompt text). Its history
    is cleared after every job and its uploads blanked; its folders are
    emptied whenever it starts or stops, and it stops once its recipes
    have been idle for 10 minutes.
  - sd-server: a finished job, its prompt and images, for ten minutes; it
    has no call to clear one.
  - speech and whisper-server: nothing past the request.
  Memory, `tmpfs` included, can be written to swap: encrypt swap on a host,
  as on Lyrica's own server.
- Images are pinned by digest. `host-api` is built from this checkout by
  `install.sh`, and CI builds the stack on pull requests that touch `host/`.
- `test/stack/network.sh` checks the network layout on a running stack.

The local dashboard's address check and the egress rules assume Docker's
port publishing and its iptables firewall backend. After a firewall reload
that flushes INPUT, run `systemctl restart lyrica-host-egress`.
