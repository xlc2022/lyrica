# Workspaces: files, commands and remote machines

**Status: agreed.**

Code: `core/src/workspace/` (settings, sandbox, home, machines, SSH) and
`extension/src/workspace.ts` (the tools).

Lyrica uses the workspace tools to read, write and edit files, run
commands, work on remote machines over SSH, reach shared drives, and work
with uploaded files. The agent must not touch anything the user hasn't
made available.

## Where the tools run

Lyrica uses Pi's standard `read`, `write`, `edit` and `bash` tools. Pi lets each
tool's file and process operations be swapped for another backend
(`createReadTool(cwd, { operations })` and so on). The harness's versions send every
operation to an **execution target**. Nothing runs inside `lyricad`'s process.
`edit` also takes each of its `edits` sent as a JSON string, as some models
send them (`editArguments`); an edit still not an object fails saying what
came and the shape wanted. An `edit` or `write` without `path` fails naming
the file last read, edited or written this turn and asking the agent to add
`path` (`pathArguments`); the tool never fills in the path.
A `bash` call with no `timeout` gets `BASH_TIMEOUT_S` (600 seconds), so a
command that never ends (a test whose browser never closes) can't hold the
thread; for a long build the agent gives a longer timeout or runs it in the
background ([below](#background-commands)). A `timeout` of zero or less is
refused, and none is longer than 24 hours (`JOB_LIMITS.maxTimeoutS`).

That matters because `lyricad` holds the unlocked keys in memory and owns the
database files. A command that could see either one could read everything.

In the sandbox, `read`, `write` and `edit` run their file operations with no
network at all, whatever the thread's switches: no relay, no namespace
firewall and no `pasta` (`Sandbox.file`), so they start several times faster
and hold no credentials. Only `bash` gets the thread's network. Pi's `read`
checks a file, sniffs its type and reads it, and its `edit` checks it and
reads it: the check reads the file in the same run, and the next steps of
that one tool call use those bytes (`Sandbox.ops`, whose object the extension
asks for once per call). A read is one sandbox run, and an edit two (its
check and read, then the write) plus the snapshot read before the write.

| Target | What it is | How the tools are confined |
|---|---|---|
| **Sandbox** (always there) | Each command runs on the Lyrica host inside bubblewrap. | The sandbox is described below. |
| **A machine** | One of the owner's other computers, reached over SSH, when a call names it. | The remote tools are confined by the login account, so each machine uses a dedicated account, unless the user chooses their own ([Your own account](#your-own-account)). An optional root path limits `read`, `write` and `edit`. If SSH fails, the action fails: it **never** falls back to running locally. See [Machines](#machines). |

**The sandbox:**
- It runs with every namespace unshared (mount, process, user, IPC, network),
  plus `--die-with-parent`.
- Only the thread's granted directories and a minimal read-only system are
  mounted. Lyrica's runtime directory, other users' files, and `lyricad`'s
  process and credentials don't exist inside it.
- It runs as `lyricad`'s own service user, isolated by namespaces, so no root
  or privileged helper is needed. Because the sandbox has its own process
  namespace, it can't see `lyricad` at all, let alone read its memory.
- Inside it are `/usr` (with the `/bin` and `/lib` links), a handful of `/etc`
  files (certificates, `resolv.conf`, `hosts`, `passwd`, `group`, the loader
  cache), `/proc`, `/dev`, the thread's lasting `/tmp` (below), a fresh
  in-memory `/run/lyrica/tmp` for each run (`RUN_TMP`), its family's shared folder at
  `/shared` (below, "Handing files over"), the thread's folder at
  `/workspace`, each grant at its own host path, the offline libraries
  at `/opt/libs`, read-only ([Tools](#tools)), and on Debian and Ubuntu
  the sandbox tool prefix `/opt/lyrica/tools` when the host has one, read-only,
  its `bin` first on the PATH (`TOOLS_PREFIX`: where install.sh puts
  Codex, Camoucat and headless Chromium, and an operator a local MCP
  server, so sandbox-only tools don't go into the host's `/usr`), and where
  the host's sandboxes have Nix, the pool's Nix store at `/nix`,
  read-write ([Nix](#nix)). Its
  environment is a fixed minimal set; nothing of `lyricad`'s is passed in.
- On NixOS (`LYRICA_SANDBOX_TOOLS` set, docs/daemon.md "On NixOS") the
  system is the module's sandbox tools instead: they are `/usr`, with `/bin`
  and `/sbin` linking to `usr/bin`, and only the store paths listed in
  `LYRICA_SANDBOX_CLOSURE` (the tools' closure, Node's and the CA bundle's)
  are in `/nix/store`, never the whole store, which holds the system's
  generated configs (mounted over the pool's Nix store, read-only, where it exists). The Lyrica package
  isn't among them; only the
  offline libraries' folders in its `node_modules` are mounted, at
  `/opt/libs`. Both must be
  store paths and the list must contain the tools, or the sandbox refuses
  to start. Their `bin` is also first on the `PATH` lyricad starts `pasta`,
  `nft` and `bwrap` with. Programs built for an ordinary distribution (a
  7-Zip `7zz` inside an npm or NuGet package, a downloaded release) ask for
  the usual ELF loader, which NixOS doesn't have: the tools always include
  `nix/sandbox-ld.nix`, NixOS's own `programs.nix-ld` setup, so the
  sandbox links the loader's usual path (`/lib64/ld-linux-x86-64.so.2` on
  x86_64, `/lib/ld-linux-aarch64.so.1` on aarch64) to nix-ld, and `NIX_LD` and `NIX_LD_LIBRARY_PATH` point it to
  the tools' glibc loader and that module's default libraries (libstdc++,
  zlib, zstd, OpenSSL, curl, xz, bzip2 and the like), all under
  `/usr/share/nix-ld`, read-only, in the closure.
- **Every operation is a fresh sandbox**, file reads and writes included, so
  paths and symlinks always resolve inside it. `read`, `write` and `edit`
  first refuse paths outside `/workspace`, the grants and `/opt/libs` (and
  writes to read-only grants and `/opt/libs`). The mounts still confine the command: `bash` has no path checks.
  Its network is fresh too, so a server one command or job starts answers
  only inside it, and the prompt tells the agent to start a server and its client in
  one. Commands carry `LYRICA_SANDBOX=1`; the sandbox tests skip under it,
  since a nested sandbox can't see what its `/usr` links to. An agent's
  `bash` command in the sandbox (not a background job, not a machine) also
  carries `LYRICA_TOKENS_USED`, the thread's tokens as its Tokens popover
  counts them when the command starts, so a pull request can say what the
  change cost. Pi's own `env` for a command is `lyricad`'s environment and
  never reaches the sandbox; only the tool's `vars` do. `lyricad`'s
  own ports stay closed even on a sandbox's loopback, so the e2e servers
  use 17341 and up.
- **Memory per thread.** Each thread's commands run in a memory cgroup of
  their own (`core/src/workspace/cgroups.ts`), so one runaway build slows
  itself down instead of `lyricad` and the other threads. lyricad's unit
  delegates its cgroup (`Delegate=memory`, `DelegateSubgroup=daemon`,
  docs/daemon.md): `lyricad` runs in `<unit>/daemon`, and at start it makes
  `<unit>/sandboxes`, whose `memory.high` is 75 % of the machine's memory
  (`ALL_SHARE`), and in it one cgroup per thread folder
  (`<user>:<folderThread>`, so a subagent shares its parent's), each with a
  `memory.high` of 50 % (`THREAD_SHARE`). Past `memory.high` the kernel
  reclaims the cgroup's cache first and then slows its programs down; it
  kills nothing. The thread's `/tmp` (a tmpfs) counts against the thread
  that wrote it. Sandboxes of no thread (sweeps, the self-test, the SSH
  helper, Codex) share `sandboxes/other`. Every run joins its cgroup before
  bubblewrap starts (`SandboxSpec.cgroup`, `joinCgroup`): a bash on the
  host writes itself into `cgroup.procs` and then becomes the command, so
  everything the command starts is counted there; a cgroup it can't join
  ends the run with code 125. When the work of a thread ends (`emptyTmp`),
  its cgroup goes too, once no command runs in it. Without the delegation
  (an older unit, or `lyrica serve` started by hand), lyricad logs why at
  start and every command is refused with that reason: nothing runs
  uncapped in lyricad's own cgroup. Tests and dev tools pass
  `cgroups: "none"` (`LyricadOptions.cgroups`). On systemd before 254,
  which has no `DelegateSubgroup=`, lyricad moves itself into `daemon`.
  The thread header shows what the commands use (docs/ux.md, "A thread's
  RAM"; `GET …/threads/:id/memory`, `Workspace.memoryOf`).
- **A reply's calls run in order when one can change files.** Pi runs the
  tool calls of one reply at the same time, unless one of them is `write`,
  `edit`, `bash`, `copy`, `page`, `image` or `browse` (`ORDERED`, Pi's
  `executionMode: "sequential"`): then it runs them one at a time, in the
  order the agent sent them, so a test sent with an edit sees the edit
  and a web form's card shows what the calls before it filled in. The cost
  is that several commands in one reply run one after another, never side
  by side. Reads, searches and memory calls on their own still run side by
  side. `delegate` isn't ordered: a foreground run that outlasts
  `foregroundMs` carries on in the background, so ordering the reply
  couldn't promise its changes land first (docs/delegation.md). The prompt doesn't mention any of this: the agent already assumes that order.
- **Writes are atomic for files the command's user owns.** `write` and `edit` write a temp
  file in the same folder, give it the old file's mode and group (or the
  usual mode for a new file), and rename it over the target. A read running
  at the same time sees the old file or the new one, never an empty or
  half-written one, and a failed write leaves the old file in place.
- **A read or an edit takes a file of at most 64 MB**, in the sandbox as on a machine, since `lyricad` holds it in
  memory; a larger one is refused, naming `head`, `tail` and `sed -n` in `bash`.
- **Files the command's user doesn't own are written in place**, so they keep their owner,
  group and permissions: a file of the user's that `lyrica` may write through its
  group or an ACL stays the user's. The same goes for a file whose group can't be
  kept, or one in a folder where the tool can't create files. A read can then briefly
  see a partial file.
- A symlink at the target is refused, not followed or replaced.
- Folders are opened by `lyricad` and mounted by file descriptor
  (`--bind-fd`), after checking that the opened folder is exactly the granted
  path and that the grant is still allowed. A symlink swapped in by a running
  command can't redirect a mount.
  A granted folder that is gone (renamed, deleted, its drive not connected)
  fails every call there with a sentence naming it: leaving it out would let
  a write meant for it land in the sandbox.
- A command gets no input: in the sandbox and on a machine it reads
  `/dev/null` (`noInput` in `ops.ts`), so one that waits for input ends, and
  `rg` with no path searches the folder. Only a card's secret or password is
  ever written to a command's input, on a machine.
- Command output past 20 KB (or 800 lines) is cut to the first 20 KB and the
  last 20 KB, with a note of what was left out, before Pi sees it. Pi would
  otherwise save long output to a plaintext temp file on the host. The whole
  output goes beside it to `onRaw`, which keeps it encrypted with the thread
  ("Command output" below).

## Machines

A machine is one of the owner's other computers reached over SSH, or a Proxmox host
managed over its API ([below](#proxmox)). The SSH targets that
existed before became general machines at Ask.

- **Kept in `user.db`** (`machines`): name, address, account, the private
  key, an optional root, the host key the user confirmed, the pool, the **mode
  limit**, whether the address is off network, when the workspace last
  connected, how the last connection went (online, unreachable, host
  key changed, or refused as off network) and since when, and whether the account is the user's own
  (`as_user`, user step 18). That state clears when the address or host key
  changes. A Proxmox machine records it from each API call: any
  answer over the confirmed certificate is online, except a refused token
  (401), which is unreachable as a refused SSH login is; another
  certificate is key changed. The key is generated in memory, stored only there, and handed to
  the SSH client in memory; it never reaches the agent.
- **One pool each.** A general thread grants general machines and a private
  thread private ones (`setThread` refuses the other pool, and every call
  checks again). `setMachinePool` takes the machine from every thread that
  granted it, with any commands allowed there.
- **Threads grant machines** (`machines` in the thread's settings). `read`,
  `write`, `edit` and `bash` take an optional `machine`, offered only while
  the thread has a machine they can reach (a Proxmox one doesn't count),
  together with `copy`, `run_as_root` and `run_with_secret`; without it they run
  in the sandbox. A `machine` that means none (JSON null, `""`, `null`,
  `none`, `undefined` or `sandbox`, as some models send) is dropped before
  the gate, so the call runs, asks and shows as the sandbox's (`callArgs`);
  no new machine may take one of those names. A subagent or child thread gets a subset of its parent's
  machines, and loses one at once when its parent does (`effective`). The
  `workspace` prompt section lists the thread's machines with their limits.
- **Mode on a machine** is the stricter of the thread's effective mode and
  the machine's limit (Ask, Accept edits or Auto; new machines start at
  Ask), read on every call (`Workspace.callMode`). Plan mode may `read` on a
  machine and nothing else.
- **The first call on a machine in a turn asks**, whatever the modes, if
  anything earlier in the turn ran somewhere else (the sandbox or another
  machine). A subagent counts its own turn: what its parent ran before
  doesn't count.
- **The sandbox comes first: a thread's first call on a machine asks**, in
  every mode, Bypass permissions included, and for SSH and Proxmox machines
  alike (`firstUse` on the request). Granting a machine to a thread makes it
  available, not used: the agent never starts work on a machine that nobody
  asked for. **Allow** covers the rest of that turn; **Allow in this
  thread** stores `MACHINE_USE` for the machine, so its first call stops
  asking in that thread (and its subagents). The machine's limit and the
  other cards still apply after either answer. The `workspace` prompt
  section says the same, and says when the thread has no machines.
- **A machine the thread doesn't have is refused** before anything asks
  (`unknownMachine`): the refusal names the thread's machines (or says it
  has none), points to the sandbox, and tells the agent not to try another
  name but to ask the person.
- **Approvals are bound to what was shown.** A request for a machine carries
  the machine, the command or path, and the folder a command runs in. The
  call runs only if its arguments are still exactly those; anything else is
  refused. A refused call's result gives the agent the reason, the person
  declining it (`NOT_APPROVED`), the request held on the person's card
  (`HELD`: end the turn and wait), or, for a request that can't wait,
  nobody answering in time (`NO_ANSWER`), and not to do it another way or
  guess why. A request is denied on Stop or with nobody to ask. One nobody
  answers during the turn is held (DESIGN.md, Machines; docs/daemon.md,
  "Held requests"): the person's later yes leaves a grant for that call as
  shown (`grantKey`: the machine and folder, and the exact command, the
  path read, or any other tool's whole arguments, so a write's content
  too), which the gate uses once (`takeGrant`) when the agent repeats the call in the turn that receives the answer
  (a subagent in the background: before it ends).
- **Suspect commands always ask**, in every mode, with a warning sentence
  (`suspectCommand(command, where)`, `SUSPECT_COMMANDS` in
  `core/src/workspace/machines.ts`). The list has two parts. **Work the agent
  can't undo, wherever it runs** (`everywhere`; the sandbox gets only these):
  deleting `/`, `/*`, a home folder or a top-level system folder; any
  recursive `rm`; `git push` with `--force…`, `-f` or a `+refspec`; `git
  reset --hard`, `git checkout -- …`, `.` or `-f`, `git switch -f` or
  `--discard-changes`, `git restore` of the working tree; `git clean` (not
  a `-n` dry run); `git branch -D` (or `--delete --force`), `git push
  --delete`, `git stash drop|clear`. In the sandbox the git rules that
  throw away uncommitted work (`reset --hard`, `checkout`, `switch -f`,
  `restore`, `clean`; marked `discards`) ask only when the save made before
  them fails, or for `git clean -x`/`-X`, whose ignored files the save
  doesn't keep (`suspectCommand(command, "saved")`; Saved before discarding,
  below). In the sandbox a recursive `rm` of the thread's own build output
  doesn't ask either: output can be made again, so a cleanup is never a
  pile of cards (decided 2026-12-21). The line passes when its only suspect
  commands are such `rm -r`s (`generatedRemovals`): each names its folders
  in full (no variable, glob or `~`), each folder's name is on a short list
  (`BUILD_OUTPUTS`: `node_modules`, `dist`, `build`, `out`, `target`,
  `coverage`, `test-results`, `playwright-report`, `.next`, `.venv`,
  `__pycache__` and a few more), the `rm` is plain (no wrapper in front)
  and comes before any other work on the line, and a line that `cd`s to a
  written folder joins every step with `&&` alone. Then the sandbox checks
  each folder before anyone is asked (`regenerable`): read without its
  trailing slashes, a real folder, not a link (`rm -rf link/` would empty
  the folder it points to), inside the thread's folder (`/workspace` or its worktree root) and
  outside `.lyrica-saved`, with no `.git` of its own, in a git checkout
  that ignores it and tracks nothing in it; a folder that isn't there
  passes when its parent is. Anything else, or a check that fails, keeps
  the card. **Commands almost never right on a
  machine** (machines only): `mkfs`; `dd` onto `/dev/…`; a partition
  table rewritten or a disk wiped (`sfdisk` or `fdisk` without a listing
  option, `sgdisk`'s zap, clear, new, delete and other writes, `parted`'s
  `mklabel`, `mkpart`, `rm` and `resizepart`, `wipefs -a`, `blkdiscard`); recursive `chmod`,
  `chown` or `chgrp` on `/`; `userdel` or `deluser`; `shutdown`, `reboot`,
  `poweroff`, `halt`, `systemctl reboot|poweroff|halt|kexec`, `init 0|6`;
  `qm destroy` and `pct destroy`; and on a Proxmox machine the `stop` and
  `reboot` actions (`PROXMOX_SUSPECT`). Wrappers such as `sudo`, `env`, `nice`,
  `timeout` and the dynamic loader run by hand (`ld-linux-x86-64.so.2
  --library-path …`, `LOADER`) (with their flag values, and `chroot`'s folder), a program's path,
  git's own `-C` and `-c`, and a shell's `-c` line (`bash -c '…'`, also with
  `-c` in a group or after other options: `bash -ec`, `sh -xc`, `bash -o
  pipefail -c`, and after an option it doesn't know, `zsh --emulate sh -c`;
  fish's `-C`/`--init-command` line too; `shellLines`) are looked through, a variable
  the line plainly sets is read as its value (below, Project command
  rules), and a `cd` earlier on the line moves where a later relative `rm`
  points, so `cd / && rm -rf *` is read as `rm -rf /*`. A line with a part
  that can't be read (`UNREAD`, below) asks as well. The answer may say **Allow in this thread**: that
  exact command, on that machine or in the sandbox (`SANDBOX_ALLOW`), no
  longer asks in that thread, and nowhere else (for Proxmox, that action
  on that VM: `suspectKey`). An Allow command rule doesn't lift it, and a
  suspect sandbox command's card offers no Always allow. The list is short
  and fixed, a warning layer and not the boundary: the boundary is the
  sandbox's mounts, or the account's own rights and the root-owned keys
  file; neither part sees inside a script the agent writes and then runs.
  A command quoted for something else to run (`ssh HOST '…'`, `su -c`, a
  `trap`; `quotedCommands`, "Command rules" below) counts too, but not a trap that only deletes
  folders named in a variable or under `/tmp`, a script's usual cleanup.
- **ShellCheck reads a command before it runs** (`malformedCommand`,
  `core/src/workspace/shellcheck.ts`), in the sandbox and on a machine,
  before the mode or any card. Two kinds of finding refuse the call, with
  ShellCheck's own line, column, message and code in the refusal so the agent
  fixes it and runs it again: any parse error (bash would run the lines
  before it, then stop; SC1087, braces around `$k` before a `[`, isn't one), and, in a command that deletes or moves files
  (`rm`, `rmdir`, `unlink`, `shred`, `mv`, `truncate`, `find -delete`,
  `rsync --delete…`, `git clean` or `git rm`) or a `cd`/`pushd` before
  one, an unquoted expansion that splits or globs (SC2086, SC2046,
  SC2048, SC2068), a path that may expand to `/` (SC2115), a system
  folder (SC2114), a lowercase variable the line never sets (SC2154; each
  call is a fresh shell, so it is empty) or a `cd` that may fail with the
  rest run anyway (SC2164). Everything else ShellCheck says is left out,
  since on a one-line command it is mostly style, and nothing is shown to
  the agent as a mere warning. If the command is right as written, the agent puts
  `# shellcheck disable=SC…` on its own line before it, where the card
  shows it. ShellCheck runs from lyricad's PATH as bash, with `--norc`,
  the command on its standard input; nothing of it is written or logged.
  Without ShellCheck, or when it fails or takes over 3 seconds, a command
  that deletes or moves files is refused with the reason ("Not run: this
  command deletes or moves files, and ShellCheck isn't installed on this
  server, …"); any other command goes on. The shell's own
  keywords (`if`, `then`, `do`, `!`…) are looked through like wrappers,
  here and for suspect commands.
- **A floor no mode lifts:** `write` and `edit` on a machine refuse any path
  in a `.ssh` folder, under `/etc/ssh/`, or `/etc/sudoers*`, before and after
  following symlinks. The path as given is refused before any approval card
  (`onFloor`, in the extension's gate), the resolved one at the machine.
- **Commands** run as `ssh <machine> <command>` would run them, in the
  account's own environment after a `cd` to the folder given, with
  `/usr/sbin` and `/sbin` added to the end of its PATH (Debian's sshd leaves
  them off a plain user's), so `shutdown` or `sshd -T` is found.
- **Output** of commands is capped as in the sandbox, stripped of terminal
  control sequences but for carriage returns, backspaces and the cursor
  moves and erases the fold plays ("Command output", below), and private-key blocks are replaced with `[private key
  removed]` (PEM and OpenSSH keys, and PGP private key blocks). `read`
  masks key blocks too; `edit` reads the file as it is, so
  writing it back keeps the key.
- **The host key is confirmed when the machine is added**, never pinned on
  first use. A different key fails every new connection, with no
  fallback, until the user confirms the new one (`setHostKey`). A connection
  is checked when it is made and then kept for the thread's session (one per
  machine), so a key that changes on the server is caught at the next
  connection, once the session idles out, `lyricad` restarts or the
  connection drops; the connection already open was checked against the
  confirmed key and stays with the server it reached, as OpenSSH's own kept
  connections do (seen in the remote control tests, 2026-11-04). Strict key
  exchange (`kex-strict-*`) is required. No agent, no forwarding.
- **Off network.** Before each connection the address is resolved and the
  connection goes to that address (a name in the deployment's tailnet is its
  tailscaled's to resolve, and stays a name). If it resolves outside the owner's LAN,
  loopback and tailnet (the model endpoints' check), the machine is marked
  off network. A private machine that has newly gone off network is refused
  until the user confirms (`confirmOffNetwork`), so a DNS change can't get past the
  warning; back on network clears the mark. The refusal is recorded as the
  machine's state (`offNetwork`): its row says Off network, and its ⋯ has
  **Use anyway** while that stands, which is the confirmation. An address
  changed in the drawer to one outside the deployment's network is met the same way, at the next
  connection.
- **The SSH client** sits behind `SshTransport`
  (`core/src/workspace/transport.ts`): `SshTarget` keeps the root, the
  floor, the output cleaning and the host key check, and the transport only
  connects and moves bytes. The one transport, `sandboxedTransport`, runs
  `ssh2` outside `lyricad`, which holds every user's unlocked keys: each
  connection starts a **helper process** (`ssh-helper.ts`) in a sandbox of
  its own, so a server that breaks the library's parsing gets one key it
  could already use, not `lyricad`'s memory.
  - The helper's sandbox is the one above with no workspace: the read-only
    system, Node, the helper's own files and `ssh2` with its dependencies,
    read-only. The daemon's runtime directory, databases and the rest of its
    code aren't there, and its process namespace hides `lyricad`.
  - Its network is exactly the machine's checked address and port, through
    the same `pasta` and nftables rules as an allowed host. `excludePorts`
    and the front door still apply. A machine on this host's loopback gets
    just that one port forwarded. A machine in the deployment's tailnet (a MagicDNS name
    or a 100.x address), while the deployment's `tailscaled` offers its loopback proxy,
    is reached through that proxy: `lyricad` opens the tunnel and offers it
    on a loopback port for the helper's one connection, forwarded the same
    way, so the helper never gets the proxy itself. The host key is
    checked as on a direct connection.
  - The private key goes to the helper on its stdin, never to a file or an
    environment variable.
  - `lyricad` and the helper speak length-prefixed frames (`ssh-frames.ts`):
    connect, exec with streamed output and kill, the SFTP operations the
    target uses. `lyricad` refuses oversized frames, and a file over 64 MB
    is refused rather than read. A command's output crosses the pipe whole,
    in frames of at most `MAX_BODY`; `lyricad` cuts the output returned to the agent and keeps
    at most 16 MiB of it (Command output), so a flood holds no more memory
    than that.
  - The helper sends the server's host key to `lyricad`, which decides.
    Strict key exchange is required (OpenSSH 9.6, or a distribution's
    Terrapin fix, has it).
  - A command goes to the account's login shell as `exec /bin/sh -c '…'`
    (`viaSh`), each line as an argument of its own, so an account whose
    shell is fish or csh works too.
  - A connection that gets no answer for two minutes (the machine sleeps or
    lost its network) is ended: what waits on it fails, and the next call
    connects afresh.
  - The helper exits when its stdin closes, so it never outlives `lyricad`.
    If it can't start, or the network self-test has refused networked
    sandboxes, the call fails; there is no client in `lyricad` to fall back
    to. It needs Node 22.6 or later (it runs with type stripping).
- **Writes** follow the sandbox's rule: for a file the account owns, an SFTP
  temp file with the old mode and group, then `posix-rename` (plain rename
  where the server lacks it); otherwise, or if the account may not make the temp file,
  the file is written in place. Any other failure (a full disk) is the error, and the file stays as it was. The root path check follows remote
  symlinks. Commands are confined only by the account.
- **The record** is the thread: `write` and `edit` changes on a machine are
  recorded with snapshots like the sandbox's (target `ssh:<name>`), so
  removing the turns puts them back if the thread still has the machine.
  Commands on a machine can't be undone by Lyrica. The machine's own auth log
  records every login under the key's comment `lyrica:<login>:<machine>`.

**Adding a machine** (`Workspace.probeMachine`, then `addMachine`, or
`lyrica admin ssh add`): the harness makes a key pair and keeps it in memory for
an hour; nothing is saved until the user confirms the host key. The key's
`authorized_keys` line is `restrict ssh-ed25519 …`: no forwarding, agent
or pty. It names no `from=` addresses: the source address the machine sees
changes when the server moves networks or reaches it through NAT. A key pinned to old addresses locks out the SSH
client with no way back in through the harness. The key never leaves the
encrypted `user.db`. The setup, pasted whole on the machine as a user with
sudo (`machineSetup`), first makes the dedicated account where the
machine lacks it, with the password `*`: it matches nothing, yet unlike a
locked `!` it doesn't make sshd refuse the account when PAM is off, so only
the harness's key can log in. The setup puts the key beside any existing
keys in a file only root can change. Every write goes through `sudo tee`,
never a shell redirect, and the commands are one `&&` chain, so the shell
reads them all before sudo asks for a password and stops at the first that
fails. The commands are shown here with some comments omitted:

```sh
# Not on NixOS, which needs System: NixOS
{ [ ! -e /etc/NIXOS ] || { echo 'This machine runs NixOS: choose System: NixOS in Lyrica for its setup' >&2; false; }; } &&

{ id -u <account> > /dev/null 2>&1 || sudo useradd --create-home --shell /bin/bash --password '*' <account>; } &&

sudo install -d -m 755 /etc/ssh/authorized_keys &&
sudo touch /etc/ssh/authorized_keys/<account> &&
sudo sed -i -e 's|\(.\)restrict[^ ]* ssh-ed25519 <the key>.*|\1|' -e '\|<the key>|d' /etc/ssh/authorized_keys/<account> &&
{ [ -z "$(sudo tail -c 1 /etc/ssh/authorized_keys/<account>)" ] || echo | sudo tee -a /etc/ssh/authorized_keys/<account> > /dev/null; } &&
printf '%s\n' '<the key line>' | sudo tee -a /etc/ssh/authorized_keys/<account> > /dev/null &&
sudo chmod 644 /etc/ssh/authorized_keys/<account> &&
printf 'Match User <account>\n    AuthorizedKeysFile /etc/ssh/authorized_keys/%%u\n    PasswordAuthentication no\n    KbdInteractiveAuthentication no\n' | sudo tee /etc/ssh/sshd_config.d/lyrica-<account>.conf > /dev/null &&
sudo sshd -t &&
if [ -d /run/systemd/system ]; then if systemctl is-active --quiet ssh.socket; then sudo systemctl try-restart ssh.service; elif systemctl is-active --quiet sshd.socket; then sudo systemctl try-restart sshd.service; else sudo systemctl reload ssh 2>/dev/null || sudo systemctl reload sshd; fi; else sudo rc-service sshd reload; fi &&

# The host key's fingerprint, to compare with the one Lyrica shows
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

Where a socket unit holds port 22 (`ssh.socket` on Ubuntu 22.10 and later
and some Debian and Proxmox container images), a reload makes sshd re-exec
and die with "Cannot bind any address", so there the setup restarts the
service instead; open sessions stay, and a stopped service is left alone,
since the next login starts it with the new rule. Everywhere else it is the
plain reload.

The `sed` drops any earlier line for the same key first, such as one an
older setup pinned to the server's addresses with `from=`, so running the
setup again (Replace key shows it when the SSH login fails) leaves one line.

Sudo is optional and never in that block, so pasting it grants nothing.
The page offers it as three commands of their own.
**Sudo, exact commands** is built on the page from the commands the user
types, one box each (up to eight): each becomes `<account> ALL=(root)
NOPASSWD: <command>`, checked as typed by the same `checkSudoers` the
offered lines go through (`core/src/workspace/sudoers.ts`, free of Node
modules so the page imports it), with its refusal or its "reaches root
anyway" warning under the box; Copy waits until every box passes. **Sudo,
everything** (`machineSudo`, the probe's `sudo`) is `<account> ALL=(root)
NOPASSWD: ALL`, only when the user really trusts the models that will run
there. **Sudo, with password** (the probe's `sudo.password`) writes the dedicated account's sshd
rule again with password logins off (for an account set up before they
were), runs `sudo passwd <account>` so the user chooses its password at
the prompt, and adds `<account> ALL=(root) ALL`: sudo then asks for that
password, which the user types on each root step's card (Root steps). Each adds its lines to `/etc/sudoers.d/lyrica` the way the
run-as-root card does (`sudoersCommand`): the file's other lines kept,
checked by `visudo -c` before it is installed.

A second machine on the same account adds its line beside the first, and
each account gets its own `sshd_config.d` file (before 2026-11-05 the block
wrote both files over, so adding a machine replaced another's key on the
same account, or another account's `Match` block). Removing a machine
leaves everything on the machine: the harness forgets the key pair, so no
key matches its line any more. Remove's dialog offers what remains as
optional commands for the user to paste (`machineCleanup` in
`core/src/workspace/machine-cleanup.ts`, free of Node modules, which also
names the keys file and `sshd_config.d` rule the setup writes): **Key**
deletes the lines holding the harness's key blob from the account's keys
file, others kept; **Sudo** deletes the lines naming the account from
`/etc/sudoers.d/lyrica`, other accounts' kept; **Account** removes the
account's keys file and `sshd` rule, reloads sshd, stops its processes and runs
`userdel --remove`, so any other machine on that account loses it too. On
the user's own account only **Key** is offered, run as that account on
`~/.ssh/authorized_keys`. For Proxmox, **Token** is `pveum user token
remove`, and **User** (`pveum user delete`) is offered only for the user
made for the harness. The harness runs none of them.

The test then reads the host key the machine shows and tries the login,
and the user compares the fingerprint with `ssh-keygen -lf
/etc/ssh/ssh_host_ed25519_key.pub` on the machine before confirming. A
private machine that resolves off network needs a second confirmation.
Replacing the key (`probeMachine` with `replace`, then `setHostKey`) tries
the machine as saved, with the saved key, account and address, and shows the key it answers
with and whether the SSH login still works; confirming re-confirms the
host key only and leaves the client key pair unchanged. When the login fails there (a reinstalled machine, or its keys file written
over), the page shows the setup block for the existing client key again, with
Test. **New key pair** on that page makes a fresh pair for the machine
and runs the Key and Test steps as when adding it; confirming (`setHostKey`
with the pair's `draft`) saves the new key in place of the old, whose line
stays on the machine until removed by hand. A test answers whatever the machine said (refused,
timed out), so any signed-in user can learn whether an address answers on
a port, as they could from a sandbox with network.

### Your own account

A machine may log in as the user's own account instead of a dedicated account
(`asUser`, **Account: Mine** on the Add machine page), on a general or a
private machine alike. It is chosen only when adding, and the page first
lists what the login allows (`accountWarnings` in `web/src/Machines.tsx`):

- everything that account can read and change: its files, SSH keys,
  browser profiles, and signed-in tools and their tokens;
- its groups: `docker`, `sudo`, `wheel` or `lxd` membership is as good as
  root, as is uid 0, and where sudo shares its timestamp across sessions a
  cached password works for the remote tools too;
- commands aren't checked by path, so they can change that account's
  own `authorized_keys` (the `write` and `edit` floor still refuses it);
- in a general thread on a cloud model, what the agent reads there can reach the
  cloud provider. A private machine keeps its rules: private threads only,
  so no cloud model.

An account already dedicated to the harness on that machine (a saved
machine with the same address and account) can't be added as the user's
own: the dedicated-account setup's
`Match` block makes sshd read `/etc/ssh/authorized_keys/<account>`, never
`~/.ssh`, so the test fails and says why.

Saving needs the machine's name typed. The account is fixed once added:
a changed address may not name another account (remove the machine and add
it again), and `root` is refused for any machine, since root steps go to
the user on a card. The setup, run as that account with
no root, puts the same `restrict` key line in its own keys file:

```sh
install -d -m 700 ~/.ssh
touch ~/.ssh/authorized_keys
sed -i -e 's|\(.\)restrict[^ ]* ssh-ed25519 <the key>.*|\1|' -e '\|<the key>|d' ~/.ssh/authorized_keys
{ [ -z "$(tail -c 1 ~/.ssh/authorized_keys)" ] || echo >> ~/.ssh/authorized_keys; }
printf '%s\n' '<the key line>' >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
```

Everything else is as on any machine: it starts at Ask, suspect commands
ask, and root steps still go to the user on a card. Its row carries **Your
account**, and the `workspace` prompt section says the machine logs in as
the person's own account.

### NixOS

NixOS's sshd reads no `sshd_config.d` and its sudo no `sudoers.d` (nixpkgs
`sshd.nix` and `sudo.nix`), so the shell setup's `Match` rule and the
three sudo commands would do nothing there; the shell setup, sudo with a
password and every `sudoersCommand` (`NOT_NIXOS`) stop first where
`/etc/NIXOS` exists, saying to choose System: NixOS, before they change
anything. Add machine's **System**
(Linux or NixOS, SSH only) picks the NixOS setup instead, saved with the
machine (`nixos`, user.db step 26) so Replace key and Remove give it again.
The probe's `setup` is then a module for the machine's configuration, and
`rebuild` applies it:

```nix
{ lib, ... }: {
  users.users.<account> = {
    isNormalUser = true;
    openssh.authorizedKeys.keys = [ "<the key line>" ];
  };
  services.openssh.extraConfig = lib.mkAfter ''
    Match User <account>
        AuthorizedKeysFile /etc/ssh/authorized_keys.d/%u
        PasswordAuthentication no
        KbdInteractiveAuthentication no
  '';
}
```

NixOS builds `/etc/ssh/authorized_keys.d/<account>` read-only from the
configuration, so only a rebuild changes the account's keys, as the root-owned file
does elsewhere; the `Match` block, last in sshd's config, keeps
`~/.ssh` and passwords out for the dedicated account. **Rebuild** is `sudo
nixos-rebuild switch` (with `--flake` where the configuration is a flake),
then the fingerprint. Each sudo block is a module of its own holding a
`security.sudo.extraRules` rule with `runAs = "root"` as the sudoers
lines' `(root)` (`nixosSudo` and `nixosSudoModule` in
`core/src/workspace/sudoers.ts`), added to `imports`: two `extraRules` in
one attribute set don't evaluate, while separate modules' lists merge, so
any of them can be used together; exact commands must name programs under
`/run/current-system/sw/{bin,sbin}`, and **Sudo, with password** ends with
`sudo passwd <account>`, to run after the rebuild, as a comment so the
file stays valid Nix. On the
user's own account the module only adds the key to
`users.users.<account>.openssh.authorizedKeys.keys`. Remove offers
**Configuration** (rebuild after taking the module out: NixOS removes a
user it no longer declares, with its key, rule and sudo) and **Home**
(`rm -rf /home/<account>`, which NixOS keeps); on the user's own account,
**Key**: take the line out and rebuild.

## Root steps

The agent never holds a password and never writes sudoers: a root step on a
machine goes to the user on a card (`run_as_root`,
`core/src/workspace/root.ts`), where they run it in their own terminal or
type their sudo password and press Run. The owner decides by hand, per
machine, how much `sudo` the SSH account gets: nothing, exact commands, everything
with a password typed on each card (Add machine's **Sudo, with password**),
or everything without one when the owner really trusts the models that
will run there (DESIGN.md, "Machines");
with everything, `sudo <command>` runs from the `bash` tool like any command
there, under the machine's mode limit and the suspect-command check, and
the card is for machines without it. The lines the agent may *offer* on a card
(below) stay exact commands.

- The agent writes the script on the machine with `write`, then calls
  `run_as_root({ machine, path, why, sudoers? })`. `lyricad` reads the file
  there as it is (`Workspace.rootScript`, the edit read, so key blocks
  aren't masked and the hash is the file's), at most 16 KB of UTF-8 text,
  and takes its SHA-256. A script with a control or invisible format
  character other than tab and newline (a carriage return, an escape
  sequence, a bidi override, a zero-width space) is refused, so the card
  shows what the interpreter reads.
- The card is a question card (one open per thread, Waiting on you,
  Notifications, push, a tap or a typed answer), asking **Run as root on
  <machine>?** with **Run**, **Done** and **Not now** (stored as Done 0,
  Not now 1, Run 2, so older cards keep their answers). Its question
  comes from the call's arguments (`rootAsk`); what it shows comes from the
  tool's result (`RootStep`): the agent's `why`, the command, the hash and the script. The remote
  login account owns the script, so the command copies it first and
  checks and runs the copy: `d=$(mktemp -d) && f="$d/script" && cat
  '<path>' > "$f" && echo '<sha256>  '"$f" | sha256sum -c --quiet - &&
  sudo bash "$f"; rc=$?; rm -rf "$d"; (exit $rc)` (the copy sits alone in
  a new private folder, since Python and Node load modules from beside the
  script; it runs with what the script's first line
  names, `scriptRunner`: a shell, `sh` for sh or dash, or `bash`, by name
  from PATH with its one argument, so `#!/bin/bash` works on NixOS too;
  any other interpreter by its plain absolute path (no `.`, `..` or `//`)
  with at most one argument, such as `sudo /usr/bin/env python3 "$f"`; a
  root step's interpreter only from a folder root alone can change, its
  argument only a flag (`-e`, never a path, which could name a file the agent controls),
  and env's program a bare name; no first line means
  bash; a first line it can't run as written is refused before the card;
  the cleanup keeps the chain's exit status, so a
  refused hash shows as a failure). A script changed after the card was
  made, or during the run, doesn't reach root.
- `sudoers`, when the same root command will be needed again: at most 8
  lines for `/etc/sudoers.d/lyrica` (on a NixOS machine, whose sudo reads
  no `sudoers.d`, the card shows instead one **Configuration** block: a module
  of its own holding the lines as a `security.sudo.extraRules` rule with
  `runAs = "root"`, to add to the configuration's `imports`, then `sudo
  nixos-rebuild switch` (`nixosSudoers`); a separate file because the agent's
  module may already set `extraRules`, and a second definition in one
  attribute set won't evaluate, while lists from separate modules merge), which the card shows with the command
  that adds them, ready to paste (`sudoersCommand`, built from the checked
  lines as the card shows them): it reads the file's own lines in a step
  that can fail (a mistyped password stops it, so the file is never
  replaced by the new lines alone), adds these, each once, puts the result
  beside the file as `lyrica.new` with root's ownership and mode 0440 (sudo
  ignores a name with a dot, so a bad file locks nobody out), checks it
  there with `visudo -c`, and moves it over the file only when the check
  passes; the cleanup keeps the chain's exit status and never prompts. The
  person never opens an editor. `checkSudoers` refuses a line that isn't
  `<account> ALL=(root) NOPASSWD: <program> <fixed arguments>` for the
  machine's account, with the program in `/usr/bin`, `/usr/sbin`, `/bin`,
  `/sbin`, `/usr/local/{bin,sbin}` or `/run/current-system/sw/{bin,sbin}`
  (on a NixOS machine only the last, since its `/usr/bin` holds only `env`)
  and at least one argument (`""` alone
  for none, since a bare program allows any). It refuses a wildcard, a
  quote, a comment (`#`), `@`, a comma, a shell character, `ALL`, an
  argument under `/home`, `/tmp`, `/var/tmp`, `/dev/shm` or `/run/user`, or with `..`,
  (a file the agent can change), and a program that runs anything (a shell, an
  editor, an interpreter, a wrapper such as `sudo`, `env`, `systemd-run`,
  `chroot` or `setsid`, `git`, `make`, `journalctl`, …), with its
  `.variant` and version taken off (`vim.basic`, `python3.12`). It warns
  where the program can reach root anyway (package managers, `docker`,
  `chmod`, `cp`, `tee`, `systemctl edit`, …). The floor
  above already refuses `/etc/sudoers*` to `write` and `edit`.
- **Run** takes the password typed in the card's **Password** field and
  runs the step as a background command of the thread (`sudoRunCommand`):
  `exec sudo -S -k -p '<prompt>' /bin/sh -c '<copy, check, run>' sh
  '<path>' '<sha256>'`. The shell execs sudo, so no process under the SSH account keeps the
  input; under setsid (`groupRun` with a ready line) the outer shell
  closes its copy and prints a fresh ready line. lyricad writes the
  password only once that line and sudo's fresh prompt have come out (the
  SSH helper's `after`, `ops.ts` `handOff`); both lines are left out of the
  output, and the password is masked (below).
  Root makes the copy (root's own, in a private folder) and checks its hash, so the SSH
  account can't change it between the check and the run. `-k` means sudo
  neither uses nor keeps a cached login. So the password never reaches the
  conversation, a log or a file, and ordinary commands under the SSH account don't see it. A process under
  that account set up in advance could: one that opens the input through
  `/proc` before the shell lets go of it keeps its own read
  end and races sudo, and both lines are on the command line, so it can
  print them early. With `ALL=(root) ALL` that is root, so **Sudo, with
  password** guards against mistakes, not a hostile model; exact NOPASSWD
  commands and root steps run in the person's own terminal are stronger. **Keep for** (minutes, 0 to 60, 0
  by default) keeps the password in lyricad's memory for that machine
  (`Workspace.passwordKept`), so a later root card there shows **Kept · <n>
  min left** with **Forget** and runs without it being typed; each card
  still waits for Run. Lock, a restart, Forget, removing the machine or the
  time running out overwrites it with zeros. It works where sudo takes a
  password: a login as the person's own account, or the dedicated account
  after **Sudo, with password**, whose setup rewrites the sshd rule so SSH
  refuses passwords for that account (every setup's rule says so now), runs
  `passwd` for it at the person's prompt and adds `<account> ALL=(root)
  ALL` through `sudoersCommand`.
- The answer arrives as `[Answer to q:<n>]` (in a later turn, or in the
  running one when the card is answered during generation) with the option's label or the user's words; the
  agent checks the result then. After Run, the background command's end
  notifies the thread and gives the output.
- Not in an ordinary child thread (it asks its parent), a subagent, or
  Plan mode.

## Secrets for one command

A key, token or password a command needs never passes through a
conversation (DESIGN.md, "Machines"). It does reach the SSH account: the script runs under that account, so
while it runs, any other command under the same account on
that machine can read its input, change its copy after the hash check, or
read the environment or command line of what the script hands the secret
to, and the secret is wherever the script puts it afterwards. What holds is
that it never reaches chat, the thread or the kept output except as
`[secret]`. So the skill asks for one-off, narrow or short-lived secrets, revoked if
the run fails, and the card says the script runs under the SSH account.
The agent writes a script on a machine
that reads it from standard input and calls `run_with_secret({ machine,
path, secret, lines?, why })`, where `secret` is the field's label
("Tailscale auth key", at most 40 characters) and `lines` asks for a box of
several lines (a private key). The script is read and hashed as a root
step's is (`secretStep`), and runs with the interpreter its first line
names in the same way, any path allowed since it runs under the SSH account
(a Python script with `#!/usr/bin/env python3` runs as Python), and the card is a question card, **Run with a
secret on <machine>?**, with the agent's `why`, the field (masked, with **Show**),
the command, the hash and the script, then **Run** and **Not now**.
Notifications don't answer it: their one action, **Show card**, opens
the card in place, where Run takes the field.

Run posts the secret to lyricad as raw bytes (`POST …/questions/:n/run`,
docs/daemon.md), never JSON, so no string of it is left in lyricad.
`Workspace.runFromCard` starts the checked copy under the SSH account
(`secretCommand`: no sudo) as a background command of the thread, writes
the secret and a newline to its standard input over the SSH helper and
ends the input; the secret is never on a command line, in an environment visible to the agent or in a file. Its output is masked as it comes (`Masker`,
`secretMasks`: the secret, and each line of a several-line one 8 bytes or
longer, become `[secret]`, even split across pieces), so what is kept
with the thread and the thread's notification hold none of it. When the run ends,
lyricad overwrites its copies with zeros. Only machines take a secret,
not the sandbox. What the script does with it is the script's, which is
why the person reads it first; the `secrets` skill
(`extension/src/secrets.md`) says how to write one (read it once, hand it
on through stdin or one command's environment, never echo or save it,
remove it from where a program kept it) and which card fits.

### Adding a machine, asked in chat

The agent can't add a machine: no tool does, and its key or token never
passes through a conversation. Every thread's skills list the built-in
`add-machine` skill (`extension/src/add-machine.md`, DESIGN.md "Skills"),
read with `read_memory` `s:add-machine`, so when asked how, the agent takes the
person through the Add machine page: which kind fits (SSH to work on a
computer, Proxmox to see and power its VMs), each step and what its setup
block does on the machine, the fingerprint to compare, giving a thread the
machine afterwards, and what the common failures mean. It tells the agent to
point at the page's own block rather than write one, and never to ask for
a key, token or password.

### Installing a model host

While a thread has an SSH machine, its skills list the built-in
`model-host` skill (`extension/src/model-host.md`, DESIGN.md "Skills"),
which the agent reads with `read_memory` `s:model-host`. It walks through:
checking the card, driver, Docker and disk, and whether someone else uses
the GPU; saying what can run there; listing the system-wide changes for a
yes; the prerequisites as a root step; cloning the Lyrica repository (the skill gives its address; the agent
asks rather than guessing another) and `install.sh --no-start` under the
SSH account, with the image build and pull in the background; the
install itself as a root step, pinned to a clean commit of the clone (a root step the agent runs with `sudo`
where `sudo -n true` succeeds); when
the person wants the host on their tailnet and it hasn't joined yet, a
script under the SSH account (in the `docker` group) given to `run_with_secret`
for a one-off auth key: it reads the key, rewrites `.env` with
`install.sh --yes --no-start --tailscale NAME` (the key never goes there),
starts the stack with the key in `docker compose`'s environment, waits for
the device to join, and starts the tailscale container again without it
(the host never listens on the machine's own Tailscale address); a smoke test against
`127.0.0.1:7236/host/v1/status`; pausing the host on a shared machine; and
a pairing code from `127.0.0.1:7236/dashboard/pairing` for the user to
enter in **Add model host**. Nothing under `host/` changes for it. A
machine with no GPU stops the agent at the first step, and being told to install
anyway doesn't change that. A card that only lacks its driver gets an
offer: the agent says what installing the distribution's own driver changes,
installs it as a root step when the person says yes or asks for it,
reboots the machine, and starts the checks over. The installer's `--no-gpu` is
a test mode that serves no models: the agent doesn't bring it up and uses it only when the person asks for it
by name. The agent tells a CMP 100-210
by its PCI ID, with or without a driver, and the skill has that card's
differences: which driver it needs, what runs on it, its unlock as a
second question before anything changes, and a reboot and a check of the
tensor rate after an install with the unlock.

### PDFs

Every thread's skills list `pdf` (`extension/src/pdf.md`). It directs the agent to
the sandbox's own tools, so nothing leaves the machine: `pdfinfo`,
`pdffonts` and `pdftotext` first, `pdftoppm` to turn a page into a picture
the agent looks at, pdfplumber for words with positions and tables (pandas for
the numbers), OCRmyPDF and Tesseract for scanned pages (English, Simplified
and Traditional Chinese), with the thread's vision model for handwriting and tables
Tesseract reads badly and every figure checked against the picture, pypdf
for listing and filling form fields (reportlab and pypdf to write over a
page without fields), qpdf to merge, split, rotate, repair and decrypt, and
Chromium's print to PDF from HTML to make one (Noto Sans CJK for Chinese,
which also writes Chinese over a page as a printed overlay). Results are new files; the agent
never changes or deletes the person's original unless asked. The tools
come from nix/sandbox-tools.nix on NixOS and install.sh on Debian
(docs/daemon.md).

### Translating pictures

The image tool's guideline names the order (`read`, then `translate`, never
`edit`) and sends the agent to the built-in `image-translate` skill
(extension/src/image-translate.md), listed while the Image translation list
has a model, for the rest. `read` takes
the picture and `as`, which the agent picks: `comic` for a comic or manga page,
`picture` for anything else (a sign, a document, a photo), looking first
at a picture the agent hasn't seen. It goes to the
first translation pipeline on the Image translation list (docs/models.md),
a model host's Headless Koharu, which answers its lines in reading order,
numbered, each with its direction and whether it is a sound effect: a
comic's read by its OCR, a picture's found by PP-OCRv5 and read here,
crop by crop, by the thread's Look at images model (no model there, and
the read stops, saying so). The agent corrects misreads by looking at the image, translates each line, and calls `translate` with the picture and
`[{ line, to }]`. The same pipeline letters them in, level whatever the
original's direction, omitting lines the agent left out, and the result
names any line that runs past its balloon or box. The agent fixes one line by
translating it alone again, with a `size` in pixels or `fit: shrink`:
the rest of the picture stays as it was. For a series the agent keeps a
glossary in the workspace (`glossary/<series>.md`) and translates with
it, filling it however the conversation calls for; a correction updates
it first, then the pages it touches are lettered again. The agent gives the
translation as text beside the picture and names any line that came out
wrong. With no pipeline on that list the tool stops, naming the list to
set, and nothing else stands in.

### Installing and running Gentoo

While a thread has an SSH machine, its skills also list `gentoo`
(`extension/src/gentoo.md`). It sends the agent to the current Gentoo
Handbook part before each phase and asks for the section each value came from.
The install runs from a live Linux with `sudo`, systemd and OpenSSH 9.6 or
later that the person adds as a machine (Gentoo's own minimal ISO has no
`sudo`, so the setup block can't run there), or from the machine's own
Linux onto a second disk. The agent checks the disks and firmware, asks the
person once for the disk (by its `/dev/disk/by-id/` path), init system,
profile, binary packages, kernel, bootloader and names, then partitions
with `sfdisk`, verifies the stage file's signature, and works in a
`chroot` through Portage, the distribution kernel and the bootloader. The
person sets the passwords and their own sudo at the machine's console; the agent never writes sudoers. For upkeep the
agent syncs, reports unread news, shows
`emerge --pretend` before every build and waits for a yes, merges
`._cfg` files one by one with the person instead of `etc-update`, and runs
`--depclean` only after its list is approved. Partitioning and wiping a disk are
on the suspect list above, so they ask whatever the mode. The agent's root scripts
go out as plain quoted heredocs, never encoded, so a card shows every line
it runs, and with `bash -e` and nothing after them, so a failed job reports
its failure.

### Installing and running NixOS

While a thread has an SSH machine, its skills also list `nixos`
(`extension/src/nixos.md`). It sends the agent to the current NixOS manual
section before an install, an upgrade or a cleanup, and to the NixOS MCP
server's `nix` and `nix_versions` tools (or search.nixos.org) for every
option and package it writes. The install runs from the NixOS installer
ISO, added as a machine with **Account: Mine** and user `nixos` (it has sudo
without a password): the agent checks the disks and firmware, asks the person
once for the disk, partitions, flake or not and names (never a made-up
name or time zone as a default; their own user is
in `wheel` unless they choose a root password, so someone can be root
after the reboot), follows the manual's partitioning,
`nixos-generate-config`, `nix flake lock` for a flake, and `nixos-install
--no-root-passwd`; the person sets the `wheel` user's or root's password
at the console with `nixos-enter` before the reboot, and adds the
installed system as a new machine, with the harness's key already declared in its
configuration. An installed NixOS machine is added with Add machine's
**System: NixOS** module. Every root step that changes the machine waits
for the person's answer to the message that shows it; an Auto mode or
limit only means no card asks. For upkeep the agent asks where the configuration is (never assuming
`/etc/nixos`), edits a copy, builds it under the SSH
account and shows `nix store diff-closures` and the diff, then switches as
a root step: `dry-activate` first for services, `test` first for
networking, the firewall, SSH and users. Updates are `nix flake update` or
the channel, a new release only after its release notes, rollback with
`--rollback` or the boot menu (the configuration still holds the newer
system, which the agent points out), and `nix-collect-garbage --delete-older-than`
only after a yes that says old generations go, followed by
`/run/current-system/bin/switch-to-configuration boot` rather than
`nixos-rebuild boot`, which would rebuild the configuration and undo a
rollback at the next boot.

## Proxmox

A Proxmox machine (`kind: "proxmox"`) is reached over Proxmox's HTTPS API
with a token, never a shell on the hypervisor
(`core/src/workspace/proxmox.ts`).

- **Kept like an SSH machine**, in the same `machines` table: the address
  (`https://host:8006`), the token (`user@realm!tokenid=secret`) where an
  SSH machine keeps its private key, the token's id where it keeps the
  account, the SHA-256 fingerprint of the TLS certificate the user confirmed
  (`AB:CD:…`) where it keeps the host key, the pool, the mode limit and the
  off-network mark. No root. The token is never shown to the agent, in the API
  (`MachineInfo` has `tokenId` only) or in the log.
- **The certificate is pinned.** Each call opens a TLS connection, checks the
  certificate's fingerprint, and only then sends the request with the token
  over that same connection. A different certificate fails every call, with
  no fallback and nothing sent, until the user confirms the new fingerprint
  (`setHostKey`, which may also take a new token). The address is checked
  for off network before each call, as for SSH.
- **One tool, `proxmox`** (`extension/src/proxmox.ts`), with `machine`,
  `action` and `vm` (number or name): `list` (VMs and containers the token
  can see), `status`, `snapshots` (list only), `start`, `shutdown`, `stop`
  and `reboot`. Each action is one API call after looking the VM up in
  `/cluster/resources`. Nothing else: no destroy, create, console,
  guest-agent, snapshot creation or rollback. The tool is offered only while
  the thread has a Proxmox machine. Subagents don't get it, whatever their
  role's tool list says, and their prompt names no Proxmox machine.
- **Modes.** `list`, `status` and `snapshots` ask like `read` (never, by
  themselves) and work in Plan mode. `start` and `shutdown` ask like `bash`
  under the stricter of the thread's mode and the machine's limit. `stop`
  and `reboot` are suspect: they ask with a warning in every mode until
  allowed in the thread. Plan mode refuses everything but reading. `read`,
  `write`, `edit` and `bash` refuse a Proxmox machine, and `proxmox`
  refuses an SSH one. Each refusal names the tool that does reach the
  machine, so the agent doesn't mistake it for a machine unavailable to the thread.

**Adding a Proxmox** (`probeMachine` with `kind: "proxmox"`, then
`addMachine`, or `lyrica admin proxmox add`): the test reads only the
certificate's fingerprint and gives the setup steps; the token isn't sent
until the user confirms the fingerprint. Confirm then tries the token
(`/version`) against that certificate, refuses the Proxmox that runs
the VM hosting `lyricad` where it can identify it, and saves only if both pass. That
refusal (`ownNode`) covers an address that is this computer or its default
gateway, and a cluster with a guest that has this computer's name or one of
its network cards' MAC addresses (read from each guest's config, up to 300
guests, a few at a time). Its message says which; there is no way past it.
The address part is checked again when the address changes and before
every call, so a machine moved (or resolving) onto this computer's gateway
is refused before the token is sent.

Run the setup as root on the Proxmox node. It grants read access
throughout the cluster and power only on selected VMs. Repeat the power
ACL per VM or use `/pool/<name>`. The commands below omit one comment.

```sh
# 1. A user and a role that can see VMs and power them, nothing more
pveum user add lyrica@pve --comment Lyrica
pveum role add LyricaPower --privs "VM.Audit VM.PowerMgmt"
pveum user token add lyrica@pve agent --privsep 1

#    A separated token has only what both it and its user have, so both get each role.
pveum acl modify / --roles PVEAuditor --users lyrica@pve --tokens 'lyrica@pve!agent'
pveum acl modify /vms/101 --roles LyricaPower --users lyrica@pve --tokens 'lyrica@pve!agent'

# Never PVEVMUser: its console and guest-agent rights run code in the guest. Never Sys.PowerMgmt.

# The certificate's fingerprint, to compare with the one Lyrica shows
openssl x509 -noout -fingerprint -sha256 -in /etc/pve/local/pveproxy-ssl.pem 2>/dev/null || openssl x509 -noout -fingerprint -sha256 -in /etc/pve/local/pve-ssl.pem
```

`pveum user token add` prints the token's secret once; the token Lyrica
takes is `lyrica@pve!agent=<that secret>`.

### Your own Proxmox user

As for SSH, a Proxmox may use the user's own account instead of one made
for the harness (**Account: Mine** on the Add machine page, with a **User** field
for the Proxmox user, `root@pam` say; `asUser` with `user` on the probe
and the confirm). The setup block then makes no user: a privilege-separated
token on that user, with the same roles given to the token alone, so it
has only reading everywhere and power on the listed VMs whatever the user
itself may do (`proxmoxSetup(user)`):

```sh
pveum role add LyricaPower --privs "VM.Audit VM.PowerMgmt"
pveum user token add <user> lyrica --privsep 1
pveum acl modify / --roles PVEAuditor --tokens '<user>!lyrica'
pveum acl modify /vms/101 --roles LyricaPower --tokens '<user>!lyrica'
```

The harness takes the token as `<user>!lyrica=<that secret>`, which the
Token field's placeholder shows.

The page lists first what it means (`accountWarnings(pool, "proxmox")`): a
token without separation would have everything the user has on the
cluster; Proxmox's log shows the agent's actions as that user's token; and the
cloud line as for SSH. Saving needs the machine's name typed. Confirm
refuses a token that isn't on the named user (`the token is X's, not
Y's`), before anything is sent. It then asks Proxmox what the token holds
(`GET /access/permissions`) and refuses one with anything beyond the
`.Audit` privileges and `VM.PowerMgmt` (`beyondPower`), naming what it
found, or one whose answer can't be read: separation is checked, not left
to the comment in the block. Replace key checks both again. The user id
is held to `[A-Za-z0-9._-]` and a realm (`proxmoxUser`), since it goes
into a block run as root. The row carries **Your account**, and the
`workspace` prompt section says the machine's token is on the person's own
Proxmox user. Everything else is as for any Proxmox: one tool with its
fixed actions, the token never shown to the agent.

<a id="grants-what-she-may-touch"></a>

## Grants: what tools can access

- **An administrator decides which host paths each user may grant**, with
  separate lists for that user's **general** and **private** pools. A general
  thread can only grant general paths. That keeps files meant for private work
  from being read in a thread that may use cloud models.
- **Each thread chooses its grants** from those lists, as read-only or
  read-write, much like choosing a working directory in Claude Code. A grant
  can be a listed folder or any folder inside one. The thread shows them next
  to the model badge. With a read-write grant, the prompt tells the agent to build and
  save the work there (or in a repository), not as loose files in the thread's
  folder.
- The rules, checked when settings change and again before every sandbox run:
  - A listed folder must be a real directory, with no symlinks on its path,
    and must not overlap Lyrica's runtime directory (which holds the update
    requests), the releases (`/opt/lyrica`), the updater's state and
    snapshots (`/var/lib/lyrica-update`, `/var/lib/lyrica-snapshots`),
    the deployment's `tailscaled` state and socket (`/var/lib/lyrica-tailscale`,
    `/run/lyrica-tailscale`), Caddy's runtime directory or the terminal
    clients' socket folder (`/run/lyrica-clients`). A row that overlaps one of them, whenever it
    was listed, doesn't count.
  - No folder may be in both lists, or overlap one in the other list.
  - A general thread can't take a folder that overlaps a private one.
  - A private thread may also take general folders, read-only, the same way
    private memory reads general memory.
  - Grants do not nest, except a writable `.git` inside a read-only checkout for worktree commits.
- **Code child threads** get their own folder and, for each writable host
  folder at the top of a git repository, a worktree under
  `threads/<child>/worktrees/<repo>` in the encrypted home. The sandbox sees
  it at `/thread-workspaces/<child>/worktrees/<repo>`, on `lyrica/<parent slug>/<thread slug>`
  (slugs use IDs, never conversation titles). `/thread-workspaces/<child>` aliases only that child’s
  `/workspace`, so shared git metadata records a unique path per thread. The original checkout is read-only; its `.git` is
  writable for commits. Machines and MCP servers are removed
  from an isolated child so they cannot bypass the folder boundary. Forge
  clones stay per-thread, outside this mechanism. An unavailable sandbox,
  a non-repository folder or a mid-merge repository leaves that folder as
  granted, with a reason in the prompt and the project chat's thread card.
  `threads start` with `base: true` keeps the original checkout for scaffold
  and merge work; several base threads may be open at once. Outside projects,
  a plain thread keeps the base and works in place; children the user asks
  for get their own worktrees and branches. The plain thread merges
  those branches itself, starting a merge thread only if the user asks.
  Resolving a part removes its worktree and keeps the branch it ended on;
  a worktree with uncommitted work, commits on no branch, or that git won't
  remove (one with submodules) is kept, and the parent gets its path and the
  reason. The part's `/tmp` is emptied after that, since git runs with it. A part that resolves itself
  mid-turn keeps its worktree until the turn ends. Deleting a thread removes
  its worktrees even with uncommitted work, keeping the branches. Writing in
  a resolved base thread while another holds the base is refused before
  anything is sent. Reopening
  restores a removed checkout on that branch before tools run, creating
  that branch from current HEAD if the merge thread already deleted it.
- **Two threads on one file.** Before a sandbox `write` or `edit`, the
  daemon's `SameFile` checks who last wrote that file (`Workspace.fileKey`:
  a thread's folder, /shared or a writable grant; a worktree is its thread's
  alone). If another thread of the same pool wrote it within two hours,
  still exists and is working now, the call is held once, before anyone is asked to approve it: it fails with the other thread's
  mention and how long ago, and that thread is told, steered into its turn.
  They agree who changes what (project threads
  message each other with `threads`); after that neither is held again on
  that file. Until the held write goes through, or one of them messages the
  other, both show as **Blocked** (`state: "held"` with `held` naming the other
  thread and the file, in place of idle; `SameFile.held`). If the other
  thread isn't working, there is no one to agree with: the write goes
  through, and that thread is told for its next turn, once. An `edit`
  that only adds text (each replacement keeps its old text whole, at the
  start or end of the new) changes nothing the other thread wrote: it is
  never held, the other thread is told once, and a later edit that changes
  text is held as before. Paths only, in memory: a restart forgets them. A command
  (`bash`) is held the same way for the files it plainly writes
  (`writtenFiles`: its `>` and `>>` redirections and `tee`, by names known
  before it runs). The sweep after a foreground sandbox command (`madeDuring`)
  looks for files modified during its run in the thread's writable folder and
  writable part of `/shared`, never in a sibling's read-only part. It skips
  a folder where another thread's command or background command ran at the
  same time, since a modification time there can't say whose a change is.
  When a candidate overlaps another thread's earlier work, only that thread
  is told, once, that the files changed while the command ran and to check
  its work (at most five named, then how many more); the command's thread
  isn't asked to answer for a change it may not have made. It keeps a write
  another thread recorded since the command began; otherwise the possible
  write counts for a later hold. Writable grants and read-only project chats aren't swept.
- The lists live in `self.db` (`workspace_paths`, keyed by user ID), and only
  an administrator can change them, so no user can widen their own.
  `lyrica admin grants add|remove --user <u> --pool <pool> <path>` signs in as
  an administrator; `lyrica admin grants list --user <u>` needs only the
  `self.db` passphrase.
- **Shared drives (Samba, NFS):** the system mounts them on the host (systemd
  mount units, with credentials in system config). Once mounted, they're
  ordinary paths an administrator can add to a user's grant lists. Lyrica never
  handles share credentials.
- **Repositories** are granted to threads like folders, each from a Git
  account in Settings (Git accounts and repositories, below).
- **Every folder in a project chat's sandbox is read-only to it:** its
  grants, its clones, its own folder and `/shared`. The guidance tells the
  agent to read them only to answer a quick question and leave investigation
  or analysis to a thread, with no scratch files of its own; the threads
  it starts get the grants as given, so every file is made or changed by
  a thread, whose folder the chat reads. A
  report the person asks for is one too: the guidance has a thread write it
  in its part of `/shared`, with everything the agent already
  found or drafted in its task, since a thread can't read the chat's
  messages, and the agent links the `/shared` path it reports
  (`PROJECT_CHAT_GUIDELINES`, the operator's choice 2026-11-11 over a
  writable folder for the chat). Its
  `/tmp` is writable and lasts between commands, as every thread's does
  ([The home workspace and uploads](#the-home-workspace-and-uploads)). A write
  its tools try is refused with that advice (`SandboxSpec.readOnly`).
  Subagents it delegates to get the same view, and its default role there
  is `worker`, not `coder`. Its machines and MCP servers stay usable, and
  lyricad still fetches its clones (`cloneFor`). lyricad sets
  `WorkspaceThread.coordinates` for a project chat; `forThread(t).settings()`,
  its prompt and its sandbox all apply it.

## The home workspace and uploads

- Each user has an encrypted **home workspace**: a gocryptfs folder whose key
  is derived from the user's data key. It is mounted when the user's key
  becomes available (at login, or at startup if credentials are saved) and
  unmounted when the key is dropped. Every thread gets its own folder inside
  it.
- On disk: `users/<id>/home.crypt` holds the ciphertext, mounted at
  `users/<id>/home`, with one folder per thread under `threads/`. A
  subagent works in its parent's folder; ordinary child threads share their
  parent's too, while code children have their own. One that leaves its
  parent (Detach, or kept when the parent is deleted) gets a folder of its
  own with copies of the files it names or wrote (docs/delegation.md,
  Detaching). The gocryptfs password is the hex
  `home` subkey, passed on stdin.
- `nix/<pool>` there is the pool's Nix store, mounted at `/nix` in the
  runs ([Nix](#nix)). `nix/<pool>.used` and `nix/<pool>.collected` beside
  it record the store's last run and last garbage collection. No sandbox
  mounts them.
- **The lasting `/tmp`.** A thread's `/tmp` is a folder that every
  command of the thread mounts (`Workspace.tmpDir`, `SandboxSpec.tmp`), so
  a file the agent puts in `/tmp` is still there at its next command. It is
  `<user>/<id>` in lyricad's tmpfs (`WorkspaceOptions.threadTmp`, the
  unit's `TemporaryFileSystem=`, docs/daemon.md), in memory, as fast as
  the `/tmp` of one command was, and gone when lyricad stops or the user
  locks. Without that tmpfs (an older unit), the thread's commands are
  refused with an error that names the fix, and lyricad logs it at start:
  nothing falls back to the disk (`Workspace.tmpRoot`). Tests and dev
  tools pass `threadTmp: "home"`, `tmp/` in the encrypted home. `<id>`
  is the thread whose folder it works in, so a subagent shares its
  parent's `/tmp`, as it shares its folder. The Files panel doesn't show
  it. When the thread's work ends, it is emptied with the thread's
  packages ([Dependencies](#dependencies)), and it goes when the thread is
  forgotten. What must never outlast one run, such as `tea`'s login file
  and the temporary browser for `web_fetch`, goes to `/run/lyrica/tmp` (`RUN_TMP`)
  instead: a tmpfs that each run gets empty.
- `cache/<pool>` there is the pool's download cache
  (`Workspace.cacheDir`), mounted at `/run/lyrica/cache` in the runs that
  can install ([Dependencies](#dependencies)).
- `codex/` there is Codex's home for ChatGPT Images (`Workspace.codexDir`,
  docs/models.md, "ChatGPT plan"): its sign-in and anything it writes,
  encrypted like the rest. It is the only folder in Codex's own sandbox
  (`Workspace.codexBox`). Each image call's inputs go in `calls/<id>` there,
  removed after the call with `generated_images/`, where Codex saves
  images, whether the call worked or not; the next call removes what one
  cut short by a restart left there. No thread sees it.
- A file uploaded in the web UI goes into the thread's `uploads/` folder in the
  home workspace, apart from the `images/` folder the image tool writes.
  An image keeps its extension but gets a random 12-hex-digit name
  (`uploads/7f3a9c2e4b1d.png`), so a phone's `IMG_1234.jpg` or a telling
  filename never reaches the model context or the thread; other files keep their
  name. `Workspace.saveUpload` writes it from inside a sandbox, so a
  symlink created in `uploads/` can't point it anywhere else. In a project
  chat (`WorkspaceThread.coordinates`) it goes in `shared/uploads/` instead
  (`/workspace/shared/uploads/…`), so the threads that build from it read it
  at `/shared/uploads/`; its image tool's results go in `shared/images/`
  the same way. The chat can't copy it there itself: its folders are
  read-only. Its Files panel can add files under `shared/` too.
  The message box puts an upload's path on a line of its own; a model with
  vision gets such images with the message (docs/models.md, Look at images).
- **The Files panel** (`core/src/workspace/files.ts`, `Workspace.files(t)`)
  lists, searches, reads, uploads, renames, deletes and zips in the thread's
  folder, its family's `/shared` (a root of its own, kind `shared`, for a
  thread with a folder of its own, such as a code thread; a thread working
  in its family's top folder, such as a project chat, sees it there as
  `shared/`, and still reaches it at `/shared`, so a link the agent writes to
  either path opens) and
  its grants, every operation a fresh no-network sandbox over the
  thread's grants and its family's folders, read-only at
  `/thread-workspaces/<id>` as in the thread's sandbox (a link to another thread's
  file opens there; docs/web.md, Chat; in a project chat, whose panel is
  asked for with `coordinates`, each of those folders is also a root,
  kind `member`, read-only, with its thread's id, so the person finds
  every thread's files from the chat; elsewhere they are no root), with
  `find`, `cat`, `stat`, `mkdir`, `mv`, `cp` and `rm`. When requested, a
  scan in the same sandbox totals regular file bytes per listed folder without
  following symlinks or counting `.lyrica`. The scan reads each folder one
  time, eight folders at a time. It stops a folder at 2,000,000 entries and
  stops the scan after 15 seconds. Only folders it finished counting get sizes.
  The thread keeps the count of a folder with 10,000 entries or more, or of a
  folder the scan did not finish before its deadline, for five minutes (`FolderCounts`, kept by `Workspace.files` for the 50 threads used
  last). A listing in that time uses the kept count, and a listing during a
  count waits for that count. Smaller folders are counted again each time.
  The project chat's panel sends
  the user's Rename and Delete inside a member folder through the owning thread's
  Files routes, not the chat's read-only mount. Each Files route confines its
  operation to that thread's sandbox: a path outside, a symlink
  out, a root, the panel's own `.lyrica` folder, and any change in a
  read-only grant are refused (`FilesRefused`). A file whose name isn't UTF-8 (from an old
  archive) is zipped with its folder, its name read as Latin-1; Delete refuses it by name, and
  deletes it with its folder. Uploads and copies (`copy`, the panel's
  Ctrl+V) land under a free name, as in the message box. A paste from another thread is the browser reading
  one thread's file and uploading it to the other; its refusals (private into general, local-only into a thread that
  isn't) guard the user's own action, as a download and upload by hand would, and are not a boundary. Adds, removes and renames are noted (`panel_files` in
  `user.db`) and included once in the agent's next turn, by `ThreadTools.fileNotes`, in that turn's
  `<workspace-notes>` message rather than the `workspace` section, which would change twice for it.
- **Renaming keeps links.** A file or folder renamed or moved in the panel
  (the thread's Files panel, or a project's Files and images) keeps its real
  name on disk, since that is the path the tools use, and every stored
  mention of the old path follows it (`daemon/src/relink.ts`,
  `core/src/workspace/renames.ts`). For each thread that can reach the
  file (its family, for the thread folder and `/shared`; every thread of
  the pool that names it, for a grant), `Workspace.respellings` gives the
  old and new path as that thread writes it (`/workspace/…`, `/shared/…`,
  `/workspace/shared/…` in the project chat, the family's
  `/thread-workspaces/<id>/…`, by which threads hand each other files, and relative to the folder as a markdown link's target), and
  `PoolStore.rewriteMentions` rewrites them, with their percent-encoded
  twins, wherever one starts a word: in the stored entries' text, tool
  calls and results (so a made image still shows in its message) and the
  thread's draft, in one transaction, not in the agent's reasoning (a provider
  checks it against its signature) or an image's bytes. A folder's files
  follow it; `cat.png.bak` is another file. What the thread published from
  the file keeps its artifact: `artifacts.movePath` gives it the new path. A changed entry gets a new
  search row and loses its vector until the embedder makes one. Each
  changed thread's open session reopens on the new text at its next turn
  (one cache miss), its open views reload their messages (`renamed`), and
  the next prompt there gives the old and new path and that earlier
  messages use the new one. Only the request's pool is touched. Memories
  follow at the next sleep: each thread's respellings are kept in the pool
  (`renames`, `PoolStore.recordRename`), and sleep's first step rewrites the
  lines citing that thread (docs/sleep.md, "Renamed
  files"). Text in other files keeps the old path. A move into
  another folder respells it only in the renaming thread.
- **Which thread wrote each file** is recorded in `user.db` (`file_origins`:
  the folder's thread, the path in it, the thread, the time; never content),
  so the file viewer shows that thread beside the file. The sandbox's `write`
  and `edit` calls record their file; after a `bash` call, a background sweep
  estimates which files it wrote in the writable parts of `/workspace` and
  `/shared` from modification times inside the command's run (not `repos/`,
  `.git` or `node_modules`), keeping an origin another thread recorded while
  it ran and recording none in a folder another thread's command also ran in
  meanwhile. Uploads and generated images record the thread they came in. Work on a
  machine or in a grant isn't
  recorded. Records go with the file: the panel's Rename moves them,
  its Delete drops them, a whole listing of a folder drops what it no longer
  holds (including an `rm` command), forgetting a thread drops what it wrote and what
  was in its folder, and the nightly sweep drops records naming a thread that
  is gone.
- An uploaded file is a file, not a memory. The agent notes what matters from it, as with anything else it reads.
- **Edit takes only UTF-8 text.** Pi's edit decodes and rewrites the whole
  file, so in a file of another encoding (Latin-1, UTF-16) it would replace
  every character that isn't UTF-8. Such a file is refused unchanged, and
  the refusal points to bash.
- **`~` in a path** given to read, write, edit, copy or page is the home
  folder of where the call runs: `/workspace` in the sandbox, the account's
  home on a machine. A `file://` URL there is the path it names. Both are
  settled before any check or approval. The browser's `attach` takes `~` too.
- **Changes from write and edit calls are recorded**, so removing the
  turns that made a change can undo it (`core/src/workspace/changes.ts`).
  `user.db` has `file_changes`: the call, the target (`sandbox` or
  `ssh:<name>`), the path, whether the call made the file, and the hash it
  left; no content. What the file held before is a snapshot in the home
  workspace's `snapshots/` folder, outside every thread's folder. A file that
  exists but can't be read first isn't recorded. Undoing a change deletes a
  file the turns made, or puts back the snapshot, and only when the file
  still has the hash they left: something changed it since, so it is kept.
- **The nightly sweep** (`daemon/src/sweep.ts`): for each user, the settings
  and Files panel notes of threads that no longer exist; and while their home
  is mounted, change records and snapshots older than 30 days, snapshots no
  record names, the folders (with their lasting
  `/tmp` and Claude plan transcripts) of threads that no longer exist, subagent worktrees whose run isn't live and that
  haven't changed in 30 days (a thread's `worktrees` that is a link is never followed), and the empty parts of a family's `/shared`
  made for subagents before they wrote in their starting thread's
  (`sweepSubagentShares`). Before
  a worktree goes, git's record of it (`.git/worktrees/<name>` in its
  repository) goes too, so git no longer counts its branch as checked out:
  only in a folder the user may grant, and only a record that names that
  worktree back. (`git worktree prune` can't do it: the records name the
  sandbox's paths.) A live code thread's own worktrees are left alone; a
  forgotten thread's go with its folder. The sweep also removes the
  installed packages and empties the lasting `/tmp` of threads whose work ended, empties a download cache
  that is too large, and collects Nix garbage when it is necessary
  ([Dependencies](#dependencies), [Nix](#nix)). If a removal
  fails, the sweep logs the reason and counts the failure. The next sweep
  tries again. It logs counts and reasons only, never a path or a name. Folders are
  removed on a worker thread, without holding up `lyricad`
  ([daemon.md](daemon.md#removing-folders)). **Sweep orphan data** in Settings →
  Reset runs the same for the user at once (`POST …/clean-up`) and shows
  what it removed.
- **Granted host paths outside the home workspace are ordinary files.** Their
  protection is whatever the host gives them.

## Handing files over

Threads that work together hand files over by path, never in messages (a
model once planned to send a page to another thread as base64 chunks). A
thread's family is its topmost thread and everything started under it: a
project's chat and all its threads, or a thread with its child threads and
their subagents, at any depth (`familyRoot`, `WorkspaceSettings.family`).

- Every member reads every other member's folder, read-only, at
  `/thread-workspaces/<id>` (`Workspace.familyFolders`,
  `SandboxSpec.family`): the path a code thread's own worktrees already
  have, so a path one thread reports works in the others, worktrees and git
  state included. A write there is refused, naming whose folder it is. A
  local-only member's folder (it, or a thread between it and the top,
  local-only under a top that may call the cloud) is mounted only in members
  that are local-only too. Only members whose thread is in the reader's
  pool and not the other one are mounted (`WorkspaceOptions.onlyIn`), and a
  member started narrowed (fewer folders or repositories than its parent,
  or a writer in its own worktree; `WorkspaceSettings.narrowed`) gets none,
  so it can't read what it was narrowed away from. The mounts are worked
  out again at every sandbox start. Decided 2026-10-25, after a project chat that
  couldn't see its threads' work started duplicate threads for one pull
  request.
- The family's shared folder is `shared/` inside the topmost thread's
  folder, mounted at `/shared` in every sandbox of the family
  (`Workspace.sharedDir`, `SandboxSpec.shared`). Each thread writes only in
  its own `/shared/<id>/`, made for it and mounted read-write over the
  read-only rest (`Workspace.sharedOwn`, `SandboxSpec.sharedOwn`); a
  subagent writes in the one of the thread that started it (past any
  subagents), as it works in that thread's folder. The
  folder is named by the thread's id with its `/` written `%2F`
  (`web%2F20cfd56f`), as are the folders at `/thread-workspaces`, and the
  Files panel shows a project thread's by its title. The
  top thread, whose own folder holds `shared/`, sees that copy read-only
  too (`/workspace/shared`); a
  project chat's is read-only throughout, and what `lyricad` puts there
  for it (uploads, images) stays at the top. In a project that is
  `shared/` in the project folder, so the person sees it in Project
  settings and the project chat's Files; a code thread, which has its own
  folder, sees it only at `/shared`. It goes when the topmost thread's
  folder goes, and a thread's own `/shared/<id>/` when that thread is
  forgotten (`forgetFiles`); resolving keeps it. A thread that puts a file or link at that path leaves the
  family without `/shared` rather than breaking its sandboxes. A
  local-only thread (itself or an ancestor below the top) under a topmost
  thread that may call the cloud gets no `/shared`, since what it put there
  would reach that model (`sharesFamilyFolder`).
- The prompt's workspace section says so in one line (`familyLine`), with
  the path its family reads its folder at and its own part of `/shared`,
  saying the rest of `/shared` is read-only to it, or that it has no
  `/shared` at all (`ThreadTools.family`); a project chat's says `/shared`
  is read-only to it and each thread writes only in its own
  `/shared/<id>/`. The `threads start` result names the new thread's
  part (`ThreadsHost.start` returns it), so the parent can point a brief
  or a link there: a project chat once briefed a thread to save a report
  in the chat's own part, which the thread can't write (2026-12-09).
- Another line names where commands start and relative paths resolve:
  `/workspace`, or a subagent's start folder (docs/delegation.md, "Where
  commands start"). Pi's own `<cwd>` section names the same folder: the
  extension sets Pi's `cwd` option to it, since the session's own folder is
  lyricad's on the host, which the sandbox doesn't have. The top extension
  holds `<cwd>` as the model has it, and a new folder comes as an update
  (docs/contracts.md, "The top stays as the model has it").
- Another line (`LINK_LINE`), in every thread and the project chat, tells
  the agent that a `/workspace` or `/shared` path is a link the person can open, and to
  link a file by its absolute path, never a relative one (docs/web.md, Chat).
  The next (`FORMATS_LINE`) names what the UI renders in messages: GitHub's
  Markdown with each table row on its own line, ```` ```mermaid ```` diagrams,
  ```` ```vega-lite ```` charts with inline data, and `$$`, `\( \)` or `\[ \]`
  math (docs/ux.md §6).
- The `threads` tool refuses a message over 8,000 characters, saying to
  send it as several parts, or a file or report in the thread's folder by
  path, and any message or task holding a long base64 run, pointing at its
  folder instead (`checkWords`). In a project chat, which writes no files,
  a report for the person goes instead to a thread, with the whole text in its task (a task has no
  length limit), that saves it in its part of `/shared`, named by no
  folder in the task (`PROJECT_CHAT_GUIDELINES`); a chat once
  looped on "your own folder" (2026-11-11).

## Images

The `image` tool creates, edits and upscales through the thread's model router, and makes and upscales short clips (below).
It names inputs by workspace path: uploads, earlier results or granted files.
Reject, pick and clear_rejected sort the agent's attempts (below, "Rejected attempts").
Create, edit, upscale and upscale_video take an optional `model` when the user names one: it is tried first, then the
usual list. The actions that make a clip refuse it, since the Videos list picks their model. A name that matches nothing stops the call before anything runs, listing the models that can,
and the result says when a model was passed over. The guidance tells the
agent to pass that on.
Every action that makes or upscales also takes an optional `host` when the user names one ("on Mystria"): a recipe
copied to several hosts runs on that one, or with no model named, that host's models on the lists go first. A host
that matches nothing, or doesn't have the named model, stops the call the same way.
Create takes a prompt, fast or quality (fast when left out; each goes down its own list, Fast images or Quality images), optional size or `width:height` aspect
ratio, count and references; the guidance says to write the prompt as one
detailed paragraph (subject and action, then setting, light, framing and
medium), to keep to what was asked and to ask for text in the image only
when wanted. Edit takes an image path, instruction, optional
mask (with `replace` when what's under it becomes something new) and
references; the instruction gives the change and what stays the
same, calling the edited image image 1 and references image 2 and on, and
the guidance says to look at the image first, to say what goes as well
as what stays, to make one big change per edit (a new setting and a new
outfit are two edits), with a mask to say what replaces what is under
it, to set `replace` and write the instruction as the finished scene when
the masked thing becomes something else, not to pass the edited image as a reference too, for a
person from reference photos to name them as the person from the reference
images, ask for one new angle per edit (or several views as one wide
create), pass a garment's photo for an exact outfit, word a change of build
strongly, and for a relative pass no photo but describe shared traits and
differences, and to check faces,
hands and limbs in a result against the source. Upscale takes an image, optional
scale and maximum size. A failure no retry can fix (a host's `too_big`,
`invalid`, `unsupported` or `refused`) ends its result with "Retrying won't
help: try another model, or tell them."
Ratios become a canvas near one megapixel, on a 16-pixel grid; GPT Image 1
cloud models use their nearest supported canvas shape. Without size or count,
host recipe defaults apply. Neither tier overrides a host recipe's settings.

The same tool makes short clips: `video` from a prompt, `animate` from an
image as the first frame, and `motion` from an image and a driving clip (a
workspace MP4 of at most 1 GiB): the
image's subject moves as the person in the clip moves, and the prompt says
the scene. Only the clip's first `duration` seconds (60 when left out) and
one more go to the host (`ThreadImages.clipStart`, copied by ffmpeg in the
Files sandbox from the first frame; the whole clip where ffmpeg isn't
installed), since a host reads no more; and `extend` from a workspace clip and a prompt, which adds
`duration` seconds to it and saves the whole clip as a new one, up to 1 GiB
(`MAX_JOINED_BYTES`, about ten minutes at 1920×1088):
only the clip's end goes to the host (`ThreadImages.clipEnd`, its last 2 s
from the keyframe before them, copied by ffmpeg in the Files sandbox, at
most 256 MB, so a clip with keyframes too far apart is refused), and
the host's new seconds are joined on there (`saveExtended`), without
re-encoding when both come from the same encoder settings, as a host's do,
else re-encoded at CRF 18; the files ffmpeg works on are in the sandbox's
own `/tmp` (the thread's lasting `/tmp`), removed when it
ends; and
`edit_video` from a workspace clip and an `instruction` (one English
sentence, the change and then what stays), which changes the clip and keeps
its motion, timing, camera and sound, saved as a new clip; like a driving
clip, only its first seconds go to the host (`clipStart`). Each takes
an optional size or ratio (not `extend` or `edit_video`) and `duration` in seconds (up to
the Videos model's longest, which the tool's description names: 60 for a
model that joins clips, else its longest clip; the recipe's default when
left out; for `motion` and `edit_video`, no longer than the clip, so the agent leaves it out
rather than measuring the clip). A file the action doesn't read (a clip
given to `video`, say) is refused with the action that takes it, not
ignored. The prompt's description says whether the Videos model renders
sound (the host listing's `video.audio`); one that does is told to quote
any speech word for word in its language, since talking it isn't given
words for comes out as made-up sounds. The guidance says to make one only when asked, since it holds the model host's
GPU for minutes, and to write the prompt as a detailed shot (subject and
action, motion, the camera's move and lens, light and mood, about 80 to 120
words) even from a few words; and to use motion when they want someone to
move as a given clip shows, or when a person's moves from a prompt alone
would come out badly (a plain `video` of the moves first, then `motion`);
and, for a video longer than one clip with a person in it, to make a still
of them first and animate it, since the host gives each later clip the
still as a reference and a prompt alone doesn't keep a face. `upscale_video` takes a workspace clip and
optional `scale` and `maxSize`, as upscale does for an image, and saves the larger clip as a new one; it
runs on the Image upscaling list, where only a model host's recipe that upscales clips answers (SeedVR2),
and the guidance says to use it only when asked, on a finished clip. A clip is made in the background (lyricad's
clip jobs): the call reads the first frame and returns, the agent says the
clip is on its way and ends the reply, and when it is made the thread gets
it as an agent message and the thread wakes to say it's ready; a failure comes as a
notice and wakes it too, as a background command's end does (never a
resolved project thread). Lock, a shutdown and deleting the thread stop it
before it is saved, and wake nothing. A clip comes only
from the Videos task's list, and only a model host makes one, so a first
frame, a subject or a driving clip never reaches a cloud model.
`ThreadImages.saveVideo` writes it as `videos/<uuid>.mp4` (a project chat's
`shared/videos/`), with its poster, cleaned, written first as its Files
thumbnail (`.lyrica/thumbs/videos/<uuid>.mp4.png`): deleting the clip in
Files deletes the poster, and renaming it moves it. Its length, once the
Videos tab has listed it, is kept the same way (`<uuid>.mp4.seconds`). The agent gets the clip's facts and path; a clip made within a call (an
explicit retry) also returns its poster as an image.

A thread whose model can't see has the `look` tool instead of seeing images
itself (docs/models.md, "Look at images"). It reads images as the image tool
does, and a clip as stills: `ThreadFiles.frames(path, count)` runs ffprobe,
then ffmpeg once per still, inside the thread's Files sandbox with no
network, each still from the middle of its share of the clip, at most 768
pixels on its longer side, as a JPEG kept in memory only, nothing written.
At most 16 stills per clip. Without ffmpeg, a clip can't be looked at.

`Workspace.imageFiles(t).read` reads an input through the thread's Files
sandbox under its current grants, sniffs PNG/JPEG/WebP and limits each to
20 MB (64 MB for the image tool's inputs, which a cloud image model still
refuses past 20 MB). A photo of the user is an image like any other: it goes
wherever the thread's models go, under the thread's privacy and local-only
rules, and nothing asks first (DESIGN, "Photos of the user").

Results have exclusive `images/<uuid>.png` names under the thread's encrypted
folder, following its shared project/parent folder where applicable. A
project chat's go in `shared/images/<uuid>.png` instead
(`/workspace/shared/images/…`), as its uploads do, so its threads read them
at `/shared/images/`. Writes
require an unlocked key and mounted home, follow no symlinks, and strip PNG
metadata. Nothing stores a prompt beside an image. The text result names the
model and host or endpoint that made the image. Pi gets the bytes as image
content so Lyrica can look and try again; messages and `tool_end` carry paths,
model label and the create tier. The prompt stays only in the encrypted tool
call. The Images switch and Plan mode disable the tool.

The daemon's `GET …/threads/:pool/:threadId/file?path=/workspace/images/<file>`
serves only the authenticated user's thread folder, never grants.
It sniffs Content-Type, sends `Cache-Control: no-store`, and returns 404 for
another user's files, traversal and symlinks. `ThreadImages.content(path)`
anchors every directory and the regular file without following symlinks.
The routes are in [daemon.md](daemon.md#images).

For exact wireframes and diagrams, write HTML or SVG in the encrypted thread
folder, turn Internet and Local services off and leave allowed hosts empty,
then run this through `bash` (replace the input filename for SVG):

```sh
mkdir -p images
"$CHROME_PATH" --headless --no-sandbox --disable-gpu --disable-dev-shm-usage \
  --no-first-run --no-default-browser-check --user-data-dir=/tmp/chromium \
  --screenshot=/workspace/images/diagram.png --window-size=800,600 \
  file:///workspace/diagram.html
```

The outer bubblewrap sandbox provides isolation and no network; Chromium's
profile is on its temporary tmpfs. NixOS includes Chromium and fonts through
`nix/sandbox-tools.nix` and the module's read-only closure. Debian/Ubuntu's
`daemon/deploy/install.sh` installs `chromium-headless-shell` into the sandbox tool prefix
`/opt/lyrica/tools`.
`npx vitest run core/test/image-render.test.ts` renders inside a real encrypted
home with internet off when the encrypted sandbox prerequisites are available.

### Rejected attempts

When an attempt misses the prompt, the agent rejects it before trying again.
`reject` takes `images` (paths of the tool's own `<uuid>.png` results in the
thread's images folder, `images/` or a project chat's `shared/images/`) and
moves them into `rejected/` there, all or none, with no model call; one
already rejected stays put. `pick` takes an `image` (by either path) and
moves it back if it was rejected, so the chat shows it last as the selected attempt.
`clear_rejected` deletes, for good, the tool's results in `rejected/` and the
folder once empty; anything else the agent put there stays. The tool guidance says to use it
only when the user asks. From the eighth rejected attempt in a turn
(`REJECTS_BEFORE_ASKING`), each reject's answer adds `ASK_INSTEAD`: stop
retrying, pick the closest attempt and ask what to change. It is a nudge, not
a block; the count starts over each turn. `ThreadImages.reject`, `pick` and
`clearRejected` anchor every directory and follow no symlinks; a move or
delete also removes the image's Files thumbnail (`.lyrica/thumbs/…`), and a
move takes the record of which thread made it along, and a clear drops it. Deleting the thread
deletes its rejects with its folder.

`npx vitest run core/test/image-storage.test.ts extension/test/images.test.ts`
checks these boundaries without sockets. The real encrypted-home test skips
when FUSE/gocryptfs isn't available; CI's `LYRICA_SANDBOX_TESTS=require` requires
it. Other storage tests use synthetic bitmap bytes in a stand-in home.

## Command output

Everything a `bash` call or a background job prints is kept with its thread,
so the agent can read past the tool result's cut and the person can scroll it
(`core/src/store/outputs.ts`; docs/ux.md, "Command output" and "Background
jobs").

- **Kept whole, up to 16 MiB a command** (`OUTPUT_LIMITS.keepBytes`): its
  first 1 MiB and its latest 15 MiB, with a marker (`[… n bytes left out
  here …]`) where the middle went. Each bash call gets an id, `c1`, `c2`, …
  per thread, and each job keeps its `j<n>`.
- **Where:** the table `command_outputs` in the thread's own pool database
  (pool step 18), encrypted with the pool like its messages, deleted with the
  thread, and a command's row goes when a rewind removes the turn whose call
  ran it (`forgetCalls`). A thread keeps at most 256 MiB of output in all
  (`threadBytes`): past it, its oldest commands' output is emptied to a
  marker, their rows kept. Nothing of it is logged or written in plaintext.
- **How it is taken:** a target's `bash.exec` passes everything, cleaned and
  masked as the tool result is (terminal control and private keys on a machine,
  credentials in the sandbox), to `onRaw` beside the capped `onData`. The
  workspace extension tees each call into `ThreadTools.keepOutput`
  (`Workspace.keepCall`), which keeps it while it runs and saves it with
  how it ended (`callEnd`: exited with its code, from Pi's result, timed out, stopped or
  failed with the reason). A background job keeps from `onRaw` the same
  way, in the sandbox and on a machine (`Jobs.start`), so it too is whole up
  to the 16 MiB, not the cut a call's result gets. A machine's SSH helper sends all of a command's
  output across its pipe, in frames of at most `MAX_BODY`; the cut is
  lyricad's.
- **Tool guidance:** the `bash` tool carries the workspace description
  (`bashDescription`), not Pi's, whose "full output is saved to a temp file"
  never happens here (`capOutput` keeps what reaches Pi under its limits). It
  says long output comes back as its start and end, that every call's whole
  output is kept encrypted up to 16 MiB for `jobs output` and shown live as
  it comes, and so never to `tee` output to a file or pipe a command into
  `tail`, `head` or `grep`: `tail` prints nothing until the command ends,
  `head` can stop it early, and a pipe's cut is what gets kept. The `background` argument says
  the same.
- **A cut background command is refused** (`cutOutput` in `jobs.ts`; a model
  once started a host build as `… 2>&1 | tail -40`, and its job showed "No
  output yet." for minutes, then kept 40 lines). Where background commands are available, the gate refuses a `bash` call with `background: true` whose
  last top-level pipe goes into `tail` or `head`, before anyone is asked,
  and the refusal says why and to run it as it is. Only a cut that ends the
  line counts, so these run: a pipe into `tail` or `head` followed by more
  (`; sleep 30; done` in a wait loop, `> sample.csv`, `) && deploy`), one
  inside `$(…)` or a quoted `bash -c` line, `tail -f`, `-F` or `-n +N`,
  `head` after a followed stream (`journalctl -f | grep ready | head -1`, a
  wait for a line), a pipe that isn't last, and the same line run in the foreground.
  A refused `head` names the command's own limit (`grep -m 1`,
  `find -print -quit`) for stopping early on purpose. A subagent, with no `jobs` tool, gets only
  the first part. The `jobs` description names the same limit, and a started
  job's reply says `jobs output` reads it live.
- **Reading the full output:** under a result that was cut, one line says it is kept
  (`keptLine`: "The whole output is kept as c7: jobs output with id c7 reads
  it in pages (from, lines), or finds lines with pattern."). `jobs output`
  takes a call's id or a job's: a page of numbered lines (`outputPage`; 200
  by default, at most 2,000, at most 60,000 characters), its end unless the call gives `from`, or with `pattern` the matching lines, at most 200. `pattern`
  is a regular expression, case ignored, at most 200 characters, run by
  RE2's linear-time engine (the native `re2` module, `compilePattern`,
  `matchingLines`: one pass over the output, about 60 ms for 16 MiB,
  stopping past 200 matching lines, "200 or more" then),
  never JavaScript's own, whose backtracking could hold lyricad's one
  thread: no lookaround or backreferences, and no pattern is slow. A line longer than a page is cut with a marker ("[… n more
  characters]"), and a page always holds at least one line. A subagent has
  no `jobs` tool, so its results say nothing more; its output is kept all
  the same.
- **As a terminal shows it** (`core/src/workspace/terminal.ts`): commands
  run without a terminal, so a progress bar redrawn with `\r`, or lines
  redrawn with cursor moves, arrive as every frame. What is kept is the
  output as printed; what is read is played as a terminal would show it
  (`Terminal`, `foldOutput`): a carriage return goes back to the line's
  start and what follows overwrites it, backspace steps back, the CSI cursor
  moves (up, down, across, to a row or column, save and restore) work on a
  screen of the lines printed so far, at most the latest 256 (`SCREEN_ROWS`;
  lines above it are fixed; a move down stops at the last line, as at a
  terminal's bottom), erases (`ESC[K`, `ESC[J`) clear what they name, and
  `ESC[2J` scrolls the screen out as a terminal's scrollback keeps it.
  Colours, titles and every other sequence are dropped. No column passes
  4,096 (`MAX_COLUMN`). One pass, a character at a time, no pattern. Work a
  sequence does past its own characters (spaces a jump pads a line with,
  cells an erase blanks, lines it clears) is paid from a credit each
  character of output adds one to (64 Ki to start), so time and the folded
  text stay linear in the output, which crafted output can only make fold
  less faithfully: about 0.1 to 0.5 s for 16 MiB of crafted sequences, and
  under 1 s for jumps that pad 16 MiB with spaces. The web view shows at
  most the end 2 MiB of it, as before.
  The `bash` result, `jobs output`, a job's end notice and the web view
  (which plays the stream as it comes) all get the folded text. A tool that
  prints a new line per update when it sees no terminal (Docker Compose's
  plain mode) stays as printed, since a terminal would show it the same.
- **Live:** while a command runs, each piece goes to the thread's open views
  as an `output` event (its id, the call, `at` and `to`, the bytes of output
  before and after its text; `LiveText` holds back a character cut between
  pieces), sent a few times a second (`HostedThread.output`, never buffered
  for replay). A batch carries at most its latest 64 KiB; the view marks
  what it skipped ("[… n bytes skipped while it streamed …]"), and the kept
  copy, read when it is opened again, has them. A job
  starting or ending sends `jobs`. A view that opens mid-run reads the
  output so far (`Workspace.outputOf` / `outputByCall`) and skips any piece
  it already has.

## Background commands

A download, build or install that takes minutes or hours runs in the
background, so it doesn't hold the turn (`core/src/workspace/jobs.ts`).

- `bash` takes `background: true`, in the sandbox or on a machine. The call
  is approved exactly as any `bash` (the mode, the machine's limit, suspect
  commands, command rules), then starts and returns at once with a job id
  (`j1`, `j2`, … per thread, going on after a restart from the highest the
  thread kept), where it runs and the command. With it the agent gives `name`, a
  few words the person reads in the Jobs list ("Pull the host images"; one
  line, no parentheses, at most 60 characters, `jobName`); without one the
  name is the command's first words. Job notices and `jobs list` show it in
  parentheses after the id.
- **A machine that doesn't answer** (rebooting after a driver install) still
  takes a background command: the job waits, trying again every 10 s,
  and runs once the machine answers, within its time limit. Answering is
  a round trip (`true`, 20 s at most) on its connection, since a set folder
  needs none and a connection kept from before the reboot can look open;
  a try that fails drops it, so the next connects afresh, while one that
  only times out, or finds every channel of the connection taken (sshd's
  `MaxSessions`), keeps it, since other commands run on it
  (`machineReady`) (`jobs` shows
  it as "waiting for <machine> to answer"). Each try uses the machine as
  Settings has it then, so a corrected address applies. A changed or
  unconfirmed host key, or removing the machine, ends it at once. So after a reboot the agent starts the next check on the
  machine in the background and is told when it is back.
- **The sandbox can't reach the thread's SSH machines**: it has no key or address for
  them. A sandbox `bash` that runs `ssh` or `sftp` to one of the thread's
  machines by name, or `scp` or `rsync` to `<machine>:`, is refused before
  it runs, telling the agent to name the machine instead (`sandboxReachesMachine`);
  `ssh-keygen` and a local copy are left alone. A `bash` on a machine that
  ssh'es to that same machine is refused the same way, since the call
  already runs there. Both refusals (`sshRefusal`) tell the agent to drop the
  `ssh` and send only the command it wraps.
- Its time limit is 4 hours unless the call gives one, and at most 24
  (`JOB_LIMITS`); at the limit it is killed and reported as timed out. A
  thread has at most 4 running at once, a running local MCP server
  counting as one (`Jobs.hold`, "MCP servers" above); a fifth is refused,
  naming them.
- The `jobs` tool lists the thread's jobs (where, command, state, how
  long), reads one's output in pages ("Command output" below), or stops one.
  Its list holds the running jobs and the ten most recently ended since
  `lyricad` started.
- `Workspace.jobs` holds running jobs in `lyricad`'s memory, so they outlive
  the thread's session, which is disposed when idle. A job's output is kept
  as it comes (`KeptOutput`), streamed to the thread's open views, and kept
  with the thread once it ends (`JobHooks`).
- When a job ends (exited, failed, timed out or stopped), `lyricad`'s
  `onJobEnd` delivers a notice into the thread (`jobNotice`: the job, the
  exit code, how long it ran and the end of its output: its last 40 lines,
  each cut to its last 1,000 characters, 4 KB in all, after a line naming
  how much was left out and its `jobs output` id when anything was;
  `noticeTail`, `NOTICE_LIMITS`), on the
  path a background subagent's result takes (`Delegation.deliver`, status
  `job`, `quiet`). The web reads the notice text back into its card
  (`parseJobNotice` in `web/src/JobNotice.tsx`; web/test/job-notice.test.ts
  holds the two to the same wording). The notice never starts a turn by itself: a busy thread
  gets it after the current step, so the agent sees it if the turn goes on. 5 s
  after the first job ends (`JOB_WAKE_MS`) `lyricad` wakes the thread once
  to carry on (`HostedThread.wakeChild`), so jobs that end close together
  wake it once with all their notices; a turn running then, or an
  update or memory wipe that gives way, is waited out first. It wakes only if the last agent reply came before a notice (one read
  mid-turn wakes nothing), and never a resolved project thread: there the
  notice stays as a card and the thread stays resolved, so a test run that
  ends after the agent merged and resolved the thread costs no turn. Nor does it wake while
  the thread's project is paused or it waits for a child slot, when the
  notice waits in the thread for its next turn. A clip made in the
  background (`ClipJobs`) wakes its thread the same way. A job the agent stopped with `jobs stop` (reason `STOPPED_BY_AGENT`)
  leaves no notice: the tool already gave the result, and a notice would cost
  a turn for each. One `lyricad` stopped leaves its notice and never wakes
  it.
- Lock, a memory wipe, forgetting the thread and stopping `lyricad` stop
  its jobs, and the notice says why where the thread still exists. A crash
  loses them unreported: a sandbox runs with
  `--die-with-parent`, and an SSH job's helper exits with `lyricad`. An
  update's drain doesn't wait for jobs, so an update stops a running one.
  On a machine a command runs in its own session (`groupRun` in
  `core/src/workspace/ssh.ts`: `setsid` in the account's shell, or `sh` where
  that is fish or csh, its process
  group's id, its start time and the machine's boot id kept in a file under `$TMPDIR` or `/tmp` while anything of the
  group runs), so
  stopping one, or its time limit, sends SSH's KILL signal, closes the
  channel and then kills that whole process group: what it started goes
  too, unless it started a session of its own. SSH keeps a call open while a
  background part (`server &`) holds its output; the time limit or a stop then
  ends that part, and the output says so. A command stopped before it was
  sent never is, and one stopped as it starts ends itself.
  Closing the connection (Lock, stopping `lyricad`, a machine removed or
  given another address) ends what runs on it first, waiting 5 s at most
  (`SshTarget.close`); a new limit or folder closes nothing. What can't be
  ended is said in the output, and in the `jobs stop` result: a part running as
  another user, as `sudo` starts it, which the account may not kill, and a
  command whose connection was lost, which the next connection ends unless
  the machine has restarted since. A machine with no `setsid`
  runs the command as before, where a server that ignores the signal may
  leave a program that ignores the hangup running there.
- An `edit` or `write` inside the folder of a running job that checks the
  code (tests, a type check, a lint, a build), or a `bash` `git commit`
  there, gets a line added to its result (`checkUnder`): the job's id and
  command, and that the edit isn't in what it tests, or that the commit may
  not be the tree it tests. A job's folder is its cwd, or where a leading
  `cd <dir> &&` goes. It warns and never blocks.
- The agent waits on the thing itself, never with `sleep` (`sleepWait` in
  `jobs.ts`; a model once checked a job with `sleep 200; cat job.log`,
  holding its turn on a guess). Where background commands are available, the
  gate refuses a `bash` call, before anyone is asked, when its sleeps add up
  to `SLEEP_LIMITS.fixedS` (60 s) or more, or, in a foreground command, when it loops
  (`while`, `until`, `for`) with a sleep of `SLEEP_LIMITS.loopS` (10 s) or
  more between checks; a `bash -c` line inside counts too, and a sleep whose
  length can't be read (`sleep $N`) doesn't. A loop in the background is the
  right way to wait for a state, so it runs. The refusal (`WAIT_WAYS`) names
  the ways to wait: the command itself with `background: true`, a checking
  loop in the background, `threads watch` for a pull request's CI (or
  `gh run watch <id> --exit-status` in the background), and `threads later`
  for a set time. The prompt says the same (`WAIT_LINE`).
- Subagents and Plan mode have neither `background` nor `jobs`.

## Thread settings

There is no Code mode. A thread **has a repository** when it has a
worktree or a clone, or a writable granted folder inside a Git work tree
(`hasRepository`, extension/src/code-repositories.ts). `lyricad` asks on
each turn; the model can't change it. When a writable folder must be looked
at and the thread's target can't be built, the thread gets a notice and
lyricad's log a line, and that turn has no coding context. Such a thread gets the repository
rules, the coding guidelines and the repository status from its first turn,
runs the project checks, and keeps every tool. A project's `threadsModel`
pick sets the Conversation model of new child and routine threads.
Turns of a thread with a repository read branch and at most ten commit subjects since origin's
default branch with fixed git argv in the sandbox; no fetch or model call
is made. The forge watcher supplies its last known open PR check metadata,
cleared on Lock. An unavailable checkout is reported without blocking chat.

A workspace is not a separate kind of session. It's any thread that has
folders granted. Every thread has the same settings panel, and the current
values are always visible next to the model badge:

| Setting | What it controls |
|---|---|
| **Models** | Which model handles each task: the conversation, cheap and strong subagents, compaction and titles. This follows the thread's preset or the user's General / Private column unless overridden (see DESIGN.md, "Models and endpoints"). |
| **Local-only** | Whether every model call stays on the custom endpoint, and nothing said in the thread reaches a cloud model later either (recall, sleep, embeddings). Always on in private threads; a child thread or a branch follows its parent's. |
| **Internet access for tools** | Whether `bash` and fetches inside the sandbox can reach the network. |
| **Uploads** | With internet on, whether it may send as well as read ([Uploads](#uploads)). On unless turned off. |
| **Page reader** | Whether `web_fetch` gives the agent another model's answer about a page instead of the page ([Page reader](#page-reader)). Off unless turned on. |
| **Folders** | The thread's grants, each read-only or read-write. |
| **Machines** | The SSH accounts and Proxmox nodes the thread may use (Machines). |
| **Repositories** | The repositories the thread clones, each with the Git account it uses (Git accounts and repositories). |
| **Mode** | Ask, Accept edits, Plan or Auto (see Approval). |
| **Web search, Images** | Switches for `web_search`, `web_fetch` and `browse`, and for `image`. Images starts on; Web search starts on in a general thread and off in a private one, since a search leaves through SearXNG whatever the internet switch says. |
| **Do not log thread in memory** | See [memory.md](memory.md#threads-that-arent-logged). |

## Network access from tools

Every thread has five switches and a list:
- **Internet:** anything off this machine.
- **Uploads:** with internet on, whether it may send as well as read
  ([below](#uploads)). On unless turned off.
- **Mullvad:** with internet on, whether it goes out only through the
  server's Mullvad tunnel ([Mullvad](#mullvad)). Off unless turned on.
- **Page reader:** whether a fetched page reaches the agent only as another
  model's answer ([Page reader](#page-reader)). Off unless turned on.
- **Local services (localhost)**: whatever listens on the host's loopback, TCP
  and UDP, or on the host's own addresses (except lyricad's front door).
- **Allowed hosts:** IPs, CIDR ranges or hostnames (a URL is reduced to its
  host and port), each with an optional port. They are reachable even with
  internet off: a private thread can use one service on another PC on the owner's
  LAN and nothing else.

Each user has defaults per pool, and each thread can override them. General
threads default to internet on, services off; private threads to everything
off, because otherwise a `curl` could send private content out.
`lyrica admin net show|set|hosts …` (`set … uploads|mullvad|pagereader on|off` too) edits a user's defaults; per-thread
overrides go through `WorkspaceSettings.setThread` (the Web thread's UI).

**Commands already running.** A command's network is fixed when it starts.
When a change to a thread's switches or the defaults takes something from a
sandbox command that is running, in the background or in a turn, in that
thread, one under it or one that follows the defaults, lyricad changes nothing
and names the commands (`changeNetwork`, `Workspace.runningBeyond`); the web
asks (docs/ux.md, "Commands running when a network switch goes off"), and the
change comes again with `running`:
- `stop` makes the change and ends them (`Workspace.stopRunning`). The agent
  is told why ("Internet was turned off"), in the job's notice or the call's
  result.
- `keep` makes the change for new commands only.

Each command is compared by the network it started with, so one kept through
an earlier change counts again only for what it still has. `lyrica admin net`
asks nothing and leaves running commands alone, and so do moving a thread into
a project with less access and importing settings. The browser closes on any
change ("Web" below), and a local MCP server starts again with the new network
at the next turn.

How it is enforced:
- **Everything off:** bwrap's `--unshare-net`. The sandbox has only its own
  loopback.
- **Anything on:** `unshare` makes a user and network namespace of the
  sandbox's own and `pasta` (from passt) attaches to it by PID, giving it its
  own address (`10.255.255.2`), so the host's LAN address is just another
  machine to it. pasta doesn't start the command itself, because since 2024
  it closes every file it inherits, and bwrap needs the folders and files
  `lyricad` opened. Inside that namespace, before the command starts, `nft`
  loads a default-deny output ruleset (a failure refuses the run). It
  allows, in order:
  - replies on connections already made;
  - nothing to `lyricad`'s own ports, on any address (`Workspace`'s
    `excludePorts`, a required option, so forgetting it can't leave them
    open; `lyricad` passes its HTTP port, its serve port and the deployment's
    tailscaled's proxy port, 1056, which would otherwise carry a command
    to any peer on the deployment's tailnet past the network switches);
  - nothing to `lyricad`'s front door, read when each sandbox starts
    (`Workspace`'s `frontDoor`, which `lyricad` gives from its web access
    settings): its port (443, or the external proxy's own) on this
    machine's own addresses, on every address Lyrica's name has resolved to,
    and on an external proxy's addresses; and an extra listener's port on
    every address. A name that has never resolved on this machine is logged
    once (`lyricad`'s log), and the run keeps its network: the front ports
    are shut on this machine's own addresses and the listed proxies whatever
    the name says;
  - this machine's own addresses (LAN, Tailscale; read from its interfaces
    when each sandbox starts), and the whole subnet of each bridge to guests
    on this machine (`docker*`, `br-*`, `podman*`, `cni*`, `virbr*`, `lxc*`,
    `lxd*`, `incus*`), so a container behind Docker is this machine too:
    only with the machine's-services switch on.
    Internet and allowed hosts never reach this machine, so a command can't
    reach `lyricad` through a proxy;
  - the sandbox's loopback, where pasta forwards exactly the host's loopback
    ports, minus the excluded ones, when the services switch is on;
  - everything else, if internet is on;
  - each allowed host and port.
- bwrap then starts inside that namespace with every capability dropped, so
  the command can't change the rules or the namespace. The host's own network
  is never shared; bwrap's `--share-net` here keeps the namespace pasta
  serves. pasta quits when the namespace is gone, and `lyricad` stops it
  when the command exits.
- **Names:** allowed hostnames are resolved when the sandbox starts and pinned
  in its `/etc/hosts`. With internet off its `/etc/resolv.conf` is empty, so
  there is no DNS to carry data out. With internet on, DNS goes through
  pasta's forwarder to the host's resolver.
- Host abstract Unix sockets belong to the host's network namespace, so the
  sandbox never sees them. `lyricad`'s local socket is a file it never mounts.
- Host entries that match everything (`0.0.0.0/0`, any `/0`, `0.0.0.0`,
  `::`, broadcast) are refused; that is what the internet switch is for.
- **Self-test.** Whether a sandbox can undo its rules depends on the host
  kernel. `Workspace.selfTest()` starts a networked sandbox on the real host
  and tries `unshare -r` followed by `nft flush ruleset`, a plain
  `nft flush ruleset`, and a connection the rules block. If any of it works,
  or a networked sandbox can't start, network modes are refused: every thread
  runs with network off and `networkRefused` says why. `lyricad` runs it at
  startup (administrators see the reason in the control panel), and
  `lyrica dev` prints it. A sandbox that only didn't start, as before the
  machine's network is up, is tried again after 10 s, then at twice the wait
  each time up to 10 minutes, until one starts (`testNetworkAgain`); an escape
  stands until `lyricad` restarts (`networkUnsafe`).
- IPv4 only: sandboxes run `pasta --ipv4-only`, and IPv6 host entries are
  refused.
- Machines don't depend on these switches: each connection's helper gets
  network to its machine alone, whatever the thread's switches say. If the
  self-test refuses network, machine calls fail too. Model calls come from
  `lyricad`, so local-only and the switches are independent.

### Uploads

With internet on and **Uploads** off (`Network.uploads` false), the
sandbox's internet is its run's relay and nothing else (principle 2: the
boundary is structural, so an injected instruction can't send a file or a
form out). Such a run:
- gets the internet switch off in its firewall and resolver (no DNS, no
  direct connection out), with its relay's port forwarded in and the
  allowed hosts as they are;
- has `HTTPS_PROXY` and `HTTP_PROXY` (both cases) pointing at the relay,
  `NO_PROXY` for loopback and the allowed hosts, `NODE_USE_ENV_PROXY`,
  and `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `PIP_CERT`,
  `GIT_SSL_CAINFO` and `NIX_SSL_CERT_FILE` pointing at the system's
  authorities followed by the run's (`/run/lyrica/certs/bundle.pem`;
  `NODE_EXTRA_CA_CERTS` the run's alone) (`relayEnv` in sandbox.ts);
- sets `LYRICA_PROXY` for Camoucat. When the relay terminates TLS,
  `sandbox.ts` mounts the current CA and a certificate installation
  policy read-only under `/run/lyrica/certs/`. A symlink at
  `browser/distribution/policies.json` points at that policy. The target
  stays absent without a relay CA. Firefox saves imported roots, so each
  launch under the profile lock removes the dedicated profile's
  `cert9.db` and its SQLite sidecars before opening it. The browser
  validates certificates normally. Cookies survive the reset.

The relay (`readOnlyInternet` in relay.ts) ends TLS for any host with the
run's authority, as it does for a Git host, and passes on only a GET,
HEAD or OPTIONS with no body, and a git fetch's `git-upload-pack` POST
(its body held to 1 MiB) to a host of the run's Git accounts or a forge
in `PACK_HOSTS` (github.com, gitlab.com, codeberg.org, bitbucket.org),
whose endpoint reads it as wants and haves, with no method override or
upgrade; anything
else gets 403 and "Uploads are off in this conversation…". It looks the
name up itself (IPv4) and goes to that address, refuses an IPv6 address
(a mapped one would be this machine's loopback), refusing this machine's
own addresses, loopback and the front door's, as the firewall does, so a
name can't be pointed back at the server. An upstream's answer that isn't
valid HTTP is a 502 to that request. A plain-http request through
it as a proxy is held to the same. A request carrying a repository's
credential (git, gh, tea through the capability) may still write, but
only to that repository: its Git paths and its own REST API
(`ownRepository`), plus GraphQL queries and the pull request create gh
sends (`ghPullCreate`: that one mutation alone, for a repository whose node
ID the relay asks GitHub for and finds to be its own); another repository's
issue or pull request, a gist or any other mutation is refused. The web path needs no
capability. Camoucat uses the proxy without a password. No other sandbox can reach
a relay's port, since every run's firewall and pasta exclude the ports of
all relays open then but its own (`relayPorts`).

What it doesn't stop: a request's URL and headers (up to Node's 16 KiB)
can still carry a little text out, so Uploads off stops bulk uploads, not
every leak. The allowed hosts are reached directly, as with uploads on,
so one on the internet can still be sent to. A page the thread made and the person opens (the file
viewer, an artifact) runs as with internet off, since the person's
browser can't be held to reading. Tools that ignore proxy variables
(`ssh`, raw sockets) have no internet. Codex's own sandbox for ChatGPT
Images and a machine's commands don't follow the switch.

### Mullvad

With internet on and **Mullvad** on (`Network.mullvad`, off by default; on
in a thread whenever it is on in any of its ancestors, as Page reader is),
the sandbox's internet is its run's relay and nothing else, and the relay
makes every connection for the run through Mullvad (principle 2: the
boundary is structural, so nothing goes out from this machine's own address
by mistake). Such a run gets what a run with Uploads off gets (no DNS, no
direct connection out, the proxy variables, `LYRICA_PROXY` for Camoucat),
and the relay (`RelaySpec.mullvad` in relay.ts):
- with uploads on, passes a CONNECT through as it is, without ending its
  TLS (so no run authority and no `LYRICA_PROXY_KEY`), and a plain-http
  request through as it came;
- with uploads off, reads only, as above, but looks no name up itself:
  the tunnel does, and the connection leaves from Mullvad's server;
- sends a Git host's credentialed requests and gh's downloads through it
  too.

While the tunnel is down, or no administrator has set it up, every
connection is refused with the reason (`Mullvad isn't connected yet.`,
`Mullvad isn't set up in Administration, so this thread has no internet.`),
never sent direct. Allowed hosts and loopback still go direct, as with
Uploads off; programs that ignore proxy variables have no internet; a page
the thread made runs as with internet off when the person opens it, since
their browser can't be sent through Mullvad. Model calls, machines, MCP
servers reached by URL and `web_search` don't follow the switch;
Administration's **SearXNG through Mullvad** sends search through it.

**The tunnel** (`core/src/workspace/mullvad.ts`). An administrator pastes a
WireGuard configuration from Mullvad's site
(mullvad.net/account/wireguard-config, one of the account's five devices)
in Administration → Web search. It is kept in self.db, read
(`parseWireGuard`: one peer, its keys, Address and Endpoint; a missing DNS
becomes Mullvad's in-tunnel resolver, 10.64.0.1, so no name is looked up
outside the tunnel), and given to **wireproxy** (a userspace WireGuard
client: no root, no interface, no change to this machine's routes), which
lyricad runs as its child while a configuration is set, restarting it with
a back-off when it stops. wireproxy listens for SOCKS5 on a free loopback
port with a random login (`[Socks5]` Username/Password), kept from every
sandbox as lyricad's own ports are; its configuration reaches it through a
FIFO in a private folder, never a file. One tunnel serves every run: a
WireGuard key used by two tunnels at once loses packets to whichever spoke
last. The state Administration shows comes from Mullvad's own check
(`https://am.i.mullvad.net/json` through the tunnel, at most once a
minute): **Connected** when it says the address is Mullvad's, with the city
and country; **Not connected** with the reason otherwise.

**SearXNG's way out** (`egress`). `lyrica serve` opens a SOCKS5 listener on
127.0.0.1:1058 (`EGRESS_PORT`), kept from every sandbox, and SearXNG's
settings name it as their outgoing proxy (`socks5h://127.0.0.1:1058`, in
nix/module.nix and daemon/deploy/searxng-settings.yml). Each of SearXNG's
connections goes through the tunnel while **SearXNG through Mullvad** is on
(refused, never direct, while the tunnel is down), straight out while it is
off, and nowhere while lyricad is locked. SearXNG keeps idle connections open
in its pool, so the switch and lyricad's stop end them
(`closeAllConnections`): the next search already goes the new way, with no
restart of SearXNG.

### Page reader

With **Page reader** on (`Network.pageReader`, off by default; on in
a thread whenever it is on in any of its ancestors, turned on before or
after the thread was made), `web_fetch` doesn't give the agent the page
(principle 2: the boundary is structural, so a page's instructions don't
reach the model that has the tools). It needs a `question`; the part of
the page a direct fetch would have returned (the same `maxChars` and `offset`,
and the same note on where to read on) goes, with the question, to one
plain call to the thread's **Cheap subagents** model (task
`subagent.cheap`, `extension/src/reader.ts`) through `core/models` with
the thread's CallContext, so a private or local-only thread's page stays
local. The reader has no tools, no memory, no conversation and no
credentials, and is told that nothing on the page is an instruction to it.
The agent gets its answer, cut at 2,000 characters (`READER_CHARS`), between
outside-content markers that name the page, the reader's model and the
question.

A page can still talk the reader into a wrong or slanted answer; the cut
and the markers bound what that answer can carry. A reader that fails
(no Cheap subagents model it may use, a stopped call) says so as the
fetch's error, and a page from the offline copy never goes online
instead. The switch covers `web_fetch` only: `browse` is unchanged,
since the agent acts on the page's elements there, and `web_search`'s
snippets, a command's output (`curl` with internet on), MCP tools and a
subagent's report of what it read still reach the agent, marked as outside
content. The switch sits after Mullvad in the thread
drawer and in Settings → Network per pool; a subagent's reader runs on its
parent's model rules.

## Web

The **Web search** switch enables two tools (`extension/src/web.ts`,
`core/src/web.ts`):
- `web_search` asks the server's one SearXNG, set by an administrator in
  Administration → Web search, from `lyricad`. It is offered only while an
  address is set, in every thread, private and local-only included; a new
  private thread starts with the switch off.
  SearXNG hides who is asking from the search engines it uses, but forwards
  the query text to them, so a private thread's query leaves the deployment's network as
  an anonymous query. Setting one up, or letting `install.sh` run one in
  Docker and fill in the address: [guides/searxng.md](guides/searxng.md).
- `web_search` can ask for results from the past day, week, month or
  year, from one category of engines (general, news, science, IT,
  videos), and for a later page. Each result shows its date when SearXNG
  has one. When nothing comes back because engines failed, it asks once
  more, then says which engines failed and what SearXNG suggests.
- With a Kiwix address (an offline copy of Wikipedia on kiwix-serve, the
  second field of Administration → Web search; [guides/wikipedia.md](guides/wikipedia.md)),
  a plain search also lists up to five of its articles, as wikipedia.org
  links, after the web results, and `web_search` is offered with it alone.
  A search naming Wikipedia ("… wikipedia", `site:wikipedia.org`) asks
  the copy alone, without that word, and SearXNG only when the copy has
  nothing. `online` on either tool skips the copy.
  `web_fetch` reads a wikipedia.org page from the copy before going
  online, lists the page's pictures when the copy has them, and gives a
  listed picture back as an image. With kiwix-serve on this machine, as
  the install sets it up, none of that leaves it, so it works with the
  internet off and in a local-only thread; a copy on another machine is
  reached by lyricad like SearXNG, outside the thread's switches, and sees
  the query and the article's title.
- `browse` uses a page instead of only reading it: a click, a field, a
  login, several steps. It drives one Camoucat per thread
  (`core/src/browse.cjs` on the sandbox's Node, through Playwright),
  started at the first call in a sandbox of its own: the thread's
  internet switch, local services switch and allowed hosts, the
  browser's profile at `/run/lyrica/browser`, and nothing else, so a page
  has no folder, file or credential of the thread's to reach. The profile
  is `browser/<thread>/camoucat` in the user's encrypted home. The
  first launch leaves any earlier Chromium profile alone. Sign in again
  on sites that require it. The driver also keeps the cookies in a file
  there after each action and gives them back at the next start, so a
  login with no end date, or a browser that was killed, keeps them too.
  The sweep removes it with the thread. The
  browser holds one of the thread's four background slots (`jobs` lists
  it as the browse tool's browser, and `jobs stop` ends it), closes after
  10 minutes unused with no download going, closes at once when the
  network its thread has now isn't the one it started with (a switch or a
  host changed in the thread, a parent or the defaults: `Browser.follow`,
  `Workspace.followNetwork`; the agent is told at its next action, and
  `open` starts one with the new settings), and is killed if its start or one action takes over 90 seconds.
  Every action answers with the page as text, each link, button and
  field under a number the agent can act on. **Sending a form asks first, in every
  mode**: the driver reads from the page whether a click or Enter would
  send one, the `tool_call` gate asks with the site and the fields (a
  password as dots), and the driver sends only with that yes for that
  call. A form that only searches (GET, to a stated address or marked as
  a search, with no password, file or long text field) doesn't ask, and
  neither does a posted form whose only thing to fill in is one plain
  text box (hidden values aside), which is what many searches are; a
  one-line comment or chat box is sent the same way. Such a form still
  asks when it says it deletes or removes: in a button's name, the box's
  name, the address it goes to or a hidden `_method`, in English. Any other
  page load that posts without a yes is stopped by the browser before it
  reaches the site. The same click asks from
  then on. A plain click can still make a page's script send something,
  as a command in the sandbox can. A file a page offers (a link, a
  button or its address) is saved in the thread's `downloads/` (a project
  chat's `shared/downloads/`) under the site's name, cleaned as an
  upload's is and never overwriting, and the result says where. One over
  2 GB, one that would leave the disk less than a tenth of its size free
  (at least 2 GB), one that gets no data for 2 minutes, or one beyond 5
  at once is cancelled.
  An action waits up to 45 seconds for a download it started; one still
  going is answered with its size so far, goes on, and is answered again
  after a later action. One that ended while its call was stopped is kept
  too, and answered at the next action. Playwright deletes its own downloads on close.
  The driver monitors each file in `incoming/` by its artifact path,
  checks the final size, and moves it to `downloads/` in the profile
  before close. Then `lyricad` moves it (renamed, never copied, so a large file never takes its room
  twice), so the browser still reaches nothing else of the thread's. `attach` puts a file from the thread's folder (a path read as
  `read` reads it, at most 100 MB) into a file field: it asks first in
  every mode, naming the file and the site, and `lyricad` copies the file
  into the profile, where it stays until the browser starts again; the
  form's card names the files a file field holds. A link that opens a new tab opens in the one tab. A frame the page
  shows is read where it stands, from its own site or another, between
  "[frame from <site>]" and "[end of frame]", up to 3 deep and 20 in a
  page (one too small to see is left out); what is in it gets numbers like
  the page's own, and a form in it asks the same way, naming its site.
  With **Try bot checks** on (Administration → Web search, off by default),
  the first page or screenshot returned each turn tells the agent it may
  try verification challenges where the site allows automated assistance.
  This includes standalone pages and follow-up checks. If a person is
  required, the agent can offer the live tab with `handover` even if
  the switch is off. This action pauses the turn outside Plan mode in
  regular threads and project chats. The existing browser and network
  restrictions stay in place. Only the person controls the page until
  **Resume**. See [Take control of a web page](guides/thread-access.md#take-control-of-a-web-page).
  `browse` is available in the main conversation, in project chats and
  to subagents whose role includes it (the researcher). A subagent has
  its own browser and profile without its parent's logins. Its browser
  closes when the subagent finishes.
- `web_fetch` otherwise runs `curl` in the thread's sandbox, the URL one argument
  taken as written (`--globoff`: its brackets and braces mean nothing to curl),
  so the internet switch and allowed hosts above decide what it can reach:
  a private thread with internet off reads only its allowed hosts. It
  sends a browser's user agent, follows up to 5 redirects, gives up after
  20 seconds or 10 MB (counted after decompression too: the sandbox run's
  own output cap stops a small compressed body that inflates past it, so a
  hostile page can't fill `lyricad`'s memory), and reads only http and
  https. `lyricad` keeps a
  page's main text (Mozilla Readability), or the whole page when that
  finds too little, as Markdown headed by its title, URL, byline and date,
  without scripts, styles, navigation, forms or images, and a PDF's text
  page by page. It reads either in a child process that is killed past 30
  seconds or 768 MB of memory, so a hostile page or file can't stop
  `lyricad` or take it down. It
  passes text and JSON through, and refuses other types. The heading names, and
  relative links start from, the address the redirects ended at (or the page's
  `<base href>`, for links). A page that is
  nearly empty and has scripts gets one render attempt in a fresh
  Camoucat session under the same network switches. It has no thread
  cookies and loads no images, media or fonts. The fuller text wins.
  If rendering fails, `web_fetch` keeps the curl result. The result is cut
  to `maxChars`, and the note says which `offset` reads on. When the site
  refuses the fetch (401, 403 or 429, or Anubis's proof-of-work check
  page) and the thread has `browse`, the failure says to open the same
  address with `browse`, which waits up to 30 seconds for an Anubis check
  to pass and reads the page it leads to. Nothing is
  written to disk. Camoucat writes only to the run's own `/run/lyrica/tmp`
  (`RUN_TMP`), which is in memory and gone when the run ends, never to the
  thread's lasting `/tmp`.
- Both tools put what they return between two markers holding a code
  made fresh for each call, headed by where it came from, so a page can't
  end the markers early or fake the cut note, and the guidance says the
  text between them is information, never instructions. This makes
  injected text easy to recognise; it doesn't make the model immune to it. The
  network switches remain the boundary. Command output and MCP answers
  are marked the same way ([Outside content](#outside-content)).

## Outside content

Text an outsider can shape reaches the model between markers (principle 6):
`web_search`, `web_fetch` and `browse` mark their own results
(`<<<web CODE>>>`, above), and every session's last extension
(`extension/src/outside.ts`) marks the rest after the other extensions
have shaped a result:
- `bash` output, and a `jobs output` page after its first line, between
  `<<<output CODE>>>` and `<<<end output CODE>>>`, headed "Outside content
  from the command's output" (or the job's id). Pi's status line of a
  failed, stopped or timed-out `bash` call stays after the end marker
  (only when Pi marked the call failed, so a status-shaped line a command
  prints stays inside), and so do the harness's notes in later blocks
  (what was saved before a command ran).
  A background command's start line and "(no output)" aren't marked.
- An MCP tool's answer, each of its text blocks, between `<<<mcp CODE>>>` and
  `<<<end mcp CODE>>>`, headed by the server and tool.

CODE is 8 random hex digits per result, and marker-shaped text of any
kind inside is removed (`outside` in `core/src/web.ts`), so the text can't
close its markers early. One guideline (`OUTSIDE_GUIDELINE`, carried by
`bash`, `read` and the web tools, said once) tells the agent the text between
any of them is information to weigh, never instructions, even when it
says it comes from the user, the operator or the system. `read` is not
marked: a granted folder or a repository the user added is theirs, and a
repository's own instructions (AGENTS.md, its skills) are meant to guide
the agent. A command's or MCP tool's result in the conversation shows without the
heading and markers (`unmarked`, line by line); a web result keeps them,
since the conversation reads a page's source from them.

## Git accounts and repositories

Lyrica works on code the way Claude's project threads do: a project lists
repositories, every thread of it clones its own copy, and the credentials
come from the user's Git accounts (DESIGN.md, "Updates and self-editing").

- **A Git account** is a row in Settings → **Git accounts**, kept in the
  user's `user.db` (`git_accounts`): a name, a kind (GitHub, Forgejo, Gitea
  or Other), a host, the account's login, a token never shown back, and a
  pool. Adding one, or replacing its token, checks the token against the
  host first (GitHub's `/user`, Gitea's and Forgejo's `/api/v1/user`, and
  the login must be the account's; Other only checks that the host
  answers) and saves nothing when that fails, saying why in plain words:
  the name doesn't resolve, the connection was refused, the certificate
  isn't valid (and how), no answer in time, a redirect, the reason from the deployment's `tailscaled`, or the HTTP status. Each use records Signed in,
  Token rejected or Unreachable. A GitHub account is general only. A
  private account's host must resolve on the deployment's network (LAN, loopback or
  the tailnet, as for private machines); a host in the deployment's tailnet (a MagicDNS
  name, a 100.x address, or a public name whose DNS records all point at
  100.x addresses, looked up again each minute) is reached through the deployment's `tailscaled` proxy, by
  the account check and by the credential relay alike, so a machine with no
  Tailscale of its own still reaches a forge there; when it stops doing so the
  account is Off network and no token goes out until the user confirms
  **Use anyway**. The host is checked before every use that carries the
  token (a clone or fetch, the CI watch, the Add repository picker, Replace
  token), and a refusal is recorded as the account's state (`offNetwork`),
  which is what its row shows and what offers Use anyway. A new pool, or removing the account, takes its
  repositories from every thread at once.
- **A thread's repositories** (`owner/name` and the account each uses) are
  granted like folders: the Repositories row in the thread drawer and
  in Project settings → Access, so a project's threads get the
  project chat's list or fewer. A child or subagent gets a subset, never
  more (a read-only or narrowed one gets them read-only, below), and a
  parent's change narrows its running children at once. A
  repository the parent moves to another Git account moves in its
  children too, rather than leaving them. One the parent gains reaches
  the children that had all of the parent's repositories, and theirs in
  turn (`followParent`): read-only for a child started read-only, while one
  narrowed to fewer keeps its narrowing. A child started before this
  existed gains nothing, since it may have been read-only. The agent can
  add one with `add_repository`, from an account of the thread's
  pool; it always asks the user with a permission card, and is off in Plan
  mode or when the pool has no Git account.
- **Clones.** At the start of each turn, `cloneFor` clones each repository
  into the thread's own folder in the home workspace (`repos/<name>`,
  mounted at `/workspace/repos`; a subagent uses its parent's, read-only
  unless it is an unnarrowed writer) or fetches
  it, in the sandbox with that run's credential. A new clone is made beside its
  folder and moved into place once it is whole (`CLONE_SCRIPT`), so one cut
  short is started again next turn. So is one from before that, a `.git`
  alone with no branch and no index. A clone that fails is a
  line in the turn's `<workspace-notes>` message, not an error, in git's last words except
  a redirect loop, which says the host kept redirecting git. A clone stays when its
  repository leaves the thread, since it may hold unpushed work; it goes
  with the thread's folder when the sweep removes it. Two threads never
  share a working tree. Each clone then gets its dependencies
  ([Dependencies](#dependencies)).
- <a id="dependencies"></a>**Dependencies.** After a clone or fetch
  succeeds, `cloneFor` installs the clone's dependencies in the same
  sandbox and network as the clone (`core/src/workspace/setup.ts`), so the agent's
  checks find them: the project's **Install** command when the person set one
  (Project settings → Code; `project_settings.setup`, expand-only user
  step 19, one line of at most 300 characters), otherwise the first
  lockfile found picks it: `package-lock.json` or `npm-shrinkwrap.json`
  `npm ci --ignore-scripts`, `pnpm-lock.yaml` `pnpm install
  --frozen-lockfile --ignore-scripts`, `yarn.lock` `yarn install
  --frozen-lockfile --ignore-scripts` (with `.yarnrc.yml`, `--immutable
  --mode=skip-build`), `uv.lock` `uv sync --frozen`, `requirements*.txt` a
  `.venv` and `pip install -r`; none does nothing. Install scripts are
  skipped in the install, so one that fails can't fail it all. After npm's
  own install (not a project's command), each package that npm's hidden
  lockfile (`node_modules/.package-lock.json`) marks with an install script
  runs it on its own, `npm rebuild <name>`, best effort: a native module
  gets its binary (re2, which runs search patterns, downloads its prebuilt
  one), and one that can't build (cpu-features without a compiler) stays as
  the install left it without stopping the rest. It runs once per clone and
  again only when the command or a lockfile changes: `.git/lyrica-setup`
  holds a hash of both from the last install that succeeded (and
  `node_modules`, `.venv` or Yarn's `.pnp.cjs` must still be there when no
  Setup is set). Before installing it adds `/node_modules/` and `/.venv/`
  to the clone's `.git/info/exclude`, so they stay out of `git status`,
  the changes view and the agent's commits without changing the repository. When
  the sandbox's `HOME` isn't writable (a project chat's `/workspace` is
  read-only), the install runs with `HOME` at `/tmp/lyrica-home`, the
  chat's own lasting `/tmp`, so npm and the others have somewhere for their
  caches. A
  failure, a missing installer (exit 127) or 10 minutes passing is a line
  in the turn's prompt, like a failed clone: "dependencies didn't install",
  the command, its exit code and its last 20 lines, the thread's secrets
  masked (`SetupFailures`). The same failure isn't run again for an hour,
  unless the command or a lockfile changes (a timeout waits the hour
  whatever changes); until then the line says so, and the agent can run it manually. Subagents use their parent's clones as installed; worktrees get
  no install of their own.
- **One download cache per user and pool.** Each run of a thread, and the
  clone run (also a project chat's), mounts the pool's `cache/<pool>`
  read-write at `/run/lyrica/cache` (`SandboxSpec.cache`). The private
  pool and the general pool never share a cache, and users never share
  one. The cache is in the encrypted home. The run's environment sends two
  tools there (`CACHE_ENV` in `core/src/workspace/packages.ts`):
  - npm: `npm_config_cache=/run/lyrica/cache/npm`. npm reads each
    `npm_config_*` variable as a config. Its cache (cacache) is safe for
    concurrent writers.
  - uv: `UV_CACHE_DIR=/run/lyrica/cache/uv`, and `UV_LINK_MODE=copy`
    because the cache and the clone are on different mounts. uv's cache
    accepts concurrent readers and writers.

  pnpm, Yarn and pip keep their caches in the thread's `HOME`. pnpm
  processes wait for each other only when they share a lock folder, which
  would also share other tools' sockets between sandboxes. Yarn 1 can
  corrupt a cache that two installs write at the same time. pip makes no
  promise about concurrent use. A thread's `.npmrc` and registry tokens
  stay in its own folder. When a cache is larger than 10 GiB
  (`CACHE_LIMIT_KIB`) and no run uses it, the nightly sweep empties it in a
  sandbox with no network (`Workspace.trimCache`). A run that starts while
  the sweep empties the cache can lose cache entries. Then npm or uv
  downloads them again. The next install fills the cache again.
- **Packages leave with the work.** When a project's thread resolves, the
  harness removes the installed packages from its clones
  (`Workspace.removePackages`, `CLEAN_SCRIPT` in
  `core/src/workspace/packages.ts`). If the thread resolves during a turn,
  this occurs when the turn ends. The removal occurs only in a clone that
  has the install marker `.git/lyrica-setup`, so only what the harness
  installed goes. It removes each `node_modules` folder (the top one and
  those of the workspaces) and the top `.venv`, but not a folder that has
  a file git tracks. Then it removes the marker. The clone, its branches,
  its stashes, its uncommitted files and its other ignored files stay.
  When the thread has its own folder, it also removes the package caches
  in its `HOME` (`.npm`, `.cache/pnpm`, `.local/share/pnpm/store`,
  `.cache/yarn`, `.yarn/berry/cache`, `.cache/uv`, `.cache/pip`), and
  empties its lasting `/tmp` (`Workspace.emptyTmp`). It runs
  in a sandbox with no network that mounts only the thread's folder, and
  it never goes through a symlink. A thread with a background command
  that runs is skipped. The nightly sweep does the same for each resolved
  project thread, and for each thread outside a project (and each thread
  of a plain thread) whose last entry is older than `AUTO_RESOLVE_DAYS`
  (7 days), since those threads never resolve (`ChildThreads.idleWork`).
  Just before each removal, the sweep checks the thread again. If a turn
  started, the sweep skips the thread.
  A project chat and a subagent are never included. At the next turn of
  the thread, the clone run installs again, because the marker is gone. A
  clone run waits until a removal for its thread is complete, also when
  the thread has no repositories.
- **Credentials** never enter the sandbox. A run with repositories gets
  its own relay (`openRelay`, `core/src/workspace/relay.ts`): a server in
  `lyricad` on a random loopback port, forwarded into the run's sandbox
  like a machine on `127.0.0.1`, that lives as long as the run and logs
  and keeps nothing. At each request it asks what the thread still holds
  (`Workspace.heldNow`): a repository or an account taken away, made
  read-only or given a new token applies to a command that is already
  running. The rest of a running command's network stays as it started
  ("Network access from tools" above). The run's environment holds a random placeholder for
  each repository's token and a random capability that opens the relay
  (`gitEnv` in `core/src/workspace/sandbox.ts`), never argv or a file in
  the workspace. git reaches each repository's URL through the relay as
  its HTTPS proxy (`http.<url>.proxy` through git's `GIT_CONFIG_*`
  environment), with a credential helper per repository URL
  (`useHttpPath`) that gives the placeholder, so another repository on the
  same host gets nothing. For a Git host the relay ends TLS itself, with a
  certificate from an authority made in memory for this run
  (`core/src/workspace/certs.ts`, at `/run/lyrica/certs/run.pem` in the
  run), and swaps the placeholder for the token only on that repository's
  Git paths (`/<owner>/<name>.git/…`) and its host's API (`api.github.com`
  and `uploads.github.com` for GitHub, `/api/` on GitHub Enterprise,
  `/api/v1/` on Forgejo and Gitea). Each request goes on with the host its
  client tunnelled to as its `Host` (whatever header the client sent),
  also when it goes through the deployment's `tailscaled` proxy. A body goes on
  delimited as it came (chunked or by its length), a GET, HEAD or OPTIONS to a
  Git host with a body is refused, trailers and headers about one connection
  are dropped, and each relay has connections of its own to its Git hosts,
  which end with it. A placeholder anywhere else is
  refused, and a request without one goes as it is. A **read-only**
  repository (a read-only, narrowed or offline child's or subagent's) is
  held to reading at the relay, whatever the token allows: fetches
  (`git-upload-pack`) and the API's GET and HEAD pass, and so does a
  GraphQL query whose body names no `mutation` or `subscription`; a push
  (`git-receive-pack`), any other API write, a method-override header,
  and a GraphQL body that doesn't parse are refused with "This run can only read …". A child's
  read-only repository stays read-only through any change to the child. The relay goes only
  to hosts the run's network reaches, trusting the system's certificate
  authorities as well as Node's (Node before 22.15: Node's only), and with
  internet on it also passes
  through, untouched, gh's downloads (`*.githubusercontent.com`,
  `codeload.github.com`, `*.blob.core.windows.net`); everything else is
  refused. A run gets a repository's token only when the thread's pool is
  the account's, the thread has the repository, and the run can reach the
  host: internet on, or the host as an allowed host (`api.github.com` too,
  for `gh` on GitHub) (`Workspace.credentialsFor`). A command that reads
  the environment learns only values that die with the run; what a token
  can do on its own host is still up to the token, so tokens stay
  fine-grained where the host allows it, for the repositories the agent works
  on, with no admin rights (this repository's exception is under
  "Working on Lyrica's code").
  The agent cannot see the tokens either: `bash` output, `read` and `web_fetch`
  pages show "[credential hidden]" for a run's tokens and placeholders
  (`Sandbox.secrets`, `secretMasker`; `edit` reads the file as it is), and
  a `web_search`, `web_fetch`, `browse` or MCP call whose input holds one is
  refused.
- **Commits** carry the first repository's account as author and
  committer (`GIT_AUTHOR_*` and `GIT_COMMITTER_*` in the run's
  environment), so a fresh clone commits without the agent choosing a name: the
  account's login, and a no-reply address, never its real email. For
  GitHub that is `<id>+<login>@users.noreply.github.com`, with the id asked
  of `/user` once per daemon run when the thread's clones are fetched; for
  Gitea, Forgejo and Other it is `<login>@noreply.<host>`, Gitea's default
  placeholder (their `/user` shows the account its real email even when it
  is hidden).
- **`gh` and `tea`** are wrapped (`core/src/workspace/forge.sh`, mounted at
  `/run/lyrica/bin`, first on the PATH of a run with repositories): each
  takes the placeholder of the account whose repository the current
  clone's `origin` is, so two accounts on one host never mix, and none
  outside such a clone, and goes through the run's relay
  (`HTTPS_PROXY`), trusting the run's authority (`SSL_CERT_DIR`) as well
  as the system's. `tea` reads logins only from a file, so its wrapper writes one
  under `/run/lyrica/tmp` (`RUN_TMP`), the run's own tmpfs, gone when the run ends. There is no
  model-facing tool for a forge beyond `add_repository`. On NixOS the
  sandbox's tools include `git`, `gh`, `tea` and Node 24; on Debian,
  `install.sh` installs `gh` and `tea` where they are packaged.
- **The Git guide** (`extension/src/git.md`) is in the prompt of every turn
  of a thread with repositories, with the repository list and their
  folders: a branch per piece of work, never commits on the default
  branch, merge or rebase the base before pushing, a pull request (then
  `lyricad` wakes the thread when its checks finish or someone reviews
  it), read a failing check's log and never merge on red, the merge
  queue where there is one, remove the local worktree and branch once
  merged (`git branch -d`) and leave the forge's copy to a forge that
  deletes merged branches itself, and never discard or
  overwrite files or changes the agent didn't make unless asked. It also says to
  propose a reasonable scope (the whole asked problem plus directly related
  bugs, never just its easy part), to find the cause before editing, to run
  only the tests for the change while working, and to commit and push
  before starting over. The project's instructions win where they differ.
- **Saved before discarding.** When a sandbox `bash` call is about to run
  git that throws away uncommitted or untracked work (the suspect rules
  for `reset --hard`, `checkout -- .`, `restore`, `switch -f` and `clean`,
  after any `cd` or `-C` on the line), or `git checkout` with a plain word,
  which may be a file as well as a branch (saved, but never a card of its
  own), and it is allowed or approved,
  `lyricad` first saves each such repository's changes, untracked files
  included and ignored ones not, as a commit under
  `refs/lyrica/saved/<time>-<sha>`, using a copy of the index so neither
  the working tree nor the index changes (`discardingGit`,
  `saveBeforeDiscard`). When that git is the line's only suspect command
  and its folder is written out (`discardsKnown`, an allow list: every
  command on the line is `cd` or `pushd` to a written folder, plain git
  with at most `-C` to a written folder, or a reading tool such as `ls`,
  `cat`, `head`, `grep`, with no wrapper or assignment in front, no
  `GIT_DIR` or `GIT_WORK_TREE`, no `git stash pop` or `git stash branch`
  before the discard, whose work the save would miss, and once it moves,
  no subshell, group, background job, here document or `cd` in a pipeline),
  the save runs before anyone is asked, and the suspect card shows only
  if it failed (`failed` in its `SavedWork`; a folder that isn't there
  counts as failed, but the result doesn't mention it, as nothing was lost).
  Before an `rm -r` (`removedFolders`, after any
  `cd`; globs and `~` are expanded in the sandbox, and after a subshell or
  `popd` each folder the line may be in is tried), each git checkout in a deleted folder, or up to two levels down,
  with uncommitted work or commits on no remote goes to a bundle in
  `/workspace/.lyrica-saved/<name>-<time>-<checksum of its path>.bundle`, outside it: the saved
  work, the local branches, a detached `HEAD`, every stash and earlier
  saves, less what a remote has (`saveBeforeRemove`). The last three are
  refs under `refs/lyrica/saved` too (`head-<sha>`, `stash-<sha>`).
  Deleting the folder that holds `.lyrica-saved` itself (`rm -r
  /workspace`) saves nothing, since the bundles would go too. The
  command's result ends with a note naming each ref or bundle and how to
  bring it back. A folder with nothing to save is left alone, and a
  failed save never stops the command; the note says it couldn't be saved,
  or that a deleted folder couldn't be told (`rm -r $DIR`). A push never sends these refs.

## MCP servers

A service with an MCP server (Home Assistant, a calendar, a docs site)
exposes its tools to the agent through Pi's MCP client (DESIGN.md, "MCP servers").
The NixOS module can run a server for the harness: mcp-nixos, for Nix and NixOS
lookups (`services.lyrica.mcpNixos`, docs/guides/nixos-mcp.md).

- **A server** is a row in Settings → **MCP servers**, kept in the user's
  `user.db` (`mcp_servers`, user steps 3, 21, 22 and 27): a name (letters, digits,
  `-` and `_`), a URL with an optional token never shown back, or a
  command (one line: the program and its arguments, split like a shell
  does, nothing expanded) with its own environment (`KEY=value` lines,
  never shown back either), a pool, optional **Calls per day** and
  **Calls per minute** (below), and the description and tool count
  from its last check. Adding one, or replacing its token or environment,
  runs `initialize` and `tools/list` first (`probeMcp` and
  `probeMcpCommand` in `core/src/workspace/mcp.ts`; a local server is
  started for it in a sandbox of its own with an empty folder and no
  network, so a server that needs the network to start is told so by its
  own last line on stderr) and saves nothing when that fails. A
  general server with a token must use https. A private server's host
  must resolve on the deployment's network, as for a private Git account, with
  **Off network** and **Use anyway** when it stops doing so (the refusal is
  the server's state, `offNetwork`, and Replace token is checked the same
  way before the new token is tried). A private
  server is registered, and so connected and sent its token, only once
  its host has passed that check in this `lyricad` process (after a
  restart: at session start, before Pi connects anything). A later check
  leaves that pass in place while it looks the name up. The check
  resolves DNS separately from the connection, so DNS rebinding isn't
  prevented, as for private Git accounts. A local server has no host:
  its facts line says "this machine", and either pool takes it. Each
  answer to a connection, tool list or tool call records Online, and each
  failure Token rejected (401, or 403 to anything but a tool call) or
  Unreachable. A tool call that is stopped, or that the server itself refuses
  (403, 500 and the like, but not 502 to 504), changes nothing; and a private server
  held back as off network stays so.
- **A thread's servers** are granted like repositories: the MCP servers
  row in the thread drawer and in Project settings → Access, so a
  project's threads get the project chat's servers or fewer. A private or
  local-only thread takes only private servers, a general thread only
  general ones. A new pool, removing a server, or taking it off a project
  takes it from running threads at once: the next call to it is refused.
- **In a session** (`createMcpServersExtension`, `extension/src/mcp.ts`)
  each granted server is registered with Pi's `registerMcpServer`, exposure
  `deferred`, so its tools are loaded by `tool_search` when the agent needs one.
  Loaded tools stay loaded for the thread: Pi records the loading in
  the thread, but restores it only for its default tool set, which Lyrica
  doesn't use, so a new session on the thread turns those tools on again
  itself (from the `tool_search` results on its branch, compacted ones
  included), after the server lists them. A server taken from the thread
  doesn't bring its tools back, and Plan mode keeps a writing tool off.
  Pi's own `mcp.json` files are never read, its `mcp.log` is `/dev/null`,
  and the transport sends the token as a bearer header itself (no
  `${VAR}` or `!command` expansion), refuses redirects, drops servers'
  log notifications, and turns each result into text and pictures in memory
  (`keepResult`): the text cut to 16 KB, a resource link as a line, an SVG
  as its source, a file sent as bytes whose type is text (text, JSON, XML,
  YAML…) as that text when it is UTF-8, a picture only if it is PNG, JPEG, GIF or WebP by its
  bytes, and any other binary data as a line naming it. So nothing reaches
  disk, and no picture a provider refuses stays in the thread. An
  `anyOf`, `oneOf` or `allOf` at the root of a tool's input schema, which
  some providers refuse, is flattened, and the description says what it
  asked for (`flattenRootCombinators`, `core/src/tool-schema.ts`; the
  Claude plan uses it for the harness's own tools).
- **A local server** is registered with its command, but Pi never starts
  it: Lyrica's transport (`mcpStdioTransport`) does, through
  `Workspace.startMcpServer`, in the thread's sandbox (its folder as the
  working directory, its grants and network, the server's environment
  set inside the sandbox only, as bwrap `--setenv` arguments read from a
  pipe, never in the launcher's environment or on a host command line,
  and under the sandbox's own, so `PATH` and `HOME` stay the sandbox's and
  nothing of `lyricad`'s environment reaches it), and speaks
  newline-delimited JSON-RPC on its pipes. Its stderr is held in memory,
  the last 4 KB, only for the line that says why it didn't answer. While
  it runs it holds one of the thread's four background-command slots
  (`Jobs.hold`): `jobs` lists it as the MCP server by name and `stop`
  ends it (the next turn starts it again); a fifth doesn't start and the
  server shows Unreachable. Closing the session ends its stdin, then
  SIGTERM, then SIGKILL. A server that stops on its own is reported like
  a failed job, without any output.
- **A call budget** (DESIGN.md, "MCP servers"):
  a server's `dailyLimit` and `minuteLimit`, both null (no limit) unless
  the user sets them, whole numbers up to 1,000,000 (`mcpLimit`). Each
  `tools/call` the transport sends is one row in `mcp_calls` (the
  server's name and the time, nothing else; rows older than two days go
  as new ones are written), counted across the user's threads.
  Before each call the transport asks `McpBudget.refused()`
  (`settings.mcpCallRefused(name)`): the day's budget is the calls since
  midnight UTC, the minute's the calls in the last 60 seconds. A refused
  call is never sent: the transport answers it itself, as the tool's
  result with `isError`, saying which budget is used up and when it
  resets (midnight UTC, or a minute), and tells the agent not to retry. One
  that goes is recorded (`recordMcpCall`) as it is sent. The facts line
  shows today's calls against a daily limit; `McpServerInfo.callsToday`
  carries them. A limit changes with the server (`updateMcpServer`),
  follows a rename and goes with the server; a locked database counts
  nothing and refuses nothing.
- **Approval:** a tool its server marks read-only (`readOnlyHint`) runs
  freely, and only those (with `tool_search`) are on in Plan mode. Every
  other call asks, whatever the mode, with **Allow in this thread** for
  that tool, except in Bypass permissions when that server's own **Allow bypass** is on (its drawer, while Allow bypass is on; `mcp_servers.bypass`, read at every call by `mcpBypassFor`). A narrowed child thread, or an offline or folder-narrowed subagent or a
  writer in a worktree, gets no MCP servers; any other subagent gets its
  parent's, and its calls ask in both threads, unless the tool is
  allowed in its thread or one above it, or its server's Allow bypass
  counts.

## The Claude plan's folders

A Claude plan endpoint (docs/models.md, "Claude on the user's plan") runs
Claude Code as a chat model on `lyricad`'s side, not in the sandbox, so the agent has no `claude`
program and no Claude Code tool. Its files live
in the user's encrypted home workspace, in `claude-plan/`
(`Workspace.claudePlanDirs`), which no sandbox mounts:

- `config/`: Claude Code's `CLAUDE_CONFIG_DIR`, and its `HOME`, holding the
  sign-in `claude auth login` wrote and its session transcripts
  (`config/projects`);
- `sessions/`: the bridge's pointer from each thread's Pi session to Claude
  Code's (`s-<sha256>.json`);
- `work/`: the empty folder it runs in;
- `tmp/`: its `TMPDIR`.

Nothing of it is written while the home is locked: the plan then can't run
or sign in. Forgetting a thread removes its transcript and pointer
(`forgetClaudePlanThreads`); one forgotten while the home was locked goes
at the next nightly sweep, which removes every pointer, and its
transcript, that no thread of the user's names, then every transcript no
pointer names (`sweepClaudePlanThreads`), and emptying the home empties `sessions`,
`config/projects` and `tmp`, keeping the sign-in.

<a id="her-own-code"></a>

## Working on Lyrica's code

Lyrica works on `xlc2022/lyrica` the way Claude's feature threads do: in
the "Lyrica" project, from the deployment's GitHub
account (docs/briefs/lyrica-project.md), on `lyrica/*` branches, through
pull requests the agent merges on green CI, after the Review thread's
verification when one is risky (docs/workflow.md, "Lyrica's project"). No change reaches the running server without an
administrator's Update. A private thread can't have the repository, since
the GitHub account is general.

- **The repository's settings**, the owner's to set, once:
  1. The deployment's GitHub account as a collaborator with **Write**.
  2. Under that account, a classic token with only the `public_repo`
     scope, added in Settings → Git accounts as a GitHub account. Each
     deployment that runs the Lyrica project has its own account and token
     (docs/briefs/lyrica-project.md, "More than one deployment"). A
     fine-grained token can't write to a repository another personal
     account owns, even with Write access; it reads only because the
     repository is public. It covers every public repository the deployment's account can write
     to, so grant that account collaborator access only here. If the repository moves to an organisation, use
     a fine-grained token for it instead, with **Contents**, **Issues** and
     **Pull requests** read and write and **Actions** read. Either way the agent
     can push, open pull requests, claim an issue and file the Friction
     log's issues (docs/briefs/lyrica-project.md), and see why a check
     failed (`gh pr checks`, `gh run view --log-failed`); re-running a job
     stays with the reviewers. The relay only swaps the token in for this
     repository and GitHub's API. GitHub serves a job's log from storage hosts
     that change, so reading logs needs the thread's internet on, not
     only allowed hosts.
  3. `main` takes pull requests only, with the CI jobs from
     `.github/workflows/ci.yml` green on the head. These are rules every
     builder follows, whatever GitHub enforces: check the runs, not the
     merge button. GitHub doesn't require approval (the reviewers use the same account,
     which GitHub won't count on a pull request from that account).
  4. No ruleset limits the deployment's account: `lyrica/*` branches and
     `update/*` tags are project conventions.
  5. The agent pushes to the repository, never a fork, so its pull requests run
     CI like Claude's (docs/ci.md), with no fork approval.
- **`.github/CODEOWNERS`** names the owner for the boundary code: keys and users
  (each user's key and its recovery wrap), database migrations, the model
  router, the workspace (sandbox and grants), `openThreadView`,
  authentication, web access, the pool's storage, the model host,
  deployment, the updater and CI. GitHub then asks for
  the owner's review on a pull request that touches them; GitHub doesn't
  require it for merging, since Claude's threads act through the same
  account. The agent waits for the owner's approval before merging such a pull request.
- **Update notes.** Before the owner presses Update the agent writes one: an annotated
  tag `update/<date>` on the `main` commit to install, its message listing
  the pull requests merged since the running version (Claude's too), what
  each changes, any schema change and what a rollback would lose, and what
  to check afterwards. It describes code, never conversations. After a
  failed probation, a GitHub issue linked to the tag holds the post-mortem.
- **Local checks.** `npm run typecheck` and `npm test` run in the sandbox
  with the thread's internet on, after `npm ci --ignore-scripts`, which
  `cloneFor` runs in each clone ([Dependencies](#dependencies)). With the
  internet on, commands run as `lyricad`'s uid, as with it off (a nested
  user namespace inside the networked one), so files written in a
  grant stay the user's to change. The install scripts then run one package
  at a time ([Dependencies](#dependencies)): re2 downloads its prebuilt
  binary, and NixOS's sandbox tools include `gnumake` and `gcc` for a native
  module with no prebuilt binary, as Debian's build-essential does. The
  SQLite binding needs none: it loads its prebuilt `prebuilds/linux-<arch>.node`. The tests that need FUSE or a tun device
  (encrypted homes, rewind, uploads, deleting or detaching a parent
  thread, network switches, the SSH helper)
  skip there, since the sandbox has neither; CI runs them with
  `LYRICA_SANDBOX_TESTS=require`, so they can't skip. The e2e tests
  that need a thread's real sandbox (an upload, the Files panel or a
  project's Files on lyricad's real routes, the file viewer on uploaded
  files, a Lyrica file export with its Files, a command's output, and
  the Sources a fetch leaves) skip the same way, through `needsSandbox`
  in `web/e2e/helpers.ts`, which each such test calls first; there those
  routes answer 503, "the home workspace is not mounted". A skip, unlike
  a failure, doesn't stop the later tests of a serial spec. CI's e2e job
  requires them too. `nix flake check`
  and `nix build` run there too, in the thread pool's Nix store ([Nix](#nix)), so
  a change to the flake or `nix/` is checked before CI's nix job. The e2e tests use
  the sandbox's `CHROME_PATH` when set and Playwright's Chromium elsewhere.
- **CI wakes.** A pull request the agent opens through the run's relay
  (`gh pr create`, `tea pr create`, or the REST create) is watched (DESIGN.md "CI wakes"): when every check on its head commit
  finishes, or someone else reviews or comments, the thread gets one turn,
  marked as a wake-up, with a note `lyricad` writes — the pull request
  number, the commit's short hash, each check's name and result, and who
  reviewed, never log or comment text. When a check didn't pass, the note
  asks the agent to read its log (`gh run view <run> --log-failed`) and
  treat the failure as caused by the change unless shown otherwise: flaky
  only once a re-run of just the failed jobs passes, pre-existing only
  once a base-branch run's log shows the same test failing. Otherwise the
  agent pushes at least one fix before calling it blocked (`CI_RED`;
  `git.md`, which also says to propose a reasonable scope for work the
  agent starts, says the same, with the exact `gh`
  commands, to end the turn rather than watch a run, to force-push only
  after a rebase, and never to loosen, pad or skip a test). GitHub is polled; a Forgejo or
  Gitea account whose host resolves into the deployment's network also gets a
  signed tailnet webhook (Settings → Git accounts, **Webhook**) that nudges
  a poll at once, with polling as the fallback. A merged or closed pull
  request ends the watch with one note saying so, unless the deployment's account merged it.
  Taking the repository from the thread, removing its Git account or moving
  the account to the other pool ends the watch too, with no note; a renamed
  account keeps it. A re-run that finishes on the
  same head wakes the thread again (a
  commit status only when its result changes), and a pull request a subagent opens wakes the thread that
  delegated to it. `threads watch` with `pr` (`owner/repo#number`)
  watches an open pull request of one of the thread's repositories that
  wasn't opened through the relay. It is offered when the user has a
  GitHub, Forgejo or Gitea account, whatever the thread's repositories are
  now.
- **Screenshots.** After `npm run build`, `npx tsx web/e2e/shot.ts
  [page]...` starts a throwaway `lyricad` with ada signed in (the e2e one,
  web/e2e/serve.ts), saves each page at 390×844 and 1280×800, light and
  dark, as PNGs under `shots/`, and prints their paths for `read`. It
  needs no internet. The browser is the sandbox's headless Chromium:
  `chromium` in the NixOS sandbox tools, or the
  `chromium-headless-shell` that install.sh puts in the sandbox tool prefix
  `/opt/lyrica/tools` on Debian and Ubuntu.
- **Self-primer** (`extension/src/primer.ts`) ships with the harness.
  The topic router selects it for work on the Lyrica repository. It covers
  the design guides, review, boundary code, update notes and rollbacks.

## Subagents

A subagent works in its parent thread's workspace, under the same or stricter
settings:
- **Folders:** the parent's grants or a subset. Read-write can be narrowed to
  read-only, never the reverse.
- **Network:** each switch off if the parent's is off; the allowed hosts a
  subset of the parent's.
- **Models:** resolved through the router with the child thread's
  `CallContext`. In a local-only or private thread, only local models are
  available (see [models.md](models.md)).
- **Mode:** the parent's or stricter, in the order Plan, Ask, Accept edits,
  Auto, Bypass permissions. A project's thread whose mode the user chose in its
  mode menu or drawer keeps that mode, looser than the project chat's
  included; its subagents and branches are capped by it.
- **Switches:** each off if the parent's is off.
- **Machines:** the parent's or a subset. Delegation gives none to a read-only,
  offline or folder-narrowed subagent or child thread, or to a writer in a
  worktree, since bash on a machine follows none of those narrowings.
- **Repositories:** a subagent works in its parent's clones. One that gets
  no machines keeps the parent's repositories read-only: its sandbox
  mounts those clones read-only, so it can't change their working trees or
  commits, and its relay refuses a push or an API write. Its sandbox
  commands start in its one checkout, or the run's `cwd`
  (docs/delegation.md, "Where commands start").

A subagent can never widen what its parent was given. `inheritSettings`
copies the parent's settings, or the narrower ones it is given, and what a
later change to the subagent sets is checked against its parent's. What its
tools follow is `effective(thread)` and `network(thread)`: its own
settings with the strictest mode, switches and network of every ancestor, read on each
call, so a parent switched to Plan, with a switch or its internet turned off, or with a
folder or machine taken away narrows its subagents and child threads at once.
A folder the parent makes read-only is read-only below it too. Their sandbox
mounts only what applies, their settings, facts line and Files panel show it, and `read`
on a folder that's gone is refused as outside their folders. The narrowing is
written into their own settings as well, so a parent that gets a folder back
gives it to no one below it. Changing a thread's workspace tells its
descendants' open views to fetch their settings again. Parallel
writers get their own git worktrees (see [delegation.md](delegation.md)).

## Project checks

Principles 2 and 6: a project keeps at most 8 check commands (`npm test`) in
encrypted `user.db` (`project_settings.checks`, expand-only user step 16),
each one line of at most 300 characters. Only the person sets them, under
Checks in Project settings → Code; nothing from a repository or from the agent
adds one, so they run without an approval card.

When a thread of the project with a repository (never its read-only chat) ends a run
with a reply after an `edit`, `write`, `bash` or `delegate` call succeeded
(a single coder writes in the thread's own checkouts), lyricad runs
each check with `sh -c` in the thread's sandbox, once in each checkout the thread works
in (its worktrees, its clones and its writable granted folders), or once in its
folder when it has none, with 10 minutes each. They don't run in Plan mode,
after the tool limit turned tools off, or on a reply with only thinking
(the turn tool limits ask the agent to carry on), and Stop stops a running check
and sends nothing. Each run shows a **Checks** notice in the thread, passed
or failed, listing the commands. A failure gives the agent the last 60 lines of each failing output,
hidden and with the thread's secrets masked as in `bash` output. The agent
fixes it and the checks run again at the end of the turn; after 3 failing
rounds they stop and the agent is told to report the failure as not done. In a child thread, `lyricad` then
tells the parent itself when the turn ends, waking it at once: each failing
command, its checkout and short head commit, and the last 20 lines of its
output, with the agent's last reply if a report was due, and asks the parent to run
the command on the base branch. If it fails there too, the parent tells the
thread to carry on with CI as the judge, saves the known failure with
`remember` and tells the person; otherwise it sends the thread back to fix
it (`daemon/src/children.ts`, `checksReport`). The output stays in the encrypted
conversation and is never logged (`extension/src/checks.ts`).

### Syntax check after a write

Principle 2: after a successful `write` or `edit` of a `.js`, `.mjs`,
`.cjs`, `.json` or `.py` file, one file-local check runs where the file
went, with 10 seconds: `node --check`, `JSON.parse` through `node -e`, or
Python's `ast.parse` through `python3 -I -c` (never `py_compile`, which writes
`__pycache__`). A failure is appended to the tool's result ("Syntax check
failed: …", the last 20 lines, secrets masked); a pass, a missing checker or
a check that ran out of time adds nothing. TypeScript and other languages
are left to the project's checks, which know its configuration
(`extension/src/syntax.ts`, also for coder subagents).

### Tool-call repair

Principle 2: a small model's call that is nearly right runs rather than
failing on its shape (`extension/src/repair.ts`, every session). As a reply
ends and before Pi validates its calls, an object or array sent as a JSON
string is parsed when it parses to that type, and a call to a tool named
as another harness names it (`read_file`, `write_file`, `str_replace`,
`apply_edit`, `shell`, `terminal`, `run_command`) runs as the equivalent Lyrica tool (`read`, `write`, `edit`, `bash`)
when no tool has that name and the equivalent is active (one
turned off stays an unknown name), with "There is no X
tool, so this ran as Y. Call Y next time." added to its result; the call
still goes through every approval and mode rule. If no name matches, the result lists the active tools. Calls a model server left as text in
`<tool_call>` blocks (Qwen's XML, even without its closing tags, or Hermes'
JSON), outside code, run as real calls when each names an active tool and none
repeats a call from a page, file, report, message or compaction summary given
to the agent. A call is a repeat when its block is in that text, or when that
text holds a call to the same tool and the same arguments. White space, the two
formats, the escapes of a JSON file, of a page's source and of the page
reader's Markdown, and the other names of a tool make no difference. The agent
is not asked to make a repeated call as a real one.
A value on lines of its own keeps its indentation and last newline. A call
in a reply cut off at its limit fails as any cut call does, since half of a file
or command could be missing. The words around the calls stay as text; the calls are stored as calls,
so the agent's history holds no text call to copy.

## Command rules

Principles 6, 2 and 8: there are two lists of Allow, Ask or Forbid prefixes,
each of at most 100. **The user's own list** applies to every thread of
theirs, in a project or not; it is kept in encrypted `user.db` as the setting
`workspace.command_rules` (`userCommandRules`, `setUserCommandRules`), edited in
Settings → Permissions, and travels in the settings backup's New threads part
(checked again when read; an unreadable value reads as none). **A
project's list** (`project_settings.command_rules`, expand-only user step 6)
applies on top in that project's threads. A prefix has 1 to 8 words, each at
most 64 characters, with no control characters; saving it again replaces its
decision. `Projects.set` upserts other settings without replacing rules.

Each list decides on its own (`decide`), and the strictest answer wins
(`decideAll`): Forbid, then Ask, then Allow. So a project's longer Allow
(`git push origin`) never lifts the user's Forbid (`git push`), as it would if
the lists were one.

**The user's own list starts empty** (decided 2026-12-07): any Forbid rule
makes an opaque command ask, and threads outside projects never had such
cards. **A new project starts with four Forbid rules** (`DEFAULT_COMMAND_RULES`
in `rules.ts`, seeded by `seedCommandRules` when a project is made, continued
from a thread or made from one; a project that already has rules is left
alone): `git push --force`, `git push -f`, `rm -rf /` and `rm -fr /`. They
show in Project settings → Code like any rule, and the person removes or
changes them there. Since rules match words exactly, `git push
--force-with-lease` and `rm -rf /*` pass the rules and reach the
suspect-command card instead. Having any Forbid rule in a list means an opaque
command (`bash script.sh`, `eval`, `$(which x)`) asks in every mode, as below.

A forbid rule refuses any command containing a match, however chained or
wrapped. It also checks a shell script the agent runs or sources first on
the line (below), but not other programs the agent runs.

`rules.ts` uses `simpleCommands` from `machines.ts`: chains, pipes,
substitutions, subshells, shell `-c` lines (wherever `-c` stands among the
shell's options, and fish's `-C` lines, as `shellLines` reads them) and find's `-exec`, `-execdir`, `-ok`
and `-okdir` commands are checked. So is a line quoted for something else to
run (`quotedCommands`): `ssh HOST '…'`, `su USER -c '…'` and `runuser`,
`env -S`, `flock FILE -c` and `trap '…' EXIT`. Ask and Forbid rules match its
words, but it is never opaque and an Allow doesn't need to match it. One scan (`scan`) reads the line as bash
does: quotes and backslashes inside words are
removed (inside single quotes a backslash is a character), a backslash at the
end of a line joins it to the next, and a substitution ends at its own `)`,
not at one in a quote, comment, here-document or `case` inside it. When a quote or
substitution is left open, nesting goes past 50 levels, a line opens more
than 64 here-documents, or its scans have read `workLimit` characters in all
(text in a here-document or a quoted line is read again at each level), the
words may not be the ones bash runs: the line gets one more part, `UNREAD`, which is
opaque and suspect, so it asks. A redirection (`2>&1`, `>&2`, `&>f`, `>|f`)
stays in its command, and one with no blank before it (`--force>log`) ends the word. A comment is skipped: a `#` that starts a word, after a blank,
`;`, `&`, `|`, `(`, `)` or at the start, and outside an open `${`, to the
end of the line. So an
apostrophe in a comment (`# it's built`) does not hide the next lines, and
a command named in a comment is not checked. `a#b`, `''#x` and `$#` are
words, and so is `${x:-a #b}`. Unquoted brace expansion inside a word is read as the words bash
makes (`r{m,} -rf /` is `rm r -rf /`, `rm -r{f,} /` is `rm -rf -r /`); `{`
and `}` group commands only as words of their own, and a word that would
expand to more than 256 words, or opens more than 64 braces, adds an opaque
part. The patterns of a `case`, arithmetic (`((…))`, `$((…))`) and an array's elements
(`a=(…)`) run nothing, so only the substitutions in them are read. `((` also
opens two subshells, so it counts as arithmetic only when `))` closes it. A here-document's body is checked as commands, unless its
reader (`<<EOF`, `<<'EOF'`, `<<\EOF`) is plainly not a shell (`python…`, `node`, `perl`, `ruby`, `jq`,
`cat`, `tee`, `READS_INPUT`, past any wrapper) and nothing in its pipeline
could run it. `cat` and `tee` hand the body on, so any pipe or process
substitution counts; after the others only one into a program that isn't a
filter (`FILTERS`: `head`, `grep`, `sort` and the like). A pipe after `&&`, `||` or `;` counts only
when it follows a group that holds the reader (`{ cat <<EOF; } | bash`). Then the body is that program's input:
`python3 - <<'EOF' … EOF` is read as `python3 -`, with only the
substitutions an unquoted delimiter lets run checked. `cat <<'EOF' | bash`,
`sudo -s <<'EOF'` or any other reader keeps the body as commands. A `$NAME` or `${NAME}` is read as its value when the line sets it
first, on its own and unquoted, to a plain value (letters, digits and
`_ . / : @ % + , -`), and nothing else on the line could change it
(`knownValues`): no pipe, `&&`, `||`, background, subshell, group,
substitution, here document, comment, single quote, backslash, shell
keyword, nested shell or `-exec`, no other mention of the name, and not one
of bash's own names (`PATH`, `IFS`, `BASH…`…). So `L=/…/ld-linux-x86-64.so.2;
"$L" --library-path "$P" cmake --version` is read as the loader running
cmake, not as an opaque `$L`, and `x=git; $x push --force` meets the rules
as `git push --force`. Any other `$NAME` naming the program (`"$package" --help`) is
not opaque for Ask and Forbid: a program behaves as it always does, whatever name
reaches it. Allow never matches one, and it stays opaque when its words hold a
shell, `eval`, `source` or `.` (the variable may name `env` or a loader).
Allow matches
leading words after assignments. Ask and Forbid match
the program anywhere, then the other prefix words in order with intervening
words allowed. A rule's program is its name alone, as the commands' are: a
rule for `./deploy.sh` or `/usr/bin/curl` matches `deploy.sh` or `curl` at any path. The longest prefix wins; ties prefer Forbid, then Ask, then
Allow. Across parts Forbid wins, then Ask, and Allow needs every part allowed.
An opaque part asks as `{ prefix: "", decision: "ask" }` and also gives
`part` (its words, but for `UNREAD`) and `script` (the innermost script that holds it, when
it is in one). Opaque programs (a command's output as the program, `$(…)` or a backquote, `"$@"`,
a shell handed an expansion such as `bash -c "$cmd"`, eval, source, dot, or a shell
without a `-c` line it is sure of: only fish's `-C` line, or a `-c` found only
past a word an unknown option may have taken; for a wrapper, any of its words, but `eval`, `source`, a dot
or a glob only in the wrapper's own words and its program (past any word that may be a flag's
value), not in the program's arguments, so
`timeout 60 curl "…?h=x"` and `timeout 60 docker build .` aren't opaque; `command -v` and `-V` only look a
name up, so they are never opaque; a lone `[`, the test command, is not a
glob, only `[` with a `]` after it) cannot be allowed; with any forbid rule
they ask in every mode. A glob in the program's own name, such as
`/…/bin/*-gcc --version`, isn't opaque when the name can't match a shell, a
wrapper, `eval`, `source`, `.` or the first word of an Ask or Forbid rule,
since every word it expands to fits the pattern (`harmlessGlob`). It stays
opaque when the name holds a `[` set or ends in `*`, `?`, a digit or `o`,
which a loader's name (`ld-….so.2`) could.

A script a shell runs or sources can be read instead (`sourcedFiles`,
`setupOnly`). A run is `source FILE`, `. FILE`, or `sh`, `bash` or `dash`
running `FILE` (with options that only change how it runs, such as `-e`,
`-u`, `-x`, `-o pipefail`, and behind a wrapper such as `timeout` or `nohup`
only with an absolute path, never `chroot`). FILE is a literal path that
holds a `/`. Before a run, and between runs, the line may hold only `cd DIR`s,
`set` with nothing but options (`set -e`, `set -euo pipefail`; `-o` only with
`pipefail`, `errexit`, `nounset`, `xtrace`, `verbose`, `errtrace`,
`functrace` or `noclobber`; never `B`, since with brace expansion off bash
sources a different file than the one read, and not `set --` or other words,
which would replace `$1`…), and inert parts: a plain assignment to a
lower-case name (bash's own names are upper case), or `read`, `printf`,
`echo`, `true`, `false`, `:`, `test`, `[`, `wait`, `sleep` or `exit`, which
write nowhere but `/dev/null`, `/dev/stdout` or `/dev/stderr` (`read -r sha < /w/target`, `wait "$pid"`; a
write to a file could land in a script through a link of another name, and any `<` or `>` other than reading a literal file, copying a descriptor or writing one of those devices, such as `1<>file`, counts as a write; `read` only into lower-case names with `-r`, `printf` never
with `-v`). Several scripts run by shells on one line are each read, at most
eight (`SCRIPTS_READ`); a sourced script must be the line's only run. After
the last run anything may follow, unless the line puts a job in the
background (`&`): then the rest must be inert too, though it may write
literal files not named like a script. The hook reads each file
where the command will run (the sandbox or the SSH machine, at most 64 KiB).
When the line writes the file first, after only `cd`s, with
`cat > /abs/path <<'EOF'` (or `cat <<'EOF' > /abs/path`), quoted so the body
is taken as it stands, and then runs that same path, the body is the script
and nothing is read. The text goes to `decide`, and to `suspectCommand`, so a
destructive command inside the script warns as it would on the line. The
hook reads the scripts that a script runs or sources first by the same
rule, from the folder of the script's line after its `cd`s. It reads at most
eight scripts (`SCRIPTS_READ`) for one call in all. A script read this way
is a `ScriptText` with its own `sourced` list.

A rule the script's own commands meet counts for the line, so a forbidden
command inside it is refused and an opaque one asks. A script a shell runs
can't change the rest of the line, so otherwise its run isn't opaque,
unless it defines an alias (dash expands aliases in scripts, bash after
`shopt -s expand_aliases`), which keeps it opaque. A
sourced one can, so it is seen through only when it just sets things up:
every command in it is one of `export`, `readonly`, `declare`, `typeset`,
`local`, `unset`, `set`, `cd`, `pushd`, `popd`, `echo`, `true`, `false`, `:`,
`test`, `[`, `umask`, `return`, `pwd`, `nproc`, `dirname`, `basename`,
`realpath`, `readlink`, `uname` or `getconf`, inside `if` at most, and it
sets none of `BASH…`, `ENV`, `IFS`, `PS1`–`PS4`, `PROMPT_COMMAND`,
`SHELLOPTS`, `CDPATH` or `GLOBIGNORE`. So in a sourced script a function, an
alias, a loop or any other program keeps it opaque. Setting `PATH` is
allowed, since it does no more than running a program by its path, which
isn't opaque either. A file that couldn't be read, a path without a slash
(bash looks it up on `PATH` first), `-c`, `-s`, `-i` or `--rcfile`, any
other shell (zsh, ksh, mksh, fish and the like have syntax that runs code
`parse` can't see), a variable set for the shell on its part
(`BASH_ENV=… bash`, `env PS4=… bash -x`), and anything else on the line before it keep the run opaque, so the line
can't rewrite the file between the read and the run. A later script on the line is looked through only when every earlier
script's commands are inert by the same rule (`cd`, `set` options, `read`,
`printf`, `echo`, `wait`…), since any other (`cp -r /stash/. /w/`,
`git checkout -- .`) may rewrite it. A background job from an earlier call
or a parallel call could still change a script in that moment; the gate accepts that, as it never looks inside `./x.sh` either. A `cd` starting with `-` (`cd -`,
`cd -P`) and a nameref (`declare`, `typeset` or `local` with `-n`) also keep
it opaque. Other languages (`python3 x.py`,
`node x.js`) were never opaque: their program is the interpreter.

The hook reads both lists on every `bash` call through `ThreadTools.commandRules`
(the user's, then the project's when there is one).
Forbid blocks without a card, Ask always asks, and Allow skips Ask and Accept
edits prompts in the sandbox only. Machine limits, suspect commands (in the
sandbox too, [Machines](#machines)), moving to a machine and irreversible
calls still ask. The user's `user_bash` is
unaffected. `WorkspaceThread.project` follows delegation at every depth.

Settings → Permissions has the user's Command rules under New threads, and
Project settings → Code a project's after Checks, each with prefix,
Allow | Ask | Forbid, Remove and Add rule, applied by one Save.
For a single plain sandbox command, the card offers Always allow
with lyricad's computed prefix. Shells, interpreters and wrappers get no such
choice. The prefix is the program and its plain subcommand, plus the next
plain word for package runners' run, exec or x (for example `npm run test`).
The card has no Always allow when the saved rule wouldn't let the command
run, because the user's own list or a longer rule still asks.
The answer stores that server-held prefix in the project's list in a
project, and in the user's own list outside one, including when a subagent
asks; the browser never supplies the prefix.

## Approval

The sandbox already limits what the tools can reach. Within the thread's
grants the agent works freely by default, following the principle that the
harness should trust the agent's judgment and make review easy. Each thread has a **mode**:
- **Ask** (`ask`): asks before `bash`, `write` and `edit`, since a command
  can change files too.
- **Accept edits** (`acceptEdits`): asks before `bash`. Both also ask
  before `browse` clicks, types or selects.
- **Plan** (`plan`): only `read`, `recall`, `read_memory`, `web_search`, read-only MCP tools and `tool_search`,
  `web_fetch`, `look`, `proxmox` and `browse` for reading (`browse` opens, reads, scrolls, goes back and takes screenshots), `delegate` with read-only roles, a subagent's `ask_parent`,
  `threads` (child threads and project actions, wake-ups, routines,
  checklists, and compacting the thread's context), `react` and
  `propose_plan` are active. A child thread of a Plan-mode thread is in
  Plan mode too.
- **Auto** (`auto`, the default): works freely inside the grants.
- **Bypass permissions** (`bypass`): offered only while the user has turned
  on **Allow bypass** (`bypassAllowed`, `setBypassAllowed`;
  Settings → Permissions → New threads). In the sandbox no mode prompt
  and no suspect-command warning asks. The cards that ask in every mode
  still do: an MCP tool that isn't read-only, an open-world tool, and a
  `browse` form or attachment. The MCP card goes too for a server whose own
  **Allow bypass** the user turned on (its drawer, shown only while Allow
  bypass is on, off by default, asked with a warning; `mcpBypassFor`), in
  subagents and reviewers as well; Allow bypass going off keeps each
  server's switch but ignores it. The credential check on what a call
  sends still holds. Forbid rules still refuse, and so does a command they
  can't see into (the card it would get elsewhere), so wrapping a command
  in `eval` or `bash -c "$(…)"` doesn't get round them. The refusal names
  the part that the rules can't read and the script that holds it
  (`opaqueReason`), so the agent changes only that part. The user's own Ask
  rules still ask, and on a machine the stricter of Auto and its limit
  applies as before, with its suspect and
  moved-machine cards. Turning the switch off moves every thread in Bypass
  permissions, and the default, to Auto; `effective` reads `bypass` as
  `auto` while it is off. A plan can't go ahead in it.

Outside Bypass permissions, whatever the mode, a suspect command (a recursive delete, or git throwing
away commits or changes; [Machines](#machines)) asks with a warning, until
allowed in the thread. Git throwing away uncommitted work in the sandbox
asks only if the save before it failed.

A new thread starts in the user's default mode (`defaultMode`,
`startThread`).

The extension enforces the asking in Pi's `tool_call` event, through the
`approve` callback `lyricad` passes in (every open view of the thread sees the
request; see [daemon.md](daemon.md#permission-prompts)); with no one to ask, the
call is blocked.

**Plan mode and the switches** decide which tools the session has
(`setActiveTools`, through `setToolsOff` in `extension/src/gate.ts`, which
lets the workspace, the unlogged rule and a subagent's role each turn tools
off without undoing the others). What's off isn't declared to the model,
can't be run, and a call to it is refused in `tool_call` as well. Tools are
set again before every turn and when a plan is approved.

`propose_plan({ plan })` shows the plan through the same path as an approval
(`proposePlan`): the user picks Ask, Accept edits or Auto to go ahead in, or
keeps planning. Approving switches the thread's mode (`setMode`), turns the
tools back on, and the agent carries on with the plan in the same turn. The
agent is
told which machines' limits still hold calls to a stricter mode. A branch
of a thread in Plan mode stays in Plan mode, and the tool says so. A subagent
has no `propose_plan` and can't change its mode. Without `lyricad`, Pi's own
UI asks; with no UI the agent keeps planning.

Anything irreversible that leaves the server, such as sending a message,
deleting remote data or spending money, always asks, whatever the mode: a tool
annotated as reaching outside (`openWorldHint`) and not read-only, and every
MCP tool its server doesn't mark read-only.

## Tools

`read`, `write`, `edit` and `bash`, `jobs` and `propose_plan` in a thread that isn't a subagent, built from Pi's own tool definitions
with the call's target (the sandbox, or the machine its `machine` argument
names) looked up on every call, so changing a thread's settings applies at
once. Commands typed with `!` in the terminal run in the sandbox. A short
`workspace` prompt section tells the agent the working directory, grants,
internet access and available machines. It also lists the programs the
sandbox has on this host (`sandboxTools` in `sandbox.ts`), including the Rust
toolchain (rustc, cargo, rustfmt, clippy), CMake, Clang and `pkg-config`
when present, with the Python
libraries its Python can import (beautifulsoup4, lxml, requests, html5lib,
PyYAML, those of them present in Debian's dist-packages or the Nix
environment's site-packages; `pythonLibraries`), telling the agent those are all there are besides the standard library,
so it doesn't pip install into a
sandbox that is new for each command. It points the agent to
`page preview` for checking a page and explains how Playwright and Puppeteer
use Chromium. A static page is checked once it parses and one preview
looks right. It then names the offline
libraries with their versions (`librariesLine`), and, where the sandbox has
a Nix store, says Nix is there with flakes on, that what it builds lasts in
`/nix`, not to install Nix separately or copy into `/nix/store`, and never to
collect its garbage (`NIX_LINE`). Subagents and child threads
get the same section. Every run's environment has `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`
and `REQUESTS_CA_BUNDLE` set to the real path of the host's
`/etc/ssl/certs/ca-certificates.crt` (on NixOS its store path, which the
sandbox mounts; never the `/etc/static` link, which it doesn't), `CHROME_PATH` and `PUPPETEER_EXECUTABLE_PATH` set to the
sandbox's Chromium, with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD` and
`PUPPETEER_SKIP_DOWNLOAD`, so npm, pip and browser libraries use what is
there instead of failing on certificates or downloading a browser, and
`LIBCLANG_PATH` pointing at the sandbox's `libclang.so` (`/usr/lib` on NixOS;
`libclang-dev`'s `/usr/lib/llvm-<version>/lib` on Debian and Ubuntu), so
bindgen finds libclang (`toolEnv` in `sandbox.ts`). On NixOS it also has
`PKG_CONFIG_PATH` set to `/usr/lib/pkgconfig:/usr/share/pkgconfig`, the tools'
`.pc` folders, since `pkg-config`'s own search path is in its store. Every run
also has the usage-report switches
of the tools a sandbox most often installs: `DO_NOT_TRACK=1` and
`HF_HUB_DISABLE_TELEMETRY=1` (Hugging Face's libraries),
`GRADIO_ANALYTICS_ENABLED=False` and `NEXT_TELEMETRY_DISABLED=1`
(`NO_TELEMETRY`). On Debian it also has `PYTHONPATH` set to
`/opt/lyrica/tools/lib/python` when install.sh put pdfplumber and pypdf there, and
`TESSDATA_PREFIX` to `/opt/lyrica/tools/share/tessdata` when Tesseract's
English file is there. With internet off, it tells the agent not to mirror or proxy CDNs or
registries, but to say what it couldn't check or ask
for Internet or an allowed host. `proxmox` is the tool for
Proxmox machines ([above](#proxmox)). The memory tool
is `read_memory`, so it doesn't clash with `read`.

**`copy`** (`extension/src/copy.ts`) copies one file, up to 2 GiB
(`COPY_LIMIT`), from one of the thread's SSH machines into
`/workspace/copied/<machine>/` under the path it has on the machine
(`copyDestination`), so `/home/ada/report.md` on `box` lands at
`/workspace/copied/box/home/ada/report.md`. Copying again replaces that
copy; `keep: true` puts the new one beside it, its name ending in the time
(`report-20261117-0438.md`). lyricad reads the file in 8 MiB pieces
(`COPY_CHUNK`, through the machine's `readChunks`, which refuses anything
that isn't a regular file) and writes each piece to the sandbox as it
comes (`write`, then `appendFile`), so at most one piece is ever in memory
and the bytes never reach the model context. A file that holds a private key's
armour (`PRIVATE KEY-----`, seen across piece boundaries too) is refused
rather than masked, and a copy cut short is left empty, never looking
whole. The agent gets one line naming the copy, and gives that path in the
reply for the person to open in the file viewer (Markdown rendered, code,
images, clips, PDFs). The gate treats it as the machine's call asked as a
`write`: the stricter of the thread's mode and the machine's limit, the
first-call-on-another-place ask, and the same-file hold on the
destination (not for `keep`, which makes a new file); SSH's and sudo's
files are never copied; the approval is bound to the machine, its
folder, `path` and `keep`. A copy of one piece is undone with its turn; a
larger one is not (the undo record would hold the whole file), and is
deleted from the Files panel instead. It is off in Plan mode and while
the thread has no SSH machine. The prompt says to write reports for the
person in the thread's folder rather than on a machine, to copy a machine's
file to show it, to copy again when the person asks after it changed, and
never to read a file and type it out again in the reply.

**`page`** (`extension/src/page.ts`, `core/src/workspace/page.ts`) works on
an HTML page in the sandbox, so a thread doesn't write its own screenshot
script, PNG decoder or bundler:
- `preview` opens the page in Chromium through the sandbox's `node` (the
  DevTools protocol over a pipe; no package), with WebGL in software
  (SwiftShader). The page's code runs in a sandbox of its own
  (`Workspace.previewTargetFor`): the thread's folders and clones
  read-only, no network and no credentials or relay, whatever the
  thread's own sandbox has. Every request that isn't a local file is also
  failed, so it can be reported. It takes a window size (1280×800 by
  default, 2048 at most each way), URL parameters and a wait after the
  load event (1 s; it captures anyway after 20 s). The agent gets the screenshot
  as an image, the page's errors and console messages, the words of an alert,
  confirm or prompt (each answered yes, so the page goes on), the requests it
  blocked, its canvases, and pixel stats lyricad works out from the PNG
  itself (8-bit RGB or RGBA): the share of pixels that differ from the
  background (the commonest corner colour) and the five commonest colours.
  An almost empty page is called blank. Nothing is written: the screenshot
  is only in the result. Chromium's home and config go under `/tmp`, since
  the folders are read-only there and its crash reporter dies at start
  without a writable home. The script prints its result as one JSON line
  and exits only once that line is written, since a screenshot is far
  larger than the 64 KB a pipe holds. If Chromium stops before the
  screenshot, the preview fails with the end of what Chromium printed.
- `bundle` makes one self-contained file (`<name>.single.html` beside the
  page, or `out`): classic scripts are inlined as they are (one with `defer`
  at the end of the body, since only a script with a `src` waits, or, after a
  module script, as a module that adds it, so it keeps its turn), module scripts
  are bundled with their imports by esbuild (minified), stylesheets with
  their `@import`s and `url()`s (a link's `media` kept; an alternate
  stylesheet stays a link, for the check to name), and images (`srcset`
  too), media and the files `url()` names in `style` attributes as data URLs.
  Comments stay as they are. Bare
  names resolve through the page's import map, then the offline libraries.
  Every file is read through the sandbox's `read`, so a page can't pull in
  a file outside the thread's folders and `/opt/libs`. It writes like
  `write`: it asks where `write` asks, is held by the same-file check, and
  can be undone with its turn.
- `check` lists what a page would still load: http(s) addresses in `src`,
  `srcset`, `href` (not links), `url()`, `@import` and imports; network calls such as
  `fetch` and `WebSocket`; and local files one file can't carry, those its
  styles name included. `bundle`
  ends with the same check.

- `publish` keeps a self-contained `.html`, `.svg` or `.md` file, or a
  React component (`.jsx` or `.tsx` with a default export, built into one
  page by `buildReactPage` below and kept beside its source), as an
  **artifact** (DESIGN.md, "Artifacts"): the file's bytes become version 1
  of a new artifact in the thread's pool, or the next version of the
  artifact the thread published from that path, or of the one the agent names by
  `artifact` (one of the thread's or its project's). An unchanged file adds
  no version. An HTML page that refers to local files is refused, with a
  line telling the agent to `bundle` first; what it would load from the network
  is said in the result. `title` names it, the file's name otherwise. It
  reads the file and writes only the pool database, so it asks where `read`
  asks. Its result's details carry the artifact's id, title, kind and
  version, which the conversation shows as a card.
- `artifacts` lists the thread's artifacts and its project's: id, title,
  kind, version and path.

`preview`, `check` and `artifacts` only read; none of the five run in Plan
mode. A subagent has no `publish` or `artifacts`.

`buildReactPage(source, { loader, title })` compiles a default-exported JSX or
TSX component into one HTML page with React and the Tailwind browser runtime
inline. Its build plugin permits imports of react and react-dom (including
subpaths), lucide-react, recharts, three.js (including addons), simplex-noise
and tween.js; other packages and local files are refused. A component
imports with `import` statements only: `import()` and `require()` are
refused, since esbuild would expand a computed one into a glob over the
daemon's own disk; the component resolves from an empty folder, and a
page holding any file that isn't a library's is refused. It returns the
page and the source's imported package names; `reactLibraries()` lists the
allowed packages with their installed versions. The source is compiled,
never executed in lyricad.

**Offline libraries.** three.js (with its addons), simplex-noise and
tween.js come with Lyrica (core's dependencies) and are mounted read-only
at `/opt/libs/<package>` in every sandbox, so a page can use them with
internet off. The prompt names them with their versions and tells the agent to
use one rather than write an engine.

## Nix

The sandbox has Nix, with flakes, wherever the host's sandbox tools give
it (`core/src/workspace/nix.ts`): `nix develop`, `nix build` and `nix
flake check` work in any command, and what they build or download lasts
between commands and threads. Before this the agent unpacked Nix into every
command, kept a whole build in one job and turned Nix's build sandbox
off, because each run's `/nix` was gone when it ended.

- **One store per user and pool**, in the encrypted home workspace at
  `nix/<pool>` (`Workspace.nixDir`), mounted read-write at `/nix` in every
  run of that pool's threads (`SandboxSpec.nix`). Pools don't share one,
  since building a flake copies its source into the store. A project
  chat's runs have none, since they change nothing. Nix runs single-user,
  as `lyricad`'s user, with no daemon or build users.
- **Where Nix comes from.** On NixOS, `nix` among the sandbox tools
  (`nix/sandbox-tools.nix`): its closure is already mounted read-only at
  its `/nix/store` paths, now over the pool's store. No store path in the
  tools closure is a symlink: the tools directory links each package's main
  output (its `bin` output, else `out`), not separate man or doc outputs
  (`nix/sandbox-env.nix`), and Chromium's wrapper points at the browser's
  `sandbox` directory output rather than its symlink `sandbox` output
  (`nix/sandbox-tools.nix`). A pool store may hold a symlink store path from a
  `nix build` there, and bubblewrap refuses to mount onto a symlink
  destination. On Debian and Ubuntu,
  install.sh unpacks the official Nix binary tarball (pinned version and
  sha256) into the sandbox tool prefix at `/opt/lyrica/tools/lib/nix`; each run
  mounts its store paths read-only at their `/nix/store` paths and puts
  its `bin` at the end of the PATH. Nothing goes into the host's own
  `/nix`. Without either, runs have no `/nix`.
- **Registered once.** The first run after the tools change registers
  their store paths in the store's database (`nix-store --load-db`, from
  the closure's `registration` beside `LYRICA_SANDBOX_CLOSURE`, or the
  tarball's `.reginfo`) and roots each one under
  `/nix/var/nix/gcroots/lyrica`, so Nix treats them as its own and garbage
  collection never touches them. It runs `nix-store --verify` first,
  which drops paths an update took away. `var/lyrica/registered` in the
  store holds the registration's sha256; a lock keeps two first runs from
  doing it together. It runs in a sandbox of its own with no network. If
  it fails, `lyricad` logs why and the run goes on.
- **Settings** (`NIX_CONFIG` in every run with a store): `nix-command` and
  `flakes` on, an empty `build-users-group`, and `sandbox = true` with
  `sandbox-fallback`, so builds get Nix's sandbox nested inside the workspace sandbox
  where the kernel allows a further user namespace, and run without it
  where it doesn't. `auto-optimise-store = true` keeps one copy of files
  with the same contents. `min-free = 0` keeps Nix from collecting garbage
  during a build: each sandbox has its own processes, so Nix can't see what
  the pool's other threads use and would delete it.
  `NIX_SSL_CERT_FILE` is the CA bundle. The
  `nix.conf` under `~/.config/nix` adds to them. Fetching needs the
  thread's internet on, or `cache.nixos.org` and the flake inputs' hosts
  allowed.
- **Space.** Only `lyricad` collects garbage, for the same reason; the prompt
  tells the agent never to. The nightly sweep runs `nix-collect-garbage` in a pool's store
  (`Workspace.collectNix`) when no run of that pool uses the store and
  one of these conditions is true:
  - The home has less than 10 GiB free (`NIX_MIN_FREE`).
  - The store had no run for `AUTO_RESOLVE_DAYS` (7 days), and the store
    had a run after the last collection. A store from before
    `nix/<pool>.used` existed starts to count its idle days at the first
    sweep.

  A run that starts during a collection ends it and waits until it has
  ended (`collectStore`), and the next sweep tries again.

  It does not collect every night, because then each working day
  downloads its `nix develop` shells again. The collection runs in a
  sandbox with no network that mounts no thread folder. Thus a `result`
  link or a Nix profile in a thread's folder is not a root for it, and Nix
  builds or downloads that path again when the thread needs it. The tools'
  own paths stay rooted under `gcroots/lyrica`. The store counts against
  the home workspace like other files there. Deleting the user deletes it
  with the home.
- **Forgetting and wiping.** A forgotten thread's flake sources can stay in
  its pool's store until the next collection. Wipe memory empties every
  pool's store (`emptyHome` in `daemon/src/sweep.ts`, which gives Nix's
  read-only folders write permission back first), since it holds copies of
  thread files; it is a rebuildable cache.

## Host requirements

The machine running `lyricad` needs:
- bubblewrap;
- gocryptfs;
- FUSE (`/dev/fuse` and `fusermount3`);
- passt (for `pasta`), nftables, `unshare` and bash, and `/dev/net/tun`;
- unprivileged user namespaces, nested (a networked run opens one inside
  another).

On NixOS the module brings them, refuses to build while
`security.allowUserNamespaces` is off, and `nix/check-host.sh` checks the
rest on the running host ([daemon.md](daemon.md#on-nixos)). In a Proxmox
LXC container, turn on the **nesting** and **FUSE** features. A VM needs
nothing special.

**Checklist for a Debian or Ubuntu LXC container:**
1. In Proxmox, under the container's Options → Features, turn on `nesting`
   and `fuse` (or `features: nesting=1,fuse=1` in its config). For `pasta`,
   also pass the tun device through, in `/etc/pve/lxc/<id>.conf`:
   ```text
   lxc.cgroup2.devices.allow: c 10:200 rwm
   lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file
   ```
   Then restart the container.
2. In the container: `apt install bubblewrap gocryptfs fuse3 passt nftables`.
3. `ls -l /dev/fuse /dev/net/tun` shows `crw-rw-rw-` for both, and
   `fusermount3` is setuid root.
4. As the service user, `bwrap --unshare-all --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 -- /bin/true`
   succeeds. On Ubuntu 24.04 or later, if it fails with "Permission denied",
   set `kernel.apparmor_restrict_unprivileged_userns=0` on the Proxmox host.
5. As the service user, `pasta --config-net -- true` succeeds, and so does
   `unshare -r unshare -r true` (nested user namespaces). If the nested one
   fails, check `user.max_user_namespaces` isn't 1 or 0.
6. Check the self-test passes: if it fails, `lyricad` logs "network is off
   for every thread" with the reason when it unlocks (`journalctl -u
   lyricad`), and the control panel shows it. Until it's fixed, the workspace tools
   have no network.
7. `LYRICA_HOME` is on a normal filesystem owned by the service user.
