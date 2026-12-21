# The tools the sandboxes have by default on NixOS, mounted as their /usr
# (LYRICA_SANDBOX_TOOLS, core/src/workspace/sandbox.ts). bubblewrap, passt,
# nftables, bash, coreutils and util-linux must stay: lyricad and its
# self-test use them. imagemagick makes the Files panel's thumbnails; ffmpeg (with
# ffprobe) lets the agent check and cut its own clips; git,
# gh and tea are for threads with repositories (docs/workspace.md, "Git
# accounts and repositories"), nodejs_24 and openssl for the agent's own code
# and its tests, and codex for ChatGPT Images, in a sandbox of its own (docs/models.md).
# chromium and the fonts render HTML/SVG diagrams offline (principle 1)
# (Noto Sans CJK, the variable font, for Chinese, Japanese and Korean),
# and take screenshots of the web UI (web/e2e/shot.ts). gnumake and gcc,
# with python3, build native npm modules (node-gyp) when no prebuilt binary
# fits, as Debian's build-essential does there. clang, its libclang library and
# headers, the Rust toolchain (rustc, cargo, rustfmt, clippy), cmake and
# pkg-config are for Rust and native projects, as install.sh installs them on
# Debian and Ubuntu.
# python3 comes with a baseline for scraping and data work (beautifulsoup4, lxml, requests, html5lib,
# PyYAML), the same as install.sh's python3-* packages; the agent's prompt names the
# ones present (sandboxTools in core/src/workspace/sandbox.ts). shellcheck
# is on lyricad's PATH from here, to check the agent's bash calls before they run
# (core/src/workspace/shellcheck.ts). nix is for flakes and `nix develop`
# in the pool's own Nix store at /nix (docs/workspace.md, "Nix"); without it
# the sandbox has no /nix. xxd (tinyxxd), bc, zip, tree, fd, sqlite, yq (the
# jq wrapper, with xq and tomlq), poppler-utils (pdftotext), rsync, wget, lsof,
# strace and pandoc match install.sh's everyday tools; util-linux brings
# hexdump and column. qpdf, Tesseract with OCRmyPDF, and pypdf, pdfplumber,
# Pillow, reportlab, pandas, NumPy and pypdfium2 are for the pdf skill
# (extension/src/pdf.md). Tesseract keeps English, Simplified and Traditional
# Chinese and page orientation, from the large tessdata files (nixpkgs'
# default would bring every language, about 1 GiB); OCRmyPDF is built against
# that Tesseract, without rerunning its test suite.
pkgs:
let
  tesseract = pkgs.tesseract.override { enableLanguages = [ "eng" "osd" "chi_sim" "chi_tra" ]; };
  # fpdf2, which OCRmyPDF renders with, fails one image test in nixos-26.05,
  # so neither is in the binary cache; both are built here without tests.
  fpdf2 = pkgs.python3Packages.fpdf2.overridePythonAttrs { doCheck = false; };
  ocrmypdf = pkgs.python3Packages.toPythonApplication
    ((pkgs.python3Packages.ocrmypdf.override { inherit tesseract fpdf2; }).overridePythonAttrs { doCheck = false; });
  # clang's libclang.so and its C API headers are in separate outputs; the
  # tools link them into /usr/lib and /usr/include (sandbox-env.nix), where
  # bindgen finds libclang through LIBCLANG_PATH (core/src/workspace/sandbox.ts).
  libclangLib = pkgs.lib.getLib pkgs.libclang;
  libclangDev = pkgs.lib.getDev pkgs.libclang;
  # The chromium wrapper's `sandbox` output is a symlink to the browser's
  # `sandbox` output, and its `out/bin/chromium` embeds that symlink store path
  # in CHROME_DEVEL_SANDBOX. Point the wrapper at the browser's sandbox directory
  # directly and leave the symlink output out, so the tools closure has no
  # symlink store paths (bubblewrap refuses to mount onto a symlink destination).
  chromiumWrapped = pkgs.chromium.overrideAttrs (old: {
    outputs = [ "out" ];
    buildCommand = pkgs.lib.replaceStrings
      [
        "export CHROME_DEVEL_SANDBOX=\"$sandbox/bin/${pkgs.chromium.sandboxExecutableName}\""
        "ln -sv \"${pkgs.chromium.browser.sandbox}\" \"$sandbox\""
      ]
      [
        "export CHROME_DEVEL_SANDBOX=\"${pkgs.chromium.browser.sandbox}/bin/${pkgs.chromium.sandboxExecutableName}\""
        ""
      ]
      old.buildCommand;
  });
in
with pkgs; [
  bashInteractive coreutils findutils gnugrep gnused gawk diffutils patch
  gnutar gzip xz bzip2 zstd unzip which file less procps util-linux xxd bc
  zip tree fd sqlite yq poppler-utils rsync wget lsof strace pandoc
  getent git gh tea nodejs_24 openssh openssl curl cacert jq ripgrep gnumake gcc
  clang rustc cargo rustfmt clippy cmake pkg-config libclangLib libclangDev imagemagick shellcheck
  (python3.withPackages (ps: with ps; [ beautifulsoup4 lxml requests html5lib pyyaml
    pypdf pdfplumber pillow reportlab pandas numpy pypdfium2 ]))
  qpdf tesseract ocrmypdf
  ffmpeg-headless
  (callPackage ./camoucat.nix { }) chromiumWrapped ibm-plex dejavu_fonts noto-fonts-cjk-sans
  bubblewrap passt nftables nix
  codex
]
