import { queryTokens, type UserId } from "../mentions.ts";
import type { Profile } from "../profile.ts";
import type { Pool } from "../types/index.ts";

// Memory IDs and inline citations (docs/contracts.md, "IDs and citations").
//   e:<thread>#<n>  an entry       t:<thread>  a whole thread
//   l:<id>          a line         p:<slug>    a page
//   j:<id>          a journal entry           wake  the WAKE text
// An ID from the other pool carries it: general/l:….

export type Kind = "entry" | "thread" | "line" | "page" | "journal" | "wake";

const ID = /^(?:(general|private)\/)?((?:[etlpj]):[^\s,;[\]]+|wake)$/;

const KINDS: Record<string, Kind> = { e: "entry", t: "thread", l: "line", p: "page", j: "journal" };

export function kindOf(id: string): Kind | undefined {
  if (id === "wake") return "wake";
  return id[1] === ":" ? KINDS[id[0]!] : undefined;
}

/** Splits `general/l:x` into its pool (if any) and the bare ID. */
export function splitId(id: string): { pool?: Pool; id: string } | undefined {
  const m = ID.exec(id.trim());
  if (!m) return undefined;
  return { pool: m[1] as Pool | undefined, id: m[2]! };
}

/** The text without its citation groups (`[l:…]`, `[general/p:slug, e:t#3]`), for a copy that leaves the pool. */
export function stripCitations(text: string): string {
  return text.replace(/ ?(?<!\[)\[([^[\]]+)\](?!\])/g, (whole, inside: string) =>
    (inside.split(/[,;]\s*/).every((part) => splitId(part)) ? "" : whole));
}

/**
 * The citations in a text, as stored: bare IDs for the same pool, `general/…`
 * for general memory cited from private. General memory can never cite private.
 */
export function citationsIn(text: string, pool: Pool): string[] {
  const out = new Set<string>();
  for (const [, inside] of text.matchAll(/(?<!\[)\[([^[\]]+)\](?!\])/g)) {
    for (const part of inside!.split(/[,;]\s*/)) {
      const ref = splitId(part);
      if (!ref) continue;
      if (ref.pool && ref.pool !== pool) {
        if (pool === "general") throw new Error("general memory can't cite private memory");
        out.add(`${ref.pool}/${ref.id}`);
      } else {
        out.add(ref.id);
      }
    }
  }
  return [...out];
}

/** The text as the search index sees it: mention tokens become one word per user, citations drop out. */
export function indexText(text: string): string {
  return text
    .replace(/\[\[u:([A-Za-z0-9-]+)(?::[a-z-]+)?\]\]/g, (_m, id: string) => ` ${userWord(id)} `)
    .replace(/(?<!\[)\[[^[\]]+\](?!\])/g, (m) => (citationsInSafe(m) ? " " : m));
}

const citationsInSafe = (m: string) => m.slice(1, -1).split(/[,;]\s*/).every((p) => splitId(p));
const userWord = (id: UserId) => `lyricau${id.replaceAll("-", "")}`;

/**
 * Words a search leaves out: function words, greetings, and the filler of a
 * question ("some", "should", "try", "something"), which says nothing about
 * what it is about, but in a small memory is rare enough to carry a match.
 */
const STOP = new Set(("a an and are as at be but by can do did does for from had has have how i if in is it its me my no not of on or " +
  "our so that the their them then there these they this to too us was we were what when where which who why will with would " +
  "you your yes ok just about like really very hi hello hey thanks thank please " +
  "some any something anything things thing should could might must shall may try tried trying want wants wanted need needs needed " +
  "think thought know knew get got give take make made let see look tell say said also maybe perhaps much more most lot lots bit " +
  "going gone go went come came here into onto than only other over out up down still already again ever never always often " +
  "sometimes someone anyone everyone everything nothing somewhere am been being while because").split(" "));

/**
 * A word's stem, when a common English ending can be taken off and at least four
 * letters are left: "recipes" is "recipe", "interesting" is "interest", "drinks"
 * is "drink". The index has no stemmer, so the query carries the stem as a prefix.
 */
export function stem(word: string): string | undefined {
  for (const end of ["ing", "ies", "es", "ed", "s"]) {
    if (word.length - end.length < 4 || !word.endsWith(end)) continue;
    const base = word.slice(0, -end.length);
    // "es" only after a hissing sound ("dishes", "boxes", "classes"); "recipes" and "shapes" drop their "s".
    if (end === "es" && !/(?:s|x|z|ch|sh)$/.test(base)) continue;
    if (end === "s" && base.endsWith("s")) return undefined;
    return end === "ies" ? `${base}i` : base;
  }
  return undefined;
}

/** The query's words without stopwords, or all of them when every word is one (a deliberate search for "something"). */
function contentWords(query: string): string[] {
  const all = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
  const kept = all.filter((w) => !STOP.has(w));
  return kept.length ? kept : all;
}

/** The most words a free-text query searches for. */
const QUERY_WORDS = 32;
/** Of a longer query, the words of its end that are kept: a pasted preamble comes first, the request last. */
const LAST_WORDS = 16;
/** Of a longer query, the quoted words that are kept whatever their place. */
const QUOTED_WORDS = 8;

/**
 * The words a query searches for. A query of more than QUERY_WORDS content words keeps its quoted words ("…" or
 * `…`), the last words it says (where a request after a pasted text is), then its first (its opening subject).
 */
function keptWords(query: string): string[] {
  const words = contentWords(query);
  if (words.length <= QUERY_WORDS) return words;
  const quoted = [...query.matchAll(/"([^"\n]{1,120})"|`([^`\n]{1,120})`|\u201c([^\u201d\n]{1,120})\u201d/g)].flatMap((m) => contentWords(m[1] ?? m[2] ?? m[3] ?? ""));
  const all = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const last: string[] = [];
  for (let i = all.length - 1; i >= 0 && last.length < LAST_WORDS; i--) if (!STOP.has(all[i]!) && !last.includes(all[i]!)) last.push(all[i]!);
  const kept = new Set(quoted.filter((w) => words.includes(w)).slice(0, QUOTED_WORDS));
  for (const w of last.reverse()) kept.add(w);
  for (const w of words) { if (kept.size >= QUERY_WORDS) break; kept.add(w); }
  return [...kept];
}

/**
 * An FTS5 query for free text: every word, OR'd. A user's name found in the
 * query adds that user's token as one more alternative, so "Al" finds
 * `[[u:…]]` and "Al-ion" still finds "Al-ion". A query of only stopwords
 * searches them as they are.
 */
export function ftsQuery(query: string, profiles: Map<UserId, Profile>): string | undefined {
  const words = keptWords(query);
  const users = [...new Set(queryTokens(query, profiles).map((m) => userWord(m.userId)))];
  // A word with an English ending also matches by its stem, as a prefix: "recipes" finds "recipe".
  const stems = [...new Set(words.map(stem).filter((s): s is string => !!s && !words.includes(s)))];
  const terms = [...words.map((w) => `"${w}"`), ...stems.map((s) => `"${s}"*`), ...users];
  return terms.length ? terms.join(" OR ") : undefined;
}

/**
 * The words of a search in the sidebar, lower case. A word keeps its
 * combining marks, so the index's tokenizer splits it as it split the text.
 * One-letter words are left out when longer ones are there ("don't" is "don").
 */
export function searchWords(query: string): string[] {
  const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [])];
  const long = words.filter((w) => [...w].length > 1);
  return (long.length ? long : words).slice(0, 16);
}

/** The literal words of a query, for picking a snippet. */
export function queryWords(query: string): string[] {
  return contentWords(query);
}

/** About `width` characters of `text` around the first query word it contains. */
export function snippet(text: string, words: string[], width = 240): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= width) return flat;
  const lower = flat.toLowerCase();
  const at = Math.min(...words.map((w) => lower.indexOf(w)).filter((i) => i >= 0), flat.length);
  const start = at === flat.length ? 0 : Math.max(0, at - width / 3);
  const end = Math.min(flat.length, start + width);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`;
}

/**
 * The sentence of `text` that cites `id` (as stored: bare, or `general/…`
 * from private), for "Came from" and "Used in". A citation group that
 * follows a sentence's full stop belongs to that sentence.
 */
export function sentenceCiting(text: string, id: string): string | undefined {
  const flat = text.replace(/\s+/g, " ").trim();
  const sentences = flat.match(/[^.!?]+(?:[.!?]+(?:\s*\[[^[\]]+\])*)?|[.!?]+(?:\s*\[[^[\]]+\])*/g) ?? [flat];
  const want = id.trim();
  const cites = (s: string) => [...s.matchAll(/(?<!\[)\[([^[\]]+)\](?!\])/g)].flatMap((m) => m[1]!.split(/[,;]\s*/).map((x) => x.trim()));
  return sentences.find((s) => cites(s).includes(want))?.trim();
}

/** The first line of a memory's text without its citations, for a preview. */
export function firstLine(text: string, width = 200): string {
  const line = text.replace(/(?<!\s)\s*(?<!\[)\[(?:(?:general|private)\/)?(?:[etlpj]:[^\s,;[\]]+|wake)(?:[,;]\s*(?:(?:general|private)\/)?(?:[etlpj]:[^\s,;[\]]+|wake))*\](?!\])/g, "").replace(/(?<!\s)\s+([.,;:!?])/g, "$1").replace(/\s+/g, " ").trim();
  return line.length > width ? `${line.slice(0, width - 1).trimEnd()}…` : line;
}
