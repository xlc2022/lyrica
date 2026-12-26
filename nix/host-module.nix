# services.lyrica-host: what the model host (host/README.md) needs from a
# NixOS machine, declared here because NixOS's /etc is read-only and
# host/install.sh can't install packages or units on it: Docker, the driver,
# the egress unit, the models folder and the updater (host/update.sh, which
# install.sh installs itself on other systems). host/install.sh still builds
# and starts the Compose stack from a checkout, as on Debian. See
# host/README.md, "On NixOS".
{ config, lib, pkgs, ... }:

let
  cfg = config.services.lyrica-host;
  gpuUnlock = config.boot.kernelPackages.callPackage ./gpu-unlock.nix { };
  cmpUnlock = config.boot.kernelPackages.callPackage ./cmp-unlock.nix { };
  # The updater, from the store: never part of an update, as on Debian. Its
  # PATH holds every command host/update.sh runs, and every command the
  # install.sh --yes it runs in the new tree runs (host/test/updater-path.test.ts).
  updaterPath = lib.makeBinPath (with pkgs; [
    bash coreutils findutils gnugrep gnused gawk gnutar jq curl git openssh util-linux
    iptables iproute2 kmod nettools getent systemd config.virtualisation.docker.package
  ] ++ lib.optional (cfg.gpu == "nvidia") config.hardware.nvidia.package.bin);
  updater = pkgs.writeTextFile {
    name = "lyrica-host-updater";
    destination = "/bin/lyrica-host-update";
    executable = true;
    text = "#!${pkgs.bash}/bin/bash\nexport PATH=${updaterPath}:$PATH\n" + builtins.readFile ../host/update.sh;
  };
  # The folder the host runs from: an update's tree once updates have run
  # (/var/lib/lyrica-host-update/current, as host/update.sh and install.sh
  # write it), else the checkout. Its egress.sh applies the rules.
  egressRun = pkgs.writeShellScript "lyrica-host-egress" ''
    set -euo pipefail
    dir=${cfg.checkout}/host
    if current=$(cat /var/lib/lyrica-host-update/current 2>/dev/null) && [ -f "$current/.env" ]; then dir=$current; fi
    # Until install.sh has written .env there is no address to name.
    if [ ! -f "$dir/.env" ]; then echo "no host installed yet ($dir/.env is missing): nothing to apply"; exit 0; fi
    exec ${pkgs.bash}/bin/bash "$dir/egress.sh" apply
  '';
  # As egressRun, for lan.sh: follows a new DHCP address (host/lyrica-host-lan.service).
  lanRun = pkgs.writeShellScript "lyrica-host-lan" ''
    set -euo pipefail
    dir=${cfg.checkout}/host
    if current=$(cat /var/lib/lyrica-host-update/current 2>/dev/null) && [ -f "$current/.env" ]; then dir=$current; fi
    if [ ! -f "$dir/.env" ] || [ ! -f "$dir/lan.sh" ]; then exit 0; fi
    exec ${pkgs.bash}/bin/bash "$dir/lan.sh"
  '';
  # Runs cmp100-unlock on the machine's CMP 100-210 cards (10de:1df4 or
  # 10de:1d84, as host/src/gpus.ts), or does nothing if it has none. The
  # script copies payloads over gv100's firmware for the run, so the kernel
  # reads firmware from a copy in /run meanwhile: symlinks to the system's,
  # with gv100's as real files.
  cmpUnlockRun = pkgs.writeShellScript "lyrica-cmp-unlock" ''
    set -euo pipefail
    bdfs=()
    for dev in /sys/bus/pci/devices/*; do
      if [[ $(<"$dev/vendor") == 0x10de && $(<"$dev/device") == 0x1@(df4|d84) ]]; then bdfs+=("''${dev##*/}"); fi
    done
    if [[ ''${#bdfs[@]} -eq 0 ]]; then echo "No CMP 100-210 here; nothing to unlock."; exit 0; fi
    export CMP100_BDFS="''${bdfs[*]}"
    fw=${config.hardware.firmware}/lib/firmware
    run=/run/cmp100-unlock/firmware
    rm -rf "$run"
    mkdir -p "$run"
    cp -rsL "$fw/." "$run/"
    rm -rf "$run/nvidia/gv100"
    cp -rL "$fw/nvidia/gv100" "$run/nvidia/gv100"
    chmod -R u+w "$run/nvidia/gv100"
    find "$run/nvidia/gv100" -name '*.zst' -exec zstd -dq --rm {} +
    find "$run/nvidia/gv100" -name '*.xz' -exec xz -d {} +
    param=/sys/module/firmware_class/parameters/path
    echo -n "$run" > "$param"
    trap 'echo -n "$fw" > "$param"; rm -rf /run/cmp100-unlock' EXIT
    ${cmpUnlock}/bin/cmp100-unlock "$@"
  '';
in {
  options.services.lyrica-host = {
    enable = lib.mkEnableOption "the Lyrica model host's prerequisites";

    checkout = lib.mkOption {
      type = lib.types.str;
      default = "/srv/lyrica-host";
      description = ''
        The clone of the Lyrica repository host/install.sh is first run from.
        The egress unit runs host/egress.sh from the folder the host runs
        from: this checkout until the first update from Lyrica, then the
        update's tree under /opt/lyrica-host. Never /opt/lyrica, which is
        lyricad's own (releases and repo.git).
      '';
    };

    modelsDir = lib.mkOption {
      type = lib.types.str;
      default = "/srv/models";
      description = "The models folder (install.sh's --models), created if missing.";
    };

    extraModelsDirs = lib.mkOption {
      type = lib.types.listOf (lib.types.either lib.types.str (lib.types.submodule {
        options = {
          name = lib.mkOption { type = lib.types.str; description = "The folder's label: 1 to 32 of a-z, 0-9, - and _."; };
          path = lib.mkOption { type = lib.types.str; description = "The folder, usually on another drive."; };
        };
      }));
      default = [ ];
      example = [ { name = "nvme2"; path = "/mnt/nvme2/models"; } "/mnt/nvme3/models" ];
      description = ''
        Extra models folders (install.sh's --models-extra), read with
        modelsDir as one, in this order after it, at most 8 (host/README.md,
        "Extra models folders"). A plain path is named by its last part.
        When set, install.sh takes the list from the module, and Lyrica
        shows the folders read-only. The drives mount at boot; Docker waits
        for them, but starts without a drive that fails to mount, whose
        folder then counts as missing.
      '';
    };

    engines = lib.mkOption {
      type = lib.types.nullOr (lib.types.listOf (lib.types.enum [ "comfyui" "vllm" "whispercpp" "kokoro" "qwen-tts" "koharu" "maya" "strata" ]));
      default = null;
      example = [ "comfyui" "vllm" ];
      description = ''
        The engines this host has besides llama.cpp (install.sh's --engines;
        host/README.md, "Engines"). When set, install.sh takes the list from
        the module and doesn't ask. null leaves the choice to install.sh.
        Run install.sh again after a rebuild that changes it.
      '';
    };

    updates.enable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        Updates from Lyrica's Models page (host/README.md, "Updates"): the
        updater, lyrica-host-update, from the store with a fixed PATH, and
        the units that run it as root when host-api writes a request. The
        same updater install.sh installs on other systems; an update never
        replaces it. With it off, upgrade with git pull and host/install.sh
        in the checkout.
      '';
    };

    gpu = lib.mkOption {
      type = lib.types.enum [ "nvidia" "amd" "none" ];
      default = "nvidia";
      description = ''
        The GPU vendor (install.sh's --vendor).
        - nvidia: the driver (open kernel modules, Turing or newer) and the
          container toolkit's CDI devices for Docker. The driver is unfree:
          the machine's configuration must allow it (nixpkgs.config.allowUnfree,
          or an allowUnfreePredicate naming nvidia-x11 and nvidia-settings).
        - amd: the amdgpu kernel module, loaded at boot. ROCm and Vulkan come
          inside the model servers' images; they need only /dev/kfd and /dev/dri.
        - none: no GPU (install.sh --no-gpu, for testing).
      '';
    };

    gpuUnlock.enable = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = ''
        gpu-unlock (nix/gpu-unlock.nix): full-rate FP16/BF16 tensor math on
        GeForce RTX 20/30/40 cards, unlocked at every boot before the driver
        loads. RTX 30 is upstream's stable family; RTX 20 and 40 are
        experimental. It builds a kernel module and NVIDIA firmware (unfree)
        for this machine. To undo, set it false or boot an earlier generation.
      '';
    };

    cmpUnlock.enable = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = ''
        cmp100-unlock (nix/cmp-unlock.nix): full-rate tensor cores and PCIe
        Gen3 on NVIDIA CMP 100-210 cards (10de:1df4, 10de:1d84), applied at every boot
        before Docker starts and lost at power-off; the model servers notice it
        when they start (host/README.md, "CMP 100-210"). On a machine without
        one it does nothing. It uses the 580 driver, the last for Volta, with
        NVIDIA's proprietary kernel modules, and keeps nouveau and nvidia_drm
        from loading on their own, so the CMP can't drive a display. Add
        cmp100.skip to the kernel command line to skip it for one boot; set it
        false, or boot an earlier generation, to undo it.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [{
      assertion = !(lib.hasPrefix "/opt/lyrica/" "${cfg.checkout}/");
      message = "services.lyrica-host.checkout must not be in /opt/lyrica: lyricad keeps its releases and repo.git there.";
    } {
      assertion = cfg.gpuUnlock.enable -> cfg.gpu == "nvidia";
      message = "services.lyrica-host.gpuUnlock is for NVIDIA GeForce cards: it needs gpu = \"nvidia\".";
    } {
      assertion = cfg.cmpUnlock.enable -> cfg.gpu == "nvidia" && !config.hardware.nvidia.open;
      message = "services.lyrica-host.cmpUnlock needs gpu = \"nvidia\" and hardware.nvidia.open = false: Volta has no open kernel modules.";
    }];

    # gpu-unlock: the module and its firmware go into the initrd and load
    # there, so the unlock runs before stage 2 loads nvidia. It touches only
    # the cards it supports and does nothing without the kernel parameter.
    boot.extraModulePackages = lib.mkIf cfg.gpuUnlock.enable [ gpuUnlock.module ];
    hardware.firmware = lib.mkIf cfg.gpuUnlock.enable [ gpuUnlock.firmware ];
    boot.initrd.kernelModules = lib.mkIf cfg.gpuUnlock.enable (lib.mkBefore [ "gpu_unlock" ]);
    boot.kernelParams = lib.mkIf cfg.gpuUnlock.enable [ "gpu_unlock.targets=all" ];

    # cmp100-unlock, as upstream's unit: before anything opens the GPUs. The
    # nvidia module blacklists nouveau already; the script loads it itself.
    boot.blacklistedKernelModules = lib.mkIf cfg.cmpUnlock.enable [ "nvidia_drm" ];
    hardware.nvidia.package = lib.mkIf cfg.cmpUnlock.enable
      (lib.mkDefault config.boot.kernelPackages.nvidiaPackages.legacy_580);
    systemd.services.cmp100-unlock = lib.mkIf cfg.cmpUnlock.enable {
      description = "Full-rate tensor cores and PCIe Gen3 on a CMP 100-210";
      after = [ "systemd-modules-load.service" "systemd-udev-settle.service" ];
      wants = [ "systemd-udev-settle.service" ];
      before = [ "display-manager.service" "graphical.target" "nvidia-persistenced.service"
        "docker.service" "containerd.service" "systemd-user-sessions.service" ];
      wantedBy = [ "multi-user.target" ];
      unitConfig.ConditionKernelCommandLine = "!cmp100.skip";
      path = with pkgs; [ coreutils findutils zstd xz config.hardware.nvidia.package.bin ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = cmpUnlockRun;
        TimeoutStartSec = 300;
        # A run it refuses (a GPU in use) stops nvidia-persistenced and leaves
        # it stopped; start it again.
        ExecStopPost = lib.mkIf config.hardware.nvidia.nvidiaPersistenced
          "${pkgs.bash}/bin/bash -c '[ \"$$SERVICE_RESULT\" = success ] || ${pkgs.systemd}/bin/systemctl start --no-block nvidia-persistenced.service'";
      };
    };

    # Docker, whose default iptables firewall backend egress.sh's rules need
    # (install.sh checks it); the NixOS firewall stays on iptables beside it.
    virtualisation.docker.enable = true;
    networking.nftables.enable = lib.mkDefault false;

    # NVIDIA: the driver, headless, and CDI devices (nvidia.com/gpu=all),
    # which install.sh finds under /var/run/cdi and uses through compose.cdi.yaml.
    services.xserver.videoDrivers = lib.mkIf (cfg.gpu == "nvidia") [ "nvidia" ];
    hardware.nvidia.open = lib.mkIf (cfg.gpu == "nvidia") (lib.mkDefault (!cfg.cmpUnlock.enable));
    hardware.nvidia-container-toolkit.enable = cfg.gpu == "nvidia";
    # AMD: amdgpu loaded at boot, so /dev/kfd and /dev/dri are there before Docker.
    hardware.amdgpu.initrd.enable = lib.mkIf (cfg.gpu == "amd") true;
    hardware.graphics.enable = lib.mkIf (cfg.gpu != "none") true;

    # What install.sh runs besides Docker, and the updater for a run by hand
    # (sudo lyrica-host-update --tag update/<name>).
    environment.systemPackages = with pkgs; [ git curl jq iptables iproute2 kmod gawk ]
      ++ lib.optional cfg.cmpUnlock.enable cmpUnlock
      ++ lib.optional cfg.updates.enable updater;

    # lyrica/ too, so install.sh needn't be root to make it; the fetch
    # container takes it over (10001) on its first run.
    # The updater's folders as install.sh makes them: inbox/ is the one folder
    # of the updater's host-api (10001) can write; /etc/lyrica-host holds the
    # deploy key and known_hosts (NixOS leaves unmanaged files in /etc alone);
    # /opt/lyrica-host the release trees.
    # The extra models folders, as install.sh's --models-extra reads them.
    # install.sh, not tmpfiles, makes their lyrica/ and markers: tmpfiles
    # would make them on the root drive under a drive that failed to mount.
    environment.etc."lyrica-host-folders" = lib.mkIf (cfg.extraModelsDirs != [ ]) {
      text = lib.concatMapStringsSep ":" (d: if builtins.isString d then d else "${d.name}=${d.path}") cfg.extraModelsDirs + "\n";
    };
    # The engines, as install.sh's --engines reads them.
    environment.etc."lyrica-host-engines" = lib.mkIf (cfg.engines != null) {
      text = lib.concatStringsSep "," cfg.engines + "\n";
    };
    systemd.services.docker.unitConfig.WantsMountsFor =
      lib.mkIf (cfg.extraModelsDirs != [ ]) (map (d: if builtins.isString d then d else d.path) cfg.extraModelsDirs);

    systemd.tmpfiles.rules = [
      "d ${cfg.modelsDir} 0755 root root -"
      "d ${cfg.modelsDir}/lyrica 0755 10001 10001 -"
    ] ++ lib.optionals cfg.updates.enable [
      "d /var/lib/lyrica-host-update 0755 root root -"
      "d /var/lib/lyrica-host-update/inbox 0700 10001 10001 -"
      "d /var/lib/lyrica-host-update/status 0755 root root -"
      "d /etc/lyrica-host 0700 root root -"
      "d /opt/lyrica-host 0755 root root -"
    ];

    # As host/lyrica-host-update.service and .path, which install.sh installs on
    # other systems: one update per request, as root, outside host-api (which
    # has no route out). install.sh sees the path unit and leaves the updater
    # to the module.
    systemd.services.lyrica-host-update = lib.mkIf cfg.updates.enable {
      description = "Lyrica model host: updater (fetch, pause, switch, install, probation)";
      after = [ "network-online.target" "docker.service" ];
      wants = [ "network-online.target" ];
      # Each file of a model deleted outside lyrica/ is a request: systemd's limit
      # (5 starts in 10 s) would refuse the sixth and stop the path unit with it.
      startLimitIntervalSec = 0;
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${updater}/bin/lyrica-host-update --request";
        TimeoutStartSec = "infinity";
        Nice = 10;
        PrivateTmp = true;
      };
    };
    systemd.paths.lyrica-host-update = lib.mkIf cfg.updates.enable {
      description = "Lyrica model host: update requests";
      wantedBy = [ "multi-user.target" ];
      pathConfig.PathExists = [ "/var/lib/lyrica-host-update/inbox/request.json" "/var/lib/lyrica-host-update/inbox/delete.json" "/var/lib/lyrica-host-update/running" ];
    };

    # As host/lyrica-host-egress.service, which install.sh installs on other
    # systems: host-api's rules before Docker starts, after every reboot. On
    # other systems install.sh writes the unit with its own folder each run;
    # here egressRun reads the folder the host runs from. install.sh reads
    # LYRICA_HOST_CHECKOUT to check that checkout names the clone it runs from.
    systemd.services.lyrica-host-egress = {
      description = "Lyrica model host: no outbound connections from host-api";
      before = [ "docker.service" ];
      after = [ "firewall.service" ];
      partOf = [ "docker.service" ];
      wantedBy = [ "docker.service" ];
      # iproute2: egress.sh waits for the LAN address with ip.
      path = with pkgs; [ bash coreutils gnused iproute2 iptables ];
      environment.LYRICA_HOST_CHECKOUT = cfg.checkout;
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = egressRun;
      };
    };

    # As host/lyrica-host-lan.service and .timer: at boot and every 5 minutes,
    # host-api follows the machine's LAN address when DHCP changes it.
    systemd.services.lyrica-host-lan = {
      description = "Lyrica model host: follow the LAN address";
      after = [ "docker.service" "network-online.target" "lyrica-host-egress.service" ];
      wants = [ "network-online.target" ];
      path = with pkgs; [ bash coreutils gnused gnugrep gawk iproute2 config.virtualisation.docker.package ];
      serviceConfig = { Type = "oneshot"; ExecStart = lanRun; };
    };
    systemd.timers.lyrica-host-lan = {
      wantedBy = [ "timers.target" ];
      timerConfig = { OnBootSec = "30s"; OnUnitActiveSec = "5min"; };
    };
  };
}
