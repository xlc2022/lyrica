# Install Lyrica on NixOS

The `services.lyrica` module installs the daemon, web application, command
line tools and systemd units. It also configures a dedicated Tailscale
instance and Caddy. The module uses its own Node.js package.

Use an x86-64 or 64-bit ARM system with flakes enabled. See [server sizing](getting-started.md#before-you-start)
for RAM and disk estimates. Saving the server passphrase requires systemd
256 or later. NixOS 26.05 includes systemd 260.

## Enable the service on an existing system

Back up your flake and configuration. Add the `lyrica` input, include
`lyrica.nixosModules.default` in the modules for your system and set
`services.lyrica.enable = true;`. Keep your other modules. The example
below uses `lyrica` as the host name. On ARM, set `system` to
`"aarch64-linux"`.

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

The `follows` setting uses the same version of nixpkgs as Lyrica. A
different version can change the dependency hash for the Caddy build.

From the system configuration directory, substitute your host name for
`lyrica` after the hash.

```sh
sudo nixos-rebuild switch --flake /etc/nixos#lyrica
sudo lyrica admin setup-code
```

If fetching Caddy plugins from `sum.golang.org` times out, retry the
rebuild once DNS works. Complete [browser setup](getting-started.md#first-run)
and [verify the installation](#verify-the-installation).

## Install on a new UEFI system

Skip this section if NixOS is already installed. The example uses an
empty disk with no swap. Consult the [NixOS installation manual](https://nixos.org/manual/nixos/stable/#sec-installation)
for other layouts.

1. For a Proxmox VM, select machine type `q35`, OVMF with an EFI disk,
   host CPU and a VirtIO SCSI disk.
2. Boot the [NixOS 26.05 minimal ISO](https://nixos.org/download/).
   Run `sudo -i`, then identify the target disk with `lsblk`.
3. **The next commands erase the partition table and format the disk.**
   Check the device name and back up any data first. Replace `/dev/sda`
   and both partition paths if the names differ on your system.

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

6. Create `/etc/nixos/flake.nix` as root, using the
   [service configuration](#enable-the-service-on-an-existing-system)
   above. Set the configuration name to match `networking.hostName`.
   Rebuild, display the setup code and complete setup in the browser.

## Verify the installation

After unlocking Lyrica, run `nix/check-host.sh` as root from the checkout.
If Git is missing, use a temporary shell to clone the repository.

```sh
nix shell nixpkgs#git -c git clone https://github.com/xlc2022/lyrica
sudo lyrica/nix/check-host.sh
```

The script stops at the first failure or prints `All checks passed.`
Check the network self-test for the current service process as well.

```sh
journalctl -u lyricad _SYSTEMD_INVOCATION_ID=$(systemctl show -p InvocationID --value lyricad) | grep 'network is off'
```

No output is expected. If networking is disabled, see
[sandbox diagnostics](install-debian.md#verify-the-sandbox).

Then check that the daemon has its own cgroup for the memory limit of
each thread:

```sh
cat /proc/$(systemctl show -p MainPID --value lyricad)/cgroup
```

It must print a line that ends in `/lyricad.service/daemon`. If it does
not, the commands of the threads are refused. Run `nixos-rebuild switch`
with a current flake input. `check-host.sh` does not do this check.

## Options for `services.lyrica`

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
| `claudeCodePackage` | Included with Lyrica | The Claude Code package for the Claude plan. |
| `localClient.enable` | off | Install the program loader and libraries for [Lyrica Local](local-client.md#on-nixos). |

- **`sandboxPackages`.** The module builds a single tools directory
  from this list for the sandbox, linking each package's main output (its
  `bin` output, else `out`) and not its separate man or doc outputs. No store
  path in the tools closure is a symlink; Chromium's wrapper points at the
  browser's `sandbox` directory output. By default, the list includes git,
  gh, tea, Node 24, Codex, Camoucat for web tools, Chromium for offline
  previews, and the build
  tools: make, gcc, clang with libclang, the Rust toolchain (rustc, cargo,
  rustfmt, clippy), CMake and pkg-config. Add packages to the list for more
  tools. Codex is the version in nixpkgs, not the version that install.sh pins.
- **`claudeCodePackage`.** The module gives this package to `lyricad`
  through `LYRICA_CLAUDE_CODE`. The default is the version that comes with
  Lyrica, so an update of Lyrica also updates Claude Code. If you set a
  different package, use the same version or a later one. A version before 2.1.327 does not start. The package is
  unfree, but the module allows it explicitly. A system-wide `allowUnfree` setting is unnecessary.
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

### Checks of check-host.sh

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

## Updates and rollback

The service runs from `/nix/var/nix/profiles/lyrica`. At first start,
`lyricad` sets up the [updater repository](install-debian.md#updates-from-github).
For a private repository, check the journal for instructions on adding
`/etc/lyrica/deploy-key.pub`. Keep a scheduled backup of the server.

In `/etc/nixos`, run `nix flake update lyrica` followed by
`nixos-rebuild switch`. If your input has a different name, look it
up with `nix flake metadata`. An install from before 2026-12-26 cannot
update ([Updates](server-administration.md#updates)).

- The rebuild restarts `lyricad`, and the restart logs out all users.
- If the package changed, `lyricad` makes a snapshot of the databases
  before that start, and the profile moves to the new package. If the new
  package cannot read the databases, `lyricad` restores the newest snapshot
  that the package can read.
- Nix builds the package again only if the code in the package changed. A
  commit that changed only documents or tests uses the built package again,
  and the restart is quick.

Budget an extra 670 MiB for the sandbox PDF tools, or 730 MiB with
Noto Sans CJK. The first build that includes OCRmyPDF and fpdf2 takes
longer.

After an update from [Administration → Updates](server-administration.md#updates),
run `nix flake update lyrica` **before the next rebuild**. If the lock
file still names an older commit, the newer release keeps running and
`journalctl -u lyricad` reports the version mismatch once.

Pinning an older commit in the flake leaves the running release in
place. Use [Roll back](server-administration.md#rollback) to restore
an earlier release. Check the commit in the home page header.
