# Lyrica

Lyrica lets you run an AI agent on your own server and use it from your
browser. You can plan a project in one conversation and pick up the next
step in another without explaining the whole project again. Give the agent
access to a repository and it can edit code, run checks, and delegate work.

<a id="running-the-harness"></a>

## Get started

The [getting-started guide](docs/guides/getting-started.md) walks you through
installing on NixOS, Debian, or Ubuntu and opening your first chat. After
installing, open the browser setup page or run `lyrica admin init` on the
server. Connect a model on your network or use a cloud provider. The guide
also covers updates, rollback, and backups.

The software that runs the agent is the **Lyrica harness**. A fresh install
comes with Lyrica, the default agentic persona. The [persona files](persona/)
describe the agent's voice, values, and point of view separately from the
software.

## Privacy

You decide who has an account on your server. Each account's memory is
encrypted at rest with its own key. Someone with root access can read an
unlocked user's data, and an administrator who sets a user's password can
read that user's data. Anything sent to a cloud model leaves your server
and is outside your control.

## Optional setup

- [Run models on your own GPU](docs/guides/model-hosts.md) with a model host.
- [Enable web search](docs/guides/searxng.md) with SearXNG. The NixOS module
  runs it by default; on Debian and Ubuntu, `install.sh` can run it in Docker.
- [Search and read Wikipedia offline](docs/guides/wikipedia.md) with a Kiwix
  ZIM file.
- [Look up NixOS packages, options, and flakes](docs/guides/nixos-mcp.md)
  before editing a configuration, using mcp-nixos.
- [Search eBay listings and read item details](docs/guides/ebay-mcp.md)
  through eBay's MCP server.

## Contributing

The harness is built on [Pi](https://github.com/badlogic/pi-mono). If you
want to contribute, start with [AGENTS.md](AGENTS.md). The design lives in
[PRINCIPLES.md](PRINCIPLES.md) and [DESIGN.md](DESIGN.md), the interfaces
between components in [docs/contracts.md](docs/contracts.md), and each
component's doc in [docs/](docs/). Work in progress is planned in
[docs/briefs/](docs/briefs/). The [CI runner guide](docs/guides/ci-runners.md)
covers setting up a machine to run the checks.

## What exists

The repository was rebuilt from scratch starting 2026-10-09.

- Users and keys, the persona, topic routing and context assembly.
- Encrypted general and private memory pools, with notes, memory tools,
  automatic recall and a memory browser.
- `lyricad`, which hosts every conversation, and a web UI for threads,
  projects, files, machines, voice, notifications, reactions, message
  search and settings, with a setup page, the agent name, the tailnet and updates
  in Administration.
- Sleep, which writes notes, pages, WAKE and the journal.
- Delegation and child threads, modes, remote machines over SSH or
  Proxmox, and Git accounts with project repositories.
- Web search through a SearXNG of your own, an offline copy of Wikipedia
  beside it, and reading pages from the thread's sandbox.
- MCP servers (remote, or local programs, per thread).
- Model and speech hosts on GPU machines, and the web's Models area for
  text and image models, their downloads and hub tokens.
- The `image` tool for creation, edits and upscaling, with encrypted results,
  inline web images, Fast/Quality recipe tags and an authenticated file
  API; offline diagram rendering
  through the sandbox's Chromium.
- Releases with automatic rollback, and numbered database migrations.

Not built yet: a calendar and sorting data, which wait until real use asks.
The continuity evals and friction log track what comes up in use.

## Layout

```text
core/          keyring, users, stores, migrations, model router, workspace
extension/     the Lyrica Pi extension: persona, context, memory tools, sleep
daemon/        lyricad: sessions, HTTP/SSE and local-socket API, scheduler
daemon/deploy/ install.sh, systemd units, updater and rollback
web/           the web UI
host/          model and speech hosts for GPU machines
nix/           NixOS module, package, sandbox tools and check-host.sh
persona/       seed, imported into self.db on first run
evals/         continuity scenarios
bin/lyrica     one command: serve, admin, chat, mem, dev, version, smoke-test
docs/          component docs, guides and briefs
```

Checks: `npm install`, `npm run typecheck`, `npm test`, and `npm run evals`
for the continuity scenarios.
