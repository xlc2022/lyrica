# Lyrica

Lyrica runs an AI agent on your own server, and you use it from your
browser. It remembers across conversations: you can plan a project in one
thread and pick up the next step in another without explaining everything
again. You can give it a repository and it will edit code, run checks and
delegate work. It can also work on your other machines, search the web, and
make images and speech with models on your own GPUs.

The software is the **Lyrica harness**. A fresh install comes with
**Lyrica, the default agentic persona**. The [persona files](persona/)
describe the agent's voice, values and point of view, and they are kept
separate from the code that runs it
([principle 9](PRINCIPLES.md#9-the-persona-is-about-the-agent-not-the-harness)).
An administrator can rename the agent without changing the persona.

<a id="running-the-harness"></a>

## Get started

The [getting-started guide](docs/guides/getting-started.md) covers
installing on NixOS, Debian or Ubuntu and opening your first chat. After
installing, open the setup page in a browser, or run `lyrica admin init` on
the server. Then connect a model: one on your own network or a cloud
provider. The guide also covers updates, rollback and backups.

Optional setup:

- [Run models on your own GPU](docs/guides/model-hosts.md) with a model host.
- [Turn on web search](docs/guides/searxng.md) with SearXNG. The NixOS module
  runs it by default, and on Debian and Ubuntu `install.sh` can run it in
  Docker.
- [Search and read Wikipedia offline](docs/guides/wikipedia.md) from a Kiwix
  ZIM file.
- [Look up NixOS packages, options and flakes](docs/guides/nixos-mcp.md)
  with mcp-nixos.
- [Search eBay listings](docs/guides/ebay-mcp.md) through eBay's MCP server.

## Architecture

The harness has three parts. **`lyricad`** is one daemon on one server that
runs every conversation and owns every database. The **web interface** is
the browser app that `lyricad` serves. **Model hosts** are optional GPU
machines that serve local models to it.

```mermaid
flowchart LR
  subgraph clients["Clients"]
    browser["Web interface<br/>React, in the browser"]
    term["lyrica chat / mem<br/>terminal, Unix socket"]
  end

  subgraph server["The Lyrica server"]
    subgraph lyricad["lyricad: one Node process"]
      api["HTTP API and<br/>event streams"]
      pi["Pi sessions, one per active thread,<br/>with the Lyrica extension"]
      core["core: keys, users, stores,<br/>model router, workspace"]
      sched["Scheduler: sleep,<br/>routines, wake-ups"]
    end
    dbs[("Encrypted SQLite<br/>self.db, user.db,<br/>general.db, private.db")]
    sandbox["bubblewrap sandbox<br/>per thread"]
    home[("Encrypted home<br/>workspace, gocryptfs")]
  end

  hosts["Model hosts<br/>GPU machines"]
  cloud["Cloud endpoints<br/>OpenRouter, plans, Claude Console"]
  machines["Your machines<br/>SSH, Proxmox"]
  services["SearXNG, Kiwix,<br/>MCP servers"]

  browser -- "HTTPS, SSE" --> api
  term --> api
  api --> pi
  pi --> core
  sched --> pi
  core --> dbs
  core -- "tool calls" --> sandbox
  sandbox --> home
  core -- "tool calls" --> machines
  core -- "mutual TLS" --> hosts
  core -- "general threads only" --> cloud
  core --> services
```

### lyricad

`lyricad` is the only long-running process
([principle 8](PRINCIPLES.md#8-small-surface-held-to-a-budget)). It embeds
[Pi](https://github.com/badlogic/pi-mono) through Pi's SDK, so each active
thread is a Pi session object inside the daemon, not a separate `pi`
process. Pi provides the agent loop, model providers, tools and compaction.
The Lyrica Pi extension adds the persona, context assembly, memory tools,
delegation and sleep ([principle 3](PRINCIPLES.md#3-lean-on-pi)).

`lyricad` also serves the web interface, runs the scheduler (nightly sleep,
routines and wake-ups), and decides how the server can be reached: only this
machine, directly on the LAN, through its own Tailscale node, or behind
Caddy. Details are in [docs/daemon.md](docs/daemon.md).

### One turn

Every user message goes through the same path, whichever model answers it.

```mermaid
sequenceDiagram
  participant U as Web interface
  participant D as lyricad
  participant X as Lyrica extension
  participant M as core/models router
  participant L as Model
  participant T as Sandbox or machine

  U->>D: message
  D->>X: start the turn
  X->>X: route topics, recall memory
  X->>D: persona, WAKE, pages, recall, time
  D->>M: call for this thread's task
  M->>L: first allowed model in the list
  L-->>D: reply or tool calls
  loop until the agent replies
    D->>T: read, write, edit, bash
    T-->>D: result
    D->>M: continue
    M->>L: next step
    L-->>D: reply or tool calls
  end
  D-->>U: streamed events
  D->>D: store entries in the pool's database
```

The system prompt stays byte-identical from turn to turn unless something in
it changes. Recall and the time arrive as a separate per-turn message, so
the prompt prefix stays cacheable
([extension/README.md](extension/README.md)). The agent can hand work to
subagents and start child threads ([docs/delegation.md](docs/delegation.md)).
A subagent never reaches more than its parent does.

### Memory and sleep

Each memory layer cites the one below it by ID, so you can always trace a
memory back to what was said
([principle 5](PRINCIPLES.md#5-memory-is-reconstruction-invest-in-the-curator-not-the-ledger)).

```mermaid
flowchart BT
  threads["Threads<br/>what was said"]
  notes["Notes<br/>one fact, event or decision each"]
  pages["Pages<br/>current understanding of one subject"]
  wake["WAKE<br/>where things stand"]
  journal["Journal<br/>reflection and dreams"]

  threads -- "cited by" --> notes
  notes -- "cited by" --> pages
  pages -- "cited by" --> wake
  notes -- "cited by" --> wake
  pages -. "anything" .-> journal
```

The agent writes notes during a conversation. Recall merges full-text
search with search by meaning, and both indexes live inside the encrypted
database ([docs/memory.md](docs/memory.md)). Each pool sleeps on its own
schedule, nightly by default, whenever it has new activity:

```mermaid
flowchart LR
  c["Consolidate<br/>notes into pages"] --> d["Dream<br/>journal, questions,<br/>persona proposals"] --> w["Wake<br/>write WAKE"]
```

Sleep never opens a conversation on its own. Its items wait in the sidebar,
and an administrator approves each persona change
([docs/sleep.md](docs/sleep.md)).

### Privacy and the cloud boundary

Each user has a **general** pool and a **private** pool of memory, in
separate databases, each encrypted with that user's own key. Boundaries
come from the structure of the code, never from instructions to the model
([principle 2](PRINCIPLES.md#2-one-operator-one-server-simple-boundaries)).

```mermaid
flowchart LR
  subgraph user["One user"]
    gen[("general.db")]
    priv[("private.db")]
  end
  gt["General thread"]
  lo["Local-only general thread"]
  pt["Private thread"]
  cloud["Cloud models"]
  local["Local models<br/>model hosts, custom endpoints"]

  gt -- "reads, writes" --> gen
  lo -- "reads, writes" --> gen
  pt -- "reads, writes" --> priv
  pt -- "reads only" --> gen
  gt --> cloud
  gt --> local
  lo --> local
  pt --> local
```

- `openThreadView` is the only code that hands out database handles for
  conversations, so general code never holds a private handle
  ([docs/contracts.md](docs/contracts.md#corestore-the-privacy-boundary-lives-here)).
- Every model call goes through one router in `core/models`. A private or
  local-only thread's Pi session holds no cloud models at all, so no
  conversation, child thread, compaction or retry from it can reach one
  ([docs/models.md](docs/models.md)).
- A local-only thread's memories stay in the general pool, but they are kept
  out of everything that may call a cloud model.
- Memory and thread text never reach disk unencrypted.

What this does and doesn't protect against: users are protected from each
other, not from the operator. Root on the running server can read an
unlocked user's data, and an administrator who sets a user's password can
read that user's data. Anything sent to a cloud model leaves your server
([DESIGN.md](DESIGN.md#storage-encryption-and-unlocking)).

### Tools and the sandbox

The agent uses Pi's `read`, `write`, `edit` and `bash`, but none of them run
inside `lyricad`, which holds the unlocked keys. Each call goes to an
execution target ([docs/workspace.md](docs/workspace.md)):

- **The sandbox:** bubblewrap with every namespace unshared. It sees only the
  thread's granted folders and a minimal read-only system, and it can't see
  `lyricad`. A thread's network switches give it an isolated network of its
  own, and with internet off it has no DNS at all.
- **A machine:** one of your computers over SSH, or a Proxmox node through
  its API, when a call names it. If SSH fails, the call fails. It never
  falls back to running locally.

The thread's mode (Ask, Accept edits, Auto, Bypass permissions or Plan) and
its command rules decide what asks first.

### Model hosts

A model host is a Docker Compose stack on a GPU machine that `lyricad`
pairs with and then reaches over mutual TLS ([host/README.md](host/README.md),
[host/PAIRING.md](host/PAIRING.md)). It serves text, image, video and speech
models, and host-api, which sees every prompt, has no route out.

```mermaid
flowchart LR
  lyricad["lyricad"] -- "mutual TLS" --> api
  subgraph host["Model host"]
    api["host-api<br/>no route out"]
    subgraph models["models network, internal"]
      servers["llama.cpp, vLLM, SGLang,<br/>ComfyUI, sd.cpp, speech,<br/>Whisper, Koharu"]
    end
    fetch["fetch<br/>model downloads"]
  end
  internet(("Internet"))

  api --> servers
  api --> fetch
  fetch --> internet
```

`lyricad` updates each host to match its own build. Which model servers run
depends on the GPU and the choices made at install
([docs/models.md](docs/models.md)).

## Repository layout

```text
core/          keys, users, encrypted stores, migrations, model router, workspace
extension/     the Lyrica Pi extension: context, memory tools, delegation, sleep
daemon/        lyricad: HTTP/SSE and local-socket API, scheduler, web access
daemon/deploy/ install.sh, systemd units, updater and rollback
web/           the web interface and its Playwright tests
host/          the model host stack for GPU machines
nix/           the NixOS module, package and sandbox tools
persona/       the default persona's seed, imported on first run
evals/         continuity scenarios and the friction log
bin/lyrica     one command: serve, admin, chat, mem, dev, version, smoke-test
docs/          component docs, operator guides and briefs
```

## Contributing

Start with [AGENTS.md](AGENTS.md). [PRINCIPLES.md](PRINCIPLES.md) explains
why the harness works the way it does, and [DESIGN.md](DESIGN.md) is the
agreed design. The interfaces between components are in
[docs/contracts.md](docs/contracts.md), and each component has its own doc
in [docs/](docs/). Planned work lives in [docs/briefs/](docs/briefs/). The
[CI runner guide](docs/guides/ci-runners.md) covers setting up a machine to
run the checks.

```sh
npm install
npm run typecheck
npm test          # unit tests
npm run evals     # continuity scenarios
```
