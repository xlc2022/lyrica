# The Claude Code of the Agent SDK in package-lock.json, for NixOS: the same
# version on every install, whatever nixpkgs has (a stable channel's falls months behind).
# Anthropic's npm package holds the binary of its own release; it is only linked for NixOS here.
{ lib, stdenvNoCC, fetchurl, autoPatchelfHook, makeBinaryWrapper, alsa-lib, procps }:

let
  name = "@anthropic-ai/claude-agent-sdk-linux-${stdenvNoCC.hostPlatform.node.arch}";
  locked = (lib.importJSON ../package-lock.json).packages."node_modules/${name}";
in
stdenvNoCC.mkDerivation {
  pname = "claude-code";
  # The SDK's version. Claude Code's own is what `claude --version` prints (0.3.354 holds 2.1.354).
  inherit (locked) version;
  src = fetchurl { url = locked.resolved; hash = locked.integrity; };

  nativeBuildInputs = [ autoPatchelfHook makeBinaryWrapper ];
  dontBuild = true;
  # Stripping removes the program Bun appends to its runtime.
  dontStrip = true;

  installPhase = ''
    runHook preInstall
    install -Dm755 claude $out/bin/claude
    wrapProgram $out/bin/claude \
      --set DISABLE_AUTOUPDATER 1 \
      --set DISABLE_INSTALLATION_CHECKS 1 \
      --set-default CLAUDE_CODE_CERT_STORE system \
      --prefix LD_LIBRARY_PATH : ${lib.makeLibraryPath [ alsa-lib ]} \
      --prefix PATH : ${lib.makeBinPath [ procps ]}
    runHook postInstall
  '';

  # It starts, so it was linked right and not stripped.
  doInstallCheck = true;
  installCheckPhase = ''
    HOME=$TMPDIR $out/bin/claude --version | grep -F "(Claude Code)"
  '';

  meta = {
    description = "Claude Code, as the Claude Agent SDK ships it";
    homepage = "https://github.com/anthropics/claude-code";
    license = lib.licenses.unfree;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    mainProgram = "claude";
    platforms = [ "x86_64-linux" "aarch64-linux" ];
  };
}
