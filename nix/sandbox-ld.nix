# Lets her sandboxes run the ordinary Linux programs that tools ship
# unpatched (a 7zz inside an npm or NuGet package, a downloaded release),
# which ask for the usual ELF loader, /lib64/ld-linux-x86-64.so.2 on x86_64.
# NixOS has none, and the sandbox's /usr is a store path. As NixOS's own
# programs.nix-ld (nixos/modules/programs/nix-ld.nix in nixpkgs): nix-ld sits
# at the loader's usual path (share/nix-ld/fhs/<libDir>/<name>, which
# core/src/workspace/sandbox.ts links there), and starts the real one
# (share/nix-ld/lib/ld.so, read from NIX_LD) with share/nix-ld/lib as the
# libraries' path (NIX_LD_LIBRARY_PATH). The libraries are that module's
# default list. Everything is read-only store paths in the sandbox closure.
{ lib, stdenv, buildEnv, nix-ld, zlib, zstd, curl, openssl, attr, libssh, bzip2, libxml2, acl, libsodium, util-linux, xz, systemd }:
let
  loader = builtins.baseNameOf stdenv.cc.bintools.dynamicLinker;
in
buildEnv {
  name = "lyrica-sandbox-ld";
  pathsToLink = [ "/lib" ];
  paths = map lib.getLib [ zlib zstd stdenv.cc.cc curl openssl attr libssh bzip2 libxml2 acl libsodium util-linux xz systemd ];
  extraPrefix = "/share/nix-ld";
  ignoreCollisions = true;
  postBuild = ''
    ln -s ${stdenv.cc.bintools.dynamicLinker} $out/share/nix-ld/lib/ld.so
    mkdir -p $out/share/nix-ld/fhs/${stdenv.hostPlatform.libDir}
    ln -s ${nix-ld}/libexec/nix-ld $out/share/nix-ld/fhs/${stdenv.hostPlatform.libDir}/${loader}
  '';
}
