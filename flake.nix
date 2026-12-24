{
  description = "Lyrica: lyricad, the lyrica CLI and a NixOS module (docs/daemon.md, On NixOS)";

  inputs.nixpkgs.url = "https://channels.nixos.org/nixos-26.05/nixexprs.tar.xz";
  # mcp-nixos for services.lyrica-mcp-nixos: nixos-26.05 ships 2.4.3, which
  # looks for search.nixos.org's indexes under fixed generations long since
  # retired and so reports 25.11 as stable. A release tag, built by upstream's
  # own lib.mkMcpNixos against this nixpkgs (docs/guides/nixos-mcp.md).
  # Fetched over git, not github:, so a machine or sandbox that allows git
  # reads but not GitHub's API or tarballs can still lock and build it.
  inputs.mcp-nixos = {
    url = "git+https://github.com/utensils/mcp-nixos?ref=refs/tags/v3.2.0&shallow=1";
    inputs.nixpkgs.follows = "nixpkgs";
    inputs.flake-parts.url = "git+https://github.com/hercules-ci/flake-parts?shallow=1";
    inputs.flake-parts.inputs.nixpkgs-lib.follows = "nixpkgs";
    inputs.devshell.url = "git+https://github.com/numtide/devshell?shallow=1";
  };

  outputs = inputs@{ self, nixpkgs, mcp-nixos }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      # services.lyrica-mcp-nixos.package's default, built for the system's
      # own pkgs. The key makes it count once when both modules are imported.
      mcpNixosDefault = { pkgs, lib, ... }: {
        key = "lyrica-mcp-nixos-default";
        config.services.lyrica-mcp-nixos.package = lib.mkDefault (mcp-nixos.lib.mkMcpNixos { inherit pkgs; });
      };
      rev = self.rev or self.dirtyRev or "dirty";
      fs = nixpkgs.lib.fileset;
      # Only what the package build reads. Docs, evals, tests and the Nix files
      # stay out, so changing them rebuilds nothing.
      src = fs.toSource {
        root = ./.;
        fileset = fs.difference
          (fs.unions [ ./LICENSE ./LICENSE-EXCEPTION ./package.json ./package-lock.json ./tsconfig.json ./bin ./core ./daemon ./extension ./host ./persona ./web ])
          (fs.unions [ ./bin/test ./core/test ./daemon/test ./extension/test ./host/test ./web/test ./web/e2e ]);
      };
      packagesFor = pkgs: rec {
        lyrica = pkgs.callPackage ./nix/package.nix { inherit src rev; };
        default = lyrica;
        # The module's default sandbox tools; CI runs the sandbox tests with them.
        sandbox-tools = pkgs.callPackage ./nix/sandbox-env.nix { packages = import ./nix/sandbox-tools.nix pkgs; };
        sandbox-closure = pkgs.callPackage ./nix/sandbox-closure.nix { rootPaths = [ sandbox-tools pkgs.nodejs_24 pkgs.cacert ]; };
      };
      # A NixOS server with the module on, for the checks.
      serverSystem = system: (nixpkgs.lib.nixosSystem {
        inherit system;
        modules = [
          self.nixosModules.default
          {
            services.lyrica.enable = true;
            services.lyrica.mcpNixos = true;
            services.lyrica.localClient.enable = true;
            boot.loader.grub.enable = false;
            fileSystems."/" = { device = "/dev/null"; fsType = "ext4"; };
            system.stateVersion = "26.05";
          }
        ];
      }).config.system.build.toplevel;
    in {
      packages.aarch64-linux = packagesFor nixpkgs.legacyPackages.aarch64-linux;
      packages.${system} = packagesFor pkgs // {
        # The mcp-nixos services.lyrica-mcp-nixos runs by default.
        mcp-nixos = inputs.mcp-nixos.lib.mkMcpNixos { inherit pkgs; };
        # services.lyrica-host.gpuUnlock's kernel module, for the default
        # kernel: CI builds it. Its firmware needs NVIDIA's driver, so only a
        # host that turns the option on builds that.
        gpu-unlock-module = (pkgs.linuxPackages.callPackage ./nix/gpu-unlock.nix { }).module;
        # services.lyrica-host.cmpUnlock's hook and payloads, for the default
        # kernel: CI builds it, which checks nixpkgs' firmware is the one
        # upstream tested.
        cmp-unlock = pkgs.linuxPackages.callPackage ./nix/cmp-unlock.nix { };
      };

      nixosModules.default = { pkgs, lib, ... }: {
        imports = [ ./nix/module.nix mcpNixosDefault ];
        services.lyrica.package = lib.mkDefault self.packages.${pkgs.stdenv.hostPlatform.system}.lyrica;
      };

      # The model host's prerequisites (host/README.md, "On NixOS").
      nixosModules.model-host = ./nix/host-module.nix;

      # Lyrica Local's loader and libraries alone, for a desktop that runs no
      # lyricad (local/README.md). nixosModules.default has the same option.
      nixosModules.local-client = ./nix/local-client-module.nix;

      # mcp-nixos alone, for a machine that only runs the MCP server for the agent
      # (docs/guides/nixos-mcp.md). services.lyrica.mcpNixos runs it beside lyricad.
      nixosModules.mcp-nixos = {
        imports = [ ./nix/mcp-nixos-module.nix mcpNixosDefault ];
      };

      checks.aarch64-linux = {
        package = self.packages.aarch64-linux.lyrica;
        system = serverSystem "aarch64-linux";
      };
      checks.${system} = let
        modelHostSystem = name: settings: pkgs.writeText name (builtins.unsafeDiscardStringContext
          (nixpkgs.lib.nixosSystem {
            inherit system;
            modules = [
              self.nixosModules.default
              self.nixosModules.model-host
              settings
              {
                services.lyrica.enable = true;
                services.lyrica-host.enable = true;
                services.lyrica-host.gpuUnlock.enable = true;
                services.lyrica-host.cmpUnlock.enable = true;
                nixpkgs.config.allowUnfree = true;
                boot.loader.grub.enable = false;
                fileSystems."/" = { device = "/dev/null"; fsType = "ext4"; };
                system.stateVersion = "26.05";
              }
            ];
          }).config.system.build.toplevel.drvPath);
      in {
        package = self.packages.${system}.lyrica;
        gpu-unlock-module = self.packages.${system}.gpu-unlock-module;
        cmp-unlock = self.packages.${system}.cmp-unlock;
        # A whole NixOS system with the module on: it evaluates and builds.
        system = serverSystem system;
        # The same system on ARM. Only evaluated, since CI builds on x86-64;
        # `nix flake check` on an ARM machine builds it (docs/daemon.md, "On NixOS").
        system-aarch64 = pkgs.writeText "lyrica-system-aarch64"
          (builtins.unsafeDiscardStringContext (serverSystem "aarch64-linux").drvPath);
        # A machine with both modules, the NVIDIA driver, gpu-unlock and
        # cmp100-unlock: it evaluates, with the host's updater (the default)
        # and without it. Only evaluated, so CI never builds the unfree driver.
        model-host = modelHostSystem "lyrica-model-host-system" { };
        model-host-no-updater = modelHostSystem "lyrica-model-host-system-no-updater" {
          services.lyrica-host.updates.enable = false;
        };
        # Keep one generation in the hosted cache or three on a persistent runner.
        roots = pkgs.linkFarm "lyrica-ci-roots" {
          inherit (self.packages.${system}) lyrica mcp-nixos sandbox-tools sandbox-closure gpu-unlock-module cmp-unlock;
          # A source change rebuilds Lyrica. Keep the lockfile's hundreds of
          # npm archives without pinning every build tool in the hosted cache.
          npm = self.packages.${system}.lyrica.npmDeps;
          nixos = self.checks.${system}.system;
          nixpkgs = nixpkgs.outPath;
        };
      };
    };
}
