# lyricad, the lyrica CLI and the built web UI, from package-lock.json.
# See docs/daemon.md, "On NixOS".
{ lib, callPackage, buildNpmPackage, importNpmLock, nodejs_24, python3, makeWrapper, src, rev ? "dirty" }:

buildNpmPackage {
  pname = "lyrica";
  # Not the version lyricad shows: that comes from git, as LYRICA_VERSION (the
  # module), so a new commit or tag that leaves src alone rebuilds nothing.
  version = "0";
  inherit src;
  nodejs = nodejs_24;

  # Each package fetched by the integrity hash in package-lock.json, so a
  # lockfile change needs no hash here.
  npmDeps = importNpmLock { npmRoot = src; };
  npmConfigHook = importNpmLock.npmConfigHook;

  # The SQLite binding loads the linux-<arch>.node its package ships, so nothing
  # asks npm to build it from source. python3 is for node-gyp, which builds
  # re2 (its prebuilt download, checked against the hashes its package
  # ships, can't run in the sandbox, so it compiles from the sources it ships) and ssh2's optional cpu-features; the first entry stops npm's warnings about
  # nixpkgs' nodedir (nix/npm-nodedir.nix).
  nativeBuildInputs = [ (callPackage ./npm-nodedir.nix { nodejs = nodejs_24; }) python3 makeWrapper ];
  env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";

  # The web UI; lyricad serves web/dist.
  npmBuildScript = "build";

  postConfigure = ''
    node -e 'const [a, b, c] = process.versions.node.split(".").map(Number); if (!((a === 22 && (b > 22 || (b === 22 && c >= 2))) || (a === 24 && b >= 15) || a >= 26)) { console.error("lyricad needs Node.js 24.15 or later (22.22.2 or later on 22)"); process.exit(1); }'
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/lyrica $out/bin
    cp -r LICENSE LICENSE-EXCEPTION package.json bin core daemon extension host persona web/dist node_modules $out/lib/lyrica/
    mkdir -p $out/lib/lyrica/web && mv $out/lib/lyrica/dist $out/lib/lyrica/web/dist
    cp web/package.json $out/lib/lyrica/web/
    makeWrapper ${nodejs_24}/bin/node $out/bin/lyrica --add-flags $out/lib/lyrica/bin/lyrica
    # The Agent SDK's own Claude Code is linked for other Linux systems and is about 300 MB:
    # on NixOS the Claude plan runs nix/claude-code.nix, the same version, instead (LYRICA_CLAUDE_CODE).
    rm -rf $out/lib/lyrica/node_modules/@anthropic-ai/claude-agent-sdk-linux-*
    # node-gyp's object files: only the .node files it links from them are loaded,
    # and patchelf complains about each one ("wrong ELF type").
    find $out/lib/lyrica/node_modules -type d -path '*/build/Release/*' \( -name obj.target -o -name .deps \) -prune -exec rm -rf {} +
    runHook postInstall
  '';

  # The SSH helper runs on this Node; the module adds it to the sandbox closure.
  # The commit goes to lyricad as LYRICA_BUILD (the module), not into the
  # build, so a new commit that leaves src alone rebuilds nothing. It is the
  # whole commit: lyrica-nixos-start records it as the running release, and a
  # model host's updater takes only a whole commit it can check is on main.
  passthru = { nodejs = nodejs_24; build = rev; };

  meta = {
    description = "Lyrica, a personal AI companion (lyricad and the lyrica CLI)";
    license = lib.licenses.agpl3Plus;
    mainProgram = "lyrica";
    platforms = [ "x86_64-linux" "aarch64-linux" ];
  };
}
