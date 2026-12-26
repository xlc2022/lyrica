# Brief: Strata as a host engine, for Muse Glimmer 1.5 30B on a V100-class card

**Status.** Built, and run on a CMP 100-210: the image loads, answers other
containers by name, and keeps long conversations from being read again. Not
measured on this image yet: writing speed, an agent session and a large
picture (all three come from the same engine built by hand), and the
abliterated starter.

Owner: the "Add Strata as a host engine" thread. Tests: the host with an
unlocked CMP 100-210 (Volta, 16 GB, a PCIe 1.0 x1 link).

## Why

Principle 1: a stronger local model on a card a host already has. On the
CMP 100-210, Strata wrote 65 to 104 tokens a second with 177K tokens loaded
and answered every question right, at low reasoning effort. llama.cpp fits this model there with only
a short context. In an agent run at medium effort, all 64 tool calls were valid and 7 of 7
planted bugs were fixed.

## The engine

- **Source:** `Niko1221/Strata` v0.2.38 (`91eb3c22`), the V100 kernels of
  `Abdelhayali/strata-v100` (`5e30172a`, one patch pinned by SHA-256), and
  `host/strata/checkpoint.patch`, ours. All are MIT. The image keeps the
  licences.
- **What runs:** `host/vllm/supervisor.py` (`ENGINE=strata`) exports the
  tokenizer to memory, writes the run config and starts Strata's
  OpenAI-compatible server.
- **These settings are the V100 build's.** They come from runs on compute
  capability 7.0, the only cards the host gives Strata. A Strata build for
  other cards needs its own settings, limits and measurements.
- **Settings, from the test runs:** `--kv` always given, `GLIMMER_KV_RESIDENT=13`
  (the whole cache on the GPU), `GLIMMER_LOOP_BREAK=0` (its loop breaker
  rewrites answers), and `GLIMMER_MARGIN` unset (exact drafting: the text is
  the model's own).
- **Sampling:** temperature 1.0, top-p 0.95 and top-k 64, from Meta's
  `generation_config.json`. The cards of both quants name the same.
- **Reasoning effort:** the model takes low, medium, high and xhigh. Meta's
  default is xhigh, and its card names high or xhigh for coding and agent work.
  The host sends Lyrica's Low as low, Medium as high and High as xhigh. A
  thread where nobody chose a level uses Medium, so the model gets high. A
  request that names no effort gets xhigh, from the model's template.
- **Which files:** a Muse Glimmer GGUF that one card of compute capability 7.0
  holds whole with its drafter, while that card allows llama.cpp and isn't
  excluded. Larger quants keep llama.cpp. The settings
  drawer names the server.
- **Context:** 200K with an F16 cache, or 256K with Q4_1. 256K with F16 ran
  out of memory on 16 GB, where the host refuses it. A larger card gets 256K
  with F16 by itself when that fits.

| Context | Cache | Engine's memory |
| --- | --- | --- |
| 128K | F16 | 13.6 GiB |
| 200K | F16 | 14.5 GiB (15.5 GiB in `nvidia-smi`) |
| 256K | Q4_1 | 13.0 GiB |

- **Sharing the GPU:** a model runs alone on its card, also on one with room
  to spare. The host unloads the others first, and unloads Strata before
  another model loads there. A load took about 2 minutes over
  the x1 link.

## A conversation that was read again

In 1 of 62 agent turns the engine read all 103K tokens again (138 seconds).
The engine continues a conversation from the point where the new prompt
departs from the last one. The drafter keeps only its last 2,080 tokens. The
last turn ended at token 103,130, so the drafter reached back to 101,050. The
new prompt needed 101,020. It missed by 30 tokens, and the engine dropped
everything.

`checkpoint.patch` keeps a copy of the short windows as they were when the
last prompt had been read, about 180 MiB in locked system RAM, and never on
disk. When the live state can't continue, the engine goes back to that copy
and reads only what follows. This also covers a long reply whose text the next
prompt changes, and **Stop** while a prompt is read. When an edited message
continues from below the copy, the copy is cut to the text they share, so a
**Stop** there is covered too. It takes no GPU memory.

Measured on the test host:

| Next prompt | Without the patch | With it |
| --- | --- | --- |
| Reply sent back changed and shorter, 98K tokens | read 98,375 (129 s) | read 128 (0.7 s) |
| After a reply of over 5,000 tokens | read 103,816 (138 s) | read 5,664 (9.2 s) |
| That reply changed near its start | read 103,691 | read 4,921 (8.2 s) |
| 128K tokens, sent again after **Stop** | not measured | read 29,757 (49 s) |

The copy adds 0.2 to 0.25 seconds before the first word of a turn. At
temperature 0 two of the resumed answers matched a freshly loaded model
exactly. The one after **Stop** worded one sentence differently, and this is
not explained. The likely cause is rounding, because reading started at a
different token: a read that never used the copy, but began 138 tokens in, gave
that same text. The control on the unpatched engine was not run.

These still read the whole conversation again:

- another conversation or a side request on the same model, since the engine
  keeps one conversation;
- each turn of a conversation with a picture in it, 30 seconds for 30K tokens
  (Strata fixed this in v0.2.42);
- the first turn of a new day, since the model's template puts the date at
  the top.

## Pictures

**Vision** starts on where the GPU has room to read the pictures, and off
where only the processor could (the operator's choices, 2026-12-26). The
drafter is on by itself on both. The switch overrides it.

- **Room for them**, as on a 32 GB V100: `--vision-mode gpu`. The host counts
  5 GiB for it, which is strata-v100's figure, beside the model, the drafter
  and 200K of context (or the context that is set). Strata's own planner reads
  pictures on the GPU from 23.5 GiB. strata-v100 timed 24 to 42 seconds for a
  new picture, on a second card. No 32 GB card has run this host's image.
- **No room**, as on 16 GB: one picture would hold up every chat on the model
  for minutes, so it starts off. The starters still bring the projector.

On 16 GB, Meta's INT4 projector runs on the processor (`--vision-mode cpu`), so
the context stays at 200K or 256K. It reads correctly and slowly. Timed on the
test host's four-core i5-4590, with the build made by hand:

| Picture | Before the first word | The same picture again |
| --- | --- | --- |
| 256 px | 77 s | 2 s |
| 512 px | 318 s | 2 s |
| 896 px, the largest it reads | 26 min 29 s | |

- A larger picture is scaled down to 896 px. Every picture is stretched to a
  square, so a wide screenshot loses its proportions. Reading one is untested.
- Strata ends an engine that says nothing for 300 seconds. The host's config
  allows four hours (`engine_silence_s`), enough for the four pictures a
  request may carry. An engine that has stopped working is still ended after
  90 seconds. The answer's stream carries a keep-alive every 10 seconds, so
  no time limit of the host or lyricad ends it.
- The GPU can't read them on a 16 GB card. The engine expands the projector
  to 3.6 GiB, and the smallest setup measured (128K, Q4_1) leaves 2.5 GiB.
- A request takes up to four pictures of 8 MiB each, and no GIFs.

## What Strata doesn't do

- More than one request at a time. Others wait.
- Turn thinking off: the model always thinks.
- Log probabilities, or erasing its conversation on request. The text stays
  in memory until the next conversation or an unload.

## Safety

The container has the models network alone, a read-only root, no capabilities,
no logs and no core dumps. The server runs with `--offline`. Its spill folder,
picture cache and saved slots, which would write conversations to disk, are
never turned on.

## Open

- Strata v0.2.44 has Volta kernels of its own and both fixes above. Its speed
  against this build is unmeasured. If it is as fast, it replaces both patches.
- The abliterated starter hasn't been run.
- Not tested on this build: an agent session (at xhigh, on no build), **Stop**
  in an ordinary turn or while a picture is read, a different message after a
  **Stop**, wide screenshots, and any card with more than 16 GB.
- `checkpoint.patch` gained two safety checks after the runs above: a copy of
  another size is never put back, and a drafter that reads the whole context
  continues only when its cache starts at the first token. Its rules are tested
  as the image builds. No card has run that image yet.
