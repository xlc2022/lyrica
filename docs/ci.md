# CI

For now, every workflow runs on GitHub's hosted runners (`ubuntu-latest`):
runs were queueing behind the owner's own runners, and the repository is
public, so hosted minutes cost nothing. The rest of this page describes the
self-hosted runners, which no workflow uses at the moment.
"Switching runners" below says how to move between them.

## The runner

- A dedicated Ubuntu 24.04 VM (matching GitHub's `ubuntu-latest`) with the
  label `lyrica-ci`. About 4 cores, 8 GB of memory and 150 GB of disk: the
  ROCm image build needs about 45 GB free, since Docker's containerd store
  keeps its 12 GB of compressed layers beside the 30 GB unpacked. Ubuntu's
  installer gives the root volume only part of the disk; `sudo lvextend -r
  -l +100%FREE /dev/ubuntu-vg/ubuntu-lv` gives it the rest.
- Any machine that runs the tests (the runner, a developer's, a NixOS test
  host) needs `openssl` and `bash` on its PATH; `vitest.config.ts`
  runs them in UTC, and `test-env.ts` clears the `GIT_AUTHOR_*` and
  `GIT_COMMITTER_*` identity a Lyrica sandbox sets, so commits the tests
  make carry the tests' own names there too.
- `.github/runner/setup.sh`, run as root, installs Docker, a `runner`
  user with passwordless sudo, and the runner as a systemd service. It asks
  for the registration token (typed, never an argument, so `ps` can't show
  it), from the repository's Settings, Actions, Runners, New self-hosted runner.
- The jobs install their own packages with sudo, so the VM is theirs to
  change. needrestart only lists services (it once restarted the runner
  mid-job), and apt waits up to 10 minutes for a busy dpkg lock; setup.sh,
  the check, e2e and nix jobs all set this. The VM holds nothing else: never
  the lyricad machine (the owner's memory) or the model host (the host-stack job
  installs its own stack).
- The nix job installs Nix once (pinned installer, kept between runs), then
  runs `nix flake check` and the two sandbox tests that need the NixOS
  sandbox tools and closure (docs/daemon.md "On NixOS"): a sandbox sees
  only the closure in `/nix/store`, and refuses tools from outside it. The
  other sandbox tests run in the check job with Ubuntu's tools. Both run
  side by side in one step, the check in the background with its log
  printed when the step ends, since the check is CPU-bound and the tests
  mostly wait. Nix stays installed on the VM. If an install was cancelled partway, the job stops and names the
  leftover files; the Nix manual's multi-user uninstall steps clear it.
  Each run ends by keeping its builds as one generation of a profile
  (`~/.local/state/nix/profiles/lyrica-ci`), deleting all but the 3 newest
  and collecting garbage; `keep-outputs` in `/etc/nix/nix.conf` keeps what
  those 3 were built from, so the next run still finds them cached.
- Leftovers: a cancelled job can leave its test servers, browsers and
  sandbox helpers running, and enough of them use up the runner user's
  threads, so Chromium fails to start (`pthread_create: Resource
  temporarily unavailable`, `spawn EAGAIN`). The check, e2e, nix and
  host-stack jobs start with `.github/runner/clear-leftovers.sh`, which stops the
  runner user's processes of those kinds whose parent is init or the
  user's systemd (the running job's descend from the runner), with
  everything under them, and logs the user's thread count before and after.
- The host-stack job removes what it installed (the stack and its volumes,
  the egress and updater units and rules, the updater's folders and deploy
  key, Docker's daemon.json) when it ends.
- Runner speed: the runners sit on three machines of different speed. On
  them, the `check` and `e2e` jobs (unit tests, and the Playwright tests)
  need the extra label `lyrica-fast` and so run only on the faster machines;
  they timed out and flaked on the slowest (4 cores), where they took twice
  as long. The other jobs run on any runner.
  Give a runner the label with `--labels lyrica-ci,lyrica-fast` when
  registering it, or add it in Settings, Actions, Runners. With no runner
  carrying `lyrica-fast`, they wait in the queue.
- One runner runs one job at a time. A new push to a pull request
  cancels its older runs. Main runs its newest merge only: a main run
  still waiting for a runner gives way to the next merge, and one already
  running finishes. A first `changes` job reads the diff (on main, from
  the last commit whose run passed, so merges that gave way are covered)
  and runs only the jobs it touches; the others show as skipped, which
  counts as passed:
  - check (typecheck and unit tests) and e2e (the Playwright tests, one
    job per spec file: `e2e (chat)`, `e2e (messages)`, `e2e (workspace)`,
    `e2e (projects)`, `e2e (admin)`),
    side by side: anything but `docs/` and the top-level Markdown files.
    `persona/` is her seed, so it counts. Together on one runner they took
    about 14.5 minutes, 9 of them Playwright; apart, each sets up its own
    runner (apt, Node, `npm ci`, about a minute) and the run ends when the
    slowest one does. The unit tests are three jobs, `check (1)` to
    `check (3)`, each running a third of the test files (`npm test --
    --shard=N/3`: Vitest deals the files out by a hash of their paths, so
    a new file joins a shard on its own, and the shards' lengths differ
    somewhat); the typecheck runs in the first. Alone, the 195 files of the time (2026-11) took
    4.6 minutes on one runner, 11 minutes of work on three workers, and
    the four longest files (the daemon's children, projects and updater
    tests, and the core sandbox tests) are a third of it, so a failing
    test's job is the one whose log names its file.
  - nix: the same, less `evals/` and the tests the flake leaves out of its
    source (`web/e2e/` and each `test/` but `core/test/`, which holds the
    sandbox tests it runs).
  - host-stack: `host/` only.

  A change under `.github/`, or a diff that can't be read, runs all three.
  A last job, `done`, always runs and passes when none of the others
  failed or was cancelled, so every run ends with a real passing result:
  a run of skips alone never woke the thread waiting on its pull request,
  and a docs-only one sat open a day.
  Each e2e job runs one `web/e2e/web-*.spec.ts` file (chat, messages,
  workspace, projects or admin) at phone and at desktop size, two Playwright
  projects side by side, each against its own lyricad; the `projects` job
  runs the setup page too. A spec's tests run one after another, so the
  longest spec sets the run's time: the chat tests were the longest and
  are three files, `web-chat.spec.ts` (a thread's replies, routines,
  skills, images and clips), `web-messages.spec.ts` (a
  message's menu and actions, tool-call runs, child threads, models and
  modes) and `web-workspace.spec.ts` (the
  composer and header, search, memory, settings, accounts, project
  threads, sources). The job picks its projects with `E2E_PROJECTS`
  (`web/playwright.config.ts`), which also keeps the other lyricads from
  starting. When an e2e test fails, the run keeps its
  Playwright trace for 7 days as the artifact `e2e-traces-<spec>-<attempt>`
  (`npx playwright show-trace trace.zip`), and prints each failed test's
  page snapshot (`error-context.md`) in the log. A weekly cron job clears Docker images and
  build cache unused for a week.
- The host image jobs first check for room (`.github/runner/make-room.sh`):
  45 GB free for the ROCm build, 40 for ComfyUI's CUDA build, 30 for the
  speech server's. Short of that, they clear Docker's build cache and unused
  images, and fail naming the free space if that isn't enough. After a
  ComfyUI build they clear the build cache and its base image again, so the
  runner's other jobs keep their room.

## Where it sits on the network

Every job, and every package a job installs, runs as root on the VM, and the
machines beside it hold the owner's memory and the model host. So the VM reaches the
internet and nothing else:

- setup.sh installs `lyrica-ci-firewall`, an nftables table applied at boot
  before the runner starts. On the uplink it rejects 10.0.0.0/8,
  172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 and fc00::/7,
  except DNS to the configured resolvers and DHCP. Replies to connections
  opened to the VM, such as SSH from the LAN, still go out. Docker's own bridges are
  other interfaces, so the jobs' containers still reach each other.
- A job has root and could remove that table, so the same rules on the
  hypervisor (Proxmox's firewall for the VM) or a separate VLAN are stronger.
- The VM never joins the tailnet.

## Who can run code on it

Every job runs the code of the branch it checks, with root on the VM, and
the workflows' token is read-only, except that the CMP images job may write
packages (below), from a push, a run started by hand or a pull request
from a branch of this repository. The repository is public, so anyone can
open a pull request from a fork, and a pull request's run uses the
workflow files from its own branch: a fork can name `lyrica-ci` in any
workflow, whatever `main`'s workflows say. So the boundary is a repository
setting, not the workflows: Settings, Actions, General, "Approval for
running fork pull request workflows from contributors" set to "Require
approval for all external contributors", and whoever approves a run reads
its changes under `.github/` first. An approved run can still name the
runners in its own copy of a workflow, and a personal repository has no
runner groups to restrict them, so while the repository is public and no
workflow uses them, remove them from it (Settings, Actions, Runners). In
Settings, Actions, General, keep "Workflow permissions" at "Read repository
contents" and "Allow GitHub Actions to create and approve pull requests"
off. No workflow uses `pull_request_target`. Any branch pushed to this repository can
carry a workflow that asks for `packages: write` and push any tag, so the
CMP images are trusted exactly as far as pushes to the repository are, the
same as the code hosts update from.

## CMP images

`cmp-images.yml` builds the CMP 100-210's llama.cpp, sd-server and
whisper-server images and the Qwen3-TTS speech server's two CUDA flavours
(host/README.md) when `host/llamacpp/`, `host/sdcpp/`, `host/whispercpp/`,
`host/speech-qwen/`, `host/prebuilt.sh` or the workflow itself change. Each job
first works out its image's tag, a hash of the image's own folder and CUDA
list (`prebuilt.sh`), and asks the registry for it without logging in (the
packages are public). A tag that is already published is the same image, so
the job stops there, in under a minute; only a change to an image's own
folder or CUDA list compiles. llama.cpp and whisper.cpp for six CUDA
capabilities take 40 to 60 minutes each on a hosted runner, sd-server about
20.

Headless Koharu's image (`host/koharu/`) rides in the same workflow only to
be checked: compiling libtorch's shim and the Rust server is too slow for a
hosted runner, so each new tag is built on one of the operator's GPU machines
and pushed by hand, and its job fails with the tag's name until that tag is
published. It never compiles in CI.

A new tag is published by the run that first builds it: a push to `main`, a
run started by hand on a branch (Actions, CMP images, Run workflow), or a
pull request from a branch of this repository. That run logs in to the
registry `prebuilt.sh` names with the job's token, which may write packages
there, and pushes the image, so main finds the tag after the merge and
doesn't compile it again. A fork's pull request gets a read-only token
whatever the workflow asks, and only builds. A tag a pull request published
and then changed again stays in the registry unused, since hosts only ask
for the tag their own checkout computes. The first push creates each package
as private: make it public once (the package's settings on GitHub, Change
visibility), or hosts can't pull it and build their own, and every CI run
compiles again.

`host-images.yml` builds the ComfyUI and CUDA speech images (build only,
never published) when their folders or compose files change. `starters.yml`
checks the starter recipes (`host/recipes/`) against Hugging Face; it is its
own workflow, so a recipe change builds no image.

## Switching runners

Only with the approval setting above in place: to move a workflow back to
the self-hosted runners, set each job's `runs-on` to `lyrica-ci`, and the
`check` and `e2e` jobs' to `[lyrica-ci, lyrica-fast]`. To move one to GitHub's
runners, set them to `ubuntu-latest`. On a hosted runner the "Stop what
earlier jobs left running" step finds nothing, and the nix job installs Nix
on every run. Claude Code is unfree, so no binary cache has it, and its
download answers 429 when every run fetches it: the nix job keeps the file
in the Actions cache, keyed by `flake.lock`, and adds it to the store
before the build (`.github/runner/seed-claude-code.sh`). On a hosted runner the
nix job also keeps the Nix store in the Actions cache
(`nix-community/cache-nix-action`), keyed by `flake.nix`, `flake.lock`,
`nix/` and `package-lock.json`: each run restores main's newest copy, and a
push to main whose key is new saves the store as the last step left it
(the run's builds rooted, the rest collected) and removes the older copies.
Without it, the flake check fetched and built for about 15 minutes. The host-images jobs pick their "Make room" step by where they
run.
