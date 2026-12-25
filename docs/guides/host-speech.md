# Dictation and read aloud

A transcription model converts microphone input to text. A speech model
reads replies aloud. Configure them independently in **Models → Tasks**.

1. Open **Models → Text models → Download model** in Lyrica, or choose
   **Download text model** on the host dashboard.
2. Select **Starters**, choose a compatible model and select **Download**.
3. Add the installed model to **Dictation** or **Read aloud** in the
   appropriate column. Choose a voice in the speech model's **Settings**.

## Starter availability

If the list is empty on an older host, [update the host](host-operations.md#upgrade).
The available starters depend on the
[engines](host-installation.md#choose-the-engines) of the host. If the
engine is not there, the starter says so and can install it with the model
([Install or uninstall an engine](host-operations.md#install-or-uninstall-an-engine)).

- The voice starter needs Kokoro. It runs on the CPU, except on NVIDIA.
- The dictation starters need whisper.cpp (NVIDIA only) or vLLM (not on
  Vulkan, and not on a CMP 100-210). The starter shows its engine.
- The voice starter includes three voices: `zm_010`, `zf_001` and
  `af_maple`.

**Manual download.** For other voices, or where a starter does not show, do
the download manually from the machine. The dashboard port needs no
password there. First list the files of a repository:

```sh
curl -sS 'http://127.0.0.1:7236/host/v1/hub/files?source=huggingface&repo=onnx-community/Kokoro-82M-v1.1-zh-ONNX&revision=6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3'
```

Then ask for the necessary files by name:

```sh
curl -sS -H 'content-type: application/json' -d '{
  "source": "huggingface", "repo": "onnx-community/Kokoro-82M-v1.1-zh-ONNX",
  "revision": "6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3",
  "files": ["onnx/model.onnx", "config.json", "tokenizer.json", "tokenizer_config.json", "voices/zm_010.bin", "voices/zf_001.bin", "voices/af_maple.bin"] }' \
  http://127.0.0.1:7236/host/v1/downloads
```

The answer is `202` with the downloads. `GET /host/v1/downloads` shows
their progress, and the dashboard shows the same. A model with shards or
with more than one file shows in the library when all files are there.

**The models.**

| Model | Repository and revision | Files | Size |
|---|---|---|---|
| The voice | `onnx-community/Kokoro-82M-v1.1-zh-ONNX` at `6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3` | `onnx/model.onnx`, `config.json`, `tokenizer.json`, `tokenizer_config.json` and the `voices/*.bin` that you want | All 103 voices are approximately 330 MB |
| Dictation, on vLLM | `openai/whisper-large-v3-turbo` at `41f01f3fe87f28c78e2fbf8b568835947dd65ed9` | `model.safetensors` and each `.json` and `.txt` file in the list | Approximately 1.6 GB |
| Dictation, on whisper.cpp | `ggerganov/whisper.cpp` at `5359861c739e955e79d9a303bcbc70fb988958b1` | `ggml-large-v3-turbo-q8_0.bin` | Approximately 0.9 GB |
| Dictation, larger, on vLLM | `mistralai/Voxtral-Mini-4B-Realtime-2602` at `2769294da9567371363522aac9bbcfdd19447add` | `consolidated.safetensors`, `params.json`, `tekken.json`, `config.json`, `generation_config.json`, `processor_config.json` | Approximately 8.9 GB |

- **The voice.** `zm_010` was the best voice for English words in Mandarin
  text.
- **Voxtral.** Do not download `model.safetensors`, which contains the same
  weights again. Voxtral needs approximately 14 GB of a GPU with any
  context. The default context of dictation, 16k, is approximately 20
  minutes of audio. Thus a 16 GB card holds only this model.

**A warmer voice: Qwen3-TTS.** This voice is for NVIDIA hosts with the
Qwen3-TTS engine only.

- It sounds more natural than Kokoro, and one voice speaks Mandarin and
  English.
- It is approximately ten times slower, but still faster than speech. It
  uses approximately 5 GB of a GPU.
- There are two starters of approximately 4.5 GB each:
  `Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` (the voices Vivian, Ryan, Sohee
  and six more) and `Qwen/Qwen3-TTS-12Hz-1.7B-Base` (the voice Friend).
- For a manual download, get `model.safetensors`, each `.json` and `.txt`
  file, and `speech_tokenizer/`.
- Select the voice in the Settings of the model, as for Kokoro.
- The image of its server (approximately 7.4 GB) comes with the next
  Update… or `install.sh` run of the host, on NVIDIA hosts only.

**Pins.** If the GPU has space, pin the voice model and the dictation
model. Use **Pin** in the ⋯ menu of the model in the library, or `POST
/host/v1/models/pin`. Then no model waits for a load when a person speaks
or listens.

- Together, the two models use approximately 4.2 GB of VRAM on an NVIDIA
  host.
- On AMD or without CUDA, the voice runs on the CPU, where Kokoro is
  sufficiently quick.
- Warm, on an RTX 3090, the host speaks a 24-second reply in 0.7 s and
  transcribes it in 0.25 s.
- On the CPU only, Kokoro needs approximately 1.3 s for a 5-second
  sentence.
- Without pins, the host moves models in and out. The first use after such
  a change takes approximately 30 s.

**The task list.** Put Whisper in the `speech.transcribe` list of the
Private column. General threads also use it, until the General column has
its own Dictation list.
