// Headless Koharu on a model host (host/API.md, "Headless Koharu"; docs/briefs/headless-koharu.md): it reads the
// text in a picture and letters the caller's translations back in. It never translates: the agent does, in its own
// turn, so the host is sent only the picture and the finished lines. The host keeps a read's scan in memory for
// 15 minutes, by its id; `letter` names that scan and the lines by their numbers. A read says what the picture is:
// a comic's page, whose lines the host's OCR reads, or any other picture (a sign, a document, a photo), whose lines
// come back as boxes with their crops, for the caller's vision model to read.
import { hostError, HostIdentityChanged, HostRefused } from "./host.ts";
import type { ImageInput } from "./images.ts";

/** What a picture is, which the caller says (host/API.md, "Headless Koharu"). */
export type PictureKind = "comic" | "picture";
export const PICTURE_KINDS = ["comic", "picture"] as const satisfies readonly PictureKind[];

/**
 * A line of text the host found: its number, its box in the picture's pixels (x, y, width, height), and what it
 * says: a comic's line as the host's OCR read it, a picture's as the caller reads its `crop`.
 */
export interface ReadLine {
  line: number;
  box: [number, number, number, number];
  vertical: boolean;
  /** `sfx` for a sound effect drawn into the art, `text` for anything else. */
  kind: "text" | "sfx";
  text: string;
  /** The language the reader took it for, as a BCP 47 tag, when it says. */
  language?: string;
  /** A picture's line: its box cut from the picture, a PNG. In memory only, for the vision model. */
  crop?: Uint8Array;
}

/** How a lettered line meets its room: shrunk to stay inside it, or at its size, running past it. */
export type LineFit = "shrink" | "none";
/** A read line's number and what it becomes; `size` (pixels) and `fit` set it over the host's placement. */
export interface LetterLine { line: number; to: string; size?: number; fit?: LineFit }
/** How a line was lettered: the size it drew at, its fit, whether it runs past its room, and whether it shrank under half its set size to fit. */
export interface Lettered { line: number; size: number; fit: LineFit; overflows: boolean; small: boolean }

/** The sizes a line may be set at, in pixels (the host's own limit). */
export const LINE_SIZES = { min: 4, max: 400 } as const;
/** The largest crop a picture's line may come back as, in bytes of PNG. */
const MAX_CROP_BYTES = 8 * 1024 * 1024;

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

/** Reads a picture: its scan's id and its lines, in reading order (a picture's with their crops and no text yet). */
export async function readAt(t: KoharuTarget, image: ImageInput, as: PictureKind, signal?: AbortSignal): Promise<{ scan: string; lines: ReadLine[] }> {
  const res = await post(t, "/host/v1/koharu/read", JSON.stringify({ image: Buffer.from(image.bytes).toString("base64"), as }), signal);
  let out: unknown;
  try { out = await res.json(); } catch { throw new HostRefused("invalid", "Headless Koharu's read wasn't JSON."); }
  return checkRead(out, as);
}

/** A read's answer, checked: anything else is refused rather than half used. */
export function checkRead(out: unknown, as: PictureKind = "comic"): { scan: string; lines: ReadLine[] } {
  const o = out as { scan?: unknown; lines?: unknown };
  if (typeof o?.scan !== "string" || !/^[0-9a-f-]{36}$/.test(o.scan) || !Array.isArray(o.lines) || o.lines.length > MAX_READ_LINES) {
    throw new HostRefused("invalid", "Headless Koharu's read had no scan or lines.");
  }
  const lines = o.lines.map((l: Record<string, unknown>, n): ReadLine => {
    const box = l?.box;
    const said = as === "comic" ? typeof l?.text === "string" : typeof l?.crop === "string" && l.crop.length <= MAX_CROP_BYTES * 4 / 3 + 4;
    if (l?.line !== n + 1 || !said || typeof l.vertical !== "boolean" || (l.kind !== "text" && l.kind !== "sfx")
      || !Array.isArray(box) || box.length !== 4 || !box.every((v) => Number.isInteger(v) && v >= 0)) {
      throw new HostRefused("invalid", "Headless Koharu's read had a malformed line.");
    }
    const crop = as === "picture" ? new Uint8Array(Buffer.from(l.crop as string, "base64")) : undefined;
    if (crop && (crop.length < 8 || crop[0] !== 0x89 || crop[1] !== 0x50)) throw new HostRefused("invalid", "Headless Koharu's read had a line whose crop isn't a PNG.");
    return { line: n + 1, box: box as ReadLine["box"], vertical: l.vertical, kind: l.kind, text: as === "comic" ? l.text as string : "",
      ...(crop ? { crop } : {}),
      ...(typeof l.language === "string" && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(l.language) ? { language: l.language } : {}) };
  });
  return { scan: o.scan, lines };
}

/** Letters a scan's lines, written in `language` (a BCP 47 tag), which picks the typefaces: the finished picture, a PNG, and how each line was lettered. */
export async function letterAt(t: KoharuTarget, scan: string, language: string, lines: readonly LetterLine[], signal?: AbortSignal): Promise<{ bytes: Uint8Array; type: "image/png"; width: number; height: number; lettered: Lettered[] }> {
  checkLetter(lines);
  const res = await post(t, "/host/v1/koharu/letter", JSON.stringify({ scan, language, lines: lines.map((l) => ({ line: l.line, to: l.to, ...(l.size !== undefined ? { size: l.size } : {}), ...(l.fit ? { fit: l.fit } : {}) })) }), signal);
  const lettered = checkLettered(res.headers.get("koharu-lettered"), lines);
  const bytes = new Uint8Array(await res.arrayBuffer());
  // A PNG's signature, then its IHDR chunk: width and height, big-endian, at bytes 16 and 20.
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) throw new HostRefused("invalid", "Headless Koharu's letter wasn't a PNG.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { bytes, type: "image/png", width: view.getUint32(16), height: view.getUint32(20), lettered };
}

/** The letter's report of each line, checked against the lines sent: one for each, in their order. */
export function checkLettered(header: string | null, lines: readonly LetterLine[]): Lettered[] {
  let out: unknown;
  try { out = JSON.parse(header ?? ""); } catch { throw new HostRefused("invalid", "Headless Koharu's letter didn't say how its lines fit."); }
  if (!Array.isArray(out) || out.length !== lines.length) throw new HostRefused("invalid", "Headless Koharu's letter didn't say how each line fit.");
  return out.map((r: Record<string, unknown>, n): Lettered => {
    if (r?.line !== lines[n]!.line || typeof r.size !== "number" || !Number.isFinite(r.size) || (r.fit !== "shrink" && r.fit !== "none") || typeof r.overflows !== "boolean" || (r.small !== undefined && typeof r.small !== "boolean")) {
      throw new HostRefused("invalid", "Headless Koharu's letter had a malformed line report.");
    }
    // A host before `small` never shrank a line past half its size, so its lines are never small.
    return { line: r.line as number, size: r.size, fit: r.fit, overflows: r.overflows, small: r.small === true };
  });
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
    if (l.size !== undefined && (typeof l.size !== "number" || !(l.size >= LINE_SIZES.min && l.size <= LINE_SIZES.max))) throw new HostRefused("invalid", `line ${l.line}'s size is ${LINE_SIZES.min} to ${LINE_SIZES.max} pixels`);
    if (l.fit !== undefined && l.fit !== "shrink" && l.fit !== "none") throw new HostRefused("invalid", `line ${l.line}'s fit is shrink or none`);
  }
}
