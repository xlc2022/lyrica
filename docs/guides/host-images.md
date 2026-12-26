# Image models and translation

A recipe combines a workflow with the model files it needs. Open
**Models → Image models** to see installed recipes, check missing parts
or add a starter. For video generation, see [Video models](host-video.md).

## Assign models to tasks

Open **Models → Tasks** and choose a confirmed, ready recipe for each
operation. See [model configuration](model-setup.md#image-models)
for provider-specific settings.

| Task | Name in the UI |
|---|---|
| `image.fast` | Fast images |
| `image.create` | Quality images |
| `image.edit` | Image edits |
| `image.translate` | Image translation: only translation pipelines, such as [Headless Koharu](#headless-koharu) |
| `image.upscale` | Image upscaling |

In **Models → Image models**, set **Use for** on each recipe to **Fast**,
**Quality** or **Both**. New recipes default to **Both**. Creation uses
the Fast list unless the request specifies quality. Until you set up a
Fast list, it uses the Quality list. Fallback respects the same choices.
Edits and upscaling have their own lists.

The image tool uses the recipe's parts, LoRAs and defaults. Requests
can override the size and count. A batch can contain 1 to 16 images.
If the GPU runs out of memory, try a smaller batch. Private threads
use local models.

SeedVR2 upscales images and clips. If the host predates 2026-11-08,
[update it](host-operations.md#upgrade). The update gets a new ComfyUI
image with write access to the SeedVR2 model directory. ComfyUI starts
when the host loads an image recipe and stops when it unloads the last one.

### Check an image recipe

A recipe is unavailable if it exceeds the capacity of every image GPU
or the host lacks its template. After a rollback, check the host version
first. `GET /host/v1/recipes` reports the reason and lists no actions
for an unsupported recipe.

The project has tested Qwen-Image 2.1 edits with and without masks, and
Z-Image and Krea 2 Q5 on stable-diffusion.cpp. For other starters,
[verify the output on your hardware](host-operations.md#verify-a-host).
For OpenAI models and diagrams, see [image models](model-setup.md#image-models).

### Custom workflows

You can use a workflow that you built in ComfyUI on your own machine.

1. In ComfyUI, choose **Export (API)**. Lyrica cannot import the file
   produced by **Save**.
2. In **Models → Image models → Download model**, select the host and
   **Workflow**.
3. Give the workflow a name and select its function: Create, Edit, Video or
   Animate.
4. Paste the file or select it, then select **Import**.
5. Check the result in Edit workflow, change the settings that you want and
   select **Save**.

Edit workflow shows how the host read the workflow:

- the model files that the host did not find. Download them first, with
  the same file names.
- the settings of each node. Prompt, Seed, Steps and similar marks show the
  values that each image fills in.

After the save, the workflow is an image model as the others are.

**Built-in models.** **Edit workflow** on a built-in model opens the
workflow of that model.

- Save keeps your version for that model only. The other models on the same
  template and future updates do not change.
- On a MiniMax H3 video model, a version with changed nodes makes one clip
  of a maximum of 15 s, and it does not extend clips. To make longer videos
  again, use **Reset to template…**.
- **Reset to template…** deletes the custom revisions and puts the model
  back on the shipped workflow.
- **Save as new workflow…** makes a second model on a copy of the workflow.
  The first model stays as it is.

**Graph.** **Graph** shows the workflow as nodes and links, as ComfyUI
does. On a computer, you can do these things:

- Move nodes.
- Drag from an output to an input to link them. Only types that agree
  connect.
- Select a link and press Delete to remove it.
- Add a node from **Add node**. The list shows the nodes of the ComfyUI of
  this host. ComfyUI must have run one time.
- Set each setting on the node: Fixed with its value, or a blank such as
  Seed.
- Select a node and select **Delete node** below the graph.

The workflow saves the positions of the nodes. On a phone, the graph is
read-only. Edit in Form there. The host checks a graph as it checks any
save. Thus it still refuses a node that writes files.

**Revisions.** Each save keeps the version before it, in **Revisions**. You
can also ask the agent in a thread to change the settings of a workflow
("raise the second pass to 0.3 on my Krea workflow"). The agent saves the
change as a new revision.

**Custom nodes.** A workflow can need a custom node that the ComfyUI of the
host does not have. The workflow saves, but it does nothing until a host
update adds the node.

1. Select **Copy request**. This copies a request to add the node.
2. Give the request to the agent. The agent opens a pull request that pins
   the node.
3. Update the host after the pull request is merged.

The first time after an update, the node check occurs when ComfyUI next
runs a job.

**Scope.** Workflows belong to one host. You can use them only on a host
that you manage. For a shared host, you must be an administrator.

## Image starters

The times in this section are for an RTX 3090, unless the text gives a
different card.

### Krea 2

- **Krea 2 Turbo** (fp8, approximately 18.6 GB of files). It loads one
  stage at a time. The largest stage is approximately 13.5 GB. Adjacent to
  a 27B chat model on 24 GB, it runs only after the host unloads the chat
  model. The host never unloads a pinned model or a busy model.
- **Krea 2 Raw.** This is the undistilled model of Krea 2 at the same size.
  It shares the encoder and the VAE of Turbo, thus the download adds
  approximately 13.1 GB to Turbo. It uses 52 steps at CFG 4.5, not 8. Thus
  an image takes some times as long.
- **Krea 2 Turbo Uncensored** (ComfyUI hosts). This starter follows a
  community workflow. It uses the diffusion model of Turbo with an
  abliterated Qwen3-VL 4B encoder from Civitai, the Krea2T-Enhancer patch
  and a second pass for detail. The second pass adds a small time to each
  image.

Krea 2 Turbo Uncensored needs a host on a commit from 2026-11-08 or later.
Do an Update, or run `git pull && host/install.sh`. This gets a new ComfyUI
image. An older image cannot load the RES4LYF node.

**Realism by Stable Yogi v3.** The two starters are a community fine-tune
of Krea 2 from Civitai. They share one 14.1 GB model file, the encoder of
Turbo Uncensored and the VAE of Krea 2.

- The quality starter needs approximately 85 seconds for a 1152×1536
  image (estimated from 100 seconds at its earlier 16 steps). The fast
  starter needs approximately 15 seconds.
- Install the two. Put the fast starter in the **Fast images** task list
  and the quality starter in **Quality images**. The agent makes fast
  images, unless it asks for quality.
- The quality starter runs on ComfyUI only. The fast starter is also listed
  for stable-diffusion.cpp hosts, but it was not tested there.
- If Civitai refuses the download, add a Civitai token in Downloads →
  Accounts and try again.

**Three more Krea 2 fine-tunes.** These fine-tunes from Civitai each have a
quality starter and a fast starter, as Realism by Stable Yogi has. The
quality starter makes 1280×1280 images with a 4-step second pass at 0.2
(ComfyUI hosts). The fast starter makes 1024×1024 images. They share the
encoder and the VAE of Krea 2, and they need a Civitai token (Downloads →
Accounts). They run at CFG 1 with the steps of their makers:

| Starter | File | Steps and sampler | Fast | Quality | Note |
|---|---|---|---|---|---|
| **Kroma v0.3.1 Turbo** (fine-tune by lodestones) | 13.5 GB W8A8 | 8, euler | Approximately 14 s | 30 s | ComfyUI hosts only. It draws people a small quantity older than you ask. |
| **GonzaLomo Krea 2 v4** | 12.8 GB fp8 | 6, euler with the beta scheduler | Approximately 10 s | 35 s | |
| **CyberRealistic Krea 2 v4** | 13.5 GB fp8 | 8, euler | Approximately 14 s (estimated) | 35 s (estimated) | The most photographic. |

Their Civitai licences permit the sale of images. The licences of Kroma and
CyberRealistic also permit commercial use of the model. The licence of
GonzaLomo permits images only. As derivatives of Krea 2, they have the
content-filter requirement of the Krea 2 Community License, which the host
does not satisfy by itself.

### Qwen-Image

**Qwen-Image 2.1 Turbo.** This starter edits and creates. It has a bf16
diffusion model and an int8 Qwen3-VL 8B encoder, approximately 24.3 GB of
files.

- Its largest stage is 14.9 GB at 1024×1024. It shares the GPU with a chat
  model in the same way as Krea 2 Turbo.
- By default, it creates at its native 2K (2048×2048), which looks much
  more natural than 1 megapixel. An image takes approximately 29 seconds
  and uses almost 24 GB of VRAM at its maximum. On a smaller card, ask for
  1024×1024.
- It is the Qwen-Image starter for edits. After the install, put it
  first in the Image edits list of a column. If you like its images, also
  put it in the Fast images list or the Quality images list.
- A masked edit on it runs through LanPaint (a pinned ComfyUI node,
  GPL-3.0). On an RTX 3090, a masked edit and a plain edit of a large photo
  each take approximately one minute.

**Older Qwen-Image starters.** Qwen-Image (original), Qwen-Image 2512 and
Qwen-Image-Edit 2509 are not starters. Qwen-Image 2.1 replaces them. The
host has no template for them, on ComfyUI or stable-diffusion.cpp, so a
model from one of them does not run. Delete it.

**Qwen-Image 2.1 in bf16.** For ComfyUI hosts, Qwen-Image 2.1 is also
available fully in bf16.

- The **Qwen-Image 2.1** starter is the base model, not distilled, for the
  Quality images list.
- The **bf16** variant of **Qwen-Image 2.1 Turbo** uses the bf16 encoder,
  not the int8 encoder.
- Each is approximately 30.2 GiB of files. The second one that you install
  adds only its 13.3 GiB model.
- The largest stage is the 16.3 GiB encoder. Thus they go onto a 24 GB
  card.
- The two create and edit.
- A stable-diffusion.cpp host does not list them, and it lists no edit
  starter.

**Settings of the 2.1 starters.** The times are for one image at 2048×2048
on an RTX 3090 (24 GB). A faster card takes less time.

| Starter | Settings | Time for an image | Result |
|---|---|---|---|
| Qwen-Image 2.1 (base) | 25 steps, CFG 1 | Approximately 90 s | Natural skin with much texture. CFG 3 takes two times as long and does not show more detail. |
| **Qwen-Image 2.1 Max Realism** (also for Quality images) | The same model, res_2s sampler, beta scheduler, CFG 1 | Approximately 170 s | The most skin texture. It sometimes sharpens too much. |
| Qwen-Image 2.1 Turbo | 8 steps, CFG 1 | Approximately 30 s | Almost as real as the base. |

**Edits on the 2.1 starters.**

To speed up edits without a mask, open **Models → Image models** and
expand **Qwen-Image 2.1**. Open the model and find the copy on your host.
If you manage that host, enter **1**, **2**, **3** or **4** in **Edit
resolution limit** and press Enter or leave the field. Reopen the model
to check the saved value. Update the host if the field is missing on a
standard 2.1 starter.

- Choose 1 MP for speed or 4 MP (the default) for more detail. The limit
  applies to everyone using this copy, including Lyrica Local users.
- The host keeps the photo near its original size between 1 MP and the
  limit. It enlarges smaller photos and reduces larger ones, rounding
  both dimensions to multiples of 32 pixels.
- A smaller photo takes less time. On an RTX 3090, Turbo takes
  approximately 60 seconds at 4 megapixels and 25 seconds at 2 megapixels.
- To change a pose, say what moves and what stays. For example: "Show the
  woman walking. Keep her face, clothes and the background the same."
- A masked edit changes only the part around the mask and keeps the size of
  your photo. Use a mask when you want the remainder of a large photo to
  stay as it is.

**Notes.**

- Each 2.1 starter decodes with a texture-fix VAE (0.6 GiB, the same
  licence as the model). The VAE removes the fine checkerboard of the stock
  decoder and adds no time.
- A model that you installed from a 2.1 starter before these settings keeps
  its own settings. **Reset to starter settings…** in its drawer applies
  the new settings and keeps the files. For the base and Max Realism
  starters, the reset changes CFG 3 to CFG 1. An image then takes
  approximately half the time.
- A masked edit on a 2.1 starter needs a new ComfyUI node. Run **Update…**
  on the host before you make masked edits. The update gets a new ComfyUI
  image.
- To get the texture-fix VAE for an older model, install the Max Realism
  starter. It downloads only the VAE when the model and the encoder are
  there. Then select that VAE in the drawer of the older model.

**Qwen-Image 2.1 Translate.** This starter is gone. The harness no longer
uses a recipe from it for translation. Delete the recipe with **Delete…**
in its ⋯ menu, in Image models on the dashboard.

### FLUX

**FLUX.3 image klein.** This starter (ComfyUI hosts) creates and edits.

- With an image, it changes the image as you ask and keeps the remainder.
- It accepts a maximum of three more images as references ("put the woman
  from the second image on this bed").
- An edit has approximately 1 MP, in the shape of the image.
- More steps or a 2 MP edit do not help.
- If you edited the workflow before reference images were supported for
  creation, the model keeps your version. **Reset to template… deletes
  the model’s custom revisions.** To keep your edits, open **Edit workflow**
  and choose **Save as new workflow…** first. Return to the original
  model and choose **Edit workflow → Reset to template…**. Create an
  image with a reference to check the result. **Reset to starter settings…**
  changes generation settings and leaves the workflow in place.

| Starter | Licence | Files | Steps | Time |
|---|---|---|---|---|
| **FLUX.3 image klein** | FLUX Kommunity License, gated | 5.8 GB and a 4.9 GB Qwen3-VL 4B encoder | 16 at CFG 1 | 5 to 16 s |

It needs a Hugging Face token from an account that accepted its licence
(Downloads → Accounts).

**Older FLUX starters.** FLUX.1 schnell and FLUX.2 klein 4B and 9B are not
starters. FLUX.3 image klein is newer. A model that you installed from one
of them does not run, because the host has no template for it. Delete it.

### MOSS-Image

The **MOSS-Image** starters (ComfyUI hosts) use the 5B model of OpenMOSS
(Apache 2.0): a 5.4 GB int8 model with a 7.3 GB Qwen3.5 9B encoder. They
are good at text in pictures and at long, detailed prompts.

- **MOSS-Image** creates. It uses the ComfyUI settings: 25 steps of er_sde
  and CFG 2.5. An image at 1 MP takes approximately 16 to 22 seconds. The
  settings of the authors (50 steps of euler at CFG 3) looked the same and
  took two times as long.
- **MOSS-Image Edit** adds a community edit LoRA. The author of the LoRA
  gives no licence, and Comfy-Org hosts a copy. It edits one image at
  approximately 1 MP in 25 seconds. It follows "Change only the X to Y.
  Keep … unchanged." best.
- **Realism by Stable Yogi Moss v2** is a photoreal fine-tune of MOSS-Image
  from Civitai. It has a 3.6 GB INT4-ConvRot file and uses the encoder and
  the small VAE of MOSS-Image. It is for ComfyUI hosts and needs a Civitai
  token.

Realism by Stable Yogi Moss v2 uses the settings of its maker: 8 steps of
er_sde with the beta scheduler and CFG 1. A 1024×1536 photo takes
approximately 5 seconds, and it is much more photographic than MOSS-Image
itself. Its licence permits no commercial use and asks for credit.

### SDXL

- **RealVisXL V5.0** (one 6.9 GB SDXL checkpoint) is the starter to select
  for SDXL photos. With the same prompt, it looks much more like a
  photograph than base SDXL. A 1 MP image takes approximately 17 seconds
  (estimated from 10 seconds at its earlier 30 steps).
- **Juggernaut XL v9** (7.1 GB) is the other photoreal SDXL starter. It is
  a small quantity glossier. Its makers tell you not to serve it behind a
  paid API without their licence.
- As all SDXL models do, they read short phrases with commas between them
  best.

### H3 image models

**P-H3-Image** (ComfyUI hosts). These starters create and edit pictures
with the PrunaAI fine-tune of MiniMax H3.

- The int8 starter is approximately 29.5 GB of files. Its maximum is almost
  31 GB of VRAM, thus it needs a card of 32 GB or more.
- The w4a8 starter is approximately 20 GB. Its maximum is almost 21 GB,
  thus it goes onto 24 GB when no other model is loaded. A 2912×2912 image
  takes approximately 25 seconds at a maximum of 19 GB.
- It makes one image for each request, at 8 megapixels by default, as
  PrunaAI recommends. Smaller images look too sharp.
- The two starters need ComfyUI 0.44 or later. Update the host before you
  add them (an Update, or `git pull && host/install.sh`). This gets a new
  ComfyUI image. An older image does not have their nodes.
- Their weights use the MiniMax H3 Community License, as the weights of H3
  Turbo do.

**MiniMax-H3-Image** (ComfyUI hosts). These starters create and edit
pictures with the picture model of MiniMax.

- The defaults are 4096×4096, 6 steps, a maximum of 3 references and one
  image for each request.
- The model card of MiniMax says that the model operates from approximately
  4 to 20 megapixels, and best near 16. Thus new pictures have 16
  megapixels in all shapes (16:9 is 5456×3072). The host scales a picture
  to 16 megapixels before an edit. The host refuses more than 20
  megapixels.
- A recipe from before this change keeps 2048×2048 until **Reset to starter
  settings…**.
- The w4a8 starter makes a warm 4096×4096 picture in approximately 38
  seconds (8 seconds at 2048×2048). Its maximum is 23.3 GiB of VRAM and 29
  of 30 GB of RAM. Thus a 24 GB card with 30 GB of RAM has almost no spare
  memory.
- The starters share the text encoder of H3 Turbo (14.6 GiB). With Turbo
  installed, the int8 starter fetches approximately 20 GiB and the w4a8
  starter approximately 12.8 GiB.
- The int8 starter is for a large card. The w4a8 starter is for a 24 GB
  card, if the RAM of the machine holds the encoder and the model
  (approximately 27 GiB).
- They need ComfyUI 0.45, thus update the host first.
- Their licence is the MiniMax-H3-Image Community License. It excludes the
  same places as the H3 licence. It also needs the written consent of
  MiniMax above $1M of revenue each year, or to offer the model as a hosted
  service to other persons.

### Headless Koharu

**Headless Koharu** translates the text in pictures: comics and manga, and
signs, documents and photos.

**Install.** It is its own container, `koharu`.

- Select the Headless Koharu engine in `install.sh`, or [install it
  later](host-operations.md#install-or-uninstall-an-engine). It needs an NVIDIA
  card of compute capability 7.5 (Turing) or newer.
- Without such a card (for example, with only a CMP 100-210), the engine
  has no number in the list.
- On a host with the engine, Update… keeps it current. The update pulls
  the prebuilt image (`KOHARU_IMAGE` in `.env`). If the image is not
  available, the update builds it, which takes a long time.

**Models.** The models come from the **Headless Koharu** starter (Download
image model, **Does: Translate**). The starter is approximately 1.8 GB with
the font catalog of Koharu. The font catalog is for your own use, and you
must not give it to other persons.

- In **Models → Image models** in Lyrica, the **Translation** group then
  shows the model with each part, **Download the missing parts** and
  **Delete model…**.
- Put the model on the **Image translation** list (Tasks). That list
  accepts only translation pipelines.
- The agent reads the lines of the picture with the model, translates them
  and sends them back for lettering.

**Lettering.**

- **Style detection** is a checkbox at the bottom of the Translation group.
  It is off by default and set for each host. With it on, the model reads
  the lettering style of each comic line and uses the same style. With it
  off, all comic lines get one comic typeface.
- Signs, documents and photos get Helvetica Neue, or a gothic typeface for
  Chinese and Japanese.
- The typefaces cover Latin, Cyrillic, Greek, Chinese and Japanese. The
  model cannot letter other scripts, such as Korean.
- The first model on the **Look at images** list reads the lines of a sign,
  a document or a photo. Thus keep a vision model there (Qwen3.5 4B reads
  them well). Without one, the read fails.

**New parts.** A host update can add a part. These parts came after the
first release: the picture detector (PP-OCRv5, approximately 88 MB), the
picture clean-up (Big-LaMa, approximately 204 MB) and the three Helvetica
Neue font files (approximately 114 KB).

- After such an update, the model is missing until you select **Download
  the missing parts** again.
- Until then, the lettering of a picture fails. The error gives the name of
  the missing file and tells you to download the missing parts of Headless
  Koharu.

### Licences

- **Krea 2 (Turbo and Raw).** The weights use the Krea 2 Community License.
  They are free for non-commercial use and for commercial use below $1M of
  revenue each year. Section 4.2 requires a content filter at each location
  where the model runs. The host filters nothing. Thus an operator who
  installs the model must set up that filter.
- **Qwen-Image 2.1.** The weights use the Qwen Research License. It permits
  research and evaluation only. Commercial use needs a separate licence
  from Qwen. A notice with their attribution is necessary where a person
  passes the model on. An operator who installs that starter accepts these
  conditions.
