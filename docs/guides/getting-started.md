# Getting started: Lyrica on a new machine

How to bootstrap `lyricad`, the one process that is Lyrica, on a fresh
machine, and what to do on the first day. Her expected home is NixOS,
through the repository's flake and its `services.lyrica` module; Debian or
Ubuntu, through `daemon/deploy/install.sh` and the systemd units next to
it, is the other way. The reference for each piece is
[docs/daemon.md](../daemon.md) ("Deployment" and "On NixOS")
and [docs/workspace.md](../workspace.md) ("Host requirements"). Model hosts
(the GPU machines that run her models) have their own guide,
[model-hosts.md](model-hosts.md), and the machines that run the project's
checks have [ci-runners.md](ci-runners.md). Her web search uses a SearXNG,
which `install.sh` can run for you in Docker: [searxng.md](searxng.md).

**What has and hasn't been exercised.** The NixOS way runs the
development deployment, a real NixOS host; whether `nix/check-host.sh`
has passed there isn't recorded, so run it on your own machine. CI also
builds the module (`nix flake check`) and runs the two sandbox tests that
need its tools; the rest of the sandbox tests run with Ubuntu's. The Debian way hasn't run on a real host: no
automated check runs `install.sh`, and it has never been run on a fresh
Debian host, nor its unit and hardening on an LXC container (the daemon
brief's handoff says so). Its steps below are read from the script and
the units, so expect to hit something the first time; the checklist at
the end is for that first run. The checks CI does run on every pull
request (typecheck, tests, the sandbox tests as an unprivileged user,
the web build and the browser tests) run on Ubuntu 24.04, not on Debian.

## What you end up with

One machine, in practice a NixOS VM on your Proxmox (or a Debian or
Ubuntu VM or LXC container), running:

- `lyricad` as the `lyrica` system user, from the release that
  `/opt/lyrica/current` points at (on NixOS, the profile
  `/nix/var/nix/profiles/lyrica`), with its state
  in `/var/lib/lyrica` (`self.db`, each user's encrypted databases and home
  workspace, saved credentials). It listens on `127.0.0.1:7340` and on a
  Unix socket. A fresh install also serves HTTPS itself on port 7340 of
  every LAN and Tailscale address, with its own certificate (Web access,
  Direct).
- Her own `tailscaled` (`lyrica-tailscaled.service`), as the `lyrica` user
  in userspace networking, so she can be a device of her own on a tailnet.
  It runs with `--no-logs-no-support`: it sends Tailscale no client logs,
  so Tailscale support can't read them for this device.
  It also gives her a proxy on `127.0.0.1:1056` to reach model hosts and
  other machines on that tailnet. Updates never replace units, so an
  install made before the proxy was added gets it by running `install.sh`
  once more; until then Administration, Status lists
  `lyrica-tailscaled.service` as older than the release.
  The host's own Tailscale, if it has one, is left alone.
- The built-in Caddy (`/usr/local/bin/lyrica-caddy`) as the `lyrica-caddy`
  user, for when Web access serves a name of yours with a real certificate.
  It is built once by the install script, with DNS plugins, and configured
  by `lyricad` through a Unix socket.
- The updater (`lyrica-update`, `lyrica-rollback` and their units), run as
  root. It installs releases from annotated `update/*` tags on `main`, or
  the latest merge on `main` when you ask for it,
  built by the `lyrica-build` user, with a snapshot of her databases before
  each switch.

Her models run elsewhere: on cloud endpoints, on any OpenAI-compatible
server on your network, or on a paired model host.

## Before you start

### What the machine needs

These are estimates. None was measured on a real host.

| | Minimum | Suggested |
|---|---|---|
| **Lyrica alone**, models elsewhere (cloud, or another model host) | 2 vCPU, 4 GB RAM, 32 GB disk | 4 vCPU, 8 GB RAM, 64 GB disk |
| **Lyrica and the model host on one machine** | 8 cores, 32 GB RAM, 1 TB NVMe, one 24 GB NVIDIA card | 16 cores, 64 GB RAM, 2 TB NVMe, 48 GB of NVIDIA VRAM |

- **Lyrica alone.** Measured on the repository's build: `npm ci` peaks near
  0.5 GB of memory, the web build near 0.3 GB, and a built release takes
  about 280 MB (`/opt/lyrica/releases` keeps the newest five, plus the current and
  previous ones, so up to about 2 GB).
  The Caddy build (Go, `xcaddy`) is the heaviest step and, inferred,
  needs 1 to 2 GB of memory and a few hundred MB of disk while it runs. On
  NixOS the Nix store holds the system, the package and the sandbox tools
  (inferred: 15 to 20 GB with a few generations). Headless Chromium and
  its fonts, for her screenshots, add about 1 GB on either system. Her
  databases, snapshots and users' files grow on top of that, and so does
  each pool's Nix store in a user's home (inferred: a few GB once she
  builds with Nix, until she collects garbage).
- **One machine for both.** From the model host's sizing: the minimum
  runs Qwen3.8-27B (Q4_K_M) at 128k context with a q8_0 KV cache, not 1M.
  The suggested card memory runs 1M at a q4_0 KV cache with speech
  alongside. The disk holds models, Docker images and builds. NVIDIA is
  recommended; AMD works through ROCm on the chips listed there or through
  Vulkan; Intel and Apple GPUs are not supported. See
  [model-hosts.md](model-hosts.md) and [host/README.md](../../host/README.md).
- **CPU architecture.** NixOS: x86-64 only (the flake builds for
  `x86_64-linux`). Debian and Ubuntu: amd64 or arm64; the install script
  refuses anything else.

### In a Proxmox LXC container (Debian or Ubuntu)

Her tools run commands in a bubblewrap sandbox and mount each user's home
workspace with gocryptfs, so the container needs unprivileged user
namespaces, FUSE and a tun device. A VM needs nothing special.

1. In Proxmox, under the container's Options, Features, turn on `nesting`
   and `fuse` (or `features: nesting=1,fuse=1` in its config).
2. For `pasta` (the sandbox's network), pass the tun device through in
   `/etc/pve/lxc/<id>.conf`:

   ```text
   lxc.cgroup2.devices.allow: c 10:200 rwm
   lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file
   ```

3. Restart the container.

The full checklist, with the commands that prove each piece works, is in
[docs/workspace.md](../workspace.md#host-requirements).

## Install

### On NixOS

The repository is a flake, and its NixOS module sets up what the install
script does on Debian: the users, `/var/lib/lyrica`, the units with the
same hardening, her own `tailscaled`, and Caddy with the DNS plugins.
Saving the passphrase needs systemd 256 or later; NixOS 26.05, which the
flake builds against, has 260. The package brings its own Node. The
reference is [docs/daemon.md](../daemon.md#on-nixos).

**From nothing.** The steps follow the
[NixOS manual's installation chapter](https://nixos.org/manual/nixos/stable/#sec-installation);
read it for anything not covered here.

1. **The machine.** On bare metal, nothing to do. In a Proxmox VM: machine
   type `q35`, BIOS `OVMF (UEFI)` with an EFI disk, CPU type `host`, a
   VirtIO SCSI disk and the sizes from "What the machine needs".
2. **Boot the installer.** Download the NixOS 26.05 minimal ISO (x86-64)
   from [nixos.org/download](https://nixos.org/download/), boot it, and
   become root with `sudo -i`. The disk is `/dev/sda` below (check with
   `lsblk`; a VirtIO Block or NVMe disk has another name).
3. **Partition, format and mount** (the manual's UEFI example, without swap):

   ```sh
   parted /dev/sda -- mklabel gpt
   parted /dev/sda -- mkpart root ext4 512MB 100%
   parted /dev/sda -- mkpart ESP fat32 1MB 512MB
   parted /dev/sda -- set 2 esp on
   mkfs.ext4 -L nixos /dev/sda1
   mkfs.fat -F 32 -n boot /dev/sda2
   mount /dev/disk/by-label/nixos /mnt
   mkdir -p /mnt/boot
   mount -o umask=077 /dev/disk/by-label/boot /mnt/boot
   nixos-generate-config --root /mnt
   ```

4. **Edit `/mnt/etc/nixos/configuration.nix`.** Add, inside the braces,
   a user, SSH and flakes (keep the generated boot loader and
   `system.stateVersion`):

   ```nix
   networking.hostName = "lyrica";
   users.users.ada = { isNormalUser = true; extraGroups = [ "wheel" ]; };
   services.openssh.enable = true;
   services.qemuGuest.enable = true; # Proxmox VM only
   nix.settings.experimental-features = [ "nix-command" "flakes" ];
   ```

5. **Install and reboot.** `nixos-install` asks for the root password. Then
   `nixos-enter --root /mnt -c 'passwd ada'` sets your user's, and `reboot`
   (remove the ISO). Log in over SSH as that user.
6. **Turn `/etc/nixos` into a flake.** Create `/etc/nixos/flake.nix` (as
   root, `sudo -e`), using the `networking.hostName` from step 4 as the
   configuration's name:

   ```nix
   {
     inputs.lyrica.url = "github:xlc2022/lyrica";
     # One nixpkgs, Lyrica's own: the module's Caddy hash is for it.
     inputs.nixpkgs.follows = "lyrica/nixpkgs";

     outputs = { nixpkgs, lyrica, ... }: {
       nixosConfigurations.lyrica = nixpkgs.lib.nixosSystem {
         system = "x86_64-linux";
         modules = [
           ./configuration.nix
           ./hardware-configuration.nix
           lyrica.nixosModules.default
           { services.lyrica.enable = true; }
         ];
       };
     };
   }
   ```

   Leaving `nixpkgs` unfollowed also builds, but then the system's
   nixpkgs can differ from the one the module's Caddy hash and CI use
   (inferred; only the followed form was evaluated).
   The options of `services.lyrica` are `port` (7340), `tailscale` (on: her
   own `tailscaled`, from `tailscalePackage`), `openFirewall` (on: opens
   port 7340 for Direct, whatever `port` is, so the machine can be set up
   from another one), `searxng` (on: a SearXNG for her web search on
   127.0.0.1:8888, whose address fills in under Administration, Web
   search; [searxng.md](searxng.md)), `zimDir` (null: a folder of ZIM
   files for her offline Wikipedia, served on 127.0.0.1:8889;
   [wikipedia.md](wikipedia.md)), `mcpNixos` (off: an MCP server for
   NixOS lookups on 127.0.0.1:8001 that you then add under Settings, MCP
   servers; [nixos-mcp.md](nixos-mcp.md)), `ebayMcp` (off: eBay's own MCP
   server among her sandbox tools, added under Settings, MCP servers as
   the command `ebay-mcp-server`; [ebay-mcp.md](ebay-mcp.md)), `caddyPackage`, and
   `sandboxPackages`, the tools her commands see (NixOS has no `/usr` to
   share, so the module builds one directory from that list, which
   includes git, gh, tea, Node 24 and Codex by default; add
   to it to give her more). Codex is the version nixpkgs has, not the one
   install.sh pins. For the Claude plan, the module points `lyricad` at
   `claudeCodePackage` (nixpkgs' `claude-code`, through
   `LYRICA_CLAUDE_CODE`); it is unfree, but the module allows that one
   package alone, so your system configuration needs no `allowUnfree`
   line. The module refuses to build
   while `security.allowUserNamespaces` is off; it is on by default.
   To run the model host on the same machine, add its module as well:
   [model-hosts.md](model-hosts.md).
   On a machine with an NVIDIA card, a `btop` that shows the GPU helps
   watch it. Add it to `configuration.nix` (or to an existing
   `environment.systemPackages` list there):

   ```nix
   # cudaSupport adds the driver's library path, so btop finds libnvidia-ml.
   environment.systemPackages = [ (pkgs.btop.override { cudaSupport = true; }) ];
   ```

   It needs the NVIDIA driver: the model host module's
   `services.lyrica-host.gpu = "nvidia"` provides it, and without the host
   use NixOS's usual `hardware.nvidia` with
   `services.xserver.videoDrivers = [ "nvidia" ]`. In `btop`, **5** shows
   or hides the GPU box. For AMD, nixpkgs' `btop` has `rocmSupport = true`
   (untested).
7. `sudo nixos-rebuild switch --flake /etc/nixos#lyrica`. The package
   builds lyricad, the CLI and the web UI, and `lyricad` starts setting
   up, as on Debian. Nothing prints the setup code at the rebuild:
   `lyrica admin setup-code`, as root, prints it with the addresses and
   the fingerprint. The first build fetches many
   sources at once; if the Caddy plugin fetch fails on a DNS timeout
   (`sum.golang.org`), run the same command again.
8. The first run below is the same. `lyrica` is on the system path and
   runs as her user with her state folder, as on Debian.
9. Instead of "Check the deploy", run `nix/check-host.sh` from a checkout
   of the repository, as root, after the first run (the configuration
   above installs no git, so
   `nix shell nixpkgs#git -c git clone https://github.com/xlc2022/lyrica`
   makes one, then `sudo lyrica/nix/check-host.sh`). It checks `lyricad`
   and Caddy, that her `tailscaled` answers on its socket, `NoNewPrivs`,
   the setuid `fusermount3`, Caddy's socket, `lyrica-update.path`, a
   sandbox and `pasta` as the `lyrica` user, the network self-test, the
   port and, when the module runs them, SearXNG, kiwix-serve and
   mcp-nixos, one line each, and ends with "All checks passed." or stops
   at the first failure.
10. The self-test runs at unlock, so `check-host.sh` misses it when she
    hasn't been unlocked yet (after `lyrica admin init` she starts
    locked). After the first unlock, run

    ```sh
    journalctl -u lyricad _SYSTEMD_INVOCATION_ID=$(systemctl show -p InvocationID --value lyricad) | grep 'network is off'
    ```

    It must print nothing. It reads only the current `lyricad` run, so
    lines from an earlier run in the same boot don't count.

Everything from "Save the passphrase" on applies unchanged. `lyricad` runs
from the profile `/nix/var/nix/profiles/lyrica`, and its first start sets
up the updater's repository as install.sh does (see "Updates from GitHub"
below); when the repository isn't public it makes `/etc/lyrica/deploy-key`
and logs where to add its `.pub`. Keep a scheduled Proxmox backup of the
VM, for the reason given there. Upgrading is `nix flake update lyrica` in
`/etc/nixos` and `nixos-rebuild switch` (`lyrica` is the input's name in
step 6's flake; if yours names it differently, `nix flake metadata` lists
the inputs), which restarts `lyricad` (which logs everyone out). Before
that start, when the package changed, her databases are snapshotted and
the profile moves to it; if the new package can't read them, the newest
snapshot it can read is restored. The package is rebuilt only when the
code it ships changed; a commit that touched only docs or tests reuses the
built one, and the restart is quick. The first rebuild from 2026-11-17 on
also builds OCRmyPDF and fpdf2 for her `pdf` skill, so it takes longer
once, and her sandbox tools grow by about 670 MiB (730 MiB with Noto Sans
CJK, her font for Chinese, from 2026-11-17). Updates and rollback
from "Upgrading" work on NixOS too. After an Update, run
`nix flake update lyrica` before your next `nixos-rebuild` for any reason:
the system flake's lock still names the older commit. lyricad keeps the
newer release anyway and logs it once ("the module's package (…) is older
than the running release (…)" in `journalctl -u lyricad`). For the same
reason, pinning the flake to an older commit doesn't take her back: use
Roll back. The home page header shows the commit that is running, as on
Debian.

### On Debian or Ubuntu

**From nothing.**

1. **Pick a release.** Debian 13 "trixie" (systemd 257) or Ubuntu Server
   26.04 LTS (inferred: systemd 256 or later; not checked). Saving the
   `self.db` passphrase needs systemd 256 or later
   (`systemd-creds encrypt --user`). Debian 12 and Ubuntu 24.04 work
   too, but she can't start unlocked: you type the passphrase on the unlock
   page after each start, and everything else is the same. Ubuntu 25.04 is
   end of life.
2. **The machine.** In a Proxmox LXC container, do the features in the
   section above first, then continue at step 4. In a Proxmox VM: machine
   type `q35`, BIOS default or `OVMF (UEFI)` with an EFI disk, CPU type
   `host`, a VirtIO SCSI disk and the sizes from "What the machine needs".
3. **Install the OS** from the Debian netinst or the Ubuntu Server ISO. At
   the software choice, pick only "SSH server" (Debian, plus "standard
   system utilities") or "Install OpenSSH server" (Ubuntu); no desktop.
   Reboot, log in over SSH, and become root (`su -` on Debian, `sudo -i`
   on Ubuntu).
4. **Update and add what the script expects to find.** The script checks
   for root, a git checkout and Node, and installs the rest itself. You
   need `git` to clone, and `curl` and `ca-certificates` for NodeSource:

   ```sh
   apt-get update && apt-get upgrade -y
   apt-get install -y git curl ca-certificates
   ```

   For the SearXNG the script offers (below), install Docker first; the
   script never installs it.

5. **Node.js 24**, 24.15 or later (22.22.2 or later on 22 still works),
   installed before the script runs (it checks and stops otherwise). CI and
   the NixOS package use 24. re2, which runs search patterns, needs those
   versions; the web UI's build (Vite 8) needs 22.12 or later. NodeSource's
   packages are one way:

   ```sh
   curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
   apt-get install -y nodejs
   node --version   # v24
   ```

   Keep Node on the newest 24 release: 24.22.3 fixes high-severity HTTP/2
   and TLS flaws, so on an older 24 run
   `apt-get update && apt-get install --only-upgrade nodejs` before her
   next update, which restarts `lyricad` on it. NixOS gets it with the
   next flake update and rebuild, and a model host with its next Update….

6. **Internet access** during the install: your Debian or Ubuntu mirror,
   npm, `proxy.golang.org` and `sum.golang.org` for the Caddy build,
   Playwright's download servers for headless Chromium, PyPI (`pypi.org`
   and `files.pythonhosted.org`) for the PDF tools,
   `raw.githubusercontent.com` for Tesseract's language files,
   `releases.nixos.org` for Nix, `pkgs.tailscale.com` when Tailscale isn't
   installed yet, and Docker Hub for the SearXNG image when you say yes to
   it. Updates later fetch from GitHub over HTTPS (over SSH with a deploy
   key if the repository isn't public).
7. As root, from a git checkout of the repository outside `/opt/lyrica`:

   ```sh
   git clone https://github.com/xlc2022/lyrica /root/lyrica
   cd /root/lyrica
   daemon/deploy/install.sh
   ```

A release is exactly one commit, so the script refuses a checkout with
uncommitted changes. It builds the web UI itself.

What `install.sh` does, in order. It first asks "Run SearXNG in Docker on
this machine for her web search? [Y/n]" (`LYRICA_SEARXNG=yes` or `no`
answers ahead; without a terminal the answer is no), then:

1. Installs the packages her sandboxes need: bubblewrap, gocryptfs, FUSE,
   passt, nftables, ImageMagick (the Files panel's thumbnails are made in
   the sandbox), ffmpeg (with ffprobe, so she can check and cut her
   clips), openssl, curl, unzip and rsync for itself, and
   build-essential, python3, git, openssh-client and jq for building
   releases and fetching updates, shellcheck to check her commands before
   they run, python3-venv for her clones' Python
   dependencies, python3-bs4, python3-lxml, python3-requests,
   python3-html5lib and python3-yaml as her sandbox's Python baseline for
   scraping and data work (her prompt names the ones present), ripgrep,
   file, bc, xxd, bsdextrautils (hexdump), zip, tree, fd-find, sqlite3,
   yq, poppler-utils (pdftotext), wget, lsof, strace and pandoc for her
   everyday commands, qpdf, tesseract-ocr, ocrmypdf, python3-pil,
   python3-reportlab, python3-pandas and python3-numpy for her `pdf`
   skill (with pdfplumber's and pypdf's pinned wheels and Tesseract's large
   English, Chinese and orientation files in her tool prefix), and `gh`
   and `tea` for threads with repositories (`tea` only where it is
   packaged; without it, Gitea and Forgejo accounts work through git
   alone). It makes her tool prefix, `/opt/lyrica/tools`: root-owned,
   mounted read-only into every sandbox with its `bin` first on the PATH,
   so programs installed only for her never touch the host's own `/usr`
   or `/usr/local`. There it installs Playwright's headless Chromium with
   the libraries it needs (`/opt/lyrica/tools/lib/chromium`), so her
   sandboxes can take screenshots, and OpenAI's Codex
   (`@openai/codex`, pinned) with `npm install -g --prefix
   /opt/lyrica/tools` for ChatGPT Images, and the official
   Nix binary tarball (pinned, in `/opt/lyrica/tools/lib/nix`) for Nix
   in her sandbox; if Codex or Nix fails it only prints a warning, while a
   failed Chromium install stops the script. IBM
   Plex, the web UI's and her screenshots' font, comes from apt
   (`fonts-ibm-plex`), and Noto Sans CJK for Chinese, Japanese and Korean
   (`fonts-noto-cjk`). An install from before 2026-11-01 had Chromium,
   Claude Code and Codex in `/usr/local`; this run moves Codex and
   removes the old Chromium and Codex. A Claude Code an earlier run put in her tool
   prefix is removed too (the Claude plan runs the copy that comes with
   Lyrica); one in `/usr/local`, yours or an old install's, stays until
   `uninstall.sh`. When
   Tailscale's binaries are missing it adds Tailscale's apt repository
   and installs `tailscale`; the package turns on the host's own
   `tailscaled`,
   and the script turns it off again unless it was on before.
2. Creates the `lyrica`, `lyrica-caddy` and `lyrica-build` system users
   and the `lyrica-clients` group.
   `lyricad` gets the `lyrica-caddy` group from its unit, so it alone can
   reach Caddy's admin socket. `lyrica-build` builds releases with no
   access to her data.
3. Installs the updater, its units, the bare repository
   `/opt/lyrica/repo.git`, and GitHub's pinned host key in
   `/etc/lyrica/known_hosts`. Its remote is the repository over HTTPS when
   GitHub answers without credentials; otherwise it is SSH, and the first
   time install.sh makes a deploy key in `/etc/lyrica/deploy-key` and
   prints its public half at the end.
4. Builds the checkout's commit, as `lyrica-build`, into
   `/opt/lyrica/releases/<commit>`, makes it root-owned and read-only, and
   points `/opt/lyrica/current` at it (`previous` at the one before). When
   `lyricad` was running another release, it lets turns finish, stops her
   and snapshots her databases first. `/var/lib/lyrica` is created for the
   `lyrica` user, mode 0700. It also installs the `lyrica` command in
   `/usr/local/bin`.
5. Builds Caddy with `xcaddy` from pinned versions of Go, xcaddy, Caddy and
   every DNS plugin in `daemon/src/web/providers.ts`, in a clean
   environment. This takes a few minutes the first time. Running the script
   again rebuilds only when a pin changed. It builds wireproxy (for
   Mullvad) with the same Go into `/usr/local/bin/wireproxy`.
6. Sets `net.ipv4.ip_nonlocal_bind=1`, so Caddy can bind a Tailscale address
   before Tailscale is up.
7. Installs, enables and starts `lyrica-caddy.service`,
   `lyrica-tailscaled.service` and `lyricad.service`, enables and
   starts `lyrica-update.path`, and enables `lyrica-probation.service`,
   which resumes an update's probation after a reboot. With a yes to
   SearXNG it also starts `lyrica-searxng.service` on `127.0.0.1:8888`
   ([searxng.md](searxng.md#set-up-by-installsh)), and with ZIM files in
   `LYRICA_ZIM_DIR` (`/var/lib/lyrica-kiwix`) `lyrica-kiwix.service` on
   `127.0.0.1:8889` ([wikipedia.md](wikipedia.md)). On an upgrade it
   restarts `lyricad`. On a fresh install `lyricad` starts setting up,
   and the script prints a one-time setup code, the addresses to open
   and the certificate's fingerprint (see "First run"), then the deploy
   key's public half if it made one (see "Updates from GitHub").

Running it again later installs the checkout's commit as a new release
(see "Upgrading").

**Updates from GitHub.** While the repository is public, updates fetch it
over HTTPS with no key, and there is nothing to add. LYRICA_REPO, set when
running install.sh, picks another repository; an SSH URL there uses the
deploy key. If install.sh printed a deploy key (after "The repository
didn't answer over HTTPS without credentials": it isn't public, or the
network was down, and then running install.sh again once it's up moves it
to HTTPS), add the printed line (also in `/etc/lyrica/deploy-key.pub`)
to the repository on GitHub under Settings, Deploy keys, without write
access. If the repository goes private later, fetches fail: run
install.sh again (on NixOS, `systemctl restart lyricad` after the failed
fetch), and add the deploy key it prints. An install from before
2026-11-07 keeps its SSH remote and key until install.sh runs again,
which moves it to HTTPS; the old deploy key can then come off the
repository.

**Keep a scheduled Proxmox backup of the container.** The updater
snapshots her databases, but it can't snapshot the container it runs in.

## First run

### Note the addresses and the fingerprint

Without `self.db`, `lyricad` runs **setting up**: it answers nothing but
the setup call, and serves HTTPS with a certificate of its own on port 7340
of the machine's LAN and Tailscale addresses. A fresh install ends by
printing what you need, and this prints it again until she is set up:

```sh
lyrica admin setup-code
```

```text
Setup code: XXXX-XXXX
Open:       https://<address>:7340
Certificate fingerprint (SHA-256), to compare with the browser's warning:
  <fingerprint>
```

`lyrica` (in `/usr/local/bin`, or on the system path on NixOS) runs the
CLI as the `lyrica` user with her state folder, from root or any sudoer,
so the files it makes are hers. It works from any folder: from one she
can't enter, such as your home, it runs from `/`. Every `lyrica admin …`
command in this guide works the same way from any shell. Each restart
while she is still setting up makes a new code.

### Set her up in the browser

Open one of the printed addresses from any machine on your network. The
browser warns about the certificate once; go on only if its SHA-256
fingerprint matches the one printed. The page is **Set up Lyrica**:

1. **Code and passphrase:** the setup code, a new `self.db` passphrase
   twice, and **Start unlocked**, which saves the passphrase (see "Save the
   passphrase" below). It is off, with the reason, where saving isn't
   available.
2. **Lyrica** (the step shows her name): her name, Lyrica by default.
3. **Administrator:** the first administrator's login, password, display
   name and pronouns. **Create** makes `self.db`, imports the persona seed
   from `persona/`, unlocks her and signs you in. A wrong code says so; too
   many wrong codes make you wait, longer each time.
4. **Tailnet** (or Skip): an auth key and hostname to put her on your
   tailnet, then whether to serve the web UI there too.
5. **Models** (or Skip): one shared endpoint, whose first chat model
   becomes the default.
6. **Done:** the addresses to open her at with the fingerprint, your
   login, the tailnet, and whether she starts locked. **Start a chat**.

`journalctl -u lyricad -f` shows her starting. No restart is needed.

The other way is a terminal: `lyrica admin init` asks for the passphrase,
her name and the first administrator (no code needed; passwords and
passphrases are read at hidden prompts, never passed as arguments, so it
needs a real terminal: over SSH, `ssh -t`), then
`systemctl restart lyricad`, and she starts locked. It does not set up the
tailnet or models: do those under Administration and Settings.

### Unlock her

After every restart without a saved passphrase she starts **locked**: the
API answers only the state and unlock calls, and the web UI serves its
unlock page. Enter the passphrase there, then log in. Three wrong
passphrases are free; after that each try waits twice as long as the last,
up to 15 minutes. A script that calls `POST /api/unlock` instead must send
an `Origin` header matching her address, or it gets `403`, and gets `429`
with `Retry-After` while a wait runs.

### Check the deploy

Two things to look at once she is unlocked:

- **The unit's hardening didn't break her tools.** The sandbox needs the
  setuid `fusermount3` and unprivileged user namespaces, so `lyricad` must
  run without `no_new_privs`:

  ```sh
  grep NoNewPrivs /proc/$(systemctl show -p MainPID --value lyricad)/status
  ```

  must print `NoNewPrivs: 0`. The unit keeps only `PrivateTmp` and
  `ProtectControlGroups`, plus `LimitCORE=0` so a crash leaves no core dump
  of her decrypted memory; the comment in `daemon/deploy/lyricad.service`
  lists what must stay off and why. The kernel can still write that memory
  to swap, so if the server has swap, encrypt it (on NixOS,
  `randomEncryption.enable = true` on its `swapDevices` entry).

- **The network self-test passed.** At unlock, `lyricad` starts a sandbox
  and checks that it can't undo its own firewall rules. If that fails, the
  journal says "network is off for every thread" with the reason, and
  Administration, Status shows it to administrators. Until it is
  fixed, her commands have no network at all; everything else works.
  After the first unlock,

  ```sh
  journalctl -u lyricad _SYSTEMD_INVOCATION_ID=$(systemctl show -p InvocationID --value lyricad) | grep 'network is off'
  ```

  must print nothing. A networked command runs in a user namespace inside
  the one `pasta` makes, so the host must allow nested user namespaces;
  where it doesn't, the reason reads "a networked sandbox didn't start".
  `sudo -u lyrica unshare -r unshare -r true` checks that alone: in a
  Proxmox LXC container it needs the `nesting` feature, and a
  `user.max_user_namespaces` of 0 refuses it.

### Save the passphrase

Under Administration, Start unlocked (administrators only; the user menu at
the foot of the sidebar opens Administration), enter the passphrase and
**Save**: it is sealed with `systemd-creds` into
`/var/lib/lyrica/credentials/`, and lyricad unseals it into memory at each
start with `systemd-creds decrypt --user`, so she comes up unlocked after a
reboot. If the saved file can't be decrypted, she starts locked; unlock by
hand. The button is disabled, with the reason, on a system where
`systemd-creds` isn't available. Forget it there to go back to unlocking
by hand. On Debian or Ubuntu, an install from before lyricad unsealed it
itself gets the new `lyricad.service` only from an `install.sh` run:
Updates never replace units, so an install that only takes Updates keeps
the old one, and Administration → Status says the unit is older than
the release. Run `install.sh` once before saving the passphrase: the old
unit has systemd unseal the file itself, which can fail and stop lyricad
from starting.

To change the passphrase later, use **Change passphrase…** under
Administration, Start unlocked: the current passphrase, then the new one
twice. She keeps running, and from then on only the new one unlocks her.
A saved Start unlocked passphrase is re-saved with the new one; if that
fails, the saved copy is removed and the page says so: save it again.
With lyricad stopped (`sudo systemctl stop lyricad`), `sudo lyrica admin
passphrase` does the same at hidden prompts, and says so if the saved
copy was removed; it refuses while lyricad runs. Then start lyricad
again. Old update snapshots of `self.db` keep opening with the old
passphrase.

Each user can likewise save their own data key under Settings, Unlock and
lock, so
their home workspace mounts at start and sleep can run for them without a
login.

An administrator can set any user's password with **Change password…** on
that user's row under Administration, Users, giving their own password too.
The user's data stays; they are logged out everywhere and told who set it
until they change it under Settings, Password.
This works because `self.db` keeps a recovery copy of each user's key, so
whoever holds the passphrase can open every user's data. A user created
before that copy existed gets it at their next login, or when their saved
key loads at start; until then, Change password… says they need to log in
once first.

To start her memory over, use **Wipe memory…** under Administration,
Reset: tick the box and give your password. It deletes every user's
threads, projects and memories in General and Private, with their thread
files and Nix stores; users, passwords, endpoints, models, settings and
her persona stay. Skills stay too while **Keep everyone's skills** is
ticked; untick it to delete them as well. If anything is running it sends
each a stop first and lists what it is waiting on, then lets the wipe go
ahead. With lyricad stopped, `sudo lyrica admin wipe` does the same at
prompts (the passphrase, an administrator's login and password, then
typing `wipe`), always deleting skills, and refuses while lyricad runs;
each user's thread files go at their next unlock. Backups and update
snapshots aren't wiped.

To remove someone from the server, use **Delete user…** on their row under
Administration, Users: tick the box and give your own password. Their
login, threads, projects, memories, files, portrait photos and settings
are deleted; threads they already shared stay with whoever accepted them.
You can't delete yourself, so an administrator always remains. If any of
their work is running it is stopped first. There is no export: a user who
wants to keep notes, pages or skills exports them from Memory or Settings,
Skills before they go. With lyricad stopped, `sudo lyrica admin user remove
<login>` does the same at prompts (the passphrase, an administrator's login
and password, then typing the login). Backups and update snapshots still
hold the user's encrypted data until they age out.

## Reach her from other machines

A fresh install starts in **Direct**: `lyricad` serves HTTPS itself on port
7340 of every LAN and Tailscale address, with its own certificate. When the
machine's addresses change, the next start makes a new certificate and logs
its fingerprint. Direct stays on until an administrator picks another mode
under Administration, **Web access**: Only this machine, Direct, Tailnet,
Built-in Caddy or A proxy elsewhere. The Tailscale addresses are the
machine's own, not hers: her own `tailscaled` has no interface, and a
connection to her tailnet address on port 7340 or 7342 lands on
`lyricad`'s plain HTTP listeners, so `https://` there never connects. Over
her tailnet, reach her through the **Tailnet** mode at
`https://<her MagicDNS name>/`, with no port; a plain `http://` request on
those ports is sent there once that mode is on, and otherwise answered
with one sentence saying to turn on Tailnet or Direct.

For a name of your own with a certificate browsers trust, use the built-in
Caddy:

1. Pick a name under a domain you control, such as `lyrica.example.net`, and
   point its DNS record at one of the addresses the page lists under
   **Serve on**: the machine's Tailscale address, or with split DNS its LAN
   address. Her own tailnet address works too: her tailscaled hands port
   443 there to Caddy on this machine's loopback, with **Tailnet name** on
   or off. A machine that isn't on a tailnet itself can serve the name on
   its LAN address only.
2. Make an API token at your DNS provider, limited to that one zone. The
   page lists the providers Caddy was built with (Cloudflare, Porkbun,
   Namecheap, Route 53, DigitalOcean, Hetzner, deSEC, Duck DNS) and how to
   scope each token. Lyrica keeps the token encrypted, but Caddy's own
   saved config holds it unencrypted in its own state folder (mode
   `0700`), so keep it limited.
3. In Web access choose **Built-in Caddy**, enter the name, tick the
   Tailscale and LAN addresses to serve on, pick the provider and paste the
   token, and apply. The certificate comes by DNS-01 challenge, so the
   machine needn't be reachable from the internet. A new name can take
   about 90 seconds; the page shows the certificate's state with the address
   it was read at, where the name's DNS record points as this machine resolves
   it, and Caddy's last error. To keep her ts.net name working too, leave
   **Tailnet name** on: it is on when you switch from Tailnet, and then
   both names reach her.

A change never locks you out: the old setup keeps serving until the new one
has a working certificate. The other mode, **A proxy elsewhere**, is for a
Caddy or other proxy elsewhere on your network; the page gives it a
Caddyfile snippet and a certificate to pin. Details are in
[docs/daemon.md](../daemon.md#web-access).

Caddy and Direct keep serving while `lyricad` is locked, so after a reboot
the unlock page is reachable.

Her own `tailscaled` runs from the install on, but on no tailnet until the
setup page or Administration, **Tailnet** joins one with an auth key. Then
the **Tailnet** mode in Web access serves her at her own ts.net name
through `tailscale serve` on its own, or, with **Tailnet name** on,
through Built-in Caddy beside its name. Leaving the tailnet turns off only
the ts.net name; Caddy's name keeps working. Every other port on her
tailnet address is forwarded to this machine's loopback, so a service you
add there is reachable from her tailnet too; a Tailscale ACL that allows
only port 443 to her closes that path. Details are in
[docs/daemon.md](../daemon.md#the-tailnet).

## Give her models

She has no model until you add one. Each user has two columns, **Private
threads** and **General threads**, each following a preset that maps tasks
(main conversation, subagents, titles, sleep, dictation, read aloud and so
on) to ordered lists of models; the first model that answers is used, and
private and local-only threads use the Private column only. Dictation in a
general thread uses the General column's list when it has one (a cloud
model such as OpenAI's `gpt-transcribe` is fine there: picking it is the
consent), otherwise the Private column's. An OpenAI-compatible endpoint's
models whose IDs contain `transcribe` or `whisper` are marked for Dictation
on their own; for another name, use **Add a model by hand** and tick
**Dictation**. See [docs/models.md](../models.md).

- **A cloud or OpenAI-compatible endpoint:** Models, Hosts and endpoints,
  **Add endpoint** (Name, Kind Custom, Base URL, API key, then the Local
  or Cloud checkbox). Shared endpoints, which every user can use, need an
  administrator. The same from a terminal:

  ```sh
  lyrica admin models endpoints add openrouter cloud https://openrouter.ai/api/v1 --shared
  lyrica admin models preset set general chat shared.openrouter/<model-id> --user ada
  lyrica admin models preset list --user ada
  ```

  Lyrica reads an endpoint's model list when it is added or edited and
  with **Read its models** in its ⋯ menu. **Read model lists daily**, a
  switch in the Hosts and endpoints header, on by default, also reads
  each list once a day, so new models
  appear and dropped ones go to Clean up; no model is called. Shared
  endpoints are read this way only for an administrator who leaves it on.
  To keep a model out of every list and picker, untick **Enabled** beside
  it in the endpoint's "N models" list (or untick **All** above the
  list, then tick the few you want; after a search, **All matches**
  switches just the matches); the setting survives a re-read of the
  list, and a list past twelve models gets a search box. That is the way
  to cut an OpenRouter sign-in down to a few models. When the endpoint
  stops offering models, **Remove missing models…** in its ⋯ drops every
  missing or gone one at once.

- **A model host** (a GPU machine of your own running the host stack):
  [model-hosts.md](model-hosts.md).
- **llama-server, LM Studio, KoboldCpp** on your network are plain local
  endpoints. A bare address and port such as `192.168.1.50:1234` is enough
  as the Base URL: Lyrica adds `http://` and `/v1`. Start llama-server
  and KoboldCpp with `--jinja` (KoboldCpp also `--jinja_tools`) for tool
  calling, and enter a context window by hand where the server doesn't
  report one (`endpoints model … --context`).

### Image models

Her `image` tool creates and edits pictures through a ChatGPT plan, an
OpenAI API key or confirmed recipes on a paired model host, and upscales
through host recipes only. It uses the `image.fast` (Fast images),
`image.create` (Quality images), `image.edit` and `image.upscale` task
lists; private and local-only threads always use the Private column's.
Each list is an ordered fallback: create takes the first entry that fits
and falls back down the list. A create goes down Fast images unless she
asks for quality, and Fast images reads Quality images' list until it has
its own. Results are saved in the
encrypted thread folder, with no prompt metadata.

**Use for** sets each image model to **Fast**, **Quality** or **Both** (the
default), and a request skips models set only for the other one; the
Fast images and Quality images lists show only models for their tier or
Both. It is saved at once. Hosts keep their recipe defaults for both;
OpenAI uses low or high quality. Set it in **Models → Image models**, in
the model's opened row: a host recipe, ChatGPT Images, or a key's model
once Generate is on.

To make images in the cloud, add an endpoint under Models, Hosts and
endpoints:

- **ChatGPT plan:** Add endpoint, Kind ChatGPT plan, and sign in. Images count
  against the plan's own limits. Edits with a mask skip the plan; edits
  without one work.
- **OpenAI API key:** Add endpoint, Kind Custom, Base URL
  `https://api.openai.com/v1`, select Cloud, and the key. The name
  defaults to **OpenAI**; you can rename it, and the examples below call
  it `openai-images`.

A signed-in ChatGPT plan shows one image model, **ChatGPT Images**, under
Cloud on Models, Image models. OpenAI doesn't let the plan's sign-in make
images, so ChatGPT Images runs your own Codex: under Settings, **Codex**,
choose **Sign in**, open the page it
shows, sign in to ChatGPT and enter the code. Images then come out of your
plan's Codex limits. For a key, open Image models, then **Other cloud
models** at the foot of the Cloud group, and tick **Generate** and
**Edit** for each model that supports them (`gpt-image-1`, for example).
Only the endpoint's owner, or an administrator for a shared endpoint, can
change them. To use the plan first and the key as a paid fallback, put
ChatGPT Images first in the General threads column's image lists and the
key's model after it.

Then put models in the lists, under Models, Tasks, or from a terminal
(`private` for the Private column, `general` for the General column). An
**Embeddings** model, from a model host, makes her recall search by
meaning as well as by words ("Recall by meaning" in
[model-hosts.md](model-hosts.md#recall-by-meaning)), and a **Reranking**
model then keeps only the memories that are about the message
([Reranking](model-hosts.md#reranking)):

```sh
lyrica admin models preset set general image.fast openai-images/gpt-image-1 --user ada
lyrica admin models preset set general image.create openai-images/gpt-image-1 --user ada
lyrica admin models preset set general image.edit openai-images/gpt-image-1 --user ada
lyrica admin models preset set private image.upscale '<host>/<recipe>' --user ada
```

When a model refuses, the image says it declined, and nothing falls back.
**Edit message** puts the request back in the composer while it is still
the last message, **Resend** asks the same model again, and **Try**
followed by a model name appears when an eligible model on another
endpoint follows it in the list. A retry checks portrait consent again and
doesn't change your task lists.

Add reference photos and choose their cloud setting in **Settings → Portrait
photos**. Ask once a day is the default; **Send today** allows them through
server-local midnight, and **Not today** declines the request.

Diagrams with exact layouts render offline with the headless Chromium and
fonts already in her sandbox (`install.sh` installs them; on NixOS they are
in the default `sandboxPackages`, so keep them if you override it). An
install from before them gets them on its next `install.sh` run or rebuild.
No GPU is needed: see
[docs/workspace.md](../workspace.md#images-and-portrait-photos).

## Give her folders and a network

Her `read`, `write`, `edit` and `bash` run in a sandbox that sees only the
folders a thread was granted, chosen from lists an administrator sets per
user and per pool (general or private). Without any, she can work only in
each thread's own folder in the user's encrypted home workspace.

```sh
lyrica admin grants add --user ada --pool general /srv/shared/notes
lyrica admin grants list --user ada
```

The folder must be a real directory with no symlinks on its path, readable
by the `lyrica` user (through its group or an ACL for anything she should
write), and may not be in both pools. `/opt/lyrica`, the updater's state,
the snapshots and her `tailscaled`'s folders (`/var/lib/lyrica-tailscale`,
`/run/lyrica-tailscale`) can never be granted. The same lists are under
Administration, Users.

Network defaults are per user and pool: general threads start with internet
on and local services off, private threads with both off, and uploads on.
Turning **Uploads** off lets her commands and browser only read from the
internet, through Lyrica's own relay. Turning **Mullvad** on (off by default)
sends her commands, fetches and browser out only through Mullvad, once an
administrator has set it up (below). Turning **Page reader** on (off by default) has
another model read each page she fetches and give her only its answer. Change
them under Settings, Network (the default mode and Allow bypass are under
Settings, Permissions, and Fallback's default in Models, Tasks), or with `lyrica admin net` (for example `lyrica admin net set --user ada
--pool general uploads off`). Each
thread can narrow or widen its own from the thread settings drawer.

## Give her web search

Her `web_search` asks one SearXNG. On NixOS the module runs one unless
`services.lyrica.searxng = false`. On Debian or Ubuntu, `install.sh` asks
whether to run one in Docker on the same machine. Either way the address
fills in under Administration, **Web search** for you. Otherwise host
one and give its address there. It says **Reachable** once a test search
works: [searxng.md](searxng.md). Every thread with the Web search switch
on can then search, private ones included (the engines see the query,
never who asked). `web_fetch` reads a page with `curl` inside the thread's
sandbox, so its network switches decide what it reaches. `browse`, behind
the same switch, lets her click through a page, fill in fields and log
in, in a browser of the thread's own under the same network switches;
it needs Chromium and node in the sandbox, which the install provides.
She asks you before she sends a form. **Tick bot checks**, in the same
section and off by default, lets her tick a simple "I'm not a robot"
check box on a page she browses; off, she is told nothing about them.

An offline copy of Wikipedia makes both work without the internet:
download a ZIM file into a folder, point `services.lyrica.zimDir` or
`LYRICA_ZIM_DIR` at it, and its address fills in as the **Kiwix address**
of the same section: [wikipedia.md](wikipedia.md).

## Send her browsing through Mullvad

A thread with the **Mullvad** switch on reaches the internet only through
Mullvad, so the sites she visits see Mullvad's address, not your server's.
Lyrica runs one WireGuard tunnel for every such thread with wireproxy, a
userspace WireGuard client (NixOS: from nixpkgs, on lyricad's PATH;
Debian: `install.sh` builds it into `/usr/local/bin/wireproxy`). Nothing
else on the machine goes through it.

1. On mullvad.net, open **WireGuard configuration**
   (mullvad.net/account/wireguard-config), generate a key, pick one
   server, and download its `.conf`. It takes one of the account's five
   devices.
2. Under Administration, **Web search**, press Mullvad's **Set up…**,
   paste the file's text into **WireGuard configuration**, and **Save**.
   Its line says **Connected** with the city once Mullvad's own check sees
   the tunnel.
3. Turn **Mullvad** on per thread in its settings drawer, or as a default
   under Settings, **Network**. **SearXNG through Mullvad**, under
   Administration, **Web search**, sends her searches through it too; some engines refuse
   Mullvad's addresses.

While the tunnel is down, a thread with Mullvad on has no internet: it is
never sent from your own address instead. **Remove…** deletes the
configuration (the device stays on your Mullvad account until you remove
it there).

## Give her Nix and NixOS lookups

On NixOS, mcp-nixos is an MCP server that looks up NixOS packages and
options, Home Manager options, flakes and Nix function docs, and reads the
machine's own flake inputs and Nix store. To run it:

1. Add `services.lyrica.mcpNixos = true;` beside
   `services.lyrica.enable = true;` in the modules list of
   `/etc/nixos/flake.nix` (step 6 of the NixOS install), or wherever your system sets
   `services.lyrica.enable`.
2. `sudo nixos-rebuild switch --flake /etc/nixos#lyrica`.
3. Add it under Settings, **MCP servers** as a General server at
   `http://127.0.0.1:8001/mcp`, then grant it to the threads or projects
   that should have it.

Details: [nixos-mcp.md](nixos-mcp.md).

## Give her eBay

eBay's own MCP server searches listings and reads item details through
eBay's public APIs, read-only, with a free eBay developer keyset. It runs
as a command in the thread's sandbox: on NixOS `services.lyrica.ebayMcp =
true` installs it among her sandbox tools, on Debian `npm install -g
--prefix /opt/lyrica/tools @ebay/npm-public-api-mcp` does. Then add it
under Settings, **MCP servers** as the command `ebay-mcp-server` with
the keyset in its Environment field: [ebay-mcp.md](ebay-mcp.md).

## Give her repositories

She works on code in Git repositories the way Claude's project threads do.
Each user adds their accounts under Settings, **Git accounts** (GitHub,
Forgejo, Gitea or Other): a host, the account's login and a token, checked
against the host before it is saved, in one pool. A GitHub account is
general only; a private account must be on a host on your own network,
unless you confirm adding it anyway.
Make each token fine-grained, for the repositories she works on, with no
admin rights: **Contents** and **Pull requests** read and write for most
work. For her own repository she also needs **Issues** read and write and
**Actions** read. A fine-grained token can't write to a repository that
another personal account owns, such as her own code under your account:
for a public one, use a classic token with only `public_repo`
([workspace.md](../workspace.md#her-own-code)). That token reaches every
public repository her account can write to, so keep her account a
collaborator on that one repository only. The token stays in `lyricad`
and never enters her sandbox, but every command in a thread that has the
repository can use it on that host.

A Forgejo or Gitea needs a publicly trusted certificate, such as one
from Let's Encrypt or from `tailscale cert` (Tailscale Serve uses it).
One whose certificate comes from your own authority can't be added yet:
`lyricad` checks the account against the host and trusts only Node's own
list of authorities.

A Forgejo or Gitea account whose host is on her own network shows a
**Webhook** section in the account's drawer: a URL on her tailnet address
and a secret, one per account. To have the forge wake her when a pull
request changes, instead of waiting for the next poll (every 2 minutes),
add that URL and secret as a webhook on the repository:

- Keep the content type `application/json`. A form-encoded body is
  refused.
- Choose the pull request, pull request reviewed, pull request comment
  and status events. For a day after a repository's last webhook, she
  polls it only every 10 minutes, so an event left out can wait that
  long.
- The forge machine must be on her tailnet, because the URL is her
  tailnet name.
- Forgejo and Gitea refuse to deliver to a private address unless the
  forge's `app.ini` allows it. Add her tailnet name or `100.64.0.0/10`
  to `[webhook] ALLOWED_HOST_LIST`, keeping `external` in the list if
  the forge sends other webhooks to public hosts (for example
  `ALLOWED_HOST_LIST = external,100.64.0.0/10`), then restart the forge.

GitHub stays on polling, and its account drawer has no Webhook section.

A project's **Repositories** row (Project settings → Access) and
the thread drawer list which repositories a thread has. Each thread clones
its own copy into `/workspace/repos`, and `gh` and `tea` there use the
right account by themselves. Details are in
[docs/workspace.md](../workspace.md#git-accounts-and-repositories).

Each clone gets its dependencies installed in the sandbox: the project's
**Install** command (Project settings → Code) when one is set,
otherwise the lockfile picks npm, pnpm, yarn, uv or a Python `.venv`
([docs/workspace.md](../workspace.md#dependencies)). npm and Python's
venv are already there (`install.sh` installs `python3-venv`; an older
install gets it on its next `install.sh` run); for the others, put the
installer where her sandbox sees it. On NixOS, add
`pnpm`, `yarn` or `uv` to `sandboxPackages`. On Debian or Ubuntu,
install it into her tool prefix (`npm install -g --prefix
/opt/lyrica/tools pnpm`, or a binary in `/opt/lyrica/tools/bin`), which
keeps the host's own `/usr` as it is; anything under `/usr` works too.
Until then her turn is told "dependencies didn't install", with "a
program it needs isn't installed in the sandbox" when the installer is
missing.

In code mode she reads each checkout's `AGENTS.md` (or `CLAUDE.md`) and
follows its rules. To make a project's code threads prove their work, list
its commands under **Checks** in Project settings → Code, for example
`npm run typecheck` and `npm test` (at most 8). When a code thread ends a
turn that changed files, each check runs in her sandbox in each checkout,
with 10 minutes each, and the thread shows **Checks** passed or failed. A
failure goes back to her to fix, up to 3 rounds; after that she reports it
as not done, and in a project the project chat is told which checks fail. Details are in
[docs/workspace.md](../workspace.md#project-checks).

After the checks, her code model can also judge her reply against what
the turn's tools showed, and send her back once or twice when "done"
isn't shown; the thread then shows an **Evidence** notice, **checked** or
**not shown**, beside Checks. **Evidence judge**, beside Code mode in the
thread drawer and in Project settings → Threads, picks when:
**Off**, the default, never judges; **Automatic (local models only)**
judges only when the code model is local; **On** judges on a cloud model
too, which spends its tokens ([docs/workspace.md](../workspace.md#the-evidence-judge)).

For her own code, the one-time setup on GitHub (her account as a
collaborator, its token as a Git account, rules for `main` and her
`lyrica/*` branches, CODEOWNERS) is in
[docs/workspace.md](../workspace.md#her-own-code). Each deployment that
works on her own code has a GitHub account of its own; running it on a
development deployment and the one you use side by side is in
[docs/briefs/lyrica-project.md](../briefs/lyrica-project.md#more-than-one-deployment).

## Give her Claude on your Claude plan

She can use Claude as a chat model on your own Claude plan. Lyrica runs
Anthropic's own Claude Code program on this server for each answer, and
Claude Code keeps your sign-in itself: Lyrica never sees or stores it.

1. Open Models, **Hosts and endpoints**, then **Add endpoint**, and pick
   Kind **Claude plan**.
2. Press **Sign in with Claude**. Anthropic's page opens in a new tab (or
   open it with the **Sign-in page** link); approve there, copy the code
   it shows, paste it into **Code** and press **Finish**. Your home
   workspace must be mounted. **Not installed** in place of the button
   means Lyrica finds no Claude Code on this server: on NixOS, check
   `claudeCodePackage`.
3. Claude's models join your lists like any cloud model's. A subagent
   step that asks for Claude by name runs on them; a paid Claude model
   from an API key is used only when you say so.

It is a cloud model: private threads and local-only threads never use it.
**Plain prompt**, under the endpoint's Edit, sends Claude none of her
prompt, so its answers lose her persona, pinned messages and automatic
recall but may cache better; her tools still work. **Sign out** in the
row's ⋯ signs Claude Code out, and **Sign in again** there signs it back
in. Details are in
[docs/models.md](../models.md#claude-on-the-users-plan).

## Give her another computer

A **machine** is one of your other computers that she works on over SSH,
with a dedicated account there, in one pool (general or private) and with
a **mode limit** she can't exceed on it (Ask, Accept edits or Auto; new
machines start at Ask). The Add machine page in Settings can also log
her in as your own account (**Account: Mine**), after warnings and typing
the machine's name; the command below always uses a dedicated one. The
reference is [docs/workspace.md](../workspace.md#machines).

```sh
lyrica admin ssh add --user ada office ada-lyrica@office.lan --pool general --limit ask
```

(`--root <path>` limits her reads and writes there.) It runs in three
steps:

1. She makes a key pair and prints the setup to paste **on the machine as
   a user with sudo** (on a machine without sudo, install it first, or
   paste it as root with each `sudo ` removed): the account, made with
   `useradd` if the machine doesn't have it yet (password `*`, so only her
   key logs in; on NixOS choose **System: NixOS**, which gives a module
   for your configuration and a rebuild instead of this block; pasted on
NixOS, this block stops before changing anything and says so; and on
   Alpine or another system without `useradd` or `/bin/bash`, make the
   account yourself first), her public key into
   `/etc/ssh/authorized_keys/<account>`, a file only root can change
   (beside any key already there), with a `Match User` block in
   `/etc/ssh/sshd_config.d/lyrica-<account>.conf`, then `sshd -t &&
   systemctl reload ssh`, or `sshd` where the unit has that name, or
   `rc-service sshd reload` on OpenRC; where `ssh.socket` holds port 22
   (Ubuntu 22.10 and later, some Debian and Proxmox container images) it
   runs `systemctl try-restart ssh.service` instead, because a reload
   there kills sshd. If an older setup already left `ssh.service` failed
   there, `systemctl stop ssh.service && systemctl restart ssh.socket`
   brings logins back. The key
   line is `restrict` (no forwarding, agent or pty) and names no `from=`
   addresses, so her server can move network without locking her out;
   running the setup again replaces any older line for the same key. If
   she should run any command as root there, it also prints an optional
   command, only for when you really trust the models you'll run, adding
   `<account> ALL=(root) NOPASSWD: ALL` to `/etc/sudoers.d/lyrica`,
   checked by `visudo -c`. For exact commands only, the Add machine page
   in Settings has a box per command and builds the same kind of command
   from them. A third optional command, **Sudo, with password**, has you
   choose a password for her account at a `passwd` prompt (SSH logins
   can't use it) and adds `<account> ALL=(root) ALL`: you then type that
   password on a root step's card and press Run for each one, optionally
   keeping it in memory for up to an hour. It never reaches the chat, and
   her ordinary commands don't see it, but a process of her account set up
   to catch it could: it guards against mistakes, not against a model set
   on getting root. Exact commands, or root steps in your own terminal, are
   stronger. A root step
   she can't run there comes to you on a card, to run with your password
   or in your own terminal. When the card offers sudoers lines, it also
   carries one command to paste on the machine: it adds them, keeps the
   file's other lines and installs the result only once `visudo -c`
   passes, so you never open an editor. On a NixOS machine it offers a
   module instead (`security.sudo.extraRules`) to add to your
   configuration's imports, then `sudo nixos-rebuild switch`; exact
   commands there name programs under `/run/current-system/sw`.
2. Press Enter. She connects, prints the machine's host key fingerprint
   and whether her key was accepted, and asks you to confirm the
   fingerprint. Compare it with what the machine prints:

   ```sh
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
   ```

   Nothing is saved until you say yes. A private machine whose address
   resolves outside your network asks for a second confirmation.
3. Threads grant the machine like a folder, and her tools take it as a
   target. A command that could wreck the machine (deleting `/` or a home
   folder, `mkfs`, `dd` onto a device, `shutdown` and the like) always
   asks with a warning, whatever the mode. A recursive delete, a force
   push and git commands that throw work away (`reset --hard`, `clean`,
   deleting a branch or stash) ask too, and in her own sandbox as well,
   unless a user has turned on **Allow bypass** (Settings, Permissions, New
   threads) and put the thread in **Bypass permissions**. On a machine
   they always ask. While Allow bypass is on, each MCP server's drawer
   (Settings, MCP servers) has its own **Allow bypass**, off by default
   and asking first: those threads then use that server's tools that
   change things without asking. Forms, attachments and open-world tools
   still ask, and turning Allow bypass off makes every server ask again.

The same three steps are in the web UI under Settings, Machines, **Add
machine** (SSH or Proxmox); nothing is saved there before you confirm the
fingerprint either. Each machine's row shows whether she can reach it, and
its ⋯ menu has Replace key and Remove, and Use anyway while she is kept
from a private machine because its address has left your network. You can
also ask her in any thread how to add a machine: she takes you through
that page step by step and says what its setup block does. She can't add
one herself, and she never asks for the key or token in chat; if she does,
don't give it.

The machine needs OpenSSH 9.6 or later, or a distribution build with the
Terrapin fix (strict key exchange); adding an older one fails with "the
server doesn't offer strict key exchange; update its OpenSSH". On Lyrica's
side, each SSH connection runs in a sandbox of its own, so machines need
`bwrap`, `pasta`, `nft`, `unshare` and `bash` on her host (the install
script installs them, and NixOS's module brings its own) and a passed
network self-test: when the journal says "network is off for every
thread", every machine call fails too, with nothing to fall back to. If a
machine's host key ever changes, every call fails until you confirm the
new key (Replace key in its ⋯ menu). When her login fails there, as on a
reinstalled machine, or one added before 2026-11-16 (its key line is
pinned to her server's old addresses) after her server moves network, the
page shows her key's setup block again to run and **Test**; **New key
pair** makes a fresh pair instead, and the old key line stays on the
machine until you remove it by hand. `lyrica admin ssh list --user ada` shows each
machine's pool, limit and confirmed key, and `ssh remove --user ada <name>`
takes one away.
Removing one under Settings, Machines leaves the machine as it is, but its
dialog offers commands to paste there that take away her key line, her
sudoers lines or her whole account (on your own account, only the key);
Lyrica runs none of them. On a machine added as **System: NixOS** the sudo
blocks are `security.sudo.extraRules` in the same module, and removing it
means taking the module out of your configuration and rebuilding (NixOS
then removes her account, key and sudo), plus deleting her home folder,
which NixOS keeps. SSH targets added before machines existed became
general machines at Ask; one that had never connected has no confirmed key
and must be added again (`ssh remove --user ada <name>`, then `add`). The same cure
applies to a machine added before 2026-10-11 that never connects, even
though its setup was run: about one key in 256 made before #96 was one
OpenSSH could not load, and saved keys are not checked.

## Give her a Proxmox node

A **Proxmox machine** is a Proxmox VE node or cluster she reaches over its
HTTPS API with a token, never a shell: she can list VMs and containers,
read their status and snapshots, and start, shut down, stop or reboot the
ones the token may. Nothing else (no destroy, create, console or snapshot
changes), and her file and shell tools refuse it. It lives in the same
list as SSH machines, with a pool and a mode limit. The reference is
[docs/workspace.md](../workspace.md#proxmox).

**The Proxmox that runs Lyrica's own VM or container is refused**, on
purpose, and there is no way to add it yet. She tells which sign gave it
away (its address is this computer or its gateway, or a guest there has
this computer's name or MAC address).

1. On the Proxmox node, as root, make her a user, a role that can only
   see and power VMs, and a privilege-separated token:

   ```sh
   pveum user add lyrica@pve --comment Lyrica
   pveum role add LyricaPower --privs "VM.Audit VM.PowerMgmt"
   pveum user token add lyrica@pve agent --privsep 1
   ```

   The last command prints the token's secret once. The token she takes
   is `lyrica@pve!agent=<that secret>`.
2. Grant reads everywhere and power only on the VMs she may manage, one
   `/vms/<id>` at a time or a `/pool/<name>`. A separated token has only
   what both it and its user have, so both get each role:

   ```sh
   pveum acl modify / --roles PVEAuditor --users lyrica@pve --tokens 'lyrica@pve!agent'
   pveum acl modify /vms/101 --roles LyricaPower --users lyrica@pve --tokens 'lyrica@pve!agent'
   ```

   Never give her `PVEVMUser` (its console and guest-agent rights run code
   inside the guests) or `Sys.PowerMgmt`.

   To use your own Proxmox user instead of `lyrica@pve`, choose
   **Account: Mine** on the page and name the user (`root@pam`, say): the
   block it prints then makes only a privilege-separated token on that
   user with the same two roles, so the token has those rights and no more,
   whatever your user may do. The token she takes is then
   `root@pam!lyrica=<its secret>`. The page lists what that means before
   you can confirm. It refuses a token on any other user, and one that
   can do more than see and power VMs (made without privilege separation,
   say), naming what it found.
3. Note the node's certificate fingerprint, to compare in the next step:

   ```sh
   openssl x509 -noout -fingerprint -sha256 -in /etc/pve/local/pveproxy-ssl.pem
   ```

   (`pve-ssl.pem` in the same folder if there is no `pveproxy-ssl.pem`.)
4. On Lyrica's machine:

   ```sh
   lyrica admin proxmox add --user ada hypervisor https://pve.lan:8006 --pool general --limit ask
   ```

   It prints the setup above again, shows the certificate's fingerprint
   and asks you to confirm it, then asks for the token at a hidden prompt.
   The token is not sent anywhere until the fingerprint is confirmed, and
   the machine is saved only once the token works. A private machine whose
   address resolves outside your network asks a second time.

Threads grant it like any machine. Listing, status and snapshots never
ask; start and shutdown ask like a command under the thread's mode and the
machine's limit; stop and reboot always ask with a warning. If the node's
certificate changes (Proxmox renews it), every call fails until you confirm
the new fingerprint (Replace key in the row's ⋯ menu under Settings,
Machines, which takes a new token too; or `ssh remove --user ada <name>`, then
`proxmox add` again). Add machine there, with Proxmox as the kind, is the
same as the command. `lyrica admin ssh list --user ada` shows Proxmox machines with
the SSH ones, and `ssh remove --user ada <name>` takes one away. Removing one under
Settings offers the `pveum` commands to delete her token there, and her
user if it was made for her.

## Get pushes on your phone

She can push a short note to an [ntfy](https://ntfy.sh) topic when
something waits on you: a question, a permission, a share, a persona change
or a thread. Pushes say only that, such as "A question is waiting." or
"3 things are waiting.", never message text. Each user sets their own.

1. Install the ntfy app on your phone and subscribe to a topic name nobody
   could guess. On ntfy.sh the topic is the only secret.
2. In Lyrica, **Settings → Push** (after Appearance), enter the topic's
   **URL**, such as `https://ntfy.sh/<topic>`. For a private ntfy server
   that needs a login, put an access token in **Token**; it is sent as a
   Bearer token.
3. Leave **Include a link** off unless you want tapping the push to open
   Notifications. It gives the receiver this server's address.
4. **Save**, then **Send a test**. It shows **Sent**, or the receiver's
   status and reason. A failed push shows "Last push failed at" with the
   time and status until the next one succeeds.

Other users need a public HTTPS host. An administrator may also use an
ntfy server on your own network (private addresses or the tailnet), over
HTTP too. Loopback, link-local, this machine and the front door are always
refused. To replace the destination, enter the full URL and token again;
**Turn off** removes it.

## Day to day

- **Logs:** `journalctl -u lyricad`, `journalctl -u lyrica-caddy` and
  `journalctl -u lyrica-tailscaled`. Each request logs one line with the
  route pattern and status; never message or memory text. Caddy's TLS
  errors go to `/run/lyrica-caddy/tls.log` instead of the journal, since a
  DNS plugin can quote its token in one.
- **Kernel updates matter for the built-in Caddy.** It takes HTTPS from the
  network, so a kernel TCP bug reaches it first (CVE-2026-98432, fixed in
  Linux 6.1.190, 6.12.113 and 6.18.56; Debian 13's `linux-image` 6.12.113-1
  and Debian 12's 6.1.190-1 have it). Keep the kernel current and reboot
  into it: `apt upgrade` on Debian, `nix flake update` and
  `nixos-rebuild switch` on NixOS. Caddy's unit turns Multipath TCP off,
  which closes the shown attack path but doesn't fix the kernel.
- **Restart:** `systemctl restart lyricad`. On stop she ends every turn and
  sleep, unmounts home workspaces and drops keys. With no saved passphrase,
  she comes back locked; browser sessions don't survive a restart, so
  everyone logs in again.
- **From a terminal:** `lyrica chat` talks to her and `lyrica mem`
  browses and edits memory, both asking for your Lyrica login and
  password and keeping nothing on disk. Root can run them as they are. To
  let another account run them, add it to the `lyrica-clients` group
  (`usermod -aG lyrica-clients <account>` on Debian and Ubuntu, or
  `"lyrica-clients"` in `users.users.<account>.extraGroups` on NixOS),
  then log out and back in. The commands are in
  [daemon.md](../daemon.md#terminal-clients).
- **Her name** is under Administration, Agent name, Name. Memories and threads
  written so far keep the old one.
- **Sleep** runs at `sleep.time` (04:00 by default; Administration,
  Sleep), in each user's own time zone (Settings, Profile, Time zone; the
  server's until their browser sets it), for every user whose key is
  available. Each user can give a pool its own time, or set it to Only when
  I ask, with Change… on that pool's card on the Sleep page.
  The night's chores (model cleanup, the workspace sweep, resolving idle
  project threads) run at the same time in the server's zone. The
  **Sleep** page in the sidebar shows each night's runs and has **Sleep
  now**.
- **Where the data is:** everything is under `/var/lib/lyrica`. `self.db`
  and each `users/<id>/` directory are encrypted at rest; a copy made while
  the service is stopped is a backup, and useless without the passphrase.
  With it, every user's data opens through the recovery copies, so keep the
  passphrase as carefully as the backup. The updater's snapshots are in
  `/var/lib/lyrica-snapshots`, readable by root only. It keeps the last
  three, and any taken before a release that drops old schema stay until a
  later such release has passed probation and they are 30 days old. A
  restore keeps the databases it replaced in a `<time>-set-aside` folder
  there, kept the same way.
- **Updates:** an update is an annotated `update/<name>` tag on a `main`
  commit, whose message is the update note. Administration, **Updates**
  shows the running version and the newest note; **Check** looks for one
  and **Update** installs it. Tick **Latest merge** to install the newest
  commit on `main` instead, without waiting for a tag: it went through
  review, but nobody has tagged it as a release yet, so it is less tested.
  From a terminal, as root:

  ```sh
  lyrica-update --tag update/<name>
  lyrica-update --commit <whole commit on main>   # the latest merge
  ```

  It fetches from GitHub, builds the release as `lyrica-build`,
  smoke-tests it in a scratch home, lets running turns finish (up to 10
  minutes, or it changes nothing), stops `lyricad`, snapshots her
  databases, switches and starts her. She is then on probation until she
  has been unlocked for 10 minutes with every health check passing, so
  without a saved passphrase someone has to unlock her. A failed check or a
  crash loop rolls back by itself, and Notifications says so for a week.
  A reboot during probation starts it over at boot
  (`lyrica-probation.service`), so the 10 minutes count again from the
  next unlock; if another release is running by then (a rebuild or a
  rollback), that probation just ends. An install from before the unit
  existed gets it on its next `install.sh` run, NixOS on its next
  rebuild; an Update doesn't add it. The Updates page shows each step;
  the updater's state is in `/var/lib/lyrica-update`. An update installs
  no packages: when a release needs a new one, install it by hand or run
  `install.sh` from a checkout. Node is one: releases since 2026-10-29 need
  22.12 or later, and on an older Node the update's build fails and she
  stays on the running release; releases from 2026-11-16 need 24.15 or
  later (22.22.2 on 22). So upgrade Node first (NodeSource, as in
  "On Debian or Ubuntu"). shellcheck is another, from 2026-11-10: until
  it is installed (`apt-get install shellcheck` on Debian; on NixOS the
  next flake update and `nixos-rebuild switch`, since the module puts it
  on lyricad's PATH) her commands aren't checked before they run, and
  nothing else changes. On Debian and
  Ubuntu, Administration → Status reports any installed units that
  differ from the new release or are missing; run `install.sh` from a
  current checkout to update them. Updates never rewrite units, since
  `lyricad.service` defines her confinement. NixOS units are managed by
  its module instead. If Check or Update fails with "The
  updater hasn't started", `systemctl status lyrica-update.path` and
  `journalctl -u lyrica-update` say why; a fetch that hangs gives up after
  10 minutes. The updater itself changes only when `install.sh` runs again
  (NixOS: a rebuild), never through an update.
- **Rollback:** under Updates, **Roll back** in a kept release's ⋯ goes
  back to it. As root, `lyrica-rollback` goes back to the previous
  release, or `lyrica-rollback <commit>` to another kept one, older or
  newer. When that
  release can't read her databases, it restores the newest snapshot it can
  read, asking first (`--yes` skips the question), or refuses and names the
  oldest release it could go back to. Going back to a release from before
  2026-11-12 with Built-in Caddy and **Tailnet name** both on leaves her
  ts.net name dead until you turn **Tailnet name** off and on again in Web
  access; Caddy's own name keeps working.
- **Upgrading from a checkout** (Debian or Ubuntu; on NixOS it is the
  flake update in "On NixOS"): this is the way to bring an older install
  up to date by hand, and the only way to get new packages and units,
  since an Update installs neither. As root:

  ```sh
  cd /root/lyrica && git pull
  daemon/deploy/install.sh
  ```

  The script installs that commit as a release the same way: turns finish, a
  snapshot, the switch and a restart, which logs everyone out. It rebuilds
  Caddy only if a pin changed, and installs whatever packages, units and
  tools the install is missing, so one run catches up an install of any age.
  Check Node first: releases from 2026-11-16 need 24.15 or later, or 22.22.2
  on 22 (NodeSource, as in "On Debian or Ubuntu"). What one run brings to an
  older install:

  - **Before releases** (no `/opt/lyrica/releases`): the old `lyricad`
    has no update socket, so the run can't wait for turns: stop
    `lyricad` first, or let turns finish. It moves the old code to
    `/opt/lyrica/before-releases`; delete that once the new release runs.
  - **Before 2026-10-11:** the `lyrica` command and ImageMagick; until
    then the Files panel shows images themselves instead of thumbnails.
  - **Before 2026-10-12:** `gh`, and `tea` where it is packaged, for
    threads with repositories.
  - **Before Tailscale was added:** Tailscale and her `tailscaled`; the
    install keeps its web access as it was, and Direct comes only with a
    fresh install.
  - **Before 2026-10-31:** her `tailscaled` unit gains `--statedir`, which
    Web access, Tailnet needs for its certificate. A SearXNG that
    `install.sh` set up keeps its old `settings.yml`, so its engines rest
    for up to a day after one CAPTCHA: copy the new sections in by hand
    ([searxng.md](searxng.md#engines-that-refuse)).
  - **Before 2026-11-01:** headless Chromium and Codex move from
    `/usr/local` into her tool prefix `/opt/lyrica/tools`, and their old
    copies are removed.
  - **Before 2026-11-07:** the `lyrica-clients` group and the
    `/run/lyrica-clients` folder for `lyrica chat` and `lyrica mem` from
    other accounts; until then she starts without that socket.
  - **Before 2026-11-08:** an updater that gives up a fetch after 10
    minutes and always records how Check or Update ended (until then a
    fetch that hangs is never stopped), and a built-in Caddy unit that
    turns Multipath TCP off (`GODEBUG=multipathtcp=0`); restart
    `lyrica-caddy` after the run.
  - **Before 2026-11-10:** shellcheck, which checks her bash commands
    before they run; until then they run unchecked.
  - **Before 2026-11-11:** Nix for her sandbox (`nix build`, `nix
    develop`), from a pinned tarball in `/opt/lyrica/tools/lib/nix`; until
    then her sandbox has no `nix`.
  - **Before 2026-11-15:** `LimitCORE=0` in `lyricad`'s unit, so a crash
    leaves no core dump of her decrypted memory; until then the system's
    core dump setting decides.
  - **Before 2026-11-17:** the PDF tools her `pdf` skill uses: qpdf,
    Tesseract with OCRmyPDF, python3-pil, python3-reportlab, python3-pandas
    and python3-numpy, then pdfplumber and pypdf (pinned wheels in
    `/opt/lyrica/tools/lib/python`) and Tesseract's large English, Chinese
    and orientation files (in `/opt/lyrica/tools/share/tessdata`, about
    130 MiB); until then she has only `pdftotext` and poppler's other tools
    for PDFs. About 380 MiB in all. Also `fonts-noto-cjk` (about 90 MiB),
    so what she renders shows Chinese, Japanese and Korean; until then
    those come out as boxes.
  - **Before 2026-11-22:** her `tailscaled` unit gains
    `--no-logs-no-support`, so her device sends Tailscale no client logs
    (and Tailscale support can't read them). The run rewrites the unit but
    doesn't restart it: run `systemctl restart lyrica-tailscaled`
    afterwards, or reboot.
  - **Before 2026-12-04:** Claude Code leaves her tool prefix (the Claude
    plan runs the copy that comes with Lyrica), and a saved Claude Code
    token is deleted: sign in a Claude plan under Models instead.
  - **Any install missing them:** headless Chromium and IBM Plex for her
    screenshots, Codex, ffmpeg and ffprobe (until then
    she can't check a clip's length or streams), and the Python baseline
    (python3-bs4, python3-lxml, python3-requests, python3-html5lib,
    python3-yaml; until then `import bs4` fails in her sandbox), and
    the everyday tools (ripgrep, file, bc, xxd, hexdump, zip, tree, fd,
    sqlite3, yq, pdftotext, wget, lsof, strace, pandoc; until then a command using one
    fails with "command not found").

  On NixOS the next `nixos-rebuild switch` brings all of these, applies
  the SearXNG settings, and starts SearXNG for her web search unless
  `services.lyrica.searxng = false`. A NixOS install rebuilt on 2026-11-07
  or 2026-11-08 has an updater without `awk`, so Check and Update fail
  ("stopped unexpectedly") until one more `nix flake update lyrica` and
  `nixos-rebuild switch`; an Update can't fix it, since the updater comes
  from the module. Update her model hosts too, so their
  recipes match her release ("Operating a host" in
  [model-hosts.md](model-hosts.md#operating-a-host)).
  The home page header (the greeting, then the date, the time and
  "0.1.2 · <build>") shows the git commit that is running.

## Move to a new server

To move Lyrica to another machine, or rebuild the one she is on, carry her
settings across in backup files. A backup holds settings, not data: users
and passwords, threads, projects, memories, files, portrait photos and
history stay behind (threads, projects and memories have their own
exports), and so does the tailnet.

1. On the old server, Administration, **Backup**, **Export…**. Leave
   **Secrets** ticked, type a passphrase of at least 12 characters twice,
   and **Export**. That saves `lyrica-server-<date>.lyrica`: the endpoints
   and model hosts shared with everyone, with their keys, the server's
   identity, her name and persona, the sleep time, Web search (with the
   Mullvad configuration) and Web access's name and DNS settings. With
   Secrets unticked the file is plain text and has no keys, sign-ins or
   identity. Keep the passphrase somewhere other than the file: without
   it the file can't be opened.
2. Each user does the same for their own settings in Settings, **Backup**.
3. Install the new server and set it up as in First run, making the users
   again. Then Administration, **Backup**, **Import…**: choose the file,
   type the passphrase and tick **Server identity**, so paired model hosts
   answer without pairing again. Tick it only when the new server replaces
   the old one, and stop the old one: two running servers must not share
   an identity, and plan sign-ins and a Mullvad configuration work on one
   server at a time. Web access comes in only while its mode is Only this machine on the
   new server, and the import never changes the mode. An import adds and
   replaces by name and never deletes.
4. Each user imports their own file in Settings, **Backup**.
5. Join the tailnet again with a fresh auth key (Administration,
   **Tailnet**).

## Uninstall

What matters is her data: deleting `/var/lib/lyrica` deletes every
user's memories and threads for good. Copy it first (with the service
stopped) if anyone may want them back; the copy opens only with the
passphrase. Remove her model hosts first ("Uninstall" in
[model-hosts.md](model-hosts.md)).

On NixOS, remove `services.lyrica` from the configuration and rebuild,
then delete the state folders `--purge` deletes (below) if you want the
data gone. On Debian
or Ubuntu, as root, from the checkout or the installed release:

```sh
/opt/lyrica/current/daemon/deploy/uninstall.sh           # keeps her data
/opt/lyrica/current/daemon/deploy/uninstall.sh --purge   # deletes it too
```

Without `--purge` it stops and removes her units, all of `/opt/lyrica`
(the releases, the bare repository and her tool prefix with everything
installed there for her sandboxes, an MCP server included), the updater,
the `lyrica` command, Caddy and the kiwix start script in `/usr/local`,
`/etc/lyrica`, the caches, the SearXNG container, and any copies of
Claude Code, Codex, Chromium and eBay's MCP server an install from before
2026-11-01 left in `/usr/local`; then it lists what it kept:
`/var/lib/lyrica`, the update snapshots (`/var/lib/lyrica-snapshots`,
`/var/lib/lyrica-update`), Caddy's certificates, her Tailscale node, the
ZIM files and the three service users. `--purge` deletes those too and
removes the users.

Neither removes an apt package (bubblewrap, gocryptfs, Node and the rest
in "On Debian or Ubuntu", `tailscale`, `kiwix-tools`) or the Tailscale
apt repository install.sh added when Tailscale was missing
(`/etc/apt/sources.list.d/tailscale.list` and
`/usr/share/keyrings/tailscale-archive-keyring.gpg`); remove those only
if nothing else uses them. Remove her node from your tailnet's
admin console, and the deploy key from the repository on GitHub if you
added one.

## Checklist for the first install on your machine

Run these in order the first time and note where each stops. Each one is
something the code expects but nobody has confirmed on real hardware.

On NixOS, items 1 and 2 are `nixos-rebuild switch` building the module and
`nix/check-host.sh` passing after the first run (it covers item 4, and
item 5 once she has been unlocked: see step 10 of "On NixOS"), and item
3's code comes from `lyrica admin setup-code`. The rest apply as written.

1. The LXC features and tun device from "In a Proxmox LXC container", then
   the proofs in [docs/workspace.md](../workspace.md#host-requirements):
   `bwrap … /bin/true`, `pasta --config-net -- true` and `unshare -r
   unshare -r true` as the `lyrica` user. On Ubuntu 24.04 or later, a
   bubblewrap "Permission denied" means
   `kernel.apparmor_restrict_unprivileged_userns=0` on the Proxmox host.
2. `install.sh` runs to the end on a fresh system. Expected soft spots: the
   Node check, the release build and the Caddy build (each prints the tail
   of its build log when it fails; a checksum mismatch stops Caddy's).
3. `install.sh` prints the setup code, an address and a fingerprint; the
   browser's certificate warning shows the same fingerprint at that
   address. The setup page creates her and signs you in; note any step
   that fails. `systemctl status lyrica-tailscaled` shows it running as
   `lyrica`.
4. `NoNewPrivs: 0` on the running process.
5. The self-test: no "network is off for every thread" in the journal, and
   Administration, Status shows no network warning.
6. In a thread with a granted folder, `read` and a `bash` command work, and
   a command with internet on can reach the internet.
7. A file uploaded in a thread opens with `read` (this proves the home
   workspace mounted: gocryptfs and FUSE).
8. Save the passphrase, `systemctl restart lyricad`, and she comes back
   unlocked. If the button is disabled, note the reason it shows.
9. Web access with the built-in Caddy: the name gets a certificate, and the
   unlock page is reachable at it after a restart.
10. Add the deploy key if install.sh printed one, push an annotated
    `update/<name>` tag on `main`, and Update on Administration, Updates
    runs through probation. Then Roll back goes back to the release
    before; `lyrica-update` and `lyrica-rollback` do the same from a
    terminal.
11. Add a Git account and give a thread a repository: it is cloned into
    `/workspace/repos`, and with internet on `gh pr list` works there.
12. Say yes to SearXNG when `install.sh` asks (Docker installed first; on
    NixOS the module runs it), or set the address under Administration,
    Web search yourself: it says Reachable, and `web_search` answers in
    a thread.
13. Add a Claude plan under Models, Hosts and endpoints, sign in, and
    pick one of its models in a test thread: she answers from it.
14. With a ChatGPT plan endpoint signed in, sign in under Settings,
    Codex, and ask a thread for an image with
    ChatGPT Images first in its list.

Report what fails, with the journal lines, in the Operator docs thread; the
guide gets corrected from the real run.
