# Brief: OpenAI endpoint on a model host

**Status:** built in one PR (host and Lyrica's facts line together), on
branch `claude/project-thread-4eu9j8`; PR review and UI review to verify.
The operator approved the mockup and the name "API access".

**Thread:** "Expose an OpenAI endpoint from the model host". **Branch:** one
`claude/*` branch per PR.

**Read first:** host/PAIRING.md; host/API.md, "OpenAI-compatible: `/v1`",
"Priority" and the pin call; host/src/server.ts (`access`, `route`);
host/src/scheduler.ts (`pinned`, `plan`); DESIGN.md, "Models and endpoints";
docs/ux.md, "Model host dashboard".

## Why

The operator wants to use a model on their own model host from other
programs (an editor, a script, another agent) through the usual OpenAI
API, with a key, and without that model being unloaded whenever Lyrica
needs the room. Today `/v1` answers only a paired Lyrica server, by its
client certificate, and every model can be evicted except a pinned one.

Principle 1 (the operator's own use, this month) and principle 2 (one
operator, simple boundaries): the endpoint is one switch, one model and one
key, on the networks the host already serves.

## Threat model

What the endpoint must hold against, in order:

1. **Someone on the network without the key.** They reach the port (LAN or
   tailnet) and get nothing: no model list, no prompts, no dashboard, no
   management call. Wrong keys are rate-limited.
2. **Someone with the key (a leaked key, or a tool the operator gave it
   to, possibly a cloud service).** They can use the one model, and
   nothing else: no other model, no `/host/v1`, no `/dashboard`, no
   pairing, no llama.cpp extras such as slot save and restore. Above all,
   they learn nothing about what Lyrica's users sent the same model: not
   through cached-token counts, not through timing (see "Prompt cache").
   This is the boundary that keeps private memory from reaching whoever
   holds the key.
3. **The host as a proxy (SSRF).** vLLM fetches `image_url`,
   `video_url` and `audio_url` http(s) addresses in `messages` itself. A key
   holder must not be able to make the host fetch anything: not the LAN,
   the tailnet, the Docker networks (host-api, the other containers) or the
   internet. Only `data:` URLs pass (part 3).
4. **A web page in the operator's browser.** No CORS headers, and the key
   is a header, so a page can't call the endpoint.
5. **The endpoint crowding Lyrica out.** The pinned model takes its memory
   for good (that is what the operator asked for), and endpoint requests
   never take more than their share of the model's slots.

Accepted, not closed: **load and timing metadata.** The endpoint shares
slots and GPUs with Lyrica, so a key holder can see when Lyrica is busy and
roughly how much (queueing, `busy` answers, time to the first token). That
leaks no content. No later change should assume it is closed.

Out of bounds: the operator themselves. Users are protected from each
other, not from the operator; the key is an operator credential and the UI
says so.

## What

### 1. Reach

- A third listener in host-api, TLS on container port 7444, **opened only
  while the endpoint is on and closed when it is turned off**. It never asks
  for a client certificate and serves only the endpoint's routes (part 3).
  Off means nothing listens.
- **LAN:** compose.lan.yaml publishes `${LAN_BIND}:7237:7444`, on the LAN
  address only, as 7236 is. Never on every interface, never on the public
  internet.
- **Tailnet:** the tailscale service's serve.json adds a handler for
  `/v1/` on 443 that proxies to `https+insecure://host-api:7444`, so clients
  on the tailnet reach `https://<host>.<tailnet>.ts.net/v1` with Tailscale's
  real certificate and nothing to install. No Funnel, ever. Port 443's other
  paths keep serving the dashboard as today. Both serve files get the
  handler, `serve.json` and `serve-ssh.json`. The handler is there even
  while the endpoint is off; the tailnet then gets a 502 from serve.
  Serve matches the longest path prefix, so a path that misses `/v1/`
  (`/v1`, another case, `/x/../v1/`) reaches 7443, which refuses `/v1` to
  anything but a paired client (server.ts, `route`). The 7444 listener
  checks the key and its route allowlist itself and never relies on serve's
  routing; 7443 never learns to serve the endpoint.
- **The LAN certificate.** The host's identity certificate names no
  address, so a client can't verify it. The endpoint gets its own key and
  self-signed certificate (`endpoint.key`, `endpoint.crt` in the data
  folder, mode 0600), naming the LAN address (an IP SAN, which
  `makeIdentity` gains) and the host's names. The dashboard offers it as a
  download with its SHA-256 fingerprint, and the guide shows how each
  common client trusts it (`curl --cacert`, `SSL_CERT_FILE` for Python's
  OpenAI SDK, `NODE_EXTRA_CA_CERTS`). The build verifies that Python 3.13
  (its strict X.509 checks), Node and curl accept it, adding the extensions
  they need (basic constraints, key usage, subject key identifier). A
  changed LAN address (DHCP, host/lan.sh) remakes it, and the dashboard
  shows the new fingerprint.
- Lyrica's pairing, port 7236 and its mutual TLS are untouched.

### 2. The key

- **The host makes it.** 32 random bytes, base64url, with a `lyh-` prefix so
  secret scanners can spot it. It is shown once, with Copy, when the
  operator turns the endpoint on or presses Regenerate. Only its SHA-256 is
  kept, in state.json. The operator can't type their own: a typed key is
  usually weak, and the endpoint faces the network.
- Sent as `Authorization: Bearer <key>`, which every OpenAI client does.
  Compared in constant time against the hash.
- **Wrong keys are limited:** the key is checked first, so a right key
  always works. A wrong one counts against its address: 10 in 15 minutes
  from one address, or 40 in all, and further wrong keys get `too_many`
  (429) until the window passes, without being checked. That way nobody on
  the LAN can lock the operator out. The address is the socket's, never
  `X-Forwarded-For` (Tailscale serve adds that header, and anyone can forge
  it on the LAN). On the tailnet every client shares the tailscale
  container's address, so it shares one limit. With a 256-bit key the
  limit is hygiene, not the defence.
- Regenerate ends the old key at once. Turning the endpoint off forgets the
  hash; turning it on again makes a new key.
- The key and the Authorization header are never logged, never sent on to a
  model server, and never shown to Lyrica.

### 3. What the endpoint serves

Only these routes, on the endpoint's listener only:

- `GET /v1/models`: the one model, `{ "object": "list", "data": [{ "id",
  "object": "model", "created": 0, "owned_by": "lyrica-host" }] }`.
- `POST /v1/chat/completions` when the model is a chat model.
- `POST /v1/embeddings` when it is an embedding model.

Everything else is 404, including `/v1/completions` (the host never sends a
chat model a raw prompt), the audio routes, `/host/v1/*`, `/dashboard/*`,
`/pair/v1` and the dashboard's files. A request naming any other model is
404 `model_not_found`.

The body is rebuilt, not passed through as Lyrica's is:

- **Fields are allowlisted.** Chat: `model`, `messages`, `stream`,
  `stream_options`, `max_tokens`, `max_completion_tokens`, `temperature`,
  `top_p`, `top_k`, `min_p`, `presence_penalty`, `frequency_penalty`,
  `repetition_penalty`, `stop`, `seed`, `tools`, `tool_choice`,
  `parallel_tool_calls`, `response_format`, `logprobs`, `top_logprobs`,
  `reasoning_effort` (mapped as Lyrica's is), `n` (1 only; more is refused
  with `invalid`, not dropped).
- **Media must be inline.** Every content part of `messages` is checked:
  an `image_url`, `video_url`, `audio_url` or `input_audio` whose URL isn't
  a `data:` URL is refused with `invalid`, for every server. At most 256
  messages and 16 media parts a request. Embeddings:
  `model`, `input`, `encoding_format`, `dimensions`. Anything else is
  dropped, which removes llama.cpp's `id_slot`, `cache_prompt`,
  `n_cache_reuse`, `lora` and `chat_template_kwargs`, and vLLM's
  `cache_salt` and `kv_transfer_params`.
- **Headers are dropped** except `content-type`: no `Authorization`, no
  `Cookie`, no `X-Lyrica-Priority`, no `X-Lyrica-Job`.
- The body limit stays 64 MiB (vision models take images in `messages`).

Answers pass back unchanged, streaming included, except while the cache
isn't shared (part 4): then the host drops llama.cpp's `timings` whole
(`prompt_n`, `prompt_ms`, `cache_n` and the draft counts would show a
reused prefix or what a shared draft cache holds) and passes back only the
standard `usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`),
with any cached-token count at 0, rather than trusting the server.

### 4. Prompt cache

A model server reuses a cached prompt prefix across requests: llama.cpp
through `cache_prompt` (default on) and its RAM prompt cache
(`--cache-ram`), vLLM through automatic prefix caching. If an endpoint
request could reuse what a Lyrica chat left there, the key holder could
learn Lyrica's prompts, which hold private memory, a token at a time: from
`timings.cache_n` or `usage.prompt_tokens_details.cached_tokens`, or from
how fast the first token comes (vLLM's advisory GHSA-4qjh-9fv9-r85r,
CVE-2025-46570; InputSnatch, arXiv 2411.18191).

So, by default, endpoint requests never reuse a cache Lyrica fills. The
operator chose (in the thread, 2026-12-06) to have a switch that lets them,
off by default: **Share prompt cache** in the endpoint section. While it is
on, the host leaves the cache fields as llama.cpp and vLLM default them
(no `cache_prompt: false`, no salt), cached-token counts pass back as the
server reports them, and an SGLang model can be chosen. Turning it on asks
first (part 7). While it is off:

- **llama.cpp:** the host sets `cache_prompt: false` on every endpoint
  request. The server's README defines it as "Re-use KV cache from a
  previous request if possible", default true.
- **vLLM:** the host sets `cache_salt` to a random value made when the
  endpoint is turned on. vLLM's prefix-caching design doc: the salt goes
  into the first block's hash, so only requests with the same salt share
  blocks. Endpoint requests then reuse each other's cache, never Lyrica's.
- **Embeddings:** the build checks whether llama.cpp's `cache_prompt`
  applies to `/v1/embeddings` and whether vLLM pooling requests take
  `cache_salt` with prefix caching. One that can't be isolated is held back
  as SGLang is (chosen only while sharing is on) until the build shows it
  can. The build holds both back for now (`keepsApart` is false for an
  embedding model).
- **SGLang:** can't be chosen while sharing is off, until the build shows its pinned release
  isolates a request's cache; the model's row says why.
- **The build proves it** with a test against each real server: a Lyrica
  request with a long prefix, then an endpoint request with the same prefix,
  must report 0 cached tokens; and the RAM prompt cache must not restore
  Lyrica's prompt into an endpoint request's slot. It runs on a plain
  model, once with MTP on, and once with the draft and n-gram lookup
  settings Lyrica uses (if the cache leaks with
  `cache_prompt: false`, the host turns `--cache-ram` off for that model
  while the endpoint is on, and says so).
- **What the build showed** (2026-12-06, llama-server built for CPU from
  the host's pinned tag b12973, Qwen3-0.6B Q8_0 and Qwen3.5-0.8B with MTP,
  a synthetic 3,324-token prompt): with `cache_prompt: false`, every
  endpoint request after Lyrica's same prompt reported `cache_n` 0 and
  `cached_tokens` 0 and took as long as a cold read (15 to 17 s), on a
  plain model at parallel 2 with `kv-unified`, at parallel 1, and with
  `spec-type = draft-mtp`; after other prompts pushed it out of the slots,
  it still read cold, while the same request with the cache shared got
  3,323 tokens back from the RAM prompt cache in under 0.5 s. So
  `--cache-ram` stays on. The host passes no draft model or n-gram
  lookup settings today, so MTP is the only speculative mode there is to
  check. vLLM has no run yet (no GPU here), so it is held back like SGLang
  until one shows `cache_salt` works; embeddings are held back on both.

Cost of keeping them apart: on llama.cpp, a long endpoint chat reads its
whole prompt again each turn. That is why the switch exists.

`id_slot` and the other llama.cpp extras stay dropped either way: sharing
the cache never opens slot save, restore or choice.

### 5. The model, pinning and the scheduler

- state.json's `endpoint` also holds `shareCache: false`.
- The endpoint has one model, a chat or embedding model in the host's
  library (not a reranker, dictation, voice or image model). Choosing it
  **pins** it: it loads now (`loadNow`, as Pin does) and the scheduler never
  unloads or evicts it for Lyrica's requests or images. If it can't fit,
  turning on fails with the scheduler's `too_big` sentence and nothing
  changes.
- The endpoint's pin is its own: state.json gains `endpoint: { model, keyHash,
  salt, shareCache, since } | null`, and `Scheduler.pinned(id)` is true for a model in
  `pins` or the endpoint's model. The operator's own Pin and Unpin are
  untouched, so turning the endpoint off leaves the model pinned only if the
  operator had pinned it.
- While the endpoint serves a model: Unload and Unpin on it are disabled
  (tooltip "API access serves this model."), deleting it from the
  host is refused, and a settings change still reloads it as today (requests
  wait). Pause and Restart unload it as they unload pins; Resume and a host
  start load it again. While paused, the endpoint answers `paused` (503).
- **Sharing slots with Lyrica.** Endpoint requests queue at `chat`
  priority, but at most the model's Requests at once less one run at once
  (at least one), so Lyrica always has a slot; the rest wait up to 120 s
  and then get `busy` (503). Lyrica's requests to the same model work as
  now.
- **Usage** counts endpoint requests in the model's row as any request
  (counts only, never text). The endpoint section shows its own requests
  and tokens since it was turned on.

### 6. Where it's controlled

Only on the **host dashboard**, which needs the operator at the machine or
signed in with the host's password. A paired Lyrica server can't turn it
on, choose its model or read its key: `/host/v1/endpoint` doesn't exist.
Lyrica only reads that it is on (part 8).

### 7. Host dashboard

UI review (2026-12-06) settled the homes and gave the corrections below.
The mockup is `/mnt/project-files/mockups/host-api-access.html` (phone and
desktop shots in `/mnt/project-files/host-api-access/`); the operator
approves it before the build. The section's name is the operator's pick:
**API access** (recommended, since "endpoint" already means a place Lyrica
calls) or **OpenAI endpoint**. This brief writes API access.

- A section **API access** after Lyrica servers, in one card. Its first two
  lines are in view, never only in a tooltip: "Other programs can use one
  model here through the OpenAI API, with a key." and "Anyone with the key
  can use this model. Treat it like the host's password."
- **Off:** **Model** (a select of the chat and embedding models here, short
  names), then, while an SGLang model is listed and sharing is off, a muted
  line "vLLM, SGLang and embedding models need Share prompt cache." (their options disabled);
  **Share prompt cache**; **Turn on** (primary).
- **Turning on** loads and pins the model: the section head shows its state
  as the dashboard does elsewhere ("Loading 64%"), and a refusal (the
  too-big sentence) shows inside the section, under the button.
- **The key card,** above the section's card after Turn on or Regenerate
  key: **API key**, the key in mono with **Copy**, "Shown once. Regenerate
  key… makes a new one.", and **Done**. It stays until Done; the timed
  refresh doesn't clear it.
- **On,** in this order: a facts line in mono (model short name, since as a
  time, requests, tokens); **Address**, a line per way in (LAN, Tailnet),
  each address in mono with Copy; **Certificate**, a muted "Only the LAN
  address needs it.", the fingerprint in mono and **Download**; **Share
  prompt cache**; a muted "To use another model, turn it off first; that
  makes a new key."; then **Regenerate key…** and **Turn off…** (danger) at
  the end.
- **Share prompt cache:** a checkbox, unticked, with the longer tooltip
  ("Lets requests here reuse prompts Lyrica's chats left in the cache.
  Faster for long chats, but anyone with the key could slowly work out what
  those prompts said."). Ticking asks first in a dialog ("Share the prompt
  cache?", that sentence, Cancel and **Share**); unticking doesn't. While
  ticked, a line in the warning colour under it: "Anyone with the key could
  slowly work out what Lyrica's chats said."
- **Dialogs:** Regenerate key… ("Programs using the old key stop
  working.", Cancel and **Regenerate key**); Turn off… ("Programs using it
  stop working. <model> stays loaded only if you pinned it.", Cancel and
  **Turn off**, danger).
- A remade LAN certificate (a changed LAN address) shows a warning line in
  the section until the operator next opens it: clients that trusted the
  old one fail.
- **Text models:** the model's row gains an **API** pill beside pinned
  (**OpenAI endpoint** in full if that name is picked, never the bare word
  "endpoint"). Its Unload and ⋯ Unpin stay focusable (`aria-disabled`) with
  the tooltip "API access serves this model.", as Update… is when it
  can't run.
- **Overview's Models tile** counts it among pinned.
- Words: the dashboard's "Requests at once" becomes "Parallel" in another
  thread's PR; any sentence about slots uses Parallel. New labels for
  docs/ux.md's Names in use: API access, Turn on, Turn off…, Regenerate
  key…, Share prompt cache, Certificate, Address, API.

UI review verified the mockup as a design (2026-12-06), with notes for the
build:

- The Share dialog is a real modal like the dashboard's other confirms,
  and ticking the box in the Off form opens it too.
- The Share prompt cache row is 44 px tall on touch (`.check` is 30 px).
- A tap on the disabled Unload or Unpin shows "API access serves this
  model." in the row, since a phone shows no tooltip.
- "since" carries its date once it isn't today.
- The key breaks anywhere, so its first line fills on a phone.

docs/ux.md's "Model host dashboard" row gains these in the build PR.

### 8. Lyrica

- `GET /host/v1/status` gains `endpoint: { "model": "<id>" } | null` and
  the model's entry in `GET /host/v1/models` gains `endpoint: true`. No
  key, address or certificate.
- Lyrica's host card facts line (Models → Hosts and endpoints) shows
  "API access · <short name>" while it is on (UI review: fine as a
  read-only fact), and that model's Unload and Unpin are `aria-disabled`
  with the same tooltip. No control to change it.
- core/models is untouched: Lyrica keeps using the model over 7236 as
  before.

## Docs the build updates

host/API.md (a new "OpenAI endpoint" section, the status field, errors),
host/README.md (ports, the certificate), host/PAIRING.md (that the
endpoint is outside pairing), DESIGN.md "Models and endpoints" (the model
host bullets), docs/ux.md (both rows), docs/contracts.md if the status
shape is listed there, and the operator guide for model hosts (Operator
docs thread gets a notice on merge: new port 7237 on LAN hosts, the
certificate, the tailnet URL). The host needs Update…; a LAN host also needs
its compose files, which Update… brings.

## Tests

Only what the operator would notice:

- No key, a wrong key and a revoked key get 401; the 11th wrong key from one
  address gets 429; a right key works during the limit; `X-Forwarded-For`
  doesn't change whose limit it is.
- An `image_url` (or video or audio) that isn't a `data:` URL is refused,
  and nothing is fetched; `n: 2` is refused.
- The endpoint's listener refuses `/host/v1/status`, `/dashboard/me`,
  `/pair/v1`, `/v1/completions` and another model; off, nothing listens.
- The body sent to the model server has no `id_slot`, `lora` or Lyrica
  headers; with sharing off it has `cache_prompt: false` (llama.cpp) or the
  salt (vLLM), and the answer has no `timings` and 0 cached tokens; with it
  on, neither is added. No `Authorization` or `Cookie` reaches the server.
- The endpoint's model is never chosen for eviction, and turning off leaves
  an operator pin alone.
- On a GPU host, once: the cache isolation check in part 4.

## Out of bounds

Several models or several keys, per-key limits, the public internet or
Funnel, image or audio routes, controls in Lyrica, and serving the endpoint
from Lyrica's server instead of the host.

## Open questions

1. The section's name: API access or OpenAI endpoint (asked of the
   operator).
2. The operator's approval of the mockup.

Settled: the prompt cache is kept apart by default, with a switch to share
it (the operator, 2026-12-06).

## Handoff

Done: this brief, the operator's choices (prompt cache kept apart behind
Share prompt cache; the name API access; the mockup), and the build:
host/src/api-access.ts (key, limit, body rebuild, Scrubber), the listener
on 7444 (LAN 7237, tailnet `/v1/`), pinning in the scheduler, refusals for
Unload and file delete, the dashboard section, Lyrica's facts line and
Pinned checkbox, host/test/api-access.test.ts, and the docs (host/API.md,
host/README.md, host/PAIRING.md, DESIGN.md, docs/ux.md). Following PR
review's note, `timings` is stripped from each streamed chunk, not only
from a whole answer; the test streams. PR review's round: embeddings held
back, UTF-8 kept whole across chunks, the certificate's name constraints,
a freed slot handed to a waiter, and the llama.cpp isolation run (part 4,
"What the build showed"). Next: the reviews, then merge and the operator
docs notice (port 7237, the certificate, the tailnet URL, hosts need
Update…). Open: a run against vLLM's real server on a GPU host, which
would let vLLM models be chosen without sharing.
