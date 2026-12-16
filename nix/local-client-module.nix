# services.lyrica.localClient: lets Lyrica Local (local/, one plain Linux
# binary) start on NixOS. NixOS has no program loader at
# /lib64/ld-linux-x86-64.so.2 and no libraries on the usual paths, so this
# turns on programs.nix-ld with exactly the libraries the binary loads:
# libstdc++ and libgcc_s (linked), and the display libraries winit and
# glutin open at run time (Wayland, libxkbcommon, X11, EGL and GL through
# libglvnd, which finds the GPU driver under /run/opengl-driver). The client
# reads fonts itself and plays sound over the PulseAudio socket in Rust, so
# no fontconfig or ALSA. A store-wrapped package isn't offered: its binary
# would sit in the read-only /nix/store, which can't be its folder.
# Imported by nix/module.nix and exported on its own as
# nixosModules.local-client, for a desktop that runs no lyricad.
{ config, lib, pkgs, ... }:

{
  options.services.lyrica.localClient.enable =
    lib.mkEnableOption "the loader and libraries Lyrica Local needs (programs.nix-ld)";

  config = lib.mkIf config.services.lyrica.localClient.enable {
    programs.nix-ld.enable = true;
    programs.nix-ld.libraries = with pkgs; [
      stdenv.cc.cc.lib
      libxkbcommon
      wayland
      libglvnd
      libx11
      libxcb
      libxcursor
      libxrandr
      libxi
    ];
  };
}
