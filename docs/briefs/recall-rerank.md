# Brief: Recall's relevance bar

**Status:** Built, not merged: on real memory it doesn't beat main (Handoff).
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

- State (2026-12-01): PR #1304 holds everything in scope, reviewed and
  green at f21ec9a, and is **held as a draft**. Don't merge it as it is.
- Run 1, the made-up memory (`evals/recall-relevance.eval.ts`,
  Qwen3-Embedding-0.6B Q8_0): a message and a memory it is about scored
  cosine 0.48 in the middle; unrelated pairs 0.23, at most 0.48. The
  numbers in the code (`VECTOR_FLOOR` 0.3, `MEANING_WEIGHT` 0.6,
  `RECALL_BAR` 0.2) were set from it: 14 of 14 shown about the message.
- Run 2, a real General pool (the owner's yes; 1,937 candidates, the first
  message of 40 threads; numbers only): those numbers don't carry over.
  Any pair scores 0.33 in the middle and 0.49 at the ninth decile. More
  than half the first messages hold over 100 distinct terms (up to 357);
  for those `coverage` is 1 for nearly everything, the two-word rule
  passes about 1,700 candidates, and 150 to 500 score 0.5 or more. The
  bar let 3 to 5 through for every message.
- Run 3, the same pairs judged yes or no by a local chat model
  (Qwen3.8-27B, 678 pairs; "about the same specific subject, a shared
  theme isn't enough"): main's five were about the message 81 times in
  200; this PR's five 68 in 200; the ten nearest by cosine 122 in 400;
  background picks 0 in 200. For 11 of the 40 messages nothing in the
  ten nearest was about it.
- What the judged pairs say:
  - The owner's report holds: on main, three in five recalled memories
    are off the subject.
  - No rule on cosine separates them. The best found: cosine 0.75 or
    more shows 98 with 56 about the message; 0.25 or more above the
    message's own ninth-decile cosine shows 113 with 59. Past messages
    are about it only from 0.9 up.
  - Notes weren't more often right than past messages (32% and 30% of
    this PR's picks), so `ENTRY_WEIGHT` has no support.
  - For long messages main did better than this PR (44 of 85 against 29
    of 85): BM25 carries signal there that `coverage`, capped at six
    terms, throws away.
- Next: the owner's decision. The evidence points at a relevance judge
  over the nearest candidates (a reranking model, which the proposal had
  set aside), since a small embedding model can't tell "same subject"
  from "same project". Measure a reranker against run 3's labels before
  building anything.
- The pieces of this PR worth keeping whatever is decided: `hide`
  before any cut, pools compared on one scale, the eval.
- Results: project files, `handoffs/recall-judged-2026-12-01.txt`
  (numbers, kinds and verdicts only).
