# Model serving settings

Open **Models → Text models**, expand a model and choose **Settings** for
the copy on the host you want to configure. The host dashboard also provides
a **Settings** button for each text model.

## Placement and memory

Use **Auto** for automatic placement or **Choose GPUs** to select the
devices. In **Overview → Edit**, set the servers each GPU can run and
the memory it should keep free. If a placement cannot work, the host
explains why when you save.

**Save** applies the settings the next time the model loads. On a
loaded model, **Save and reload** applies them immediately. For
automation, use `PUT /api/u/<user id>/offerings/<offering id>/serving`.

| Symptom | Adjustment |
| --- | --- |
| Two chat models keep unloading each other | The default context uses the available GPU memory. Reduce **Context length** on one or both models. |
| The host reports `context_unknown` | Enter the model's supported **Context length**. The host could not read it from the files. |
| A model leaves too little room for other tasks | Review the KV cache type or, for vLLM, reduce the GPU memory share. |

### Maya context length

Open **Text models**, expand the model and choose **Settings → Serving**.
On the host dashboard, open **Model settings**.

Leave **Context length** blank. At load time the host estimates the
largest window that will fit. For Maya starters the range is 256K to
1M tokens. The host respects the model's trained limit. To use a fixed
length, enter the number of tokens. For example, enter `262144` for 256K.
Clear the field to return to automatic sizing.

Each parallel chat needs its own cache. Reducing **Parallel** can leave
more memory for a longer window. Choose **Save and reload** for a running
model. Check **Context** on the expanded copy after it loads.

If Maya reports a smaller window than requested, the host stops the load
before sending a message. Free GPU memory or enter a shorter length and
try again. You can set a length below 256K by hand.

### System RAM

A host can give a part of its system RAM to llama.cpp models. Then a model
or a quant that is larger than the GPUs still runs, but more slowly.

1. Set **System RAM** in GB for the host. It is off until you set it. The
   setting is in the **Edit** drawer of the host in Models, Hosts and
   endpoints, or on the Overview of its dashboard. A 96 GB machine permits
   a maximum of 76 GB. The remainder is for the prompt caches of llama.cpp
   and vLLM, and for the system. A vLLM chat model takes its cache when it
   loads, and the cache cannot go to swap. It takes the cache from the RAM
   that the setting leaves, thus at the maximum it takes none.
2. Select the **System RAM** setting of the model and give it a limit in
   GB. The setting is on the **Serving** tab of its Settings drawer in
   Lyrica, or in the model Settings of the dashboard.

- With the setting selected, an automatic context is the longest context
  that the GPUs and that quantity of RAM can hold. A context that you type
  fills the GPUs first and puts the remainder in RAM.
- With the setting cleared, the model stays on its GPUs. The host does not
  save a context that the GPUs cannot hold.
- Models that already used RAM keep a limit of the full allowance after the
  update.
- Rebuild Lyrica, then run Update… on each host. Until you update a host,
  it refuses the System RAM setting of a model. All other saves operate.

### Embedding table

Some models have a table that llama.cpp keeps off the GPUs and reads from
the model file during operation.

- Qwen3.8-Flash-Next and Gemma 4 have an embedding table for each layer.
- Qwen 4 has an 11.5 GB n-gram table, which is the second part of its
  starters.

When downloads or other files fill the memory of the machine, long prompts
become very slow while the GPUs are idle. The **Embedding table** setting
of the model moves the table:

- **RAM** loads the table into memory. The memory comes from the System RAM
  allowance, thus you must set an allowance.
- **GPU** loads the table onto the first GPU of the model. This uses space
  that the context and other models can no longer use.

[host/README.md](../../host/README.md#models-and-gpus) and
[host/API.md](../../host/API.md#placement-and-serving-settings) give the
meaning of each setting and tell you how the host places and unloads
models.

### Projector

For [Maya starters](host-library.md#set-up-a-maya-model), use the
**Vision** switch in **Serving**. A llama.cpp starter loads the projector
listed for its variant. For an imported model, the host looks for a nearby
`mmproj` file.

- For a fine-tune with a name that is different from its base, select a
  different projector in **Projector**, in the drawer of the model in
  Models, Text models. The list shows each `mmproj` file on the host. The
  selection applies at the next load.
- A model that you downloaded without its projector, MTP or DFlash file shows
  **Missing files** there. This downloads the file from the Hugging Face
  repository of the model into the same folder.
- A projector uses approximately its file size in GPU memory. Thus a model
  that only just goes into the memory can need a shorter context.
- Hosts get these two functions on their next update.

### Stretch

A chat model can serve more context than its trained context with a YaRN
stretch. The details are in
[host/API.md](../../host/API.md#recommended-settings).

1. Open the **Settings** of the model on the dashboard, or the **Serving**
   tab of its Settings drawer in Lyrica.
2. Set **Stretch** to the factor, for example 4.
3. Set **Context length** to the context that the model must serve.

You can also ask the agent to do this. The `models` tool asks you on a card
before it changes a setting.

- The stretch increases the maximum that the model can serve: the trained
  length multiplied by the factor. Context length still selects the context
  that the model serves.
- **Original context** is the length from which YaRN scales. Its default is
  the trained length.
- With no setting, a llama.cpp or vLLM chat model gets the largest context that goes onto its
  GPUs, to a maximum of its trained length. If the host cannot find the
  trained length, it does not load the model. Set a Context length.
- Only a model with its own System RAM selected keeps a part of itself in
  RAM. Its context is then the largest that the GPUs and its limit hold.
- Thus a model can fill a GPU, and the host unloads it when a different
  model needs the space. Set a smaller context to keep the two models
  loaded.

**Recommended values.** The hint of the editor shows the values that the
model card recommends. **Look up** in the Settings of the model reads the
card. It asks for the repository when the host does not know it. For a
factor above the value of the card, it asks "<publisher> documents N. Save
anyway?".

**Memory.** Each model row shows "stretched ×N" and the size of its KV
cache. The KV cache grows with the context length. Thus a stretched model
can need a lower context or more memory.

**vLLM.** The host reports a stretch on a vLLM model as not tested
(vllm#58870) until its image has the correction. llama.cpp is the safer
selection for a stretch.

### Text LoRAs

A llama.cpp chat model can also load text LoRAs. The details are in
[host/API.md](../../host/API.md#placement-and-serving-settings).

1. Run Update… on the host.
2. Put a GGUF LoRA adapter in the models folder of the host, in any
   subfolder. Its path must not contain "," or ":". The adapter must be
   converted with the llama.cpp `convert_lora_to_gguf.py`. PEFT safetensors
   are not supported at this time.
3. In **LoRAs** in the Settings of the model, select **Add…**. The list
   shows the adapters for the architecture of the model.
4. Give each adapter a **Strength** from 0 to 2.

A save loads the model again. Each adapter uses space on the first GPU of
the model.

### One large GPU

On a host with one large GPU, voice, a large chat model and images compete
for memory.

- On 24 GB, the 27B model in the table below at 128k leaves no space for a
  pinned voice. You have two options. Keep the voice without a pin and
  accept the 30-second first use after a change. Or pin the voice and serve
  the chat model at a shorter context.
- An image recipe such as Z-Image uses 19–22 GB alone. Thus, on 24 GB,
  chat, voice and images run one after the other. Pin only the models that
  must answer immediately.
- Whisper on vLLM needs a memory share of approximately 0.1 of a 24 GB
  card.

### Measured context limits

These values were measured on an RTX 3090 (24 GB) with Qwen3.8-27B Q4_K_M
on llama.cpp:

| Context | KV cache | Result |
|---|---|---|
| 128k | q8_0 | Fits: about 22 GB; 41–55 tokens/s out, about 750 tokens/s prompt |
| 336k (stretch factor 2) | q4_0 | Loads: 23.8 GB |
| 352k | q4_0 | Refused at load, too big |
| 384k and up | q4_0 | Refused when saved |
| 600k | q4_0 | Refused when saved: 3.6 GB short; needs 48 GB |

Thus the 600k stretch needs a 48 GB GPU. On 24 GB, stay at 336k or below.
One sleep run of a night was completed correctly on this model at 128k in
7.5 minutes.
