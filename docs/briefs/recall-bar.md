# Brief: Recall's relevance bar

**Status:** Built and measured (Handoff).
**Thread:** Improve memory relevance in new threads.
**Branch:** `claude/project-thread-f22nyw`. **Model:** Fable (the owner's
choice for this thread); PR review reviews (core search).

**Read first:** AGENTS.md; docs/memory.md "Retrieval"; docs/contracts.md
(Search); [recall-meaning.md](recall-meaning.md). The code: `search`,
`nearBest` and the constants above them in `core/src/store/pool.ts`,
`coverage` in `core/src/store/refs.ts`, `searchView` in
`core/src/store/memory.ts`, `memorySections` in `extension/src/memory.ts`.

## Goal (principle 1: experience before infrastructure; principle 5: memory is reconstruction)

The user reported that most of the five or so memories she draws on in a
new thread's first reply have nothing to do with the topic. Causes, each
reproduced against `search` with made-up notes and hand-set vectors:

1. **The five slots always filled.** Anything at `VECTOR_FLOOR` or above
   was a hit, and the best five went in: six unrelated notes at cosine 0.51
   recalled five.
2. **Rank fusion threw the strengths away.** A hit at 0.51 and a hit at
   0.95 scored the same as the first and second keyword hits, and with
   lists that didn't overlap the result was always three by words and two
   by meaning.
3. **`VECTOR_FLOOR` (0.5) was never checked** against the model
   (recall-meaning's open question). Measured (Handoff), it was too high,
   not too low: half the pairs that belong together scored under it.
4. **A long first message matched by accident:** two shared words were
   enough however long it was ("kitchen" and "Monday" brought a plumber
   note to a message about a trip).
5. **Past messages competed as equals with notes and pages,** and
   outnumber them many times over.
6. **A private thread merged its two pools by rank,** so the general
   pool's best hit tied with the private pool's.

The owner's decision (2026-12-01): build steps 1 to 3 of the proposal:
measure, a relevance bar, and notes and pages before past messages.
Salience and recency, a reranking model and recall on demand alone are
not part of this.

## In scope

1. **Measure.** `evals/recall-relevance.eval.ts`: a made-up memory on
   eight subjects and fifteen first messages, each with the memories it is
   about (five with none). Scripted it runs on words alone. With
   `LYRICA_EVAL_EMBED_URL` and `LYRICA_EVAL_EMBED_MODEL` it embeds the
   memory as the embedder would and prints the model's cosine for pairs
   that belong together and pairs that don't, and how recall did with the
   bar and without.
2. **Strength, not rank.** A search with a vector, or automatic recall,
   scores each hit `MEANING_WEIGHT` × meaning + the rest × words: meaning
   is its cosine from `VECTOR_FLOOR` (0) to `VECTOR_FULL` (1), words is
   `coverage` (the share of the query's uncommon terms it holds, a query of
   more than six counting as six). A convex combination of normalised
   scores, after Bruch, Gai and Ingber, "An Analysis of Fusion Functions
   for Hybrid Retrieval" (arXiv 2210.11934), which found it better than
   reciprocal rank fusion in and out of domain. `RRF_K` is gone. A search
   without a vector scores by words alone (weight 0 for meaning), so a
   deployment with no Embeddings model keeps the two-shared-words rule
   and cause 4 with it; the bar's other parts still apply there.
3. **The bar** (`bar: true`, automatic recall only). A hit needs
   `RECALL_BAR` and a score within `RECALL_NEAR` of the best hit's, across
   the view's pools. Up to five as before; fewer or none is an answer.
4. **Notes first** (with `bar`). A past message scores `ENTRY_WEIGHT` of
   a note or page, and one cited by a note that is shown too is left out:
   the note says it. With no such note over the bar, the message stays.
5. **Docs:** docs/memory.md (Retrieval), docs/contracts.md (Search),
   DESIGN.md (Memory, one bullet), recall-meaning.md (its open question).

## Out of scope

- Salience and recency in the ranking; recall counts stay telemetry.
- A reranking model; recall on demand alone; splitting a long message
  into parts (try it in the eval first).
- The `recall` tool and the memory browser keep every hit: no bar.
- Keeping local-only threads out of a cloud thread's recall (its own
  thread; it touches the same `hit` filter).

## Done when

- `npm run typecheck` and the touched tests pass; `core/test/store.test.ts`
  shows the six causes gone.
- The eval, run with the deployment's embedding model, has set the five
  numbers, and this brief records the run.

## Handoff

- Done (2026-12-01): everything in scope.
- The run (2026-12-01, head d78f051, Qwen3-Embedding-0.6B Q8_0 on CPU,
  llama.cpp server b11960, the GGUF's own pooling): cosine of a message
  and a memory it is about (24 pairs): least 0.25, a tenth below 0.30,
  middle 0.48, a tenth above 0.66, most 0.78. Not about (426 pairs): least
  0.06, middle 0.23, a tenth above 0.35, most 0.48; five at 0.44 or above,
  each beside a closer memory that was about the message. With the old
  floor and five slots, 12 of 14 shown were about the message and 12 of 24
  wanted came up; every off-subject message brought up nothing.
- The numbers, from that run's pairs tried on paper: `VECTOR_FLOOR` 0.3
  (was 0.5), `VECTOR_FULL` 0.8, `MEANING_WEIGHT` 0.6, `RECALL_BAR` 0.2 (so
  meaning alone needs cosine 0.47, words alone half the terms),
  `RECALL_NEAR` 0.5, `ENTRY_WEIGHT` 0.75. On paper: 14 of 14 shown about
  the message, 14 of 24 wanted. The last two numbers moved nothing in the
  run and stay as chosen.
- Confirmed by a second run at 6f7bc41 with those numbers: with the bar,
  14 of 14 shown were about the message, 14 of 24 wanted came up, and all
  five off-subject messages brought up nothing. Without it (five slots,
  the lower floor): 20 of 53 shown, 20 of 24 wanted, three of five quiet.
- Next: nothing in scope.
- Open questions: the made-up memory is tidy (eight subjects, 30 items),
  and it showed little off-subject recall even before the change, so it
  doesn't reproduce the user's report by itself. A real pool has hundreds
  of past messages. If recall still strays there, the next measurement is
  a scores-only run over a real pool (IDs and numbers, no text), which
  needs the owner's yes.
