# Brief: Reranking automatic recall

**Status:** Built; waits on review and a first run on a deployment (Handoff).
**Thread:** Improve memory relevance in new threads.
**Branch:** `claude/project-thread-f22nyw`. **Model:** Fable (the owner's
choice for this thread); PR review reviews (core models, the host, the
cloud boundary).

**Read first:** AGENTS.md; docs/memory.md "Retrieval" and "Reranking";
docs/models.md (the Reranking list); host/API.md (`/v1/completions`, kind
`rerank`); [recall-meaning.md](recall-meaning.md). The code:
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
`RERANK_BAR` (0.98), the surest first, at most five, or none. With the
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

**Next.**
1. Run it on a deployment: download a reranker starter, set the Reranking
   row, and check that a reranker loaded beside the chat model doesn't
   push either off the GPU, and what a turn's recall now takes.
2. The owner looks at what recall shows (the "Recalled n memories" badge)
   and says whether 0.98 is the right bar.

**Open questions.** Whether the bar should differ by model: 0.98 was the
best single value for both. Whether the judge's strictness matches the
user's taste (above).
