# Brief: LoRAs for text models

**Status:** Merged as three stacked PRs: #1336 (host), #1338 and #1339;
untested on a GPU when built.

Owner: the "Support Qwen 4 models" thread. Tests: the development
deployment's hosts (one RTX 3090; two RTX PRO 6000).

## Why

The operator wants to run a text model with a LoRA, for instance an
uncensoring adapter on Unsloth's Qwen4 35B-A3B quants, and to choose its
strength per chat. Image recipes already take LoRAs (host/API.md, "LoRAs
for one job"); text models can't. llama.cpp's server has what's needed
(tools/server/README.md at the host's pin):

- `--lora FNAME` and `--lora-scaled FNAME:SCALE,...` load adapters at start,
  each with a global strength (`lora-scaled` in a router preset).
- A request's `lora` field, `[{"id": 0, "scale": 0.5}, ...]`, sets the
  strengths for that request only. An adapter it leaves out gets 0.
  Requests with different strengths aren't batched together, and a slot
  whose strengths change clears its prompt cache
  (`lora_should_clear_cache`, server-common.cpp), so its prompt is read
  again.
- An adapter is a GGUF whose `general.type` is `adapter` and whose
  `adapter.type` is `lora` (llama-adapter.cpp). It must share its
  model's `general.architecture`.

Principle 1: the operator's model works this month.

## What

1. **Finding them.** `scanTextModels` recognises a GGUF LoRA (the two
   keys above) and lists it, with its architecture, size and
   `adapter.lora.alpha`, under the host's adapters (`GET /host/v1/models`
   gains `adapters`), not as a model. It is downloaded the way any file is
   today (by repository, or a starter's file). Deleting one goes through
   the usual Delete from host.
2. **Turning one on.** A llama.cpp model's settings gain
   `loras: [{ file, strength }]` (strength 0 to 2, default 1). `validate`
   refuses an adapter that isn't on the host or whose architecture
   differs (the host's settings route checks it, as it does a picked
   projector). `writePreset` writes `lora-scaled = <path>:<strength>,...` in
   the list's order, so the adapter ids are that order; an adapter deleted
   since is left out. A change applies at the next load, or on Reload, as
   any setting does. Each adapter's size
   counts on the model's first GPU (llama.cpp splits it with the layers;
   counting it on the first GPU is slightly cautious). The measurement
   already includes it.
3. **Model settings row.** Serving gains a **LoRAs** row: the adapters on
   the model, each with a typed strength "of 2", and **Add…** listing the
   host's adapters for this architecture. It goes in both the host
   dashboard and Lyrica's Text models Settings drawer. Its home in
   docs/ux.md is set by UI review before it's built.
4. **Strength per chat.** The thread drawer's Models section gains a
   **LoRAs** row after Thinking, shown only while the conversation model
   loads with LoRAs: each adapter by name with a typed strength "of 2",
   empty meaning the model's own (its placeholder), 0 turning it off for
   this chat. A project's **New threads** gets the same row after
   Thinking. Lyrica sends the strengths as the request's `loras` (by file);
   the host maps them to llama.cpp's ids and sends every adapter, so one
   left out keeps the model's strength rather than llama.cpp's 0. The
   thread drawer's tooltip says that chats with different strengths on one
   model take turns and read their prompt again. The strengths go with
   every call to that host copy under the thread's context (compaction and
   titles too), so the chat keeps one voice; a model change drops them.

## Out of bounds

- PEFT safetensors adapters (`adapter_model.safetensors`). llama.cpp's
  `convert_lora_to_gguf.py` needs the base model's config and safetensors
  index; a later step.
- vLLM. Its LoRA support is a separate design.
- Speed. A LoRA on a MoE model's experts is slow: one publisher measured
  decode at 18.9 instead of 96.5 tok/s (SC117's Qwen4 35B-A3B card).
  Ready-merged models stay the fast way.

## Tests

- library: a LoRA GGUF header is an adapter with its architecture, not a
  model.
- routing (host/test/routing.test.ts, "loads LoRAs…"): an adapter isn't a
  model; the settings route refuses a missing or mismatched adapter; the
  preset carries `lora-scaled` in order; a request's strengths by file
  become llama.cpp ids, all of them; a deleted adapter drops out.

## Docs

host/API.md (adapters, `loras`, the request field), host/README.md,
docs/contracts.md (the request field Lyrica sends), docs/ux.md (both rows,
once UI review has set them), docs/models.md.

## Handoff

Done: the plan, agreed with the operator 2026-12-06; UI review set rows 3
and 4 (row 3 in Serving after Projector: each adapter's short name in mono,
its size, Strength "of 2", Remove; an "Add…" select; "No LoRAs for <arch>
on this host." when there are none; "Missing on this host" for a saved one
that's gone. Row 4 after Thinking, before Fallback, each input named
"Strength of <name>", with the muted line "Chats with other strengths on
this model take turns, and each reads its prompt again." only while a value
differs from the model's; saved strengths are dropped when the model
changes). Steps 1 and 2 and the request mapping: PR 1336. Row 3 and the
host dashboard's parity with Lyrica's Serving: PR 1338. Row 4 and Lyrica
sending `loras` (thread strengths in the user's settings,
`thread.loras.<thread>`, for one host copy; a project's in the
`loras` column of its `project_settings` row, user step 32): PR stacked on 1338. Next: a test on a
GPU with a real adapter.
