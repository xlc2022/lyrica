# Lyrica

Lyrica is the default agentic persona. The [persona files](persona/) describe
Lyrica's voice, values, and point of view. The **Lyrica harness** is the software
that runs the agent. Built on [Pi](https://github.com/badlogic/pi-mono), it
provides conversations, memory, tools, and delegation.

The harness is designed to work independently of the agent's name, persona,
and pronouns. For example, an administrator can use **Agent name** in the
settings to rename the agent without rewriting the persona files.

The human operator runs the harness on a server they administer. The operator
and anyone they let in have one or more separate accounts. Each account's
memory is encrypted with its own key. Encryption protects data at rest: anyone with root
access while a user is unlocked can read that user's data, an administrator
who sets a user's password can read that user's data, and anything sent to a
cloud model is outside our control.

## Running the harness

- [docs/guides/getting-started.md](docs/guides/getting-started.md) covers
  installation (NixOS through the flake, or Debian or Ubuntu), first run,
  updates, rollback and backups.
- [docs/guides/model-hosts.md](docs/guides/model-hosts.md) sets up a GPU
  machine to serve models for Lyrica.
- [docs/guides/ci-runners.md](docs/guides/ci-runners.md) sets up a machine
  that runs the checks.
- [docs/guides/searxng.md](docs/guides/searxng.md) sets up SearXNG for web
  search, or has `install.sh` run it in Docker (the NixOS module runs one
  by default).
- [docs/guides/wikipedia.md](docs/guides/wikipedia.md) adds an offline
  copy of Wikipedia (a Kiwix ZIM file) for searching and reading without
  the internet.
- [docs/guides/nixos-mcp.md](docs/guides/nixos-mcp.md) runs mcp-nixos on
  NixOS, so Lyrica can look up packages, options and flakes before editing
  a configuration.
- [docs/guides/ebay-mcp.md](docs/guides/ebay-mcp.md) connects eBay's MCP
  server so Lyrica can search listings and read item details.

For the first run, open the web setup page or run `lyrica admin init` on
the server.

## Contributing

Contributors (people or models) start with [AGENTS.md](AGENTS.md). The design
lives in [PRINCIPLES.md](PRINCIPLES.md) and [DESIGN.md](DESIGN.md), the
interfaces between components in [docs/contracts.md](docs/contracts.md), and
each component's doc in [docs/](docs/). Work in progress is planned in
[docs/briefs/](docs/briefs/).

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
