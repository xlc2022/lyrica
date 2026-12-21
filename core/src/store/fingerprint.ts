// A deleted line's fingerprint (docs/memory.md, "Tombstones"): enough to tell whether a line sleep wants to write from
// the same message says the same fact, and no more. It holds no word: each content word of the line becomes a short
// keyed hash, FINGERPRINT_BITS long, so each stored value stands for thousands of words and hashing a dictionary doesn't
// read the line back. The key is the pool's own (`tombstone:<pool>`), so the values mean nothing outside it.

import { createHmac } from "node:crypto";

/** Bits kept of each word's keyed hash. 4,096 values: matching tells a handful of facts of one message apart, and needs no more. */
export const FINGERPRINT_BITS = 12;
/** A line is the deleted one when at least this share of the smaller of the two word sets is shared. */
export const TOMBSTONE_OVERLAP = 0.5;

/** Words that say nothing of a fact: English function words and the ones every line about the user has. */
const STOP = new Set(("a an the and or but nor so yet of to in on at by for with from into onto about as than then that this these those "
  + "is are was were be been being am do does did done has have had having will would shall should can could may might must "
  + "i me my mine we us our you your he him his she her hers it its they them their theirs who whom whose which what when where why how "
  + "not no yes also too very just only all any some each every both either neither one other more most much many such own same "
  + "there here up down out over under again once if because while until after before during per via user users").split(" "));

const MARK = /\[\[u:[^[\]]*\]\]|\{user[^{}]*\}|\[(?:(?:general|private)\/)?[tep]:[^[\]]*\]/g;

function isWide(c: number): boolean {
  // Han, Hiragana, Katakana and Hangul, which have no spaces between words: read as pairs of characters.
  return (c >= 0x3040 && c <= 0x30ff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0x1100 && c <= 0x11ff);
}

/** A word cut to its stem, roughly: "likes", "liked" and "like" are one word, as "cities" and "city" are. */
function stem(w: string): string {
  if (/^\d+$/.test(w)) return w;
  let s = w;
  if (s.length > 5 && s.endsWith("ing")) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith("ies")) s = `${s.slice(0, -3)}y`;
  else if (s.length > 4 && s.endsWith("ed")) s = s.slice(0, -2);
  else if (s.length > 4 && s.endsWith("ly")) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("s") && !s.endsWith("ss")) s = s.slice(0, -1);
  if (s.length > 3 && s.endsWith("e")) s = s.slice(0, -1);
  return s;
}

/**
 * The content words of a line, stemmed, without mentions, citations or function words. Read one character at a time,
 * so text from a model is never rescanned. Exported for tests.
 */
export function contentWords(text: string): string[] {
  const t = text.normalize("NFKC").toLowerCase().replace(MARK, " ");
  const out = new Set<string>();
  let run = "", wide = false;
  const end = () => {
    if (!run) return;
    if (wide) {
      const chars = [...run];
      if (chars.length === 1) out.add(run);
      for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i]! + chars[i + 1]!);
    } else if (!STOP.has(run) && (run.length > 1 || /\d/.test(run))) out.add(stem(run));
    run = "";
  };
  for (const ch of t) {
    const c = ch.codePointAt(0)!;
    const w = isWide(c);
    const word = w || /[\p{L}\p{N}]/u.test(ch);
    if (!word || (run && w !== wide)) end();
    if (word) { run += ch; wide = w; }
  }
  end();
  return [...out];
}

/** The fingerprint of a line: its content words' keyed hashes, FINGERPRINT_BITS each, sorted, two bytes apiece. */
export function fingerprint(key: Buffer, text: string): Buffer {
  const mask = (1 << FINGERPRINT_BITS) - 1;
  const values = [...new Set(contentWords(text).map((w) => createHmac("sha256", key).update(w).digest().readUInt16BE(0) & mask))].sort((a, b) => a - b);
  const out = Buffer.alloc(values.length * 2);
  values.forEach((v, i) => out.writeUInt16BE(v, i * 2));
  return out;
}

function valuesOf(b: Buffer): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i + 1 < b.length; i += 2) out.add(b.readUInt16BE(i));
  return out;
}

/**
 * Whether a line with fingerprint `candidate` says the fact a deleted line with fingerprint `deleted` said: they share
 * at least TOMBSTONE_OVERLAP of the smaller set, so a fact reworded, or said with more words around it, still matches.
 * An empty fingerprint on either side (a line of no content words) matches: nothing tells the facts apart.
 */
export function sameFact(deleted: Buffer, candidate: Buffer): boolean {
  const a = valuesOf(deleted), b = valuesOf(candidate);
  if (!a.size || !b.size) return true;
  let shared = 0;
  for (const v of b) if (a.has(v)) shared++;
  return shared / Math.min(a.size, b.size) >= TOMBSTONE_OVERLAP;
}
