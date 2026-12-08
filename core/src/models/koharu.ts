// Headless Koharu on a model host (host/API.md, "Headless Koharu"; docs/briefs/headless-koharu.md): it reads the
// text in a picture and letters the caller's translations back in. It never translates: Lyrica does, in her own
// turn, so the host is sent only the picture and her finished lines. The host keeps a read's scan in memory for
// 15 minutes, by its id; `letter` names that scan and the lines by their numbers.
import { hostError, HostIdentityChanged, HostRefused } from "./host.ts";
import type { ImageInput } from "./images.ts";

/** A line of text the host read: its number, its box in the picture's pixels (x, y, width, height), and what it says. */
export interface ReadLine {
  line: number;
  box: [number, number, number, number];
  vertical: boolean;
  /** `sfx` for a sound effect drawn into the art, `text` for anything else. */
  kind: "text" | "sfx";
  text: string;
  /** The language the reader took it for, as a BCP 47 tag, when it says. */
  language?: string;
}

/** A read line's number and what it becomes. */
export interface LetterLine { line: number; to: string }

export interface KoharuTarget { fetch: typeof fetch; baseUrl: string }

/** The most lines one picture's read may hold, and a letter may name (the host's own limit). */
export const MAX_READ_LINES = 500;
/** The longest translation of one line, in characters (the host's own limit). */
export const MAX_LETTER_CHARS = 2000;

const TIMEOUT_MS = 600_000;

async function post(t: KoharuTarget, path: string, body: string, signal?: AbortSignal): Promise<Response> {
  let res: Response;
  try {
    res = await t.fetch(`${t.baseUrl}${path}`, { method: "POST", body, headers: { "content-type": "application/json" }, redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    signal?.throwIfAborted();
    if (e instanceof HostRefused || e instanceof HostIdentityChanged) throw e;
    throw new HostRefused("unavailable", "Headless Koharu could not be reached.");
  }
  if (!res.ok) {
    // The host's message is its own fixed text, never the picture's words.
    const err = await hostError(res);
    throw new HostRefused(err?.code ?? (res.status >= 500 || res.status === 429 ? "unavailable" : "invalid"), `Headless Koharu answered ${res.status}${err ? `: ${err.message}` : ""}`);
  }
  return res;
}

/** Reads a picture: its scan's id and its lines, in reading order. */
export async function readAt(t: KoharuTarget, image: ImageInput, signal?: AbortSignal): Promise<{ scan: string; lines: ReadLine[] }> {
  const res = await post(t, "/host/v1/koharu/read", JSON.stringify({ image: Buffer.from(image.bytes).toString("base64") }), signal);
  let out: unknown;
  try { out = await res.json(); } catch { throw new HostRefused("invalid", "Headless Koharu's read wasn't JSON."); }
  return checkRead(out);
}

/** A read's answer, checked: anything else is refused rather than half used. */
export function checkRead(out: unknown): { scan: string; lines: ReadLine[] } {
  const o = out as { scan?: unknown; lines?: unknown };
  if (typeof o?.scan !== "string" || !/^[0-9a-f-]{36}$/.test(o.scan) || !Array.isArray(o.lines) || o.lines.length > MAX_READ_LINES) {
    throw new HostRefused("invalid", "Headless Koharu's read had no scan or lines.");
  }
  const lines = o.lines.map((l: Record<string, unknown>, n): ReadLine => {
    const box = l?.box;
    if (l?.line !== n + 1 || typeof l.text !== "string" || typeof l.vertical !== "boolean" || (l.kind !== "text" && l.kind !== "sfx")
      || !Array.isArray(box) || box.length !== 4 || !box.every((v) => Number.isInteger(v) && v >= 0)) {
      throw new HostRefused("invalid", "Headless Koharu's read had a malformed line.");
    }
    return { line: n + 1, box: box as ReadLine["box"], vertical: l.vertical, kind: l.kind, text: l.text,
      ...(typeof l.language === "string" && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(l.language) ? { language: l.language } : {}) };
  });
  return { scan: o.scan, lines };
}

/** Letters a scan's lines: the finished picture, a PNG. */
export async function letterAt(t: KoharuTarget, scan: string, lines: readonly LetterLine[], signal?: AbortSignal): Promise<{ bytes: Uint8Array; type: "image/png"; width: number; height: number }> {
  checkLetter(lines);
  const res = await post(t, "/host/v1/koharu/letter", JSON.stringify({ scan, lines: lines.map((l) => ({ line: l.line, to: l.to })) }), signal);
  const bytes = new Uint8Array(await res.arrayBuffer());
  // A PNG's signature, then its IHDR chunk: width and height, big-endian, at bytes 16 and 20.
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) throw new HostRefused("invalid", "Headless Koharu's letter wasn't a PNG.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { bytes, type: "image/png", width: view.getUint32(16), height: view.getUint32(20) };
}

/** The lines a letter takes: 1 to MAX_READ_LINES, each a line number once, with a translation. */
export function checkLetter(lines: readonly LetterLine[]): void {
  if (!Array.isArray(lines) || !lines.length || lines.length > MAX_READ_LINES) throw new HostRefused("invalid", `lettering takes 1 to ${MAX_READ_LINES} lines`);
  const seen = new Set<number>();
  for (const l of lines) {
    if (!Number.isInteger(l?.line) || l.line < 1) throw new HostRefused("invalid", "each line is a number from the read, from 1");
    if (seen.has(l.line)) throw new HostRefused("invalid", `line ${l.line} is given twice`);
    seen.add(l.line);
    if (typeof l.to !== "string" || !l.to.trim() || [...l.to].length > MAX_LETTER_CHARS) throw new HostRefused("invalid", `line ${l.line}'s translation is 1 to ${MAX_LETTER_CHARS} characters`);
  }
}
