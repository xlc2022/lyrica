# Lyrica

Lyrica is a self-hosted AI assistant with persistent memory. Run the server
on NixOS, Debian or Ubuntu and connect from a desktop or phone browser.
Use a local model, a cloud provider or both.

A project keeps related conversations, instructions, files and memory
together. You can leave a long-running task in one thread, work in another
and return to the first when it needs your attention. Outside a project,
a new conversation can draw on facts saved from earlier ones.

[Install Lyrica](docs/guides/getting-started.md) ·
[Use Lyrica](docs/guides/conversations.md) ·
[Documentation](docs/guides/README.md)

<a id="running-the-harness"></a>

## Installation

Install the server on [NixOS](docs/guides/install-nixos.md)
or [Debian or Ubuntu](docs/guides/install-debian.md).
The server can use a model running elsewhere, so it can run without a GPU.

After installation, run this command as root on the server to display
the setup address, one-time code and certificate fingerprint.

```sh
lyrica admin setup-code
```

Open the printed address in a browser. Check the certificate fingerprint
against the terminal before entering the code. Create the administrator
account and connect a [model](docs/guides/getting-started.md#add-models).
If the server already has an administrator, sign in with your account.

For a Linux desktop that connects directly to your model hosts, install
[Lyrica Local](docs/guides/local-client.md). It works without the server
and keeps chats and files in an encrypted folder on that computer.

## Features

| Task | Guide |
| --- | --- |
| Organize work across projects and threads | [Conversations](docs/guides/conversations.md#projects-and-threads) |
| Inspect a saved fact or correct it | [Memory](docs/guides/conversations.md#memory) |
| Use your GPU for chat, images, video or speech | [Model hosts](docs/guides/model-hosts.md) |
| Edit a checkout and run tests | [Git repositories](docs/guides/git-repositories.md) |
| Run commands on another machine | [SSH](docs/guides/remote-machines.md#connect-another-computer-over-ssh) and [Proxmox](docs/guides/remote-machines.md#connect-a-proxmox-node) |
| Search the web or a local encyclopedia | [SearXNG](docs/guides/searxng.md) and [offline Wikipedia](docs/guides/wikipedia.md) |

## Privacy

Each account has separate encrypted General and Private databases. Choose
a thread type before sending the first message.

| Thread | Memory it can read | Where it saves facts | Models |
| --- | --- | --- | --- |
| General | General | General | Local or cloud |
| General with **Local-only** enabled | General | General | Local |
| Private | General and Private | Private | Local |

Local-only memories stay in General storage and are excluded from work
that can use cloud models. Projects can further limit what a thread can
read. Folder access, network access and remote tools have separate
permissions. A local model can still use a network tool you enable.

Use a server whose operator you trust. The operator can access unlocked
data. A cloud provider receives the content sent to its models. See
[storage and model access](docs/overview.md#privacy-and-the-cloud-boundary).

<a id="one-turn"></a>

## Architecture

[`lyricad`](docs/daemon.md) serves the web interface, runs conversations
and manages storage. The optional [model host](host/README.md) runs model
servers on a GPU machine. The [architecture overview](docs/overview.md)
shows [one turn](docs/overview.md#one-turn), memory and
[the model host](docs/overview.md#model-hosts).

The software is the **Lyrica harness**. It ships with a default
[persona](persona/) also named Lyrica. You can change the displayed agent
name independently of its persona.

## Development

Read [AGENTS.md](AGENTS.md) and the [architecture map](docs/architecture.md)
for the repository layout and entry points. Use Node.js 24.15 or later
in the 24.x series. Run these commands from the repository root.

```sh
npm ci
npm run typecheck
npm test
npm run build
```

Run `npm run evals` for the conversation continuity scenarios. See the
[design](DESIGN.md), [principles](PRINCIPLES.md), [component contracts](docs/contracts.md)
and [contribution workflow](docs/workflow.md).

## License

Lyrica is licensed under the GNU Affero General Public License, version 3 or
later ([`LICENSE`](LICENSE)), with an additional permission under section 7 for
`@anthropic-ai/claude-agent-sdk` ([`LICENSE-EXCEPTION`](LICENSE-EXCEPTION)).
Component software licenses are summarized in
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
