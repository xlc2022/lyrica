# One directory of the sandbox's tools; it becomes the sandbox's /usr. The
# ELF loader for unpatched programs (sandbox-ld.nix) is always in it, and
# /include holds headers from outputs like clang's libclang dev output.
{ buildEnv, callPackage, packages }:
buildEnv {
  name = "lyrica-sandbox-tools";
  paths = packages ++ [ (callPackage ./sandbox-ld.nix { }) ];
  pathsToLink = [ "/bin" "/share" "/lib" "/include" ];
  ignoreCollisions = true;
}
