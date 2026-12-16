# Lyrica

Lyrica is an AI agent with long-term memory. It runs on a server that you
control, and you use it from a web browser.

- **Memory.** The agent keeps pages of short lines about what it learns. A new thread
  can continue the work of an old thread.
- **Code.** The agent edits a Git repository, runs the checks and gives
  work to subagents.
- **Machines.** The agent runs commands on your other computers through
  SSH, and on Proxmox nodes.
- **Web.** The agent searches the web and reads pages.
- **Local models.** Text, image, video and speech models run on your own
  GPUs. Cloud models are optional.
- **Privacy.** Each user has encrypted databases. Private memory never goes
  to a cloud model.

This repository uses the name Lyrica for two things:

- The **Lyrica harness** is the software.
- **Lyrica** is the default agentic persona. The [persona files](persona/)
  give the agent its voice, its values and its point of view.

The harness does not depend on the persona
([principle 9](PRINCIPLES.md#9-the-persona-is-about-the-agent-not-the-harness)).
An administrator can change the agent name. The persona stays the same.

<a id="running-the-harness"></a>

## Installation

The harness runs on NixOS, Debian and Ubuntu.

1. Install the harness. The
   [getting-started guide](docs/guides/getting-started.md) gives the steps.
2. Open the setup page in a browser. As an alternative, run
   `lyrica admin init` on the server.
3. Connect a model. Use a model on your own network or a cloud provider.

The guide also tells you how to update the harness, go back to the
previous release and make backups.

These parts are optional:

| Function | Guide |
| --- | --- |
| Models on your own GPU | [Model hosts](docs/guides/model-hosts.md) |
| Web search with SearXNG | [SearXNG](docs/guides/searxng.md) |
| Wikipedia without the internet | [Offline Wikipedia](docs/guides/wikipedia.md) |
| NixOS packages, options and flakes | [mcp-nixos](docs/guides/nixos-mcp.md) |
| eBay listings | [eBay MCP server](docs/guides/ebay-mcp.md) |
| A desktop app for your model hosts, without `lyricad` | [Lyrica Local](docs/guides/local-client.md) |

## Architecture

The harness has three parts:

| Part | Function |
| --- | --- |
| `lyricad` | One daemon on one server. It runs all conversations and owns all databases. |
| Web interface | The browser application. `lyricad` serves it. |
| Model host | An optional GPU machine. It supplies local models to `lyricad`. |

```mermaid
flowchart LR
  browser["Web interface<br/>in the browser"]
  term["lyrica chat, lyrica mem<br/>in a terminal"]

  subgraph server["Lyrica server"]
    subgraph lyricad["lyricad, one Node process"]
      api["HTTP API and<br/>event streams"]
      pi["Pi sessions with the<br/>Lyrica extension"]
      core["core: keys, users, stores,<br/>model router, workspace"]
      sched["Scheduler"]
    end
    dbs[("Encrypted SQLite<br/>databases")]
    sandbox["Sandbox,<br/>one for each thread"]
    home[("Encrypted home<br/>workspace")]
  end

  hosts["Model hosts"]
  cloud["Cloud models"]
  machines["Your machines<br/>SSH, Proxmox"]
  services["SearXNG, Kiwix,<br/>MCP servers"]

  browser -- "HTTPS" --> api
  term -- "Unix socket" --> api
  api --> pi
  sched --> pi
  pi --> core
  core --> dbs
  core -- "tool calls" --> sandbox
  sandbox --> home
  core -- "tool calls" --> machines
  core -- "mutual TLS" --> hosts
  core -- "general threads only" --> cloud
  core --> services
```

### lyricad

`lyricad` is the only process that runs continuously
([principle 8](PRINCIPLES.md#8-small-surface-held-to-a-budget)).
[docs/daemon.md](docs/daemon.md) gives the details.

- **Agent.** `lyricad` includes [Pi](https://github.com/badlogic/pi-mono)
  through the Pi SDK. Each active thread is a Pi session object in the
  daemon. It is not a separate `pi` process.
- **Pi.** Pi supplies the agent loop, the model providers, the tools and
  compaction ([principle 3](PRINCIPLES.md#3-lean-on-pi)).
- **Lyrica extension.** The extension adds the persona, context assembly,
  the memory tools, delegation and sleep.
- **Scheduler.** The scheduler starts sleep, routines and wake-ups.
- **Access.** `lyricad` serves the web interface. The operator selects who
  can connect: this machine only, the LAN, a Tailscale node that `lyricad`
  runs, or Caddy.

### One turn

Each user message follows the same sequence. The sequence does not depend
on the model.

```mermaid
sequenceDiagram
  participant U as Web interface
  participant D as lyricad
  participant X as Lyrica extension
  participant M as Model router
  participant L as Model
  participant T as Sandbox or machine

  U->>D: Message
  D->>X: Start the turn
  X->>X: Find topics, recall memory
  X->>D: Persona, WAKE, pages, recall, time
  D->>M: Model call for this thread
  M->>L: First permitted model in the list
  L-->>D: Reply or tool calls
  loop Until the model sends a reply
    D->>T: read, write, edit, bash
    T-->>D: Result
    D->>M: Next model call
    M->>L: Same model
    L-->>D: Reply or tool calls
  end
  D-->>U: Event stream
  D->>D: Save the entries in the database of the pool
```

- The system prompt changes only when its contents change. Recall and the
  time are in a separate message for each turn. Thus the model provider can
  cache the start of the prompt ([extension/README.md](extension/README.md)).
- The agent can give work to subagents and start child threads
  ([docs/delegation.md](docs/delegation.md)). A subagent cannot get more
  access than its parent has.

### Memory

Memory has four layers ([docs/memory.md](docs/memory.md)):

| Layer | Contents |
| --- | --- |
| Thread | The text of one conversation |
| Page | One subject, as short lines. Each line is one fact with its source |
| WAKE | A summary of the current situation |
| Journal | Reflection and dreams |

```mermaid
flowchart BT
  threads["Threads"]
  pages["Pages"]
  wake["WAKE"]
  journal["Journal"]

  threads -- "cited by" --> pages
  pages -- "cited by" --> wake
  pages -. "can cite all layers" .-> journal
```

Each layer cites the layer below it by ID. Thus you can trace each memory
back to the conversation that it came from
([principle 5](PRINCIPLES.md#5-memory-is-reconstruction-invest-in-the-curator-not-the-ledger)).

The agent writes lines during a conversation. Recall uses full-text search
and search by meaning together, and runs on the first message of a thread.
A project has its own memory. The two indexes are in the encrypted
database.

### Sleep

Sleep keeps the memory of one pool in order
([docs/sleep.md](docs/sleep.md)). By default, it runs each night for each
pool that has new activity. Sleep has three steps:

1. **Tidy.** Sleep adds what the pages do not have, merges duplicate lines
   and corrects lines that changed. It can ask the user a question.
2. **Dream.** Sleep writes the journal and proposals to change the persona.
   Nothing else reads the journal.
3. **Wake.** Sleep writes WAKE again.

Sleep does not start a conversation. Its results stay in the sidebar.
An administrator must approve each change to the
persona.

### Privacy and the cloud boundary

Each user has a **general** pool and a **private** pool of memory. Each pool
has its own database, and the key of the user encrypts the two databases.
The structure of the code makes the boundaries. Instructions to the model
do not
([principle 2](PRINCIPLES.md#2-one-operator-one-server-simple-boundaries)).

| Thread | Reads | Writes | Models |
| --- | --- | --- | --- |
| General | `general.db` | `general.db` | Cloud and local |
| General, local-only | `general.db` | `general.db` | Local only |
| Private | `general.db` and `private.db` | `private.db` | Local only |

- **Databases.** Only `openThreadView` gives database handles to a
  conversation. Thus general code never has a private handle
  ([docs/contracts.md](docs/contracts.md#corestore-the-privacy-boundary-lives-here)).
- **Models.** All model calls go through one router in `core/models`. The
  Pi session of a private thread or a local-only thread contains no cloud
  models. Thus a conversation, a child thread, a compaction or a retry from
  that thread cannot use a cloud model ([docs/models.md](docs/models.md)).
- **Local-only threads.** The memory of a local-only thread stays in the
  general pool. The harness keeps that memory out of all work that can
  call a cloud model.
- **Disk.** The harness always encrypts memory text and thread text before
  it writes them to the disk.

The protection has limits
([DESIGN.md](DESIGN.md#storage-encryption-and-unlocking)):

- The harness protects each user from the other users. It does not protect
  a user from the operator.
- The root account on the server can read the data of a user whose
  databases are unlocked.
- An administrator who sets the password of a user can read the data of
  that user.
- Data that you send to a cloud model goes out of your server.

### Tools and the sandbox

The agent uses the Pi tools `read`, `write`, `edit` and `bash`. `lyricad`
has the unlocked keys, thus these tools do not run in `lyricad`. Each tool
call goes to one of two targets ([docs/workspace.md](docs/workspace.md)):

- **The sandbox.** The sandbox uses bubblewrap with all namespaces
  unshared. It contains only the folders that the thread can use and a small
  read-only system. It cannot find `lyricad`. The network switches of the
  thread give the sandbox its own isolated network. If the internet switch
  is off, the sandbox has no DNS.
- **A machine.** A tool call can name one of your computers. The call then
  runs there through SSH, or on a Proxmox node through the Proxmox API. If
  the connection fails, the call fails. It never runs on the server
  as an alternative.

The mode of the thread and its command rules control which actions need
your approval. The modes are Ask, Accept edits, Auto, Bypass permissions
and Plan.

### Model hosts

A model host is a Docker Compose stack on a GPU machine
([host/README.md](host/README.md)). You pair it with `lyricad` one time
([host/PAIRING.md](host/PAIRING.md)). After that, `lyricad` connects to it
with mutual TLS. A host supplies text, image, video and speech models.

```mermaid
flowchart LR
  lyricad["lyricad"] -- "mutual TLS" --> api
  subgraph host["Model host"]
    api["host-api"]
    subgraph models["Internal network"]
      servers["llama.cpp, vLLM, Maya,<br/>ComfyUI, sd.cpp, speech,<br/>Whisper, Koharu"]
    end
    fetch["fetch"]
  end
  internet(("Internet"))

  api --> servers
  api --> fetch
  fetch -- "model downloads" --> internet
```

- `host-api` reads each prompt. Thus it has no route to the internet.
- Only the `fetch` container can connect to the internet. It downloads
  model files.
- `lyricad` updates each host to the same build as its own.
- The GPU and the options that you select during installation control which
  model servers run ([docs/models.md](docs/models.md)).

## Repository layout

| Path | Contents |
| --- | --- |
| `core/` | Keys, users, encrypted stores, migrations, the model router, the workspace |
| `extension/` | The Lyrica extension for Pi: context, memory tools, delegation, sleep |
| `daemon/` | `lyricad`: the HTTP API, the local socket, the scheduler, web access |
| `daemon/deploy/` | `install.sh`, the systemd units, the updater |
| `web/` | The web interface and its Playwright tests |
| `host/` | The model host stack |
| `local/` | Lyrica Local, the desktop client for model hosts (Rust) |
| `nix/` | The NixOS modules, the package and the sandbox tools |
| `persona/` | The seed of the default persona. The first run imports it. |
| `evals/` | Continuity scenarios and the friction log |
| `bin/lyrica` | The command line: `serve`, `admin`, `chat`, `mem`, `dev`, `version`, `smoke-test` |
| `docs/` | Component documents, operator guides and briefs |

## Development

Read [AGENTS.md](AGENTS.md) first. These documents give the rules and the
design:

| Document | Contents |
| --- | --- |
| [PRINCIPLES.md](PRINCIPLES.md) | The reasons for the design |
| [docs/architecture.md](docs/architecture.md) | A map of the code: the parts, the connections, where data is kept, where to start reading |
| [DESIGN.md](DESIGN.md) | The agreed design |
| [docs/contracts.md](docs/contracts.md) | The interfaces between components |
| [docs/](docs/) | One document for each component |
| [docs/briefs/](docs/briefs/) | Planned work |
| [docs/guides/ci-runners.md](docs/guides/ci-runners.md) | How to set up a machine that runs the checks |

Run the checks:

```sh
npm install
npm run typecheck
npm test          # unit tests
npm run evals     # continuity scenarios
```
