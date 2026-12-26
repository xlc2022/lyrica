import { UNSPACED } from "@lyrica/core";

// In an unspaced script any letter may stand beside a word.
const LETTER = `(?![${UNSPACED}])[\\p{L}\\p{M}\\p{N}_]`;
const BOUNDED = new RegExp(`^${LETTER}$`, "u");

/** The word's own characters as a pattern's source. */
export const escapeRegExp = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The source of a pattern (with the `u` flag) for `word` where it stands alone, in any script: `\b` knows only ASCII
 * letters. A side that ends in a symbol ("C++"), or in a script without spaces, needs nothing beside it. `body`
 * changes the escaped word.
 */
export function wholeWord(word: string, body = (escaped: string) => escaped): string {
  const chars = [...word];
  const side = (c: string | undefined, look: string) => (c && BOUNDED.test(c) ? `(${look}${LETTER})` : "");
  return `${side(chars[0], "?<!")}${body(escapeRegExp(word))}${side(chars.at(-1), "?!")}`;
}
