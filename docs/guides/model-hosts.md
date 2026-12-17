# Set up a model host

A model host runs chat, speech, image and video models on a Linux GPU
machine. It can share a machine with Lyrica or serve several Lyrica
servers over a LAN or tailnet. After pairing, it appears in **Models →
Hosts and endpoints** as a local endpoint. On a Linux desktop, you can
also [pair Lyrica Local directly](local-client.md#first-start).

[Install](#install) · [Open the dashboard](#the-dashboard) ·
[Pair](#pair-it-with-lyrica) · [Add a model](#put-models-on-it) ·
[Remove a model](#delete-a-model) · [Maintain the host](#operating-a-host)

## The machine

Use a supported NVIDIA or AMD GPU, its Linux driver and Docker with the
Compose plugin. Docker must use its iptables firewall backend. On NixOS,
enable the [model host module](../../host/README.md#on-nixos) first.
Check [driver, storage and network requirements](host-installation.md)
before installing. Leave room for model files and Docker images.

The host can use an existing models directory. It reads models elsewhere
in that directory and stores its downloads under `lyrica/`. You can
continue to use your other model software.

## Install

On Debian or Ubuntu, run these commands on the GPU machine after installing
the prerequisites.

```sh
git clone https://github.com/xlc2022/lyrica && cd lyrica
host/install.sh
```

Choose a name, listening address and models directory. Set a dashboard
password if you plan to open the dashboard from a different machine.
Keep the address and key fingerprint printed by the installer.

For NixOS, remote installation over SSH and installer options, see
[Host installation](host-installation.md#install).

## The dashboard

| Location | Address or link | Authentication |
| --- | --- | --- |
| On the GPU machine | `http://127.0.0.1:7236` | Local access |
| LAN | `https://<LAN address>:7236` | Dashboard password |
| Tailscale | `https://NAME.<tailnet>.ts.net` | Dashboard password |
| Paired Lyrica server | **Models → Hosts and endpoints → Dashboard** | Opens the host in a new tab |

On the LAN, compare the certificate fingerprint with the installer's
output before continuing. A Tailscale URL uses the tailnet certificate.
If you skipped the password during installation, set it on the GPU
machine before signing in remotely.

**Overview** shows GPU use. **Text models** includes speech models.
**Image models** includes video and translation. **Downloads** shows
queued and completed transfers. For access from other applications, see
[API access](host-operations.md#use-a-model-from-your-own-programs).

## Pair it with Lyrica

1. Open the dashboard and select **Pair with Lyrica**. The code works
   once and expires after ten minutes. Five unsuccessful attempts or
   a new code invalidate it.
2. Open **Models → Hosts and endpoints → Add model host** in Lyrica.
   Enter a name and one address per line. Put the preferred address
   first. Enter the code.
3. Leave **Shared** off for a personal host. An administrator can turn
   it on to let everyone on the server use the host. Only administrators
   can manage shared hosts.
4. Select **Pair**. Check that Lyrica shows the fingerprint printed by the
   installer and that the dashboard lists the paired server.

You can also pair a host in the Models step of
[first-run setup](getting-started.md#first-run).

Pairing pins the keys of both machines. To change addresses, use **Edit**
on the host card. If the key changes, verify the new fingerprint with the
operator before using **⋯ → Pair again…**. A new pairing code preserves
the existing model IDs.

For a tailnet connection, add the Lyrica server to the same tailnet in
**Administration → Tailnet**. Use the host's device name configured with
`--tailscale NAME`. The host does not listen on the computer's separate
Tailscale address. See the [pairing protocol](../../host/PAIRING.md).

## Put models on it

1. On the dashboard, open **Text models → Download text model**.
   Select a starter that fits the GPU and start the download.
   A host with [extra models folders](host-installation.md#extra-models-folders)
   also shows **Folder**. **Most free space** is the default.
   If you already have a GGUF file, copy it into the models directory
   and choose **Scan the folder**.
2. Wait for the download to finish. Find the model in **Text models**.
   **Load** tests whether the model fits with its current settings.
3. In Lyrica, choose **Models → Tasks**. Select the model for
   **Conversation** in the desired column, then start a thread.

See [Downloads and transfers](host-library.md) for gated repositories,
uploads and copying between hosts. For additional tasks, use
[dictation and voices](host-speech.md), [image and translation models](host-images.md)
or [video models](host-video.md).

## Rename a model on the host

On the dashboard, open **Text models** and select **⋯ → Rename…** on
the model's row. Enter a name and select **Save**. Every client of
the host uses that name after it refreshes its model list. To undo
the change, clear the field and save.

You can also [rename a copy in Lyrica](model-setup.md#rename-a-model).
Keep using the original model ID in API requests.

## Delete a model

**Deleting a model removes its files for everyone who uses the host.**
This includes models you installed by hand. Unpin the model and turn
off API access for it first.

1. On the dashboard, open **Text models**. In Lyrica, open
   **Models → Text models** and expand the model to see its copies.
2. On the copy you want to remove, choose **⋯ → Delete from host…**.
   Check the host, folder, filenames and total size. **Cancel** leaves
   the files in place.
3. Select **Delete**. The host unloads the model and removes the listed
   files. If you started the deletion in Lyrica, the copy disappears
   from the endpoint’s model list. Other copies stay available.

If the drive is unavailable, check its mount and scan the host again.
If the list changed, review the new list before confirming. A file in
use can stop deletion. The error names the files left on disk. Files
already deleted stay deleted.

**Files outside the `lyrica/` subfolder.** The host deletes these only if
its updater has the delete function. On an existing host, run
`host/install.sh` again. On NixOS, rebuild the system. Each folder from the
models folder down to the file must belong to root or to the owner of the
models folder. No group or other user can have write access. Otherwise the
host refuses the delete.

For an image or video recipe, use **Image models → ⋯ → Delete…**.
Parts used by other recipes stay on disk. For Headless Koharu, use the
**Translation** group. The progress bar shows activity while the host
processes these requests.

## Use it from Lyrica

The host reports context length, tool support, vision and voices for
each model. Select a model in **Models → Tasks** or set the list from
a terminal on the Lyrica server. Personal models use `<host>/<model ID>`.
Shared models use `shared.<host>/<model ID>`.

```sh
lyrica admin models preset set private chat 'shared.blackwell/lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf' --user ada
lyrica admin models preset set private speech.speak 'shared.blackwell/lyrica/huggingface/onnx-community/Kokoro-82M-v1.1-zh-ONNX' --user ada
lyrica admin models preset set private speech.transcribe 'shared.blackwell/lyrica/huggingface/openai/whisper-large-v3-turbo' --user ada
lyrica admin models preset list --user ada
```

Use the model ID shown on the dashboard or returned by
`GET /host/v1/models`. It is the path relative to the models folder.
Private and local-only threads use local models in the **Private** column.

To choose a voice, open **Models → Hosts and endpoints**, expand the
host's model list and choose **Settings** beside the speech model.
Each user can set the voice and speed for each language. By default,
the first voice for that language plays.

Host managers can clear **Enabled** beside a model to hide it from
pickers. To change several at once, filter the list and toggle **All**.
Only matching rows change. Other users see **off** beside disabled
models. A rescan preserves these settings.

### Recall by meaning

Choose an **Embeddings** model under **Models → Tasks** to search memory
by meaning as well as by keywords. When no embedding model is available,
search uses keywords. **Administration → Status** reports the change.

1. Under **Text models → Download text model → Starters**, download
   **Qwen3 Embedding 0.6B** (Q8_0).
2. In Lyrica, add it to **Embeddings** for each column you use. A copy
   running on a CPU can serve as a fallback for a GPU copy.

Use the same model file on all hosts in the list. Changing the embedding
model rebuilds the search index in the background. Keyword search remains
available during this time. The server embeds saved memories and search
queries. It keeps local-only thread text off cloud embedding endpoints.

### Reranking

An optional reranker filters page lines found for the first message in
a conversation and the first message after compaction. It can select up
to five lines or reject them all. If it is unavailable, automatic recall
uses search order. Manual memory searches keep their normal results.

1. Update the host if its starters do not include rerankers.
2. On the dashboard, choose **Text models → Download text model**. Under
   **Starters → Memory**, download a **Qwen3 Reranker**.
3. In Lyrica, open **Models → Tasks** and set **Reranking** for the
   columns that should use it. Private threads require a local model.

| Starter | GPU memory | Approximate time per automatic search on an RTX 3090 |
| --- | --- | --- |
| 4B | 4.4 GiB | 1–2 seconds |
| 0.6B | Under 1 GiB | About a quarter of the 4B time |

The host keeps the reranker loaded when space permits. If a chat model
fills the GPU, the host skips reranking. To reserve space, open the
reranker's settings under **Models → Text models** and select **Pinned**.
The host adjusts the chat model's context to fit. You can also run the
reranker on a second host.

Under **Administration → Status → Memory**, look for **reranked by**
and the model name for each pool.

<a id="eyes-for-a-model-without-vision"></a>

### Use a separate vision model

A chat model that cannot see images (for example, DeepSeek V4.1 Flash 1214 Maya-S) gets
the **look** tool. The tool shows images, clip stills and screenshots to
the first model in the **Look at images** row of Models, Tasks. It gives
the words of that model back to the chat model.

1. Download the **Qwen3.5 4B** starter. It is below Starters in Download
   text model, in Lyrica or on the dashboard.
2. Put it first in the Look at images row for the two columns.

| Starter | Files | GPU memory | Behaviour |
|---|---|---|---|
| **Qwen3.5 4B** (Q4_K_M with its projector) | Approximately 3.4 GB | 6.5 GB at a 32K context | Gives each file one clean name. Copies the text of a screenshot word for word. |
| **Qwen3.5 2B**, for a card with 4 GB | Approximately 2 GB | 4 GB | As fast. It frequently offers a list of names and summarises text. |

- On a CMP 100-210, the 4B model answers a 1080p screenshot in
  approximately 1.2 s and a 12 MP photo in approximately 3.3 s.
- A photo uses a maximum of approximately 4,000 tokens of the context of
  the model. A 1080p screenshot uses approximately 2,000. Thus give the
  model a context of 16K or more.

<a id="more-than-one-host"></a>
<a id="uninstall"></a>

## Operating a host

- [Pause, update or remove a host](host-operations.md)
- [Share work across hosts](host-operations.md#more-than-one-host)
- [Adjust GPU placement, context and system RAM](host-serving.md)
- [Configure AMD or CMP hardware](host-gpus.md)
- [Check a new installation](host-operations.md#verify-a-host)

A text request can wait up to 15 minutes for a busy GPU. The overall
limit for the start of a response is 30 minutes, including that wait.
The thread shows the operation in progress. Enable **Fallback** and
add another model to the list if an alternative is available.
