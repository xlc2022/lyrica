//! Confinement (local/README.md, "Confinement"):
//! Landlock on the app itself, and the sandbox that runs a command on a
//! decrypted copy of a chat's files in memory, with no network.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use landlock::{
    ABI, Access, AccessFs, AccessNet, CompatLevel, Compatible, NetPort, PathBeneath, PathFd, Ruleset, RulesetAttr, RulesetCreatedAttr,
    RulesetStatus,
};

/// The only port the app may connect to: a model host's (host/PAIRING.md).
use crate::host::HOST_PORT;
const ABI_NEEDED: ABI = ABI::V4;

/// Folders the GUI and its libraries read: system files, fonts, devices,
/// the display server's sockets and authority file.
fn system_read_paths() -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> =
        ["/usr", "/lib", "/lib64", "/bin", "/etc", "/nix/store", "/run/current-system", "/run/opengl-driver", "/proc", "/sys", "/dev"]
            .iter()
            .map(PathBuf::from)
            .collect();
    if let Ok(home) = std::env::var("HOME") {
        for p in [".Xauthority", ".local/share/fonts", ".fonts", ".icons"] {
            v.push(Path::new(&home).join(p));
        }
    }
    for var in ["XAUTHORITY", "XDG_RUNTIME_DIR"] {
        if let Ok(p) = std::env::var(var) {
            v.push(PathBuf::from(p));
        }
    }
    v.push(PathBuf::from("/tmp/.X11-unix"));
    v.extend(Path::new("/etc/resolv.conf").canonicalize().ok().map(resolver_path));
    v
}

/// What host names need read where `/etc/resolv.conf` is a link, `file`
/// (systemd-resolved, NetworkManager): its service's folder in `/run`,
/// since the service replaces the file there; elsewhere the file alone.
fn resolver_path(file: PathBuf) -> PathBuf {
    match file.parent() {
        Some(dir) if dir.starts_with("/run") && dir != Path::new("/run") => dir.to_path_buf(),
        _ => file,
    }
}

fn add_paths(
    mut ruleset: landlock::RulesetCreated,
    paths: &[PathBuf],
    access: landlock::BitFlags<AccessFs>,
) -> Result<landlock::RulesetCreated> {
    for p in paths {
        // A path this machine doesn't have is skipped; nothing is granted for it.
        if let Ok(fd) = PathFd::new(p) {
            // Rights such as ReadDir only fit a folder; a file gets its file rights.
            let access = if p.is_dir() { access } else { access & AccessFs::from_file(ABI_NEEDED) };
            ruleset = ruleset.add_rule(PathBeneath::new(fd, access))?;
        }
    }
    Ok(ruleset)
}

/// Restricts this process and its children: read and write only in
/// `folder`, read (and run) the system, the GPU devices read and write,
/// TCP connect only to the host port, no TCP bind. Fails unless the
/// kernel enforces all of it (Landlock ABI 4, Linux 6.7).
pub fn confine_app(folder: &Path) -> Result<()> {
    let all = AccessFs::from_all(ABI_NEEDED);
    let read = AccessFs::from_read(ABI_NEEDED);
    let ruleset = Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .handle_access(all)?
        .handle_access(AccessNet::from_all(ABI_NEEDED))?
        .create()?;
    let ruleset = add_paths(ruleset, &system_read_paths(), read)?;
    let ruleset = add_paths(ruleset, &[PathBuf::from("/dev/dri"), PathBuf::from("/dev/null")], read | AccessFs::WriteFile)?;
    let ruleset = add_paths(ruleset, &[folder.to_path_buf()], all)?;
    let status = ruleset.add_rule(NetPort::new(HOST_PORT, AccessNet::ConnectTcp))?.restrict_self()?;
    if status.ruleset != RulesetStatus::FullyEnforced {
        bail!("Landlock isn't fully enforced on this kernel (Linux 6.7 or later needed).");
    }
    Ok(())
}

// ---- Commands -------------------------------------------------------------

/// A file a command is given or leaves.
#[derive(Debug, Default)]
pub struct RunFile {
    pub data: Vec<u8>,
    /// Its owner may execute it.
    pub exec: bool,
}

/// What a run gives back.
#[derive(Debug, Default)]
pub struct RunResult {
    pub output: String,
    pub code: Option<i32>,
    pub timed_out: bool,
    /// Files made or changed, by path, as they are now.
    pub changed: BTreeMap<String, RunFile>,
    pub deleted: Vec<String>,
}

pub struct RunLimits {
    pub timeout: Duration,
    pub output_cap: usize,
    pub tmpfs_bytes: u64,
}

impl Default for RunLimits {
    fn default() -> Self {
        Self { timeout: Duration::from_secs(120), output_cap: 64 * 1024, tmpfs_bytes: 2 << 30 }
    }
}

/// Whether this machine can make a command's sandbox.
#[derive(Clone, Copy, Debug, PartialEq)]
#[repr(u8)]
pub enum Commands {
    NoNamespaces = 0,
    Work = 1,
    NoLandlock = 2,
}

/// The probe's exit code for a kernel without the Landlock rules a command needs.
const NO_LANDLOCK: i32 = 3;

/// Whether this machine lets an unprivileged process make the namespaces and has the Landlock rules.
fn probe() -> Commands {
    Command::new("/proc/self/exe")
        .arg("--sandbox-probe")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| match s.code() {
            Some(0) => Commands::Work,
            Some(NO_LANDLOCK) => Commands::NoLandlock,
            _ => Commands::NoNamespaces,
        })
        .unwrap_or(Commands::NoNamespaces)
}

/// The helper that starts each command's sandbox. Landlock forbids a
/// confined process to mount anything, so the app starts this helper
/// before it confines itself; the helper only ever starts stage 1, which
/// confines the command on its own.
struct Runner {
    /// The helper's answers: held from a request to the end of its answer,
    /// so requests take turns.
    answers: Mutex<std::process::ChildStdout>,
    /// Its requests, and the command it runs now, which a `Stop` may end.
    requests: Mutex<(std::process::ChildStdin, Option<Stop>)>,
    commands: Commands,
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    pid: u32,
}

static RUNNER: OnceLock<Runner> = OnceLock::new();

/// Ends one `run`, before it starts or while it runs.
#[derive(Clone, Default)]
pub struct Stop(Arc<AtomicBool>);

impl Stop {
    pub fn stop(&self) {
        self.0.store(true, Ordering::SeqCst);
        let Some(r) = RUNNER.get() else { return };
        let mut requests = r.requests.lock().unwrap_or_else(|p| p.into_inner());
        // Only its own command: an empty request ends the one that runs.
        if requests.1.as_ref().is_some_and(|now| Arc::ptr_eq(&now.0, &self.0)) {
            let _ = requests.0.write_all(&0u64.to_le_bytes());
        }
    }
}

impl Runner {
    fn send(&self, req: &[u8], stop: Option<&Stop>) -> Result<()> {
        let mut requests = self.requests.lock().unwrap_or_else(|p| p.into_inner());
        if stop.is_some_and(|s| s.0.load(Ordering::SeqCst)) {
            bail!("The command was stopped.");
        }
        requests.0.write_all(&(req.len() as u64).to_le_bytes())?;
        requests.0.write_all(req)?;
        requests.1 = stop.cloned();
        Ok(())
    }
}

/// Starts the helper. Called first in `main`, before any thread and before
/// `confine_app`.
pub fn start_runner() -> Result<()> {
    let mut child = Command::new("/proc/self/exe")
        .arg("--sandbox-server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("The command helper didn't start.")?;
    let (input, mut output) = (child.stdin.take().expect("piped"), child.stdout.take().expect("piped"));
    let mut ok = [0u8; 1];
    output.read_exact(&mut ok)?;
    let commands = [Commands::Work, Commands::NoLandlock].into_iter().find(|c| *c as u8 == ok[0]).unwrap_or(Commands::NoNamespaces);
    let _ = RUNNER.set(Runner { answers: Mutex::new(output), requests: Mutex::new((input, None)), commands, pid: child.id() });
    Ok(())
}

/// Whether commands can run, or what this machine lacks for it.
pub fn commands() -> Commands {
    RUNNER.get().map(|r| r.commands).unwrap_or_else(probe)
}

/// The helper's loop: one request in, stage 1's whole answer out. An empty
/// request ends the command that runs, and means nothing once it has ended.
fn server() -> Result<i32> {
    use std::os::fd::AsFd;
    let mut stdout = std::io::stdout().lock();
    stdout.write_all(&[probe() as u8])?;
    stdout.flush()?;
    // Unbuffered: what a poll of it says is all there is.
    let mut stdin = std::fs::File::from(std::io::stdin().as_fd().try_clone_to_owned()?);
    loop {
        let mut len = [0u8; 8];
        if stdin.read_exact(&mut len).is_err() {
            return Ok(0);
        }
        if len == [0; 8] {
            continue;
        }
        let mut req = vec![0u8; u64::from_le_bytes(len) as usize];
        stdin.read_exact(&mut req)?;
        // A dropped path to read (crate::dropped), streamed as it is read;
        // else a command to run.
        if let Some((b'F', path)) = req.split_first() {
            stream_dropped(&String::from_utf8_lossy(path), &mut stdout)?;
            stdout.flush()?;
            continue;
        }
        let (out, code) = stage1_child(req, Some(&mut stdin))?;
        stdout.write_all(&(out.len() as u64).to_le_bytes())?;
        stdout.write_all(&out)?;
        stdout.write_all(&code.to_le_bytes())?;
        stdout.flush()?;
    }
}

/// Starts stage 1 with `req` on its stdin; its stdout and exit code. It is
/// killed when an empty request comes on `requests`, or the app has gone.
fn stage1_child(req: Vec<u8>, mut requests: Option<&mut std::fs::File>) -> Result<(Vec<u8>, i32)> {
    use rustix::event::{PollFd, PollFlags, poll};
    let mut child = Command::new("/proc/self/exe")
        .arg("--sandbox-stage1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("The command sandbox didn't start.")?;
    let mut input = child.stdin.take().expect("piped");
    let writer = std::thread::spawn(move || {
        let _ = input.write_all(&req);
    });
    let mut stdout = child.stdout.take().expect("piped");
    let (mut out, mut buf) = (Vec::new(), vec![0u8; 64 << 10]);
    loop {
        if let Some(r) = requests.as_mut() {
            let mut fds = [PollFd::new(&stdout, PollFlags::IN), PollFd::new(&**r, PollFlags::IN)];
            match poll(&mut fds, None) {
                Err(rustix::io::Errno::INTR) => continue,
                n => n?,
            };
            let (answered, asked) = (!fds[0].revents().is_empty(), !fds[1].revents().is_empty());
            if asked {
                let _ = r.read_exact(&mut [0u8; 8]);
                let _ = child.kill();
                requests = None;
            }
            if !answered {
                continue;
            }
        }
        match stdout.read(&mut buf)? {
            0 => break,
            n => out.extend_from_slice(&buf[..n]),
        }
    }
    let _ = writer.join();
    Ok((out, child.wait()?.code().unwrap_or(-1)))
}

/// Runs `command` with `sh -c` on a copy of `files` in a private tmpfs, in
/// new user, mount, PID and network namespaces, under Landlock, until it
/// ends or `stop` ends it.
pub fn run(files: &BTreeMap<String, RunFile>, command: &str, limits: &RunLimits, stop: &Stop) -> Result<RunResult> {
    let mut req = Vec::new();
    put(&mut req, b'C', command.as_bytes());
    put(&mut req, b'T', &limits.timeout.as_secs().to_le_bytes());
    put(&mut req, b'O', &(limits.output_cap as u64).to_le_bytes());
    put(&mut req, b'M', &limits.tmpfs_bytes.to_le_bytes());
    for (path, f) in files {
        check_rel(path)?;
        put(&mut req, b'P', path.as_bytes());
        put(&mut req, b'X', &[u8::from(f.exec)]);
        put(&mut req, b'D', &f.data);
    }
    put(&mut req, b'E', b"");
    let (out, code) = match RUNNER.get() {
        Some(r) => {
            let mut answers = r.answers.lock().unwrap_or_else(|p| p.into_inner());
            r.send(&req, Some(stop))?;
            let mut len = [0u8; 8];
            answers.read_exact(&mut len).context("The command helper stopped.")?;
            let mut out = vec![0u8; u64::from_le_bytes(len) as usize];
            answers.read_exact(&mut out)?;
            let mut code = [0u8; 4];
            answers.read_exact(&mut code)?;
            (out, i32::from_le_bytes(code))
        }
        // Only the self-test, which isn't confined, starts stage 1 itself.
        None => stage1_child(req, None)?,
    };
    if stop.0.load(Ordering::SeqCst) {
        bail!("The command was stopped.");
    }
    let mut res = RunResult::default();
    let mut frames = Frames(&out[..]);
    let (mut pending, mut exec): (Option<String>, bool) = (None, false);
    while let Some((tag, body)) = frames.next() {
        match tag {
            b'o' => res.output = String::from_utf8_lossy(body).into_owned(),
            b'x' => res.code = Some(i32::from_le_bytes(body.try_into().unwrap_or([0; 4]))),
            b't' => res.timed_out = true,
            b'p' => pending = Some(String::from_utf8_lossy(body).into_owned()),
            b'm' => exec = body == [1],
            b'd' => {
                if let Some(p) = pending.take() {
                    res.changed.insert(p, RunFile { data: body.to_vec(), exec });
                }
            }
            b'r' => res.deleted.push(String::from_utf8_lossy(body).into_owned()),
            b'e' => bail!("{}", String::from_utf8_lossy(body)),
            _ => {}
        }
    }
    if code != 0 && res.code.is_none() {
        bail!("The command sandbox stopped unexpectedly.");
    }
    Ok(res)
}

/// A dropped path's files on `out`, each as it is read: a `p` frame
/// with its name, then `D`, its length and that many raw bytes; the end is
/// a `Z` frame, or an `e` frame with why it stopped (after which the
/// files already sent don't count).
fn stream_dropped(path: &str, out: &mut impl Write) -> Result<()> {
    let mut io_failed = None;
    let r = crate::dropped::read(path, &mut |name, len, r| {
        let mut head = Vec::new();
        put(&mut head, b'p', name.as_bytes());
        head.push(b'D');
        head.extend_from_slice(&len.to_le_bytes());
        out.write_all(&head).map_err(|e| anyhow!(io_failed.insert(e.to_string()).clone()))?;
        // The length is promised: a file that fails part way is padded to
        // it, and the `e` frame after it voids the drop.
        let (mut buf, mut left) = (vec![0u8; 64 << 10], len);
        let read = loop {
            match r.read(&mut buf) {
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Ok(0) => break Ok(()),
                Err(e) => break Err(e),
                Ok(n) => {
                    out.write_all(&buf[..n]).map_err(|e| anyhow!(io_failed.insert(e.to_string()).clone()))?;
                    left = left.saturating_sub(n as u64);
                }
            }
        };
        std::io::copy(&mut std::io::repeat(0).take(left), out).map_err(|e| anyhow!(io_failed.insert(e.to_string()).clone()))?;
        read.map_err(|e| anyhow!("{e}"))
    });
    if let Some(e) = io_failed {
        // The app's end of the pipe is gone: nothing more can be said.
        bail!("{e}");
    }
    let mut end = Vec::new();
    match r {
        Ok(()) => put(&mut end, b'Z', b""),
        Err(e) => put(&mut end, b'e', e.to_string().as_bytes()),
    }
    out.write_all(&end)?;
    Ok(())
}

/// Reads one frame's tag and length from the helper.
fn frame_head(r: &mut impl Read) -> Result<(u8, u64)> {
    let mut head = [0u8; 9];
    r.read_exact(&mut head).context("The command helper stopped.")?;
    Ok((head[0], u64::from_le_bytes(head[1..].try_into()?)))
}

/// The files at `path`, dropped on the window from outside the folder,
/// read by the helper (crate::dropped has its rules) and handed to `sink`
/// one at a time as they arrive. An error from `sink` stops the drop, but
/// the rest of the helper's answer is still read, so the next request
/// starts clean.
pub fn read_dropped(path: &Path, sink: &mut crate::dropped::Emit) -> Result<()> {
    let Some(r) = RUNNER.get() else {
        // Without the helper (--no-landlock), the app isn't confined and reads them itself.
        return crate::dropped::read(&path.to_string_lossy(), sink);
    };
    let mut req = vec![b'F'];
    req.extend_from_slice(path.as_os_str().as_encoded_bytes());
    let mut answers = r.answers.lock().unwrap_or_else(|p| p.into_inner());
    r.send(&req, None)?;
    read_frames(&mut *answers, sink)
}

/// The helper's answer to a drop, frame by frame, into `sink`.
fn read_frames(from: &mut impl Read, sink: &mut crate::dropped::Emit) -> Result<()> {
    let (mut name, mut failed) = (String::new(), None::<anyhow::Error>);
    loop {
        let (tag, len) = frame_head(from)?;
        match tag {
            b'p' => {
                let mut b = vec![0u8; usize::try_from(len)?.min(64 << 10)];
                from.read_exact(&mut b)?;
                std::io::copy(&mut from.take(len - b.len() as u64), &mut std::io::sink())?;
                name = String::from_utf8_lossy(&b).into_owned();
            }
            b'D' => {
                let mut body = from.take(len);
                if failed.is_none()
                    && let Err(e) = sink(&name, len, &mut body)
                {
                    failed = Some(e);
                }
                // Whatever the sink left unread.
                std::io::copy(&mut body, &mut std::io::sink())?;
            }
            b'Z' => return failed.map_or(Ok(()), Err),
            b'e' => {
                let mut b = vec![0u8; usize::try_from(len)?.min(64 << 10)];
                from.read_exact(&mut b)?;
                std::io::copy(&mut from.take(len - b.len() as u64), &mut std::io::sink())?;
                bail!("{}", String::from_utf8_lossy(&b));
            }
            _ => bail!("The command helper sent something unexpected."),
        }
    }
}

/// A path in the store: relative, no `..`, no empty parts.
pub fn check_rel(path: &str) -> Result<()> {
    if path.is_empty() || path.starts_with('/') || path.split('/').any(|p| p.is_empty() || p == "." || p == "..") {
        bail!("Not a path in the store: {path}");
    }
    Ok(())
}

fn put(buf: &mut Vec<u8>, tag: u8, body: &[u8]) {
    buf.push(tag);
    buf.extend_from_slice(&(body.len() as u64).to_le_bytes());
    buf.extend_from_slice(body);
}

struct Frames<'a>(&'a [u8]);
impl<'a> Frames<'a> {
    fn next(&mut self) -> Option<(u8, &'a [u8])> {
        let (&tag, rest) = self.0.split_first()?;
        let len = u64::from_le_bytes(rest.get(..8)?.try_into().ok()?) as usize;
        let body = rest.get(8..8 + len)?;
        self.0 = &rest[8 + len..];
        Some((tag, body))
    }
}

/// Entry points for the helper modes, called first thing in `main`, before
/// any thread starts (a process with threads can't enter a user namespace).
pub fn helper_main(mode: &str) -> ! {
    let code = match mode {
        // The helper holds dropped files and every command's copy of the
        // workspace: like the app, its memory is closed to ptrace and
        // /proc. exec makes a process dumpable again, so it sets this
        // itself. Stage 1 can't: its /proc files would turn root's, and it
        // couldn't write its own uid_map.
        "--sandbox-server" => {
            let _ = rustix::process::set_dumpable_behavior(rustix::process::DumpableBehavior::NotDumpable);
            server()
        }
        "--sandbox-probe" => stage1(true),
        "--sandbox-stage1" => stage1(false),
        "--sandbox-stage2" => stage2(),
        _ => Err(anyhow!("unknown mode")),
    };
    match code {
        Ok(c) => std::process::exit(c),
        Err(e) => {
            let mut out = Vec::new();
            put(&mut out, b'e', e.to_string().as_bytes());
            let _ = std::io::stdout().write_all(&out);
            std::process::exit(70)
        }
    }
}

/// Makes the namespaces, maps this user to root inside, then starts stage 2,
/// which is PID 1 of the new PID namespace.
fn stage1(probe: bool) -> Result<i32> {
    use rustix::thread::{UnshareFlags, unshare_unsafe};
    let (uid, gid) = (rustix::process::getuid().as_raw(), rustix::process::getgid().as_raw());
    // SAFETY: called before any other thread exists in this process.
    unsafe { unshare_unsafe(UnshareFlags::NEWUSER | UnshareFlags::NEWNS | UnshareFlags::NEWNET | UnshareFlags::NEWPID) }
        .context("This machine doesn't allow user namespaces, so commands can't run.")?;
    std::fs::write("/proc/self/setgroups", "deny")?;
    std::fs::write("/proc/self/uid_map", format!("0 {uid} 1"))?;
    std::fs::write("/proc/self/gid_map", format!("0 {gid} 1"))?;
    if probe {
        return Ok(if command_rules().is_ok() { 0 } else { NO_LANDLOCK });
    }
    let status = Command::new("/proc/self/exe").arg("--sandbox-stage2").status()?;
    Ok(status.code().unwrap_or(71))
}

/// The Landlock rules a command runs under, before its paths are added:
/// every file access and no TCP at all.
fn command_rules() -> Result<landlock::RulesetCreated> {
    Ok(Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .handle_access(AccessFs::from_all(ABI_NEEDED))?
        .handle_access(AccessNet::from_all(ABI_NEEDED))?
        .create()?)
}

fn stage2() -> Result<i32> {
    use rustix::mount::{MountPropagationFlags, mount_change};
    use std::os::unix::fs::PermissionsExt;
    // Stopping a command kills stage 1; this process, and with it the PID
    // namespace and everything in it, goes too.
    rustix::process::set_parent_process_death_signal(Some(rustix::process::Signal::KILL))?;
    // A session of its own: no controlling terminal, so a command can't read
    // or push keystrokes into the terminal the app was started from.
    rustix::process::setsid()?;
    mount_change("/", MountPropagationFlags::REC | MountPropagationFlags::PRIVATE)?;
    let mut input = Vec::new();
    std::io::stdin().read_to_end(&mut input)?;
    let mut frames = Frames(&input[..]);
    let (mut command, mut timeout, mut cap, mut tmpfs) = (String::new(), 120u64, 65536usize, 2u64 << 30);
    let mut files: Vec<(String, Given)> = Vec::new();
    let (mut pending, mut exec) = (None, false);
    while let Some((tag, body)) = frames.next() {
        match tag {
            b'C' => command = String::from_utf8_lossy(body).into_owned(),
            b'T' => timeout = u64::from_le_bytes(body.try_into()?),
            b'O' => cap = u64::from_le_bytes(body.try_into()?) as usize,
            b'M' => tmpfs = u64::from_le_bytes(body.try_into()?),
            b'P' => pending = Some(String::from_utf8_lossy(body).into_owned()),
            b'X' => exec = body == [1],
            b'D' => files.push((pending.take().unwrap_or_default(), (body, exec))),
            _ => {}
        }
    }
    new_root(tmpfs)?;
    let work = Path::new("/tmp/work");
    std::fs::create_dir_all(work)?;
    // Apart from the work folder, so a tool's caches (Go, npm) never come back with the command's files.
    let home = Path::new("/tmp/home");
    std::fs::create_dir_all(home)?;
    let mut before = BTreeMap::new();
    for (path, (data, exec)) in &files {
        check_rel(path)?;
        let p = work.join(path);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&p, data)?;
        if *exec {
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755))?;
        }
        before.insert(path.clone(), (*data, *exec));
    }
    // Landlock: /tmp read and write; the rest of the new root read and run;
    // no TCP at all (the network namespace is empty anyway).
    // The root holds only what new_root put there, so all of it may be read.
    let ruleset = add_paths(command_rules()?, &[PathBuf::from("/")], AccessFs::from_read(ABI_NEEDED))?;
    let ruleset = add_paths(ruleset, &[PathBuf::from("/dev/null")], AccessFs::from_read(ABI_NEEDED) | AccessFs::WriteFile)?;
    add_paths(ruleset, &[PathBuf::from("/tmp")], AccessFs::from_all(ABI_NEEDED))?.restrict_self()?;

    let mut child = Command::new("/bin/sh")
        .arg("-c")
        .arg(&command)
        .current_dir(work)
        .env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin:/run/current-system/sw/bin")
        .env("HOME", home)
        .env("TMPDIR", "/tmp")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let output = std::sync::Arc::new(std::sync::Mutex::new(Kept::new(cap)));
    let readers: Vec<_> = [
        child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>),
        child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>),
    ]
    .into_iter()
    .flatten()
    .map(|mut r| {
        let out = output.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n) = r.read(&mut buf) {
                if n == 0 {
                    break;
                }
                out.lock().unwrap_or_else(|p| p.into_inner()).push(&buf[..n]);
            }
        })
    })
    .collect();
    let start = Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait()? {
            break Some(s);
        }
        if start.elapsed() > Duration::from_secs(timeout) {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    // Whatever the command left running (`sleep 30 &`) holds the output
    // pipes open: as PID 1 of the namespace, end every other process.
    kill_the_rest();
    for r in readers {
        let _ = r.join();
    }
    let mut out = Vec::new();
    put(&mut out, b'o', &output.lock().unwrap_or_else(|p| p.into_inner()).whole());
    match status {
        Some(s) => put(&mut out, b'x', &s.code().unwrap_or(-1).to_le_bytes()),
        None => put(&mut out, b't', b""),
    }
    let mut after = Collected::new(&before, MAX_COLLECT_FILES, MAX_COLLECT_BYTES);
    if let Err(e) = after.walk(work, work) {
        let mut err = Vec::new();
        put(&mut err, b'e', e.to_string().as_bytes());
        std::io::stdout().write_all(&err)?;
        return Ok(1);
    }
    for (path, f) in &after.changed {
        put(&mut out, b'p', path.as_bytes());
        put(&mut out, b'm', &[u8::from(f.exec)]);
        put(&mut out, b'd', &f.data);
    }
    for path in before.keys() {
        if !after.changed.contains_key(path) && !after.kept.contains(path) {
            put(&mut out, b'r', path.as_bytes());
        }
    }
    std::io::stdout().write_all(&out)?;
    Ok(0)
}

/// Makes a root of its own on a tmpfs and moves into it: the system's
/// folders bound read-only, a new `/proc`, a few devices, `/tmp` on the same
/// tmpfs, and nothing else. Landlock doesn't cover `connect()` on a Unix
/// socket, so no socket outside (D-Bus, the display, the sound server,
/// an agent) may be reachable by path at all.
fn new_root(size: u64) -> Result<()> {
    use rustix::mount::{MountFlags, UnmountFlags, mount, mount_bind_recursive, mount_remount, unmount};
    let root = Path::new("/tmp");
    let opts = std::ffi::CString::new(format!("size={size},mode=0755"))?;
    mount("tmpfs", root, "tmpfs", MountFlags::NOSUID | MountFlags::NODEV, opts.as_c_str())?;
    for dir in ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc", "/nix/store", "/run/current-system", "/opt"] {
        let src = Path::new(dir);
        let dst = root.join(&dir[1..]);
        let Ok(meta) = std::fs::symlink_metadata(src) else { continue };
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if meta.file_type().is_symlink() {
            // Merged /usr and NixOS links stay links, pointing at what is bound.
            std::os::unix::fs::symlink(std::fs::read_link(src)?, &dst)?;
        } else if meta.is_dir() {
            std::fs::create_dir_all(&dst)?;
            mount_bind_recursive(src, &dst)?;
            mount_remount(&dst, MountFlags::BIND | MountFlags::RDONLY | MountFlags::NOSUID | MountFlags::NODEV, "")?;
        }
    }
    std::fs::create_dir_all(root.join("tmp"))?;
    std::fs::create_dir_all(root.join("proc"))?;
    mount("proc", root.join("proc"), "proc", MountFlags::NOSUID | MountFlags::NODEV | MountFlags::NOEXEC, None)?;
    let dev = root.join("dev");
    std::fs::create_dir_all(&dev)?;
    for name in ["null", "zero", "full", "random", "urandom"] {
        let (src, dst) = (Path::new("/dev").join(name), dev.join(name));
        if src.exists() {
            std::fs::write(&dst, b"")?;
            if mount_bind_recursive(&src, &dst).is_err() {
                std::fs::remove_file(&dst)?;
            }
        }
    }
    for (name, target) in
        [("fd", "/proc/self/fd"), ("stdin", "/proc/self/fd/0"), ("stdout", "/proc/self/fd/1"), ("stderr", "/proc/self/fd/2")]
    {
        std::os::unix::fs::symlink(target, dev.join(name))?;
    }
    std::fs::create_dir_all(root.join("old"))?;
    rustix::process::pivot_root(root, root.join("old"))?;
    std::env::set_current_dir("/")?;
    unmount("/old", UnmountFlags::DETACH)?;
    std::fs::remove_dir("/old")?;
    Ok(())
}

/// A command's output, at most `cap` bytes: past that its first half and its
/// last, since a build's or a test run's errors come at the end.
struct Kept {
    cap: usize,
    head: Vec<u8>,
    tail: VecDeque<u8>,
    cut: usize,
}

impl Kept {
    fn new(cap: usize) -> Self {
        Self { cap, head: Vec::new(), tail: VecDeque::new(), cut: 0 }
    }

    fn push(&mut self, bytes: &[u8]) {
        let (head, rest) = bytes.split_at(bytes.len().min(self.cap / 2 - self.head.len()));
        self.head.extend_from_slice(head);
        self.tail.extend(rest);
        let over = self.tail.len().saturating_sub(self.cap / 2);
        self.tail.drain(..over);
        self.cut += over;
    }

    fn whole(&self) -> Vec<u8> {
        let mut out = self.head.clone();
        if self.cut > 0 {
            out.extend_from_slice(format!("\n[… {} bytes cut]\n", self.cut).as_bytes());
        }
        out.extend(&self.tail);
        out
    }
}

/// Ends every process in this PID namespace but this one (PID 1).
fn kill_the_rest() {
    for _ in 0..50 {
        let pids: Vec<i32> = std::fs::read_dir("/proc")
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.file_name().to_str()?.parse().ok())
            .filter(|&p| p > 1)
            .collect();
        if pids.is_empty() {
            return;
        }
        for p in pids {
            if let Some(pid) = rustix::process::Pid::from_raw(p) {
                let _ = rustix::process::kill_process(pid, rustix::process::Signal::KILL);
            }
        }
        // Reap them: PID 1 is every orphan's parent.
        while rustix::process::waitpid(None, rustix::process::WaitOptions::NOHANG).ok().flatten().is_some() {}
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Most bytes of changed and new files collected back from a command (256 MiB).
const MAX_COLLECT_BYTES: u64 = 256 << 20;
/// Most changed and new files collected back from a command.
const MAX_COLLECT_FILES: usize = 10_000;

/// A file as the command was given it: its contents and whether it is executable.
type Given<'a> = (&'a [u8], bool);

/// What a command left in its work folder, against the files it was given:
/// a file it didn't change doesn't count towards the caps.
struct Collected<'a> {
    before: &'a BTreeMap<String, Given<'a>>,
    /// Files still as they were.
    kept: BTreeSet<String>,
    changed: BTreeMap<String, RunFile>,
    total: u64,
    max_files: usize,
    max_bytes: u64,
}

impl<'a> Collected<'a> {
    fn new(before: &'a BTreeMap<String, Given<'a>>, max_files: usize, max_bytes: u64) -> Self {
        Self { before, kept: BTreeSet::new(), changed: BTreeMap::new(), total: 0, max_files, max_bytes }
    }

    fn walk(&mut self, root: &Path, dir: &Path) -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        for e in std::fs::read_dir(dir)? {
            let e = e?;
            let ft = e.file_type()?;
            let p = e.path();
            if ft.is_dir() {
                self.walk(root, &p)?;
            } else if ft.is_file() {
                let meta = e.metadata()?;
                let (len, exec) = (meta.len(), meta.permissions().mode() & 0o100 != 0);
                let rel = p.strip_prefix(root)?.to_string_lossy().into_owned();
                // Only a file of the length it had can be unchanged, so a new, huge one is refused unread.
                let was = self.before.get(&rel).filter(|b| b.0.len() as u64 == len);
                let mut data = None;
                if let Some((b, was_exec)) = was {
                    let now = std::fs::read(&p)?;
                    if now == *b && exec == *was_exec {
                        self.kept.insert(rel);
                        continue;
                    }
                    data = Some(now);
                }
                if self.changed.len() >= self.max_files {
                    bail!("Command wrote more than {} files.", self.max_files);
                }
                self.total = self.total.saturating_add(len);
                if self.total > self.max_bytes {
                    bail!("Command output files exceed the {} MiB limit.", self.max_bytes >> 20);
                }
                let data = match data {
                    Some(d) => d,
                    None => std::fs::read(&p)?,
                };
                self.changed.insert(rel, RunFile { data, exec });
            }
        }
        Ok(())
    }
}

/// Checks the sandbox end to end from the real binary (debug builds only;
/// `tests/sandbox.rs` runs it): the files arrive, changes come back, and
/// nothing outside the copy or on the network can be reached.
#[cfg(debug_assertions)]
pub fn selftest(outside: &str) -> Result<()> {
    // As the app does: the helper first, then Landlock on this process with
    // the outside file's folder as the app's folder.
    start_runner()?;
    anyhow::ensure!(commands() == Commands::Work, "commands refused");
    // A process that isn't dumpable has its /proc files (mem among them) owned by root.
    {
        use std::os::unix::fs::MetadataExt;
        let pid = RUNNER.get().context("helper")?.pid;
        anyhow::ensure!(std::fs::metadata(format!("/proc/{pid}/mem"))?.uid() == 0, "the helper is dumpable");
    }
    confine_app(Path::new(outside).parent().context("a folder")?)?;
    let go = Stop::default();
    let r = run(&BTreeMap::new(), "mkdir -p ~/.cache && echo x > ~/.cache/junk && echo y > made", &RunLimits::default(), &go)?;
    anyhow::ensure!(r.changed.keys().eq(["made"]), "a cache in the home folder came back: {:?} {:?}", r.changed.keys(), r.output);
    let mut files = BTreeMap::new();
    let file = |data: &[u8]| RunFile { data: data.to_vec(), exec: false };
    files.insert("src/a.txt".to_string(), file(b"one\n"));
    files.insert("gone.txt".to_string(), file(b"x"));
    let r = run(&files, "cat src/a.txt; echo two >> src/a.txt; echo new > b.txt; rm gone.txt", &RunLimits::default(), &go)?;
    anyhow::ensure!(r.output == "one\n", "output {:?}", r.output);
    anyhow::ensure!(r.code == Some(0), "code {:?}", r.code);
    anyhow::ensure!(r.changed.get("src/a.txt").map(|f| &f.data[..]) == Some(&b"one\ntwo\n"[..]), "changed {:?}", r.changed.keys());
    anyhow::ensure!(r.changed.get("b.txt").map(|f| &f.data[..]) == Some(&b"new\n"[..]), "new file");
    anyhow::ensure!(r.deleted == vec!["gone.txt".to_string()], "deleted {:?}", r.deleted);
    // What one command makes executable, new or not, the next one can start.
    let given = [("old.sh".to_string(), file(b"echo old\n"))].into();
    let r = run(&given, "echo 'echo new' > new.sh; chmod +x new.sh old.sh", &RunLimits::default(), &go)?;
    let r = run(&r.changed, "./new.sh && ./old.sh", &RunLimits::default(), &go)?;
    anyhow::ensure!(r.output == "new\nold\n" && r.changed.is_empty(), "started: {:?} {:?}", r.output, r.changed.keys());
    let r = run(&BTreeMap::new(), &format!("cat '{outside}' && echo READ"), &RunLimits::default(), &go)?;
    anyhow::ensure!(!r.output.contains("READ"), "read outside: {:?}", r.output);
    let r = run(
        &BTreeMap::new(),
        "bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' && echo NET; bash -c 'exec 3<>/dev/tcp/127.0.0.1/7236' && echo NET",
        &RunLimits::default(),
        &go,
    )?;
    anyhow::ensure!(!r.output.contains("NET"), "network: {:?}", r.output);
    let r = run(&BTreeMap::new(), "sleep 5", &RunLimits { timeout: Duration::from_secs(1), ..Default::default() }, &go)?;
    anyhow::ensure!(r.timed_out, "timeout");
    // A Unix socket outside the copy can't be reached: its path isn't there.
    let sock = std::path::PathBuf::from(format!("{outside}.sock"));
    // sun_path holds 107 bytes and a NUL: a deep folder fails here, not the sandbox.
    anyhow::ensure!(sock.as_os_str().len() < 108, "socket path too long ({} bytes): run from a shorter folder", sock.as_os_str().len());
    anyhow::ensure!(std::os::unix::net::UnixListener::bind(&sock).is_ok() || sock.exists(), "socket made");
    let s = sock.display();
    let r = run(
        &BTreeMap::new(),
        &format!(
            "test -e '{s}' && echo SEEN; command -v python3 >/dev/null && python3 -c \"import socket; socket.socket(socket.AF_UNIX).connect('{s}')\" 2>/dev/null && echo CONNECTED; ls /run /home 2>/dev/null | head -3"
        ),
        &RunLimits::default(),
        &go,
    )?;
    anyhow::ensure!(r.output.trim().is_empty(), "socket outside: {:?}", r.output);
    // No terminal: /dev/tty is absent and the command's session is the
    // sandbox's own (PID 1 in its namespace).
    let r = run(&BTreeMap::new(), "test -e /dev/tty && echo TTY; cut -d' ' -f6 /proc/self/stat", &RunLimits::default(), &go)?;
    anyhow::ensure!(r.output == "1\n", "terminal: {:?}", r.output);
    // Something left running in the background ends with the command.
    let started = Instant::now();
    let r = run(
        &BTreeMap::new(),
        "sleep 30 & sleep infinity & echo started",
        &RunLimits { timeout: Duration::from_secs(2), ..Default::default() },
        &go,
    )?;
    anyhow::ensure!(
        r.output == "started\n" && started.elapsed() < Duration::from_secs(10),
        "background: {:?} {:?}",
        r.output,
        started.elapsed()
    );
    let r = run(&BTreeMap::new(), "echo again", &RunLimits::default(), &go)?;
    anyhow::ensure!(r.output == "again\n", "after background: {:?}", r.output);
    // A stopped command ends at once, and the next one gets its own answer.
    let (stop, started) = (Stop::default(), Instant::now());
    let stopper = stop.clone();
    let stopping = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500));
        stopper.stop();
    });
    let r = run(&BTreeMap::new(), "sleep 60 & while :; do :; done", &RunLimits::default(), &stop);
    let _ = stopping.join();
    anyhow::ensure!(r.is_err() && started.elapsed() < Duration::from_secs(5), "stop: {:?}", started.elapsed());
    anyhow::ensure!(run(&BTreeMap::new(), "echo no", &RunLimits::default(), &stop).is_err(), "ran after its stop");
    go.stop();
    let r = run(&BTreeMap::new(), "echo next", &RunLimits::default(), &Stop::default())?;
    anyhow::ensure!(r.output == "next\n", "after a stop: {:?}", r.output);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    type Got = Vec<(String, Vec<u8>)>;

    fn drop_through_the_pipe(path: &Path, fail_on: Option<&str>) -> (Result<()>, Got, Vec<u8>) {
        let mut wire = Vec::new();
        stream_dropped(&path.to_string_lossy(), &mut wire).unwrap();
        // The next answer on the same pipe, which must still be read whole.
        put(&mut wire, b'Z', b"");
        let mut got = Vec::new();
        let mut from = &wire[..];
        let r = read_frames(&mut from, &mut |n, _, r| {
            if Some(n) == fail_on {
                bail!("disk full");
            }
            let mut d = Vec::new();
            r.read_to_end(&mut d)?;
            got.push((n.to_string(), d));
            Ok(())
        });
        let next = read_frames(&mut from, &mut |_, _, _| Ok(()));
        assert!(next.is_ok() && from.is_empty(), "the pipe stays in step");
        (r, got, wire)
    }

    /// A drop crosses the helper's pipe a file at a time, in step even when
    /// the app's side fails part way or the helper refuses the drop.
    #[test]
    fn a_drop_streams_over_the_helpers_pipe_and_stays_in_step() {
        let dir = tempfile::Builder::new().prefix("lyrica-drop-").tempdir_in("/tmp").unwrap();
        let big: Vec<u8> = (0..3_000_000u32).map(|i| i as u8).collect();
        std::fs::create_dir(dir.path().join("pages")).unwrap();
        std::fs::write(dir.path().join("pages/a.bin"), &big).unwrap();
        std::fs::write(dir.path().join("pages/b.txt"), b"bee").unwrap();
        let (r, got, _) = drop_through_the_pipe(&dir.path().join("pages"), None);
        r.unwrap();
        assert_eq!(got.len(), 2);
        assert_eq!((got[0].0.as_str(), got[0].1 == big), ("pages/a.bin", true));
        assert_eq!((got[1].0.as_str(), &got[1].1[..]), ("pages/b.txt", &b"bee"[..]));
        // The app's side fails on the first file: the drop fails, the rest is still read.
        let (r, got, _) = drop_through_the_pipe(&dir.path().join("pages"), Some("pages/a.bin"));
        assert_eq!(r.unwrap_err().to_string(), "disk full");
        assert!(got.is_empty());
        // The helper refuses (a hidden file).
        std::fs::write(dir.path().join(".hidden"), b"no").unwrap();
        let (r, _, _) = drop_through_the_pipe(&dir.path().join(".hidden"), None);
        assert!(r.unwrap_err().to_string().contains("Hidden"));
    }

    /// A file that shrinks while it is read is refused with its promised
    /// length still sent, so the next answer is read from its start.
    #[test]
    fn a_file_that_shrinks_while_it_is_dropped_keeps_the_pipe_in_step() {
        let dir = tempfile::Builder::new().prefix("lyrica-drop-").tempdir_in("/tmp").unwrap();
        let path = dir.path().join("log.bin");
        std::fs::write(&path, vec![1u8; 300_000]).unwrap();
        /// The pipe to the app; the file is cut once its first bytes are on it.
        struct Pipe<'a>(Vec<u8>, &'a Path);
        impl Write for Pipe<'_> {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.0.extend_from_slice(buf);
                if self.0.len() > 1000 {
                    std::fs::OpenOptions::new().write(true).open(self.1)?.set_len(1000)?;
                }
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut wire = Pipe(Vec::new(), &path);
        stream_dropped(&path.to_string_lossy(), &mut wire).unwrap();
        let mut from = &wire.0[..];
        let err = read_frames(&mut from, &mut |_, _, _| Ok(())).unwrap_err();
        assert!(err.to_string().contains("got shorter"), "{err}");
        assert!(from.is_empty(), "{} bytes left on the pipe", from.len());
    }

    #[test]
    fn host_names_work_where_resolv_conf_is_a_link() {
        let path = |p: &str| resolver_path(p.into());
        assert_eq!(path("/run/systemd/resolve/stub-resolv.conf"), Path::new("/run/systemd/resolve"));
        assert_eq!(path("/run/resolv.conf"), Path::new("/run/resolv.conf"));
        assert_eq!(path("/etc/resolv.conf"), Path::new("/etc/resolv.conf"));
    }

    #[test]
    fn long_output_keeps_its_start_and_its_end() {
        let mut k = Kept::new(8);
        k.push(b"abcdefgh");
        assert_eq!(k.whole(), b"abcdefgh");
        k.push(b"ijk");
        k.push(b"l");
        assert_eq!(String::from_utf8(k.whole()).unwrap(), "abcd\n[… 4 bytes cut]\nijkl");
    }

    #[test]
    fn collect_refuses_output_past_byte_or_file_caps() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.bin"), vec![1u8; 64]).unwrap();
        std::fs::write(dir.path().join("b.bin"), vec![2u8; 64]).unwrap();
        let none = BTreeMap::new();
        let collect = |before, files, bytes| {
            let mut c = Collected::new(before, files, bytes);
            c.walk(dir.path(), dir.path()).map(|()| (c.changed.len(), c.kept.len()))
        };
        assert_eq!(collect(&none, 10, 200).unwrap(), (2, 0));
        let err = collect(&none, 10, 100).unwrap_err();
        assert!(err.to_string().contains("exceed"), "{err}");
        let err = collect(&none, 1, 1024).unwrap_err();
        assert!(err.to_string().contains("more than 1 files"), "{err}");

        // Files the command was given and left alone don't count: only b.bin changed.
        let (a, b) = (vec![1u8; 64], vec![9u8; 64]);
        let before: BTreeMap<String, Given> = [("a.bin".to_string(), (&a[..], false)), ("b.bin".to_string(), (&b[..], false))].into();
        assert_eq!(collect(&before, 1, 64).unwrap(), (1, 1));
    }
}
