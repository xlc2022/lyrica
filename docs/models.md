# Models

Every model call goes through one router, which picks the model for each task
from the user's presets and columns and the thread's own choices. Code:
`core/src/models/` (no Pi), `extension/src/models.ts` and `session.ts`.

## Guarantee

A private or local-only thread's Pi session holds only local endpoints, so
nothing in it can call a cloud model: not the conversation, not a child
thread, not Pi's compaction or retries. Anything sent to a cloud endpoint from a
general thread is outside this.

## Endpoints and offerings

An endpoint has a name, a kind (`cloud` or `local`) and an API. A Custom
endpoint declares its kind and takes an OpenAI-compatible base URL and an
optional API key. A base URL without a scheme gets `http://` (local) or `https://` (cloud),
and one without a path gets `/v1`, so `10.0.0.5:1234` saves as
`http://10.0.0.5:1234/v1`; a given path is kept.

The Hosts and endpoints page distinguishes a plan from a keyed service:
ChatGPT plan, Codex plan, Grok plan, Claude plan, API key or Claude Console pills. A cloud row also shows Text,
Vision and Image when offered; Image requires an adapter that can call a
marked image model and a key where required. A plan shows its kind and "only
you", plus an explicit account label from sign-in if supplied, instead of
its placeholder URL. A keyed endpoint shows its URL and a masked key suffix
(the last four characters, omitted for keys of four or fewer). No token is
returned. Capability pills wrap under the name on a phone. Model choices
name the endpoint after the model, muted, with the endpoint truncating first.
Add endpoint suggests **ChatGPT** for that plan and **OpenAI** for
api.openai.com; names remain editable. Endpoint names accept letters, digits
and `-`, at most 40 characters.

- **Permanent IDs.** Every endpoint has a UUID, and its name is a label that
  can change. Every model it offers is an **offering** with its own UUID, so
  the same model on two endpoints is two offerings. Presets, columns and thread
  choices name offerings (`ModelRef` is `{ offeringId }`). Renaming an
  endpoint, or changing its URL or key (`editEndpoint`), keeps every ID.
- **Paused.** `editEndpoint { paused }` pauses or resumes a plain endpoint
  or plan (`paused_at` on `endpoints`, added by expand-only self step 3 and
  user step 12 to databases made before it): the router skips it ("is
  paused") until it resumes. A model host pauses itself instead (`hostControl`).
- **Enabled.** Each model in an endpoint's list has an Enabled checkbox,
  ticked by default. Unticked (`setDisabled`, `disabled` in the offering's
  hand-set JSON, so no schema change; `PATCH …/endpoints/:id/models` for
  one model, some or all of them), the model leaves every task list in the
  user's presets and columns and the catalogue the harness reads:
  the router skips it ("it is switched off in <endpoint>'s list" when a
  thread's own list or a named model still holds it), no picker, library,
  group or `textModels` (the models the agent may name for a subagent) shows it,
  and `find` doesn't find it. Only `offerings(userId, endpointId)`, the
  endpoint's own list, returns it, marked, so it can be ticked again with its
  ID and settings intact; discovery keeps the mark. A shared endpoint's
  models are an administrator's call, as its other settings are. This is how
  an endpoint with hundreds of models, such as OpenRouter, is cut down to
  the few that should ever be chosen.
- **Labels.** People and Lyrica name a model as `<endpoint>/<model>`, with
  `shared.` before a shared endpoint's name, so the two never collide. A host
  recipe's `<model>` is its name (`modelName`), never its `recipe/<id>`;
  every picker, list and "Made with" names it the same way.
  `find(userId, idOrLabel)` takes either form, and a recipe by name or ID. A saved workflow's models are
  stored by offering ID (`workflowSpec`), so renaming breaks nothing.
- **Shared** endpoints live in `self.db`. Only an administrator can add,
  change or remove them. Every user can use them. A user's **own**
  endpoints live in their `user.db`.
- `discover` reads `GET /v1/models`. A new model gets an offering; one the
  endpoint stops listing keeps its offering, marked `missing`, and gets it
  back if it returns. Models can be added by hand (`addModel`) and are never
  marked missing.
- An endpoint is read when it is added or edited, on Refresh, and after a
  model reload. Local endpoints (servers and hosts) are also read once per
  daemon run, in the background, the first time a user's key is unlocked
  (`rereadLocal`), so an offering stored before discovery learned to read
  something gets it after the next restart. A shared one is read as an
  administrator; one that doesn't answer is tried at the next user's unlock.
- **Read model lists daily** (`readDaily`, `setReadDaily`; `settings.read_daily`
  in `user.db`, on by default): once an hour `lyricad` calls `rereadDaily`,
  which discovers again, one at a time, each endpoint whose list hasn't been
  read for a day, for each unlocked user with it on: their own endpoints,
  and the shared ones when they are an administrator. Only the list is read,
  never a model, so a model an endpoint drops goes the usual way: missing,
  then gone and in Clean up. Paused and signed-out endpoints wait; one that
  doesn't answer is tried a day later. The day is counted in memory from the
  last read or try, so a restart reads every list once more.
- **Capabilities:** context window, tools, vision, embedding, rerank (a
  Qwen3-Reranker: a host says so, or it is set by hand), image, edit, upscale
  and thinking levels. OpenRouter reports the context (the lesser of the
  model's `context_length` and the provider's `top_provider.context_length`,
  since a free provider often serves less), tools, thinking and
  modalities; llama-server reports the context
  (`meta.n_ctx`), and on `/props` its chat template, vision and slots
  (a router, whose list gives each model's state, is asked one at a time
  and only about loaded models, since it may load one it's asked about,
  and one not loaded keeps what `/props` said of it last time; a
  server listing one model with no state is asked once), read as a model
  host reads a template: one
  that reads `enable_thinking` has a thinking switch (one level, medium),
  one that names `tools` takes them, and the offering is marked
  `llamaServer`; vLLM reports the context as `max_model_len`; LM Studio reports the context, vision, thinking, embedding models and tool use on its own API
  (below); KoboldCpp reports neither. Anything can be
  set by hand (`setCapabilities`), which wins over discovery. Switching off
  image, edit, upscale or transcribe takes the model out of that task's lists
  in the user's presets and columns (a group stays), so no list keeps an
  entry the router would skip.
- `probe(userId, endpointId)` is `up` when `/v1/models` answers within 5
  seconds. For a local endpoint it also warns, without blocking, when the
  host resolves outside the owner's own network: loopback, RFC 1918, `fd00::/8`, or
  the Tailscale tailnet (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`). `*.ts.net`
  names resolve through the host's resolver.
- A local endpoint over plain HTTP whose host isn't loopback or the tailnet
  is marked `unencrypted`.
- `sameModel` finds the same model on other endpoints of the same kind by
  name, ignoring an organisation prefix, a file extension and quantisation
  words (`baseName`), for a suggested fallback or replacement.

## Model hosts

A paired model host (the Model host thread's `host/`) is an endpoint with
`api: "host"`: always local, with an ordered list of addresses and the
host's pinned key fingerprint. Shared hosts live in `self.db` and only an
administrator pairs or manages them; a personal host lives in its user's
`user.db` and no one else sees it. Code: `core/src/models/host.ts`.

- **The daemon's key.** Each `lyricad` has one ECDSA P-256 key and self-signed
  certificate, made on first use and kept in `self.db` (`host_identity`).
- **Pairing** (`pairHost`) follows `host/PAIRING.md`: the code is normalised
  and checked before anything is sent; on one TLS 1.3 connection that
  presents the daemon's certificate, the host's fingerprint is read, the proof
  of the code bound to both fingerprints is sent, and the host's proof is
  checked. Only then is its key pinned. A failure gives a plain reason: no
  code, a wrong code, a host that can't prove it knows the code, or no
  address reachable.
  `pairHost(…, { endpointId })` pairs a host again after its key changed,
  keeping every ID.
- **Addresses** (`setHostAddresses`) can change at any time; trust and IDs
  stay. Each request tries them in order. A GET or HEAD is sent once more,
  on a fresh connection, when a kept-alive socket the host already closed
  resets.
- **Calls** go through `fetchFor(endpoint)`: undici, with a connector that
  checks the host's key before handing over the socket, so nothing is sent
  to a host whose key changed. That ends the call at once with "This host's
  identity changed. Pair it again." and never tries the next address. No
  session resumption. `modelRuntimeFor` gives each host's Pi provider this
  fetch, so chat, tools and streaming go through the host's `/v1`. It does
  so by wrapping the runtime's `prepareRequest`, an internal of Pi's
  `ModelRuntime` checked against Pi 1.6.0; re-check it when Pi is upgraded.
  The same wrapper adds each offering's saved settings.
- A host that can't be reached, or doesn't answer within 30 seconds, is a
  plain reason ("blackwell can't be reached."), a 502 through the daemon.
  Pairing waits at most 10 seconds for the host's answer, and checks that
  the name is free before using up the code.
- **Away.** A host that can't be reached, or answers `paused`, `busy`,
  `restarting`, `unavailable` or `unpaired`, is marked down in the health
  cache, so the next model in the list answers. The host's undici dispatcher
  and its connections have an `error` listener, so a reply cut off mid-stream
  fails its call rather than the process. `probe` reads
  `/host/v1/status` and counts only `running` as up.
- **Waiting for the GPU.** Every `/v1` request to a host is tagged with
  `X-Lyrica-Job` (`hostFetch` adds a random one), so the host keeps it
  queued up to 15 minutes rather than 120 s before `busy` (Stop ends a
  turn's sooner), with no undici limit on waiting for its first byte. Pi
  gives up on a request whose answer hasn't started in 5 minutes; the
  extension's runtime gives a host's requests 30 (`HOST_ANSWER_MS`), the
  15 for the GPU and then the prompt's read. That holds for
  sleep, subagents and watching too. A thread's chat requests go through
  the extension's `waitingFetch`, which reads the job every 2 s while it is
  queued; the thread's `gpu_wait` event says what it waits for: other work
  (`busyWith`) or its model loading.
- **Live counts.** A thread's own turns ask a llama.cpp model (on a host,
  or a plain llama-server) for its prompt progress and per-token timings
  (`return_progress`, `timings_per_token`) and a host's vLLM model for usage
  on every chunk (`continuous_usage_stats`; a host's SGLang model counts as
  vLLM here). The host starts vLLM with `--enable-prompt-tokens-details` and
  SGLang with `--enable-cache-report`, so their usage carries the prompt's
  cached tokens (`prompt_tokens_details.cached_tokens`), which Pi reads as
  `cacheRead` (Tokens' Cached, the prompt speed) and the meter as `cached`.
  Neither streams anything while it reads the prompt, so the line counts its
  seconds there. The extension's
  `LiveCallMeter` reads those numbers from Pi's `provider_stream_event`, and
  for any other server the context's estimate of the prompt and the output
  counted at four characters a token; the thread's `live_call` event carries
  them, and the chat shows them in place of its dots (docs/ux.md).
- **Discovery** reads `/host/v1/models`: context length, tools, vision,
  embeddings, the file's checksum (`digest`, for strong group suggestions),
  the server it runs on (`server`: llama.cpp or vLLM) and thinking. A chat template with an `enable_thinking` switch has one level, sent as
  `chat_template_kwargs.enable_thinking`; a template that always thinks (it opens
  `<think>` itself, like DeepSeek R1's) gets no switch. A template that writes
  `<think>` itself is reported as `opensThinking`. A host model that reports levels
  gets `reasoning_effort` like any OpenAI-compatible endpoint; levels with no
  `off` (a template that reads `reasoning_effort`, GLM-5.3's) make it
  `alwaysThinks`, so off thinks at medium with a note, and the host hands the
  level to the template in its own word (GLM-5.3's high is its max). A host
  model with levels and an `off` (Qwen 4's template reads both the switch and
  an effort) is sent `reasoning_effort: "none"` for off, which the host turns
  into the template's switch. Those
  words come along as `levelNames`, and the thread drawer's Thinking select
  shows them, with no Off for a model that can't stop thinking.
- `hostStatus` returns the host's status (GPUs, placements, loaded and
  pinned models, VRAM, queue) to anyone who can use it; `hostControl`
  pauses, resumes or restarts it and answers the whole status after, since
  the host's own answer is only its state. `hostUpdate` asks a host to
  update to the daemon's running version: an `update/…` tag with its
  commit, or the commit alone for the latest merge (the daemon refuses if
  running neither). A host whose updater predates commits
  (`update.commits` false) gets the tag alone and can't take a latest
  merge. The host's own updater checks it again (host/README.md, "Updates"). A host whose updater is at work counts
  as down, and while it restarts the page keeps its last status, so it reads
  Updating rather than Unreachable.
- `pageStatus` is an endpoint's state for the Models page: one seen down in
  the last 30 seconds isn't asked again, and nothing waits more than 3
  seconds, so a host that's off doesn't hold the page — which matters because
  the shell polls `GET …/models/page`, which asks it for every endpoint,
  app-wide on every open tab: on load, every 30 seconds (10 while a host
  updates or moves its models folder) and on focus. A host that is updating
  is asked on every look anyway, since each look marks it down and the cache
  would hold the page on one step of the update. A cloud
  endpoint whose provider would take a real probe request is asked at most
  every 90 seconds — its last answer stands in between; local endpoints stay
  at 30 seconds. A host that last answered paused, pausing or restarting
  keeps that status on the page while the router skips it, so the page can
  offer Resume. A host that answered
  `unpaired` (it revoked this server) says `unpaired: true` until it answers
  again or is paired again, so the page can offer Pair again….
- Unpairing is removing the endpoint. `releaseHost` then asks the host to
  forget this server (`DELETE /pair/v1`, host/PAIRING.md) unless another
  endpoint pins the same host key: a shared one, or any user's own, read
  from `host_pins` in `self.db` (each user's host keys, refreshed whenever
  their `user.db` is indexed; added by expand-only self step 4). A user
  with no `host_pins` row hasn't been indexed since, so the host stays
  paired. A host that can't be reached, or is older than `DELETE /pair/v1`,
  keeps listing this server until it is revoked there; the removal answers `stillPaired: true` so the page
  can say so.
- Every user who can use a shared host sees its addresses, fingerprint and
  status (including its models folder's path), as they see a plain
  endpoint's URL. That is deliberate: none of it is a secret.

## Cleaning up

- An endpoint whose probes, discovery and calls have all failed for 14 days
  is **stale**: any reply that comes back clears it (`reportUp`, from every
  Pi session); an offering missing for 30 days is **gone**. The router skips
  both.
- `prune` runs nightly. It removes gone offerings no list names: a shared one
  only once every user's lists have been indexed and none names it, a
  user's own while they are unlocked. A shared offering gone for 7 days
  goes even while lists name it, leaving a tombstone; a locked user's lists
  drop it at their next unlock. An administrator's Remove in Clean up does
  the same sooner.
- `cleanup(userId)` lists the stale endpoints, gone models and empty groups
  the user can see, where they are used (the user's presets, columns, threads, saved
  workflows and groups, and shared groups), how many other users' lists name it, and the same model on
  another endpoint, if there is one.
- `replace(actor, from, to)` deletes an offering and leaves a **redirect** to
  another of the same kind (a shared one for a shared one).
  `removeOffering` and `removeEndpoint` leave **tombstones**. A new redirect
  repoints earlier ones at its target, so chains are one hop long. `resetIds`
  gives an endpoint and its offerings fresh IDs, and `merge` folds one
  endpoint into another of the same kind and place; both leave redirects.
- **Shared redirects** live in `self.db` (`offering_redirects`), and the
  router follows them at once. Each user's lists (presets, columns, thread choices,
  saved workflows, groups) are rewritten the next time their `user.db` is opened,
  which is at their next unlock if they are locked now, with a one-time
  notice (`notice`, `dismissNotice`) naming the old label. A list left
  empty is cleared. `redirect_pending` records who hasn't rewritten yet; a
  redirect nobody still needs is deleted.
- A **personal** endpoint's redirects are applied to its owner's lists at
  once, so they aren't stored.
- `shared_refs` in `self.db` records which shared offerings each user's
  lists name (models and groups), for Clean up and pruning. It holds IDs
  only.
- Existing `{ endpoint, model }` choices were migrated to offerings when a
  `user.db` was first opened, in one transaction with its endpoints; references to models that no longer existed
  were dropped and named in the notice.

Redirects and tombstones apply to group members too: shared groups change
at once, a user's own groups when their lists are rewritten. A group left
empty is listed in Clean up.

A forgotten thread's lists, choices and call records go with it (`forgetThread`).

Tables: `endpoints`, `offerings`, `offering_settings` and `model_groups` (in both `self.db` and
`user.db`); `offering_redirects`, `redirect_pending`, `shared_refs`,
`shared_refs_indexed` and `host_pins` (in `self.db`); `model_presets`,
`model_columns`, `thread_models`, `thread_choices`, `local_only_threads`,
`starred_offerings`, `model_calls` and `call_totals` (in `user.db`). See `core/src/models/schema.ts`.

## Model groups

A group is offerings from different endpoints that a user declares the same
model, in their preferred order, with a permanent ID. Administrators make
shared groups, in `self.db`, from shared models only; any user can make
their own from their own and shared models.

- A list can name a group (`ModelRef` is `{ offeringId }` or `{ groupId }`).
  It expands in place into its members, in order.
- `groupDetail` shows the members side by side, with warnings where they
  differ: kind, context window, tools, vision, thinking, or a member that is
  missing, gone or on a stale endpoint.
- `groupSuggestions` proposes groups, never makes them: copies of the same
  kind on different endpoints with the same file checksum (strong, once
  hosts report one) or the same base name (weak).

## Presets and lists

The Tasks table has two columns, **Private threads** and **General
threads**, and each column follows a **preset** — a named map of task to an
ordered list of models or groups, or to another task's list
(`{ same: task }`). A preset has a scope:

- **private:** local models only. Offered in both columns, since a
  local-only table is valid anywhere.
- **general:** local and cloud mixed freely; its lists fall back in order
  across the line, each model marked, as Custom did.

Two built-ins come with every user: **Local** (private) and **Cloud**
(general). They can't be renamed or deleted; their lists can be saved over.
A column follows a preset, or is **Custom** with its own table, remembering
which preset it came from (for **Save to**). Private and local-only threads
always resolve from the Private column, which can follow only a private
preset.

A group in a private or general list needs a member of that kind; its other
members are skipped. A general thread's own choice is a preset (or none:
its column) via `setThreadPreset`; a thread's own lists (`setThreadModel`)
beat the preset.

The Embeddings list is read by recall by meaning (docs/memory.md): its
first reachable model embeds every memory and each message's query. The
copies on different hosts should be the same model file, so they carry one
model ID and share one index; a different model re-embeds the pool.

The Reranking list is read by automatic recall (docs/memory.md,
"Reranking"): its first reachable model says which of the hits found are
about the message. It takes only rerankers (`rerank`), which no other
list offers; left empty, recall shows its hits as found. `models.rerank`
sends each memory to the model's `/v1/completions` and reads a yes or no.

`same` names a task of the same kind (text, embeddings, reranking, images, speech) that doesn't
itself follow another, so it is one level deep. A preset's first entry
brings the defaults: titles, compaction and watching follow cheap
subagents, and the sleep phases follow strong subagents. Watching came
later, so a preset stored without an entry for it reads as following
cheap subagents too, unless cheap subagents themselves follow another task. Only a project chat
has a `watching` list of its own, since only it makes looks: setting one on
any other thread is refused. The compaction entry is stored but
unused, since compaction uses the thread's chat model. A task with no list follows chat,
except embeddings, reranking, the image tasks and the speech tasks.

Profiles used to be cloud, local and custom. They became the built-in Local
and Cloud presets, with a non-empty custom profile becoming a general
preset named Mixed, on migration.

## Choosing a model

`resolve(task, ctx, need?)` walks the list that decides the task (the
thread's, else the thread's preset's, else its column's, after `same`, else
chat's), expanding groups and following redirects, and returns the first
model that can answer, with the ones it skipped and why. A model is skipped
when:

- it is gone, switched off in its endpoint's list, or its endpoint is stale;
- its endpoint is known to be down: the health cache holds each probe's
  result and each failed connection (`reportDown`) for 30 seconds;
- it can't handle the call: no tools when tools are needed, a context window
  smaller than the conversation, or, for image and speech tasks, not the
  capability the task needs;
- Free models only is on and the model is known to cost money (below);
- outside a general column, it is of the other kind than the list (local in
  a private or local-only thread, cloud in the Cloud preset, else the
  list's first model's), so nothing falls back across the local/cloud line.

In a private or local-only context, a group's cloud members are skipped and
a cloud model named directly throws `CloudModelForbidden`, wherever it came
from. The settings refuse a cloud model where it can't be used, and a
replacement or merge never changes a model's kind. A private thread is
always local-only.

**Fallback off.** A thread, a project's new threads, the user's default
and sleep each have a Fallback switch, on by default. With it off
(`ctx.fallback === false`), `resolve` takes only the list's first entry: a
group there still tries its copies, since the user declared them the same
model, but nothing after it answers. So a machine that is away makes the
task `Offline` (the turn waits, a call's fallback stops, Pi's retry is
called off), and a model that can't take the call is a `NoModel` ending
"and Fallback is off". `defaultFallback`, `setDefaultFallback`,
`threadFallback` and `setThreadFallback` (null follows the default) keep it
in `user.db` (`settings.fallback`, `thread_choices.fallback`).
`inheritContext` gives a branch or subagent its parent's switch, whatever the
default becomes.

**A model asked for by name.** `need.first` holds offering IDs tried before
the list, for that one call (`need.after`, those tried after it); the list itself is unchanged, so its first
model is the second choice. Image calls fill it from
`namedImageModels(ctx, action, name)`: the models that can do the action
whose name is the given one, ignoring case, spaces and punctuation, or when
no model has that name, those whose name contains it ("Krea2" finds "Krea 2
Turbo"), those in the list first and in its order. An exact name never widens
to its variants ("Qwen-Image 2.1" is the base model, not "Qwen-Image 2.1
Turbo bf16"); when no copy of a model with that exact name can do the action,
`unable` says why and the call fails before any model is called, rather than
another model answering in its place.
Any of the user's image models can match, not only those in the list (its
`names`, for the error when a name matches none, are only the
lists' models that do the action, from `imageModels`); a
private or local-only context matches local models only, and Free models
only still applies. A named model answers whatever the create tier. With
Fallback off only the named model is tried. `Resolution.passedOver` lists
the skipped models that could have answered (their machine was away, a call
to them failed, Free models only ruled them out, they were named, or they
lack a LoRA the call names), not those that don't do the call; `callWithFallback` adds the models its calls
failed on to it and to `skipped`, with the host's own reason when it answered
but failed the job ("its host said: ComfyUI refused the workflow"), else
"it couldn't be reached".

**A host asked for by name.** A recipe copied to several hosts keeps its
name on each, so a name alone can't pick one. `modelsOnHost(ctx, tasks,
host, named?)` matches the host's name the way a model's is matched (an
exact match wins over a partial one), local endpoints only. With `named`
(the IDs `namedImageModels` found) it keeps those on that host, in their
order; without, the models on the tasks' lists (groups expanded) that are on
the host and can do a task, in list order, since a model off the lists answers
only when named. They become `need.first`, so the usual list still follows and
a fallback to another host is said in `passedOver`. `hosts` are the endpoints
it matched; `known`, every local endpoint with a model for the tasks, for the
error returned to the agent.

`resolveLive` first probes the chosen endpoint (2 seconds) when its health
isn't known lately and there is a later model to fall back to (or always,
with `probeLast`, as sleep asks).

**Every model away.** When a task's list is set but every model in it was
skipped because its machine is down or stale, `resolve` throws `Offline`
(a `NoModel`, with the task and what was tried); a list where nothing fits
the call is a plain `NoModel`. Before throwing it, `resolveLive` asks those
machines again, in order, so one that has just come back answers at once.
`callWithFallback` runs a call that isn't a Pi turn (a title, a look at a
project's threads (`watching`, "Watching threads", in the project chat's
context), speech and images) on each model in turn: a machine that can't be
reached or is away (`isUnreachable`) is marked down and the next tries (a
host's `model_unavailable` or `too_big` marks only that model down), any
other failure is the call's own, and when none answers it throws `Offline`
with every model tried.
`resolveModel` returns just the chosen `{ offeringId }`.

`callContext(userId, pool, threadId)` reads a thread's local-only switch,
preset, thinking level, Fallback switch and lists from `user.db`.

## Each turn

`openThreadSession` returns `prepare()`, which `lyricad` runs before every
turn (and delegation once for each subagent): it resolves the chat model
(or `code` in code mode and for coder subagents)
with `resolveLive`, switches the session to it, sets the thinking level,
and prepares the call record. If the saved conversation route changes
before the first provider handoff, a hosted turn discards that preparation
and prepares the same pending message or wake on the new route. It stores
no call row or messages for the discarded attempt. A save after handoff
applies to the next turn; it does not replay the one already sent.
A connection error during a turn, including a reply cut off mid-stream,
marks that endpoint down, and when Pi retries, the chat
model is chosen again first (`prepare({ retry: true })`, probing for at most
a second, inside Pi's two-second pause), so the retry goes to the next model
in the list; when none is left, the retry is called off and the turn ends.
A session opens on its chat model even when that machine is down
(`evenIfDown`), since each turn chooses again. The retry rewrites the turn's call record, so a turn is one
call. `resolveLive`'s probe only asks
whether the endpoint answers; the address check never holds up a turn.
OpenRouter's 404 "Provider returned error" (the provider it routed to can't
run the model) isn't retried: `markUnservable` replaces it with a plain line
naming the provider and the model, in words Pi doesn't retry, and the turn
ends with it.
Tools are asked of a model only when the thread has tools.

**Recent calls** (`recentCalls`, `model_calls` in `user.db`) hold the time,
thread, task, the answering model's ID with its label, endpoint and kind,
the fallback taken and why, and a note such as a model that couldn't think.
Never prompt text. Nightly `prune` keeps every record of the last 31 days
(`CALLS_DAYS`), never fewer than the latest 500 nor more than 20,000 per user;
ids grow with time, so it trims by id. Before pruning, a
transaction folds counted turns into `call_totals` (pool, thread, label,
kind, tokens, gpu_ms, calls); forgetting a thread removes its totals too.
User schema step 10 adds this table and nullable `model_calls.read_tokens`.
An image or video call made on a model host also keeps what the host measured
of it (`recordSampling`, by the id `recordCall` returns; user step 23 adds the nullable
columns `sampling_ms`, `steps`, `images`, `pixels`): how long the workflow's
samplers ran and their steps (host/API.md, `sampling`), how many images the
call made and the first one's pixels. Read back as `sampling` on the record;
Status shows its seconds per image. Every image or video call also records how
many it made in `images` (`recordCall`'s `images`, read back as `images` on the
record, measured or not); Status shows the count in its Output cell. An image
upscale that took a clip also sets `clip` (`recordCall`'s `clip`, user step 24,
read back as `clip: true`), so Status counts it in clips. Never the prompt or the picture, and no
`pace`: sampling time is not generation time, so it counts in no tok/s and no
GPU time.
`endpointUses(userId, pools)` counts each endpoint's calls over these rows in
the given pools; the Models page sends them so the sidebar can rank endpoints
without leaning on the recent-calls preview. Each also carries the endpoint's
recent speed: output tokens over `gen_ms` (`tokPerSec`) and processed prompt
tokens over `ttft_ms` (`promptTokPerSec`), summed over its last 10 measured
turns (`gen_ms` of 50 ms or more) of the past 24 hours, with `speedCalls`
saying how many; none of these when it had no such turn.

`usage(userId, pool, threadIds)` returns shares by thread, model label and
kind, summing retained calls and folded totals, with `input` (reads) and
`output` beside `tokens`; user step 17 keeps the split in `call_totals`, and
totals folded before it count in `tokens` alone. Tokens are `read_tokens +
output_tokens`, falling back to `prompt_tokens + output_tokens` on older
records. Local GPU time is `ttft_ms + gen_ms`, including queueing and loading;
cloud calls have none. A local subagent's GPU time comes from its own call
records and folded totals and counts under its parent, as its tokens do. `cached` of `measured` input tokens came
from the server's cache (`read_tokens - processed`), over kept call records
with both: a subagent's own records count under its parent, as its tokens
do, and folded totals never measured it. Subagents contribute their recorded
input and output tokens down every depth, using the offering's kind when it
still exists, and a subagent with none has no row; a subagent thread's own call records and folded totals are
left out, since its run counts them. Every lookup filters both pool and thread.

Totals count the agent's turns, including `code` turns through pruning, and subagent work; titles, images, speech and a project chat's looks at its threads carry no counts and aren't included.
Models Overview shows
only the latest visible call under History; Show all beside its eyebrow
opens Call history with server-side search and numbered pages.

After each request that goes on with tools, and once a turn ends, `recordPace` writes the turn's counts and times so far to the record
within the hosted thread's pool (`pace`), a subagent's turns included: the last request's prompt tokens (the context used), total reads across
every request including cached reads (`readTokens`), output tokens,
the window, time to first token and generation time, and the prompt tokens
the server actually read rather than took from its cache. From those come
tokens per second and prompt tokens per second (`speeds`; left out when a
time is under 50 ms). `speedsByOffering` gives each copy's median speeds over
the user's last twenty measured calls; the text library shows them on each
copy (`speed`). Counts and times only, so a "Do not log" thread records them
too. Nothing acts on speed. A thread's title and a project chat's look are
one-shot requests outside a session: `timedReply` reads each to its end and
measures it the same way, so their records get a pace too.

Administration → Status summarizes all retained records in the authenticated
user's displayed pools in the inclusive window asked for (the last 24 hours
by default, at most the last 31 days), grouped by offering
ID, with call counts, output tokens, median recorded generation and prompt
tok/s with their sample counts, and recorded fallback counts, and gives each
record's time, offering, task, output, speed and fallback mark for its charts
(never its thread, note or text). No last-twenty or preview limit is used here;
retention reaches the last 31 days, up to 20,000 records per user. Missing
speed is not measured. A nonempty `fallback` is a recorded resolution skip
(including eligibility/health skips), not evidence of failed requests, retries
or errors; notes never establish fallback. Hosted retries replace the call
row and tool requests update its cumulative pace, so records are not request
counts. All recorded tasks count. No schema change is added.

## Prices, retirement and reply limits

OpenRouter's model list also gives each model's `pricing` (dollars per token,
kept as `price` in dollars per million tokens: input, output, and reasoning
and cache reads and writes when they cost anything; `free` when input and
output cost nothing; a negative price, a router's, gives none), its
`expiration_date` (`retiresAt`) and `top_provider.max_completion_tokens`
(`maxOutput`), which caps the reply cap. The model picker and the text
library show the price and the retirement day.

**Free models only** (`freeOnly`, `setFreeOnly`; `settings.free_only` in
`user.db`, off by default) is one switch per user, in the Tasks tab's
header. With it on, `resolve` skips every model known to cost money
("it costs money, and Free models only is on"), in every list and context,
so a retired `:free` model can't fall through to its paid twin. Claude
Console is paid even though its model list does not give rates. A model
whose billing is unknown isn't skipped.

**Paid fallback.** With it off, when a model known to cost money
answers a turn because a free model earlier in the list (local, or
priced free) was skipped, `resolve` says so in `Resolution.paidAfter` (that
model's label and why). `prepareTurn` then appends a `lyrica-paid-fallback`
session entry (`PAID_FALLBACK`: the two labels and the reason, no text), a
custom entry Pi keeps out of the model's context, and the thread shows it as
`Message.paid`, one warn line under the turn's last reply, once the turn
ends. When Pi retries the turn, the retry's choice replaces it, and a retry
answered by any other model appends `{ cleared: true }`, leaving no line. Calls that aren't turns (titles, sleep, images) aren't marked.

## Thinking

Offerings carry `reasoning`, the levels they offer besides off: discovered
from OpenRouter's `reasoning.supported_efforts` (minimal counts as low, xhigh
and max as high; `supported_parameters` naming reasoning gives all three when
a model lists no efforts), LM Studio's `capabilities.reasoning`
(below) or a llama-server's chat template (above), or set by hand. OpenRouter's `reasoning.mandatory` marks the model
`alwaysThinks`, so off becomes `mandatoryThinking` before the first request
rather than after a refusal. Threads have a
thinking setting (off, low, medium, high, `setThinking`) with a per-user
default (`setDefaultThinking`, medium unless set: `DEFAULT_THINKING`).
`thinkingFor` maps it to what the model offers: the nearest level it has,
with a note, or off when it can't think, with a note unless nobody chose
the level (`CallContext.thinkingUnset`) or the model is `opensThinking`:
a template that opens `<think>` with no switch (GLM-5.3-Flash's) thinks on
every reply. Any other model listed with no levels may
think anyway (a plain llama-server whose template thinks by default): its
first reply with thinking clears that note on the call, and `sawThinking`
remembers it for the daemon's run, so later calls get none. A child thread copies its parent's
level only when one was chosen. Some providers won't
run a model with thinking off (OpenRouter: "Reasoning is mandatory"). When
one refuses a request sent with thinking off, the request is sent again at
`mandatoryThinking` (medium, or the nearest level the model has), and
`mustThink` remembers it for the daemon's run, so `thinkingFor` turns off
into that level, with a note. A model host's, LM Studio's or a llama-server's model with one level (a thinking
switch in its chat template) simply runs at it, with no note, whatever level
was asked; on a plain endpoint, a single level is the nearest level, with the
note. Pi passes it as `reasoning_effort` to OpenAI-compatible
endpoints. Subagent roles keep their own level. Thinking text is stored with
the thread but never made searchable.

Pi handles provider `reasoning_content` and `reasoning` fields. Lyrica's
extension wrapper (`extension/src/inline-thinking.ts`) turns inline `<think>`
tags and split tags into thinking blocks. For an `opensThinking` model that
always thinks, or has its switch on, it holds the reply's start until the
first tag, so a reply that opens mid-thought with only `</think>` is
recognised; every other reply streams live. A server's own reasoning stream
releases the hold. These reach the reasoning marker both live and in stored
messages. An ordinary reply that writes a literal `<think>` tag, such as
code about the tags, is parsed too: an accepted trade-off.

The same streams pass two tool guards (`extension/src/tool-stream.ts`):
every tool's parameters go out as `"type": "object"`, which LM Studio
requires, and a reply streaming more than 32 tool calls ends with an error
and none of them run. Each call shows in the views as soon as the model
starts writing it (daemon.md, "The event stream"), so a runaway reply is
seen while it streams.

## Image calls

`image(ctx, request, { signal?, beforeSend?, onProgress? })` creates, edits or upscales through the
thread's `CallContext`, returning `{ images, resolution }`. Each image has
PNG `bytes`, `type`, `width`, `height` and an optional host `seed`. Everything
stays in memory; the caller stores results and records the call without prompts.
`beforeSend(resolution)` runs before each provider attempt, including fallbacks;
a refusal stops the call. The image tool uses it to refuse a cloud model in a
local-only or private thread, and when the thread's Images switch is off.
`onProgress` hears how far a model host's job has got (`JobProgress`: queued,
a fraction when the host knows it, and its `stage` past sampling: decoding,
upscaling or encoding): the call is tagged with
`X-Lyrica-Job` and the host's `GET /host/v1/jobs/<token>` read every 2 s
(host/API.md, "Job progress"); `video` takes it too. Cloud models report none.
The task `vision` (Look at images) has its own ordered list of models with
vision, in each column and preset; nothing follows it and it follows
nothing. A model with vision of its own looks with it, and gets the images a
message names on lines of their own (uploads) with the message, so it
needn't `read` them (extension/src/attach.ts). A thread's or
subagent's model without vision gets the `look` tool (extension/src/look.ts):
it sends the first model up in that list only the images (or a clip's
stills) and the agent's question, never the conversation, and returns the
answer as text, so the thread can keep working on its current model. The
thread context decides the column, so a private or local-only one reads the Private column and stays
local; a cloud model is in the list only if the person put it there. With
no list set, only local models are tried. The host's Qwen3.5 4B and 2B
starters are small vision models for this list (docs/guides/model-hosts.md,
"Eyes for a model without vision").
The Files panel's **Auto-name** calls the same task with the thread's own
context, one image or clip poster per call, only for names a machine made
up unless the user ticks **Overwrite existing names** (docs/daemon.md, Files).

The task `video` (Videos) has its own ordered list in each column and
preset, of host recipes that do `video`, `animate`, `motion` or `edit_video`; nothing follows it.
It is a thread task, so a thread can pick its own. Resolved with no `animate`,
`motion` or `videoEdit` in the need (the thread drawer naming it), any of the four fits.
`video(ctx, request, { signal?, beforeSend?, onProgress?, first? })` makes one clip from a prompt,
or from `image` as its first frame, or with `drive` (an MP4 of at most
1 GiB) `image`'s subject moved as the person in that clip moves, or
`source` (an MP4 of at most 1 GiB, with no image, other clip or size)
changed as the prompt says, keeping its motion ("it doesn't edit clips"
passes over a recipe that doesn't do `edit_video`), with
optional `size`, `duration` (seconds, 1 to the model's longest video: 60
on a recipe that chains clips, else its longest clip) and `steps` (a whole
number from 1 to 150, in place of the recipe's) and `loras` (as for
images). Only a model host's recipe answers: a cloud model or
plain endpoint in the list is passed over ("only a model host makes
videos"), and with an image a recipe that doesn't `animate` is too, and
with a driving clip one that doesn't do `motion`. It
posts `/host/v1/videos/create` with explicit fields only and waits up to
two hours (a host's fetch leaves out undici's five-minute wait for the
first byte on image and video jobs, which answer only when done); the answer is checked as an MP4, its poster as a PNG with its
metadata removed, all in memory. Fallback is as for images. It is not a
thread task: a thread uses its preset's or column's list.

`upscaleVideo(ctx, { video, scale?, maxSize? }, { signal?, beforeSend?, onProgress?, first? })`
upscales a whole clip (an MP4 of at most 1 GiB, 64 MB on a host not yet updated; `scale` 1 to 4, `maxSize`
256 to 8192, as for an image) with the `image.upscale` list: only a host
recipe whose listing does `upscale_video` (the offering's `upscalesClips`)
answers, so a cloud model or an image-only upscaler is passed over ("it
doesn't upscale clips"). It posts `/host/v1/videos/upscale` and waits up
to two hours; the answer is checked as for `video`.

The task `image.translate` (Image translation) has its own ordered list,
of translation pipelines only (`Offering.translates`: a model host's
Headless Koharu, discovered from a host model of kind `translate`); a
cloud model or an edit recipe is passed over ("it isn't a translation
pipeline"). `readImage(ctx, { image, as }, opts)` posts the picture to
the first one's `/host/v1/koharu/read` with what it is (`comic` or
`picture`) and answers its numbered lines (text, box, direction, `text`
or `sfx`, language) and the scan the host keeps; a picture's lines come
with their crops and no text, which the image tool has the `vision`
task's model read, one crop a call. `letterImage(ctx, { offeringId,
scan, lines: [{ line, to, size?, fit? }] }, opts)` posts the agent's translations
to `/host/v1/koharu/letter` on that same offering only (`Need.only`: no
other host holds the scan) and answers the PNG and how each line was
lettered (its size, its fit, whether it runs past its room). The thread's
model translates during the turn, so the host never translates. With no
list set the call is a NoModel, which the image tool turns into the list
to set.

The tasks `image.fast` (Fast images), `image.create` (Quality images),
`image.edit` and `image.upscale` have their own ordered lists and require
`image` (both create lists), `edit` and `upscale` capabilities respectively.
A create goes down Fast images unless it asks for quality, which goes down
Quality images (`createTask`, `imageTask`); Fast images with no list of its
own goes down the column's Quality images list (never a thread's own Quality
images pick), and the first write to Quality images gives it a copy of that
list as it was. Neither create list follows another
(Same as is refused).
Local endpoints resolve by these capabilities; the cloud provider table does
not restrict them.
Private and local-only threads use local lists only; unavailable endpoints
fall back in order, including from a workstation to a smaller GPU host.
For create, resolution takes the first recipe or cloud offering whose
`useFor` matches the requested tier, skipping models tagged only for the
other tier on every attempt, so a list read across tiers (Fast images
reading Quality images') passes the other tier's models by. Absent means
both. Cloud offerings store
`useFor`, `image` and `edit` in the existing `offerings.hand` JSON, set
through `addModel` or `setCapabilities`; shared offerings live in self.db,
personal ones in user.db. No schema step. Edit and upscale keep their lists.
A host recipe that edits keeps its listing's `mask` in the offering's
discovered facts; a masked edit skips one whose `mask` is false (one
discovered before hosts said so is tried). A host recipe that creates or
edits likewise keeps its listing's `references`, how many reference images
its template takes; a create or edit with more references than that skips
it (Krea 2, Z-Image and FLUX take none, so a call with a reference photo
goes on to a recipe that takes one, such as Qwen-Image 2.1). A cloud
provider whose adapter declares no references is skipped the same way.
A create with references also tries, after its own list (`need.after`,
not with Fallback off), the local models on the Edit list that create and
take that many: a recipe that does both often sits only on the Edit list.
Cloud models there aren't added; one off the Create list makes a create
only when asked for by name.

`imageModels(ctx)` lists the models on the context's Create, Edit and
Upscale lists that can do their list's task, by name in list order, with
the actions each does there and how many references it takes (0 for none;
left out when unknown), and the local hosts it is on. The image tool's `model` field names them in its
description so the agent needn't guess a name. `unlistedImageModels(ctx)`
names the local host recipes that can make, edit or upscale but sit on
none of those lists; the description adds them as models to use only when
the user names one, so a name such as "Qwen-Image 2.1 Max Realism" reads
as a model rather than a style. Neither list names a cloud model off the
lists, and the error for a name that matches none names only the lists'.

A create request has `prompt`, `tier` (`fast` or `quality`), optional
`size: { width, height }`, `count` and `references`. Edit takes `prompt`,
`image`, optional `mask`, `references` and `count`; upscale takes `image`,
optional `scale` and `maxSize`. Inputs are `{ bytes, type }` (PNG, JPEG or WebP).
The image tool reads each input at up to 64 MB, since a host resizes a
reference to its working size (Qwen-Image 2.1's encoder to about 1024 pixels
a side) and bounds memory by pixels, not bytes; a cloud image model refuses
any input over 20 MB (`CLOUD_IMAGE_BYTES`) before the request is sent.

Hosts are called through their paired fetch at `/host/v1/images/<action>`
with the confirmed recipe's ID. Size, count and a job's own settings (`JobSettings`: steps,
CFG, seed, sampler, scheduler, shift, guidance and negative prompt; for an
upscale, colour matching and seed) are sent only when supplied, and a host
names in `unused` those its workflow takes no input for (a shift on SDXL), which
the image tool's result then doesn't claim; a cloud model,
which can't take them, is passed over for such a call; all other recipe defaults
remain the host's, including for both create tiers.
Calls never name parts or workflows. Discovery includes recipes'
upscale capability. A recipe that isn't confirmed and ready cannot run.

**LoRAs for one call.** A create or edit request, and a video request, may
carry `loras: [{ name, strength }]` (at most 4, strength -4 to 4, 1 is
full). Discovery keeps each host recipe's `takesLoras` as the offering's
`loras` (files, in its `found` JSON). A name matches a file as
`matchLora` does (loras.ts): ignoring case, spaces and punctuation, the
file whose name is the name, else the shortest whose name contains it,
and both files of a Wan high and low noise pair. `need.loras` holds the
names: a model that lacks one is unfit ("it takes no LoRAs", "it has no
LoRA called …"), and passed over, so the result says it; a cloud model
takes none. The call sends the host the matched files, each at its name's
strength (host/API.md, "LoRAs for one job"). The host's answer names the
LoRAs the job applied, the recipe's own and then the call's, which
`image()` returns as `loras` and a clip carries as its `loras`; an older
host's answer names none. `loraModels(ctx, task, asks)`
gives the local models that take every LoRA asked for, in the task's list
order and then the rest, as `first` for that call (after any named model),
so a LoRA in the library finds a model that takes it even when the list's
first doesn't; and `names`, every LoRA such a model takes, by `loraName`
(the file name without its extension, separators as spaces).

`CLOUD_IMAGE_PROVIDERS` selects an adapter by endpoint API. Each entry
declares create, edit, mask, references, sizes, count and tier mappings.

- **OpenAI-compatible with a key:** any offering marked `image` or `edit`,
  without a model-ID restriction. Creation uses `/images/generations`
  (or multipart `/images/edits` with references); editing uses multipart
  `/images/edits`. Fast asks for low quality, quality for high. GPT Image 1
  models use the nearest supported canvas shape; other models receive the
  requested dimensions. A call asks for at most 10 images (OpenAI's `n`
  limit, from its Images API reference); a larger count is refused before
  anything is sent, as "this image endpoint makes at most 10 images a call".
- **ChatGPT plan:** its one image model, **ChatGPT Images**
  (`PLAN_IMAGE_MODEL`, `chatgpt-images`, named by its `recipe` field), which
  discovery adds to the plan's catalogue; its chat models never make
  images, whatever an older switch set (the catalogue drops their `image`,
  `edit`, `upscale` and `useFor`). OpenAI refuses images over the plan's
  "Sign in with ChatGPT" token, so ChatGPT Images runs the user's own
  unmodified Codex (`codex.ts`, the owner's choice; docs/briefs/codex-images.md):
  one `codex exec` per image with `--json --ephemeral --ignore-user-config`,
  approvals off, analytics off (`-c analytics.enabled=false`), `image_generation` on and every other Codex tool off
  (`CODEX_DISABLED`: its shell, browsers, computer use, apps, plugins,
  memories, goals and subagents,
  each passed when the installed Codex's `codex features list` has it, since
  nixpkgs' version isn't pinned; a Codex that can't list them is refused),
  the instructions and prompt on stdin (never argv), an edit's image and any
  references as `--image` files, and the image read from an event's
  `saved_path` or else the newest image under `generated_images/` (0.146.0
  reports none, saving `<session>/exec-<id>.png`); a user's calls run one at
  a time, so that folder is emptied before each call and removed after it.
  Codex is stopped once a saved image stops growing, so one call spends
  at most one image of the user's plan.
  The journal gets one line a call: the exit code (or "stopped after its image"), how many image files
  Codex saved and its event types, never text. The isolation is structural, not the prompt: Codex runs in
  the workspace sandbox (`Workspace.codexBox`, `codexSandbox`) holding only its
  home, at `/workspace`, with the internet on and the machine's services
  off, so it never sees another folder, user or the daemon's state. Its own
  sandbox can't start inside the workspace sandbox, so it runs as
  `--sandbox danger-full-access` there. Codex's home (`CODEX_HOME`, also its
  `HOME`) is `codex/` in the user's encrypted home workspace
  (`Workspace.codexDir`), so its sign-in and every file it writes stay
  encrypted; each call's inputs, saved images and the databases Codex opens
  (`*.sqlite`, which can hold a prompt; only `auth.json` is kept) are
  removed after it (and a call a restart cut short leaves its inputs only
  until the next call starts), and a
  user's calls run one at a time, since they share one sign-in. Codex
  picks the image model. Size becomes square, portrait or landscape and the
  tier a quality word in the instructions. A failed run is a fixed line:
  signed out (`invalid`, naming Settings → Codex), its usage limit
  (`unavailable`), a refusal (`image_refusal`), else `unavailable`. A run
  that finishes with a reply in words and no image is Codex declining: an
  `image_refusal` that quotes its reply on one line, at most 300
  characters ("Codex made no image (image_refusal). It said: …"), in the
  tool result only, never the journal. One with neither is "Codex returned
  no image." (`unavailable`). Codex's
  sign-in is its own device sign-in (`codexSignIn`, `codex login
  --device-auth`), from Settings → **Codex** (`/api/u/:userId/codex`). The
  daemon installs the runner with `setCodexImages`. `codex` is among the
  sandbox's tools: nixpkgs' `codex` in `nix/sandbox-tools.nix` on NixOS
  (whatever version nixpkgs has), a pinned `@openai/codex` in the sandbox tool
  prefix `/opt/lyrica/tools` from `install.sh`. The first time discovery finds ChatGPT
  Images, image task lists in the user's presets and columns that named one
  of the plan's chat models name it instead, and an empty Image edits list
  in a general preset or the general column gets it (private ones never
  do). The Models page and every image call discover a signed-in plan that
  lacks it (`planImages`), which reads no network. Count runs Codex once per
  image (up to 16). A run after the first that fails (a usage limit, a
  refusal) keeps the images already made: the call returns them with
  `stopped`, and the tool result says "Made <n> of <count>: <why>". Maskless edits are supported; masked edits skip it
  before anything is sent and continue down the list.

Grok images are unsupported; upscale remains host-only. Returned PNGs lose
text, EXIF and other metadata. Provider errors use fixed messages and codes,
never provider prose; the one exception is Codex's reply when it declines,
since Codex is the user's own agent and its reason is what they need.
`image_refusal` identifies a content refusal and stops
fallback; outages and limits still try the next eligible model. The tool
keeps fixed `imageRefusal` details (code, offering ID and endpoint ID) for
the message marker. `nextImageModel` reads the current task list without
probing: after the refused endpoint, it skips that endpoint's other models,
unfit or unavailable models, and cloud models in restricted threads.
Resend and Try run the same image executor with a one-call model override;
saved task lists stay unchanged.

The `image` tool reads workspace paths and stores results in
the encrypted thread folder. Its text result says “Made with <model> on
<host or endpoint name>” for every provider, alongside the saved paths, then
`With LoRA <name> (<strength>), …` (`LoRAs` for more than one) for the
LoRAs the host applied, the recipe's own included (or, from an older host
that doesn't name them, those it sent),
and `Passed over first: <label> (<reason>); …` whenever
`passedOver` isn't empty, so the agent can tell the user about the fallback.
A clip's result says the same. The `loras` description (create, edit,
video and animate) lists the LoRAs the available models take; naming one
that no model takes fails before any model is called, saying `No image model here takes
"<name>". The LoRAs here: …`. Its `model` field lists the models on the thread's
image lists (`imageModels`) as `<name> (<actions>; up to <n> references; on <host>, <host>)`, the hosts
said only for a model on more than one. Its `host` field (every action that makes or upscales) lists those hosts
and puts the named host's models first (`modelsOnHost`); a host that matches none fails before any model is
called, saying `No host here is called "<name>"; the ones that can <action>: …. Leave host out unless they name
one.`, and so does a named model that isn't on it (`<model> isn't on <host>.`) or a host with no listed model
for the action;
a name that matches none fails before any model is called, saying `No image
model here is called "<name>"; the ones that can <action>: …. Leave model
out unless they name one.` A create with references that no model can take
fails with the router's `NoModel` reasons and `To change an image, use edit
with it as image.`, since a reference-only create is often a meant edit.
After a refusal, the tool runs no more image calls for the rest of the turn
(it resets on Pi's `agent_start`), answering each with
`REFUSED_THIS_TURN`, so a model can't reword the prompt and spend more of
a plan on what was just declined; the message's Resend and Try still work.
The daemon's owner-checked file API is documented in [daemon.md](daemon.md#images);
endpoint setup is in [the operator guide](guides/getting-started.md#image-models).

## Speech

Two tasks, **Dictation** (`speech.transcribe`) and **Read aloud**
(`speech.speak`), with lists of their own (they never follow chat). A model
can do them when it has the capability: `transcribe: true`, or `speak:
{ voices: [{ id, language }], instruct?: true }` (a language tag such as
`en` or `zh`; `instruct` when it reads in a tone each request asks for, as
a Qwen3-TTS CustomVoice model does). A host
reports both in `/host/v1/models` (`kind` `transcribe` or `speak`). On any
other endpoint except a plan, a model whose ID contains `transcribe` or
`whisper` (`namesTranscriber`) is marked `transcribe` when its list is read;
anything else is set by hand (`addModel` or `setCapabilities`).

- `transcribe(ctx, wav, { language?, signal? })` sends a 16 kHz mono WAV
  clip (at most 10 minutes) to `/v1/audio/transcriptions` and gives back
  `{ text, resolution, audioSeconds }`.
- `speak(ctx, text, { voice?, speed?, language?, instruct?, signal? })` asks
  `/v1/audio/speech` for one piece of text with `response_format: "pcm"`
  and gives back `{ audio, resolution, voice }`: a stream of raw PCM,
  s16le mono at 24 kHz (`SPEECH_FORMAT`). `instruct`, the tone to read in,
  goes only to a model with `speak.instruct` (a fallback without it reads
  as always); `speaksWithTone(ctx)` says whether the context's Read aloud
  model takes one. Cancelling the stream, or `signal`, cancels the request.
- Both are the only way audio reaches a model, through the router: a
  private or local-only context uses local models only, and a host is
  called through `fetchFor`. The caller records the call
  (`recordCall(…, { audioSeconds })`), never with text.
- **A cloud model hears a voice only when it was picked.** Dictation
  resolves like any task: the thread's own list (a branch inherits it),
  then the column's; a private or local-only context uses local models
  only. A general context with no Dictation list of its own or in its
  column runs local-only (`dictationContext`), so the Private column's
  list answers and a cloud model, a group's cloud copy included, hears
  nothing unpicked. Picking one is the consent; nothing asks again.
  (`thread_choices.voice_cloud`, the old switch, is no longer read.)
- **Fallbacks** go through `callWithFallback`. When a call can't be made
  (the endpoint can't be reached or doesn't answer in time, a host answers
  one of its away codes, or another endpoint answers 5xx or 429), the
  endpoint is marked down and the next model in the list answers, within
  one kind. A host's `model_unavailable` (its speech server is off) marks
  only that model, so the host's chat models keep answering. A refusal (4xx) is passed on plainly. When a list is set but
  nothing in it can answer, `Offline`; with no list, `NoModel`. Neither is
  ever a crash. For Read aloud, the fallback covers the call up to its
  first bytes; a model that fails later ends that piece of audio.
- **Voice and speed** are per-copy settings (Sampling): `voices`, a voice
  per language tag, and `speed` (0.25 to 4). Yours for one language leaves
  the shared one for another; `sources.voices` reads `yours` once any
  language is yours. Without a setting, the model's first voice
  for the language is used, else its first voice.
- `speechModel(task, ctx)` says without calling anything whether a task can
  be used: its model's label and kind, or a reason (`none`,
  `down`) and a plain sentence.

Audio is held in memory and passed straight through: no file, no log. Call
records hold the model and `audioSeconds`.

## The libraries

**Text models** (`textLibrary`, `core/src/models/library.ts`): one entry per
model, holding its copies on every endpoint, the groups they're in, and
whether the user starred it (`star`, per user, starred first).

- A copy shows its raw name: the file under a host's models folder, or the
  endpoint's model ID; search matches raw names too. Filters: kind,
  endpoint, capability (tools, vision, embeddings, images), groups only;
  paged.
- **What counts as the same model:** base name, size and finetune, from a
  host's GGUF metadata, the hub's model card, or the model ID. Only a card's
  `quantized` relation joins a copy to its base; a finetune, merge or
  adapter is an entry of its own linked to its base, the model its file's
  `base_model.*` names when it names one. A copy whose file records no
  finetune but whose name has words its model's name doesn't (versions,
  `instruct`, `chat` and the like aside; `base` counts, so a base model
  isn't filed under its instruct model) is kept apart, flagged for a check,
  and never suggested for its base's group. Weak group suggestions match on
  this identity.
- **Not this model** (`notThisModel`) moves a copy to an entry of its own;
  an administrator decides for a shared endpoint, the owner for a personal
  one.

**Image models** (`imageLibrary`, `recipe`): a host's recipes (with
proposals and missing parts) and parts by role, as the host reports them.
Confirm, ignore, download missing parts (with the hub token for the hub
they come from), change (swap a part within its role
and slot, LoRAs, defaults, the starter's defaults again, rename, or `useFor`), copy or delete; the host keeps every part
another recipe uses. **Starter recipes** (`starters`, `installStarter`):
the host's own, from `GET /host/v1/starters`, each part marked `present`,
with its `family`, `does` and, for a variant, `variantOf` and `variant`;
making one posts `…/starters/<id>/install` with the hub token when a part
is missing, and the host downloads those and confirms the recipe. A shared
host needs an administrator. **Text starters** (`textStarters`,
`downloadTextStarter`): the chat, embedding, reranker, voice and dictation starters
from `GET /host/v1/text-starters`, each with its `state` and where it
`fits`; downloading one posts
`…/text-starters/<id>/download` with the Hugging Face token, the same
administrator rule applying. Only confirmed recipes become offerings (`recipe/<id>`,
with `image`, `edit`, `upscale`, `video`, `animate`, `motion` or `videoEdit` (`edit_video`) as the recipe does),
so a proposal never resolves; a recipe that does none of these isn't one; a recipe deleted here
leaves a tombstone. The tag is `fast`, `quality` or `both`, stored as an
optional field in the host's `recipes.json`; absent reads as both. The daemon
recipe action `{ do: "change", change: { op: "useFor", useFor } }` forwards
it to the host's PATCH, then refreshes discovery. Offerings cache it in their
existing `found` JSON; there is no database migration. Image models exposes
it as **Use for**, saved at once per host, and a fact in the recipe row.
Cloud model rows in Image models expose Generate and Edit checkboxes and
Use for (Fast | Quality | Both); the Cloud group's "Other cloud models" lists
a keyed endpoint's other models with Generate and Edit. They save through `PATCH …/offerings/:id` to hand JSON, and only the endpoint's
owner or a shared endpoint's administrator can change them.

## Downloads, hub tokens and deleting

All through a paired host's management API (host/API.md); a shared host
needs an administrator.

- `hubFiles` lists a repository's files (present, fitting the free space);
  `startDownload`, `downloads` and `cancelDownload` start, follow and
  cancel. A download is checked as the host would before it's sent: a
  source of `huggingface`, `modelscope`, `civitai` or `url`, a repository and files, or
  a link that is https, at most 1024 characters, with no user name or
  password. A download that finished since the last look is read as an
  offering at once, and the group suggestions pick it up.
- `startUpload` and `uploadPiece` pass an upload from the user's computer
  to the host (host/API.md, "Uploads"): the name and size, then each piece
  of at most 64 MiB as the bytes that came, held in memory for that request
  only. The host's answer, refusals included, goes back as it said it. A
  finished upload becomes an offering like a download.
- **Hub tokens** for Hugging Face, ModelScope and Civitai: a user's own in `user.db`,
  or one an administrator shares in `self.db` (`hub_tokens`). The API shows
  only the last four characters (`hubTokens`). A token goes to the host in
  `X-Hub-Token` with each request that needs it, the user's own before the
  shared one, and never into a response, a log or a call record. A starter
  or a recipe's missing parts from Civitai and another hub send Civitai's
  apart, in `X-Civitai-Token`.
- `deleteCopy` first says where a copy is used; confirmed, it deletes only
  files in the host's download record (anything else, such as a shared
  models folder, is refused) and leaves a tombstone, so lists skip it. A
  split GGUF is offered as its first shard, and every shard goes; if the
  host refuses one (say, in use), it stops there, the copy still leaves
  every list, and `left` names the files still there with the reason.

## Host management

`manageHost` passes on the host's own management calls (loading,
unloading, pinning and reloading models, GPU settings and placements,
the System RAM allowance, scanning, usage) as the host defines them; other paths are refused, and a
shared host needs an administrator. Serving settings go only through
`setServingSettings`, which reads the model again after saving.

**Serving** (the Serving tab): `servingSettings`, `setServingSettings` and
`reloadModel` read and save one host model's placement and serving settings
and apply them now. The host
refuses a placement that can't work after accounting for other programs,
kept-free VRAM and its System RAM allowance, with its reason; `ramBytes`
says what a model too big for its GPUs would keep in system RAM, and
`layerTableBytes` what its `layerTable` setting keeps there (a per-layer
embedding table and the input embeddings). A refused reload keeps the serving
instance; a failed replacement load reverts the saved settings and attempts
to restore the previous instance, reporting the original load error even
if restoration fails. The context a host
serves a model with is the offering's context window, over one set by hand
or discovered; compaction and group fitting plan by it.

**Stretch and recommended settings.** A text model's settings may carry
`stretch` (YaRN: factor and original context), which raises its context
limit to the trained length times the factor; the host passes the flags to
llama.cpp or vLLM (host/API.md). `servingSettings` also returns the maximum
context, the trained length, the host's KV estimate and `recommended`, what
the model's card says. `lookupRecommended(actor, offeringId, repo?)` asks the
host to read the card again through its fetch service, from the repository
the model came from or `repo` (owner/name, modelscope:owner/name or a
link); the user's hub token goes along, marked with the hub it is for. A
stretch above the card's factor is saved only with `{ anyway: true }` (Save
anyway). Lookups and changes need the host's administrator (shared) or
owner.

**Companion files.** A GGUF chat model's serving settings carry the
projector it loads, the one its name matches, every projector on the host
and the repository it was downloaded from (host/API.md). The drawer's
**Projector** picks any of them (`mmproj`), for a fine-tune whose name
doesn't match its base's projector. A model downloaded before the picker
ticked companions can fetch its missing projector or MTP file from its
repository with **Missing files**: the file lands beside the model, and the
host finds it at the next load.

**LoRAs.** A GGUF LoRA adapter in the models folder is never a model of its
own; a llama.cpp chat model's serving settings list those made for its
architecture (`adapters`), and its `loras` setting loads some with it, each
with a strength 0 to 2. A chat request's `loras` sets other strengths for
that request (host/API.md). PEFT safetensors adapters and vLLM aren't
supported.

**Downloading when asked** (extension/src/downloads-tool.ts):
`model_files { host?, source?, repo }` lists what a repository offers as
the host sees it (sizes, present, fits, and which files are a vision
projector or MTP file), and `download_model { host?, source?, repo, files,
companions? }` starts downloads after the permission card asks, whatever
the thread's mode. Named files get every shard of a split GGUF and, with a
GGUF model, its projector and closest MTP file, as the Download text model
page ticks them. With no host named and more than one, the tool answers
with a request for the agent to clarify which host to use. `lyricad`
registers both only when `downloadHosts` lists a host the user can manage, and never in a private or
local-only thread or a subagent: the repository's name leaves the host.

**The `models` tool** (extension/src/models-tool.ts). `offering` is
optional: left out, it is the model the thread talks to now (the session's
model, else the router's first pick for chat).

- `lookup { offering?, repo? }` returns a host model's recommended settings
  and the KV estimate as numbers.
- `propose { offering?, contextLength, stretch?, originalContext? }` on the
  thread's own model, unstretched, at or under the context it is served
  with, sets the thread's own limit with no card (`setContextLimit`, below),
  or clears it at the full window.
- Otherwise `propose` changes the copy for every thread. It refuses a
  length over the model's maximum, then shows a card ("Serve Qwen3.8-27B
  on Blackwell with 1,010,000 tokens of context for every thread? It
  reloads, and its KV cache grows to 17 GB.", with "Qwen documents 4." when the factor is above
  the card's). An LM Studio model's card says "It reloads now, and replies
  in progress on it stop.", since LM Studio can't wait for it to be idle.
  On Allow it saves a host model's settings and reloads it if
  it is idle, or loads an LM Studio model again with the new context
  (`loadLocalContext`), and clears the thread's limit. The host's fit check
  runs on save, and LM Studio's on load. A refusal comes back as the result,
  with nothing changed.
- Custom ComfyUI workflows (host/API.md, "Custom workflows") on the hosts
  `workflowHosts` lists: `workflows` lists them across those hosts;
  `read_workflow { host, workflow }` gives each node's settings (a link
  reads "<- node 6", a choice lists its options) and the last ten
  revisions; `edit_workflow { host, workflow, changes: [{ node, input,
  value }] }` sets up to 50 settings a node already has (never a link, so
  no node is added or rewired) and saves through the host's checks as a
  new revision marked `by: "lyrica"`; `restore_workflow { host, workflow,
  revision }` brings one back. No card: the user asked, and every
  revision can be restored.
- lyricad registers the tool only when `hostCopies`, `localCopies` or
  `workflowHosts` lists something: chat models on hosts, LM Studio models,
  or hosts with recipes, on endpoints the user can manage (a shared one
  only as an administrator). A local server that
  isn't LM Studio adds nothing, so the tool's definition costs those
  threads no tokens. It is never in a private or
  local-only thread, since a lookup is an outside call, and never in a
  subagent.
- After a change, the thread reopens with the new window at the end of its
  turn, and a `settings` event tells the user's tabs (live sync), so the
  Models page reads the copy again.

**A thread's context limit.** `setContextLimit(userId, threadId, tokens |
null)` saves the most context a thread plans for (`thread_choices.context`,
user.db step 13). `callContext` returns it as `contextLimit`, and
`inheritContext` gives it to child threads and branches. The thread's model
runtime gives each model the smaller of its window and the limit, so
compaction, the context meter and the reply cap follow it. The window is
read again before every request, so a copy's new window (set by hand, or
served after a load) reaches an open thread at once, even mid-turn.

**LM Studio.** On a local endpoint that isn't a host, discovery also asks
LM Studio's own API (`GET /api/v1/models` beside `/v1`). When it answers, a
loaded model's `context_length` becomes its served context, which wins over
one set by hand. A model that isn't loaded keeps the hand-set or default
window, since LM Studio loads it on demand at its own default context.
Its `capabilities.vision` becomes the model's vision, and
`capabilities.reasoning` its thinking, since `/v1/models` says neither:
`allowed_options` low, medium and high are those levels, and "on" (a
thinking switch) is one level, medium. A model without the key doesn't think.
A model of `type` "embedding" is an embedding model, and one with
`capabilities.trained_for_tool_use` true has tools; false isn't a no, since
LM Studio runs tools for any model through its own format.
One whose options leave out "off" is marked `alwaysThinks`, so `thinkingFor`
turns off into `mandatoryThinking`, with a note. LM Studio thinks when a
request doesn't say, so off goes out as `reasoning_effort: "none"`.
`localContext` reads the loaded context and `max_context_length`, the most
`propose` allows. `loadLocalContext(actor, offeringId, tokens)`
unloads the model's instances and loads it with `context_length`. If LM
Studio refuses, it loads the model again as it was and throws LM Studio's
message. It then discovers again. A shared endpoint needs an administrator.

`hostDashboard` (a shared host's only for an administrator) gives a link to the host's dashboard, at the address
it last answered on, and the dashboard keeps its own password away from the
machine.

## Sampling

Each offering can have saved sampling settings (the Sampling tab): temperature, top-p, top-k, min-p,
repeat, presence and frequency penalties, the longest reply, a seed and up
to four stop strings (`core/src/models/settings.ts`). A speech model's
voice per language and speed are kept the same way (see Speech) and are
never sent with a chat request.

- A shared offering's values live in `self.db` and only an administrator
  sets them (`setOfferingSettings(…, "shared")`). A user's own values live in
  their `user.db` (`offering_settings`): for their own offerings, or over a
  shared one's, for them alone.
- `offeringSettings(userId, offeringId)` gives the values that apply to that
  user, each with its source (shared or yours; anything absent is the
  server's default), the sampling the model reports as its own
  (`defaults`: a host model's file, `general.sampling.*` in a GGUF or
  generation_config.json beside safetensors, and OpenRouter's
  `default_parameters`), which its server uses where nothing is set, and the
  context window with its source: what the server serves it with (a host,
  or the context LM Studio has it loaded with), else by hand, else
  discovered, else assumed (`DEFAULT_CONTEXT`, 131,072, which current models
  offer at least). Compaction and group fitting use that context window.
- LM Studio's loaded context, parallel slots, vision and thinking are read again before each turn on
  that model and when its Settings open (`refreshServed`), so a load made in
  LM Studio itself applies from the next request; an unloaded model keeps
  the last context it was loaded with.
- Every request to the offering carries the values that are set, added to
  Pi's request payload; unset values are never sent. The repeat penalty is
  `repeat_penalty` for plain local servers (llama.cpp) and
  `repetition_penalty` for model hosts and cloud endpoints.
- Only what the endpoint's API takes is sent: everything for local servers,
  hosts and OpenRouter; OpenAI's set (temperature, top-p, presence and
  frequency penalties, longest reply, seed, stop) for other cloud endpoints.
  Claude Console takes the longest reply and the stop strings alone, so
  Anthropic's 2026-10-21 version never sees temperature, top-p or top-k.
  `offeringSettings` lists the saved values that aren't sent (`dropped`).
  The longest reply is capped at a quarter of the context window and the
  model's `maxOutput` (`replyCap` in core, the room Pi leaves, which Pi sends
  as `max_tokens` on every request): at most 131,072 tokens on a local
  endpoint or with a `maxOutput`, else 32,768, since a cloud provider may
  refuse a longer ask or check the key's credit against it. A saved
  maximum above the cap is clamped to it.
- Settings follow redirects: a replacement, merge or Reset IDs moves them to
  the new ID (shared values at once, each user's when their lists are
  rewritten); a removed model's go.
- Values are checked (ranges, whole numbers; no stop strings clears them).
  Settings of offerings that no longer exist are pruned nightly.

## The Pi runtime

`modelRuntimeFor(models, ctx)` builds a Pi `ModelRuntime` with exactly the
endpoints `ctx` may use, each a Pi provider named by the endpoint's ID.
Custom endpoints and model hosts use `openai-completions`; Claude Console
uses Pi's `anthropic-messages`; subscription plans use their own providers.

- Pi's built-in providers are removed. `auth.json`, `models.json` and
  environment keys are never read. Custom API keys are set as runtime keys,
  so they are never read as `$ENV` or `!command`. Claude Console's runtime
  has no key material: core adds the saved key only to the native request.
- Before returning, it checks every provider against the allowed endpoints,
  and it seals the runtime, so no extension can add one later.
- Local endpoints are sent `system` rather than `developer`, and `max_tokens`
  rather than `max_completion_tokens`. LM Studio, KoboldCpp and llama-server
  don't all accept the newer fields.
- Compaction uses the thread's chat model: Pi summarises with the session's
  own model. A stored preset may still name a `compaction` list; it's
  accepted and unused, and the pickers don't offer it.
- `openThreadSession` sets Pi's compaction per model: a reserve of 8% of the
  window (1,024 to 16,384 tokens, and at least 5,120 on a window of 20,480 or
  more, since pi-ai keeps 4,096 spare when it sizes a reply and a reply must
  get at least 1,024), so Pi compacts on its own once used plus
  reserve reaches the window, and Lyrica's two lines start 17 and 2 points
  before that edge (at most 75% and 90%); and a kept tail of a quarter of the window (at
  most 20,000). A caller's own compaction settings win.
- Before each turn (`prepareTurn`), a conversation over the turn's model's
  compaction edge compacts before it is sent: Pi checks only after a reply,
  and a reply on a full window has no room left to ask for it. That happens
  after a switch to a model with a smaller window, or when a copy is loaded
  at a smaller context. On a switch it summarises first on the model the
  conversation came from, which holds it whole, when that one costs
  nothing (local or free); otherwise, or failing that, on the new one. A model the conversation has outgrown is passed over for one it
  fits; when none fits, the first takes it compacted.
- `openThreadSession` turns Pi's install telemetry off
  (`enableInstallTelemetry: false`). Pi ties its provider attribution to that setting,
  so no request carries Pi's `HTTP-Referer: https://pi.dev`,
  `X-OpenRouter-Title` or `X-OpenRouter-Categories` headers to OpenRouter.
  It also turns Pi's cache warming off (`cacheWarming: "off"`; Pi 1.6's
  default replays the last request between turns to keep a provider's
  cache warm), so no model call happens outside a turn.

`openThreadSession` hosts one thread with that runtime and its chat model.

## Claude Console API

In **Models → Hosts and endpoints → Add endpoint**, choose **Claude Console**
and enter a workspace API key from [Claude Console](https://platform.claude.com/).
There is no URL or pool to enter: this is a cloud endpoint on
`https://api.anthropic.com/v1`, never available to Private or local-only
threads. It is personal unless an administrator chooses **Shared**. Calls
use the key's workspace billing; Lyrica does not know its credits or balance.
Choose a discovered model in a General thread or its task list, like any
other cloud model. It supports text, tools and image input where offered.

Save verifies the key by reading the native Models API (all pages, no
inference). Errors leave the drawer open; **Edit** replaces or removes the
key, and **Read its models** in the row's menu retries discovery. Caps and
capabilities come from Anthropic's model list. The encrypted endpoint store
holds the key. Only the first-party Models and Messages requests carry it,
never a redirect, another endpoint, Pi's sign-in or Claude Code.
Do not open a database with a saved Claude Console key in an earlier release
that predates this feature: it reads this endpoint kind as Custom.

Pi handles the native Messages stream, tool calls and results, and token
usage. The harness sends the transcript, not Anthropic's beta message threads.
Messages use API version `2026-10-21`: reply caps and stop sequences are
supported; temperature, Top P and Top K are not. Existing Custom endpoints
and **Claude plan** sign-in stay as they are.

What a model takes comes from Pi's own Anthropic catalogue where it lists the
same ID: adaptive thinking, native tool changes and strict tools. A model
with a fixed thinking budget (not adaptive) has it fitted to the request's
final `max_tokens`, after a copy's Maximum reply length, so 1,024 tokens stay
for the answer; Anthropic takes no budget under 1,024. A reply cap under
2,048 tokens therefore sends no thinking, and a model whose own cap is that
small offers none. Anthropic's own retry guidance travels
with a refusal, so a spend limit is not retried as a rate limit. A stored key
that is not a workspace key is refused before any request goes out.

## Subscription plans

A user can add a **ChatGPT plan**, a **Codex plan** (the same ChatGPT plan,
signed in the way the Codex CLI signs in), a **Grok plan** (SuperGrok or X
Premium) or a **Claude plan** instead of an API key, so general threads
answer from their plan's included usage. OpenAI and xAI permit other apps to
use their sign-in; Anthropic doesn't, so a Claude plan runs the unmodified
Claude Code with its own sign-in ("Claude on the user's plan", below). Gemini
plans aren't offered (docs/briefs/subscription-logins.md). Code:
`extension/src/plans.ts`, and `addPlan` and its neighbours in
`core/src/models/`.

- **An endpoint of `api: "chatgpt"`, `"codex"`, `"grok"` or `"claude"`** (`isPlan`): always cloud,
  always the user's own (no shared plans), base URL from `PLAN_URLS`
  (`https://api.openai.com/v1`, `https://chatgpt.com/backend-api`,
  `https://api.x.ai/v1`). Its sign-in (Pi's
  credential: `access`, `refresh`, `expires`, for ChatGPT `clientId`
  and `scopes`, for Codex `accountId`) is kept as JSON in the endpoint's `api_key` column in their
  `user.db`, read through `planCredential` for calls and `planAccount` for
  an explicit account label; `Endpoint.apiKey` is never set for a plan, and it has no URL or key to edit. It merges only with a
  plan of the same kind. No schema change: after a rollback, an older release
  sends the stored JSON (refresh token included) as its bearer key to the
  provider that issued it, whose refusal marks the endpoint down (a Codex
  plan reads there as a plain cloud endpoint at `chatgpt.com`, also OpenAI's).
- **Signing in** (`startPlanSignIn`, `POST …/plans/sign-in`), with Pi's own
  flows and the agent name "Lyrica":
  - **ChatGPT:** Sign in with ChatGPT, with this installation's ID
    (`installationId`, in `self.db`). Pi listens on `127.0.0.1:1455` for
    OpenAI's redirect, which only a browser on the server reaches, so the
    person pastes the address their browser was sent to; Pi checks its
    state and exchanges the code.
  - **Codex:** the Codex CLI's own login (Pi's `openai-codex` provider,
    which Pi labels legacy): the same paste, with OpenAI's redirect to
    `http://localhost:1455/auth/callback` and the Codex CLI's client ID.
    Lyrica picks its browser login, the Codex CLI's default; its device
    code works only once the user turns it on in ChatGPT's settings. It
    serves an account or install that Sign in with ChatGPT doesn't accept.
  - **Grok:** xAI's device code: the person opens xAI's page, enters the
    code shown if asked, and approves; Finish waits for xAI to confirm.
  A new plan's name is checked (letters, digits and `-`) before the
  sign-in starts, so a bad name never costs a sign-in.
  A sign-in under way is held in `lyricad`'s memory for 10 minutes, one per
  user, and belongs to the user who started it. When it ends (finished,
  cancelled, started again or timed out) the listener on port 1455 is
  closed, since ChatGPT allows one sign-in at a time on a server. Neither the address nor
  any token is logged. A provider's HTTP refusal reaches the interface as
  one fixed line naming the provider and its status (`planError`), never
  the provider's own text, which may echo what it was sent.
- **Calls.** In the runtime a plan is Pi's `openai`, `openai-codex` or `xai` provider
  (Responses API; Codex's at `chatgpt.com/backend-api/codex`, with the
  account ID from its token) under the endpoint's ID, offering only its listed models
  and signing in only with the plan. Under that ID Pi no longer sees a
  Sign in with ChatGPT token, so a ChatGPT plan's models carry compat that
  keeps out what the sign-in refuses (OpenAI's
  `subscription_sharing_unsupported_capability`): the thinking level goes
  in `reasoning.effort`, never a `configuration_update` input item, and
  there is no `max_output_tokens` or prompt cache retention. The runtime's credential store
  (`PlanCredentials`) reads the sign-in from `user.db` and writes Pi's
  refresh back, one refresh at a time per plan across the process. A
  refresh the provider refuses (400 or 401) signs the plan out:
  `signedOut`, which the router skips ("is signed out") until **Sign in
  again**; a refresh that fails any other way changes nothing. Either
  reaches the thread as `planError`'s fixed line.
- **Models** come from Pi's catalogue for that provider (`planCatalog`,
  given to core with `setPlanCatalog`), not `/v1/models`, with their
  context windows, vision and thinking; a ChatGPT plan adds ChatGPT Images
  (a Codex plan doesn't: ChatGPT Images needs a ChatGPT plan).
  A context window set by hand on a plan model replaces the catalogue's
  from its next request (some plans allow more than they list, at a
  higher rate).
- A plan is up while signed in; nothing is probed. When any reply on it
  (a thread's, a subagent's, a job's) ends on its usage limit
  (`isPlanLimit`, heard in `planProvider`: only OpenAI's codes
  `usage_limit_reached` and `subscription_sharing_…usage_limit_exceeded`, or
  a usage-limit line of the provider's own on a 429 or a stream's error,
  such as OpenAI's "The ChatGPT user has reached their Subscription
  Sharing usage limit" at the message's start, which is all that's left of a
  stream's `error` event once the OpenAI SDK drops its code; never a
  refusal with another status that mentions one, since its body can echo
  what it was sent), Lyrica notes when it resets
  (`reportPlanLimit`, with `planLimitReset` reading OpenAI's `resets_at`,
  from the refusal or, for Codex's stream events, the raw event; else a
  guess: an hour, doubled each time the plan is still limited when the
  guess runs out, up to six), and the Models page shows "Limit reached until" with the
  reset time. The router still picks the plan for every task, so nothing
  falls back (the owner's call: a model set to a plan is set so for a
  reason). While a plan is limited, a turn that would run on it sends
  nothing (`prepareTurn` throws `PlanWaiting` before any request or call
  record): the thread holds what came (messages, a wake from a job, a child
  or a wake-up) and runs one turn with it a minute after the reset, saying
  once that it waits. A child's parent hears once that it waits for the
  plan and when it resets, rather than that it stopped with an error.
  A subagent's or background job's call fails until the reset,
  and the job runs again when it next would; sleep waits and runs again
  at the reset. The user can fall back instead, until the reset, from the
  thread's card or the notification (`POST …/endpoints/:id/fall-back`,
  docs/contracts.md), or clear a limit that isn't true with **Clear limit**
  in the plan's ⋯ on the Models page (`POST …/endpoints/:id/clear-limit`):
  the waiting turns and sleep carry on at once on the plan, and a later
  refusal is heard afresh. A limit is kept in memory only, so restarting
  lyricad clears it too. Pi doesn't retry the reply, the person gets one
  notice a turn saying when it resets, and the turn carries on by itself
  a minute after the reset (`PLAN_LIMIT_RESUME`, a wake-up outside the
  limits for agent-set wake-ups, one per thread: a later cut-off moves it). Only that timer
  resumes it; another call succeeding doesn't.
- **Sign out** (`POST …/endpoints/:id/sign-out`) clears any plan's sign-in
  and leaves it, signed out, with its models, until **Sign in again**.
- Removing a plan deletes its sign-in; Lyrica stays connected in the
  provider's account settings until it is disconnected there.

### Claude on the user's plan

A Claude plan endpoint (`api: "claude"`, base URL `https://api.anthropic.com`)
answers through Claude Code itself, so the person's Claude subscription
can serve the agent's chats without `lyricad` ever holding the credential. Code:
`extension/src/claude-plan/`, a fork of
[pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) 0.13.2
(MIT; its licence is beside it), and `claudePlanProvider` in `plans.ts`.
The brief is docs/briefs/claude-plan-model.md.

- **Claude Code only answers.** Each request runs Claude Code through the
  Agent SDK (`@anthropic-ai/claude-agent-sdk` 0.3.321, pinned with the
  Claude Code it bundles) with none of its own tools (`tools: []`),
  `strictMcpConfig`, no setting sources, no auto memory, no CLAUDE.md or
  AGENTS.md, and the `claude_code` system prompt preset with Lyrica's prompt
  appended. The harness exposes tools through an in-process MCP server; a
  tool call ends the Pi request like any model's, Pi runs it in the sandbox
  under the thread's mode and approval cards, and the next request hands
  the result to the query waiting for it.
- **The user's own folders.** Claude Code runs as a child of lyricad, in no
  sandbox, with `claude-plan/` in the user's encrypted home workspace
  (`Workspace.claudePlanDirs`), which no thread's sandbox mounts:
  `config` is its `CLAUDE_CONFIG_DIR` and `HOME` (its sign-in and session
  transcripts), `sessions` the pointers from each thread's session to
  Claude Code's, `work` the empty folder every thread runs in (so threads
  share a prefix), and `tmp` its `TMPDIR`. Its environment passes only
  `PATH`, the locale, the zone, proxy settings and CA files from lyricad's
  (`ccChildEnv`): no Anthropic key, base URL or token. While the home isn't
  mounted the model answers "Claude isn't available while the home
  workspace is locked." Nothing is logged: the fork's debug log, diag log,
  cache trace and stream recorder were removed, and its notices
  (`onClaudePlanNotice`, into lyricad's log) carry no message text.
- **Keeping the cache.** A thread's Pi session has a stable ID
  (`threadSessionId`), so each request resumes Claude Code's own session of
  it while Pi's history has only grown, and imports the history into a
  fresh one when it changed (a compaction, a move in the tree, a model
  switch, a change to Lyrica's prompt). Cached reads show in the Tokens popover as
  any model's do. Forgetting a thread deletes its pointer and Claude Code's
  transcript (`forgetClaudePlanThreads`); a memory wipe empties
  `claude-plan/sessions` and Claude Code's `projects`, keeping the sign-in.
- **Signing in** (`POST …/plans/sign-in` with `plan: "claude"`) runs
  `claude auth login --claudeai` in the user's folders. Claude Code prints
  claude.ai's address, which the interface opens, and reads the code that
  page shows from its standard input: `POST …/plans/sign-in/:id` with
  `code` writes it there, and once Claude Code exits and
  `claude auth status` says it is signed in, the endpoint is made. The
  endpoint's `api_key` holds only `{"claude": true, "email": …}`
  (`ClaudeSignedIn`); the credential stays in Claude Code's own file,
  which lyricad never reads. A refused code is Claude Code's own first line,
  with anything shaped like a token or code left out. **Sign out** and
  removing the plan run `claude auth logout` there too. A settings file
  carries a Claude plan signed out. `GET …/plans/claude` says whether Claude
  Code runs on this server (`installed`); a plan where it doesn't shows
  `notInstalled`.
- **A cloud model.** A private thread, or one local-only along its chain,
  never gets it (`isRestricted`), as with every cloud endpoint.
- **The program.** The Agent SDK's bundled Claude Code, from lyricad's
  `node_modules`, unless `LYRICA_CLAUDE_CODE` names another: the NixOS
  module sets it to `claudeCodePackage` (nixpkgs' `claude-code`), since the
  bundled copy is linked for other Linux systems, and leaves the bundled
  copy out of its package. The sandboxes have no `claude`.
- **Models** are the Claude models Pi's catalogue lists for Anthropic
  (`claudePlanModels`). A delegate step that names Claude in words
  ("Claude", "Claude Opus", "Sonnet"; `meansClaude`) runs on this plan's
  model of that name where the thread has the plan (`claudePlanModel`,
  docs/delegation.md).
- **Usage limit.** A reply that ends on the plan's limit ("Usage limit
  reached on the Claude plan", with `resets_at` when Claude Code said)
  waits for the reset as any plan's does.
- **Plain prompt** (`PATCH …/endpoints/:id` with `plainPrompt`, a setting in
  `user.db`, `claude.plain:<endpoint>`): Claude Code gets its own system
  prompt and none of Lyrica's. The provider drops the Lyrica system prompt,
  the top extension sends no top, and `lyrica-turn` carries only the time,
  so there is no persona, pinned messages, recall or recent work. The tools
  still work through their MCP descriptions, and the agent can still call
  `recall`.

## OpenRouter sign-in

Add endpoint's Kind **OpenRouter** gets the user an OpenRouter API key
without copying one by hand. Code: `extension/src/openrouter.ts`. It is
OpenRouter's PKCE flow in its headless mode, so it needs no callback address
and no registration: `startOpenRouterSignIn` makes a verifier and sends its
S256 challenge to `openrouter.ai/auth`; the person approves there and pastes
the one-time code the page shows; `finish` posts the code and verifier to
`https://openrouter.ai/api/v1/auth/keys`, which returns an ordinary key that
belongs to them. The route (`POST …/openrouter/sign-in`, then
`…/:signInId`) stores that key on a plain cloud endpoint at
`https://openrouter.ai/api/v1` (`api: "openai-compatible"`), exactly as if it had been
typed, so nothing else differs from the plain-endpoint flow: no refresh, no
signed-out state, no schema change. A sign-in under way is held in
`lyricad`'s memory for 10 minutes, one per user. OpenRouter's refusal reaches
the interface as one fixed line with its status, never its text. The user caps
what the key can spend on OpenRouter's own site; Lyrica sets no limit.

## Local servers

For native tool calling, start KoboldCpp with `--jinja --jinja_tools` and
llama-server with `--jinja`. Without them, KoboldCpp picks tools in extra
grammar-constrained passes and llama-server falls back to a generic format.
LM Studio uses a model's own tool format when its template has one. None of
the three reports the context window through `/v1/models` except
llama-server; LM Studio reports a loaded model's on its own API. Where none
does, a window is assumed (131,072); enter the right one with
`endpoints model … --context`.

**A local model is shared** (`extension/src/model-share.ts`). A local
server or host serves its requests from one context cache (LM Studio's is
unified), so threads that each fit can overflow it together. Every request
to a local model, from any thread, subagent or project chat in the daemon,
first takes a share of that model, keyed by the endpoint's address and the
model: its estimated transcript plus its reply cap (at most 32,768, the
reply a request usually gives, so a 131,072 cap doesn't halve how much runs
at once), against the window the
model is served with. It waits while the running requests plus its own
wouldn't fit, or while the model already serves as many requests as the
server says it has slots for (LM Studio's `parallel`, read with the loaded
context; llama-server's slots from `/props`; or a model host's `parallel`
from its model list; all into the offering's `parallel`). A server that
reports no slots has no limit but the cache. A model host picks a chat
model's slots by its context unless set by hand, with one shared cache
(host/API.md, "Placement and serving settings"). A request alone always
runs, and requests start in the order they asked. With fewer slots than
busy threads, the server keeps only a few prompts cached, so after each
call a thread's slot stays kept for it for 15 s: its next call (once its
tools have run) finds its prompt still cached instead of reading its whole
context again at prefill speed. The keep ends early when that call comes,
and no slot is kept while a waiting request has already waited 2 minutes,
so threads switch per burst of calls and nobody waits for ever. A llama.cpp
server is also told which slot each request uses (`id_slot`): the thread's
own when it is free, else one no thread has used, else the free one used
longest ago, never one kept for another thread. Left to choose, llama.cpp
gives an idle slot to any prompt that starts the same as a tenth of it, and
every thread's prompt starts with the same persona, so a thread with a short
prompt took the slot of a project chat with a long one, which then read its
whole context again. Another daemon sharing the same host isn't seen, so its
requests may wait for a slot one of this daemon's took. A wait the turn aborts
ends as an aborted reply. LM Studio's "Context size has been exceeded" is
marked as an overflow, so Pi compacts and retries instead of failing. Image
jobs on a host take turns with its chat models in the host's own queue for
GPU memory, which counts each chat model's whole cache.

## Child threads

`childContext(parent, childThreadId, { tier } | { model })` gives a child
thread, such as a subagent's, its `CallContext`:
- the parent's local-only switch, preset, thinking level and model choices;
- as its chat list, the parent's `subagent.cheap` or `subagent.strong`
  list, or a named model or group the parent's context allows.

`inheritContext(parent, childThreadId)` gives a branch the same, chat list
included: a branch talks with the model its parent does.

A private or local-only parent can only give its child a local model. A
refusal throws before anything is written. `delegate` itself belongs to the
Delegation thread ([delegation.md](delegation.md)).

Finished downloads use the same History preview and Show all page: active
work stays in Queue, while the 20 latest finished entries sit under History.
The history page searches and pages on lyricad, keeping group actions.
Clear finished clears the full history, including entries outside the preview.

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

API keys are typed at a hidden prompt. `add` and `probe` re-read the
endpoint's model list and print any address warning. `lyrica dev --private` or `--local-only` starts a bench
thread with local-only enforced, and prints the model and endpoint chosen for
each task.
