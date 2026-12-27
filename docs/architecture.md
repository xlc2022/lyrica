# Architecture map

This map lists the entry points, connections, storage locations and
security boundaries of Lyrica's components. For a diagram of the
system, see [How Lyrica works](overview.md).

| Topic | Reference |
| --- | --- |
| Design principles | [Principles](../PRINCIPLES.md) |
| Accepted decisions | [Design](../DESIGN.md) |
| Interfaces between components | [Contracts](contracts.md) |
| Implementation details | [Component documentation](./) and each component's README |
| Controls and interaction patterns | [Interface guide](ux.md) |
| Installation and everyday use | [User guides](guides/README.md) |

## The parts

Each component has a directory and an entry point.

| Part | Folder | What it is | Where it runs | Entry point |
| --- | --- | --- | --- | --- |
| `lyricad` | `daemon/`, with `core/` and `extension/` | One Node process. It runs all conversations, owns all databases and serves the API. | The Lyrica server | `bin/lyrica.ts` (`serve`) → `daemon/src/lyricad.ts` (`Lyricad`) |
| Web interface | `web/` | React and Vite. `lyricad` serves the build from `web/dist`. | The browser | `web/src/main.tsx` → `App.tsx` |
| Command line | `bin/` | `lyrica serve`, `admin`, `chat`, `mem`, `dev`, `version`, `smoke-test` | The Lyrica server | `bin/lyrica.ts` |
| Model host | `host/` | A Docker Compose stack: `host-api`, `fetch` and the model servers | A GPU machine | `host/src/main.ts` (`host-api`), `host/src/fetch/main.ts` (`fetch`) |
| Lyrica Local | `local/` | A native Rust desktop client for model hosts. It does not use `lyricad`. | The desktop of the user | `local/src/main.rs` |
| NixOS modules | `nix/`, `flake.nix` | The package and the modules for `lyricad`, a model host, Lyrica Local and the optional services | A NixOS machine | `flake.nix` (`nixosModules`) |

Two other directories hold the default persona and evaluation scenarios.

- `persona/` is the seed of the default persona. The first run imports it
  into `self.db` (`core/src/persona.ts`, DESIGN.md
  [Persona](../DESIGN.md#persona)).
- `evals/` holds the continuity scenarios (`npm run evals`). A failure is
  a signal to investigate conversation quality. It does not fail the build.

## Inside `lyricad`

`lyricad` runs three npm workspaces in one process. Each workspace can
import only those below it in the table.

| Layer | Folder | What it holds | Depends on |
| --- | --- | --- | --- |
| Daemon | `daemon/src/` | HTTP and SSE routes, sessions and login, thread hosting, the scheduler, web access, updates | extension, core, Pi (`hosted.ts` uses Pi's session types) |
| Extension | `extension/src/` | The Lyrica extension for Pi: context assembly, the memory tools, the workspace tools, the permission modes, delegation, child threads, sleep, the Claude plan bridge | core, Pi |
| Core | `core/src/` | Keys, users, encrypted stores, migrations, the model router, the workspace and the sandbox | Only Pi's MCP client (`pi-mcp`, in `core/src/workspace/mcp.ts`). No agent loop. |

The vocabulary that every layer and the web interface share (pools,
tasks, model references, permission modes, grants, message parts and
other small types, with pure constants such as `THREAD_TASKS`) is defined
once, in `core/src/types/` (`@lyrica/core/types`). That folder imports
nothing outside it and no Node or browser module, and its own
`tsconfig.json`, run by `npm run typecheck`, checks that. Core uses it
directly, and `core/src/index.ts` exports it for the extension.
`daemon/src/api.ts` re-exports it beside the request, response and event
shapes, which stay in `api.ts`.

The web interface imports from `daemon/src/api.ts` only: its types, and
the constants `STARTS_MAX` and `THREAD_TASKS` (`web/src/api.ts`). It also
imports five pure modules of core with no I/O: `mentions.ts`,
`models/settings.ts`, `workspace/terminal.ts`, `workspace/sudoers.ts` and
`workspace/machine-cleanup.ts`. It imports no other daemon or core code,
except through these and `core/src/types/`.

### One turn, in files

The [sequence diagram](overview.md#one-turn) follows a message from
the browser through the model and back. The steps below identify the
files involved in each part of the turn.

1. `daemon/src/routes/conversation.ts` receives the message. The request and event
   types are in `daemon/src/api.ts`.
2. `daemon/src/hosted.ts` (`ThreadHost`, `HostedThread`) holds the thread
   and its Pi session, and runs its turns and queued messages. Its event
   stream is in `daemon/src/hosted/stream.ts`, its permission cards in
   `hosted/permissions.ts`, and the marked messages on their way into a
   turn in `hosted/steering.ts`.
3. `extension/src/session.ts` (`openThreadSession`) makes the Pi session
   in memory, from the entries in the pool database.
4. `extension/src/index.ts` (`createLyricaExtension`) runs
   `before_agent_start`. It calls `assemble.ts` (prompt sections and
   budgets) and `memory.ts` (recall and memory sections).
5. `core/src/models/index.ts` (`Models`) selects the model through its
   router (`router.ts`) and gives the `fetch` for its endpoint (`fetchFor`). `extension/src/models.ts` streams
   the chat call through Pi's provider with that `fetch`.
6. Tool calls go to `extension/src/workspace.ts`, then to
   `core/src/workspace/` (the sandbox or a machine). Memory tools go to
   `extension/src/tools.ts`.
7. `daemon/src/messages.ts` turns the stored entries into the messages
   that the web interface shows. It also builds the live stream's
   `tool_end` and notice events (`toolEndEvent`, `noticeEvent`,
   `turnNoticeEvent`), which `HostedThread` emits.

## Boundaries

Each boundary is in the structure of the code, not in an instruction to
the model (principle 2). A change that crosses one of these needs PR
review.

| Boundary | What it keeps apart | Where the code enforces it | Details |
| --- | --- | --- | --- |
| Privacy | Private memory from general contexts | Only `openThreadView` in `core/src/store/memory.ts` gives a conversation its database handles. The extension refuses other views (`isThreadView`). | [contracts](contracts.md#corestore-the-privacy-boundary-lives-here), [memory.md](memory.md) |
| Cloud | Private and local-only threads from cloud models | Each model call goes through `Models` in `core/src/models/`. A private or local-only session contains no cloud model. | [contracts](contracts.md#coremodels-the-cloud-boundary-lives-here), [models.md](models.md) |
| Keys on disk | Memory and thread text from the disk | SQLCipher databases, the gocryptfs home, no logs of text | DESIGN.md [Storage](../DESIGN.md#storage-encryption-and-unlocking) |
| Sandbox | Tools from `lyricad` and its unlocked keys | `core/src/workspace/sandbox.ts`: bubblewrap with all namespaces unshared, pasta and nftables for the network (`net.ts`) | [workspace.md](workspace.md#where-the-tools-run) |
| Machines | `lyricad` from SSH servers | One sandboxed helper process for each SSH connection (`ssh-helper.ts`, `transport.ts`). Proxmox only through its API with a narrow token (`proxmox.ts`). | [workspace.md](workspace.md#machines) |
| Approvals | Actions from the model without a yes | The permission modes in `extension/src/workspace.ts`. The command rules in `core/src/workspace/rules.ts`, the suspect commands in `machines.ts`. The permission cards in `daemon/src/hosted/permissions.ts`. | DESIGN.md [Modes](../DESIGN.md#modes) |
| Login and origin | Other users and other sites from the API | The `__Host-` session cookie (`daemon/src/auth.ts`). `checkOrigin` refuses a state-changing request from another origin (`daemon/src/http.ts`). | [daemon.md](daemon.md), the comment at the top of `daemon/src/api.ts` |
| Outside content | Instructions in fetched text from the agent | `extension/src/outside.ts` marks the content | [workspace.md](workspace.md#outside-content) |
| Host network | Prompts from the internet | The model servers are only on the internal `models` network. `host-api` is also on `edge`, where the published ports arrive. `edge` has no masquerade, and `egress.sh` drops each new connection that `host-api` starts there, and each one that a container on an internal network starts to the machine. `fetch` alone is on `egress`, and `host/src/fetch/guard.ts` lets it connect to public addresses only. The optional `tailscale` container has its own route out, and reaches `host-api` only over an internal network. | `host/compose.yaml`, `host/compose.tailscale.yaml`, [host/README.md](../host/README.md), DESIGN.md [Model hosts](../DESIGN.md#model-hosts) |
| Lyrica Local | The client from the rest of the desktop | Landlock (TCP to port 7236 only) and namespaces for commands (`local/src/sandbox.rs`) | [local/README.md](../local/README.md#confinement) |

## Connections

This table lists each connection that crosses a process or a machine.

| From | To | How | What crosses it |
| --- | --- | --- | --- |
| Browser | `lyricad` | HTTPS, in one of four modes (`daemon/src/web/access.ts`): Direct on port 7340, the own tailscaled of the harness through `tailscale serve` to loopback 7342, the built-in Caddy, or External (a listener behind a proxy elsewhere). `fetch`, one `EventSource` for each open thread and one for each signed-in user. | Messages, settings, files |
| `lyrica chat`, `lyrica mem` | `lyricad` | Unix socket `/run/lyrica-clients/lyricad.sock`, or `<home>/lyricad.sock` | The same API, with a Lyrica login |
| `lyricad` | Model host | Mutual TLS to port 7236, with the pinned key of the host (`core/src/models/host.ts`). Tailnet hosts go through the loopback proxy of the harness tailscaled (`core/src/models/tailnet.ts`). | Prompts, images, clips, audio |
| `lyricad` | Cloud models | HTTPS: OpenRouter, the Claude Console, cloud image services. The Claude plan runs Claude Code as a child process (`extension/src/claude-plan/`). Codex runs in the sandbox (`core/src/models/codex.ts`). | General threads that are not local-only, only |
| `lyricad` | Sandbox | bubblewrap child processes. The sandbox reaches credentialed services only through the relay (`core/src/workspace/relay.ts`). | Tool calls and their output |
| `lyricad` | Machines | SSH through the helper, or the Proxmox API | Commands, files |
| `lyricad` | SearXNG, Kiwix | HTTP on loopback: 8888 and 8889. SearXNG goes out through the SOCKS port 1058 of `lyricad`. That port goes through Mullvad when its switch in Administration is on (`core/src/workspace/mullvad.ts`). | Search queries, articles |
| `lyricad` | MCP servers | Pi's MCP client (`extension/src/mcp.ts`, `core/src/workspace/mcp.ts`). For example mcp-nixos on 127.0.0.1:8001. | Tool calls |
| `lyricad` | Updater | Root's `lyrica-update` reads requests from a folder that only `lyricad` writes. It reads health and drains over `update.sock` (`daemon/src/updates.ts`, `daemon/deploy/updater/`). | A commit to install |
| `lyricad` | Built-in Caddy | Caddy's admin socket. `lyricad` writes the whole JSON configuration (`daemon/src/web/caddy.ts`). | Configuration |
| `host-api` | Model servers | The internal `models` network: llama.cpp in router mode, vLLM, Maya and Strata through `host/vllm/supervisor.py`, ComfyUI, sd.cpp, the speech servers, whisper.cpp, Koharu (`host/src/backends.ts`, `comfy.ts`, `koharu.ts`, `speech.ts`) | Prompts and results. Never the Docker socket. |
| `host-api` | `fetch` | The internal `fetch-api` network (`host/src/downloads.ts`) | Download requests. No prompts. |
| `fetch` | Internet | The `egress` network. HTTPS to public addresses only, each redirect checked (`host/src/fetch/guard.ts`, `net.ts`). | Model files into `<models>/lyrica/` |
| `host-api` | Host updater | A request file in `/var/lib/lyrica-host-update/inbox` (`host/src/updates.ts`, `host/update.sh`) | An `update/…` tag, a commit, or both. Or new models folders, or a list of engine IDs. |
| `tailscale` container (optional) | Tailnet | Its own `tailnet` network. It passes port 7236 through to `host-api` and serves the dashboard and API access on 443 (`host/compose.tailscale.yaml`). | Mutual TLS stays end to end |
| Lyrica Local | Model host | Mutual TLS, paired as one more client (`local/src/tls.rs`, `pairing.rs`, `host.rs`). Only the routes that host/API.md marks "Used by Lyrica Local". | Prompts, images |
| Operator's programs | Model host | API access: a third TLS listener (7444 in the container, 7237 on the LAN), with a key, for one model (`host/src/api-access.ts`, `host/compose.lan.yaml`). It listens only while API access is on. | Prompts of the operator only |

## Data, secrets and caches

### On the Lyrica server

`LYRICA_HOME` is `/var/lib/lyrica` on Debian and on NixOS.

| Location | Contents | Protection |
| --- | --- | --- |
| `self.db` | Persona and its revisions, global settings, the user index (logins, administrator flags, profiles, password-wrapped data keys, recovery copies), shared endpoints, the key and certificate that model hosts recognise (`host_identity`) | SQLCipher, under the `lyricad` passphrase |
| `users/<id>/user.db` | Settings, endpoints and their API keys, model presets, machines and their SSH keys, Git accounts and tokens, MCP servers, delegation records | SQLCipher, under the data key of the user |
| `users/<id>/general.db`, `private.db` | One pool each: threads, entries, pages, lines, WAKE, journal, skills, the full-text and vector indexes | SQLCipher, under the data key of the user |
| `users/<id>/home.crypt/` | The encrypted home workspace. It is mounted at `users/<id>/home/` while the user is unlocked. It holds one folder for each thread (`threads/`), uploads, the Nix store of each pool (`nix/`), `codex/` and `claude-plan/` (the Claude Code sign-in and transcripts). | gocryptfs |
| A tmpfs under `LYRICA_HOME` | The lasting `/tmp` of each thread (`THREAD_TMP` in `daemon/src/lyricad.ts`) | Memory only |
| lyricad's cgroup (`/sys/fs/cgroup/…/lyricad.service`) | `daemon` (lyricad) and `sandboxes/<user>:<thread>`, each thread's commands under a `memory.high` (`core/src/workspace/cgroups.ts`) | No data, only memory limits and use |
| `credentials/` | The saved passphrase and saved data keys, when "save credentials" is on (`core/src/credentials.ts`) | Sealed with systemd credentials, to the TPM where one exists |
| `web-external.json` | The settings of the extra listener (Direct or External), with its TLS private key (`ExternalListener` in `daemon/src/web/access.ts`) | Plain file, mode 0600 |
| `web-front`, `web-front-names` | Which proxy is in front, and its names, for the listeners before unlock | Plain files, mode 0600 |
| `/opt/lyrica/releases/<commit>`, `/opt/lyrica/current` | Read-only builds of each release | No user data |
| `/opt/lyrica/tools` | The tool prefix that each sandbox mounts read-only | No user data |
| `/var/lib/lyrica-snapshots` | Snapshots that the updater makes before an update | The databases stay encrypted |
| `/var/lib/lyrica-tailscale`, `/var/lib/lyrica-caddy` | The state of the own tailscaled of the harness, and Caddy's certificates | Files of the service user |
| `/etc/lyrica/deploy-key` | The read-only deploy key of the updater, when the repository needs SSH | Root only |

`core/README.md` ("On disk") and [memory.md](memory.md#storage) have the
details. The migrations of all databases are in `core/src/migrations.ts`.

### On a model host

| Location | Contents |
| --- | --- |
| The models folder (`MODELS_DIR`, default `/srv/models`) and extra ones (`MODELS_EXTRA`, at `/models-extra/<n>`) | Model files, read as one through `host/src/folders.ts` (an ID never names a folder). `host-api` mounts them read-only. `fetch` writes only to their `lyrica/` subfolders, and only into a folder whose marker is there. |
| The `data` volume | The key and certificate of the host, `state.json` (the paired clients and their certificates, the hash of the dashboard password, GPU and model settings; no prompt text, no tokens), recipes and custom workflows |
| The `serving`, `maya-packs` and status volumes | What the model servers load, Maya's packed models, the status files of the servers |
| `/etc/lyrica-host/` | The deploy key and GitHub's host key for the updater |
| `/var/lib/lyrica-host-update/` | The updater's inbox, status and current checkout |

The serving containers log nothing (DESIGN.md, "No prompt logs and no
Docker socket"). Lyrica Local sends a [cleanup request](../host/API.md#forget)
when the user deletes a chat, locks the app or quits. The request leaves
models loaded. See [host cache retention](guides/local-client.md#host-data).

### Lyrica Local

The [encrypted store](../local/README.md#the-folder) lives in
`.lyrica-local/` beside the executable. It holds a header and sealed
records for settings, hosts, chats and files (Argon2id and
XChaCha20-Poly1305). [Exports and any retained originals](guides/local-client.md#files)
are unencrypted files outside the store.

## Start reading here

Each list starts with the document, then the code in the order to read
it.

### The daemon (`lyricad`)

- [docs/daemon.md](daemon.md): starting and unlocking, login, threads, the
  event stream, files, web access, deployment.
- `daemon/src/api.ts`: every route, request, response and event type.
  The shared vocabulary it re-exports is in `core/src/types/`.
- `daemon/src/routes.ts`: every route, put together in the order they
  are matched. The routes themselves are in `daemon/src/routes/`, one
  module per area: `auth.ts` (state, unlock, login, the signed-in user),
  `models.ts`, `workspace.ts` (including the Files panel and changes),
  `threads.ts` (the thread list and a thread's settings),
  `conversation.ts` (messages, questions, the queue, uploads),
  `speech.ts`, `sleep.ts`, `memory.ts`, `transfer.ts`, `admin.ts`,
  `skills.ts` and `artifacts.ts`. `routes/context.ts` holds what every
  module gets from `apiRoutes`; `shared.ts` and `thread-helpers.ts` hold
  the helpers that several modules use. `daemon/src/http.ts`: the router.
- `daemon/src/lyricad.ts`: what starts, and the services that it holds.
- `daemon/src/hosted.ts`: one hosted thread and its turns. `HostedThread`
  coordinates three parts in `daemon/src/hosted/`: `stream.ts` (the event
  stream, its replay buffer and what is being written), `permissions.ts`
  (the permission cards, live and held) and `steering.ts` (marked messages
  on their way into a turn).
- `daemon/src/children.ts`, `wakeups.ts`, `routines.ts`, `watch.ts`:
  child threads, wake-ups, routines and watching.
- `daemon/src/web/access.ts`, `caddy.ts`, `daemon/src/tailnet.ts`: how
  the web interface is reached.

### The agent loop (the extension)

- [extension/README.md](../extension/README.md), then
  [docs/contracts.md](contracts.md#extension).
- `extension/src/session.ts`: the Pi session of a thread.
- `extension/src/index.ts`: `before_agent_start` and the system prompt.
- `extension/src/assemble.ts`, `context.ts`, `top.ts`: the prompt
  sections, the context meter, the message of each turn.
- `extension/src/workspace.ts`, `images.ts`, `look.ts`, `web.ts`, `mcp.ts`:
  the tools.
- `extension/src/repair.ts`, `syntax.ts`, `gate.ts`, `outside.ts`: tool
  call repair, syntax checks, which tools a session offers, outside
  content.

### Memory and sleep

- [docs/memory.md](memory.md) and [docs/sleep.md](sleep.md). DESIGN.md
  [Memory](../DESIGN.md#memory).
- `core/src/store/schema.ts`, `caps.ts`: the tables and the caps.
- `core/src/store/memory.ts`: `openThreadView`, `openOwnerView` and the
  scope of a thread.
- `core/src/store/pool.ts`: `PoolReader` and `PoolStore`.
- `extension/src/memory.ts`, `tools.ts`: recall, and `remember`,
  `recall` and `read_memory`.
- `daemon/src/embedder.ts`, `core/src/store/vector-cache.ts`,
  `core/src/models/rerank.ts`: recall by meaning and the optional
  reranker.
- `extension/src/sleep.ts`, `core/src/store/sleep-prompt.ts`: the sleep
  cycle.

### Models and the router

- [docs/models.md](models.md). DESIGN.md
  [Models and endpoints](../DESIGN.md#models-and-endpoints).
- `core/src/models/index.ts`: `Models`, the facade the rest of the
  harness calls: endpoints, plans, presets and columns, discovery, hosts'
  downloads and clean-up. Its parts:
  - `router.ts` (`ModelRouter`): the model for each task, fallbacks and
    the cloud boundary (`allowed`, `checkList`), and the image, video and
    lettering calls.
  - `store.ts` (`ModelStore`): self.db and user.db access, redirects and
    retiring offerings.
  - `ledger.ts` (`UsageLedger`): call records, usage and speeds.
  - `plan-limits.ts` (`PlanLimits`): plans at their usage limit.
  - `catalog.ts`, `errors.ts`, `checks.ts`: the catalog's types and row
    readers, the errors, and input checks.
- `core/src/models/host.ts`, `tailnet.ts`: calls to model hosts.
- `core/src/models/library.ts`, `match.ts`, `identity.ts`: the text model
  library and the same model on different endpoints.
- `core/src/models/images.ts`, `videos.ts`, `speech.ts`, `koharu.ts`:
  the other tasks.
- `extension/src/claude-plan/`, `extension/src/plans.ts`: Claude on the
  plan of the user (DESIGN.md
  [Claude on the user's plan](../DESIGN.md#claude-on-the-users-plan)).

### Workspace, sandbox and machines

- [docs/workspace.md](workspace.md). DESIGN.md
  [Machines](../DESIGN.md#machines).
- `core/src/workspace/index.ts` (`Workspace`): what a thread can reach.
- `core/src/workspace/sandbox.ts`, `net.ts`, `relay.ts`: the sandbox and
  its network.
- `core/src/camoucat.cjs` starts the web browser for `browse.cjs` and
  `web-render.cjs`. [Browser installation](../tools/camoucat/README.md)
  covers the pinned browser and Node launcher.
  During handover, `daemon/src/hosted/browser.ts` connects the thread's
  live tab to `web/src/BrowserHandover.tsx`. The permission stream carries
  the request. Authenticated, uncached HTTP requests carry input and frames.
  The offline `page-preview.cjs` uses Chromium.
- `core/src/workspace/home.ts`: the encrypted home.
- `core/src/workspace/rules.ts`, `machines.ts`, `root.ts`: approvals,
  suspect commands, root steps.
- `core/src/workspace/ssh.ts`, `transport.ts`, `ssh-helper.ts`,
  `proxmox.ts`: machines.
- `core/src/workspace/jobs.ts`: background commands.

### Delegation and child threads

- [docs/delegation.md](delegation.md).
- `extension/src/delegate/`, `core/src/delegation.ts`: subagents.
- `extension/src/threads.ts`, `core/src/threads.ts`,
  `daemon/src/children.ts`: child threads.

### The web interface

- [docs/web.md](web.md), then [docs/ux.md](ux.md) before you change a
  control.
- `web/src/App.tsx`, `route.ts`: the shell and the hash routes.
- `web/src/api.ts`, `stream.ts`, `live.ts`: calls to `lyricad` and the
  event stream.
- `web/src/Shell.tsx`, `Thread.tsx`, `Composer.tsx`, `Messages.tsx`: the
  conversation. `drafts.ts` holds each thread's unsent text.
- `web/src/app.css`, `icons.tsx`, `ui.tsx`: the tokens, the icons and the
  shared controls. Lyrica Local copies the tokens and the icons.
- `web/e2e/`: the Playwright tests (AGENTS.md, "Checks").

### The model host

- [host/README.md](../host/README.md), [host/API.md](../host/API.md),
  [host/PAIRING.md](../host/PAIRING.md). DESIGN.md
  [Model hosts](../DESIGN.md#model-hosts).
- `host/compose.yaml` and the `compose.*.yaml` overlays: the containers
  and the networks. `host/install.sh` selects the overlays.
- `host/src/server.ts`: two of the listeners of `host-api` (mutual TLS on
  7443, published on the LAN as 7236, and the dashboard on
  127.0.0.1:7236). `host/src/api-access.ts` has the third (7444, published
  as 7237).
- `host/src/runtime.ts`, `backends.ts`: text models and their servers.
- `host/src/scheduler.ts`, `placement.ts`, `gpus.ts`: who gets each GPU.
- `host/src/images.ts`, `recipes.ts`, `comfy.ts`, `sdcpp.ts`: image and
  video models. `host/workflows/`: the templates.
- `host/starters/`: every starter, one JSON file each (image, text,
  companions, Headless Koharu), with a schema per folder and `check.ts`,
  which CI runs against the hubs. `host/src/starters.ts` reads and checks
  them.
- `host/engines.conf`, `engines.sh`, `src/engines.ts`: which engines a
  host has ([Engines](../host/README.md#engines)).
- `host/src/fetch/`: downloads.
- `host/src/dashboard/`: the dashboard of the host.

### Project Maya

- [host/README.md](../host/README.md#project-maya),
  [docs/briefs/maya-engine.md](briefs/maya-engine.md).
- `host/compose.maya.yaml` and `host/vllm/Dockerfile.maya` build the
  three language engines and the Flash vision encoder from pinned sources.
- `host/vllm/supervisor.py` (`ENGINE=maya`) packs and serves models.
  It uses Maya's DSpark calibration and caches the result in `maya-status`.
- `host/src/text-starters.ts` lists the text starters and `maya.ts`
  matches companion files, both from `host/starters/`. `placement.ts` and `scheduler.ts` handle serving
  settings and load progress. With no saved length, the host sizes
  the context for the available memory and the number of parallel chats.
  `backends.ts` checks Maya's reported context against the requested
  length before releasing a queued chat. Clients apply refusal ablation
  per request on copies that advertise it. Maya enables it by default
  when the direction is loaded and a client omits the choice.

### Strata

- [host/README.md](../host/README.md#strata),
  [docs/briefs/strata-engine.md](briefs/strata-engine.md).
- `host/compose.strata.yaml` and `host/strata/` (the image, and our patch
  that keeps a conversation from being read again).
- `host/vllm/supervisor.py` (`ENGINE=strata`) serves the models.
  `Scheduler.withEngine` picks them, and `placement.ts` sizes them.

### Headless Koharu (image text translation)

- [docs/briefs/headless-koharu.md](briefs/headless-koharu.md): the status
  of the work. [host/API.md](../host/API.md), "Headless Koharu".
- `host/koharu/`: the vendored backend, its patches and its Dockerfile.
  `host/koharu/NOTICE` names the source.
- `host/src/koharu.ts`: the host side. `core/src/models/koharu.ts`: the
  `lyricad` side. `extension/src/images.ts`: the `read` and `translate`
  actions of the image tool.
- `local/src/ui/translate.rs`: the Translate view of Lyrica Local.

<a id="lyrica-local-1"></a>

### Lyrica Local source

- [local/README.md](../local/README.md),
  [docs/guides/local-client.md](guides/local-client.md).
- `local/src/store.rs`, `state.rs`: the sealed store.
- `local/src/tls.rs`, `pairing.rs`, `host.rs`: the host client.
- `local/src/agent.rs`, `tools.rs`, `sandbox.rs`: the chat loop, its tools
  and the confinement.
- `local/src/theme.rs`, `icons.rs`, `local/src/ui/`: the window. A test
  compares `theme.rs` with `web/src/app.css`.

### Deployment, updates and NixOS

- [docs/daemon.md](daemon.md#deployment), DESIGN.md
  [Updates and self-editing](../DESIGN.md#updates-and-self-editing), the
  [getting started guide](guides/getting-started.md).
- `daemon/deploy/install.sh`: the Debian install. `daemon/deploy/*.service`:
  the units.
- `daemon/deploy/updater/`: `lyrica-update`, snapshots, rollback.
- `daemon/src/updates.ts`, `daemon/src/build.ts`: the side of `lyricad`,
  and the version from git.
- `nix/module.nix` (`services.lyrica`), `nix/package.nix`,
  `nix/sandbox-*.nix`: `lyricad` on NixOS.
- `nix/host-module.nix` (`services.lyrica-host`),
  `nix/local-client-module.nix` (`services.lyrica.localClient`),
  `nix/mcp-nixos-module.nix`, `nix/searxng.nix`, `nix/ebay-mcp.nix`,
  `nix/gpu-unlock.nix`, `nix/cmp-unlock.nix`: the other modules.
- `host/install.sh`, `host/update.sh`: the model host.

### CI

- [docs/ci.md](ci.md). The workflows are in `.github/workflows/`:
  `ci.yml` (the `changes`, `check`, `nix`, `host-stack`, `local` and
  `done` jobs),
  `host-images.yml`,
  `prebuilt-images.yml` and `starters.yml`.

## Keep this map current

This page describes what exists. A pull request updates it in the same
pull request when it does one of these:

- It adds, removes or renames a part, a folder in the tables above, or a
  file in a "Start reading here" list.
- It adds or changes a connection, a port or a boundary.
- It changes where data, secrets or caches are kept.

Do not add details here. Put them in the component document and link it.
