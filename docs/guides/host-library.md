# Download and transfer models

The dashboard manages files on one host. Use **Models** in Lyrica to
select a destination host, upload a file from your computer or copy
a model between paired machines.

[Download](#download-from-lyrica) · [Upload](#upload-from-your-computer) ·
[Copy](#copy-a-model-to-another-host) · [Delete](model-hosts.md#delete-a-model)

## Copy files into the models folder

Place existing files in the models folder, then select **Scan the folder**
on the dashboard. **Scan** in Lyrica's **Models → Image models** rescans
the hosts you manage. The host also scans on startup and after downloads.

- llama.cpp serves GGUF files.
- vLLM serves a folder with a `config.json` and safetensors. The host lists
  a model whose configuration asks for remote code, but it never loads that
  model.
- vLLM gets tool calls only for the families that the host knows: Qwen2.5,
  Qwen3.x, Llama 3.x, Mistral and Mixtral, and DeepSeek (see
  `host/API.md`). All other families show tools off and chat without tools.

## Download on the dashboard

Open **Text models → Download text model** or **Image models → Download
image model**. Choose a starter, enter a Hugging Face or ModelScope
repository, or paste an HTTPS link. The host saves downloads under
`lyrica/<source>/<repository>/` in the models directory.

- The host accepts only GGUF, safetensors and ONNX files, the small files
  that a model folder needs, and OTF or TTF fonts. It refuses pickles and
  code.
- The host checks each file against the checksum of the hub.
- The host uses the token of a gated repository for that download and never
  keeps it.

## Download from Lyrica

Open **Models → Text models → Download model**.

1. Give the name of a repository on Hugging Face or ModelScope, or paste
   its link.
2. Select a host.
3. Select a GGUF file. If the repository has no GGUF file, select the full
   repository.

The download starts on that host.

- When you select a GGUF model, Lyrica also selects its vision projector
  and its MTP file. They have the marks **Vision** and **MTP**.
- A link to one `.gguf` or `.safetensors` file, with an optional SHA-256,
  also operates.

**Image models.** In Image models, **Download model** also accepts a
**Civitai** model by its number or its page link. Lyrica lists the files of
each version and checks them against the SHA-256 of Civitai. If a model
needs a Civitai token, put the token in Downloads → Accounts.

**The queue.** Models, **Downloads** shows the queue of each host, with
Cancel and Clear finished.

- A download can lose its connection, stall or find a busy server. It then
  tries again automatically from the point where it stopped, for
  approximately four minutes of waits.
- It fails only when five tries in sequence make no progress.
- If you download the same file again while the failed download is still
  in the list, the download continues.
- If you cancel or clear a failed download, the host deletes its partial
  file.

**Accounts.** The **Accounts** section contains hub tokens. A token belongs
to one user, or an administrator adds a shared token. Lyrica sends the
token to the host with each request. Lyrica saves a token that you type for
a gated repository, unless you clear **Save token**.

**Revisions.** The page uses the `main` branch of a repository. The same
download API (`…/hosts/<endpoint id>/downloads`) also accepts a revision.

## DeepSeek V4.1 Flash 1214 Maya-S

Use a [Maya host](host-installation.md) with NVIDIA driver 580 or later.
Allow at least 312 GB of free space on one fast SSD. The six files
total 310.6 GB (289.3 GiB). Maya reads 161.3 GB of lookup tables from
the SSD as needed. The remaining weights take 149.3 GB before the
context cache and working space. Two 96 GiB cards should fit the model
at the default 256K context. A host that uses system RAM for some
weights can be slower.

1. If you use an embedding model or reranker on the same GPUs, pin
   those models first. Loading another model can unload Maya.
2. In Lyrica, open **Models → Text models → Download model**. Select
   the Maya host and the SSD folder. On the host dashboard, open
   **Text models → Download text model** instead.
3. Under **Starters**, search for **1214**, select **DeepSeek V4.1
   Flash 1214 Maya-S** and choose **Download**.
4. After all six files finish, open **Text models** and select **Load**.
   The first load builds an index. Check that the server is **Maya**,
   then select the model for **Conversation** under **Models → Tasks**.

Maya starts this model with temperature **1.0**, top-p **1.0** and
**High** reasoning. In Lyrica, leave **Sampling** at the model defaults
to use these values. The thread's thinking setting takes precedence.

The starter supports text and tools. For pictures, set a separate
**Look at images** model. The starter omits the vision encoder and
DSpark drafter.

## Upload from your computer

The two Download pages have **Upload**.

1. Select `.gguf` or `.safetensors` files.
2. Select the host in **Download to**.
3. Keep the tab open until the upload is complete. The browser asks before
   it closes the tab.

- Each file goes through Lyrica in 32 MiB pieces to `lyrica/upload/<name>`.
  Downloads shows it as "from your computer".
- An upload that stopped shows **Paused**. Select the same file again for
  the same host to continue.
- The host checks the file as it checks a download, but there is no
  checksum with which to compare it.

## Bring a model up to its starter's settings

The settings of a starter change with the updates of Lyrica: the steps, the
size and the negative prompt. A model that you installed before keeps its
own settings. A second install of the starter does not change them.

- **Reset to starter settings…** is at the bottom of the block of the model
  for its host. It sets the settings to those of the starter in the current
  release of that host. Update the host first. The files and the LoRAs of
  the model stay.
- The settings of a starter can need a LoRA that the model does not have,
  such as the speed LoRA of the MiniMax H3 Turbo starter. The LoRA then shows as
  missing. **Download the missing parts** fetches it, and the model runs
  again when the file is there.
- A copy of a model has no starter to which it can go back.

## Copy a model to another host

In Models, Image models, use **Copy to host…** at the bottom of the block
of the model for its host. The button shows when you manage a second host.

The dialog shows the source of each file:

- The file is already on the other host.
- The other host downloads it again from its hub.
- Lyrica copies it from this host, 32 MiB at a time, to
  `lyrica/upload/<name>`. Downloads shows it as "from <host>".

The model, its custom workflow, its LoRAs and its settings arrive together.
The model is ready when the files are there.

Lyrica moves the copies while it runs. If Lyrica restarts, or a host is
away for a long time, the copy shows **Paused**. Select **Copy to host…**
again to continue. The two hosts need an update from 2026-11-09 or later.
