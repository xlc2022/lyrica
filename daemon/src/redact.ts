// A URL as the API shows it: a user name and password before the host, and
// query values whose names look like a credential, are hidden, so an MCP
// server or endpoint saved with a key in its address doesn't show the key
// back. What is stored is left as it is, and the rest of the URL is shown
// exactly as stored. Someone who can't edit the thing the URL belongs to
// (another user of a shared endpoint) sees only its origin (originOnly),
// since a path can carry a key too.

const SECRET_PARAM = /key|token|secret|sig|auth|pass|credential/i;
export const HIDDEN = "•••";

/** Each `name=value` in the query, as written. */
function params(raw: string): { start: number; end: number; name: string; value: string }[] {
  const q = raw.indexOf("?");
  if (q < 0) return [];
  const hash = raw.indexOf("#", q);
  const query = raw.slice(q + 1, hash < 0 ? undefined : hash);
  const out: { start: number; end: number; name: string; value: string }[] = [];
  let at = q + 1;
  for (const part of query.split("&")) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      let name: string;
      try { name = decodeURIComponent(part.slice(0, eq).replace(/\+/g, " ")); } catch { name = part.slice(0, eq); }
      out.push({ start: at + eq + 1, end: at + part.length, name, value: part.slice(eq + 1) });
    }
    at += part.length + 1;
  }
  return out;
}

/** Replaces values in `raw` by position, last first, so earlier positions stay right. */
function splice(raw: string, swaps: { start: number; end: number; value: string }[]): string {
  return swaps.sort((a, b) => b.start - a.start).reduce((s, w) => s.slice(0, w.start) + w.value + s.slice(w.end), raw);
}

/** Where the user name and password sit, between "://" and the last "@" before the path, if there are any. */
function userinfo(raw: string): { start: number; end: number } | undefined {
  const scheme = raw.indexOf("://");
  if (scheme < 0) return undefined;
  const start = scheme + 3;
  let end = raw.length;
  for (const c of "/?#") { const at = raw.indexOf(c, start); if (at >= 0 && at < end) end = at; }
  const atSign = raw.lastIndexOf("@", end - 1);
  return atSign >= start ? { start, end: atSign } : undefined;
}

export function redactUrl(raw: string): string {
  const who = userinfo(raw);
  return splice(raw, [
    ...params(raw).filter((p) => SECRET_PARAM.test(p.name) && p.value).map((p) => ({ ...p, value: HIDDEN })),
    ...(who ? [{ ...who, value: HIDDEN }] : []),
  ]);
}

/** Only the scheme, host and port: what another user of a shared endpoint sees. Nothing for a URL that doesn't parse. */
export function originOnly(raw: string): string {
  try { const o = new URL(raw).origin; return o === "null" ? "" : o; } catch { return ""; }
}

const origin = (u: string): string | undefined => { try { return new URL(u).origin; } catch { return undefined; } };
const hidden = (v: string) => v === HIDDEN || v === encodeURIComponent(HIDDEN);

/**
 * A URL sent back from the interface: each hidden value (and a hidden user
 * name and password) is the stored URL's, so an edit to another part keeps the key. Only on the same origin: a key
 * never follows a URL to another host.
 */
export function unredactUrl(next: string, stored: string): string {
  if (!origin(next) || origin(next) !== origin(stored)) return next;
  const kept = new Map(params(stored).map((p) => [p.name, p.value]));
  const who = userinfo(next), was = userinfo(stored);
  return splice(next, [
    ...params(next).filter((p) => hidden(p.value) && kept.has(p.name)).map((p) => ({ ...p, value: kept.get(p.name)! })),
    ...(who && was && hidden(next.slice(who.start, who.end)) ? [{ ...who, value: stored.slice(was.start, was.end) }] : []),
  ]);
}
