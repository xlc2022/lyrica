# Brief: Disk use of threads that work on code

**Status:** Agreed by the owner, 2026-12-13. Merged as #1508. Open: the Nix
sizes in the handoff note, for the owner.

**Branch:** `feature/thread-disk-use`. **Area:** the sandbox and the nightly
sweep, so PR review. No UI.
**Read first:** AGENTS.md, PRINCIPLES.md (1, 2, 8), docs/workspace.md ("The
home workspace and uploads", "Git accounts and repositories" with its
Dependencies item, "Nix"), docs/contracts.md (`core/workspace`),
`core/src/workspace/setup.ts`, `core/src/workspace/nix.ts`,
`daemon/src/sweep.ts`, `Children.setResolved` in `daemon/src/children.ts`.

## Why

A thread that works on this repository takes about 2.0 GiB in the user's
encrypted home, and nothing gives it back until the thread is deleted.
Measured on a fresh full clone at main `381c3ae`, with the install
`cloneFor` runs (`npm ci --ignore-scripts`):

| Part | Where | Size |
| --- | --- | --- |
| Installed packages | `threads/<id>/repos/lyrica/node_modules` | 1.5 GiB, 55,586 entries in 4,221 folders |
| npm's download cache | `threads/<id>/.npm` (the sandbox's `HOME` is the thread's folder) | 0.48 GiB |
| Git history | `threads/<id>/repos/lyrica/.git` | 25 MiB |
| Checked-out source | `threads/<id>/repos/lyrica` | 19 MiB |

- A project's thread resolves after 7 idle days (`AUTO_RESOLVE_DAYS`), and
  resolving removes nothing from its clone. A deployment with 17 such
  threads holds about 34 GiB of packages.
- Each new thread downloads every package again, since its cache starts
  empty.
- The Nix store is already one per user and pool (`Workspace.nixDir`), but
  nothing collects it. The prompt only tells the agent that
  `nix-collect-garbage` exists.

Principle 1: a full disk stops the deployment. Principle 2: what is shared
stays inside one user and one pool. Principle 8: no new process, setting,
tool or control.

## In scope

**A. Packages leave with the work.**

- When a project's thread resolves (`Children.setResolved`, deferred to the
  end of the turn as the worktree cleanup is), the harness removes from
  each clone under the thread's `repos/`: its `node_modules` folders (the
  top one and those of its workspaces) and its top `.venv`. It also removes
  the thread's own package caches by name (`.npm`, and the cache folders
  pnpm, Yarn, uv and pip make under the thread's `HOME`).
- Only in a clone that has the harness's install marker
  (`.git/lyrica-setup`), and only folders git does not track. The marker
  goes with them.
- The clone, its branches, stashes, uncommitted and ignored files stay.
- It runs in a sandbox with no network, as the Files panel's delete does,
  so a symlink can't point it elsewhere. A thread with a live background
  command is skipped.
- The nightly sweep does the same for threads that are already resolved,
  so the first sweep after the update frees the existing ones. It adds a
  count to what the sweep logs.
- A plain thread (outside a project) never resolves. The sweep does the
  same for one whose last turn is older than `AUTO_RESOLVE_DAYS` (the
  owner's choice, 2026-12-13).
- A reopened thread installs again at its next turn. `SETUP_SCRIPT`
  already installs when the marker or the folder is missing; check this
  with a test, do not add a second path.

**B. One download cache per user and pool.**

- `cache/<pool>` in the encrypted home (`Workspace.cacheDir`, beside
  `nixDir`), mounted read-write in every run of that pool's threads that
  may install, including the daemon's own clone run.
- The run's environment points npm, pnpm, Yarn, uv and pip at it. Take
  each variable's name from that tool's current documentation, and say in
  the pull request where each comes from.
- A thread's `.npmrc` and registry tokens stay in its own folder.
- The sweep empties a cache that has passed a fixed size (a constant, 10
  GiB to start). The next install fills it again.
- Before building, confirm from npm's and cacache's documentation that
  several installs may use one cache at the same time. If one of the five
  tools can't, give that tool no shared cache and say so in the doc.

**C. Nix collects its garbage.**

- `NIX_CONFIG` gains `auto-optimise-store = true`. `min-free` stays 0, so
  Nix never collects during a build: it can't see what the pool's other
  sandboxes use.
- The sweep runs `nix-collect-garbage` in a pool's store, in a sandbox
  with no network, when no run of that pool is live and either the home's
  free space is under `NIX_MIN_FREE` or the pool has had no run for
  `AUTO_RESOLVE_DAYS`. A collection every night would make each working
  day download its `nix develop` shells again.
- A `result` link in a thread's folder is not a root for this collection,
  since the collecting sandbox does not mount thread folders. Its build is
  made again when needed. The tools' own paths stay rooted under
  `gcroots/lyrica`.

## Out of scope

- A shared or read-only `node_modules`, hard-linked packages, and
  overlay mounts. After A only open threads hold packages.
- Shared git objects (`git clone --reference`) and worktrees for
  repositories from a Git account. They save 25 MiB a thread, and git's
  manual calls shared objects "a possibly dangerous operation".
- One Nix store per machine. A flake build copies the thread's source
  into the store, so it would mix users and pools.
- Deleting a clone, a branch or any file the agent wrote.
- Any control, setting or readout.

## Hard rules

- The cache and the store are per user and per pool. Nothing is shared
  between private and general, or between users.
- The cache is inside the encrypted home.
- The agent deletes only files it downloaded: A removes only what an
  install made, where the harness's marker shows the harness ran the
  install.
- No quiet fallback: a cleanup or collection that fails is logged with
  its reason and counted, and the next sweep tries again.

## Open questions

1. The value of `NIX_MIN_FREE`, for the sweep. Starting point: 10 GiB. Read
   production's free space and store size before fixing it.

## Docs

- docs/workspace.md: the home workspace (the `cache/<pool>` folder, the
  sweep), Dependencies (the shared cache, what resolving removes), Nix
  (Space).
- docs/contracts.md: `Workspace.cacheDir` and the sandbox spec's cache.
- DESIGN.md, where it describes the home workspace's folders.
- docs/guides, only if an operator has something to do (none expected).

## Tests

- Resolving a thread removes its clone's `node_modules` and keeps the
  clone with an uncommitted file and a stash; a tracked `node_modules`
  stays; a clone without the marker is left alone.
- A reopened thread's next turn installs again.
- The sweep removes the packages of a plain thread idle for 7 days and
  leaves one that had a turn yesterday.
- Two threads of one pool install from one cache; a private thread's run
  does not have the general pool's cache.
- A run's `NIX_CONFIG` has the three settings.

## Sources

- <https://git-scm.com/docs/git-clone> (`--reference`, `--shared`)
- <https://docs.npmjs.com/cli/v11/commands/npm-cache> (the cache is
  content-addressable and verified on insertion and extraction)
- <https://pnpm.io/faq> (hard links from the store; copies across
  filesystems)
- <https://nix.dev/manual/nix/2.28/command-ref/conf-file.html>
  (`auto-optimise-store`, `min-free`)
- <https://man7.org/linux/man-pages/man2/link.2.html> (`EXDEV`: no hard
  links between two mounts of one filesystem, which rules out linking
  from a store inside the sandbox)
- <https://nuetzlich.net/gocryptfs/forward_mode_crypto/> (a random ID per
  file and IV per block, so two copies never share blocks on disk)

## Handoff note

Done: A, B and C, in one pull request on `feature/thread-disk-use`
(docs/workspace.md, "Dependencies" and "Nix", describes what exists).
Differences from the text above:

- Only npm and uv use the shared cache. pnpm's processes wait for each
  other only when they share a lock folder (`XDG_RUNTIME_DIR`), which
  would share other tools' sockets between sandboxes. Yarn 1 can corrupt
  a cache that two installs write at the same time. pip makes no promise
  about concurrent use. These three keep their caches in the thread's
  `HOME`, which A removes.
- The store's last run is the time of `nix/<pool>.used`, beside the store
  and out of every sandbox's reach. A store from before the update starts
  to count its idle days at the first sweep.

Merged as #1508. Open: the Nix sizes above, for the owner.
