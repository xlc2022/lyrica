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
  model. Nemotron 3.5 Super VL is the exception, because vLLM has its own
  code for it. Nothing from the repository runs.
- vLLM gets tool calls only for the families that the host knows: Qwen2.5,
  Qwen3.x, Llama 3.x, Mistral and Mixtral, DeepSeek, and Nemotron 3.5 (see
  `host/API.md`). All other families show tools off and chat without tools.

## Download on the dashboard

**Only install files from publishers you trust.** A `.bin` file can contain
code that runs when a program loads it. A matching checksum confirms you
received the published file. It cannot tell you whether the file is safe.

Open **Text models → Download text model** or **Image models → Download
image model**. Choose a starter, enter a Hugging Face or ModelScope
repository, or paste an HTTPS link. The host saves downloads under
`lyrica/<source>/<repository>/` in the models directory.

- The host accepts GGUF, safetensors, ONNX and `.bin` files, supporting
  files for model folders, and OTF and TTF fonts.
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

- Lyrica selects companion files for each GGUF. **Vision** marks the
  projector that lets the model read images. **MTP** and **DFlash** mark
  drafts that can speed up replies. If a starter download stops, select
  the same variant again to get the missing files.
- For a single `.gguf`, `.safetensors` or `.bin` file, you can paste an
  HTTPS link and enter the SHA-256 checksum.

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
Allow 320 GB on a fast SSD. The 11 files total 315.8 GB. Maya reads
161.3 GB of lookup tables from the SSD as needed. Allow about 155 GiB
of GPU memory and system RAM combined for one conversation at 256K.
Two 96 GiB cards should fit the model. Using system RAM can slow it down.

1. Pin any embedding model and reranker that use the same GPUs. Loading
   another model later can unload Maya.
2. In **Models → Text models → Download model**, select the Maya host
   and the SSD folder. On the host dashboard, use **Text models →
   Download text model**.
3. Under **Starters**, search for **1214**, select **DeepSeek V4.1
   Flash 1214 Maya-S** and choose **Download**.
4. Once the downloads finish, open **Text models** and select **Load**.
   Maya builds an index and tests the drafter. Allow 10–30 minutes for
   the test. The host shows **Calibrating DSpark** while it runs.
5. Check that the server is **Maya** and the copy shows **Vision** as
   **yes**. In **Models → Tasks**, select it for **Conversation**.

Leave **Sampling** at the model defaults for temperature **1.0** and
top-p **1.0**. Maya uses **High** reasoning unless the thread overrides it.

## Set up Muse Glimmer on Strata

You need a V100 or an unlocked CMP 100-210 with 16 GB, and about 16 GB of
free disk space. Strata fills the card. The host unloads the other models on
that card when you use this one.

1. On the dashboard of the host, open **Engines** and install **Strata**.
2. In **Models → Text models → Download model**, select the host.
3. Choose **Muse Glimmer 1.5 30B IQ3_XXS**, or the **Abliterated** one, and
   select **Download**. The drafter and the image projector come with it.
4. Load the model. The first load can take 2 minutes on a CMP 100-210.
5. Check that the server is **Strata** in **Settings → Serving**.

On a card with 16 GB, the context is 200K tokens. For 256K, set
**KV cache** to **Q4_1**, leave **Context length** blank and reload the
model.

Strata does not use llama.cpp settings that it cannot take. A Q4_0 cache
becomes F16, and a placement on several GPUs becomes **Auto**. The saved
settings stay until you save new ones.

To serve these files with llama.cpp on your other GPUs, open
**Overview → Edit** on the host. Remove llama.cpp from the servers of the
V100-class card, or exclude that card. The change applies at once. A loaded
model stays on its card until it unloads.

The model answers one request at a time. When a different chat uses it, the
next message in the first chat takes longer, because the model reads that
chat again. A chat with a picture takes longer on each message.

On a card with 32 GB, **Vision** is on and the context is 256K tokens.

On a card with 16 GB, **Vision** is off. Your vision model reads the pictures
instead. To let this model read them, set **Vision** to on in **Settings →
Serving** and reload the model. The processor reads them, which is slow. On a
four-core processor, a small picture (512 pixels) takes 5 minutes and a photo
takes approximately 26 minutes.

## Set up a Maya model

| Starter | Reads images | Drafting | Refusal ablation |
| --- | --- | --- | --- |
| DeepSeek V4.1 Flash 1214 Maya-S | Yes | DSpark XS2 | Yes |
| GLM 5.3 Flash Maya-L | Yes | Built-in MTP | Yes |
| GLM 5.3 Maya-XS | No | Built-in MTP | Yes |
| GLM 5.3 IQ2_M | No | Built-in MTP | Yes |
| Mistral 5 Nano Maya-L, Maya-M and Maya-S | Yes | Built-in MTP | Yes |

If you installed a starter before these files were included, update the
host and select the starter again. Choose the folder with the existing
weights. The host skips files it already downloaded at the same checksum.
When the downloads finish, reload the model and refresh the endpoint in
Lyrica. The two full GLM models share one refusal direction.

In **Models → Text models**, expand the model and open **Settings →
Serving** for the copy. Changes here apply to everyone using that copy
after it reloads. Only available controls appear.

- **Vision** starts on. Turn it off to leave out the image encoder.
- **DSpark drafter** starts on **Automatic**. Maya compares speed with
  and without drafting. It keeps DSpark if the gain exceeds 5%. The
  drawer shows both speeds. If the test fails, the model runs without
  drafting and Maya tries again on the next load. Choose **On** or
  **Off** to skip the test.
- **MTP drafting** uses the model's own multi-token prediction layer.
  **Automatic** lets Maya choose for the GPUs in use. To force **On**,
  set **Parallel** to **1**. On Mistral 5 Nano, **Automatic** drafts
  while **Parallel** is blank or **1**, except on a single GPU under
  60 GB. A higher **Parallel** turns drafting off.

### Change refusal ablation

Refusal ablation uses a direction file to reduce how often a model
refuses a request. It can change answer quality. It starts on.

- To change your default, expand the model in **Models → Text models**
  and change **Refusal ablation by default** under the copy's **Settings**
  link. This affects only your use of that copy.
- To change one conversation, open **Thread settings** and change
  **Refusal ablation**. Choose **Restore defaults → Refusal ablation**
  to follow the model default again.

The change applies to the next message. No reload is needed.
[Lyrica Local](local-client.md#change-refusal-ablation) keeps its own
preferences.

## Upload from your computer

The two Download pages have **Upload**.

1. Select `.gguf`, `.safetensors` or trusted `.bin` files.
2. Select the host in **Download to**.
3. Keep the tab open until the upload is complete. The browser asks before
   it closes the tab.

- Each file goes through Lyrica in 32 MiB pieces to `lyrica/upload/<name>`.
  Downloads shows it as "from your computer".
- An upload that stopped shows **Paused**. Select the same file again for
  the same host to continue.
- The host checks the file as it checks a download, but there is no
  checksum with which to compare it.

## Check what an image model avoids

In **Models → Image models**, expand a model and open **Negative prompt**
on the host copy. A negative prompt steers the result away from the
features it names. Some models give it little or no weight at CFG 1.

**Matches starter** means the saved text matches the current starter.
**Recipe** means the copy has its own text. **Workflow** means the
workflow supplies it. **None** means the field is empty.

If you manage the host, edit the text or choose **Clear**, then **Save**.
This changes the copy for everyone who uses it. For just one job, ask
in chat to clear or replace the negative prompt for that image or clip.
A workflow with no adjustable negative prompt has no field here.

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

A text model from a starter needs no reset. The host uses the sampling of
the starter in its current release for each value that you did not set
under **Sampling**.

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
