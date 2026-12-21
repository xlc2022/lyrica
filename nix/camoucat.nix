# Keep the Node launcher and the matching Firefox build together, outside
# lyricad's npm tree. The sandbox mounts this output under /usr/lib.
{ lib, stdenv, buildNpmPackage, importNpmLock, nodejs_24, fetchurl, unzip,
  makeWrapper, patchelf, alsa-lib, atk, cairo, dbus, fontconfig, freetype, gdk-pixbuf,
  glib, gtk3, libx11, libxcb, libxcomposite, libxcursor, libxdamage, libxext,
  libxfixes, libxi, libxrandr, libxrender, pango, wayland, libglvnd }:
let
  src = ../tools/camoucat;
  pin = builtins.fromJSON (builtins.readFile (src + "/browser.json"));
  arch = { x86_64-linux = "x86_64"; aarch64-linux = "arm64"; }.${stdenv.hostPlatform.system};
  archive = fetchurl {
    url = "https://github.com/daijro/camoucat/releases/download/v${pin.version}/camoucat-${pin.version}-lin.${arch}.zip";
    sha256 = pin.${arch};
  };
in
buildNpmPackage {
  pname = "lyrica-camoucat";
  inherit src;
  version = pin.version;
  nodejs = nodejs_24;
  npmDeps = importNpmLock { npmRoot = src; };
  npmConfigHook = importNpmLock.npmConfigHook;
  npmFlags = [ "--ignore-scripts" "--omit=dev" ];
  dontNpmBuild = true;
  dontStrip = true;
  nativeBuildInputs = [ unzip patchelf makeWrapper ];
  dontPatchELF = true;
  installPhase = let
    libraries = lib.makeLibraryPath [
    alsa-lib atk cairo dbus fontconfig freetype gdk-pixbuf glib gtk3 libx11 libxcb
    libxcomposite libxcursor libxdamage libxext libxfixes libxi libxrandr libxrender
    pango wayland libglvnd stdenv.cc.cc.lib
    ];
  in ''
    runHook preInstall
    dest=$out/lib/camoucat
    mkdir -p "$dest"
    cp -r node_modules "$dest/"
    unzip -q ${archive} -d "$dest/browser"
    # Rewriting the bundled libraries with patchelf crashes libgkcodecs at
    # startup. Set the executable loaders and let the wrapper supply the libs.
    for exe in camoucat camoucat-bin gfxtest; do
      patchelf --set-interpreter "$(cat "$NIX_CC/nix-support/dynamic-linker")" "$dest/browser/$exe"
    done
    wrapProgram "$dest/browser/camoucat" --prefix LD_LIBRARY_PATH : "$dest/browser:${libraries}"
    mkdir -p "$dest/browser/distribution"
    runHook postInstall
  '';
  # Only a sandbox using a TLS-terminating relay supplies the target.
  postFixup = ''
    ln -s /run/lyrica/certs/policies.json $out/lib/camoucat/browser/distribution/policies.json
  '';
  meta.platforms = [ "x86_64-linux" "aarch64-linux" ];
}
