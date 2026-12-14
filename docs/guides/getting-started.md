# Getting started: Lyrica on a new machine

This guide tells you how to install the Lyrica harness on a machine that
you control. At the end, you have a server, a model and a first chat in the
browser.

1. Make sure that the machine is sufficient:
   [What the machine needs](#what-the-machine-needs).
2. Install the harness on [NixOS](#on-nixos) or on
   [Debian or Ubuntu](#on-debian-or-ubuntu).
3. Create the first account: [First run](#first-run).
4. Connect a model during the browser setup, or
   [add a model later](#add-models).

NixOS is the primary deployment. It uses the `services.lyrica` module of
the flake. Debian and Ubuntu use `daemon/deploy/install.sh` and the systemd
units in the same folder.

The reference for each piece is
These documents are the reference:

- [docs/daemon.md](../daemon.md), sections "Deployment" and "On NixOS".
- [docs/workspace.md](../workspace.md), section "Host requirements".
- [model-hosts.md](model-hosts.md), for model hosts. These are the GPU
  machines that supply models.
- [ci-runners.md](ci-runners.md), for the machines that run the checks of
  the project.
- [searxng.md](searxng.md), for web search. Web search uses a SearXNG
  instance, and `install.sh` can run one in Docker.

**What has and hasn't been exercised.**

- **NixOS.** The development deployment is a real NixOS host that uses the
  NixOS procedure. There is no record that `nix/check-host.sh` passed
  there, thus run it on your own machine.
- **NixOS in CI.** CI builds the module (`nix flake check`). It runs the
  two sandbox tests that need the tools of the module. The other sandbox
  tests run with the Ubuntu tools.
- **Debian.** The Debian procedure has not run on a real host. No automatic
  check runs `install.sh`. The script has never run on a new Debian host.
  Its unit and its hardening have never run in an LXC container. The
  handoff of the daemon brief says this.
- **Debian steps.** The Debian steps below come from the script and the
  units. Thus you can find a problem the first time. The checklist at the
  end is for that first run.
- **CI system.** The checks that CI runs on each pull request run on Ubuntu
  24.04, not on Debian. These are the typecheck, the tests, the sandbox
  tests as an unprivileged user, the web build and the browser tests.

## What you end up with

You get one machine. Usually this is a NixOS VM on your Proxmox node. It
can also be a Debian or Ubuntu VM or LXC container. The machine runs these
parts:

**`lyricad`**

- It runs as the `lyrica` system user.
- It runs from the release that `/opt/lyrica/current` points to. On NixOS,
  it runs from the profile `/nix/var/nix/profiles/lyrica`.
- Its state is in `/var/lib/lyrica`: `self.db`, the encrypted databases and
  the home workspace of each user, and saved credentials.
- It listens on `127.0.0.1:7340` and on a Unix socket.
- A new install also serves HTTPS on port 7340 of each LAN address and each
  Tailscale address, with its own certificate (Web access, Direct).

**A separate `tailscaled`** (`lyrica-tailscaled.service`)

- It runs as the `lyrica` user with userspace networking. Thus the
  deployment has its own device on the tailnet.
- It runs with `--no-logs-no-support`. It sends no client logs to
  Tailscale, thus Tailscale support cannot read logs for this device.
- It gives `lyricad` a proxy on `127.0.0.1:1056`. Through the proxy,
  `lyricad` connects to model hosts and other machines on that tailnet.
- Updates never replace units. An install from before the proxy gets the
  proxy when you run `install.sh` one more time. Until then,
  Administration, Status lists `lyrica-tailscaled.service` as older than
  the release.
- If the machine has its own Tailscale, the harness does not change it.

**The built-in Caddy** (`/usr/local/bin/lyrica-caddy`)

- It runs as the `lyrica-caddy` user.
- Web access uses it to serve your own domain name with a real certificate.
- The install script builds it one time, with DNS plugins.
- `lyricad` configures it through a Unix socket.

**The updater** (`lyrica-update`, `lyrica-rollback` and their units)

- It runs as root.
- It installs releases from annotated `update/*` tags on `main`. On your
  request, it installs the latest merge on `main`.
- The `lyrica-build` user builds each release.
- The updater makes a snapshot of the databases before each switch.

Models run on other systems: on cloud endpoints, on an OpenAI-compatible
server on your network, or on a paired model host.

## Before you start

### What the machine needs

These values are estimates. No value was measured on a real host.

| | Minimum | Suggested |
|---|---|---|
| **Lyrica alone**, models elsewhere (cloud, or another model host) | 2 vCPU, 4 GB RAM, 32 GB disk | 4 vCPU, 8 GB RAM, 64 GB disk |
| **Lyrica and the model host on one machine** | 8 cores, 32 GB RAM, 1 TB NVMe, one 24 GB NVIDIA card | 16 cores, 64 GB RAM, 2 TB NVMe, 48 GB of NVIDIA VRAM |

**Lyrica alone.** These values come from the build of the repository:

- `npm ci` uses a maximum of approximately 0.5 GB of memory. The web build
  uses approximately 0.3 GB.
- A built release uses approximately 280 MB. `/opt/lyrica/releases` keeps
  only the current release and the previous release, thus approximately
  0.6 GB.
- The Caddy build (Go, `xcaddy`) is the heaviest step. By inference, it
  needs 1 to 2 GB of memory and some hundred MB of disk while it runs.
- On NixOS, the Nix store contains the system, the package and the sandbox
  tools. By inference, this is 15 to 20 GB with some generations.
- Headless Chromium and its fonts, for screenshots, add approximately 1 GB
  on the two systems.
- Databases, snapshots and user files add to these values.
- The Nix store of each pool in the home of a user also grows. By
  inference, this is some GB after the agent builds with Nix, until it
  collects garbage.

**One machine for Lyrica and the model host.** These values come from the
sizes for the model host:

- The minimum runs Qwen3.8-27B (Q4_K_M) at 128k context with a q8_0 KV
  cache. It does not run 1M context.
- The suggested card memory runs 1M context at a q4_0 KV cache, with speech
  at the same time.
- The disk contains models, Docker images and builds.
- NVIDIA is the recommended GPU type. AMD operates through ROCm on the
  chips in the model host guide, or through Vulkan. Intel and Apple GPUs
  are not supported.
- Refer to [model-hosts.md](model-hosts.md) and
  [host/README.md](../../host/README.md).

**CPU architecture.**

- NixOS: x86-64 only. The flake builds for `x86_64-linux`.
- Debian and Ubuntu: amd64 or arm64. The install script refuses all other
  architectures.

### In a Proxmox LXC container (Debian or Ubuntu)

The harness runs commands in a bubblewrap sandbox. It mounts the home
workspace of each user with gocryptfs. Thus the container needs
unprivileged user namespaces, FUSE and a tun device. A VM needs no special
configuration.

1. In Proxmox, go to Options, Features of the container. Turn on `nesting`
   and `fuse`. As an alternative, put `features: nesting=1,fuse=1` in its
   configuration.
2. `pasta` supplies the network of the sandbox, and it needs the tun
   device. Add these lines to `/etc/pve/lxc/<id>.conf`:

   ```text
   lxc.cgroup2.devices.allow: c 10:200 rwm
   lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file
   ```

3. Restart the container.

The full checklist is in
[docs/workspace.md](../workspace.md#host-requirements). It includes the
commands that prove that each part operates.

## Install

### On NixOS

The repository is a flake. Its NixOS module sets up the same items as the
install script does on Debian:

- the users
- `/var/lib/lyrica`
- the units, with the same hardening
- a separate `tailscaled`
- Caddy with the DNS plugins

To save the passphrase, the system needs systemd 256 or later. NixOS 26.05,
which the flake builds against, has systemd 260. The package includes its
own Node. The reference is [docs/daemon.md](../daemon.md#on-nixos).

**From nothing.** The steps follow the
[installation chapter of the NixOS manual](https://nixos.org/manual/nixos/stable/#sec-installation).
Read the manual for subjects that this guide does not include.

1. **Prepare the machine.** Bare metal needs no preparation. For a Proxmox
   VM, use these settings: machine type `q35`, BIOS `OVMF (UEFI)` with an
   EFI disk, CPU type `host`, a VirtIO SCSI disk and the sizes from
   [What the machine needs](#what-the-machine-needs).
2. **Start the installer.** Download the NixOS 26.05 minimal ISO (x86-64)
   from [nixos.org/download](https://nixos.org/download/) and start the
   machine from it. Run `sudo -i` to become root. The steps below use the
   disk `/dev/sda`. Check the name with `lsblk`: a VirtIO Block disk or an
   NVMe disk has a different name.
3. **Partition, format and mount the disk.** This is the UEFI example of
   the manual, without swap:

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

4. **Edit `/mnt/etc/nixos/configuration.nix`.** Add a user, SSH and flakes
   between the braces. Keep the generated boot loader and
   `system.stateVersion`.

   ```nix
   networking.hostName = "lyrica";
   users.users.ada = { isNormalUser = true; extraGroups = [ "wheel" ]; };
   services.openssh.enable = true;
   services.qemuGuest.enable = true; # Proxmox VM only
   nix.settings.experimental-features = [ "nix-command" "flakes" ];
   ```

5. **Install and restart.** Run `nixos-install`. It asks for the root
   password. Run `nixos-enter --root /mnt -c 'passwd ada'` to set the
   password of your user. Run `reboot` and remove the ISO. Log in through
   SSH as that user.
6. **Make `/etc/nixos` a flake.** Create `/etc/nixos/flake.nix` as root
   (`sudo -e`). Use the `networking.hostName` from step 4 as the name of
   the configuration:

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

   The flake also builds if `nixpkgs` does not follow `lyrica/nixpkgs`. But
   then the nixpkgs of the system can be different from the nixpkgs that
   the Caddy hash of the module and CI use. This is an inference: only the
   form with `follows` was evaluated.

   [Options of `services.lyrica`](#options-of-serviceslyrica) lists the
   options of the module. To run the model host on the same machine, also
   add its module: [model-hosts.md](model-hosts.md).
7. **Rebuild.** Run `sudo nixos-rebuild switch --flake /etc/nixos#lyrica`.
   The package builds `lyricad`, the CLI and the web UI. Then `lyricad`
   starts its setup, as on Debian. The rebuild does not print the setup
   code. To print the code, the addresses and the fingerprint, run
   `lyrica admin setup-code` as root. The first build fetches many sources
   at the same time. If the fetch of the Caddy plugins fails on a DNS
   timeout (`sum.golang.org`), run the same command again.
8. **Do the first run.** [First run](#first-run) is the same as on Debian.
   `lyrica` is on the system path. It runs as the `lyrica` user with
   `/var/lib/lyrica` as its state folder, as on Debian.
9. **Check the host.** Do not use "Check the deploy". After the first run,
   run `nix/check-host.sh` as root from a checkout of the repository. The
   configuration above installs no git. Thus run
   `nix shell nixpkgs#git -c git clone https://github.com/xlc2022/lyrica`
   to make a checkout, then run `sudo lyrica/nix/check-host.sh`. The script
   prints one line for each check. It stops with "All checks passed." or at
   the first failure. [Checks of check-host.sh](#checks-of-check-hostsh)
   lists the checks.
10. **Check the network self-test.** The self-test runs at unlock. Thus
    `check-host.sh` does not find its result if the daemon is still locked.
    After `lyrica admin init`, the daemon starts locked. After the first
    unlock, run this command:

    ```sh
    journalctl -u lyricad _SYSTEMD_INVOCATION_ID=$(systemctl show -p InvocationID --value lyricad) | grep 'network is off'
    ```

    The command must print nothing. It reads only the current run of
    `lyricad`. Thus lines from an earlier run in the same boot do not
    count.

All sections from [Save the passphrase](#save-the-passphrase) apply with no
change.

#### Options of `services.lyrica`

| Option | Default | Function |
|---|---|---|
| `port` | 7340 | The port of `lyricad`. |
| `tailscale` | on | A separate `tailscaled`, from `tailscalePackage`. |
| `openFirewall` | on | Opens port 7340 for Direct, independently of `port`. Thus you can set up the machine from a different machine. |
| `searxng` | on | A SearXNG for web search on 127.0.0.1:8888. `lyricad` stores its address in Administration, Web search ([searxng.md](searxng.md)). |
| `zimDir` | null | A folder of ZIM files for offline Wikipedia, served on 127.0.0.1:8889 ([wikipedia.md](wikipedia.md)). |
| `mcpNixos` | off | An MCP server for NixOS lookups on 127.0.0.1:8001. You then add it in Settings, MCP servers ([nixos-mcp.md](nixos-mcp.md)). |
| `ebayMcp` | off | The eBay MCP server in the sandbox tools. You add it in Settings, MCP servers as the command `ebay-mcp-server` ([ebay-mcp.md](ebay-mcp.md)). |
| `caddyPackage` | | The Caddy package. |
| `sandboxPackages` | | The tools that sandboxed commands can use. |
| `claudeCodePackage` | nixpkgs `claude-code` | The Claude Code package for the Claude plan. |

- **`sandboxPackages`.** NixOS has no `/usr` to share. Thus the module
  builds one directory from this list. By default, the list includes git,
  gh, tea, Node 24 and Codex. Add packages to the list for more tools.
  Codex is the version in nixpkgs, not the version that install.sh pins.
- **`claudeCodePackage`.** The module gives this package to `lyricad`
  through `LYRICA_CLAUDE_CODE`. The package is unfree, but the module
  permits only that one package. Thus your system configuration needs no
  `allowUnfree` line.
- **User namespaces.** The module refuses to build while
  `security.allowUserNamespaces` is off. It is on by default.

**A `btop` that shows the GPU.** On a machine with an NVIDIA card, this
helps you monitor the card. Add it to `configuration.nix`, or to an
`environment.systemPackages` list that is already there:

```nix
# cudaSupport adds the driver's library path, so btop finds libnvidia-ml.
environment.systemPackages = [ (pkgs.btop.override { cudaSupport = true; }) ];
```

- It needs the NVIDIA driver. The option
  `services.lyrica-host.gpu = "nvidia"` of the model host module supplies
  the driver. Without the model host, use the usual NixOS `hardware.nvidia`
  with `services.xserver.videoDrivers = [ "nvidia" ]`.
- In `btop`, the key **5** shows or hides the GPU box.
- For AMD, the nixpkgs `btop` has `rocmSupport = true`. This was not
  tested.

#### Checks of check-host.sh

`nix/check-host.sh` checks these items:

- `lyricad` and Caddy
- the `tailscaled` of Lyrica, which must answer on its socket
- `NoNewPrivs`
- the setuid `fusermount3`
- the socket of Caddy
- `lyrica-update.path`
- a sandbox and `pasta` as the `lyrica` user
- the network self-test
- the port
- SearXNG, kiwix-serve and mcp-nixos, if the module runs them

#### After the install on NixOS

- **Profile.** `lyricad` runs from the profile
  `/nix/var/nix/profiles/lyrica`.
- **Updater repository.** The first start of `lyricad` sets up the
  repository of the updater, as install.sh does
  ([Updates from GitHub](#updates-from-github)). If the repository is not
  public, `lyricad` makes `/etc/lyrica/deploy-key` and logs where to add
  its `.pub`.
- **Backup.** Keep a scheduled Proxmox backup of the VM, for the reason in
  that section.

**Upgrade.** Run `nix flake update lyrica` in `/etc/nixos`, then
`nixos-rebuild switch`.

- `lyrica` is the name of the input in the flake of step 6. If your flake
  uses a different name, `nix flake metadata` lists the inputs.
- The rebuild restarts `lyricad`, and the restart logs out all users.
- If the package changed, `lyricad` makes a snapshot of the databases
  before that start, and the profile moves to the new package. If the new
  package cannot read the databases, `lyricad` restores the newest snapshot
  that the package can read.
- Nix builds the package again only if the code in the package changed. A
  commit that changed only documents or tests uses the built package again,
  and the restart is quick.
- The first rebuild from 2026-11-17 also builds OCRmyPDF and fpdf2 for the
  `pdf` skill. Thus it is slower one time. The sandbox tools grow by
  approximately 670 MiB, or 730 MiB with Noto Sans CJK, which is used for
  Chinese.

**Updates and rollback.** The procedures in "Upgrading" also operate on
NixOS.

- After an Update, run `nix flake update lyrica` before your next
  `nixos-rebuild`, for any reason. The lock of the system flake still
  contains the older commit.
- If you do not, `lyricad` keeps the newer release and logs this one time
  in `journalctl -u lyricad`: "the module's package (…) is older than the
  running release (…)".
- For the same reason, a pin of the flake to an older commit does not move
  the deployment back. Use Roll back.
- The header of the home page shows the commit that runs, as on Debian.

### On Debian or Ubuntu

**From nothing.**

1. **Select a release.** Use Debian 13 "trixie" (systemd 257) or Ubuntu
   Server 26.04 LTS. For Ubuntu 26.04, systemd 256 or later is an
   inference that was not checked. To save the `self.db` passphrase, the
   system needs systemd 256 or later (`systemd-creds encrypt --user`).
   Debian 12 and Ubuntu 24.04 also operate, but `lyricad` cannot start
   unlocked there. You then type the passphrase on the unlock page after
   each start, and all other functions are the same. Ubuntu 25.04 is at
   its end of life.
2. **Prepare the machine.** For a Proxmox LXC container, first set the
   features in
   [In a Proxmox LXC container](#in-a-proxmox-lxc-container-debian-or-ubuntu),
   then continue at step 4. For a Proxmox VM, use these settings: machine
   type `q35`, BIOS default or `OVMF (UEFI)` with an EFI disk, CPU type
   `host`, a VirtIO SCSI disk and the sizes from
   [What the machine needs](#what-the-machine-needs).
3. **Install the operating system.** Use the Debian netinst ISO or the
   Ubuntu Server ISO. At the software selection, select only "SSH server"
   and "standard system utilities" (Debian) or "Install OpenSSH server"
   (Ubuntu). Do not select a desktop. Restart, log in through SSH and
   become root (`su -` on Debian, `sudo -i` on Ubuntu).
4. **Update the system and add the necessary packages.** The script checks
   for root, a git checkout and Node, and it installs the other packages
   itself. You need `git` to clone, and `curl` and `ca-certificates` for
   NodeSource:

   ```sh
   apt-get update && apt-get upgrade -y
   apt-get install -y git curl ca-certificates
   ```

   If you want the SearXNG that the script offers, install Docker first.
   The script never installs Docker.

5. **Install Node.js 24.** Use 24.15 or later. On Node 22, version 22.22.2
   or later still operates. Install Node before you run the script: the
   script checks the version and stops if it is not correct. CI and the
   NixOS package use Node 24. re2, which runs search patterns, needs those
   versions. The build of the web UI (Vite 8) needs 22.12 or later. The
   NodeSource packages are one source:

   ```sh
   curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
   apt-get install -y nodejs
   node --version   # v24
   ```

   Keep Node on the newest 24 release. Version 24.22.3 repairs
   high-severity HTTP/2 and TLS defects. On an older 24 release, run
   `apt-get update && apt-get install --only-upgrade nodejs` before the
   next update. The update restarts `lyricad` on the new Node. NixOS gets
   the new Node with the next flake update and rebuild. A model host gets
   it with its next Update….

6. **Make sure that the machine has internet access during the install.**
   The install connects to these servers:

   - your Debian or Ubuntu mirror
   - npm
   - `proxy.golang.org` and `sum.golang.org`, for the Caddy build
   - the Playwright download servers, for headless Chromium
   - PyPI (`pypi.org` and `files.pythonhosted.org`), for the PDF tools
   - `raw.githubusercontent.com`, for the Tesseract language files
   - `releases.nixos.org`, for Nix
   - `pkgs.tailscale.com`, if Tailscale is not installed
   - Docker Hub, for the SearXNG image, if you answer yes to SearXNG

   Later updates fetch from GitHub through HTTPS. If the repository is not
   public, they use SSH with a deploy key.
7. **Run the script.** Run it as root, from a git checkout of the
   repository that is not in `/opt/lyrica`:

   ```sh
   git clone https://github.com/xlc2022/lyrica /root/lyrica
   cd /root/lyrica
   daemon/deploy/install.sh
   ```

A release is exactly one commit. Thus the script refuses a checkout with
uncommitted changes. The script builds the web UI itself.

#### What install.sh does

The script first asks if it must run SearXNG in Docker on this machine. The
default is yes. `LYRICA_SEARXNG=yes` or `no` answers before the script
asks. With no terminal and no preset answer, the script selects no. Then it
does these steps in sequence:

1. **Packages.** It installs the packages in
   [Packages that install.sh installs](#packages-that-installsh-installs).
   It creates the tool prefix and installs Chromium, Codex and Nix there
   ([The tool prefix](#the-tool-prefix)).
2. **Users.** It creates the `lyrica`, `lyrica-caddy` and `lyrica-build`
   system users and the `lyrica-clients` group. The unit of `lyricad` gives
   it the `lyrica-caddy` group. Thus only `lyricad` can connect to the
   admin socket of Caddy. `lyrica-build` builds releases and has no access
   to the data of Lyrica.
3. **Updater.** It installs the updater, its units, the bare repository
   `/opt/lyrica/repo.git` and the pinned host key of GitHub in
   `/etc/lyrica/known_hosts`. If GitHub answers without credentials, the
   remote is the repository through HTTPS. If not, the remote is SSH. The
   first time, install.sh then makes a deploy key in
   `/etc/lyrica/deploy-key` and prints its public part at the end.
4. **Release.** As `lyrica-build`, it builds the commit of the checkout
   into `/opt/lyrica/releases/<commit>`. It makes the release read-only
   with root as owner. It points `/opt/lyrica/current` to the release and
   `previous` to the release before it. If `lyricad` ran a different
   release, the script first lets the turns finish, stops the service and
   makes a snapshot of the databases. It creates `/var/lib/lyrica` for the
   `lyrica` user with mode 0700. It installs the `lyrica` command in
   `/usr/local/bin`.
5. **Caddy.** It builds Caddy with `xcaddy` in a clean environment. It uses
   pinned versions of Go, xcaddy, Caddy and each DNS plugin in
   `daemon/src/web/providers.ts`. The first build takes some minutes. A
   later run builds again only if a pin changed. With the same Go, it
   builds wireproxy (for Mullvad) into `/usr/local/bin/wireproxy`.
6. **Kernel setting.** It sets `net.ipv4.ip_nonlocal_bind=1`. Thus Caddy
   can bind a Tailscale address before Tailscale is up.
7. **Services.** It installs, enables and starts `lyrica-caddy.service`,
   `lyrica-tailscaled.service` and `lyricad.service`. It enables and starts
   `lyrica-update.path`. It enables `lyrica-probation.service`, which
   continues the probation of an update after a restart of the machine.
8. **Optional services.** If you answered yes to SearXNG, it starts
   `lyrica-searxng.service` on `127.0.0.1:8888`
   ([searxng.md](searxng.md#set-up-by-installsh)). If there are ZIM files
   in `LYRICA_ZIM_DIR` (`/var/lib/lyrica-kiwix`), it starts
   `lyrica-kiwix.service` on `127.0.0.1:8889`
   ([wikipedia.md](wikipedia.md)).
9. **Start.** On an upgrade, it restarts `lyricad`. On a new install,
   `lyricad` starts its setup. The script prints a one-time setup code, the
   addresses to open and the fingerprint of the certificate
   ([First run](#first-run)). If it made a deploy key, it prints the public
   part of the key ([Updates from GitHub](#updates-from-github)).

If you run the script again later, it installs the commit of the checkout
as a new release (see "Upgrading").

#### Packages that install.sh installs

| Purpose | Packages |
|---|---|
| The sandboxes | bubblewrap, gocryptfs, FUSE, passt, nftables |
| Thumbnails of the Files panel, which the sandbox makes | ImageMagick |
| Checks and cuts of clips | ffmpeg, with ffprobe |
| The script itself | openssl, curl, unzip, rsync |
| Release builds and update fetches | build-essential, python3, git, openssh-client, jq |
| A check of sandbox commands before they run | shellcheck |
| Python dependencies of clones | python3-venv |
| The Python baseline of the sandbox for scraping and data work (the prompt names the packages that are there) | python3-bs4, python3-lxml, python3-requests, python3-html5lib, python3-yaml |
| Usual commands | ripgrep, file, bc, xxd, bsdextrautils (hexdump), zip, tree, fd-find, sqlite3, yq, poppler-utils (pdftotext), wget, lsof, strace, pandoc |
| The `pdf` skill | qpdf, tesseract-ocr, ocrmypdf, python3-pil, python3-reportlab, python3-pandas, python3-numpy |
| Threads with repositories | `gh`, `tea` |
| Fonts | `fonts-ibm-plex` (IBM Plex, for the web UI and screenshots), `fonts-noto-cjk` (Noto Sans CJK, for Chinese, Japanese and Korean) |

- **`pdf` skill.** The script also puts the pinned wheels of pdfplumber and
  pypdf in the tool prefix. It adds the large Tesseract files for English,
  Chinese and orientation there.
- **`tea`.** The script installs `tea` only where a package is available.
  Without it, Gitea and Forgejo accounts operate through git only.
- **Claude plan.** The Claude plan runs the Claude Code that comes with
  Lyrica.
- **Tailscale.** If the Tailscale binaries are missing, the script adds the
  Tailscale apt repository and installs `tailscale`. The package turns on
  the `tailscaled` of the machine. The script turns it off again, unless it
  was on before.

#### The tool prefix

The tool prefix is `/opt/lyrica/tools`. Root is its owner. Each sandbox
mounts it read-only, with its `bin` first on the PATH. Thus programs that
are installed only for Lyrica never change the `/usr` or `/usr/local` of
the machine. The script installs these programs there:

- **Chromium.** The headless Chromium of Playwright with the libraries that
  it needs (`/opt/lyrica/tools/lib/chromium`). Thus sandboxes can make
  screenshots. If this install fails, the script stops.
- **Codex.** The OpenAI Codex (`@openai/codex`, pinned), for ChatGPT
  Images. The script installs it with
  `npm install -g --prefix /opt/lyrica/tools`. If this install fails, the
  script only prints a warning.
- **Nix.** The official Nix binary tarball (pinned, in
  `/opt/lyrica/tools/lib/nix`), for Nix in the sandbox. If this install
  fails, the script only prints a warning.

#### Updates from GitHub

While the repository is public, updates fetch it through HTTPS with no key.
You do not need to add a key.

- **A different repository.** Set `LYRICA_REPO` when you run install.sh. An
  SSH URL there uses the deploy key.
- **A printed deploy key.** install.sh prints a deploy key after the line
  "The repository didn't answer over HTTPS without credentials". This means
  that the repository is not public, or that the network was down. Add the
  printed line to the repository on GitHub in Settings, Deploy keys,
  without write access. The line is also in `/etc/lyrica/deploy-key.pub`.
- **A network that was down.** Run install.sh again when the network is up.
  The script then moves the remote to HTTPS.
- **A repository that becomes private.** Fetches then fail. Run install.sh
  again, and add the deploy key that it prints. On NixOS, run
  `systemctl restart lyricad` after the failed fetch.
- **An install from before 2026-11-07.** It keeps its SSH remote and its
  key until install.sh runs again. That run moves it to HTTPS. Then you can
  remove the old deploy key from the repository.

**Keep a scheduled Proxmox backup of the container.** The updater makes
snapshots of the databases, but it cannot make a snapshot of the container
in which it runs.

## First run

### Note the addresses and the fingerprint

While there is no `self.db`, `lyricad` is in the **setting up** state:

- It answers only the setup call.
- It serves HTTPS with its own certificate on port 7340 of the LAN
  addresses and the Tailscale addresses of the machine.

A new install prints the data that you need at its end. Until the setup is
complete, this command prints the data again:

```sh
lyrica admin setup-code
```

```text
Setup code: XXXX-XXXX
Open:       https://<address>:7340
Certificate fingerprint (SHA-256), to compare with the browser's warning:
  <fingerprint>
```

Each restart before the setup is complete makes a new code.

**The `lyrica` command.** `lyrica` is in `/usr/local/bin`, or on the system
path on NixOS.

- Root and each sudoer can run it.
- It runs the CLI as the `lyrica` user with the Lyrica state folder. Thus
  the files that it makes belong to `lyrica`.
- It operates from all folders. If the `lyrica` user cannot go into the
  current folder, such as your home, the CLI runs from `/`.
- Each `lyrica admin …` command in this guide operates in the same way from
  all shells.

<a id="set-her-up-in-the-browser"></a>

### Set up Lyrica in the browser

Open one of the printed addresses from a machine on your network. The
browser shows a warning about the certificate one time. Continue only if
the SHA-256 fingerprint in the warning is the same as the printed
fingerprint.

The page is **Set up Lyrica**. It has these steps:

1. **Code and passphrase.** Enter the setup code. Enter a new `self.db`
   passphrase two times. **Start unlocked** saves the passphrase
   ([Save the passphrase](#save-the-passphrase)). Where the system cannot
   save it, the switch is off and shows the reason.
2. **Lyrica.** The step shows the agent name. Select the agent name. The
   default is Lyrica. A change of the displayed name does not change the
   persona.
3. **Administrator.** Enter the login, the password, the display name and
   the pronouns of the first administrator. Select **Create**. `lyricad`
   then makes `self.db`, imports the default agentic persona from the
   [persona files](../../persona/), unlocks and signs you in. The page
   shows an error for an incorrect code. After too many incorrect codes,
   you must wait, and each wait is longer.
4. **Tailnet** (or Skip). Enter an auth key and a hostname to join your
   tailnet. Then select if the web UI is also served there.
5. **Models** (or Skip). Enter one shared endpoint. Its first chat model
   becomes the default.
6. **Done.** The page shows the web addresses with the certificate
   fingerprint, your login, the tailnet and if the daemon starts locked.
   Select **Start a chat**.

`journalctl -u lyricad -f` shows the start of the daemon. No restart is
necessary.

**Setup in a terminal.** As an alternative, use a terminal:

1. Run `lyrica admin init`. It asks for the passphrase, the agent name and
   the first administrator. It needs no code.
2. Run `systemctl restart lyricad`. The daemon starts locked.

The command reads passwords and passphrases at hidden prompts and never
accepts them as arguments. Thus it needs a real terminal. Through SSH, use
`ssh -t`. The command does not set up the tailnet or models. Set these up
in Administration and Settings.

<a id="unlock-her"></a>

### Unlock Lyrica

After each restart without a saved passphrase, `lyricad` starts **locked**.
The API answers only the state call and the unlock call, and the web UI
shows its unlock page.

1. Enter the passphrase on the unlock page.
2. Log in.

The first three incorrect passphrases cause no wait. After that, each try
has a wait that is two times as long as the last, to a maximum of 15
minutes.

A script can call `POST /api/unlock`. The script must send an `Origin`
header that is the same as the address of the server, or it gets `403`.
While a wait runs, it gets `429` with `Retry-After`.

### Check the deploy

After the daemon is unlocked, check these two items.

**1. The hardening of the unit did not break the sandbox.** The sandbox
needs the setuid `fusermount3` and unprivileged user namespaces. Thus
`lyricad` must run without `no_new_privs`. Run this command:

```sh
grep NoNewPrivs /proc/$(systemctl show -p MainPID --value lyricad)/status
```

It must print `NoNewPrivs: 0`.

- The unit keeps only `PrivateTmp` and `ProtectControlGroups`, and
  `LimitCORE=0`. With `LimitCORE=0`, a crash makes no core dump of
  decrypted memory.
- The comment in `daemon/deploy/lyricad.service` lists the settings that
  must stay off and gives the reasons.
- The kernel can still write that memory to swap. If the server has swap,
  encrypt it. On NixOS, set `randomEncryption.enable = true` on its
  `swapDevices` entry. Swap can also hold the tmpfs that keeps the `/tmp`
  of each thread.

**2. The network self-test passed.** At unlock, `lyricad` starts a sandbox
and makes sure that the sandbox cannot remove its own firewall rules.

- If the test fails, the journal shows "network is off for every thread"
  with the reason. Administration, Status shows it to administrators.
- Until you repair the cause, sandboxed commands have no network. All other
  functions operate.

After the first unlock, run this command:

```sh
journalctl -u lyricad _SYSTEMD_INVOCATION_ID=$(systemctl show -p InvocationID --value lyricad) | grep 'network is off'
```

It must print nothing.

A command with a network runs in a user namespace in the namespace that
`pasta` makes. Thus the machine must permit nested user namespaces. If it
does not, the reason is "a networked sandbox didn't start". To check only
this, run `sudo -u lyrica unshare -r unshare -r true`. In a Proxmox LXC
container, this needs the `nesting` feature. A `user.max_user_namespaces`
of 0 refuses it.

### Save the passphrase

Only administrators can do this procedure. The user menu at the bottom of
the sidebar opens Administration.

1. Go to Administration, Start unlocked.
2. Enter the passphrase.
3. Select **Save**.

The effects are as follows:

- `systemd-creds` seals the passphrase into `/var/lib/lyrica/credentials/`.
- At each start, `lyricad` unseals it into memory with
  `systemd-creds decrypt --user`. Thus `lyricad` starts unlocked after a
  restart of the machine.
- If `lyricad` cannot decrypt the saved file, it starts locked. Unlock it
  manually.
- On a system without `systemd-creds`, the button is disabled and shows the
  reason.
- To go back to a manual unlock, select Forget in the same section.

**Old installs on Debian or Ubuntu.** In older installs, systemd unsealed
the file itself. Only a run of `install.sh` installs the new
`lyricad.service`. Updates never replace units. Thus an install that only
gets Updates keeps the old unit, and Administration → Status says that the
unit is older than the release. Run `install.sh` one time before you save
the passphrase. With the old unit, the unseal by systemd can fail and
prevent the start of `lyricad`.

#### Change the passphrase

1. Go to Administration, Start unlocked.
2. Select **Change passphrase…**.
3. Enter the current passphrase, then the new passphrase two times.

The daemon continues to run. After the change, only the new passphrase
unlocks it. The harness saves a saved Start unlocked passphrase again with
the new one. If that fails, the harness removes the saved copy and the page
tells you. Save the passphrase again.

In a terminal:

1. Stop `lyricad`: `sudo systemctl stop lyricad`.
2. Run `sudo lyrica admin passphrase`. It uses hidden prompts. It tells you
   if it removed the saved copy. It refuses while `lyricad` runs.
3. Start `lyricad` again.

Old update snapshots of `self.db` still open with the old passphrase.

#### Save the data key of a user

Each user can save their own data key in Settings, Unlock and lock. Then
their home workspace mounts at the start, and sleep can run for them
without a login.

#### Set the password of a user

1. Go to Administration, Users.
2. Select **Change password…** on the row of the user.
3. Enter the new password and your own password.

The data of the user stays. The harness logs the user out on all devices.
It tells the user who set the password, until the user changes it in
Settings, Password.

This is possible because `self.db` keeps a recovery copy of the key of each
user. Thus a person who has the passphrase can open the data of all users.
A user from before the recovery copy gets the copy at their next login, or
when their saved key loads at the start. Until then, Change password… says
that the user must log in one time first.

#### Wipe the memory

1. Go to Administration, Reset.
2. Select **Wipe memory…**.
3. Select the checkbox and enter your password.

- **Deleted.** The threads, projects and memories of all users in General
  and Private, with their thread files and Nix stores.
- **Kept.** Users, passwords, endpoints, models, settings and the persona.
- **Skills.** Skills stay while **Keep everyone's skills** is selected.
  Clear the checkbox to delete them too.
- **Work in progress.** If work runs, the harness sends a stop to each item
  and lists the items that it waits for. Then it lets the wipe continue.
- **Backups.** The wipe does not delete backups and update snapshots.

In a terminal, stop `lyricad` and run `sudo lyrica admin wipe`. It asks for
the passphrase, the login and the password of an administrator, and the
word `wipe`. It always deletes skills. It refuses while `lyricad` runs. The
thread files of each user go at the next unlock of that user.

#### Delete a user

1. Go to Administration, Users.
2. Select **Delete user…** on the row of the user.
3. Select the checkbox and enter your own password.

- **Deleted.** The login, threads, projects, memories, files and settings
  of the user.
- **Kept.** Threads that the user shared stay with the users who accepted
  them.
- **Yourself.** You cannot delete yourself. Thus there is always one
  administrator.
- **Work in progress.** The harness first stops work of the user that
  runs.
- **No export.** A user who wants to keep notes, pages or skills must
  export them from Memory or Settings, Skills before the deletion.
- **Backups.** Backups and update snapshots keep the encrypted data of the
  user until they become too old and are removed.

In a terminal, stop `lyricad` and run `sudo lyrica admin user remove
<login>`. It asks for the passphrase, the login and the password of an
administrator, and the login of the user.

<a id="reach-her-from-other-machines"></a>

## Reach Lyrica from other machines

### Direct

A new install starts in **Direct** mode.

- `lyricad` serves HTTPS on port 7340 of each LAN address and each
  Tailscale address, with its own certificate.
- When the addresses of the machine change, the next start makes a new
  certificate and logs its fingerprint.
- Direct stays on until an administrator selects a different mode in
  Administration, **Web access**. The modes are Only this machine, Direct,
  Tailnet, Built-in Caddy and A proxy elsewhere.
- Direct uses the Tailscale addresses of the machine. It does not use the
  address of the separate tailnet device of Lyrica.

The `tailscaled` of Lyrica has no interface. A connection to its tailnet
address on port 7340 or 7342 goes to the plain HTTP listeners of `lyricad`.
Thus `https://` never connects there.

Through the tailnet, use **Tailnet** mode and open
`https://<Lyrica's MagicDNS name>/` with no port. When Tailnet mode is on,
the harness sends a plain `http://` request on those ports to that address.
In the other modes, it answers with one sentence that tells you to turn on
Tailnet or Direct.

### Built-in Caddy

Use the built-in Caddy for your own domain name with a certificate that
browsers trust.

1. **Select a name and set its DNS record.** Use a name in a domain that
   you control, such as `lyrica.example.net`. Point its DNS record to one
   of the addresses that the page lists below **Serve on**. This is the
   Tailscale address of the machine or, with split DNS, its LAN address.
   The tailnet address of Lyrica is also possible: its `tailscaled` gives
   port 443 there to Caddy on the loopback of this machine, with **Tailnet
   name** on or off. A machine that is not on a tailnet can serve the name
   only on its LAN address.
2. **Make an API token at your DNS provider.** Limit the token to that one
   zone. The page lists the providers that Caddy was built with
   (Cloudflare, Porkbun, Namecheap, Route 53, DigitalOcean, Hetzner, deSEC,
   Duck DNS) and tells you how to limit each token. `lyricad` keeps the
   token encrypted. But the saved configuration of Caddy contains it
   unencrypted in its own state folder (mode `0700`). Thus keep the token
   limited.
3. **Apply the mode.** In Web access, select **Built-in Caddy**. Enter the
   name. Select the Tailscale and LAN addresses to serve on. Select the
   provider and paste the token. Apply.

- The certificate comes through a DNS-01 challenge. Thus the internet does
  not need access to the machine.
- A new name can take approximately 90 seconds.
- The page shows the state of the certificate with the address at which it
  was read. It shows where the DNS record of the name points, as this
  machine resolves it. It shows the last error of Caddy.
- To keep the ts.net name of Lyrica in operation, keep **Tailnet name** on.
  It is on when you change from Tailnet mode. Then the two names open the
  web UI.

### Other facts

- **A change never locks you out.** The old configuration continues to
  serve until the new configuration has a good certificate.
- **A proxy elsewhere.** This mode is for a Caddy or a different proxy on a
  different machine of your network. The page gives you a Caddyfile snippet
  and a certificate to pin. The details are in
  [docs/daemon.md](../daemon.md#web-access).
- **Locked daemon.** Caddy and Direct continue to serve while `lyricad` is
  locked. Thus you can open the unlock page after a restart of the machine.

### The tailnet

The `tailscaled` of Lyrica runs from the install. It does not join a
tailnet until you join one with an auth key, on the setup page or in
Administration, **Tailnet**.

- After that, **Tailnet** mode in Web access serves the web UI at the
  ts.net name of Lyrica through `tailscale serve`.
- With **Tailnet name** on, Built-in Caddy serves the ts.net name together
  with its configured name.
- If Lyrica leaves the tailnet, only the ts.net name stops. The name of
  Caddy continues to operate.
- The harness sends all other ports on the tailnet address of Lyrica to
  the loopback of this machine. Thus a service that you add there is also
  available from that tailnet.
- A Tailscale ACL that permits only port 443 to the tailnet device of
  Lyrica closes that path.

The details are in [docs/daemon.md](../daemon.md#the-tailnet).

<a id="give-her-models"></a>

## Add models

Lyrica has no model until you add one. [docs/models.md](../models.md) is
the reference.

- Each user has two columns: **Private threads** and **General threads**.
- Each column follows a preset. The preset gives an ordered list of models
  to each task. Tasks are, for example, the main conversation, subagents,
  titles, sleep, dictation and read aloud.
- The harness uses the first model in the list that answers.
- Private threads and local-only threads use only the Private column.

**Dictation.**

- Dictation in a general thread uses the list of the General column if that
  column has one. If not, it uses the list of the Private column.
- A cloud model such as the OpenAI `gpt-transcribe` is permitted in the
  General column. Your selection of the model is your consent.
- On an OpenAI-compatible endpoint, the harness marks models for Dictation
  if their IDs contain `transcribe` or `whisper`. For a model with a
  different name, use **Add a model by hand** and select **Dictation**.

### Claude Console

1. Go to Models → Hosts and endpoints → **Add endpoint**.
2. Set Kind to **Claude Console**.
3. Enter a workspace API key from
   [Claude Console](https://platform.claude.com/) and save.
4. Select one of the discovered models in a General thread or in Models →
   Tasks.

These calls use the billing of the API workspace. To use the subscription
sign-in of Claude Code, select **Claude plan**.

### An OpenAI-compatible endpoint

1. Go to Models, Hosts and endpoints, **Add endpoint**.
2. Enter the Name, set Kind to Custom, and enter the Base URL and the API
   key.
3. Select the Local or the Cloud checkbox.

Shared endpoints are available to all users. Only an administrator can add
one. These commands do the same in a terminal:

```sh
lyrica admin models endpoints add openrouter cloud https://openrouter.ai/api/v1 --shared
lyrica admin models preset set general chat shared.openrouter/<model-id> --user ada
lyrica admin models preset list --user ada
```

**Model lists.**

- The harness reads the model list of an endpoint when you add or edit the
  endpoint. **Read its models** in the ⋯ menu of the endpoint also reads
  it.
- **Read model lists daily** is a switch in the Hosts and endpoints header.
  It is on by default. It reads each list one time each day. Thus new
  models show, and removed models go to Clean up. It calls no model.
- The daily read includes shared endpoints only for an administrator who
  keeps the switch on.

**Enabled models.**

- To keep a model out of all lists and pickers, clear **Enabled** adjacent
  to the model in the "N models" list of the endpoint.
- As an alternative, clear **All** above the list, then select the small
  number of models that you want. After a search, **All matches** changes
  only the matches.
- The setting stays after a new read of the list. A list with more than
  twelve models gets a search box.
- Use this to decrease an OpenRouter sign-in to a small number of models.
- When the endpoint stops some models, **Remove missing models…** in its ⋯
  menu removes all missing models at the same time.

### A model host

A model host is your own GPU machine that runs the host stack. Refer to
[model-hosts.md](model-hosts.md).

### llama-server, LM Studio, KoboldCpp

These servers on your network are plain local endpoints.

- A bare address and port, such as `192.168.1.50:1234`, is sufficient as
  the Base URL. The harness adds `http://` and `/v1`.
- For tool calls, start llama-server and KoboldCpp with `--jinja`. KoboldCpp
  also needs `--jinja_tools`.
- If the server does not report a context window, enter one manually
  (`endpoints model … --context`).

### Image models

The `image` tool creates and edits pictures through one of these sources:

- a ChatGPT plan
- an OpenAI API key
- confirmed recipes on a paired model host

It upscales only through host recipes.

**Task lists.** The tool uses these task lists:

| Task | Name in the UI | Note |
|---|---|---|
| `image.fast` | Fast images | |
| `image.create` | Quality images | |
| `image.edit` | | |
| `image.translate` | Image translation | Only translation pipelines on a host, such as Headless Koharu |
| `image.upscale` | | |

- Private threads and local-only threads always use the lists of the
  Private column.
- Each list is an ordered fallback. A create uses the first entry that is
  applicable. If that entry fails, it goes down the list.
- A create uses Fast images, unless the call asks for quality.
- Fast images reads the Quality images list until it has its own list.
- The harness saves the results in the encrypted thread folder, with no
  prompt metadata.

**Use for.** This setting gives each image model one of three values:
**Fast**, **Quality** or **Both** (the default).

- A request skips models that are set only for the other tier.
- The Fast images and Quality images lists show only models for their tier
  or for Both.
- The harness saves the setting immediately.
- Hosts keep their recipe defaults for the two tiers. OpenAI uses low or
  high quality.
- Set it in **Models → Image models**, in the opened row of the model. The
  model can be a host recipe, ChatGPT Images, or the model of a key after
  Generate is on.

**Cloud images.** To make images in the cloud, add an endpoint in Models,
Hosts and endpoints:

- **ChatGPT plan.** Select Add endpoint, set Kind to ChatGPT plan, and sign
  in. Images count against the limits of the plan. Edits with a mask skip
  the plan. Edits without a mask operate.
- **OpenAI API key.** Select Add endpoint, set Kind to Custom, set the Base
  URL to `https://api.openai.com/v1`, select Cloud, and enter the key. The
  default name is **OpenAI**. You can change the name. The examples below
  use `openai-images`.

**ChatGPT Images.** A signed-in ChatGPT plan shows one image model,
**ChatGPT Images**, below Cloud on Models, Image models. OpenAI does not
let the sign-in of the plan make images. Thus ChatGPT Images runs your own
Codex:

1. Go to Settings, **Codex**.
2. Select **Sign in**.
3. Open the page that it shows, sign in to ChatGPT and enter the code.

Images then use the Codex limits of your plan.

**A key.** For a key, open Image models, then **Other cloud models** at the
bottom of the Cloud group. Select **Generate** and **Edit** for each model
that supports them (`gpt-image-1`, for example). Only the owner of the
endpoint can change them. For a shared endpoint, only an administrator can.

**Plan first, key second.** To use the plan first and the key as a paid
fallback, put ChatGPT Images first in the image lists of the General
threads column. Put the model of the key after it.

**Lists.** Then put models in the lists, in Models, Tasks, or in a
terminal. Use `private` for the Private column and `general` for the
General column:

```sh
lyrica admin models preset set general image.fast openai-images/gpt-image-1 --user ada
lyrica admin models preset set general image.create openai-images/gpt-image-1 --user ada
lyrica admin models preset set general image.edit openai-images/gpt-image-1 --user ada
lyrica admin models preset set private image.upscale '<host>/<recipe>' --user ada
```

**Embeddings and reranking.** An **Embeddings** model from a model host
lets recall search by meaning and by words
([Recall by meaning](model-hosts.md#recall-by-meaning)). A **Reranking**
model then keeps only the memories that are about the message
([Reranking](model-hosts.md#reranking)).

**Refusals.** When a model refuses, the image says that the model declined,
and there is no fallback.

- **Edit message** puts the request back in the composer while it is still
  the last message.
- **Resend** asks the same model again.
- **Try** with a model name shows when an applicable model on a different
  endpoint follows in the list.
- A retry does not change your task lists.

**Photos of yourself.** To use a photo of yourself as a reference or as the
image to edit, upload it to the thread. It goes to the same places as the
models of that thread, as all other images do.

**Diagrams.** Diagrams with exact layouts render offline, with the headless
Chromium and the fonts in the sandbox. No GPU is necessary
([docs/workspace.md](../workspace.md#images)).

- `install.sh` installs Chromium and the fonts.
- On NixOS, they are in the default `sandboxPackages`. Keep them if you
  override the list.
- An install from before them gets them on its next `install.sh` run or
  rebuild.

<a id="give-her-folders-and-a-network"></a>

## Grant folder and network access

### Folders

The `read`, `write`, `edit` and `bash` tools run in a sandbox. The sandbox
contains only the folders that a thread was granted. An administrator sets
a list of folders for each user and each pool (general or private), and the
thread gets folders from that list. With no granted folder, the agent can
work only in the folder of each thread, in the encrypted home workspace of
the user.

```sh
lyrica admin grants add --user ada --pool general /srv/shared/notes
lyrica admin grants list --user ada
```

A granted folder must obey these rules:

- It is a real directory, with no symlinks on its path.
- The `lyrica` user can read it. For folders that the agent writes to, give
  access through the group of the user or an ACL.
- It is not in the two pools at the same time.

You can never grant these folders: `/opt/lyrica`, the state of the updater,
the snapshots, and the `tailscaled` folders of Lyrica
(`/var/lib/lyrica-tailscale`, `/run/lyrica-tailscale`). The same lists are
in Administration, Users.

### Network

Network defaults are set for each user and each pool:

| Pool | Internet | Local services | Uploads |
|---|---|---|---|
| General threads | on | off | on |
| Private threads | off | off | on |

- **Uploads.** With Uploads off, the commands and the browser of the agent
  can only read from the internet, through the relay of the daemon.
- **Mullvad.** Off by default. With Mullvad on, commands, fetches and the
  browser go out only through Mullvad. An administrator must set up Mullvad
  first ([Route browsing through Mullvad](#route-browsing-through-mullvad)).
- **Page reader.** Off by default. With Page reader on, a different model
  reads each fetched page and gives only its answer to the agent.

Change the defaults in Settings, Network, or with `lyrica admin net`. For
example: `lyrica admin net set --user ada --pool general uploads off`. The
default mode and Allow bypass are in Settings, Permissions. The default of
Fallback is in Models, Tasks. Each thread can decrease or increase its own
access in the thread settings drawer.

<a id="give-her-web-search"></a>

## Enable web search

The `web_search` tool sends its queries to one SearXNG instance
([searxng.md](searxng.md)).

- On NixOS, the module runs one, unless `services.lyrica.searxng = false`.
- On Debian or Ubuntu, `install.sh` asks if it must run one in Docker on
  the same machine.
- In these two cases, the harness fills in the address in Administration,
  **Web search**.
- In other cases, host a SearXNG and enter its address there.

The status shows **Reachable** after a test search is successful. Then each
thread with the Web search switch on can search. This includes private
threads: the engines get the query, but never the name of the user.

**`web_fetch`.** This tool reads a page with `curl` in the sandbox of the
thread. Thus the network switches of the thread control its access.

**`browse`.** This tool is behind the same switch. With it, the agent
clicks through a page, fills in fields and logs in. It uses a browser that
belongs to the thread, with the same network switches. It needs Chromium
and node in the sandbox, which the install supplies. The agent asks you
before it sends a form.

**Tick bot checks.** This switch is in the same section and is off by
default. With it on, the agent can select a simple "I'm not a robot"
checkbox on a page. With it off, the browser tool does not show those
checks to the agent.

**Offline Wikipedia.** An offline copy of Wikipedia lets search and fetch
operate without the internet ([wikipedia.md](wikipedia.md)):

1. Download a ZIM file into a folder.
2. Point `services.lyrica.zimDir` or `LYRICA_ZIM_DIR` to the folder.

The harness then fills in the **Kiwix address** in the same section.

<a id="send-her-browsing-through-mullvad"></a>

## Route browsing through Mullvad

A thread with the **Mullvad** switch on connects to the internet only
through Mullvad. Thus the sites that the agent visits get the address of
Mullvad, not the address of your server.

`lyricad` runs one WireGuard tunnel for all such threads. It uses
wireproxy, a userspace WireGuard client. On NixOS, wireproxy comes from
nixpkgs and is on the PATH of `lyricad`. On Debian, `install.sh` builds it
into `/usr/local/bin/wireproxy`. No other traffic of the machine goes
through the tunnel.

1. **Get a configuration.** On mullvad.net, open **WireGuard
   configuration** (mullvad.net/account/wireguard-config). Generate a key,
   select one server and download its `.conf`. This uses one of the five
   devices of the account.
2. **Save the configuration.** In Administration, **Web search**, select
   **Set up…** for Mullvad. Paste the text of the file into **WireGuard
   configuration** and select **Save**. The line shows **Connected** with
   the city after the check of Mullvad finds the tunnel.
3. **Turn Mullvad on.** Turn **Mullvad** on for a thread in its settings
   drawer, or as a default in Settings, **Network**.

**SearXNG through Mullvad**, in Administration, **Web search**, also sends
web searches through the tunnel. Some engines refuse Mullvad addresses.

While the tunnel is down, a thread with Mullvad on has no internet. The
harness never sends its traffic from your own address as an alternative.

**Remove…** deletes the configuration. The device stays on your Mullvad
account until you remove it there.

<a id="give-her-nix-and-nixos-lookups"></a>

## Enable Nix and NixOS lookups

mcp-nixos is an MCP server for NixOS. It finds NixOS packages and options,
Home Manager options, flakes and the documentation of Nix functions. It
also reads the flake inputs and the Nix store of the machine. The details
are in [nixos-mcp.md](nixos-mcp.md).

1. Add `services.lyrica.mcpNixos = true;` adjacent to
   `services.lyrica.enable = true;`. This line is in the modules list of
   `/etc/nixos/flake.nix` (step 6 of the NixOS install), or where your
   system sets `services.lyrica.enable`.
2. Run `sudo nixos-rebuild switch --flake /etc/nixos#lyrica`.
3. Add the server in Settings, **MCP servers** as a General server at
   `http://127.0.0.1:8001/mcp`.
4. Give the server to the threads or projects that need it.

<a id="give-her-ebay"></a>

## Enable eBay lookups

The eBay MCP server searches listings and reads item details through the
public eBay APIs. It is read-only and needs a free eBay developer keyset.
It runs as a command in the sandbox of the thread. The details are in
[ebay-mcp.md](ebay-mcp.md).

1. Install the server. On NixOS, set `services.lyrica.ebayMcp = true`,
   which puts it in the sandbox tools. On Debian, run `npm install -g
   --prefix /opt/lyrica/tools @ebay/npm-public-api-mcp`.
2. Add the server in Settings, **MCP servers** as the command
   `ebay-mcp-server`. Put the keyset in its Environment field.

<a id="give-her-repositories"></a>

## Connect Git repositories

The agent works on code in Git repositories as the project threads of
Claude do.

### Git accounts

Each user adds their accounts in Settings, **Git accounts**. The types are
GitHub, Forgejo, Gitea and Other.

- An account has a host, the login of the account and a token, in one pool.
- The harness checks the account against the host before it saves it.
- A GitHub account is general only.
- A private account must be on a host on your own network, unless you
  confirm that you want to add it.

### Tokens

Make each token fine-grained, for the repositories that the agent works on,
with no admin rights.

- For most work, give **Contents** and **Pull requests** read and write.
- For work on the harness repository, also give **Issues** read and write
  and **Actions** read.
- A fine-grained token cannot write to a repository that a different
  personal account owns. An example is the harness code in your account.
  For a public repository of this type, use a classic token with only
  `public_repo`
  ([workspace.md](../workspace.md#working-on-lyricas-code)).
- That classic token has access to each public repository that the account
  of the agent can write to. Thus keep that account a collaborator on that
  one repository only.
- The token stays in `lyricad` and never goes into the sandbox. But each
  command in a thread that has the repository can use the token on that
  host.

### Forgejo and Gitea certificates

A Forgejo or Gitea host needs a certificate that the public trusts.
Examples are a certificate from Let's Encrypt or from `tailscale cert`,
which Tailscale Serve uses. You cannot add a host with a certificate from
your own authority at this time. `lyricad` checks the account against the
host, and it trusts only the authority list of Node.

### Webhooks

The **Webhook** section shows in the drawer of a Forgejo or Gitea account
whose host is on the network of the server. It contains a URL on the
tailnet address of the server and a secret. There is one URL and one secret
for each account.

Without a webhook, `lyricad` polls every 2 minutes. With a webhook, the
forge tells `lyricad` when a pull request changes. To use it, add the URL
and the secret as a webhook on the repository:

- Keep the content type `application/json`. `lyricad` refuses a
  form-encoded body.
- Select these events: pull request, pull request reviewed, pull request
  comment and status.
- For one day after the last webhook of a repository, `lyricad` polls it
  only every 10 minutes. Thus an event that you did not select can wait
  that long.
- The forge machine must be on the same tailnet, because the URL uses the
  tailnet name of Lyrica.
- Forgejo and Gitea refuse to deliver to a private address, unless the
  `app.ini` of the forge permits it. Add the tailnet name of Lyrica or
  `100.64.0.0/10` to `[webhook] ALLOWED_HOST_LIST`. Keep `external` in the
  list if the forge sends other webhooks to public hosts. For example:
  `ALLOWED_HOST_LIST = external,100.64.0.0/10`. Then restart the forge.

GitHub continues to use polling. Its account drawer has no Webhook section.

### Repositories in a thread

The **Repositories** row of a project (Project settings → Access) and the
thread drawer list the repositories of a thread. Each thread clones its own
copy into `/workspace/repos`. `gh` and `tea` there use the correct account
automatically. The details are in
[docs/workspace.md](../workspace.md#git-accounts-and-repositories).

### Dependencies

The harness installs the dependencies of each clone in the sandbox
([docs/workspace.md](../workspace.md#dependencies)).

- If the project has an **Install** command (Project settings → Code), the
  harness uses it.
- If not, the lockfile selects npm, pnpm, yarn, uv or a Python `.venv`.
- npm and the Python venv are already in the sandbox. `install.sh` installs
  `python3-venv`. An older install gets it on its next `install.sh` run.
- For the other installers, put the installer where the sandbox can find
  it. On NixOS, add `pnpm`, `yarn` or `uv` to `sandboxPackages`.
- On Debian or Ubuntu, install it into the tool prefix: `npm install -g
  --prefix /opt/lyrica/tools pnpm`, or a binary in `/opt/lyrica/tools/bin`.
  This keeps the `/usr` of the machine as it is. A program in `/usr` also
  operates.

Until the installer is there, the turn gets the message "dependencies
didn't install". If the installer is missing, the message includes "a
program it needs isn't installed in the sandbox".

### Checks

In code mode, the agent reads the `AGENTS.md` (or `CLAUDE.md`) of each
checkout and obeys its rules.

To make the code threads of a project prove their work, list the commands
of the project below **Checks** in Project settings → Code. Examples are
`npm run typecheck` and `npm test`. The maximum is 8 commands.

- When a code thread completes a turn that changed files, each check runs
  in the sandbox, in each checkout. Each check has 10 minutes.
- The thread shows **Checks** passed or failed.
- A failure goes back to the agent for a repair, for a maximum of 3 rounds.
- After that, the agent reports the work as not done. In a project, the
  harness tells the project chat which checks fail.

The details are in [docs/workspace.md](../workspace.md#project-checks).

### The evidence judge

After the checks, the code model can compare the reply of the agent with
the results that the tools showed. If the results do not show that the work
is done, it sends the agent back one or two times. The thread then shows an
**Evidence** notice, **checked** or **not shown**, adjacent to Checks.

**Evidence judge** is adjacent to Code mode in the thread drawer and in
Project settings → Threads. It has three values
([docs/workspace.md](../workspace.md#the-evidence-judge)):

| Value | Effect |
|---|---|
| **Off** (default) | The model never judges. |
| **On** | The model also judges on a cloud model, which uses tokens of that model. |
| **Local only** | The model judges only if the code model is local. |

A project that did not set a value starts its new threads with Off.

### The harness code

[docs/workspace.md](../workspace.md#working-on-lyricas-code) gives the
one-time setup on GitHub for the harness code: the account of the agent as
a collaborator, its token as a Git account, the rules for `main` and its
`lyrica/*` branches, and CODEOWNERS.

Each deployment that works on the harness code has its own GitHub account.
[docs/briefs/lyrica-project.md](../briefs/lyrica-project.md#more-than-one-deployment)
tells you how to run a development deployment and your usual deployment at
the same time.

<a id="give-her-claude-on-your-claude-plan"></a>

## Use Claude on your Claude plan

The agent can use Claude as a chat model on your own Claude plan. For each
answer, `lyricad` runs the Claude Code program of Anthropic on this server.
Claude Code keeps your sign-in. `lyricad` never reads or stores it.

1. Open Models, **Hosts and endpoints**, then **Add endpoint**. Set Kind to
   **Claude plan**.
2. Select **Sign in with Claude**. The page of Anthropic opens in a new
   tab. You can also open it with the **Sign-in page** link.
3. Approve on that page and copy the code that it shows.
4. Paste the code into **Code** and select **Finish**.

- Your home workspace must be mounted for the sign-in.
- If **Not installed** shows in the position of the button, `lyricad` found
  no Claude Code on this server. On NixOS, check `claudeCodePackage`.
- The models of Claude go into your lists, as the models of all cloud
  endpoints do.
- A subagent step that asks for Claude by name runs on these models. The
  harness uses a paid Claude model from an API key only when you tell it
  to.

Claude is a cloud model. Private threads and local-only threads never use
it.

- **Plain prompt**, in the Edit of the endpoint, omits the prompt of the
  agent in calls to Claude. Thus the answers lose the persona, pinned
  messages and automatic recall, but the cache can be more effective. The
  agent tools still operate.
- **Sign out** in the ⋯ menu of the row signs Claude Code out. **Sign in
  again** there signs it in again.

The details are in
[docs/models.md](../models.md#claude-on-the-users-plan).

<a id="give-her-another-computer"></a>

## Connect another computer over SSH

A **machine** is a different computer on which the agent works through
SSH. The reference is [docs/workspace.md](../workspace.md#machines).

- The agent uses a dedicated account on the machine.
- The machine is in one pool (general or private).
- The machine has a **mode limit** that the agent cannot go above: Ask,
  Accept edits or Auto. New machines start at Ask.
- The Add machine page in Settings can also log the agent in as your own
  account (**Account: Mine**). It first shows warnings and asks you to type
  the name of the machine. The command below always uses a dedicated
  account.

```sh
lyrica admin ssh add --user ada office ada-lyrica@office.lan --pool general --limit ask
```

`--root <path>` limits the reads and writes of the agent on the machine.
The command has three steps.

### Step 1: run the setup on the machine

The CLI makes a key pair and prints a setup block. Paste the block **on the
machine as a user with sudo**. If the machine has no sudo, install it
first, or paste the block as root with each `sudo ` removed.

The setup block does these things:

1. **Account.** If the machine does not have the account, the block makes
   it with `useradd`. The password is `*`, thus only the key of the agent
   can log in.
2. **Key.** It puts the public key into
   `/etc/ssh/authorized_keys/<account>`. Only root can change this file.
   A key that is already there stays.
3. **sshd configuration.** It adds a `Match User` block in
   `/etc/ssh/sshd_config.d/lyrica-<account>.conf`.
4. **Reload.** It runs `sshd -t && systemctl reload ssh`. If the unit has
   the name `sshd`, it uses that name. On OpenRC, it runs
   `rc-service sshd reload`.

These notes apply to the setup block:

- **NixOS.** Select **System: NixOS**. You then get a module for your
  configuration and a rebuild, not this block. If you paste this block on
  NixOS, it stops before it changes the system and tells you.
- **Alpine and similar systems.** On a system without `useradd` or
  `/bin/bash`, make the account yourself first.
- **`ssh.socket`.** On some systems, `ssh.socket` holds port 22: Ubuntu
  22.10 and later, and some Debian and Proxmox container images. There the
  block runs `systemctl try-restart ssh.service`, because a reload there
  kills sshd.
- **A failed `ssh.service`.** An older setup can leave `ssh.service` failed
  on such a system. Run
  `systemctl stop ssh.service && systemctl restart ssh.socket` to get
  logins back.
- **Key line.** The key line has `restrict`: no forwarding, no agent and no
  pty. It has no `from=` addresses. Thus the Lyrica server can move to a
  different network and keep its access.
- **A second run.** If you run the setup again, it replaces an older line
  for the same key.

#### Root access on the machine

The CLI also prints optional commands that give root access to the agent.

- **Sudo without a password.** Use this command only if you fully trust the
  models that you run. It adds `<account> ALL=(root) NOPASSWD: ALL` to
  `/etc/sudoers.d/lyrica`, and `visudo -c` checks the file.
- **Exact commands.** The Add machine page in Settings has one box for each
  command. It builds the same type of sudoers command from the boxes.
- **Sudo, with password.** You select a password for the account of the
  agent at a `passwd` prompt. SSH logins cannot use this password. The
  command adds `<account> ALL=(root) ALL`.

With **Sudo, with password**, you type that password on the card of each
root step and select Run. As an option, the harness keeps the password in
memory for a maximum of one hour.

- The password never goes into the chat.
- Usual agent commands cannot read it.
- A process of the account that is made to catch it can get it. Thus the
  password protects against mistakes. It does not protect against a model
  that tries to get root.
- Exact commands, or root steps in your own terminal, are stronger.

A root step that the agent cannot run on the machine comes to you on a
card. Run it with your password or in your own terminal.

- When the card offers sudoers lines, it also has one command to paste on
  the machine. The command adds the lines and keeps the other lines of the
  file. It installs the result only after `visudo -c` passes. Thus you
  never open an editor.
- On a NixOS machine, the card offers a module
  (`security.sudo.extraRules`). Add it to the imports of your
  configuration, then run `sudo nixos-rebuild switch`. Exact commands there
  name programs in `/run/current-system/sw`.

### Step 2: confirm the host key

Press Enter. The CLI connects and prints the host key fingerprint of the
machine. It tells you if the machine accepted the SSH key. Then it asks you
to confirm the fingerprint. Compare it with the output of this command on
the machine:

```sh
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

The CLI saves nothing until you answer yes. If the address of a private
machine resolves to a location that is not on your network, the CLI asks
for a second confirmation.

### Step 3: use the machine

A thread gets a machine as it gets a folder. The tools of the agent then
accept the machine as a target.

**Commands that always ask.** A command that can destroy the machine always
asks with a warning, in all modes. Examples are a deletion of `/` or a home
folder, `mkfs`, `dd` to a device and `shutdown`.

**Commands that discard work.** These commands also ask: a recursive
delete, a force push, and git commands that discard work (`reset --hard`,
`clean`, the deletion of a branch or a stash).

- On a machine, they always ask.
- In the local sandbox, they also ask, with one exception. They do not ask
  if a user turned on **Allow bypass** (Settings, Permissions, New threads)
  and put the thread in **Bypass permissions**.

**MCP servers and bypass.** While Allow bypass is on, the drawer of each
MCP server (Settings, MCP servers) has its own **Allow bypass**. It is off
by default, and it asks before it goes on.

- With it on, threads in Bypass permissions use the tools of that server
  that change things, and the tools do not ask.
- Forms, attachments and open-world tools still ask.
- If you turn Allow bypass off, all servers ask again.

### The web UI

The same three steps are in the web UI, in Settings, Machines, **Add
machine** (SSH or Proxmox). There, too, the harness saves nothing before
you confirm the fingerprint.

- The row of each machine shows if the harness can connect to it.
- The ⋯ menu of the row has Replace key and Remove. It also has Use anyway
  if the address of a private machine left your network and the harness
  blocked the access.
- You can ask the agent in any thread how to add a machine. The agent tells
  you how to use the page and explains the setup block.
- Only you can add the machine. The agent must never ask for the key or the
  token in the chat. If it asks, do not give them.

### Requirements

**On the machine.** The machine needs OpenSSH 9.6 or later, or a
distribution build with the Terrapin correction (strict key exchange). If
you add an older machine, the result is "the server doesn't offer strict
key exchange; update its OpenSSH".

**On the Lyrica server.** Each SSH connection runs in its own sandbox.

- The server needs `bwrap`, `pasta`, `nft`, `unshare` and `bash`. The
  install script installs them, and the NixOS module includes its own.
- The network self-test must pass. When the journal shows "network is off
  for every thread", each machine call also fails. There is no fallback.

### Key changes and failed logins

**A changed host key.** If the host key of a machine changes, each call
fails until you confirm the new key. Use Replace key in the ⋯ menu.

**A failed SSH login.** The login can fail in these conditions:

- You installed the machine again.
- The machine was added before 2026-11-16, and the Lyrica server moved to a
  different network. The key line of such a machine is pinned to the old
  addresses of the server.

The page then shows the setup block of the current key again. Run the block
and select **Test**. As an alternative, **New key pair** makes a new pair.
The old key line stays on the machine until you remove it manually.

### List and remove machines

- `lyrica admin ssh list --user ada` shows the pool, the limit and the
  confirmed key of each machine.
- `ssh remove --user ada <name>` removes one machine.

A removal in Settings, Machines does not change the machine. The dialog
offers commands to paste on the machine. They remove the SSH key, the
sudoers lines or the full account. On your own account, they remove only
the key. The daemon runs none of these commands.

**NixOS machines.** On a machine that was added as **System: NixOS**, the
sudo blocks are `security.sudo.extraRules` in the same module. To remove
the machine:

1. Remove the module from your configuration.
2. Rebuild. NixOS then removes the account, the key and the sudo rules of
   the agent.
3. Delete the home folder of the account. NixOS keeps this folder.

### Old SSH targets

- SSH targets from before machines became general machines at Ask.
- A target that never connected has no confirmed key. Add it again:
  `ssh remove --user ada <name>`, then `add`.
- Do the same for a machine from before 2026-10-11 that never connects,
  although you ran its setup. Approximately one key in 256 from before #96
  was a key that OpenSSH could not load, and the harness does not check
  saved keys.

<a id="give-her-a-proxmox-node"></a>

## Connect a Proxmox node

A **Proxmox machine** is a Proxmox VE node or cluster. The agent connects
to it through its HTTPS API with a token, and never through a shell. The
reference is [docs/workspace.md](../workspace.md#proxmox).

- The agent can list VMs and containers, and read their status and
  snapshots.
- The agent can start, shut down, stop or restart the guests that the
  token permits.
- The agent can do nothing else: no destroy, no create, no console and no
  snapshot changes. The file tools and the shell tools refuse a Proxmox
  machine.
- A Proxmox machine is in the same list as SSH machines, with a pool and a
  mode limit.

**The daemon refuses the Proxmox node that runs its own VM or container.**
There is no procedure to add that node at this time. The error gives the
reason: the address of the node is this computer or its gateway, or a guest
there has the name or the MAC address of this computer.

1. **Make a user, a role and a token.** On the Proxmox node, as root, make
   a user for the agent, a role that can only see and power VMs, and a
   privilege-separated token:

   ```sh
   pveum user add lyrica@pve --comment Lyrica
   pveum role add LyricaPower --privs "VM.Audit VM.PowerMgmt"
   pveum user token add lyrica@pve agent --privsep 1
   ```

   The last command prints the secret of the token one time. The token that
   the agent uses is `lyrica@pve!agent=<that secret>`.
2. **Give the permissions.** Give read access to all paths. Give power
   access only on the VMs that the agent can manage: one `/vms/<id>` at a
   time, or a `/pool/<name>`. A separated token has only the rights that
   the token and its user both have. Thus give each role to both:

   ```sh
   pveum acl modify / --roles PVEAuditor --users lyrica@pve --tokens 'lyrica@pve!agent'
   pveum acl modify /vms/101 --roles LyricaPower --users lyrica@pve --tokens 'lyrica@pve!agent'
   ```

   Never give the agent `PVEVMUser` or `Sys.PowerMgmt`. The console rights
   and the guest-agent rights of `PVEVMUser` run code in the guests.
3. **Record the certificate fingerprint of the node.** You compare it in
   the next step:

   ```sh
   openssl x509 -noout -fingerprint -sha256 -in /etc/pve/local/pveproxy-ssl.pem
   ```

   If there is no `pveproxy-ssl.pem`, use `pve-ssl.pem` in the same folder.
4. **Add the machine.** On the Lyrica machine, run this command:

   ```sh
   lyrica admin proxmox add --user ada hypervisor https://pve.lan:8006 --pool general --limit ask
   ```

   The command prints the setup above again. It shows the fingerprint of
   the certificate and asks you to confirm it. Then it asks for the token
   at a hidden prompt. It sends the token nowhere until you confirm the
   fingerprint. It saves the machine only after the token operates. If the
   address of a private machine resolves to a location that is not on your
   network, it asks a second time.

**Your own Proxmox user.** To use your own Proxmox user and not
`lyrica@pve`, select **Account: Mine** on the page and give the name of the
user (for example `root@pam`).

- The block that the page prints then makes only a privilege-separated
  token on that user, with the same two roles. Thus the token has only
  those rights, whatever rights your user has.
- The token that the agent uses is then `root@pam!lyrica=<its secret>`.
- The page lists the consequences before you can confirm.
- The page refuses a token on a different user. It also refuses a token
  that can do more than see and power VMs, such as one without privilege
  separation. It tells you what it found.

**Use.** A thread gets a Proxmox machine as it gets any machine.

| Action | Approval |
|---|---|
| List, status, snapshots | Never asks |
| Start, shut down | Asks as a command does, by the mode of the thread and the limit of the machine |
| Stop, restart | Always asks, with a warning |

**A changed certificate.** Proxmox renews its certificate. If the
certificate of the node changes, each call fails until you confirm the new
fingerprint. Use Replace key in the ⋯ menu of the row in Settings,
Machines. Replace key also accepts a new token. As an alternative, run
`ssh remove --user ada <name>`, then `proxmox add` again.

**The web UI and the list.**

- Add machine in Settings, Machines, with Proxmox as the type, is the same
  as the command.
- `lyrica admin ssh list --user ada` shows Proxmox machines with the SSH
  machines. `ssh remove --user ada <name>` removes one.
- A removal in Settings offers the `pveum` commands that delete the token
  of the agent on the node. If the Proxmox user was made for the agent, it
  also offers the command that deletes the user.

## Get pushes on your phone

`lyricad` can send a push to an [ntfy](https://ntfy.sh) topic when an item
waits for you: a question, a permission, a share, a persona change or a
thread. A push contains only that fact, such as "A question is waiting." or
"3 things are waiting.". It never contains message text. Each user sets
their own destination.

1. Install the ntfy app on your phone. Subscribe to a topic name that
   nobody can guess. On ntfy.sh, the topic is the only secret.
2. In Lyrica, go to **Settings → Push** (after Appearance). Enter the
   **URL** of the topic, such as `https://ntfy.sh/<topic>`. For a private
   ntfy server that needs a login, put an access token in **Token**. The
   harness sends it as a Bearer token.
3. Keep **Include a link** off, unless you want a tap on the push to open
   Notifications. The link gives the address of this server to the
   receiver.
4. Select **Save**, then **Send a test**. The page shows **Sent**, or the
   status and the reason from the receiver.

A failed push shows "Last push failed at" with the time and the status,
until the next push is successful.

- Users who are not administrators need a public HTTPS host.
- An administrator can also use an ntfy server on your own network (private
  addresses or the tailnet), and HTTP is permitted there.
- The harness always refuses loopback addresses, link-local addresses, this
  machine and the front door.
- To replace the destination, enter the full URL and the token again.
  **Turn off** removes the destination.

## Day to day

### Logs

- Run `journalctl -u lyricad`, `journalctl -u lyrica-caddy` or
  `journalctl -u lyrica-tailscaled`.
- Each request logs one line with the route pattern and the status. The
  logs never contain message text or memory text.
- The TLS errors of Caddy go to `/run/lyrica-caddy/tls.log`, not to the
  journal. A DNS plugin can put its token in such an error.

### Kernel updates

Kernel updates are important for the built-in Caddy. Caddy receives HTTPS
from the network, thus a TCP defect in the kernel affects it first.

- CVE-2026-98432 is corrected in Linux 6.1.190, 6.12.113 and 6.18.56. The
  `linux-image` 6.12.113-1 of Debian 13 and 6.1.190-1 of Debian 12 have the
  correction.
- Keep the kernel up to date and restart the machine into the new kernel.
  On Debian, run `apt upgrade`. On NixOS, run `nix flake update` and
  `nixos-rebuild switch`.
- The unit of Caddy turns Multipath TCP off. This closes the known attack
  path, but it does not correct the kernel.

### Restart

Run `systemctl restart lyricad`.

- At the stop, the daemon stops all turns and sleep, unmounts the home
  workspaces and discards the keys.
- With no saved passphrase, the daemon starts locked.
- Browser sessions do not continue after a restart. Thus all users log in
  again.

### Terminal clients

- `lyrica chat` opens a conversation with the agent.
- `lyrica mem` shows and edits memory.
- The two commands ask for your Lyrica login and password, and they keep
  nothing on the disk.
- Root can run them with no more setup.
- To let a different account run them, add the account to the
  `lyrica-clients` group. On Debian and Ubuntu, run
  `usermod -aG lyrica-clients <account>`. On NixOS, add `"lyrica-clients"`
  to `users.users.<account>.extraGroups`. Then log out and log in again.

The commands are in [daemon.md](../daemon.md#terminal-clients).

### The agent name

The agent name is in Administration, Agent name, Name. A change of the name
does not edit the persona files. Memories and threads that are already
there keep the old name.

### Sleep

- Sleep runs at `sleep.time`. The default is 04:00 (Administration, Sleep).
- The time is in the time zone of each user (Settings, Profile, Time zone).
  Until the browser of the user sets the zone, sleep uses the zone of the
  server.
- Sleep runs for each user whose key is available.
- Each user can give a pool its own time, or set it to Only when I ask. Use
  Change… on the card of that pool on the Sleep page.
- The night tasks run at the same time, in the zone of the server. These
  are the model cleanup, the workspace sweep and the resolution of idle
  project threads.
- The **Sleep** page in the sidebar shows the runs of each night and has
  **Sleep now**.

### Where the data is

- All data is in `/var/lib/lyrica`.
- `self.db` and each `users/<id>/` directory are encrypted at rest.
- A copy that you make while the service is stopped is a backup. The backup
  is of no use without the passphrase.
- With the passphrase, the data of all users opens through the recovery
  copies. Thus keep the passphrase as carefully as the backup.
- The snapshots of the updater are in `/var/lib/lyrica-snapshots`. Only
  root can read them. The updater keeps only the newest snapshot, which it
  made before the release that runs.
- A restore keeps the databases that it replaced in a `<time>-set-aside`
  folder there. The next restore replaces that folder, and its earlier
  contents are then gone.

### Updates

An update is an annotated `update/<name>` tag on a commit of `main`. The
message of the tag is the update note.

- Administration, **Updates** shows the version that runs and the newest
  note.
- **Check** looks for an update. **Update** installs it.
- Select **Latest merge** to install the newest commit on `main` without a
  tag. This commit passed review, but nobody tagged it as a release. Thus
  it is less tested.

In a terminal, as root:

```sh
lyrica-update --tag update/<name>
lyrica-update --commit <whole commit on main>   # the latest merge
```

The updater does these steps:

1. It fetches from GitHub.
2. It builds the release as `lyrica-build`.
3. It does a smoke test of the release in a scratch home.
4. It lets the turns that run finish. It waits a maximum of 10 minutes. If
   the turns do not finish, it changes nothing.
5. It stops `lyricad`.
6. It makes a snapshot of the databases.
7. It switches the releases and starts the daemon.

**Probation.** The release is then on probation. Probation stops after the
daemon was unlocked for 10 minutes and all health checks passed.

- Without a saved passphrase, a person must unlock the daemon.
- A failed check or a crash loop moves the deployment back automatically.
  Notifications shows this for one week.
- A restart of the machine during probation starts probation again at boot
  (`lyrica-probation.service`). The 10 minutes then count again from the
  next unlock.
- If a different release runs at that time (after a rebuild or a rollback),
  that probation stops.
- An install from before the unit gets the unit on its next `install.sh`
  run. NixOS gets it on its next rebuild. An Update does not add it.

The Updates page shows each step. The state of the updater is in
`/var/lib/lyrica-update`.

**Packages.** An update installs no packages. When a release needs a new
package, install it manually or run `install.sh` from a checkout.

- **Node.** Releases since 2026-10-29 need Node 22.12 or later. On an older
  Node, the build of the update fails, and the daemon stays on the release
  that runs. Releases from 2026-11-16 need 24.15 or later, or 22.22.2 on
  Node 22. Thus upgrade Node first (NodeSource, as in
  [On Debian or Ubuntu](#on-debian-or-ubuntu)).
- **shellcheck.** Releases from 2026-11-10 use shellcheck. On Debian, run
  `apt-get install shellcheck`. On NixOS, do the next flake update and
  `nixos-rebuild switch`, because the module puts shellcheck on the PATH of
  `lyricad`. Until shellcheck is installed, the harness does not check
  sandboxed commands before they run. Nothing else changes.

**Units.** Updates never write units again, because `lyricad.service`
defines the confinement of the daemon.

- On Debian and Ubuntu, Administration → Status reports installed units
  that are different from the new release or missing. Run `install.sh` from
  a current checkout to update them.
- On NixOS, the module manages the units. Do a flake update and
  `nixos-rebuild switch` to update them.
- Releases from 2026-12-14 need the new unit, because it gives each thread
  a `/tmp` that stays between commands. Until you update the unit, the
  daemon refuses every command in a thread. The error tells you what to
  do.

**Failures.** If Check or Update fails with "The updater hasn't started",
run `systemctl status lyrica-update.path` and
`journalctl -u lyrica-update` to find the cause. A fetch that hangs stops
after 10 minutes.

**The updater itself.** The updater changes only when `install.sh` runs
again, or on NixOS with a rebuild. It never changes through an update.

### Rollback

- In Updates, **Roll back** in the ⋯ menu of the previous release goes back
  to that release.
- As root, `lyrica-rollback` goes back to the previous release. This is the
  only other release that the system keeps. After a rollback, it is the
  newer release that you left.
- Each update keeps only the release that runs and the release before it.
  On NixOS, these are the last two generations of the profile.
- If the previous release cannot read the databases, the rollback restores
  the newest snapshot that the release can read. It asks first, and
  `--yes` skips the question. If no snapshot is readable, it refuses and
  gives the oldest release to which it can go back.

A rollback to a release from before 2026-11-12, with Built-in Caddy and
**Tailnet name** on, makes the ts.net name of Lyrica unavailable. Turn
**Tailnet name** off and on again in Web access. The name of Caddy
continues to operate.

### Upgrading from a checkout

This procedure is for Debian and Ubuntu. On NixOS, use the flake update in
[On NixOS](#on-nixos).

Use this procedure to bring an older install up to date manually. It is
also the only procedure that installs new packages and units, because an
Update installs none. As root:

```sh
cd /root/lyrica && git pull
daemon/deploy/install.sh
```

- The script installs that commit as a release in the same way: the turns
  finish, then a snapshot, the switch and a restart. The restart logs out
  all users.
- It builds Caddy again only if a pin changed.
- It installs the packages, units and tools that the install does not have.
- An install older than 2026-12-07 (#1360) must install that commit first.
  The databases of this release do not migrate from an older schema.
- Check Node first. Releases from 2026-11-16 need 24.15 or later, or
  22.22.2 on Node 22 (NodeSource, as in
  [On Debian or Ubuntu](#on-debian-or-ubuntu)).

The items that an older install does not have can include these:

- headless Chromium and IBM Plex, for screenshots
- Codex
- ffmpeg and ffprobe
- the Python baseline: python3-bs4, python3-lxml, python3-requests,
  python3-html5lib, python3-yaml
- the usual tools: ripgrep, file, bc, xxd, hexdump, zip, tree, fd, sqlite3,
  yq, pdftotext, wget, lsof, strace, pandoc

On NixOS, the next `nixos-rebuild switch` installs all of these. It also
applies the SearXNG settings and starts SearXNG for web search, unless
`services.lyrica.searxng = false`.

Also update the model hosts of Lyrica. Then their recipes agree with the
release of the daemon
([Operating a host](model-hosts.md#operating-a-host)).

The header of the home page shows the git commit that runs. The header
contains the greeting, then the date, the time and "<version> · <build>".
The version is the name of the update tag, for example "2026-11-08". For
the latest merge, the version is "main-<commit>".

## Move to a new server

Use backup files to move the settings of the deployment to a different
machine, or to build the current machine again.

A backup contains settings, not data. Users and passwords, threads,
projects, memories, files and history do not move. Threads, projects and
memories have their own exports. The tailnet does not move.

1. **Export the server settings.** On the old server, go to Administration,
   **Backup**, **Export…**. Keep **Secrets** selected. Type a passphrase of
   12 characters or more two times and select **Export**. This saves
   `lyrica-server-<date>.lyrica`.
2. **Export the user settings.** Each user does the same for their own
   settings in Settings, **Backup**.
3. **Install the new server.** Set it up as in [First run](#first-run) and
   make the users again.
4. **Import the server settings.** Go to Administration, **Backup**,
   **Import…**. Select the file, type the passphrase and select **Server
   identity**. With the server identity, paired model hosts answer and you
   do not pair them again.
5. **Import the user settings.** Each user imports their own file in
   Settings, **Backup**.
6. **Join the tailnet again.** Use a new auth key (Administration,
   **Tailnet**).

**Contents of the server file.**

- the endpoints and model hosts that are shared with all users, with their
  keys
- the identity of the server
- the agent name and the persona
- the sleep time
- Web search, with the Mullvad configuration
- the name and the DNS settings of Web access

With Secrets cleared, the file is plain text and has no keys, no sign-ins
and no identity. Keep the passphrase in a different location from the file.
Without the passphrase, you cannot open the file.

**Rules for the import.**

- Select **Server identity** only when the new server replaces the old
  server. Stop the old server. Two servers that run must not have the same
  identity.
- Plan sign-ins and a Mullvad configuration operate on one server at a
  time.
- The import includes Web access only while the mode of the new server is
  Only this machine. The import never changes the mode.
- An import adds and replaces by name. It never deletes.

## Uninstall

The data of Lyrica is the important item. If you delete `/var/lib/lyrica`,
you permanently delete the memories and the threads of all users.

- If a user can want the data back, stop the service and copy the folder
  first. The copy opens only with the passphrase.
- Remove the model hosts of Lyrica first ("Uninstall" in
  [model-hosts.md](model-hosts.md)).

**NixOS.** Remove `services.lyrica` from the configuration and rebuild. To
delete the data too, delete the state folders that `--purge` deletes
(below).

**Debian or Ubuntu.** Run one of these commands as root, from the checkout
or from the installed release:

```sh
/opt/lyrica/current/daemon/deploy/uninstall.sh           # keeps Lyrica's data
/opt/lyrica/current/daemon/deploy/uninstall.sh --purge   # deletes it too
```

Without `--purge`, the script stops and removes these items:

- the units of Lyrica
- all of `/opt/lyrica`: the releases, the bare repository and the tool
  prefix with all programs that were installed there for the sandboxes,
  which includes an MCP server
- the updater
- the `lyrica` command, Caddy and the kiwix start script in `/usr/local`
- `/etc/lyrica`
- the caches
- the SearXNG container

Then it lists the items that it kept:

- `/var/lib/lyrica`
- the update snapshots (`/var/lib/lyrica-snapshots`,
  `/var/lib/lyrica-update`)
- the certificates of Caddy
- the Tailscale node of Lyrica
- the ZIM files
- the three service users

`--purge` also deletes those items and removes the users.

The script never removes these items. Remove them only if no other program
uses them:

- apt packages: bubblewrap, gocryptfs, Node and the other packages in
  [On Debian or Ubuntu](#on-debian-or-ubuntu), `tailscale` and
  `kiwix-tools`
- the Tailscale apt repository that install.sh added when Tailscale was
  missing: `/etc/apt/sources.list.d/tailscale.list` and
  `/usr/share/keyrings/tailscale-archive-keyring.gpg`

Remove the node of Lyrica in the admin console of your tailnet. If you
added a deploy key, remove it from the repository on GitHub.

## Checklist for the first install on your machine

Do these items in sequence the first time, and record where each item
stops. The code expects each item, but nobody confirmed it on real
hardware.

**NixOS.** These differences apply. The other items apply as written.

- Items 1 and 2 are a `nixos-rebuild switch` that builds the module, and a
  pass of `nix/check-host.sh` after the first run.
- `nix/check-host.sh` includes item 4. It includes item 5 after the daemon
  was unlocked (step 10 of [On NixOS](#on-nixos)).
- The code of item 3 comes from `lyrica admin setup-code`.

1. **Sandbox requirements.** Set the LXC features and the tun device from
   [In a Proxmox LXC container](#in-a-proxmox-lxc-container-debian-or-ubuntu).
   Then do the proofs in
   [docs/workspace.md](../workspace.md#host-requirements) as the `lyrica`
   user: `bwrap … /bin/true`, `pasta --config-net -- true` and `unshare -r
   unshare -r true`. On Ubuntu 24.04 or later, a bubblewrap "Permission
   denied" means that you must set
   `kernel.apparmor_restrict_unprivileged_userns=0` on the Proxmox host.
2. **install.sh.** `install.sh` runs to its end on a new system. Problems
   are most likely in the Node check, the release build and the Caddy
   build. Each prints the end of its build log when it fails. A checksum
   mismatch stops the Caddy build.
3. **Setup.** `install.sh` prints the setup code, an address and a
   fingerprint. The certificate warning of the browser shows the same
   fingerprint at that address. The setup page initializes Lyrica and signs
   you in. Record each step that fails. `systemctl status
   lyrica-tailscaled` shows that it runs as `lyrica`.
4. **NoNewPrivs.** The process that runs has `NoNewPrivs: 0`.
5. **Self-test.** The journal has no "network is off for every thread", and
   Administration, Status shows no network warning.
6. **Tools.** In a thread with a granted folder, `read` and a `bash`
   command operate. A command with internet on can connect to the internet.
7. **Home workspace.** A file that you upload in a thread opens with
   `read`. This proves that the home workspace mounted (gocryptfs and
   FUSE).
8. **Saved passphrase.** Save the passphrase and run `systemctl restart
   lyricad`. The daemon starts unlocked. If the button is disabled, record
   the reason that it shows.
9. **Built-in Caddy.** In Web access with the built-in Caddy, the name gets
   a certificate. After a restart, the unlock page is available at that
   name.
10. **Update and rollback.** Add the deploy key if install.sh printed one.
    Push an annotated `update/<name>` tag on `main`. Update on
    Administration, Updates runs through probation. Then Roll back goes
    back to the release before. `lyrica-update` and `lyrica-rollback` do
    the same in a terminal.
11. **Git.** Add a Git account and give a repository to a thread. The
    harness clones it into `/workspace/repos`. With internet on, `gh pr
    list` operates there.
12. **Web search.** Answer yes to SearXNG when `install.sh` asks, with
    Docker installed first. On NixOS, the module runs SearXNG. As an
    alternative, set the address in Administration, Web search yourself.
    The status shows Reachable, and `web_search` answers in a thread.
13. **Claude plan.** Add a Claude plan in Models, Hosts and endpoints and
    sign in. Select one of its models in a test thread. The agent answers
    with that model.
14. **ChatGPT Images.** With a signed-in ChatGPT plan endpoint, sign in at
    Settings, Codex. Put ChatGPT Images first in the list of a thread and
    ask that thread for an image.

Report the failures, with the journal lines, in the Operator docs thread.
The guide is then corrected from the real run.
