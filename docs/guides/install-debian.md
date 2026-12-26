# Install Lyrica on Debian or Ubuntu

Use Debian 13 or Ubuntu Server 26.04 LTS on amd64 or arm64. The installer
also supports Debian 12 and Ubuntu 24.04. On these older releases, enter
the server passphrase after every restart. Automatic unlock needs systemd
256 or later with `systemd-creds encrypt --user`.

The installer builds from a Git checkout and installs system services.
Use a clean checkout outside `/opt/lyrica`. Make a backup before changing
an existing server. For a new VM, see [server sizing](getting-started.md#before-you-start).

## Proxmox LXC

Skip this section for a VM or a physical machine. In a container, the
sandbox needs nested user namespaces and a tun device. The encrypted home
directory also requires FUSE.

1. Open **Options → Features** for the container and enable **Nesting**
   and **FUSE**. Alternatively, set `features: nesting=1,fuse=1` in
   `/etc/pve/lxc/<id>.conf`.
2. `pasta` supplies the network of the sandbox, and it needs the tun
   device. Add these lines to `/etc/pve/lxc/<id>.conf`:

   ```text
   lxc.cgroup2.devices.allow: c 10:200 rwm
   lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file
   ```

3. Restart the container.

For a VM, use a VirtIO SCSI disk and host CPU. If you select OVMF, add an
EFI disk. A minimal installation with an SSH server is sufficient.

## Install the packages

1. Connect to the server. Run `su -` on Debian or `sudo -i` on Ubuntu
   to start a root shell. Apply system updates and install Git and curl.

   ```sh
   apt-get update && apt-get upgrade -y
   apt-get install -y git curl ca-certificates less
   ```

2. Install Docker first if you plan to run [SearXNG](searxng.md) on the
   same server. The installer can configure the container for you.
3. Install Node.js 24.15 or later in the 24.x series. The example uses NodeSource.
   Review the setup script before running it with root privileges.

   ```sh
   curl -fsSLo /root/setup_24.x https://deb.nodesource.com/setup_24.x
   less /root/setup_24.x
   bash /root/setup_24.x
   apt-get install -y nodejs
   node --version   # v24
   ```

   The minimum versions are 24.15 for Node.js 24 and 22.22.2 for
   Node.js 22. Use the latest security release on your chosen branch.
   To update the NodeSource package, run
   `apt-get update && apt-get install --only-upgrade nodejs`.
   After a change to a different major version of Node.js, run
   `daemon/deploy/install.sh` again. It builds the release for that
   version. Until then, `lyricad` does not start.
4. Check outbound access to the package and source repositories.

   - your Debian or Ubuntu mirror
   - npm
   - `proxy.golang.org` and `sum.golang.org`, for the Caddy build
   - GitHub Releases for Camoucat (allow about 4 GB for the archive
     and unpacked browser on amd64)
   - the Playwright download servers for headless Chromium
   - PyPI (`pypi.org` and `files.pythonhosted.org`), for the PDF tools
   - `raw.githubusercontent.com`, for the Tesseract language files
   - `releases.nixos.org`, for Nix
   - `pkgs.tailscale.com`, if Tailscale is not installed
   - Docker Hub, for the SearXNG image, if you answer yes to SearXNG

   Later updates fetch from GitHub through HTTPS. If the repository is not
   public, they use SSH with a deploy key.

## Install and start the service

Run the following commands as root. The build uses the checked-out commit
and stops if the working tree has uncommitted changes.

```sh
git clone https://github.com/xlc2022/lyrica /root/lyrica
cd /root/lyrica
daemon/deploy/install.sh
```

The installer asks whether to run SearXNG locally. The interactive
default is yes. Without a terminal it defaults to no. Set
`LYRICA_SEARXNG=yes` or `LYRICA_SEARXNG=no` to choose in advance.

Keep the terminal open. Use the printed address, fingerprint and code
to [create the administrator account](getting-started.md#first-run).

## Verify the sandbox

After unlocking Lyrica, check the privileges of the running service.
The sandbox needs access to the setuid `fusermount3` helper.

```sh
grep NoNewPrivs /proc/$(systemctl show -p MainPID --value lyricad)/status
```

It must print `NoNewPrivs: 0`.

Then check that the daemon has its own cgroup for the memory limit of
each thread:

```sh
cat /proc/$(systemctl show -p MainPID --value lyricad)/cgroup
```

It must print a line that ends in `/lyricad.service/daemon`. On Debian 12,
systemd logs that it does not know `DelegateSubgroup=`. You can ignore
this message: the daemon moves itself into `daemon` when it starts. If it does
not, the threads' commands are refused. Run `install.sh` again and
restart `lyricad`.

- The unit keeps only `PrivateTmp`, and `LimitCORE=0`. With
  `LimitCORE=0`, a crash makes no core dump of decrypted memory.
- The comment in `daemon/deploy/lyricad.service` lists the settings that
  must stay off and gives the reasons.
- The kernel can still write that memory to swap. If the server has swap,
  encrypt it. On NixOS, set `randomEncryption.enable = true` on its
  `swapDevices` entry. Swap can also hold the tmpfs that keeps the `/tmp`
  of each thread.

At unlock, the daemon checks that a sandbox cannot remove its own firewall
rules. **Administration → Status** reports a failure. Sandboxed commands
then run without network access until the problem is fixed.

Check the log for the current service invocation.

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

## Installer reference

<a id="what-installsh-does"></a>

### System changes

1. **Packages.** It installs the packages in
   [Packages that install.sh installs](#packages-that-installsh-installs).
   It creates the tool prefix and installs Camoucat, Chromium, Codex and Nix there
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
   with root as owner. After steps 5 and 6 and the downloads of step 8, it
   points `/opt/lyrica/current` to the release and `previous` to the
   release before it. If `lyricad` ran a different release, the script
   first lets the turns finish, stops the service and makes a snapshot of
   the databases. If the script then fails, it starts the service again. It
   creates `/var/lib/lyrica` for the `lyrica` user with mode 0700. It
   installs the `lyrica` command in `/usr/local/bin`.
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
   continues the probation of an update after a restart of the machine, or
   marks an update that the restart cut off as failed.
8. **Optional services.** If you answered yes to SearXNG, it starts
   `lyrica-searxng.service` on `127.0.0.1:8888`
   ([searxng.md](searxng.md#set-up-by-installsh)). If there are ZIM files
   in `LYRICA_ZIM_DIR` (`/var/lib/lyrica-kiwix`), it starts
   `lyrica-kiwix.service` on `127.0.0.1:8889`
   ([wikipedia.md](wikipedia.md)).
9. **Start.** On an upgrade, it restarts `lyricad`. On a new install,
   `lyricad` starts its setup. The script prints a one-time setup code, the
   addresses to open and the fingerprint of the certificate
   ([First run](getting-started.md#first-run)). If it made a deploy key, it prints the public
   part of the key ([Updates from GitHub](#updates-from-github)).

If you run the script again later, it installs the commit of the checkout
as a new release. See [Upgrading from a checkout](server-administration.md#upgrading-from-a-checkout).

#### Packages that install.sh installs

| Purpose | Packages |
|---|---|
| The sandboxes | bubblewrap, gocryptfs, FUSE, passt, nftables |
| Thumbnails of the Files panel, which the sandbox makes | ImageMagick |
| Checks and cuts of clips | ffmpeg, with ffprobe |
| The script itself | openssl, curl, unzip, rsync |
| Release builds and update fetches | build-essential, python3, git, openssh-client, jq |
| Rust and native builds in the sandbox | rustc, cargo, rustfmt, rust-clippy, cmake, clang, libclang-dev, pkg-config |
| A check of sandbox commands before they run. Without it, the harness refuses commands that delete or move files. | shellcheck |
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
- **Rust and native builds.** `rustc`, `cargo`, `rustfmt` and `rust-clippy` are
  the Rust toolchain, `cmake` and `pkg-config` configure and build native
  projects, and `clang` with `libclang-dev` gives the compiler, libclang's C
  API library and headers. `libclang.so` is in `/usr/lib/llvm-<version>/lib`, which the
  sandbox names in `LIBCLANG_PATH` so bindgen loads it. On Debian 12 and
  Ubuntu 24.04 these are the distributions' older versions.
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

- **Camoucat.** The browser and its Playwright driver for `browse` and
  pages that need JavaScript. The installer verifies the archive and
  installs both under `/opt/lyrica/tools/lib/camoucat`. Once installed,
  neither web tool needs a browser download at startup.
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

**Keep a scheduled Proxmox backup of the container.** The updater makes
snapshots of the databases, but it cannot make a snapshot of the container
in which it runs.
