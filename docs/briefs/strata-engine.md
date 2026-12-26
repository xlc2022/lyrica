# Brief: Strata as a host engine, for Muse Glimmer 1.5 30B on a V100-class card

**Status.** Built: the image, the installer choice, placement, starters and
settings. The engine compiles, and its server starts under the host's
supervisor in the locked-down container. The long-conversation fix has only
its logic test. Still to do on a CMP 100-210: run this image, repeat the
conversation that was read again, and read a large picture.

Owner: the "Add Strata as a host engine" thread. Tests: the host with an
unlocked CMP 100-210 (Volta, 16 GB, a PCIe 1.0 x1 link).

## Why

Principle 1: a stronger local model on a card a host already has. On the
CMP 100-210, Strata wrote 65 to 104 tokens a second with 177K tokens loaded
and answered every question right. llama.cpp fits this model there with only
a short context. In an agent run, all 64 tool calls were valid and 7 of 7
planted bugs were fixed.

## The engine

- **Source:** `Niko1221/Strata` v0.2.38 (`91eb3c22`), the V100 kernels of
  `Abdelhayali/strata-v100` (`5e30172a`, one patch pinned by SHA-256), and
  `host/strata/checkpoint.patch`, ours. All are MIT. The image keeps the
  licences.
- **What runs:** `host/vllm/supervisor.py` (`ENGINE=strata`) exports the
  tokenizer to memory, writes the run config and starts Strata's
  OpenAI-compatible server.
- **Settings, from the test runs:** `--kv` always given, `GLIMMER_KV_RESIDENT=13`
  (the whole cache on the GPU), `GLIMMER_LOOP_BREAK=0` (its loop breaker
  rewrites answers), and `GLIMMER_MARGIN` unset (exact drafting: the text is
  the model's own).
- **Which files:** a Muse Glimmer GGUF that one card of compute capability 7.0
  holds whole with its drafter. Larger quants keep llama.cpp. The settings
  drawer names the server.
- **Context:** 200K with an F16 cache, or 256K with Q4_1. 256K with F16 ran
  out of memory. The host refuses it when it is saved.

| Context | Cache | Engine's memory |
| --- | --- | --- |
| 128K | F16 | 13.6 GiB |
| 200K | F16 | 14.5 GiB (15.5 GiB in `nvidia-smi`) |
| 256K | Q4_1 | 13.0 GiB |

- **Sharing the GPU:** a model fills its card, so the host unloads the
  others first and loads nothing beside it. A load took about 2 minutes over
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

Measured on the test host without the patch, at about 98K tokens: a reply sent
back unchanged read 33 tokens, one sent back changed and shorter read all
98,375 (129 seconds), and one of 5,041 tokens read all 103,816 (138 seconds)
even when unchanged.
With it, the same cases read only the end of the conversation. The copy adds
0.2 to 0.25 seconds before the first word of a turn.

These still read the whole conversation again:

- another conversation or a side request on the same model, since the engine
  keeps one conversation;
- each turn of a conversation with a picture in it, 30 seconds for 30K tokens
  (Strata fixed this in v0.2.42);
- the first turn of a new day, since the model's template puts the date at
  the top.

## Pictures

**Vision** starts off (the operator's choice, 2026-12-26), because one picture
holds up every chat on the model for minutes. The starters still bring the
projector, and the switch turns it on.

Meta's INT4 projector runs on the processor (`--vision-mode cpu`), so the
context stays at 200K or 256K. It reads correctly and slowly. Timed on the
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
- Turn thinking off: the model always thinks (low, medium or high).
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
