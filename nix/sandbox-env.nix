# One directory of the sandbox's tools; it becomes the sandbox's /usr. The
# ELF loader for unpatched programs (sandbox-ld.nix) is always in it, and
# /include holds headers from outputs like clang's libclang dev output.
#
# Each package is linked by its main output (its bin output, else out), not
# its man or doc outputs. Compiler and pkg-config wrapper packages (clang's
# cc-wrapper, rustc-wrapper, pkg-config-wrapper) make their man or info output
# a symlink to the unwrapped package's; buildEnv installs man by default,
# putting that symlink store path in the tools' closure. Bubblewrap refuses to
# mount onto a symlink destination, so a pool whose Nix store already holds
# that store path (a nix build in the pool realizes it) could not start a
# sandbox. Packages passed as a chosen output (clang's lib and dev) stay as
# given.
{ buildEnv, callPackage, lib, packages }:
buildEnv {
  name = "lyrica-sandbox-tools";
  paths = map lib.getBin packages ++ [ (callPackage ./sandbox-ld.nix { }) ];
  pathsToLink = [ "/bin" "/share" "/lib" "/include" ];
  ignoreCollisions = true;
}
