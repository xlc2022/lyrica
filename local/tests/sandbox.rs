//! The command sandbox, from the real binary.

#[test]
fn commands_see_only_their_copy_and_no_network() {
    // Not under /tmp: the sandbox mounts its own /tmp, which would hide the
    // file whether or not Landlock works.
    let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    let secret = dir.path().join("outside.txt");
    std::fs::write(&secret, "outside").unwrap();
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_lyrica-local"))
        .arg("--sandbox-selftest")
        .arg(&secret)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}
