# Brief: Reranking automatic recall

**Status:** Built and merged; waits on the user's verdict (Handoff).
**Thread:** Improve memory relevance in new threads.
**Branch:** `claude/project-thread-f22nyw`. **Model:** Fable (the owner's
choice for this thread); PR review reviews (core models, the host, the
cloud boundary).

**Read first:** AGENTS.md; docs/memory.md "Recall by meaning" and "Reranking" (memory is now pages of
lines, docs/briefs/project-memory.md; the measurements below are of the
earlier store of notes);
docs/models.md (the Reranking list); host/API.md (`/v1/completions`, kind
`rerank`); docs/memory.md "Recall by meaning". The code:
`core/src/models/rerank.ts`, `Models.rerank`, `aboutMessage` and
`memorySections` in `extension/src/memory.ts`, the `rerank` option in
`daemon/src/hosted.ts`, `ggufModel` in `host/src/library.ts`.

## Goal (principle 1: experience before infrastructure; principle 5: memory is reconstruction)

The user reported that most of the five or so memories she draws on in a
new thread's first reply have nothing to do with the topic. Measured on a
real memory (below), that is so: about 60% of what automatic recall showed
for a first message was off its subject.

## What was built

An optional last step in automatic recall. With a model in the
**Reranking** task's list, recall takes its ten best hits, asks the model
whether each is about the message, and shows those scoring at least
`RERANK_BAR` (0.8), the surest first, at most five, or none. With the
list empty or the model away, recall is unchanged.

- **The model** is a Qwen3-Reranker (0.6B or 4B), served by a model host's
  llama.cpp as a plain language model. Its model card's prompt ends where
  the next token is "yes" or "no"; the score is p(yes) / (p(yes) + p(no))
  over those two tokens exactly. The instruction is Lyrica's own
  (`RERANK_INSTRUCTION`): with the card's web-search instruction the model
  said yes to nearly everything in one person's memory.
- **The host** knows a reranker (`kind: "rerank"`) by rank pooling in its
  GGUF or, without pooling metadata, by "rerank" in its name; serves it
  with at most 8,192 tokens of context; keeps it loaded like an embedding
  model; and passes `/v1/completions` to rerankers only.
- **Privacy.** The call goes through `core/models` like every other: a
  private or local-only thread resolves the Private column's list, which
  holds local models only, so its memory is never judged by a cloud model.
  Texts go in the request and nowhere else.
- **What it reads.** A past message comes with its thread's title and,
  when it is a short reply, the message it answered (docs/memory.md,
  automatic recall), so a bare "Yes, it is completely clean." isn't judged
  on its own words. Added 2026-12-06 after such a reply from another
  thread was read as being about the current one. Since 2026-12-08 the
  user's own short messages that aren't questions don't reach the
  reranker at all (docs/memory.md, `shortUser`).
- **Interface.** Models → Tasks → Memory has a **Reranking** row under
  Embeddings; Download text model's Starters group the two reranker
  starters with the embedding one under **Memory** (was Embedding).
  Administration → Status → Memory names each pool's reranker after its
  embedding model ("reranked by …"), or nothing when it has none (the
  owner's pick, 2026-12-01).

## Out of scope

- Salience (how much a memory matters, how recent it is) and recall on
  demand in place of automatic recall: in the proposal, not asked for.
- Reranking the `recall` tool or the memory browser.
- Rerankers that aren't Qwen3-Reranker's yes/no kind (bge, Jina): they
  need llama.cpp's own rerank endpoint and a different bar.

## Handoff

**Done.** The code, tests (`core/test/rerank.test.ts`,
`extension/test/rerank.test.ts`, the reranker files in
`host/test/routing.test.ts`) and docs above.

**What was measured** (2026-12-01, all on one deployment's real General
pool with the owner's yes: 1,937 notes, pages, journal entries and
messages; the first messages of 40 threads; only numbers left the
machine, never text). A local 27B chat model judged 678 message and
memory pairs as about the same specific subject or not; those verdicts
are the yardstick.

| What chose the memories shown | On topic |
| --- | --- |
| Recall as it was (rank fusion, five slots) | 81 of 200 (40%) |
| A score bar on cosine and word coverage (built first, removed) | 68 of 200 (34%) |
| Any cosine cut-off | 52% to 57% at best |
| Qwen3-Reranker-0.6B, the card's web-search instruction | 52% at best, finding 57% |
| Qwen3-Reranker-0.6B, Lyrica's instruction, bar 0.98 | 85 of 164 (52%) |
| Qwen3-Reranker-4B, Lyrica's instruction, bar 0.98 | 86 of 144 (60%) |
| Qwen3-Reranker-4B, Lyrica's instruction, bar 0.8 (as built now) | 89 of 164 (54%) |

With the 4B and the bar, 6 of the 40 messages bring up nothing; the judge
found nothing about 11 of them in their ten nearest. Twenty candidates
took 0.2 to 0.9 s (0.6B) and 0.5 to 2.4 s (4B) on an RTX 3090, four at a
time; recall sends ten. The 4B took 4.4 GiB for its weights.

Things learned on the way:

- A made-up memory of thirty notes said the score bar was right 14 times
  of 14; the real one said it was worse than nothing. Don't calibrate
  recall on made-up data.
- More than half of the first messages had 100 to 357 distinct words, so
  word rules passed nearly every memory, and 150 to 500 memories scored a
  cosine of 0.5 or more. Past messages were no less often on topic than
  notes.
- The two rerankers agree with each other on 153 of the 172 pairs they
  score high and the judge calls off topic, nearly all past messages. The
  judge may be stricter than the user would be; nobody has read the pairs.
- Which ten hits the reranker starts from (the ten nearest by cosine, or
  those recall showed) changed the result by nothing measurable.

- **The reranker helps short messages, hardly long ones.** With the 4B,
  for the 18 first messages of under 50 distinct words 38 of 56 shown
  were on topic (68%); for the 22 longer ones 51 of 108 (47%), whatever
  the bar, because it scores most candidates of a long message near 1.
  Long first messages are where recall was worst, so the complaint is
  only partly answered.

**The first run on a deployment** (2026-12-01, the 4B on a host with one
24 GB GPU; numbers in the project's handoffs folder):

- The host knew the file as a reranker and the client's scores matched
  the measurement. Reranking ten hits took 0.2 to 0.35 s.
- **The bar of 0.98 dropped memories plainly about the message** (scores
  of 0.885 and 0.956), so recall showed nothing for every test message.
  Between 0.7 and 0.9 the measured result is flat (the same 89 on-topic
  memories shown, 162 to 167 in all), so the bar is 0.8.
- **The reranker and the chat model swapped on every turn** (the chat
  model had been sized to fill the GPU), adding 8 s. A request for a
  reranker no longer unloads a chat model: the host refuses it
  (`model_unavailable`) and recall goes on without it. The operator's own
  Load or Pin still makes room, after which chat models are sized around
  it.
- A bare "What is X?" brought up nothing though ten memories mention X in
  passing (scores 0.10 to 0.28): the reranker reads "about" narrowly.
  Left as it is; the `recall` tool finds mentions.

**The second run** (2026-12-02, the bar at 0.8, the 4B on a host with two
large GPUs beside the chat model):

- The embedding model, the reranker and the chat model stayed loaded
  together across turns. Reranking added about 0.1 s to a turn's start
  (median 0.54 s against 0.45 s).
- With the reranker only on the one-GPU host, the chat model was never
  unloaded and recall showed its first five, as designed.
- **Over nine first messages recall showed 1 memory with the reranker and
  27 without.** The scores of what it dropped were all low (at most 0.22
  for the two ordinary messages checked, 18 hits), so this is the
  reranker's verdict and not a fault. For three of the nine nothing on
  topic was stored. Nobody has read the dropped memories, so whether any
  would have helped is the user's call.
- In a thread that may call a cloud model, memories from local-only
  threads are hidden before reranking, so such a thread can find far
  fewer hits than a search of the whole pool (1 against 10 for one
  message).

**Measuring it (2026-12-21).** `evals/memory-pages.eval.ts` runs the
same first messages over a made-up memory of pages, with the reranker and
without, and counts the messages that found a line about them and the
shown lines off the subject. Run it with `LYRICA_EVAL_EMBED_BASE_URL`,
`LYRICA_EVAL_EMBED_MODEL`, `LYRICA_EVAL_RERANK_BASE_URL` and
`LYRICA_EVAL_RERANK_MODEL` on a host, and record the counts here before
the reranker is kept or removed. Since then, recall sends its ten hits in
one request (docs/memory.md, "Reranking"); the timings above were taken
four requests at a time.

**Next.** The user looks at what recall shows (the "Recalled n memories"
badge) in new threads and says whether it is better with the
reranker than without. If it shows too little, the choices are a lower
bar or clearing the Reranking row.

**Open questions.** Long first messages (above): a larger judge handles
them, a reranker doesn't. Whether the judge's strictness matches the
user's taste (above).
