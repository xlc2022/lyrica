# Lyrica

Lyrica is a self-hosted AI assistant with encrypted persistent memory,
sandboxed per-thread workspaces, and optional local GPU model hosts. Run the
server on NixOS, Debian or Ubuntu and use it from a desktop or phone browser
with local models, cloud providers or both.

[Install](docs/guides/getting-started.md) ·
[User guide](docs/guides/conversations.md) ·
[Model hosts](docs/guides/model-hosts.md) ·
[Lyrica Local](docs/guides/local-client.md) ·
[All docs](docs/guides/README.md) ·
[License](#license)

## What Lyrica includes

Lyrica is built from three parts that work together or on their own:

| Component | What it does |
| --- | --- |
| **Server (`lyricad`) and web UI** | One daemon serving a desktop and phone web interface, a CLI (`lyrica`), encrypted per-account memory, scheduled routines and sandboxed per-thread workspaces. |
| **[Model host](host/README.md)** | An optional Docker Compose stack on a Linux GPU machine (NVIDIA or AMD) that serves local chat, embedding, reranker, speech, image, picture-translation and video models over mutual TLS. |
| **[Lyrica Local](local/README.md)** | A standalone Linux desktop app with its own encrypted store that connects directly to paired model hosts without running `lyricad`. |

The software is the **Lyrica harness**. It ships with a default
[persona](persona/) also named Lyrica; you can change the displayed agent name
independently of its persona.

## Capabilities

| Area | What you can do | Guide |
| --- | --- | --- |
| **Projects and threads** | Group related conversations, instructions, files and memory in a project; run long tasks in parallel threads and return when one asks for input. | [Conversations](docs/guides/conversations.md#projects-and-threads) |
| **Persistent memory** | Draw on facts saved across conversations, inspect or edit saved memory directly, and review overnight consolidation. | [Memory](docs/guides/conversations.md#memory) |
| **Local and cloud models** | Mix local model hosts and cloud providers per task with automatic fallback; run text, embeddings, reranking, dictation, read-aloud, image generation/editing, picture translation and video on your own GPUs. | [Model setup](docs/guides/model-setup.md) · [Model hosts](docs/guides/model-hosts.md) |
| **Sandboxed workspaces and Git** | Give a thread an isolated workspace, check out repositories, edit code and run tests. | [Thread access](docs/guides/thread-access.md) · [Git repositories](docs/guides/git-repositories.md) |
| **Remote machines** | Run commands on other computers over SSH or manage Proxmox nodes under explicit permissions. | [SSH and Proxmox](docs/guides/remote-machines.md) |
| **Search and tools** | Connect self-hosted SearXNG, offline Wikipedia (Kiwix), NixOS lookups, eBay or other MCP servers. | [SearXNG](docs/guides/searxng.md) · [Wikipedia](docs/guides/wikipedia.md) · [Documentation](docs/guides/README.md) |

## Privacy

Each account keeps separate encrypted **General** and **Private** SQLite
databases. You pick a thread's privacy boundary before sending its first
message:

| Thread | Memory it can read | Where it saves facts | Models allowed |
| --- | --- | --- | --- |
| **General** | General | General | Local or cloud |
| **General** with **Local-only** on | General | General | Local only |
| **Private** | General and Private | Private | Local only |

Local-only facts stay in General storage and are excluded from threads that can
call cloud models. Projects can narrow what a thread reads further. Folder
access, network access and remote tools are granted separately per thread, and
the server enforces these boundaries in code rather than prompts.

Run the server on hardware whose operator you trust: the operator can access
unlocked data, and any cloud provider receives the content sent to its models.
See [privacy and the cloud boundary](docs/overview.md#privacy-and-the-cloud-boundary).

<a id="running-the-harness"></a>

## Installation

### Server

Install `lyricad` on [NixOS](docs/guides/install-nixos.md) or
[Debian or Ubuntu](docs/guides/install-debian.md). The server needs no GPU when
using cloud models or a separate model host.

After installing, run this command as root on the server to print the setup
address, one-time code and TLS certificate fingerprint:

```sh
lyrica admin setup-code
```

Open the printed address in a browser, check the certificate fingerprint
against the terminal, create the administrator account and connect a
[model](docs/guides/getting-started.md#add-models).

### Model host and Lyrica Local

- **GPU model host:** Follow [Set up a model host](docs/guides/model-hosts.md)
  to run local models on a Linux GPU machine and pair it with your server or
  desktop client.
- **Standalone desktop client:** Follow [Lyrica Local](docs/guides/local-client.md)
  to build and run the Linux desktop client directly against your model hosts.

<a id="one-turn"></a>

## Architecture

[`lyricad`](docs/daemon.md) runs as a single Node.js process serving the web
interface and CLI, managing encrypted stores and driving per-thread Pi sessions
with the Lyrica extension. Each thread's commands run inside a sandbox, and
paired [model hosts](host/README.md) communicate over mutual TLS.

See [How Lyrica works](docs/overview.md) for diagrams of
[one turn](docs/overview.md#one-turn), memory and
[model hosts](docs/overview.md#model-hosts), and the
[architecture map](docs/architecture.md) for the repository layout.

## Development

Read [AGENTS.md](AGENTS.md) and [docs/architecture.md](docs/architecture.md)
before making changes. Development requires Node.js 24.15 or later in the 24.x
series. Run from the repository root:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

Run `npm run evals` for the conversation continuity scenarios. For Lyrica Local
(`local/`), see the Rust build and check commands in
[local/README.md](local/README.md#checks). Design and process references:
[PRINCIPLES.md](PRINCIPLES.md), [DESIGN.md](DESIGN.md),
[docs/contracts.md](docs/contracts.md) and [docs/workflow.md](docs/workflow.md).

## License

Lyrica is licensed under the **GNU Affero General Public License, version 3 or
later** (`AGPL-3.0-or-later`; see [LICENSE](LICENSE)), with an additional
permission under section 7 allowing combination with
`@anthropic-ai/claude-agent-sdk` (see [LICENSE-EXCEPTION](LICENSE-EXCEPTION)).

Licenses of third-party libraries, container stacks, optional NixOS packages
and externally downloaded models are summarized in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
