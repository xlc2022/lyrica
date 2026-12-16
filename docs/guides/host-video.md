# Video models

Open **Models → Image models → Download model** and select a ComfyUI
host. Choose a video starter, review its model sizes and license, and
download the required parts. Check the [recipe instructions](#use-a-video-recipe)
for the inputs each operation accepts.

## Starters

ComfyUI hosts list these video starters. A host on stable-diffusion.cpp
does not list them. The H3 starters for a 24 GB card are in
[More H3 starters](#more-h3-starters).

| Starter | Files | Note |
|---|---|---|
| Wan 2.2 T2V 14B, Wan 2.2 I2V 14B | Approximately 37 GB each | |
| **Wan 2.2 T2V 14B Q5**, **Wan 2.2 I2V 14B Q5** | Approximately 30 GB each | The same two models as Q5 GGUF quants, for a 24 GB card and less system memory. |
| LTX-2.5 Distilled | Approximately 40 GB | Goes onto a 96 GB card. |
| MiniMax H3 Turbo | Approximately 42 GB | Goes onto a 96 GB card. |

- Wan 2.2 TI2V 5B is not a starter. The 14B Q5 starters make much
  sharper clips. The host has no template for it, so a model from it does
  not run. Delete it.
- All four 14B starters also fetch a small RIFE model that changes their 16
  fps to 32 fps. A second install of a starter adds RIFE to a recipe from
  before it.
- On an RTX PRO 6000, H3 Turbo makes a 5-second clip at its default
  1920×1088 in approximately 2 minutes. This is sharper than 1344×768,
  which takes 1 to 1½ minutes. More steps or a different sampler do not
  help.

## Use a video recipe

After a recipe is confirmed, put it in the **Videos** row of Models, Tasks.
This is the last row below Images, and its picker lists only the video
recipes of model hosts. As an alternative, run
`lyrica admin models preset set private video '<host>/<recipe>' --user ada`.
Until a column has a video recipe, the `image` tool cannot make clips.

- The tool skips cloud models and plain endpoints in the list.
- The harness saves a clip encrypted in the folder of the thread, in
  `videos/`. Files shows its poster.
- A clip can start from a prompt. With a recipe that animates (for example
  Wan 2.2 I2V), it can start from an image as its first frame.

**Clip length.** A clip is from 1 second to the maximum of its model:

| Model | Maximum |
|---|---|
| Wan 2.2 | 8 s |
| LTX-2.5 | 10 s |
| H3 | 15 s for one clip, and 60 s for joined clips |

H3 joins clips of a maximum of 15 s into one clip. It can also make a clip
of any length longer. For that, the tool sends only the last seconds of the
clip to the host and joins the new seconds to it in the sandbox.

**Time and GPUs.** A clip takes from some minutes to most of an hour. It
holds the GPU of its ComfyUI until it is complete.

- With two GPUs, `COMFY_GPU` selects the GPU for images and videos.
- `COMFY_GPU=0,1` in `host/.env` (then `host/install.sh`) runs one ComfyUI
  on each GPU. Then two clips or images run at the same time, one on each
  GPU.
- Each GPU then loads its own copy of a recipe. Thus keep system RAM free
  for the frames of each clip that runs. H3 Turbo at 1920×1088 needs
  approximately 10 GB for 16 s and 36 GB for 60 s, and half of that at
  1344×768. A clip that SeedVR2 upscales needs a maximum of 18 GB, which is
  the limit that the host sets.
- The host measures a recipe again on each GPU, because the copy on each
  GPU is its own model. The host never measures a SeedVR2 recipe. SeedVR2
  releases its models after each job, thus the host plans it from its file
  sizes.

**Shape and steps.**

- When the call asks for a shape (for example 16:9), the host keeps the
  area of the recipe and adjusts the size to the step of its template.
- If you ask the agent for a number of steps, the agent sends that number
  for that clip. The steps of a recipe itself are **Steps** in its block in
  Models, Image models.

## The Wan 2.2 14B starters

- The 14B starters use the 4-step LoRAs of lightx2v from its
  Wan2.2-Distill-Loras repository (T2V 1217, I2V 1022). These LoRAs move
  and follow camera directions much better than the first LoRAs.
- A recipe from before this change keeps its first LoRAs. The `swap` change
  of the host moves it to the new LoRAs.
- On a 3090, a 5-second 1280×720 clip takes approximately 4½ minutes. More
  steps or a different shift change little.
- With 32 GB of system memory, the system sometimes stopped a 14B Q5 clip
  because memory was not sufficient (approximately one in six). Give the
  machine more memory if you can.

## Licences and gates

- **Wan 2.2** is Apache 2.0.
- **LTX-2.5.** Its repository is gated. The install needs a Hugging Face
  token from an account that accepted the LTX-2.x Community License (free
  below $10M of revenue each year). The host checks its files against the
  checksums of the hub at the download, because no checksum is pinned.
- **MiniMax H3.** Its licence prohibits these things in the US, the EU, the
  UK and South Korea: to use, host or run the model, and to use its output.
  Before you install it, find where the host and its users are.

The ComfyUI image got a new node that saves video. Thus the next Update or
`host/install.sh` builds the image again.

## SCAIL-2

ComfyUI hosts also list a **SCAIL-2** starter (approximately 28 GB of
files). It moves the subject of an image as the person in a driving clip
moves.

- The `image` tool uses it from the **Videos** list, as it uses any video
  recipe. It needs an image and a driving clip.
- The driving clip is an MP4 of a maximum of 1 GiB. The maximum is 64 MB
  until the host has run Update… since 2026-11-23.
- On a 3090, a 5 s clip at 1280×704 took 9 to 14 minutes, with 21 GB of
  VRAM and almost 30 GB of system memory. Thus give the machine more memory
  than the card has.
- Its weights are MIT. It finds people with SAM 3.1, which uses the SAM
  License of Meta. That licence permits commercial use. It requires an
  acknowledgement in publications, lawful use (privacy law included) and
  obedience to trade controls.
- Its node that reads frames is one more addition to the ComfyUI image.
  Thus the next Update builds the image again.

## More H3 starters

**MiniMax H3 Turbo w6a8.** This starter is for a 24 GB card. It is
H3 Turbo with the w6a8 model of Comfy-Org (approximately 15 GiB) and the
4-step 768p LoRA of lightx2v. It runs at 1344×768.

**Community models.** Two community H3 models are also starters. Each has
an int8 size for large cards and a 24 GB size (Cobijada w4a8, Singularity
w6a8).

- **Cobijada H3 Hybrid** is a merge of the two checkpoints of H3
  (uncensored). It uses the LoRA of Turbo. As int8, it chains clips to a
  maximum of 60 s.
- **Singularity H3 v2** is the most used fine-tune. It is ref2va only. It
  runs on its own template at 6 steps, with its speed LoRA at 0.7. It makes
  clips from text or animates an image. As int8, it chains to 60 s as Turbo
  does.
- The 24 GB file of Singularity is the w6a8 r2 of WAS (16 GB). On a 3090,
  it runs as fast as the w4a8 (approximately 155 s for a 5 s clip) and
  stays nearer to the int8.

**Realism twins.** Each community model has a **Realism** twin. The twin
also fetches the Realism People LoRA of fal (0.12 GiB). This LoRA gives
faces, skin and gestures that stay good in close-up.

- The strength is 0.7, or 0.5 on Singularity. This is below the value 1 of
  the card, which smeared faces in our tests.
- The host starts the prompts of a twin with the trigger word of the LoRA,
  r34l1sm.

**Limits of the 24 GB starters.** The w6a8 and w4a8 video starters make one
clip of a maximum of 5 s and do not extend it. On a 24 GB card with 30 GB
of RAM, a chained clip used all the memory. For longer videos, use the int8
starters on a large card.

- A recipe that you installed from one of them before 2026-11-15 gets that
  5 s limit only after **Reset to starter settings…**.
- Until then, an installed Singularity recipe also keeps 4 steps, not 6.
- A recipe from the old Singularity w4a8 starter still runs. But Reset to
  starter settings refuses it, because that starter is gone. Install the
  w6a8 starter.

**Licences.** The repositories of the community models say Apache 2.0. But
the models are derivatives of H3 and use the licence of H3.

**H3 LoRA files.**

- The host now counts each H3 LoRA file as an H3 file, also when its name
  does not say so. Examples are the Realism People of fal and the H3 Flex
  of Pika. Thus
  you can add it to an H3 recipe or ask for it for one clip.
- Since 2026-11-15, the host counts a w6a8 H3 file (the Turbo w6a8 of
  Comfy-Org, the w6a8_r2 of Singularity) as H3, not as P-H3-Image. Update
  the host to get this.

## MiniMax H3 VFX Edit

ComfyUI hosts also list **MiniMax H3 VFX Edit** (approximately 42 GB of
files). The text encoder and the VAEs are those of H3 Turbo. Thus, with
Turbo installed, it fetches approximately 24 GB.

- Put it in the **Videos** list too.
- The `image` tool gets a clip and an instruction ("make it night"). It
  changes the clip and keeps its motion, timing, camera and sound, for a
  maximum of 15 s of the clip.
- The clip is an MP4 of a maximum of 1 GiB. The maximum is 64 MB until the
  host has run Update… since 2026-11-23.
- The starter is the ref2va checkpoint of H3 with a 4-step turbo LoRA and
  the community VFX Edit LoRA. It is an experimental research release with
  the licence of H3, thus the same places are excluded.
- It goes onto a 96 GB card.
- Its node that reads clips is new in the ComfyUI image. Update the host
  before you install it (the Update menu, or `git pull &&
  host/install.sh`).
