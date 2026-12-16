# How Lyrica works

The browser connects to one server. The server manages the encrypted
databases, runs conversations and sends model requests to the endpoints
you configure.

[One turn](#one-turn) · [Memory](#memory) · [Privacy](#privacy-and-the-cloud-boundary) ·
[Tools](#tools-and-the-sandbox) · [Model hosts](#model-hosts)

| Part | Function |
| --- | --- |
| `lyricad` | One daemon on one server. It runs all conversations and owns all databases. |
| Web interface | The browser application. `lyricad` serves it. |
| Model host | An optional GPU machine. It supplies local models to paired clients. |
| [Lyrica Local](guides/local-client.md) | A Linux desktop app with its own encrypted store. It connects directly to model hosts. |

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

  local["Lyrica Local"] -- "mutual TLS" --> hosts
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

## The server

The [daemon](daemon.md) serves the browser interface, schedules sleep
and runs routines. Each active thread runs in a
[Pi](https://github.com/badlogic/pi-mono) session. Pi manages the
conversation loop, calls tools and summarizes long conversations. The
Lyrica extension supplies the persona, memory and delegation tools.

## One turn

The daemon streams the response to the browser while the session is active.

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
  X->>X: Select topics and retrieve memory when due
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

Keeping the time and retrieved memories in a separate message lets
the model provider reuse the beginning of the prompt. See
[context assembly](../extension/README.md) for details.

The agent can [delegate work](delegation.md) to subagents and create
child threads. A subagent inherits at most the parent's access.

## Memory

[Memory](memory.md) groups facts by subject. Use the source on a line
to follow it back to a conversation when one is available.

| Record | Contents |
| --- | --- |
| Thread | The text of one conversation |
| Page | One subject, as short lines. Each line is one fact with its source |
| WAKE | A summary of the current situation |
| Journal | Reflection and dreams |

At the start of a thread and after compaction, automatic recall combines
keyword search with vector search when embeddings are available. An
[optional reranker](guides/model-hosts.md#reranking) filters the results. The agent can
search older messages with the memory tools. Projects have their own
pages. A project's **Outside memory** setting controls access to other
memory in the same scope.

## Sleep

By default, [sleep](sleep.md) runs each night for each pool with new
activity. It adds missing facts, combines duplicate lines and revises
outdated ones. It can leave questions for you to review. It writes a
private journal entry and updates WAKE for the next conversation.

Open **Sleep** in the sidebar to review the result. The journal stays
outside conversation search. Changes to the persona require an
administrator's approval.

## Privacy and the cloud boundary

Each account has two encrypted databases. The storage layer controls
which databases a thread can open. The model router enforces the model
restrictions for all calls, including retries and delegation.

| Thread | Reads | Writes | Models |
| --- | --- | --- | --- |
| General | `general.db` | `general.db` | Cloud and local |
| General, local-only | `general.db` | `general.db` | Local only |
| Private | `general.db` and `private.db` | `private.db` | Local only |

- **Databases.** Only `openThreadView` gives database handles to a
  conversation. General code never has a private handle
  ([docs/contracts.md](contracts.md#corestore-the-privacy-boundary-lives-here)).
- **Models.** All model calls go through one router in `core/models`. The
  Pi session of a private thread or a local-only thread contains no cloud
  models. A conversation, a child thread, a compaction or a retry from
  that thread cannot use a cloud model ([docs/models.md](models.md)).
- **Local-only threads.** The memory of a local-only thread stays in the
  general pool. The harness keeps that memory out of all work that can
  call a cloud model.
- **Disk.** The harness always encrypts memory text and thread text before
  it writes them to the disk.

**Choose a server whose operator you trust.** Root can read unlocked
databases. An administrator who resets a user's password can open that
account. A cloud provider receives the data sent to its models. See
[storage, encryption and unlocking](../DESIGN.md#storage-encryption-and-unlocking).

## Tools and the sandbox

The agent uses `read`, `write`, `edit` and `bash` in an isolated
[workspace](workspace.md). The tools run separately from the process
that holds the database keys.

- **Thread sandbox.** Bubblewrap isolates the thread. It sees its own
  workspace, a small read-only system and the folders you grant. The
  thread's [network settings](guides/thread-access.md#network) control
  its connections.
- **Remote machine.** A tool can target a computer over SSH or a
  Proxmox node through the API. If the connection fails, the operation
  stops. See [remote machines](guides/remote-machines.md).

The thread's permission mode and command rules determine which actions
require approval.

## Model hosts

A [model host](../host/README.md) runs a Docker Compose stack on a GPU
machine. [Pair](../host/PAIRING.md) each client once. Lyrica and Lyrica
Local then connect to the host using mutual TLS. The host can serve
text, image, video and speech models.

```mermaid
flowchart LR
  lyricad["lyricad"] -- "mutual TLS" --> api
  local["Lyrica Local"] -- "mutual TLS" --> api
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

- `host-api` reads each prompt. Its container has no internet route.
- Only the `fetch` container can connect to the internet. It downloads
  model files.
- When you [update a host from Lyrica](guides/host-operations.md#upgrade),
  the host receives the same build as the server.
- The GPU and the options that you select during installation control which
  model servers run ([docs/models.md](models.md)).

## Repository layout

| Path | Contents |
| --- | --- |
| `core/` | Keys, users, encrypted stores, migrations, the model router, the workspace |
| `extension/` | The Lyrica extension for Pi: context, memory tools, delegation, sleep |
| `daemon/` | `lyricad`: the HTTP API, the local socket, the scheduler, web access |
| `daemon/deploy/` | `install.sh`, the systemd units, the updater |
| `web/` | The web interface and its Playwright tests |
| `host/` | The model host stack |
| `local/` | The Linux desktop client for model hosts |
| `nix/` | The NixOS modules, packages and sandbox tools |
| `persona/` | The seed of the default persona. The first run imports it. |
| `evals/` | Continuity scenarios and the friction log |
| `bin/lyrica` | The command line: `serve`, `admin`, `chat`, `mem`, `dev`, `version`, `smoke-test` |
| `docs/` | Component documents, operator guides and briefs |
