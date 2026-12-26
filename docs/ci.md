# CI

At this time, each workflow runs on the hosted runners of GitHub
(`ubuntu-latest`). Runs waited in a queue behind the runners of the owner.
The repository is public, thus hosted minutes cost nothing.

Most of this page describes the self-hosted runners, which no workflow uses
at this time. "Switching runners" below tells you how to move between the
two.

## The runner

### The VM

The runner is a dedicated Ubuntu 24.04 VM (the same release as
`ubuntu-latest` of GitHub) with the label `lyrica-ci`.

- It has approximately 4 cores, 8 GB of memory and 150 GB of disk.
- The ROCm image build needs approximately 45 GB of free space. The
  containerd store of Docker keeps the 12 GB of compressed layers adjacent
  to the 30 GB of unpacked layers.
- The installer of Ubuntu gives the root volume only a part of the disk.
  This command gives it the other part:
  `sudo lvextend -r -l +100%FREE /dev/ubuntu-vg/ubuntu-lv`.

**Test machines.** Each machine that runs the tests (the runner, the
machine of a developer, a NixOS test host) needs `openssl` and `bash` on
its PATH.

- Install the sandbox browsers on Debian or Ubuntu with
  `sudo env "PATH=$PATH" bash tools/install-browsers.sh`. The check job
  also installs Node in the tool prefix because the runner's Node is
  outside the sandbox mounts. The browser tests use synthetic loopback
  pages. They require both engines.
- `vitest.config.ts` runs the tests in UTC.
- `test-env.ts` clears the `GIT_AUTHOR_*` and `GIT_COMMITTER_*` identity
  that a Lyrica sandbox sets. Thus the commits that the tests make have the
  names of the tests there too.

### Setup

Run `.github/runner/setup.sh` as root. It installs Docker, a `runner` user
with passwordless sudo, and the runner as a systemd service.

The script asks for the registration token. You type the token; it is never
an argument, thus `ps` cannot show it. Get the token from the Settings of
the repository: Actions, Runners, New self-hosted runner.

**What the VM is for.**

- The jobs install their own packages with sudo. Thus the jobs can change
  the VM.
- needrestart only lists services. (It restarted the runner during a job
  one time.)
- apt waits for a maximum of 10 minutes for a busy dpkg lock.
- `setup.sh` and the check, e2e and nix jobs all set these two.
- The VM holds nothing else. It is never the lyricad machine (which holds
  the memory of the owner) or the model host (the host-stack job installs
  its own stack).

### The nix job

- The job installs Nix one time, with a pinned installer. Nix stays
  installed on the VM between runs.
- It builds on x86-64. For ARM it only evaluates the NixOS system
  (`system-aarch64` in `flake.nix`).
- It then runs `nix flake check` and the sandbox tests in "the sandbox with
  the NixOS tools" and "the browsers in the sandbox", which need the NixOS sandbox tools and closure
  (docs/daemon.md "On NixOS"). These check that a sandbox starts over a pool's
  Nix store that already holds the closure's store paths, sees only the closure
  in `/nix/store`, runs an unpatched program through the usual ELF loader, has
  the Rust toolchain, CMake, clang with libclang and pkg-config, and refuses
  tools from outside the closure.
- The other sandbox tests run in the check job with the tools of Ubuntu.
- `.github/runner/check-nix.sh` runs the flake check alongside the sandbox
  tests. After the tests pass, the step reports elapsed time, the age of
  the last output and two recent log lines every minute until Nix exits.
  The full log appears in a group at the end. The flake check has a
  40-minute limit and the whole step has 45 minutes. A failed dependency
  install, sandbox build or test stops the background check.
- If an install was cancelled before it was complete, the job stops and
  names the files that stay. The multi-user uninstall steps of the Nix
  manual remove them.
- A persistent runner keeps the last three generations of the
  `~/.local/state/nix/profiles/lyrica-ci` profile. It enables
  `keep-outputs` to retain build dependencies between runs.
- On GitHub-hosted runners only pushes to main save the Nix store.
  The profile keeps the current build and the npm archives needed to
  rebuild Lyrica when its source changes. Nix can collect other unused
  build dependencies. The cache action's 8 GiB target cannot remove
  paths that a profile still requires.

### Leftovers

A cancelled job can leave its test servers, browsers and sandbox helpers in
operation. A sufficient number of them use up the threads of the runner
user. Chromium then cannot start (`pthread_create: Resource temporarily
unavailable`, `spawn EAGAIN`).

- The check, e2e, nix and host-stack jobs start with
  `.github/runner/clear-leftovers.sh`.
- The script stops the processes of those types that belong to the runner
  user and whose parent is init or the systemd of the user. It also stops
  all processes below them. The processes of the running job descend from
  the runner, thus they are not stopped.
- The script logs the thread count of the user before and after.

When the host-stack job ends, it removes what it installed: the stack and
its volumes, the egress and updater units and rules, the folders and the
deploy key of the updater, and the daemon.json of Docker.

### Runner speed

The runners are on three machines of different speed.

- On them, the `check` and `e2e` jobs (the unit tests and the Playwright
  tests) need the extra label `lyrica-fast`. Thus they run only on the
  faster machines.
- On the slowest machine (4 cores), these jobs took two times as long. They
  timed out and were flaky.
- The other jobs run on any runner.
- To give a runner the label, use `--labels lyrica-ci,lyrica-fast` when you
  register it, or add the label in Settings, Actions, Runners.
- If no runner has `lyrica-fast`, these jobs wait in the queue.

### Which jobs run

One runner runs one job at a time.

- A new push to a pull request cancels the older runs of the pull request.
- Main runs only its newest merge. A main run that still waits for a runner
  gives way to the next merge. A run that already started completes.
- A first job, `changes`, reads the diff and runs only the jobs that the
  diff touches. On pull requests it also checks that every commit's author
  and committer email is a noreply or bot address (no personal emails). On
  main, it reads the diff from the last commit whose run passed. Thus merges
  that gave way are included.
- The other jobs show as skipped, which counts as passed.

| Job | Runs for |
|---|---|
| check and e2e | All changes but `docs/`, `local/` and Markdown files (for example `AGENTS.md`, `host/API.md` and each `README.md`). The harness reads the Markdown in `persona/` (the seed of the persona) and in `extension/src/` (the skills of the agent) at run time, thus those files count. |
| nix | The same, less `evals/` and the tests that the flake omits from its source: `web/e2e/` and each `test/` but `core/test/`, which contains the sandbox tests that the job runs. |
| host-stack | `host/` only, less its Markdown files |
| local | `local/`, the web files the client builds in or tests against (`web/src/app.css`, `web/src/icons.tsx`, `web/src/shared.json`), `.github/workflows/ci.yml` and `.github/runner/` (Lyrica Local). The other jobs skip a diff that is only `local/`. |

- A change below `.github/`, or a diff that cannot be read, runs all of them.
  The local job is the exception: of `.github/`, only `ci.yml` and
  `runner/` start it.
- A last job, `done`, always runs. It passes when none of the other jobs
  failed or was cancelled. Thus each run ends with a real result that
  passed. Before this, a run of only skips never woke the thread that
  waited for its pull request, and a docs-only pull request stayed open for
  a day.

### The check and e2e jobs

check (typecheck and unit tests) and e2e (the Playwright tests) run at the
same time.

- Together on one runner, they took approximately 14.5 minutes, of which 9
  were Playwright. Apart, each job sets up its own runner (apt, Node,
  `npm ci`, approximately one minute), and the run ends when the slowest
  job ends.
- The check, e2e and nix jobs run `npm ci` through
  `.github/runner/npm-ci.sh`. It builds the native addons against the
  headers that ship with Node. Without it, addons that build at the same
  time share one download of the headers, and a build can read a header
  file that is only partly written.

**Unit tests.**

- The unit tests are three jobs, `check (1)` to `check (3)`. Each runs a
  third of the test files (`npm test -- --shard=N/3`).
- Vitest divides the files by a hash of their paths. Thus a new file joins
  a shard automatically, and the lengths of the shards are not fully equal.
- The typecheck runs in the first job.
- Alone, the 195 files of that time (2026-11) took 4.6 minutes on one
  runner, which is 11 minutes of work on three workers.
- The four longest files are a third of that time: the children, projects
  and updater tests of the daemon, and the core sandbox tests.
- The job of a failed test is the job whose log names the file of the test.

**Playwright tests.**

- e2e is one job for each spec file: `e2e (chat)`, `e2e (messages)`,
  `e2e (workspace)`, `e2e (projects)`, `e2e (files)`, `e2e (models)`,
  `e2e (admin)`.
- Each job runs one `web/e2e/web-*.spec.ts` file at phone size and at
  desktop size. These are two Playwright projects that run at the same
  time, each with its own lyricad.
- The `files` job also runs the setup page.
- The tests of a spec run one after the other. Thus the longest spec sets
  the time of the e2e jobs. Each spec runs in approximately 2.5 minutes or
  less, so the e2e jobs end before the nix job, which sets the time of
  most runs.
- A spec that grows past that is cut in two, with a job of its own:

  | File | Contents |
  |---|---|
  | `web-chat.spec.ts` | The replies of a thread, routines, skills, images and clips, dictation and Read aloud |
  | `web-messages.spec.ts` | The menu and actions of a message, tool-call runs, child threads, models and modes |
  | `web-workspace.spec.ts` | The composer and header, search, memory, settings, accounts, project threads, sources |
  | `web-projects.spec.ts` | The home page, the sidebar, projects, the split view, sharing and sleep |
  | `web-files.spec.ts` | Project files, the Files panel, Auto-name, the file viewer, export and import |
  | `web-models.spec.ts` | Models: endpoints, tasks, text and image models, downloads, model hosts and their dashboard, cloud providers and plans |
  | `web-admin.spec.ts` | The phone check, web search, Administration, question and run cards, moving threads into projects, push, users, Reset, Status, updates and backup |

- A new spec file goes in `SPECS` (`web/playwright.config.ts`) and in the
  matrix of the e2e job. Each spec at each size has its own lyricad port;
  five specs fill a block of ten ports (17341 to 17350, then 17441 to
  17450).

- The job selects its projects with `E2E_PROJECTS`
  (`web/playwright.config.ts`). This also prevents the start of the other
  lyricads.
- When an e2e test fails, the run keeps its Playwright trace for 7 days as
  the artifact `e2e-traces-<spec>-<attempt>`
  (`npx playwright show-trace trace.zip`). It also prints the page snapshot
  of each failed test (`error-context.md`) in the log.

A weekly cron job removes Docker images and build cache that were not used
for a week.

### Room for the host image jobs

The host image jobs first check for room (`.github/runner/make-room.sh`):

| Build | Free space |
|---|---|
| ROCm | 45 GB |
| ComfyUI CUDA | 40 GB |
| Speech server | 30 GB |

- If there is less space, the jobs clear the build cache and the unused
  images of Docker. If that is not sufficient, they fail and give the free
  space.
- After a ComfyUI build, they clear the build cache and its base image
  again. Thus the other jobs of the runner keep their room.

## Where it sits on the network

Each job, and each package that a job installs, runs as root on the VM. The
machines adjacent to it hold the memory of the owner and the model host.
Thus the VM reaches the internet and nothing else.

- `setup.sh` installs `lyrica-ci-firewall`, an nftables table that is
  applied at boot before the runner starts.
- On the uplink, the table rejects 10.0.0.0/8, 172.16.0.0/12,
  192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 and fc00::/7. The
  exceptions are DNS to the configured resolvers, and DHCP.
- Replies to connections that were opened to the VM, such as SSH from the
  LAN, still go out.
- The bridges of Docker are other interfaces. Thus the containers of the
  jobs still reach each other.
- A job has root and could remove that table. Thus the same rules on the
  hypervisor (the firewall of Proxmox for the VM) or a separate VLAN are
  stronger.
- The VM never joins the tailnet.

## Who can run code on it

Each job runs the code of the branch that it checks, with root on the VM.

- The token of the workflows is read-only. There is one exception: the
  Prebuilt images job can write packages (below). This applies to a push, a
  run that a person starts, and a pull request from a branch of this
  repository.
- The repository is public. Thus any person can open a pull request from a
  fork.
- The run of a pull request uses the workflow files from its own branch.
  Thus a fork can name `lyrica-ci` in any workflow, independently of the
  workflows on `main`.

Thus the boundary is a repository setting, not the workflows.

**Settings to keep** (Settings, Actions, General):

- Set "Approval for running fork pull request workflows from contributors"
  to "Require approval for all external contributors". The person who
  approves a run first reads its changes below `.github/`.
- Keep "Workflow permissions" at "Read repository contents".
- Keep "Allow GitHub Actions to create and approve pull requests" off.

**More rules.**

- An approved run can still name the runners in its own copy of a workflow.
  A personal repository has no runner groups to restrict them. Thus, while
  the repository is public and no workflow uses the runners, remove them
  from the repository (Settings, Actions, Runners).
- No workflow uses `pull_request_target`.
- Any branch that is pushed to this repository can contain a workflow that
  asks for `packages: write` and pushes any tag. Thus the Prebuilt images
  have exactly the trust that pushes to the repository have. This is the
  same trust as for the code from which hosts update.

## Prebuilt images

### What is built

`prebuilt-images.yml` builds these images:

- the llama.cpp, sd-server and whisper-server images for the CMP 100-210
- ComfyUI on CUDA
- the two CUDA flavours of the Kokoro speech server
- the two CUDA flavours of the Qwen3-TTS speech server
- Headless Koharu (host/README.md). Its first tag was built on the machine
  of the operator and pushed manually.
- Strata, for compute capability 7.0 (host/README.md)

The workflow runs when `host/llamacpp/`, `host/sdcpp/`, `host/whispercpp/`,
`host/comfyui/`, `host/speech/`, `host/speech-qwen/`, `host/koharu/`,
`host/strata/`, `host/prebuilt.sh` or the workflow
file changes.

1. Each job first calculates the tag of its image. The tag is a hash of the
   folder of the image and its CUDA list (`prebuilt.sh`).
2. The job asks the registry for the tag without a login (the packages are
   public).
3. A tag that is already published is the same image. Thus the job stops
   there, in less than one minute.

Only a change to the folder or the CUDA list of an image compiles.
llama.cpp and whisper.cpp for six CUDA capabilities take 40 to 60 minutes
each on a hosted runner. sd-server takes approximately 20 minutes.

### Who publishes a tag

The run that first builds a new tag publishes it. That run is one of these:

- a push to `main`
- a run that a person starts on a branch (Actions, Prebuilt images, Run
  workflow)
- a pull request from a branch of this repository

That run logs in to the registry that `prebuilt.sh` names, with the token
of the job, which can write packages there. It pushes the image. Thus main
finds the tag after the merge and does not compile it again.

- The pull request of a fork gets a read-only token, independently of what
  the workflow asks. It only builds.
- Sometimes a pull request publishes a tag and then changes the image
  again. The first tag stays in the registry and is not used, because hosts
  ask only for the tag that their own checkout calculates.
- Hosts pull without a sign-in, so each package must be public. The first
  push can create a package as public (as on 2026-12-25) or as private.
  After it, look at the package on GitHub. If it is private, make it public
  one time (its settings, Change visibility). If you do not, hosts build
  their own image, and each CI run compiles again.

### Other image workflows

- `host-images.yml` builds the ComfyUI image for AMD (ROCm) when its folder
  or `compose.amd.yaml` changes. It only builds; it never publishes. AMD
  hosts build that image themselves.
- `starters.yml` checks every starter file (`host/starters/`) against
  Hugging Face and Civitai. It is its own workflow. Thus a starter change
  builds no image.

## Switching runners

Switch runners only with the approval setting above in place.

- To move a workflow back to the self-hosted runners, set the `runs-on` of
  each job to `lyrica-ci`. Set that of the `check` and `e2e` jobs to
  `[lyrica-ci, lyrica-fast]`.
- To move a workflow to the runners of GitHub, set them to `ubuntu-latest`.

**On a hosted runner:**

- The "Stop what earlier jobs left running" step finds nothing.
- The nix job installs Nix on each run.
- The nix job also keeps the Nix store in the Actions cache
  (`nix-community/cache-nix-action`). The key is made from `flake.nix`,
  `flake.lock`, `nix/` and `package-lock.json`.
- Each run restores the newest copy of main. A push to main with a new key
  saves the store as the last step left it (the builds of the run rooted,
  the other items collected) and removes the older copies.
- Without this cache, the flake check fetched and built for approximately
  15 to 25 minutes.
- The local job keeps Cargo's downloads and `local/target` in the Actions
  cache. The key is made from the rustc version and `local/Cargo.lock`, so
  the dependencies compile again only when one of them changes. It builds
  without incremental files, which a fresh runner never uses.
- The local job builds the release profile only on a push to main. A pull
  request runs format, lints and tests.
- The host-images jobs select their "Make room" step by the location where
  they run.
