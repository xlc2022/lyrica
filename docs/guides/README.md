# Lyrica documentation

Use [Lyrica in a browser](conversations.md) if you have an account on
a Lyrica server. For a Linux desktop connected directly to a model host,
see [Lyrica Local](local-client.md).

## Install Lyrica

1. Check the [server requirements](getting-started.md#before-you-start).
2. Install the service on [NixOS](install-nixos.md) or
   [Debian or Ubuntu](install-debian.md).
3. [Create the administrator account](getting-started.md#first-run),
   [connect a model](model-setup.md) and
   [send a test message](getting-started.md#send-a-test-message).
4. [Verify the installation](verify-installation.md).

## Conversations

| Task | Guide |
| --- | --- |
| Keep several conversations open on a desktop or phone | [Projects and threads](conversations.md#projects-and-threads) |
| Change a model or restore the selected preset | [Thread settings](conversations.md#change-models-for-a-thread) |
| Correct a saved fact or review overnight changes | [Memory](conversations.md#memory) |
| Share a folder, allow uploads or route traffic through a VPN | [Thread access](thread-access.md) |
| Connect a Git account, check out a repository or set up webhooks | [Git repositories](git-repositories.md) |
| Run commands on another computer or manage virtual machines | [SSH and Proxmox](remote-machines.md) |

## Models

[Model configuration](model-setup.md) covers providers, credentials,
task lists and fallback. To run models on your own hardware, start with
[Set up a model host](model-hosts.md).

| Task | Guide |
| --- | --- |
| Prepare the GPU machine | [Host installation](host-installation.md) · [GPU configuration](host-gpus.md) |
| Download, upload or copy a model | [Model files](host-library.md) |
| Remove a download and check progress | [Delete a model](model-hosts.md#delete-a-model) |
| Adjust context length, placement or memory use | [Serving settings](host-serving.md) |
| Search memory by meaning and filter results | [Embeddings](model-hosts.md#recall-by-meaning) · [Reranking](model-hosts.md#reranking) |
| Dictate messages or read replies aloud | [Speech models](host-speech.md) |
| Create or edit images, translate text in images or generate video | [Images and translation](host-images.md) · [Video](host-video.md) |
| Update, move, pause or unpair a host | [Host administration](host-operations.md) |

## Server administration

- [Accounts, encryption, updates, rollback and migration](server-administration.md)
- [HTTPS, Tailscale and phone notifications](server-access.md)
- [Web search with SearXNG](searxng.md)
- [Offline Wikipedia with Kiwix](wikipedia.md)
- [NixOS package and option searches](nixos-mcp.md)
- [eBay listings](ebay-mcp.md)

For development, see the [repository overview](../../README.md#development),
[illustrated overview](../overview.md), [architecture map](../architecture.md)
and [CI runner setup](ci-runners.md).
