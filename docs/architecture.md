# Lyrica architecture

The browser connects to one server. The server holds the encrypted databases, runs conversations and sends model requests to the endpoints you configure.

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

## lyricad

`lyricad` is the only process that runs continuously
([principle 8](../PRINCIPLES.md#8-small-surface-held-to-a-budget)).
[docs/daemon.md](daemon.md) gives the details.

- **Sessions.** `lyricad` includes [Pi](https://github.com/badlogic/pi-mono)
  through the Pi SDK. Each active thread is a Pi session object in the
  daemon.
- **Pi.** Pi supplies the agent loop, the model providers, the tools and
  compaction ([principle 3](../PRINCIPLES.md#3-lean-on-pi)).
- **Lyrica extension.** The extension adds the persona, context assembly,
  the memory tools, delegation and sleep.
- **Scheduler.** The scheduler starts sleep, routines and wake-ups.
- **Access.** `lyricad` serves the web interface. The operator selects who
  can connect: this machine only, the LAN, a Tailscale node that `lyricad`
  runs, or Caddy.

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

- The system prompt changes only when its contents change. Recall and the
  time are in a separate message for each turn. The model provider can
  cache the start of the prompt ([extension/README.md](../extension/README.md)).
- The agent can delegate work to subagents and start child threads
  ([docs/delegation.md](delegation.md)). A subagent cannot get more
  access than its parent has.

## Memory

[Memory](memory.md) groups facts by subject. Each fact has a source, so a reader can follow it back to the conversation.

| Record | Contents |
| --- | --- |
| Thread | The text of one conversation |
| Page | One subject, as short lines. Each line is one fact with its source |
| WAKE | A summary of the current situation |
| Journal | Reflection and dreams |

At the start of a thread and after compaction, automatic recall combines
full-text and vector search to find relevant page sections. The agent can
search older messages with the memory tools. Projects have their own
pages. A project's **Outside memory** setting controls access to other
memory in the same scope.

## Sleep

Sleep keeps the memory of one pool in order
([docs/sleep.md](sleep.md)). By default, it runs each night for each
pool that has new activity. Sleep has three steps:

1. **Tidy.** Sleep adds what the pages do not have, merges duplicate lines
   and corrects lines that changed. It can ask the user a question.
2. **Dream.** Sleep writes the journal and proposals to change the persona.
   Nothing else reads the journal.
3. **Wake.** Sleep writes WAKE again.

Sleep does not start a conversation. Its results stay in the sidebar.
An administrator must approve each change to the
persona.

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

The protection has limits
([DESIGN.md](../DESIGN.md#storage-encryption-and-unlocking)):

- The operator administers all accounts. Use a server whose operator you trust.
- The root account on the server can read the data of a user whose
  databases are unlocked.
- An administrator who sets the password of a user can read the data of
  that user.
- Data that you send to a cloud model goes out of your server.

## Tools and the sandbox

The agent uses the Pi tools `read`, `write`, `edit` and `bash`. `lyricad`
has the unlocked keys, thus these tools do not run in `lyricad`. Each tool
call goes to one of two targets ([docs/workspace.md](workspace.md)):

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

## Model hosts

A model host is a Docker Compose stack on a GPU machine
([host/README.md](../host/README.md)). You pair it with `lyricad` one time
([host/PAIRING.md](../host/PAIRING.md)). After that, `lyricad` connects to it
with mutual TLS. A host supplies text, image, video and speech models.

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
- `lyricad` updates each host to the same build as its own.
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
| `nix/` | The NixOS module, the package and the sandbox tools |
| `persona/` | The seed of the default persona. The first run imports it. |
| `evals/` | Continuity scenarios and the friction log |
| `bin/lyrica` | The command line: `serve`, `admin`, `chat`, `mem`, `dev`, `version`, `smoke-test` |
| `docs/` | Component documents, operator guides and briefs |
