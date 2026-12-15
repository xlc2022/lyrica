/**
 * How much memory holds, in characters (docs/memory.md, "Caps"). Every cap is enforced where memory is written
 * (pool.ts): a write that would pass one is refused with what to merge or shorten, and nothing is ever cut to fit.
 * What a conversation is given is sized from these (extension/src/assemble.ts), so a page within its cap is read whole.
 */
export const MEMORY_CAPS = {
  /** One line: one fact, in a sentence or two. */
  line: 500,
  /** One page's lines together. */
  page: 16000,
  /** The page about the user, which every conversation outside projects reads whole. */
  about: 16000,
  /** One page index (outside projects, with one line per project; or one project's): titles and one-line summaries. */
  index: 25000,
} as const;
