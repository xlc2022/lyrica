# Models

Each model call goes through one router. The router selects the model for
each task from the presets and columns of the user and from the selections
of the thread. The code is in `core/src/models/` (no Pi),
`extension/src/models.ts` and `session.ts`.

## Guarantee

The Pi session of a private thread or a local-only thread holds only local
endpoints. Thus nothing in it can call a cloud model: not the conversation,
not a child thread, not the compaction or the retries of Pi. Anything that
a general thread sends to a cloud endpoint is outside this guarantee.

## Endpoints and offerings

An endpoint has a name, a kind (`cloud` or `local`) and an API.

### Custom endpoints

A Custom endpoint declares its kind. It accepts an OpenAI-compatible base
URL and an optional API key.

- A base URL without a scheme gets `http://` (local) or `https://` (cloud).
- A base URL without a path gets `/v1`. Thus `10.0.0.5:1234` is saved as
  `http://10.0.0.5:1234/v1`.
- A given path is kept.

### The Hosts and endpoints page

The page shows the difference between a plan and a keyed service with
pills: ChatGPT plan, Codex plan, Grok plan, Claude plan, API key or Claude
Console.

- A cloud row also shows Text, Vision and Image when they are offered.
  Image needs an adapter that can call a marked image model, and a key
  where one is necessary.
- A plan shows its kind and "only you", plus an explicit account label from
  sign-in if one was supplied. It does not show its placeholder URL.
- A keyed endpoint shows its URL and a masked key suffix (the last four
  characters, omitted for keys of four characters or fewer). No token is
  returned.
- Capability pills wrap below the name on a phone.
- Model selections name the endpoint after the model, muted. The endpoint
  is truncated first.
- Add endpoint suggests **ChatGPT** for that plan and **OpenAI** for
  api.openai.com. The names can be edited.
- Endpoint names accept letters, digits and `-`, a maximum of 40
  characters.

### IDs, labels and where endpoints are stored

**Permanent IDs.** Each endpoint has a UUID, and its name is a label that
can change. Each model that it offers is an **offering** with its own UUID.
Thus the same model on two endpoints is two offerings.

- Presets, columns and thread selections name offerings (`ModelRef` is
  `{ offeringId }`).
- A new name for an endpoint, or a change of its URL or key
  (`editEndpoint`), keeps each ID.

**Labels.** People and the agent name a model as `<endpoint>/<model>`, with
`shared.` before the name of a shared endpoint. Thus the two never collide.

- The `<model>` of a host recipe is its name (`modelName`), never its
  `recipe/<id>`. Each picker, each list and "Made with" name it in the same
  manner.
- `find(userId, idOrLabel)` accepts the two forms, and a recipe by name or
  by ID.
- The models of a saved workflow are stored by offering ID
  (`workflowSpec`). Thus a new name breaks nothing.

**Shared and own.** **Shared** endpoints are in `self.db`. Only an
administrator can add, change or remove them. Each user can use them. The
**own** endpoints of a user are in their `user.db`.

### Paused endpoints and disabled models

**Paused.** `editEndpoint { paused }` pauses or resumes a plain endpoint or
a plan. The column is `paused_at` on `endpoints`. Expand-only self step 3
and user step 12 add it to databases that were made before it. The router
skips the endpoint ("is paused") until it resumes. A model host pauses
itself (`hostControl`).

**Enabled.** Each model in the list of an endpoint has an Enabled checkbox,
selected by default. This is how an endpoint with hundreds of models, such
as OpenRouter, is decreased to the small number that must be available.

- The call is `setDisabled`. The value is `disabled` in the hand-set JSON
  of the offering, thus there is no schema change. The route is
  `PATCH …/endpoints/:id/models`, for one model, some models or all models.
- When the checkbox is cleared, the model leaves each task list in the
  presets and columns of the user, and the catalogue that the harness
  reads.
- The router skips the model. When the own list of a thread or a named
  model still holds it, the reason is "it is switched off in <endpoint>'s
  list".
- No picker, library or `textModels` (the models that the agent can
  name for a subagent) shows it. `find` does not find it.
- Only `offerings(userId, endpointId)`, the own list of the endpoint,
  returns it, with a mark. Thus the checkbox can be selected again with the
  ID and the settings of the model intact. Discovery keeps the mark.
- The models of a shared endpoint are the decision of an administrator, as
  its other settings are. A model that an administrator switches off stays in
  the lists of the other users, where the router skips it. Their next edit to
  such a list, or a save of it as a preset, drops it (`checkList`).
- `addModel` (a model added by hand) with the ID of a switched-off model
  switches it on again.

### Discovery

`discover` reads `GET /v1/models`.

- A new model gets an offering.
- A model that the endpoint stops listing keeps its offering, with the mark
  `missing`. It gets the offering back if it returns.
- Models can be added by hand (`addModel`). Those never get the mark
  missing. A missing model that is added by hand is one of them from then on.

**When an endpoint is read.** An endpoint is read when it is added or
edited, on Refresh, and after a model reload.

- Local endpoints (servers and hosts) are also read one time for each
  daemon run, in the background, the first time that the key of a user is
  unlocked (`rereadLocal`). Thus an offering that was stored before
  discovery learned to read something gets it after the next restart.
- A shared endpoint is read as an administrator. One that does not answer
  is tried at the next unlock of a user.

**Read model lists daily** (`readDaily`, `setReadDaily`;
`settings.read_daily` in `user.db`, on by default).

- One time each hour, `lyricad` calls `rereadDaily`.
- `rereadDaily` discovers again, one at a time, each endpoint whose list
  was not read for a day. It does this for each unlocked user with the
  setting on: their own endpoints, and the shared ones when they are an
  administrator.
- Only the list is read, never a model. Thus a model that an endpoint drops
  goes the usual way: missing, then gone and in Clean up.
- Paused endpoints and signed-out endpoints wait. One that does not answer
  is tried a day later.
- The day is counted in memory from the last read or try. Thus a restart
  reads each list one more time.

### Capabilities

The capabilities are: context window, tools, vision, embedding, rerank (a
Qwen3-Reranker: a host says so, or it is set by hand), image, edit, upscale
and thinking levels.

What each server reports:

| Server | What it reports |
|---|---|
| OpenRouter | The context, tools, thinking and modalities. The context is the smaller of the `context_length` of the model and the `top_provider.context_length` of the provider, because a free provider frequently serves less. |
| llama-server | The context (`meta.n_ctx`). On `/props`: its chat template, vision and slots. |
| vLLM | The context, as `max_model_len`. |
| LM Studio | The context, vision, thinking, embedding models and tool use, on its own API (below). |
| KoboldCpp | Neither the context nor the capabilities. |

**llama-server and `/props`.**

- A router, whose list gives the state of each model, is asked one model at
  a time and only about loaded models. The cause is that it can load a
  model that it is asked about. A model that is not loaded keeps what
  `/props` said of it the last time.
- A server that lists one model with no state is asked one time.
- The template is read as a model host reads a template. A template that
  reads `enable_thinking` has a thinking switch (one level, medium). A
  template that names `tools` accepts them.
- The offering gets the mark `llamaServer`.

**Set by hand.** Anything can be set by hand (`setCapabilities`), which
overrides discovery. When image, edit, upscale or transcribe is set to off,
the model leaves the lists of that task in the presets and columns of the
user. Thus no list keeps an entry that the router would
skip.

### Probes

`probe(userId, endpointId)` is `up` when `/v1/models` answers in 5 seconds.

- For a local endpoint it also warns, and does not block, when the host
  resolves outside the own network of the owner. The own network is
  loopback, RFC 1918, `fd00::/8`, or the Tailscale tailnet
  (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`).
- `*.ts.net` names resolve through the resolver of the host.
- A local endpoint on plain HTTP whose host is not loopback or the tailnet
  gets the mark `unencrypted`.

### The same model on other endpoints

`sameModel` finds the same model on other endpoints of the same kind by
name, for a suggested fallback or replacement. It ignores an organisation
prefix, a file extension and quantisation words (`baseName`).

## Model hosts

A paired model host (the `host/` of the Model host thread) is an endpoint
with `api: "host"`. It is always local. It has an ordered list of addresses
and the pinned key fingerprint of the host.

- Shared hosts are in `self.db`, and only an administrator pairs or manages
  them.
- A personal host is in the `user.db` of its user, and no other person sees
  it.
- The code is in `core/src/models/host.ts`.

### Keys and pairing

**The key of the daemon.** Each `lyricad` has one ECDSA P-256 key and a
self-signed certificate. They are made on first use and kept in `self.db`
(`host_identity`).

**Pairing** (`pairHost`) follows `host/PAIRING.md`:

1. The code is normalised and checked before anything is sent.
2. On one TLS 1.3 connection that presents the certificate of the daemon,
   the fingerprint of the host is read.
3. The proof of the code, bound to the two fingerprints, is sent.
4. The proof of the host is checked.
5. Only then is the key of the host pinned.

A failure gives a plain reason: no code, an incorrect code, a host that
cannot prove that it knows the code, or no address that can be reached.

- `pairHost(…, { endpointId })` pairs a host again after its key changed,
  and keeps each ID.
- Pairing waits a maximum of 10 seconds for the answer of the host. It
  checks that the name is free before it uses the code.

### Addresses and calls

**Addresses** (`setHostAddresses`) can change at any time. Trust and IDs
stay. A GET or a HEAD is sent one more time, on a new connection, when a
kept-alive socket that the host already closed resets.

A new connection uses the first address that answers with the pinned key
(`connectAny`):

- It starts with the address that answered last, then uses the sequence of
  the list.
- The next address starts when the one before it failed, or gave no answer
  in 300 ms.
- A changed key ends the call. No later address is used.

A TCP keepalive finds a host that lost its power or network during a job in
approximately 70 seconds. It does not find this for a tailnet address that
goes through the `tailscaled` of the harness, because that socket ends on
the machine of the daemon.

**Calls** go through `fetchFor(endpoint)`. This is undici, with a connector
that checks the key of the host before it gives the socket. Thus nothing is
sent to a host whose key changed.

- A changed key ends the call immediately with "This host's identity
  changed. Pair it again." The call never tries the next address.
- There is no session resumption.
- `modelRuntimeFor` gives the Pi provider of each host this fetch. Thus
  chat, tools and streaming go through the `/v1` of the host.
- To do so, it wraps the `prepareRequest` of the runtime. This is an
  internal of the `ModelRuntime` of Pi, checked against Pi 1.11.0. Check it
  again when Pi is upgraded.
- The same wrapper adds the saved settings of each offering.

**Unreachable.** A host that cannot be reached, or does not answer in 30
seconds, gives a plain reason ("blackwell can't be reached."), a 502
through the daemon.

**Away.** A host that cannot be reached, or answers `paused`, `restarting`
or `unpaired`, gets the mark down in the health cache. Thus the next model in
the list answers. `busy` and `unavailable` give the mark only on a request
that runs a model (`/v1`, images, videos, Koharu). On other requests they are
about one part of the host, for example its download service.

- The undici dispatcher of the host and its connections have an `error`
  listener. Thus a reply that is cut off in mid-stream fails its call, not
  the process.
- `probe` reads `/host/v1/status` and counts only `running` as up.

### Maya models

The host discovers vision, drafting and refusal directions from the
model and its companion files. See [Maya starters](guides/host-library.md#set-up-a-maya-model).
The host controls vision and drafting at load time. Only a copy that
reports `capabilities.ablate` gets an `ablate` field on chat requests.
A thread choice wins over the user's preference for that copy. The
default is on, including at the server when a client omits the field.
An unsupported copy ignores the thread choice.

### Waiting for the GPU

Each `/v1` request to a host has a random `X-Lyrica-Job` tag from
`hostFetch`. The queue limit is 15 minutes, or 60 for a Maya copy
with automatic DSpark calibration. Stop cancels a turn earlier.
The transport sets no timeout on the response headers.

- Pi allows 30 minutes for a host to start answering (`HOST_ANSWER_MS`),
  including prompt processing. For copies advertising `dspark` it allows
  75 minutes to include both calibration runs.
- The chat requests of a thread go through the `waitingFetch` of the
  extension, which reads the job each 2 s while it is queued.
- The `gpu_wait` event of the thread says what it waits for: other work
  (`busyWith`) or the load of its model.

### Live counts

The own turns of a thread ask for live numbers:

- From a llama.cpp model (on a host, or a plain llama-server): its prompt
  progress and its timings for each token (`return_progress`,
  `timings_per_token`).
- From the vLLM model of a host: usage on each chunk
  (`continuous_usage_stats`).

The host starts vLLM with `--enable-prompt-tokens-details`. Thus its usage contains the cached tokens of the
prompt (`prompt_tokens_details.cached_tokens`). Pi reads them as
`cacheRead` (the Cached of Tokens, the prompt speed) and the meter reads
them as `cached`. Neither server streams anything while it reads the
prompt. Thus the line counts its seconds there.

The `LiveCallMeter` of the extension reads those numbers from the
`provider_stream_event` of Pi. For all other servers, it uses the estimate
of the prompt from the context, and the output counted at four characters
for each token. The `live_call` event of the thread contains the numbers,
and the chat shows them in place of its dots (docs/ux.md).

### Host discovery

**Discovery** reads `/host/v1/models`: the context length, tools, vision,
embeddings, the checksum of the file (`digest`), the server on which the model runs (`server`: llama.cpp or
vLLM) and thinking.

How thinking is read:

| The model | Result |
|---|---|
| A chat template with an `enable_thinking` switch | One level, sent as `chat_template_kwargs.enable_thinking`. |
| A template that always thinks (it opens `<think>` itself, as that of DeepSeek R1 does) | No switch. |
| A template that writes `<think>` itself | Reported as `opensThinking`. |
| A host model that reports levels | It gets `reasoning_effort`, as each OpenAI-compatible endpoint does. |
| Levels with no `off` (a template that reads `reasoning_effort`, that of GLM-5.3) | `alwaysThinks`. Off thinks at medium with a note. The host gives the level to the template in the word of the template (the high of GLM-5.3 is its max). |
| A host model with levels and an `off` (the template of Qwen 4 reads the switch and an effort) | It is sent `reasoning_effort: "none"` for off. The host changes this into the switch of the template. |

Those words come with the model as `levelNames`. The Thinking select of the
thread drawer shows them, with no Off for a model that cannot stop
thinking.

### Status, control and updates

- **`hostStatus`** returns the status of the host (GPUs, placements, loaded
  and pinned models, VRAM, queue) to each person who can use the host.
- **`hostControl`** pauses, resumes or restarts the host. It answers with
  the full status after that, because the own answer of the host is only
  its state.
- **`hostUpdate`** asks a host to update to the version that the daemon
  runs: an `update/…` tag with its commit, or only the commit for the
  latest merge. The daemon refuses if it runs neither.
- The own updater of the host checks the update again (host/README.md,
  "Updates").
- A host whose updater works counts as down. While it restarts, the page
  keeps its last status. Thus the page shows Updating, not Unreachable. After
  15 minutes without an answer (`UPDATE_SILENCE_MS`) the page shows
  Unreachable.

### The status on the Models page

`pageStatus` is the state of an endpoint for the Models page.

- An endpoint that was seen down in the last 30 seconds is not asked again.
- Nothing waits more than 3 seconds. Thus a host that is off does not hold
  the page.
- This is important because the shell polls `GET …/models/page`, which asks
  for the status of each endpoint, app-wide on each open tab. It polls on
  load, each 30 seconds (10 while a host updates or moves its models
  folder) and on focus.
- A host that updates is asked on each look. The cause is that each look
  gives it the mark down, and the cache would hold the page on one step of
  the update.
- A cloud endpoint whose provider would get a real probe request is asked a
  maximum of one time each 90 seconds. Its last answer applies between
  probes. Local endpoints stay at 30 seconds.
- A host that last answered paused, pausing or restarting keeps that status
  on the page while the router skips it. Thus the page can offer Resume.
- A host that answered `unpaired` (it revoked this server) says
  `unpaired: true` until it answers again or is paired again. Thus the page
  can offer Pair again….

### Unpairing

To unpair a host is to remove the endpoint. `releaseHost` then asks the
host to forget this server (`DELETE /pair/v1`, host/PAIRING.md), unless a
different endpoint pins the same host key.

- Such an endpoint is a shared one, or the own endpoint of a user. It is
  read from `host_pins` in `self.db`. This table holds the host keys of
  each user and is refreshed each time their `user.db` is indexed.
  Expand-only self step 4 added it.
- A user with no `host_pins` row was not indexed since then. Thus the host
  stays paired.
- A host that cannot be reached, or is older than `DELETE /pair/v1`,
  continues to list this server until it is revoked there. The removal
  answers `stillPaired: true`, thus the page can say so.

### What users of a shared host see

Each user who can use a shared host sees its addresses, its fingerprint and
its status (the path of its models folder included), as they see the URL of
a plain endpoint. That is deliberate: none of it is a secret.

## Cleaning up

### Stale and gone

- An endpoint whose probes, discovery and calls all failed for 14 days is
  **stale**. A reply that comes back clears this (`reportUp`, from each Pi
  session).
- An offering that was missing for 30 days is **gone**.
- The router skips the two.

### The nightly prune

`prune` runs each night. It removes gone offerings that no list names:

- A shared offering is removed only after the lists of each user were
  indexed and none names it.
- The own offering of a user is removed while they are unlocked.
- A shared offering that was gone for 7 days is removed also while lists
  name it. It leaves a tombstone. The lists of a locked user drop it at
  their next unlock.
- The Remove of an administrator in Clean up does the same sooner.

### The Clean up list

`cleanup(userId)` lists the stale endpoints and the gone models that the
user can see. For each, it gives:

- where it is used (the presets, columns, threads and saved workflows of
  the user)
- how many lists of other users name it
- the same model on a different endpoint, if there is one

### Redirects and tombstones

- `replace(actor, from, to)` deletes an offering and leaves a **redirect**
  to a different offering of the same kind (a shared one for a shared one).
- `removeOffering` and `removeEndpoint` leave **tombstones**.
- A new redirect points earlier redirects at its target. Thus chains are
  one hop long.
- `resetIds` gives an endpoint and its offerings new IDs. `merge` puts one
  endpoint into a different one of the same kind and place. The two leave
  redirects.

**Shared redirects** are in `self.db` (`offering_redirects`), and the
router follows them immediately.

- The lists of each user (presets, columns, thread selections, saved
  workflows) are rewritten the next time that their `user.db` is
  opened. For a user who is locked, this is at their next unlock.
- The user gets a one-time notice (`notice`, `dismissNotice`) that names
  the old label.
- The model that a project gives its new threads follows a redirect as a
  list does. The LoRA strengths that were set for it are cleared.
- A list that becomes empty is cleared.
- `redirect_pending` records who did not rewrite yet. A redirect that
  nobody needs is deleted.

**Personal redirects.** The redirects of a **personal** endpoint are
applied to the lists of its owner immediately. Thus they are not stored.

**Shared references.** `shared_refs` in `self.db` records which shared
offerings the lists of each user name, for Clean up and
the prune. It holds only IDs.

**The earlier migration.** Existing `{ endpoint, model }` selections were
migrated to offerings when a `user.db` was first opened, in one transaction
with its endpoints. References to models that no longer existed were
dropped and named in the notice.

**Forgotten threads.** The lists, the selections and the call records of a
forgotten thread go with it (`forgetThread`).

### Tables

| Database | Tables |
|---|---|
| `self.db` and `user.db` | `endpoints`, `offerings`, `offering_settings` |
| `self.db` | `offering_redirects`, `redirect_pending`, `shared_refs`, `shared_refs_indexed`, `host_pins` |
| `user.db` | `model_presets`, `model_columns`, `thread_models`, `thread_choices`, `local_only_threads`, `starred_offerings`, `model_calls`, `call_totals` |

See `core/src/models/schema.ts`.

## Presets and lists

The Tasks table has two columns, **Private threads** and **General
threads**. Each column follows a **preset**. A preset is a named map from a
task to an ordered list of models, or to the list of a different
task (`{ same: task }`).

### Scopes

A preset has a scope:

- **private:** local models only. It is offered in the two columns, because
  a local-only table is valid in all places.
- **general:** local and cloud models, mixed freely. Its lists fall back in
  sequence across the line, with a mark on each model, as Custom did.

### Built-in presets and Custom

Each user has two built-in presets: **Local** (private) and **Cloud**
(general).

- They cannot get a new name or be deleted. Their lists can be saved over.
- A preset name has 1 to 40 characters, is unique for the user (case does
  not count) and is never "Custom".
- When a preset in use is deleted, each column that followed it becomes
  Custom with the same lists, and each thread that chose it follows its
  column again. No model selection is lost.
- A column follows a preset, or is **Custom** with its own table. A Custom
  column remembers from which preset it came (for **Save to**).
- Private threads and local-only threads always resolve from the Private
  column, which can follow only a private preset.

### The selections of a thread

- The own selection of a general thread is a preset, through
  `setThreadPreset`. With none, the thread uses its column.
- The own lists of a thread (`setThreadModel`) override the preset.

### The Embeddings list

Recall by meaning reads the Embeddings list (docs/memory.md). Its first
model that can be reached embeds each memory and the query of each message.

The copies on different hosts must be the same model file. Thus they have
one model ID and share one index. A different model embeds the pool again.

### The Reranking list

Automatic recall reads the Reranking list (docs/memory.md, "Reranking").
Its first model that can be reached says which of the found hits are about
the message.

- The list accepts only rerankers (`rerank`), which no other list offers.
- When the list is empty, recall shows its hits as they were found.
- `models.rerank` sends each memory to the `/v1/completions` of the model
  and reads a yes or a no.

### `same` and the defaults

`same` names a task of the same kind (text, embeddings, reranking, images,
speech) that does not itself follow a different task. Thus it is one level
deep.

The first entry of a preset brings the defaults:

- Titles, compaction and watching follow cheap subagents.
- The sleep phases follow strong subagents.

**Watching.** Watching was added later. Thus a preset that was stored
without an entry for it is read as one that follows cheap subagents, unless
cheap subagents themselves follow a different task. Only a project chat has
a `watching` list of its own, because only it makes looks. A `watching`
list on all other threads is refused.

**Compaction.** The compaction entry is stored but not used, because
compaction uses the chat model of the thread.

**No list.** A task with no list follows chat. The exceptions are
embeddings, reranking, the image tasks and the speech tasks.

### Profiles

Profiles were cloud, local and custom. On migration, they became the
built-in Local and Cloud presets. A custom profile that was not empty
became a general preset with the name Mixed.

## Choosing a model

`resolve(task, ctx, need?)` goes through the list that decides the task.
That list is the list of the thread. If there is none, it is that of the
preset of the thread, then that of its column (after `same`), then that of
chat. `resolve` follows redirects. It returns the first
model that can answer, with the models that it skipped and why.

### When a model is skipped

A model is skipped in these cases:

- It is gone, or set to off in the list of its endpoint, or its endpoint is
  stale.
- Its endpoint is known to be down. The health cache holds the result of
  each probe and each failed connection (`reportDown`) for 30 seconds.
- It cannot do the call: no tools when tools are necessary, a context
  window smaller than the conversation, or, for image tasks and speech
  tasks, not the capability that the task needs.
- Free models only is on and the model is known to cost money (below).
- Outside a general column, it is of the other kind than the list. The kind
  of the list is local in a private thread or a local-only thread, cloud in
  the Cloud preset, and in other cases that of the first model of the list.
  Thus nothing falls back across the local/cloud line.

### Private and local-only contexts

In a private context or a local-only context, a cloud model throws
`CloudModelForbidden`, from whichever source it came.

- The settings refuse a cloud model where it cannot be used.
- A replacement or a merge never changes the kind of a model.
- A private thread is always local-only.

### Fallback off

A thread, the new threads of a project, the default of the user, and sleep
each have a Fallback switch, on by default.

- With the switch off (`ctx.fallback === false`), `resolve` uses only the
  first entry of the list. Nothing after it answers.
- Thus a machine that is away makes the task `Offline`: the turn waits, the
  fallback of a call stops, and the retry of Pi is cancelled.
- A model that cannot do the call gives a `NoModel` that ends with "and
  Fallback is off".
- `defaultFallback`, `setDefaultFallback`, `threadFallback` and
  `setThreadFallback` (null follows the default) keep the switch in
  `user.db` (`settings.fallback`, `thread_choices.fallback`).
- `inheritContext` gives a branch or a subagent the switch of its parent,
  whatever the default becomes.

### A model asked for by name

`need.first` holds offering IDs that are tried before the list, for that
one call. `need.after` holds those that are tried after it. The list itself
does not change. Thus its first model is the second selection.

Image calls fill `need.first` from `namedImageModels(ctx, action, name)`:

- It gives the models that can do the action whose name is the given one.
  Case, spaces and punctuation are ignored.
- When no model has that name, it gives those whose name contains it
  ("Krea2" finds "Krea 2 Turbo").
- Those in the list come first, in the sequence of the list.
- An exact name never widens to its variants ("Qwen-Image 2.1" is the base
  model, not "Qwen-Image 2.1 Turbo bf16").
- When no copy of a model with that exact name can do the action, `unable`
  says why. The call fails before a model is called. A different model does
  not answer in its place.

Which models can match:

- Each image model of the user can match, not only those in the list. The
  `names` of the result, for the error when a name matches none, are only
  the models of the lists that do the action, from `imageModels`.
- A private context or a local-only context matches only local models.
- Free models only still applies.
- A named model answers whatever the create tier is.
- With Fallback off, only the named model is tried.

**`passedOver`.** `Resolution.passedOver` lists the skipped models that
were able to answer, not those that do not do the call. The reasons are:
their machine was away, a call to them failed, Free models only excluded
them, they were named, or they do not have a LoRA that the call names.

`callWithFallback` adds the models on which its calls failed to
`passedOver` and to `skipped`. The reason is that of the host when the host
answered but failed the job ("its host said: ComfyUI refused the
workflow"). In other cases it is "it couldn't be reached".

### A host asked for by name

A recipe that is copied to two or more hosts keeps its name on each. Thus a
name alone cannot select one.

`modelsOnHost(ctx, tasks, host, named?)` matches the name of the host as
the name of a model is matched (an exact match has precedence over a
partial one), with local endpoints only.

- **With `named`** (the IDs that `namedImageModels` found): it keeps those
  on that host, in their sequence.
- **Without `named`:** it gives the models on the lists of the tasks
  that are on the host and can do a task, in the sequence
  of the list. The cause is that a model outside the lists answers only
  when it is named.
- The models become `need.first`. Thus the usual list still follows, and a
  fallback to a different host is reported in `passedOver`.
- `hosts` are the endpoints that it matched. `known` is each local endpoint
  with a model for the tasks, for the error that is returned to the agent.

### Probes before a call

`resolveLive` first probes the selected endpoint (2 seconds) when its
health is not known recently and there is a later model for a fallback.
With `probeLast`, as sleep asks, it always probes.

### Every model away

- When the list of a task is set but each model in it was skipped because
  its machine is down or stale, `resolve` throws `Offline`. This is a
  `NoModel`, with the task and what was tried.
- A list where nothing is applicable to the call gives a plain `NoModel`.
- Before `Offline` is thrown, `resolveLive` asks those machines again, in
  sequence. Thus a machine that came back a moment before answers
  immediately.

**`callWithFallback`.** `callWithFallback` runs a call that is not a Pi
turn on each model in sequence. Such calls are a title, a look at the
threads of a project (`watching`, "Watching threads", in the context of the
project chat), speech and images.

- A machine that cannot be reached or is away (`isUnreachable`) gets the
  mark down, and the next model tries.
- The `model_unavailable` or the `too_big` of a host gives only that model
  the mark down.
- All other failures are those of the call itself.
- Each model is tried one time for a call, however long the call takes.
- When no model answers, it throws `Offline` with each model that was
  tried.

`resolveModel` returns only the selected `{ offeringId }`.

`callContext(userId, pool, threadId)` reads the local-only switch, the
preset, the thinking level, the Fallback switch and the lists of a thread
from `user.db`.

## Each turn

`openThreadSession` returns `prepare()`. `lyricad` runs it before each
turn, and delegation runs it one time for each subagent. `prepare()` does
these steps:

1. It resolves the chat model (`subagent.strong` for coder subagents) with
   `resolveLive`.
2. It changes the session to that model.
3. It sets the thinking level.
4. It prepares the call record.

### A route that changes before the handoff

If the saved conversation route changes before the first provider handoff,
a hosted turn discards that preparation. It prepares the same pending
message or wake on the new route. It stores no call row and no messages for
the discarded attempt. A save after the handoff applies to the next turn.
It does not replay the turn that was already sent.

### Connection errors and retries

A connection error during a turn gives that endpoint the mark down. This
includes a reply that is cut off in mid-stream.

- When Pi retries, the chat model is selected again first
  (`prepare({ retry: true })`). The probe takes a maximum of one second, in
  the two-second pause of Pi. Thus the retry goes to the next model in the
  list.
- When no model is left, the retry is cancelled and the turn ends.
- A host's refusal is known by its code (`replyFailure`, which reads it from
  the text of the failed reply). An away code marks the host.
  `model_unavailable` and `too_big` mark only the model, and only when a
  different model can answer. If none can, the turn shows the reason of the
  host. Pi then tries a `model_unavailable` again, but not a `too_big`.
- Pi does not retry a 507 or a 401. Thus `retryElsewhere` gives such a
  refusal the status 503 in the turns of a thread.
- A session opens on its chat model also when that machine is down or
  could not run the model a moment before (`evenIfDown`), because each turn selects again.
- The retry rewrites the call record of the turn. Thus a turn is one call.
- The probe of `resolveLive` only asks if the endpoint answers. The address
  check never delays a turn.

**OpenRouter 404.** The 404 "Provider returned error" of OpenRouter (the
provider to which it routed cannot run the model) is not retried.
`markUnservable` replaces it with a plain line that names the provider and
the model, in words that Pi does not retry. The turn ends with that line.

Tools are asked of a model only when the thread has tools.

### Recent calls

**Recent calls** (`recentCalls`, `model_calls` in `user.db`) hold these
data: the time, the thread, the task, the ID of the model that answered
with its label, endpoint and kind, the fallback that was used and why, and
a note (for example, a model that was not able to think). They never hold
prompt text.

**Retention.** The nightly `prune` keeps each record of the last 31 days
(`CALLS_DAYS`). It never keeps fewer than the latest 500 records, nor more
than 20,000 for each user. IDs increase with time, thus it trims by ID.

**Folded totals.** Before the prune, a transaction folds counted turns into
`call_totals` (pool, thread, label, kind, tokens, gpu_ms, calls). When a
thread is forgotten, its totals are also removed. User schema step 10 adds
this table and the nullable `model_calls.read_tokens`.

**What a host measured.** An image call or a video call on a model host
also keeps what the host measured of it.

- The call is `recordSampling`, by the ID that `recordCall` returns. User
  step 23 adds the nullable columns `sampling_ms`, `steps`, `images` and
  `pixels`.
- The data are: how long the samplers of the workflow ran and their steps
  (host/API.md, `sampling`), how many images the call made, and the pixels
  of the first image.
- The data are read back as `sampling` on the record. Status shows its
  seconds for each image.
- Each image call or video call also records how many it made in `images`
  (the `images` of `recordCall`, read back as `images` on the record,
  measured or not). Status shows the count in its Output cell.
- An image upscale that accepted a clip also sets `clip` (the `clip` of
  `recordCall`, user step 24, read back as `clip: true`). Thus Status
  counts it in clips.
- The record never holds the prompt or the picture. It has no `pace`:
  sampling time is not generation time. Thus it counts in no tok/s and no
  GPU time.

**Uses and speed of each endpoint.** `endpointUses(userId, pools)` counts
the calls of each endpoint in these rows, in the given pools. A call counts
for the endpoint that its model is on now, thus a renamed endpoint keeps its
calls. If the model is gone, the name of the endpoint in the row decides. The Models
page sends the counts. Thus the sidebar can rank endpoints and does not
need the preview of recent calls.

Each count also contains the recent speed of the endpoint:

- output tokens divided by `gen_ms` (`tokPerSec`)
- processed prompt tokens divided by `ttft_ms` (`promptTokPerSec`)

The speeds are totals of its last 10 measured turns (`gen_ms` of 50 ms or
more) of the last 24 hours. `speedCalls` says how many turns. None of these
are given when the endpoint had no such turn.

### Usage

`usage(userId, pool, threadIds)` returns shares by thread, model label and
kind. It adds the kept calls and the folded totals. It gives `input`
(reads) and `output` adjacent to `tokens`. User step 17 keeps the division
in `call_totals`. Totals that were folded before it count only in `tokens`.

- **Tokens** are `read_tokens + output_tokens`. On older records they are
  `prompt_tokens + output_tokens`.
- **Local GPU time** is `ttft_ms + gen_ms`, with the queue time and the
  load time included. Cloud calls have none.
- **The GPU time of a local subagent** comes from its own call records and
  folded totals. It counts with its parent, as its tokens do.
- **Cached.** `cached` of `measured` input tokens came from the cache of
  the server (`read_tokens - processed`). This uses the kept call records
  that have the two values. The own records of a subagent count with its
  parent, as its tokens do. Folded totals never measured it.
- **Subagents** contribute their recorded input tokens and output tokens at
  each depth. They use the kind of the offering when it still exists. A
  subagent with no tokens has no row.
- The own call records and folded totals of a subagent thread are omitted,
  because its run counts them.
- Each lookup filters the pool and the thread.

**What totals count.** Totals count the turns of the agent (turns
through the prune included) and subagent work. Titles, images, speech and
the looks of a project chat at its threads have no counts and are not
included.

Models Overview shows only the latest visible call below History. Show all,
adjacent to its eyebrow, opens Call history with server-side search and
numbered pages.

### Pace

`recordPace` writes the counts and the times of the turn until then to the
record, in the pool of the hosted thread (`pace`). It runs after each
request that continues with tools, and one time when a turn ends. The turns
of a subagent are included.

It writes:

- the prompt tokens of the last request (the context that was used)
- the total reads across each request, cached reads included
  (`readTokens`)
- the output tokens
- the window
- the time to the first token, and the generation time
- the prompt tokens that the server read and did not get from its cache

From those come tokens for each second and prompt tokens for each second
(`speeds`; omitted when a time is less than 50 ms).

- `speedsByOffering` gives the median speeds of each copy across the last
  twenty measured calls of the user. The text library shows them on each
  copy (`speed`).
- The record holds only counts and times. Thus a "Do not log" thread also
  records them.
- Nothing acts on speed.
- The title of a thread and the look of a project chat are one-shot
  requests outside a session. `timedReply` reads each to its end and
  measures it in the same manner. Thus their records also get a pace.

### Status

Administration → Status summarizes all kept records in the displayed pools
of the authenticated user, in the inclusive window that was asked for. The
default is the last 24 hours, and the maximum is the last 31 days.

- The summary is grouped by offering ID. It gives call counts, output
  tokens, the median recorded generation tok/s and prompt tok/s with their
  sample counts, and recorded fallback counts.
- For its charts, it gives the time, the offering, the task, the output,
  the speed and the fallback mark of each record. It never gives the
  thread, the note or the text.
- No last-twenty limit or preview limit is used here. Retention goes back
  to the last 31 days, to a maximum of 20,000 records for each user.
- A speed that is missing was not measured.
- A `fallback` that is not empty is a recorded resolution skip (eligibility
  skips and health skips included). It is not evidence of failed requests,
  retries or errors. Notes never establish a fallback.
- Hosted retries replace the call row, and tool requests update its
  cumulative pace. Thus records are not request counts.
- All recorded tasks count.
- No schema change is added.

## Prices, retirement and reply limits

The model list of OpenRouter also gives these data for each model:

- **`pricing`** (dollars for each token). It is kept as `price` in dollars
  for each million tokens: input, output, and reasoning and cache reads and
  writes when they cost anything. It is `free` when input and output cost
  nothing. A negative price, that of a router, gives none.
- **`expiration_date`** (`retiresAt`).
- **`top_provider.max_completion_tokens`** (`maxOutput`), which limits the
  reply limit.

The model picker and the text library show the price and the retirement
day.

### Free models only

**Free models only** (`freeOnly`, `setFreeOnly`; `settings.free_only` in
`user.db`, off by default) is one switch for each user, in the header of
the Tasks tab.

- With the switch on, `resolve` skips each model that is known to cost
  money ("it costs money, and Free models only is on"), in each list and
  context. Thus a retired `:free` model cannot fall through to its paid
  twin.
- Claude Console is paid, although its model list does not give rates.
- A model whose billing is unknown is not skipped.

### Paid fallback

This applies with Free models only off. Sometimes a model that is known to
cost money answers a turn because a free model earlier in the list (local,
or with a free price) was skipped. `resolve` then says so in
`Resolution.paidAfter` (the label of that model and why).

- `prepareTurn` then appends a `lyrica-paid-fallback` session entry
  (`PAID_FALLBACK`: the two labels and the reason, no text). This is a
  custom entry that Pi keeps out of the context of the model.
- The thread shows it as `Message.paid`: one warn line below the last reply
  of the turn, when the turn ends.
- When Pi retries the turn, the selection of the retry replaces it. A retry
  that a different model answers appends `{ cleared: true }`, which leaves
  no line.
- Calls that are not turns (titles, sleep, images) get no mark.

## Thinking

Offerings have `reasoning`: the levels that they offer apart from off.

### Where the levels come from

| Source | How it is read |
|---|---|
| OpenRouter | `reasoning.supported_efforts`. Minimal counts as low. Xhigh and max count as high. When a model lists no efforts, a `supported_parameters` that names reasoning gives all three. |
| LM Studio | `capabilities.reasoning` (below). |
| llama-server | Its chat template (above). |
| By hand | Set by the user. |

The `reasoning.mandatory` of OpenRouter gives the model the mark
`alwaysThinks`. Thus off becomes `mandatoryThinking` before the first
request, not after a refusal.

### The setting of a thread

Threads have a thinking setting (off, low, medium, high, `setThinking`)
with a default for each user (`setDefaultThinking`, medium unless set:
`DEFAULT_THINKING`).

`thinkingFor` maps the setting to what the model offers:

- It gives the nearest level that the model has, with a note.
- It gives off when the model cannot think, with a note. There is no note
  when nobody selected the level (`CallContext.thinkingUnset`) or when the
  model is `opensThinking`.
- An `opensThinking` model has a template that opens `<think>` with no
  switch (that of GLM-5.3-Flash). It thinks on each reply.

**Models that think although they list no levels.** A model that is listed
with no levels can think (a plain llama-server whose template thinks by
default). Its first reply with thinking clears that note on the call.
`sawThinking` remembers it for the run of the daemon. Thus later calls get
no note.

A child thread copies the level of its parent only when one was selected.

### Mandatory thinking

Some providers do not run a model with thinking off (OpenRouter: "Reasoning
is mandatory").

- When a provider refuses a request that was sent with thinking off, the
  request is sent again at `mandatoryThinking` (medium, or the nearest
  level that the model has).
- `mustThink` remembers it for the run of the daemon. Thus `thinkingFor`
  changes off into that level, with a note.

### One level

A model of a model host, LM Studio or a llama-server with one level (a
thinking switch in its chat template) runs at that level, with no note,
whatever level was asked. On a plain endpoint, one level is the nearest
level, with the note.

### How the level is sent and stored

- Pi passes the level as `reasoning_effort` to OpenAI-compatible endpoints.
- Subagent roles keep their own level.
- Thinking text is stored with the thread but is never made searchable.

### Inline thinking tags

Pi processes the provider fields `reasoning_content` and `reasoning`. The
extension wrapper (`extension/src/inline-thinking.ts`) changes inline
`<think>` tags and divided tags into thinking blocks.

- For an `opensThinking` model that always thinks, or has its switch on,
  the wrapper holds the start of the reply until the first tag. Thus a
  reply that opens in the middle of a thought, with only `</think>`, is
  recognised.
- All other replies stream live.
- The own reasoning stream of a server releases the hold, and so does a tool
  call.
- The blocks reach the reasoning marker live and in stored messages.
- An ordinary reply that writes a literal `<think>` tag, such as code about
  the tags, is also parsed. This is an accepted trade-off.

### Tool guards

The same streams go through two tool guards
(`extension/src/tool-stream.ts`):

- The parameters of each tool go out as `"type": "object"`, which LM Studio
  requires.
- A reply that streams more than 32 tool calls ends with an error, and none
  of them run.

Each call shows in the views when the model starts to write it (daemon.md,
"The event stream"). Thus a runaway reply is seen while it streams.

## Image calls

`image(ctx, request, { signal?, beforeSend?, onProgress? })` creates, edits
or upscales through the `CallContext` of the thread. It returns
`{ images, resolution }`.

- Each image has PNG `bytes`, `type`, `width`, `height` and an optional
  host `seed`.
- Everything stays in memory. The caller stores the results and records the
  call without prompts.
- **`beforeSend(resolution)`** runs before each provider attempt, fallbacks
  included. A refusal stops the call. The image tool uses it to refuse a
  cloud model in a local-only thread or a private thread, and when the
  Images switch of the thread is off.
- **`onProgress`** is told how far the job of a model host is
  (`JobProgress`: queued, a fraction when the host knows it, and its
  `stage` after sampling: decoding, upscaling or encoding). The call has
  the tag `X-Lyrica-Job`, and the `GET /host/v1/jobs/<token>` of the host
  is read each 2 s (host/API.md, "Job progress"). `video` also accepts it.
  Cloud models report no progress.

### Look at images

The task `vision` (Look at images) has its own ordered list of models with
vision, in each column and preset. Nothing follows it and it follows
nothing.

- **A model with vision of its own** looks with it. It gets the images that
  a message names on lines of their own (uploads) with the message. Thus it
  does not need to `read` them (extension/src/attach.ts).
- **A model without vision**, of a thread or a subagent, gets the `look`
  tool (extension/src/look.ts). The tool sends the first available model in
  that list only the images (or the stills of a clip) and the question of
  the agent, never the conversation. It returns the answer as text. Thus
  the thread can continue to work on its current model.
- **The column.** The thread context decides the column. Thus a private
  context or a local-only context reads the Private column and stays local.
  A cloud model is in the list only if the person put it there.
- **No list.** With no list set, only local models are tried.
- The Qwen3.5 4B and 2B starters of the host are small vision models for
  this list. See [Use a separate vision model](guides/model-hosts.md#use-a-separate-vision-model).

**Auto-name.** The **Auto-name** of the Files panel calls the same task
with the own context of the thread, one image or clip poster for each call.
It does this only for names that a machine made, unless the user selects
**Overwrite existing names** (docs/daemon.md, Files).

### Videos

The task `video` (Videos) has its own ordered list in each column and
preset. The list holds host recipes that do `video`, `animate`, `motion` or
`edit_video`. Nothing follows it.

- It is a thread task, thus a thread can select its own.
- When it is resolved with no `animate`, `motion` or `videoEdit` in the
  need (the thread drawer names it), each of the four is applicable.

`video(ctx, request, { signal?, beforeSend?, onProgress?, first? })` makes
one clip. The source of the clip is one of these:

| Input | Result |
|---|---|
| A prompt | A clip from the prompt. |
| `image` | A clip with the image as its first frame. |
| `image` with `drive` (an MP4 of a maximum of 1 GiB) | The subject of the image moves as the person in that clip moves. |
| `source` (an MP4 of a maximum of 1 GiB, with no image, other clip or size) | The clip is changed as the prompt says, and keeps its motion. |

Optional fields:

- `size`
- `duration`: seconds, from 1 to the longest video of the model. That is 60
  on a recipe that chains clips. In other cases it is its longest clip.
- `steps`: a whole number from 1 to 150, in place of that of the recipe.
- `loras`, as for images.

**Which models answer.** Only the recipe of a model host answers.

- A cloud model or a plain endpoint in the list is passed over ("only a
  model host makes videos").
- With an image, a recipe that does not `animate` is passed over.
- With a driving clip, a recipe that does not do `motion` is passed over.
- With a `source`, a recipe that does not do `edit_video` is passed over
  ("it doesn't edit clips").

**The call.** It posts `/host/v1/videos/create` with explicit fields only
and waits a maximum of two hours. The fetch of a host omits the five-minute
wait of undici for the first byte on image jobs and video jobs, which
answer only when they are done.

- The answer is checked as an MP4. Its poster is checked as a PNG with its
  metadata removed. All of this is in memory.
- Fallback is as for images.
- It is not a thread task: a thread uses the list of its preset or its
  column.

### Clip upscale

`upscaleVideo(ctx, { video, scale?, maxSize? }, { signal?, beforeSend?, onProgress?, first? })`
upscales a full clip with the `image.upscale` list.

- The clip is an MP4 of a maximum of 1 GiB (64 MB on a host that is not
  updated).
- `scale` is 1 to 4 and `maxSize` is 256 to 8192, as for an image.
- Only a host recipe whose listing does `upscale_video` (the
  `upscalesClips` of the offering) answers. Thus a cloud model or an
  image-only upscaler is passed over ("it doesn't upscale clips").
- It posts `/host/v1/videos/upscale` and waits a maximum of two hours. The
  answer is checked as for `video`.

### Image translation

The task `image.translate` (Image translation) has its own ordered list. It
holds translation pipelines only (`Offering.translates`: the Headless
Koharu of a model host, discovered from a host model of kind `translate`).
A cloud model or an edit recipe is passed over ("it isn't a translation
pipeline").

**Read.** `readImage(ctx, { image, as }, opts)` posts the picture to the
`/host/v1/koharu/read` of the first pipeline, with what it is (`comic` or
`picture`).

- It answers with the numbered lines (text, box, direction, `text` or
  `sfx`, language) and the scan that the host keeps.
- The lines of a picture come with their crops and no text. The image tool
  has the model of the `vision` task read them, one crop for each call.

**Letter.** `letterImage(ctx, { offeringId, scan, language, lines: [{ line, to, size?, fit? }] }, opts)`
posts the translations of the agent and their language to
`/host/v1/koharu/letter`.

- It posts to that same offering only (`Need.only`), because no other host
  holds the scan.
- It answers with the PNG and how each line was lettered (its size, its
  fit, and if it goes past its room).

The model of the thread translates during the turn. Thus the host never
translates. With no list set, the call is a NoModel, which the image tool
changes into the list to set.

### The create, edit and upscale lists

The tasks `image.fast` (Fast images), `image.create` (Quality images),
`image.edit` and `image.upscale` have their own ordered lists. They need
these capabilities: `image` (the two create lists), `edit` and `upscale`.

**Fast and Quality.**

- A create goes down Fast images unless it asks for quality. A create that
  asks for quality goes down Quality images (`createTask`, `imageTask`).
- Fast images with no list of its own goes down the Quality images list of
  the column (never the own Quality images selection of a thread).
- The first write to Quality images gives Fast images a copy of that list
  as it was.
- Neither create list follows a different list (Same as is refused).

**Local and cloud.**

- Local endpoints resolve by these capabilities. The cloud provider table
  does not restrict them.
- Private threads and local-only threads use local lists only.
- Endpoints that are not available fall back in sequence, also from a
  workstation to a smaller GPU host.

**Tiers (`useFor`).** For a create, resolution uses the first recipe or
cloud offering whose `useFor` matches the requested tier.

- On each attempt, it skips models that have a tag only for the other tier.
  Thus a list that is read across tiers (Fast images reads that of Quality
  images) passes over the models of the other tier.
- No `useFor` means the two tiers.
- Cloud offerings store `useFor`, `image` and `edit` in the existing
  `offerings.hand` JSON, set through `addModel` or `setCapabilities`.
- Shared offerings are in self.db, and personal ones are in user.db. There
  is no schema step.
- Edit and upscale keep their lists.

**Masks.** A host recipe that edits keeps the `mask` of its listing in the
discovered facts of the offering. A masked edit skips a recipe whose `mask`
is false. A recipe that was discovered before hosts reported this is tried.

**References.** A host recipe that creates or edits also keeps the
`references` of its listing: how many reference images its template
accepts.

- A create or an edit with more references than that skips the recipe.
- Krea 2, Z-Image and SDXL accept none. Thus a call with a reference photo
  continues to a recipe that accepts one, such as Qwen-Image 2.1.
- A cloud provider whose adapter declares no references is skipped in the
  same manner.
- A create with references also tries, after its own list (`need.after`,
  not with Fallback off), the local models on the Edit list that create and
  accept that number of references. The cause is that a recipe that does
  the two is frequently only on the Edit list.
- Cloud models there are not added. A cloud model outside the Create list
  makes a create only when it is asked for by name.

### The lists of image models

`imageModels(ctx)` lists the models on the Create, Edit and Upscale lists
of the context that can do the task of their list, by name in list
sequence. For each, it gives:

- the actions that it does there
- how many references it accepts (0 for none; omitted when not known)
- the local hosts on which it is

The `model` field of the image tool names them in its description. Thus the
agent does not need to guess a name.

`unlistedImageModels(ctx)` names the local host recipes that can make, edit
or upscale but are on none of those lists. The description adds them as
models to use only when the user names one. Thus a name such as "Qwen-Image
2.1 Max Realism" is read as a model, not a style.

Neither list names a cloud model outside the lists. The error for a name
that matches none names only the models of the lists.

### Requests

| Request | Fields |
|---|---|
| Create | `prompt`, `tier` (`fast` or `quality`), optional `size: { width, height }`, `count` and `references`. |
| Edit | `prompt`, `image`, optional `mask`, `references` and `count`. |
| Upscale | `image`, optional `scale` and `maxSize`. |

Inputs are `{ bytes, type }` (PNG, JPEG or WebP).

- The image tool reads each input to a maximum of 64 MB. The cause is that
  a host changes the size of a reference to its working size (the encoder
  of Qwen-Image 2.1 to approximately 1 megapixel) and limits
  memory by pixels, not bytes.
- A cloud image model refuses an input larger than 20 MB
  (`CLOUD_IMAGE_BYTES`) before the request is sent.

### Calls to hosts

Hosts are called through their paired fetch at
`/host/v1/images/<action>`, with the ID of the confirmed recipe.

- The size, the count and the own settings of a job are sent only when they
  are supplied. The settings are `JobSettings`: steps, CFG, seed, sampler,
  scheduler, shift, guidance and negative prompt. An omitted negative
  prompt inherits the recipe, an empty string clears it for the job, and
  other text replaces it. For an upscale they are
  colour matching and seed.
- Qwen-Image 2.1 caps unmasked edits at the host recipe's **Edit resolution
  limit** (1 to 4 MP, default 4). It applies to every client. Reference
  images and masked crops keep their own sizes.
- A host names in `unused` the settings for which its workflow has no input
  (a shift on SDXL). The result of the image tool then does not claim them.
- A cloud model cannot accept the settings, and is passed over for such a
  call.
- All other recipe defaults stay those of the host, also for the two create
  tiers.
- Calls never name parts or workflows.
- Discovery includes the upscale capability of recipes.
- A recipe that is not confirmed and ready cannot run.

### LoRAs for one call

A create request or an edit request, and a video request, can contain
`loras: [{ name, strength }]` (a maximum of 4, strength -4 to 4, 1 is
full).

- Discovery keeps the `takesLoras` of each host recipe as the `loras` of
  the offering (files, in its `found` JSON).
- A name matches a file as `matchLora` does (loras.ts). Case, spaces and
  punctuation are ignored. The match is the file whose name is the name. If
  there is none, it is the shortest file whose name contains it. It also
  matches the two files of a Wan high noise and low noise pair.
- `need.loras` holds the names. A model that does not have one is not
  applicable ("it takes no LoRAs", "it has no LoRA called …") and is passed
  over, thus the result says it. A cloud model accepts none.
- The call sends the host the matched files, each at the strength of its
  name (host/API.md, "LoRAs for one job").
- The answer of the host names the LoRAs that the job applied: those of the
  recipe and then those of the call. `image()` returns them as `loras`, and
  a clip has them as its `loras`. The answer of an older host names none.

`loraModels(ctx, task, asks)` gives two results:

- **`first`:** the local models that accept each LoRA that was asked for,
  in the list sequence of the task and then the others. They are `first`
  for that call (after a named model). Thus a LoRA in the library finds a
  model that accepts it, also when the first model of the list does not.
- **`names`:** each LoRA that such a model accepts, by `loraName` (the file
  name without its extension, with separators as spaces).

### Cloud image providers

`CLOUD_IMAGE_PROVIDERS` selects an adapter by endpoint API. Each entry
declares create, edit, mask, references, sizes, count and tier mappings.

#### OpenAI-compatible with a key

- Each offering with the mark `image` or `edit` can answer, without a
  model-ID restriction.
- Creation uses `/images/generations` (or multipart `/images/edits` with
  references). Editing uses multipart `/images/edits`.
- A mask, white where the image can change, goes out as OpenAI reads it
  (`mask.ts`): a PNG of the size of the image, transparent there. Either picture may have at most 50 megapixels.
- Fast asks for low quality, and quality asks for high.
- GPT Image 1 models use the nearest supported canvas shape. Other models
  get the requested dimensions.
- A call asks for a maximum of 10 images (the `n` limit of OpenAI, from its
  Images API reference). A larger count is refused before anything is sent,
  as "this image endpoint makes at most 10 images a call".

#### ChatGPT plan

The plan has one image model, **ChatGPT Images** (`PLAN_IMAGE_MODEL`,
`chatgpt-images`, named by its `recipe` field). Discovery adds it to the
catalogue of the plan. The chat models of the plan never make images,
whatever an older switch set: the catalogue drops their `image`, `edit`,
`upscale` and `useFor`.

OpenAI refuses images on the "Sign in with ChatGPT" token of the plan. Thus
ChatGPT Images runs the own unmodified Codex of the user (`codex.ts`, the
decision of the owner).

**How Codex is run.** There is one `codex exec` for each image:

- It runs with `--json --ephemeral --ignore-user-config`, approvals off,
  and analytics off (`-c analytics.enabled=false`).
- `image_generation` is on, and all other Codex tools are off
  (`CODEX_DISABLED`: its shell, browsers, computer use, apps, plugins,
  memories, goals and subagents).
- Each of these is passed when the `codex features list` of the installed
  Codex has it, because the version in nixpkgs is not pinned. A Codex that
  cannot list them is refused.
- The instructions and the prompt go on stdin (never argv).
- The image of an edit and its references go as `--image` files.
- The image is read from the `saved_path` of an event. If there is none, it
  is the newest image below `generated_images/` (0.146.0 reports none, and
  saves `<session>/exec-<id>.png`).
- The calls of a user run one at a time. Thus that folder is emptied before
  each call and removed after it.
- Codex is stopped when a saved image stops growing. Thus one call uses a
  maximum of one image of the plan of the user.

**The journal.** The journal gets one line for each call: the exit code (or
"stopped after its image"), how many image files Codex saved, and its event
types. It never gets text.

**Isolation.** The isolation is structural, not the prompt.

- Codex runs in the workspace sandbox (`Workspace.codexBox`,
  `codexSandbox`). The sandbox holds only its home, at `/workspace`, with
  the internet on and the services of the machine off. Thus Codex never
  sees a different folder, a different user or the state of the daemon.
- Its own sandbox cannot start in the workspace sandbox. Thus it runs as
  `--sandbox danger-full-access` there.
- The home of Codex (`CODEX_HOME`, also its `HOME`) is `codex/` in the
  encrypted home workspace of the user (`Workspace.codexDir`). Thus its
  sign-in and each file that it writes stay encrypted.
- After each call, these are removed: the inputs of the call, the saved
  images and the databases that Codex opens (`*.sqlite`, which can hold a
  prompt). Only `auth.json` is kept.
- A call that a restart cut short leaves its inputs only until the next
  call starts.
- The calls of a user run one at a time, because they share one sign-in.

**Model, size and tier.** Codex selects the image model. The size becomes
square, portrait or landscape. The tier becomes a quality word in the
instructions.

**Failures.** A failed run gives a fixed line:

| What occurred | Result |
|---|---|
| Signed out | `invalid`, which names Settings → Codex. |
| Its usage limit | `unavailable`. |
| A refusal code in an error event or a final answer beginning with the requested `image_refusal:` status | `image_refusal`. |
| Other failures, including connection refused | `unavailable`. |
| A successful run with words alone and no explicit policy decision | `image_no_output`. The tool quotes the answer so the user can respond. No automatic fallback. |
| A successful exit with neither text nor an image | "Codex returned no image." (`image_no_output`). |

**Sign-in and install.**

- The sign-in of Codex is its own device sign-in (`codexSignIn`,
  `codex login --device-auth`), from Settings → **Codex**
  (`/api/u/:userId/codex`).
- The daemon installs the runner with `setCodexImages`.
- `codex` is among the tools of the sandbox. On NixOS it is the `codex` of
  nixpkgs in `nix/sandbox-tools.nix` (whichever version nixpkgs has). From
  `install.sh` it is a pinned `@openai/codex` in the sandbox tool prefix
  `/opt/lyrica/tools`.

**First discovery.** The first time that discovery finds ChatGPT Images:

- Image task lists in the presets and columns of the user that named one of
  the chat models of the plan name ChatGPT Images in its place.
- An empty Image edits list in a general preset or the general column gets
  it. Private ones never get it.

The Models page and each image call discover a signed-in plan that does not
have it (`planImages`). This reads no network.

**Count.** Count runs Codex one time for each image (a maximum of 16). A
run after the first that fails (a usage limit, a refusal) keeps the images
that were already made. The call returns them with `stopped` and `stopCode`, and the tool
result says "Made <n> of <count>: <why>".

**Masks.** Edits without a mask are supported. Masked edits skip it before
anything is sent and continue down the list.

### Limits and refusals

- Grok images are not supported. Upscale stays host-only.
- Returned PNGs lose text, EXIF and other metadata.
- Provider errors use fixed messages and codes, never provider prose. The
  exception is the final reply from the user's own Codex when it returns
  a question or a reason marked with `image_refusal:`. The tool quotes up to 300 characters on one line.
  The journal records event types only.
- `image_refusal` identifies a content refusal and stops fallback. Outages
  and limits still try the next eligible model.
- The tool keeps fixed `imageRefusal` details (code, offering ID and
  endpoint ID and, for a partial batch, the count remaining) for the marker.
- `nextImageModel` reads the current task list without a probe. After the
  refused endpoint, it skips the other models of that endpoint, models that
  are not applicable or not available, cloud models in restricted
  threads, and, with Free models only on, models that are known to cost money.
- Resend and Try run the same image executor with a model override for one
  call. Saved task lists do not change.

### The `image` tool

The `image` tool reads workspace paths and stores results in the encrypted
thread folder.

**What it offers** follows what the models of the thread can do
(`imageReach`, extension/src/images.ts). Principle 8: a thread does not pay
for the text of actions that it cannot use.

- The clip actions (`video`, `animate`, `motion`, `edit_video`, `extend`,
  `upscale_video`) and the `video` and `duration` fields: only when the
  Videos list has a model that can make a clip of any kind, such as one that
  only animates an image or edits a clip (`hasVideoModel`). A host
  that is away for a time does not change this.
- `read` and `translate`, and the `as` and `lines` fields: only when the
  Image translation list has a model.
- The `loras` field and its guideline: only when a model here takes a LoRA.
- The other field descriptions name only the actions that are offered.

The guidelines of the tool say how to prompt and check pictures. For clips
and for translated pictures, they keep one rule each and send the agent to
a built-in skill (`video`, `image-translate`) that holds the rest. The
skills index lists each skill only while the tool offers its actions.
At the start of each turn the tool checks again. When a model was added or
removed, the tool is registered again with the new actions, so the change
applies from that turn and not only in a new session.

**Its text result** contains these parts, for each provider:

1. “Made with <model> on <host or endpoint name>”, together with the saved
   paths.
2. `With LoRA <name> (<strength>), …` (`LoRAs` for more than one), for the
   LoRAs that the host applied, those of the recipe included. From an older
   host that does not name them, these are the LoRAs that the tool sent.
3. `Passed over first: <label> (<reason>); …` each time that `passedOver`
   is not empty. Thus the agent can tell the user about the fallback.

The result of a clip says the same.

**The `loras` description** (create, edit, video and animate) lists the
LoRAs that the available models accept. A name that no model accepts fails
before a model is called, with `No image model here takes "<name>". The
LoRAs here: …`.

**The `model` field** lists the models on the image lists of the thread
(`imageModels`) as
`<name> (<actions>; up to <n> references; on <host>, <host>)`. The hosts
are given only for a model on more than one. A name that matches none fails
before a model is called, with `No image model here is called "<name>"; the
ones that can <action>: …. Leave model out unless they name one.`

**The `host` field** (each action that makes or upscales) lists those hosts
and puts the models of the named host first (`modelsOnHost`). These fail
before a model is called:

- A host that matches none, with `No host here is called "<name>"; the ones
  that can <action>: …. Leave host out unless they name one.`
- A named model that is not on the host (`<model> isn't on <host>.`).
- A host with no listed model for the action.

**References that no model accepts.** A create with references that no
model can accept fails with the `NoModel` reasons of the router and `To
change an image, use edit with it as image.` The cause is that a create
with only a reference is frequently an intended edit.

**After a refusal.** The agent cannot spend another create or edit
attempt in the same turn. The same limit applies when Codex exits
successfully without an image. The next `agent_start` clears the limit. Picking,
rejecting, cleanup, reading, translating, upscaling and clip actions
remain available. Only an actual refusal offers Resend and Try. Both
request just the unfinished images and check the current privacy rules.

The owner-checked file API of the daemon is documented in
[daemon.md](daemon.md#images). Endpoint setup is in
[the operator guide](guides/model-setup.md#image-models).

## Speech

There are two speech tasks, **Dictation** (`speech.transcribe`) and **Read
aloud** (`speech.speak`). They have lists of their own and never follow
chat.

### Speech capabilities

A model can do the tasks when it has the capability:

- `transcribe: true`
- `speak: { voices: [{ id, language }], instruct?: true }`. The language is
  a tag such as `en` or `zh`. `instruct` is set when the model reads in a
  tone that each request asks for, as a Qwen3-TTS CustomVoice model does.

How the capability is found:

- A host reports the two in `/host/v1/models` (`kind` `transcribe` or
  `speak`).
- On all other endpoints but not a plan, a model whose ID contains
  `transcribe` or `whisper` (`namesTranscriber`) gets the mark `transcribe`
  when its list is read.
- Everything else is set by hand (`addModel` or `setCapabilities`).

### The calls

**`transcribe(ctx, wav, { language?, signal? })`** sends a 16 kHz mono WAV
clip (a maximum of 10 minutes) to `/v1/audio/transcriptions`. It returns
`{ text, resolution, audioSeconds }`. A paired host has 20 minutes to
answer, because it keeps a request in the queue of its GPU for up to 15
minutes. All other endpoints have 2 minutes.

**`speak(ctx, text, { voice?, speed?, language?, instruct?, signal? })`**
asks `/v1/audio/speech` for one piece of text with
`response_format: "pcm"`. It returns `{ audio, resolution, voice }`: a
stream of raw PCM, s16le mono at 24 kHz (`SPEECH_FORMAT`).

- `instruct`, the tone in which to read, goes only to a model with
  `speak.instruct`. A fallback without it reads as it always does.
- `speaksWithTone(ctx)` says if the Read aloud model of the context accepts
  a tone.
- A cancel of the stream, or `signal`, cancels the request.

**Through the router only.** The two calls are the only path by which audio
reaches a model, through the router. A private context or a local-only
context uses local models only, and a host is called through `fetchFor`.
The caller records the call (`recordCall(…, { audioSeconds })`), never with
text.

**`speechModel(task, ctx)`** says, without a call to anything, if a task
can be used. It gives the label and the kind of its model, or a reason
(`none`, `down`) and a plain sentence.

### A cloud model hears a voice only when it was selected

Dictation resolves as all tasks do: the own list of the thread (a branch
inherits it), then that of the column. A private context or a local-only
context uses local models only.

- A general context with no Dictation list of its own or in its column runs
  local-only (`dictationContext`). Thus the list of the Private column
  answers. A cloud model hears nothing that was not selected.
- To select a cloud model is the consent. Nothing asks again.
- `thread_choices.voice_cloud`, the old switch, is no longer read.

### Fallbacks

**Fallbacks** go through `callWithFallback`. A call cannot be made in these
cases:

- the endpoint cannot be reached or does not answer in time
- a host answers one of its away codes
- a different endpoint answers 5xx or 429

The endpoint then gets the mark down, and the next model in the list
answers, in one kind.

- The `model_unavailable` of a host (its speech server is off) or its
  `too_big` gives only that model the mark. Thus the chat models of the host
  continue to answer.
- A refusal (4xx) is passed on plainly.
- When a list is set but nothing in it can answer, the result is `Offline`.
  With no list, it is `NoModel`. Neither is ever a crash.
- For Read aloud, the fallback applies to the call until its first bytes. A
  model that fails later ends that piece of audio.

### Voice and speed

**Voice and speed** are settings for each copy (Sampling): `voices`, one
voice for each language tag, and `speed` (0.25 to 4).

- Your voice for one language leaves the shared voice for a different
  language. A save changes only the languages it names; `voices: null`
  clears them all. `sources.voices` reads `yours` when a language is yours.
- Without a setting, the first voice of the model for the language is used.
  If there is none, its first voice is used.

### Audio is not stored

Audio is held in memory and passed directly through: no file, no log. Call
records hold the model and `audioSeconds`.

## The libraries

### Text models

**Text models** (`textLibrary`, `core/src/models/library.ts`) has one entry
for each model. The entry holds its copies on each endpoint, and if the
user starred it (`star`, for each user, starred
first).

- A copy shows its raw name: the file below the models folder of a host, or
  the model ID of the endpoint. Search also matches raw names.
- The filters are kind, endpoint and capability (tools, vision,
  embeddings, images). The list has pages.

**Display names.** The owner or shared endpoint administrator can
[rename a copy](guides/model-setup.md#rename-a-model). A host stores
the override by model ID in `displayNames` and reports it through
discovery. Other endpoints keep it with the copy's hand edits.
A single distinct name supplies the group title. If names differ,
the group keeps its original title and each copy shows its own name.
Search matches either name and the raw ID.

The label follows the copy into pickers, conversation headers,
assistant replies and usage. Lyrica keeps the original ID for inference,
vector indexes and saved messages. It applies names when reading call
counts, so renaming a copy preserves its history.

**What counts as the same model.** The identity is the base name, the size
and the finetune. It comes from the GGUF metadata of a host, the model card
of the hub, or the model ID.

- Only the `quantized` relation of a card joins a copy to its base.
- A fine-tune, merge or adapter has its own entry. Expand it to see its
  base. The base is the model that the `base_model.*` of its file names,
  when it names one.
- Sometimes the file of a copy records no finetune, but its name has words
  that the name of its model does not have. Versions, `instruct`, `chat`
  and such words are ignored. `base` counts, thus a base model is not put
  below its instruct model.
- Such a copy is kept apart and flagged for a check.

**Not this model** (`notThisModel`) moves a copy to an entry of its own. An
administrator decides for a shared endpoint, and the owner decides for a
personal one.

### Image models

**Image models** (`imageLibrary`, `recipe`) holds the recipes of a host
(with proposals and missing parts) and its parts by role, as the host
reports them.

The actions on a recipe are:

- confirm
- ignore
- download missing parts (with the hub token for the hub from which they
  come)
- change: replace a part in its role and slot, LoRAs, defaults, the
  defaults of the starter again, a new name, or `useFor`
- copy
- delete (the host keeps each part that a different recipe uses)

**Starter recipes** (`starters`, `installStarter`) are those of the host,
from `GET /host/v1/starters`.

- Each part has the mark `present`. Each starter has its `family`, its
  `does` and, for a variant, `variantOf` and `variant`.
- To make one, the daemon posts `…/starters/<id>/install`, with the hub
  token when a part is missing. The host downloads the missing parts and
  confirms the recipe.
- A shared host needs an administrator.

**Text starters** (`textStarters`, `downloadTextStarter`) are the chat,
embedding, reranker, voice and dictation starters from
`GET /host/v1/text-starters`. Each has its `state` and where it `fits`. To
download one, the daemon posts `…/text-starters/<id>/download` with the
Hugging Face token. The same administrator rule applies.

**Offerings.** Only confirmed recipes become offerings (`recipe/<id>`).

- The offering has `image`, `edit`, `upscale`, `video`, `animate`, `motion`
  or `videoEdit` (`edit_video`), as the recipe does.
- Thus a proposal never resolves.
- A recipe that does none of these is not an offering.
- A recipe that is deleted here leaves a tombstone.

**The Use for tag.** The tag is `fast`, `quality` or `both`. It is stored
as an optional field in the `recipes.json` of the host. No tag is read as
both.

- The daemon recipe action
  `{ do: "change", change: { op: "useFor", useFor } }` sends it to the
  PATCH of the host, then refreshes discovery.
- Offerings cache it in their existing `found` JSON. There is no database
  migration.
- Image models shows it as **Use for**, saved immediately for each host,
  and as a fact in the recipe row.

**Cloud model rows.** Cloud model rows in Image models show Generate and
Edit checkboxes and Use for (Fast | Quality | Both). The "Other cloud
models" of the Cloud group lists the other models of a keyed endpoint with
Generate and Edit. They save through `PATCH …/offerings/:id` to the hand
JSON. Only the owner of the endpoint, or the administrator of a shared
endpoint, can change them.

## Downloads, hub tokens and deleting

All of these go through the management API of a paired host (host/API.md).
A shared host needs an administrator.

### Downloads

- `hubFiles` lists the files of a repository (present, and if they fit the
  free space).
- `startDownload`, `downloads` and `cancelDownload` start, follow and
  cancel a download.
- A download is checked as the host would check it, before it is sent. It
  needs a source of `huggingface`, `modelscope`, `civitai` or `url`, a
  repository and files. Or it needs a link that is https, a maximum of 1024
  characters, with no user name or password.
- A download that completed since the last look is read as an offering
  immediately.

### Uploads

`startUpload` and `uploadPiece` pass an upload from the computer of the
user to the host (host/API.md, "Uploads").

- First the name and the size go, then each piece of a maximum of 64 MiB as
  the bytes that came. The bytes are held in memory for that request only.
- The answer of the host, refusals included, goes back as the host gave it.
- A completed upload becomes an offering, as a download does.

### Hub tokens

**Hub tokens** are for Hugging Face, ModelScope and Civitai. A token is the
own token of a user in `user.db`, or one that an administrator shares in
`self.db` (`hub_tokens`).

- The API shows only the last four characters (`hubTokens`).
- A token goes to the host in `X-Hub-Token` with each request that needs
  it. The own token of the user has precedence over the shared one.
- A token never goes into a response, a log or a call record.
- A starter, or the missing parts of a recipe, can come from Civitai and a
  different hub. The token of Civitai then goes apart, in
  `X-Civitai-Token`.

### Deleting a copy

`deleteCopy` first reports where a copy is used. For a text model it
also requests the file list from `GET /host/v1/models/files?model=<id>`.
Both the dashboard and Lyrica show the scanned folder and the files.

- Confirmation sends the host's `preview` back with
  `DELETE /host/v1/models/files?model=<id>&preview=<value>`. The host
  checks the folder and file metadata again before deletion. Each shard
  stays on that drive, even if a scan finds another copy during deletion.
  Older hosts omit the folder and preview. Updated hosts require a
  preview when several folders are configured.
- A second delete of the same copy while one runs is refused (`in_use`).
- A split GGUF starts with its first shard, so a busy model can refuse
  before any files go. A refusal stops deletion. If nothing went the
  offering stays. After a partial deletion `left` names the remaining
  files and the reason.
- Removing the copy retires its offering. It leaves the endpoint's list
  and a tombstone makes other lists skip it. An overlapping host scan
  reads the library again before saving, so it cannot bring the deleted
  copy back as Missing. A new download of that path gets a new ID.
  A file removed outside the harness still follows normal discovery.
- Deleting Headless Koharu from Image models retires it if the host
  removed any required part. A copy installed entirely by hand stays.

## Host management

`manageHost` passes on the own management calls of the host, as the host
defines them: load, unload, pin and reload models, GPU settings and
placements, the System RAM allowance, scans and usage.

- Other paths are refused.
- A shared host needs an administrator.
- Serving settings go only through `setServingSettings`, which reads the
  model again after it saves.

### Serving

**Serving** (the Serving tab): `servingSettings`, `setServingSettings` and
`reloadModel` read and save the placement and the serving settings of one
host model, and apply them immediately.

- The host refuses a placement that cannot work after it accounts for other
  programs, kept-free VRAM and its System RAM allowance. It gives its
  reason.
- `ramBytes` says what a model too large for its GPUs would keep in system
  RAM.
- `layerTableBytes` says what its `layerTable` setting keeps there (an
  embedding table for each layer, and the input embeddings).
- A refused reload keeps the instance that serves.
- A failed replacement load reverts the saved settings and tries to restore
  the previous instance. It reports the original load error also if the
  restoration fails.
- The context with which a host serves a model is the context window of the
  offering. It overrides one that was set by hand or discovered. Compaction
  and group fitting plan by it.

### Stretch and recommended settings

The settings of a text model can contain `stretch` (YaRN: factor and
original context). It increases the context limit to the trained length
multiplied by the factor. The host passes the flags to llama.cpp or vLLM
(host/API.md).

- `servingSettings` also returns the maximum context, the trained length,
  the KV estimate of the host, and `recommended`, which is what the card of
  the model says.
- `lookupRecommended(actor, offeringId, repo?)` asks the host to read the
  card again through its fetch service. The card comes from the repository
  from which the model came, or from `repo` (owner/name,
  modelscope:owner/name or a link). The hub token of the user goes with the
  request, with a mark for the hub that it is for.
- A stretch above the factor of the card is saved only with
  `{ anyway: true }` (Save anyway).
- Lookups and changes need the administrator of the host (shared) or its
  owner.

### Companion files

The serving settings of a GGUF chat model contain the projector that it
loads, the projector that its name matches, each projector on the host, and
the repository from which it was downloaded (host/API.md).

- The **Projector** of the drawer selects one of them (`mmproj`). This is
  for a fine-tune whose name does not match the projector of its base.
- A model that was downloaded before the picker selected companions can get
  its missing projector, MTP or DFlash file from its repository with
  **Missing files**. The file is put adjacent to the model, and the host finds it at
  the next load.

### LoRAs

A GGUF LoRA adapter in the models folder is never a model of its own.

- The serving settings of a llama.cpp chat model list the adapters that
  were made for its architecture (`adapters`).
- Its `loras` setting loads some with it, each with a strength from 0 to 2.
- The `loras` of a chat request sets other strengths for that request
  (host/API.md).
- PEFT safetensors adapters and vLLM are not supported.

### Downloading when asked

The code is in extension/src/downloads-tool.ts.

- `model_files { host?, source?, repo }` lists what a repository offers as
  the host sees it: sizes, present, fits, and which files are a vision
  projector or an MTP or DFlash file.
- `download_model { host?, source?, repo, files, companions? }` starts
  downloads after the permission card asks, in each mode of the thread.
- Each selected GGUF gets all its shards, its projector and its matching
  DFlash or nearest MTP file. The tool and Download text model use the
  same selection rules. A batch can include different projectors for
  INT4 and Q8. Each shared file downloads once.
- With no host named and more than one host, the tool answers with a
  request for the agent to say which host to use.
- `lyricad` registers the two only when `downloadHosts` lists a host that
  the user can manage. It never registers them in a private thread, a
  local-only thread or a subagent, because the name of the repository
  leaves the host.

### The `models` tool

The code is in extension/src/models-tool.ts. `offering` is optional.
Without it, the tool uses the model to which the thread talks at that time
(the model of the session, or the first selection of the router for chat).

**`lookup { offering?, repo? }`** returns the recommended settings of a
host model and the KV estimate as numbers.

**`propose { offering?, contextLength, stretch?, originalContext? }`** has
two cases.

*The own limit of the thread.* The request is on the own model of the
thread, not stretched, at or below the context with which the model is
served. `propose` then sets the own limit of the thread with no card
(`setContextLimit`, below). At the full window, it clears the limit.

*A change for each thread.* In all other cases, `propose` changes the copy
for each thread:

1. It refuses a length above the maximum of the model.
2. It shows a card ("Serve Qwen3.8-27B on Blackwell with 1,010,000 tokens
   of context for every thread? It reloads, and its KV cache grows to 17
   GB.", with "Qwen documents 4." when the factor is above that of the
   card).
3. The card of an LM Studio model says "It reloads now, and replies in
   progress on it stop.", because LM Studio cannot wait until the model is
   idle.
4. On Allow, it saves the settings of a host model and reloads the model if
   it is idle. Or it loads an LM Studio model again with the new context
   (`loadLocalContext`). Then it clears the limit of the thread.

The fit check of the host runs on save, and that of LM Studio runs on load.
A refusal comes back as the result, with nothing changed.

**Custom ComfyUI workflows** (host/API.md, "Custom workflows"), on the
hosts that `workflowHosts` lists:

| Action | What it does |
|---|---|
| `workflows` | Lists the workflows across those hosts, and under `failed` the hosts that did not answer. |
| `read_workflow { host, workflow }` | Gives the settings of each node (a link reads "<- node 6", a choice lists its options) and the last ten revisions. |
| `edit_workflow { host, workflow, changes: [{ node, input, value }] }` | Sets a maximum of 50 settings that a node already has (never a link, thus no node is added or connected again). It saves through the checks of the host as a new revision with the mark `by: "lyrica"`. |
| `restore_workflow { host, workflow, revision }` | Brings one revision back. |

There is no card: the user asked, and each revision can be restored.

**When the tool is registered.** lyricad registers the tool only when
`hostCopies`, `localCopies` or `workflowHosts` lists something: chat models
on hosts, LM Studio models, or hosts with recipes, on endpoints that the
user can manage (a shared one only as an administrator).

- A local server that is not LM Studio adds nothing. Thus the definition of
  the tool costs those threads no tokens.
- The tool is never in a private thread or a local-only thread, because a
  lookup is an outside call. It is never in a subagent.

**After a change.** The thread opens again with the new window at the end
of its turn. A `settings` event tells the tabs of the user (live sync).
Thus the Models page reads the copy again.

### The context limit of a thread

`setContextLimit(userId, threadId, tokens | null)` saves the maximum
context for which a thread plans (`thread_choices.context`, user.db step
13).

- `callContext` returns it as `contextLimit`. `inheritContext` gives it to
  child threads and branches.
- The model runtime of the thread gives each model the smaller of its
  window and the limit. Thus compaction, the context meter and the reply
  limit follow it.
- The window is read again before each request. Thus the new window of a
  copy (set by hand, or served after a load) reaches an open thread
  immediately, also in the middle of a turn.

### LM Studio

On a local endpoint that is not a host, discovery also asks the own API of
LM Studio (`GET /api/v1/models` adjacent to `/v1`). When it answers:

- **Context.** The `context_length` of a loaded model becomes its served
  context, which overrides one that was set by hand. A model that is not
  loaded keeps the context with which it was last loaded. If it was never
  seen loaded, it keeps the hand-set window: its maximum is not the context
  at which LM Studio loads it. A model that a llama.cpp router lists as not
  loaded keeps its last context in the same manner.
- **Vision and thinking.** Its `capabilities.vision` becomes the vision of
  the model, and `capabilities.reasoning` becomes its thinking, because
  `/v1/models` says neither.
- **Levels.** The `allowed_options` low, medium and high are those levels.
  "on" (a thinking switch) is one level, medium. A model without the key
  does not think.
- **Embedding.** A model of `type` "embedding" is an embedding model.
- **Tools.** A model with `capabilities.trained_for_tool_use` true has
  tools. False is not a no, because LM Studio runs tools for each model
  through its own format.
- **Always thinks.** A model whose options omit "off" gets the mark
  `alwaysThinks`. Thus `thinkingFor` changes off into `mandatoryThinking`,
  with a note.
- **Off.** LM Studio thinks when a request does not say. Thus off goes out
  as `reasoning_effort: "none"`.

`localContext` reads the loaded context and `max_context_length`, which is
the maximum that `propose` permits.

`loadLocalContext(actor, offeringId, tokens)` unloads the instances of the
model and loads it with `context_length`. If LM Studio refuses, it loads
the model again as it was and throws the message of LM Studio. Then it
discovers again. A shared endpoint needs an administrator.

### The host dashboard

`hostDashboard` gives a link to the dashboard of the host, at the address
on which it last answered. For a shared host, only an administrator gets
it. The dashboard keeps its own password away from the machine.

## Sampling

Each offering can have saved sampling settings (the Sampling tab):
temperature, top-p, top-k, min-p, repeat, presence and frequency penalties,
the longest reply, a seed and a maximum of four stop strings
(`core/src/models/settings.ts`). The voice for each language and the speed
of a speech model are kept in the same manner (see Speech). They are never
sent with a chat request.

### Shared values and own values

- The values of a shared offering are in `self.db`. Only an administrator
  sets them (`setOfferingSettings(…, "shared")`).
- The own values of a user are in their `user.db` (`offering_settings`).
  They are for their own offerings, or override those of a shared offering
  for that user only.

### What `offeringSettings` gives

`offeringSettings(userId, offeringId)` gives:

- **The values that apply to that user**, each with its source (shared or
  yours). A value that is absent is the default of the server.
- **`shared`:** for a shared offering, its values for everyone, also those
  that an own value of the user overrides.
- **`defaults`:** the sampling that the model reports as its own. For a
  host model this is from its file: `general.sampling.*` in a GGUF, or
  generation_config.json adjacent to safetensors. For a model from a text
  starter that names its sampling it is the starter's, with thinking on. The
  host uses the starter's other set for a request with thinking off
  (host/API.md). For OpenRouter it is
  `default_parameters`. The server of the model uses these where nothing is
  set.
- **The context window with its source.** The sources, in sequence, are:
  what the server serves it with (a host, or the context with which LM
  Studio has it loaded), by hand, discovered, and assumed
  (`DEFAULT_CONTEXT`, 131,072). Compaction and group fitting use that
  context window. A turn never runs on an assumed one: see "A context
  window nothing reports".

**Model hosts.** What the host serves a model with (its context, Parallel
and vision) is read again before each turn on that model, when its Settings
open (`refreshServed`), and after Save and reload (`reloadModel`). A saved
setting applies at the next load, and an automatic context fits what else is
on the GPUs. Thus each load can change them.

**LM Studio.** The loaded context, the parallel slots, the vision and the
thinking of LM Studio are read again before each turn on that model, and
when its Settings open (`refreshServed`). Thus a load that was made in LM
Studio itself applies from the next request. A model that is not loaded
keeps the last context with which it was loaded.

### What is sent

- Each request to the offering contains the values that are set, added to
  the request payload of Pi. Values that are not set are never sent.
- The repeat penalty is `repeat_penalty` for plain local servers
  (llama.cpp) and `repetition_penalty` for model hosts and cloud endpoints.
- Only what the API of the endpoint accepts is sent:

| Endpoint | What is sent |
|---|---|
| Local servers, hosts and OpenRouter | Everything. |
| Other cloud endpoints | The set of OpenAI: temperature, top-p, presence and frequency penalties, longest reply, seed, stop. |
| Claude Console | Only the longest reply and the stop strings. Thus the 2026-10-21 version of Anthropic never sees temperature, top-p or top-k. |

- `offeringSettings` lists the saved values that are not sent (`dropped`).

**The longest reply.** The longest reply is limited to a quarter of the
context window and to the `maxOutput` of the model. This is `replyCap` in
core: the room that Pi leaves, which Pi sends as `max_tokens` on each
request.

- The limit is a maximum of 131,072 tokens on a local endpoint or with a
  `maxOutput`.
- In other cases it is 32,768. The cause is that a cloud provider can
  refuse a longer request, or check the credit of the key against it.
- A saved maximum above the limit is clamped to it.

### Redirects and checks

- Settings and stars follow redirects. A replacement, a merge or Reset IDs moves them
  to the new ID: shared values immediately, and those of each user when
  their lists are rewritten. The settings and stars of a removed model are removed.
- The LoRA strengths of a thread move too, for the files that the new copy
  loads. The other strengths are removed.
- Values are checked (ranges, whole numbers; no stop strings clears them).
- Settings of offerings that no longer exist are pruned each night.

## The Pi runtime

`modelRuntimeFor(models, ctx)` builds a Pi `ModelRuntime` with exactly the
endpoints that `ctx` can use. Each endpoint is a Pi provider that has the
ID of the endpoint as its name.

- Custom endpoints and model hosts use `openai-completions`.
- Claude Console uses the `anthropic-messages` of Pi.
- Subscription plans use their own providers.

### Keys and providers

- The built-in providers of Pi are removed. `auth.json`, `models.json` and
  environment keys are never read.
- Custom API keys are set as runtime keys. Thus they are never read as
  `$ENV` or `!command`.
- The runtime of Claude Console has no key material. Core adds the saved
  key only to the native request.
- Before it returns, `modelRuntimeFor` checks each provider against the
  permitted endpoints. It seals the runtime, thus no extension can add a
  provider later.

### Fields for local endpoints

Local endpoints are sent `system`, not `developer`, and `max_tokens`, not
`max_completion_tokens`. LM Studio, KoboldCpp and llama-server do not all
accept the newer fields.

### Compaction

Compaction uses the chat model of the thread: Pi summarises with the own
model of the session. A stored preset can still name a `compaction` list.
It is accepted and not used, and the pickers do not offer it.

**Settings for each model.** `openThreadSession` sets the compaction of Pi
for each model:

- **A reserve of 8% of the window** (1,024 to 16,384 tokens, and a minimum
  of 5,120 on a window of 20,480 or more). The cause of the minimum is that
  pi-ai keeps 4,096 spare when it sizes a reply, and a reply must get a
  minimum of 1,024.
- Thus Pi compacts by itself when used plus reserve reaches the window. The
  two lines of Lyrica start 17 and 2 points before that edge (a maximum of
  75% and 90%).
- **A kept tail of a quarter of the window** (a maximum of 20,000).
- The own compaction settings of a caller have precedence.

**Before each turn** (`prepareTurn`), a conversation above the compaction
edge of the model of the turn compacts before it is sent. The cause is that
Pi checks only after a reply, and a reply on a full window has no room left
to ask for it.

- This occurs after a change to a model with a smaller window, or when a
  copy is loaded at a smaller context.
- On a change of model, it summarises first on the model from which the
  conversation came, which holds the full conversation, when that model
  costs nothing (local or free). In other cases, or if that fails, it
  summarises on the new model.
- A model that the conversation outgrew is passed over for one that the
  conversation fits. When none fits, the first model gets the compacted
  conversation.

### Telemetry and cache warming

- `openThreadSession` sets the install telemetry of Pi to off
  (`enableInstallTelemetry: false`). Pi ties its provider attribution to
  that setting. Thus no request contains the `HTTP-Referer: https://pi.dev`,
  `X-OpenRouter-Title` or `X-OpenRouter-Categories` headers of Pi to
  OpenRouter.
- It also sets the cache warming of Pi to off (`cacheWarming: "off"`). The
  default of Pi 1.6 replays the last request between turns to keep the
  cache of a provider warm. Thus no model call occurs outside a turn.

`openThreadSession` hosts one thread with that runtime and its chat model.

## Claude Console API

### Add the endpoint

1. In **Models → Hosts and endpoints → Add endpoint**, select **Claude
   Console**.
2. Enter a workspace API key from
   [Claude Console](https://platform.claude.com/).

There is no URL or pool to enter. This is a cloud endpoint on
`https://api.anthropic.com/v1`. It is never available to Private threads or
local-only threads.

- It is personal unless an administrator selects **Shared**.
- Calls use the workspace billing of the key. The harness does not know its
  credits or balance.
- Select a discovered model in a General thread or its task list, as for
  all other cloud models.
- It supports text, tools and image input where they are offered.

### The key

- Save verifies the key: it reads the native Models API (all pages, no
  inference).
- Errors leave the drawer open. **Edit** replaces or removes the key.
  **Read its models** in the menu of the row tries discovery again.
- Limits and capabilities come from the model list of Anthropic.
- The encrypted endpoint store holds the key.
- Only the first-party Models requests and Messages requests contain the
  key. It never goes to a redirect, a different endpoint, the sign-in of Pi
  or Claude Code.
- A stored key that is not a workspace key is refused before a request goes
  out.

Do not open a database with a saved Claude Console key in an earlier
release that is older than this feature. Such a release reads this endpoint
kind as Custom.

### Messages

Pi processes the native Messages stream, tool calls and results, and token
usage. The harness sends the transcript, not the beta message threads of
Anthropic.

- Messages use API version `2026-10-21`. Reply limits and stop sequences
  are supported. Temperature, Top P and Top K are not.
- Existing Custom endpoints and the **Claude plan** sign-in stay as they
  are.
- The retry guidance of Anthropic comes with a refusal. Thus a spend limit
  is not retried as a rate limit.

### Thinking budgets

What a model accepts comes from the own Anthropic catalogue of Pi where it
lists the same ID: adaptive thinking, native tool changes and strict tools.

- A model with a fixed thinking budget (not adaptive) has the budget fitted
  to the final `max_tokens` of the request, after the Maximum reply length
  of a copy. Thus 1,024 tokens stay for the answer.
- Anthropic accepts no budget below 1,024. Thus a reply limit below 2,048
  tokens sends no thinking, and a model whose own limit is that small
  offers none.

## Subscription plans

A user can add a plan in place of an API key. General threads then answer
from the included usage of the plan. The plans are:

- a **ChatGPT plan**
- a **Codex plan** (the same ChatGPT plan, signed in as the Codex CLI signs
  in)
- a **Grok plan** (SuperGrok or X Premium)
- a **Claude plan**

OpenAI and xAI permit other apps to use their sign-in. Anthropic does not.
Thus a Claude plan runs the unmodified Claude Code with its own sign-in
("Claude on the user's plan", below). Gemini plans are not offered.

The code is in `extension/src/plans.ts`, and in `addPlan` and the functions
near it in `core/src/models/`.

### The endpoint of a plan

A plan is an endpoint of `api: "chatgpt"`, `"codex"`, `"grok"` or
`"claude"` (`isPlan`).

- It is always cloud and always the own endpoint of the user (no shared
  plans).
- Its base URL comes from `PLAN_URLS` (`https://api.openai.com/v1`,
  `https://chatgpt.com/backend-api`, `https://api.x.ai/v1`).
- Its sign-in is the credential of Pi: `access`, `refresh`, `expires`, for
  ChatGPT `clientId` and `scopes`, for Codex `accountId`. It is kept as
  JSON in the `api_key` column of the endpoint in the `user.db` of the
  user.
- The sign-in is read through `planCredential` for calls and through
  `planAccount` for an explicit account label.
- `Endpoint.apiKey` is never set for a plan. A plan has no URL or key to
  edit.
- A plan merges only with a plan of the same kind.

**No schema change.** After a rollback, an older release sends the stored
JSON (refresh token included) as its bearer key to the provider that issued
it. The refusal of the provider gives the endpoint the mark down. A Codex
plan is read there as a plain cloud endpoint at `chatgpt.com`, which is
also of OpenAI.

### Signing in

Sign-in (`startPlanSignIn`, `POST …/plans/sign-in`) uses the own flows of
Pi and the agent name "Lyrica".

**ChatGPT.** This is Sign in with ChatGPT, with the ID of this installation
(`installationId`, in `self.db`). Pi listens on `127.0.0.1:1455` for the
redirect of OpenAI, which only a browser on the server reaches. Thus the
person pastes the address to which their browser was sent. Pi checks its
state and exchanges the code.

**Codex.** This is the own login of the Codex CLI (the `openai-codex`
provider of Pi, which Pi labels legacy).

- It uses the same paste, with the redirect of OpenAI to
  `http://localhost:1455/auth/callback` and the client ID of the Codex CLI.
- The harness selects its browser login, which is the default of the Codex
  CLI. Its device code operates only after the user sets it to on in the
  settings of ChatGPT.
- It serves an account or an install that Sign in with ChatGPT does not
  accept.

**Grok.** This is the device code of xAI. The person opens the page of xAI,
enters the shown code if asked, and approves. Finish waits until xAI
confirms.

**Rules for each sign-in.**

- The name of a new plan is checked (letters, digits and `-`) before the
  sign-in starts. Thus an incorrect name never costs a sign-in.
- A sign-in in progress is held in the memory of `lyricad` for 10 minutes,
  one for each user. It belongs to the user who started it.
- When it ends (completed, cancelled, started again or timed out), the
  listener on port 1455 is closed. The cause is that ChatGPT permits one
  sign-in at a time on a server.
- Neither the address nor a token is logged.
- The HTTP refusal of a provider reaches the interface as one fixed line
  that names the provider and its status (`planError`). The own text of the
  provider, which can repeat what it was sent, never reaches it.

### Calls

In the runtime, a plan is the `openai`, `openai-codex` or `xai` provider of
Pi (Responses API; that of Codex at `chatgpt.com/backend-api/codex`, with
the account ID from its token). The provider has the ID of the endpoint. It
offers only its listed models and signs in only with the plan.

**ChatGPT compat.** With that ID, Pi no longer sees a Sign in with ChatGPT
token. Thus the models of a ChatGPT plan have compat that keeps out what
the sign-in refuses (the `subscription_sharing_unsupported_capability` of
OpenAI):

- The thinking level goes in `reasoning.effort`, never in a
  `configuration_update` input item.
- There is no `max_output_tokens` and no prompt cache retention.

**Credentials.** The credential store of the runtime (`PlanCredentials`)
reads the sign-in from `user.db` and writes the refresh of Pi back, one
refresh at a time for each plan across the process.

- A refresh that the provider refuses (400 or 401) signs the plan out:
  `signedOut`. The router skips it ("is signed out") until **Sign in
  again**.
- A refresh that fails in a different manner changes nothing.
- A sign-in or a sign-out during a refresh wins: the result of the refresh is
  not stored.
- The two reach the thread as the fixed line of `planError`.

### Plan models

**Models** come from the catalogue of Pi for that provider (`planCatalog`,
given to core with `setPlanCatalog`), not from `/v1/models`. They come with
their context windows, vision and thinking.

- A ChatGPT plan adds ChatGPT Images. A Codex plan does not: ChatGPT Images
  needs a ChatGPT plan.
- A context window that is set by hand on a plan model replaces that of the
  catalogue from its next request. Some plans permit more than they list,
  at a higher rate.

### Usage limits

A plan is up while it is signed in. Nothing is probed.

**How a limit is detected.** A limit is detected when a reply on the plan
(of a thread, a subagent or a job) ends on its usage limit (`isPlanLimit`,
detected in `planProvider`). Only these count:

- the OpenAI codes `usage_limit_reached` and
  `subscription_sharing_…usage_limit_exceeded`
- a usage-limit line of the provider itself on a 429 or on the error of a
  stream. An example is "The ChatGPT user has reached their Subscription
  Sharing usage limit" of OpenAI at the start of the message. That line is
  all that stays of the `error` event of a stream after the OpenAI SDK
  drops its code.

A refusal with a different status that refers to a limit never counts,
because its body can repeat what it was sent.

**The reset time.** The harness records when the limit resets
(`reportPlanLimit`).

- `planLimitReset` reads the `resets_at` of OpenAI, from the refusal or,
  for the stream events of Codex, from the raw event.
- If there is none, it makes a guess: one hour, doubled each time that the
  plan is still limited when the guess ends, to a maximum of six.
- The Models page shows "Limit reached until" with the reset time.

**No fallback.** The router still selects the plan for each task. Thus
nothing falls back. This is the decision of the owner: a model that is set
to a plan is set so for a reason.

**A context window nothing reports.** A turn whose model has no context
window from its server, by hand or from discovery sends nothing:
`prepareTurn` throws `ContextUnknown(offeringId, model, canSet)` before a
request or a call record. A plan's models (and Claude on a plan) take their
window from the plan's catalogue, so they never ask. The hosted thread holds
the messages in its queue and shows the context window question; no timer
retries it. Save sets the copy's `contextWindow` by hand (for every thread)
and sends what waits; Not now leaves it waiting (the question stays,
dismissed), and the next message asks again. `canSet` is false on a shared endpoint for a user who isn't an
administrator, who sees the error instead. A turn retrying within itself
that meets it stops, with the error.

**While a plan is limited.**

- A turn that would run on the plan sends nothing. `prepareTurn` throws
  `PlanWaiting` before a request or a call record.
- The thread holds what came (messages, a wake from a job, a child or a
  wake-up). It runs one turn with it one minute after the reset, and says
  one time that it waits.
- The parent of a child is told one time that the child waits for the plan
  and when the plan resets. It is not told that the child stopped with an
  error.
- The call of a subagent or a background job fails until the reset. The job
  runs again when it would next run.
- Sleep waits and runs again at the reset.

**What the user can do.**

- The user can fall back until the reset, from the card of the thread or
  from the notification (`POST …/endpoints/:id/fall-back`,
  docs/contracts.md).
- The user can clear a limit that is not true with **Clear limit** in the ⋯
  of the plan on the Models page (`POST …/endpoints/:id/clear-limit`). The
  turns that wait, and sleep, continue immediately on the plan. A later
  refusal is detected as a new one.
- A limit is kept only in memory. Thus a restart of lyricad also clears it.

**Resume.**

- Pi does not retry the reply.
- The person gets one notice for each turn that says when the limit resets.
- The turn continues by itself one minute after the reset
  (`PLAN_LIMIT_RESUME`). This is a wake-up outside the limits for wake-ups
  that the agent sets, one for each thread. A later cut-off moves it.
- Only that timer resumes the turn. The success of a different call does
  not.

### Sign out and removal

- **Sign out** (`POST …/endpoints/:id/sign-out`) clears the sign-in of a
  plan. The plan stays, signed out, with its models, until **Sign in
  again**.
- The removal of a plan deletes its sign-in. Lyrica stays connected in the
  account settings of the provider until it is disconnected there.

### Claude on the user's plan

A Claude plan endpoint (`api: "claude"`, base URL
`https://api.anthropic.com`) answers through Claude Code itself. Thus the
Claude subscription of the person can serve the chats of the agent, and
`lyricad` never holds the credential.

The code is in `extension/src/claude-plan/`, a fork of
[pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) 0.13.2
(MIT; its licence is adjacent to it), and in `claudePlanProvider` in
`plans.ts`.

#### Claude Code only answers

Each request runs Claude Code through the Agent SDK
(`@anthropic-ai/claude-agent-sdk` 0.3.354, pinned with the Claude Code that
it bundles). Claude Code runs with:

- none of its own tools (`tools: []`)
- `strictMcpConfig`
- no setting sources
- its settings on stdin (`settingsDelivery: "initialize"`), since other
  accounts of the machine can read a command line
- no auto memory
- no CLAUDE.md or AGENTS.md
- the `claude_code` system prompt preset, with the prompt of Lyrica
  appended

Claude Code passes on what the harness sends:

- It adds no content of its own choosing to a message
  (`CLAUDE_CODE_DISABLE_ATTACHMENTS`).
- A message that starts with `/` gets a space in front. Without it, Claude
  Code runs the message as one of its own commands and the model does not
  see it.
- A tool result of up to 200,000 characters arrives whole
  (`anthropic/maxResultSizeChars`). Above its own limit of approximately
  50,000, Claude Code sends only the first 2 KB.

The harness gives tools through an in-process MCP server. A tool call ends
the Pi request as that of each model does. Pi runs the tool in the sandbox
with the mode and the approval cards of the thread. The next request gives
the result to the query that waits for it.

#### The own folders of the user

Claude Code runs as a child of lyricad, in no sandbox. It uses
`claude-plan/` in the encrypted home workspace of the user
(`Workspace.claudePlanDirs`), which the sandbox of no thread mounts:

| Folder | Use |
|---|---|
| `config` | Its `CLAUDE_CONFIG_DIR` and `HOME` (its sign-in and session transcripts). |
| `sessions` | The pointers from the session of each thread to that of Claude Code. |
| `work` | The empty folder in which each thread runs (thus threads share a prefix). |
| `tmp` | Its `TMPDIR`. |

- Its environment passes only `PATH`, the locale, the zone, proxy settings
  and CA files from that of lyricad (`ccChildEnv`). It passes no Anthropic
  key, base URL or token.
- While the home is not mounted, the model answers "Claude isn't available
  while the home workspace is locked."
- Nothing is logged. The debug log, the diag log, the cache trace and the
  stream recorder of the fork were removed. Its notices
  (`onClaudePlanNotice`, into the log of lyricad) contain no message text.

#### Keeping the cache

The Pi session of a thread has a stable ID (`threadSessionId`).

- Each request resumes the own session of Claude Code for the thread while
  the history of Pi only became longer.
- When the history changed (a compaction, a move in the tree, a change of
  model, a change to the prompt of Lyrica), the request imports the history
  into a new session, and the transcript of the old one is deleted.
- An import gives back the signed thinking of the replies of the plan
  (`api: "claude-plan"`, `fromPlan`). Other models' replies go in as text
  and tool calls only, without their thinking.
- Cached reads show in the Tokens popover as those of each model do.
- A call outside the session of a thread (a title, a page read, a look at
  an image, watching) keeps no transcript.
- When a thread is forgotten, its pointer and the transcript of Claude Code
  are deleted (`forgetClaudePlanThreads`). The nightly sweep also deletes
  each transcript that no pointer names.
- A memory wipe empties `claude-plan/sessions` and the `projects` of Claude
  Code. It keeps the sign-in.

#### Claude sign-in

Sign-in (`POST …/plans/sign-in` with `plan: "claude"`) runs
`claude auth login --claudeai` in the folders of the user.

1. Claude Code prints the address of claude.ai, which the interface opens.
2. Claude Code reads the code that the page shows from its standard input.
   `POST …/plans/sign-in/:id` with `code` writes it there.
3. When Claude Code exits and `claude auth status` says that it is signed
   in, the endpoint is made.

- The `api_key` of the endpoint holds only `{"claude": true, "email": …}`
  (`ClaudeSignedIn`). The credential stays in the own file of Claude Code,
  which lyricad never reads.
- A refused code gives the first line of Claude Code itself, with anything
  that has the shape of a token or a code omitted.
- **Sign out** and the removal of the plan also run `claude auth logout`
  there. Where Claude Code can't start, lyricad deletes its credential file
  instead. Both answer `409` while the home isn't mounted; a plan that is
  signed out already can still be removed. All Claude plans of a user share
  that sign-in, so each of them then shows as signed out.
- A settings file contains a Claude plan as signed out.
- `GET …/plans/claude` says if Claude Code runs on this server
  (`installed`). A plan where it does not shows `notInstalled`.

#### Other rules

- **A cloud model.** A private thread, or a thread that is local-only along
  its chain, never gets it (`isRestricted`), as with each cloud endpoint.
- **The program.** The program is the Claude Code that the Agent SDK
  bundles, from the `node_modules` of lyricad, unless `LYRICA_CLAUDE_CODE`
  names a different one, which must be 2.1.327 or newer (an older one stops at
  start with an unknown-option error). The NixOS module sets it to `claudeCodePackage`,
  because the bundled copy is linked for other Linux systems. By default
  that is the same copy, linked for NixOS (`nix/claude-code.nix`, which
  reads its version from `package-lock.json`). Thus an update of the Agent
  SDK updates Claude Code on each system. The module omits the bundled copy from its package.
  The sandboxes have no `claude`.
- **Models.** The models are the Claude models that the catalogue of Pi
  lists for Anthropic (`claudePlanModels`). A delegate step that names
  Claude in words ("Claude", "Claude Opus", "Sonnet"; `meansClaude`) runs
  on the model of this plan with that name, where the thread has the plan
  (`claudePlanModel`, docs/delegation.md).
- **Usage limit.** A reply that ends on the limit of the plan ("Usage limit
  reached on the Claude plan", with `resets_at` when Claude Code gave it)
  waits for the reset as that of each plan does.

#### Plain prompt

**Plain prompt** (`PATCH …/endpoints/:id` with `plainPrompt`, a setting in
`user.db`, `claude.plain:<endpoint>`) gives Claude Code its own system
prompt and none of that of Lyrica.

- The provider drops the Lyrica system prompt, and `lyrica-turn` contains
  only the time.
- The prompt is still set for the turn. Thus, when Claude is away and the
  turn falls back to another model, that model has the persona, memory and
  tool guidance, without recall and topics.
- Thus there is no persona, no pinned messages, no recall and no recent
  work.
- The tools still operate through their MCP descriptions, and the agent can
  still call `recall`.
- Titles, page reads, looks at images, watching and compaction summaries
  keep their own instructions.

## OpenRouter sign-in

The Kind **OpenRouter** of Add endpoint gets the user an OpenRouter API key
without a copy by hand. The code is in `extension/src/openrouter.ts`.

It is the PKCE flow of OpenRouter in its headless mode. Thus it needs no
callback address and no registration:

1. `startOpenRouterSignIn` makes a verifier and sends its S256 challenge to
   `openrouter.ai/auth`.
2. The person approves there and pastes the one-time code that the page
   shows.
3. `finish` posts the code and the verifier to
   `https://openrouter.ai/api/v1/auth/keys`, which returns an ordinary key
   that belongs to the person.

The route (`POST …/openrouter/sign-in`, then `…/:signInId`) stores that key
on a plain cloud endpoint at `https://openrouter.ai/api/v1`
(`api: "openai-compatible"`), exactly as if it was typed. Thus nothing else
is different from the plain-endpoint flow: no refresh, no signed-out state,
no schema change.

- A sign-in in progress is held in the memory of `lyricad` for 10 minutes,
  one for each user.
- The refusal of OpenRouter reaches the interface as one fixed line with
  its status, never its text.
- The user limits what the key can spend on the own site of OpenRouter. The
  harness sets no limit.

## Local servers

### Tool calling and context

For native tool calling, start KoboldCpp with `--jinja --jinja_tools` and
llama-server with `--jinja`.

- Without them, KoboldCpp selects tools in extra grammar-constrained
  passes, and llama-server falls back to a generic format.
- LM Studio uses the own tool format of a model when its template has one.
- Of the three, only llama-server reports the context window through
  `/v1/models`. LM Studio reports that of a loaded model on its own API.
- Where no server reports it, a turn on that model sends nothing and asks
  for it (see "A context window nothing reports"). Enter it there, in the
  copy's Settings, or with `endpoints model … --context`.

### A local model is shared

The code is in `extension/src/model-share.ts`. A local server or a host
serves its requests from one context cache (that of LM Studio is unified).
Thus threads that each fit can overflow the cache together.

**Shares.** Each request to a local model, from each thread, subagent or
project chat in the daemon, first gets a share of that model. The key of
the share is the address of the endpoint and the model.

- The share is the estimated transcript of the request plus its reply
  limit, against the window with which the model is served.
- The reply limit counts to a maximum of 32,768, which is the reply that a
  request usually gives. Thus a limit of 131,072 does not halve how much
  runs at the same time.

**When a request waits.** A request waits in two cases:

- The requests in progress plus its own would not fit.
- The model already serves as many requests as the server says it has slots
  for.

The slots come from the `parallel` of LM Studio (read with the loaded
context), from the slots of llama-server in `/props`, or from the
`parallel` of a model host in its model list. All go into the `parallel` of
the offering.

- A server that reports no slots has no limit but the cache.
- A model host selects the slots of a chat model by its context unless they
  are set by hand, with one shared cache (host/API.md, "Placement and
  serving settings").
- A request that is alone always runs. Requests start in the sequence in
  which they asked.

**A kept slot.** With fewer slots than busy threads, the server keeps only
a small number of prompts cached. Thus, after each call, the slot of a
thread stays kept for it for 15 s.

- Its next call (after its tools ran) finds its prompt still cached. It
  does not read its full context again at prefill speed.
- The keep ends early when that call comes.
- No slot is kept while a request that waits already waited 2 minutes.
  Thus threads change for each burst of calls, and nobody waits without
  end.

**Slots of llama.cpp.** A llama.cpp server is also told which slot each
request uses (`id_slot`):

1. the own slot of the thread, when it is free
2. if not, a slot that no thread used
3. if not, the free slot that was used longest ago

It is never a slot that is kept for a different thread.

A model that Maya or Strata serves gets no slot: Maya refuses a request
that names one, and Strata serves one request at a time.

The cause: when llama.cpp selects, it gives an idle slot to each prompt
that starts the same as a tenth of it. The prompt of each thread starts
with the same persona. Thus a thread with a short prompt took the slot of a
project chat with a long prompt, and the project chat then read its full
context again.

**Limits of this.**

- A different daemon that shares the same host is not seen. Thus its
  requests can wait for a slot that a request of this daemon took.
- A wait that the turn aborts ends as an aborted reply.
- The "Context size has been exceeded" of LM Studio gets the mark of an
  overflow. Thus Pi compacts and tries again, and does not fail.
- Image jobs on a host take turns with its chat models in the own queue of
  the host for GPU memory, which counts the full cache of each chat model.

## Child threads

`childContext(parent, childThreadId, { tier } | { model })` gives a child
thread, such as that of a subagent, its `CallContext`:

- the local-only switch, the preset, the thinking level, the Ablation switch,
  the LoRA strengths and the model selections of the parent
- as its chat list, the `subagent.cheap` list or the `subagent.strong` list
  of the parent, or a named model that the context of the parent
  permits

`inheritContext(parent, childThreadId)` gives a branch the same, chat list
included. A branch talks with the model with which its parent talks. The
child does not get the switched-off models of a list (`usable`), and a list
with no other model is not copied.

A private parent or a local-only parent can give its child only a local
model. A refusal throws before anything is written. `delegate` itself
belongs to the Delegation thread ([delegation.md](delegation.md)).

### Download history

Completed downloads use the same History preview and Show all page.

- Active work stays in Queue. The 20 latest completed entries are below
  History.
- The history page searches and makes pages on lyricad, and keeps group
  actions.
- Clear finished clears the full history, entries outside the preview
  included.

## Commands

```sh
lyrica admin models endpoints add <name> cloud|local <base-url> [--shared | --user <login>]
lyrica admin models endpoints list|remove|probe [<name>] [--shared | --user <login>]
lyrica admin models endpoints model <name> <model-id> [--context <tokens>] [--tools] [--shared | --user <login>]
lyrica admin models preset list --user <login>
lyrica admin models preset show <name> --user <login>
lyrica admin models preset use private|general <name> --user <login>
lyrica admin models preset set private|general <task> <endpoint>/<model>[,<endpoint>/<model>…]|same:<task>|none --user <login>
lyrica admin models preset save private|general <name> --user <login>
lyrica admin models preset add private|general <name> --user <login>
lyrica admin models preset rename <name> <new-name> --user <login>
lyrica admin models preset remove <name> --user <login>
```

Endpoints are named by their label (`<name>`, or `<name>` with `--shared`).

- API keys are typed at a hidden prompt.
- `add` and `probe` read the model list of the endpoint again and print an
  address warning, if there is one.
- `lyrica dev --private` or `--local-only` starts a bench thread with
  local-only enforced. It prints the model and the endpoint that were
  selected for each task.
