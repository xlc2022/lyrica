/**
 * A project chat's message to one of its threads that passes on the person's own words (`threads message` with
 * `request`, docs/delegation.md, "Messages with the person's words"): two parts, so the thread can tell what the person
 * wrote from what the chat makes of it. Pure, so the web interface reads the same two parts it is written with.
 */

/** The first part's heading: what follows, up to the note's heading, is the person's words, checked as a quote. */
export const FORWARD_HEAD = "The person's words, forwarded from the project chat:";
/** The second part's heading: the chat's own words about them. */
export const FORWARD_NOTE = "The project chat's note — its reading of their words, not their words:";

/**
 * Whether text carries the forward's heading anywhere, format characters (zero-width and the like) aside: a model reads
 * the whole message, so a heading after a line, or behind a ZWSP, would still pass the chat's words off as the person's.
 */
export function posesAsForward(text: string): boolean {
  return text.replace(/\p{Cf}/gu, "").includes(FORWARD_HEAD);
}

/** The message a forward carries: the quote, then the chat's note when it has one. */
export function forwarded(words: string, note: string): string {
  return note.trim() ? `${FORWARD_HEAD}\n\n${words}\n\n${FORWARD_NOTE}\n\n${note.trim()}` : `${FORWARD_HEAD}\n\n${words}`;
}

/** A forward's two parts, or undefined for any other message. */
export function forwardedParts(text: string): { words: string; note: string } | undefined {
  if (!text.startsWith(`${FORWARD_HEAD}\n\n`)) return undefined;
  const rest = text.slice(FORWARD_HEAD.length + 2);
  // The first note heading ends the quote: a note can't push its own words up into the person's.
  const at = rest.indexOf(`\n\n${FORWARD_NOTE}\n\n`);
  return at < 0 ? { words: rest, note: "" } : { words: rest.slice(0, at), note: rest.slice(at + FORWARD_NOTE.length + 4) };
}
