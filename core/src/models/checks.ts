import { type Hub, THINKING_LEVELS, type ThinkingLevel, type Voice } from "../types/index.ts";
import { hostOrigin } from "./host.ts";
import { type ClaudeSignedIn, LANGUAGE, NAME, type PlanCredential, type PlanKind } from "./catalog.ts";

/** A plan's sign-in as it may be stored: a Claude plan's says only that it is signed in, and never holds a token. */
export function checkSignIn(plan: PlanKind, c: PlanCredential | ClaudeSignedIn): PlanCredential | ClaudeSignedIn {
  if (plan !== "claude") return checkCredential(c as PlanCredential);
  const { email } = c as ClaudeSignedIn;
  if ((c as ClaudeSignedIn).claude !== true) throw new Error("a Claude plan signs in with Claude Code");
  return { claude: true, ...(typeof email === "string" && email.trim() ? { email: email.trim().slice(0, 200) } : {}) };
}

function checkCredential(c: PlanCredential): PlanCredential {
  if (typeof c?.access !== "string" || !c.access || typeof c.refresh !== "string" || !c.refresh || typeof c.expires !== "number") {
    throw new Error("a plan's sign-in needs its access and refresh tokens and when it expires");
  }
  const { type: _t, ...rest } = c;
  return rest as PlanCredential;
}

export function checkName(name: string): void {
  if (!NAME.test(name)) throw new Error("endpoint names use letters, digits and '-'");
}

export function checkAddresses(addresses: string[]): string[] {
  const list = (Array.isArray(addresses) ? addresses : []).map((a) => String(a).trim()).filter(Boolean);
  if (!list.length) throw new Error("a model host needs at least one address");
  for (const a of list) hostOrigin(a);
  return list;
}

export function checkPresetName(name: string): string {
  const n = String(name ?? "").trim();
  if (!n || n.length > 40) throw new Error("a preset needs a name of up to 40 characters");
  if (n.toLowerCase() === "custom") throw new Error("a preset can't be called Custom");
  return n;
}

/** The level in `levels` nearest `asked`; between two equally near, the lower. */
export function nearestLevel(levels: readonly Exclude<ThinkingLevel, "off">[], asked: ThinkingLevel): Exclude<ThinkingLevel, "off"> | undefined {
  const at = THINKING_LEVELS.indexOf(asked);
  return [...levels].sort((a, b) => Math.abs(THINKING_LEVELS.indexOf(a) - at) - Math.abs(THINKING_LEVELS.indexOf(b) - at) || THINKING_LEVELS.indexOf(a) - THINKING_LEVELS.indexOf(b))[0];
}

export function checkThinking(level: string): ThinkingLevel {
  if (!THINKING_LEVELS.includes(level as ThinkingLevel)) throw new Error("thinking is off, low, medium or high");
  return level as ThinkingLevel;
}

/** A speech model's voices, set by hand: each an ID and a language tag, at most 200. */
export function checkVoices(voices: unknown): Voice[] {
  if (!Array.isArray(voices) || voices.length > 200) throw new Error("voices is a list of up to 200 { id, language }");
  return voices.map((v) => {
    const { id, language } = (v ?? {}) as { id?: unknown; language?: unknown };
    if (typeof id !== "string" || !id || id.length > 100) throw new Error("a voice's id is up to 100 characters");
    if (typeof language !== "string" || !LANGUAGE.test(language)) throw new Error("a voice's language is a tag such as en or zh");
    return { id, language: language.toLowerCase() };
  });
}

/** A host's voices, as discovery reports them; anything malformed is left out. */
export function hostVoices(voices: unknown): Voice[] {
  return (Array.isArray(voices) ? voices : []).flatMap((v) => { try { return checkVoices([v]); } catch { return []; } }).slice(0, 200);
}

/**
 * A base URL as it is stored. One without a scheme gets http:// for a local
 * endpoint and https:// for a cloud one; one with no path gets /v1, the
 * OpenAI-compatible root, so "10.0.0.5:1234" saves as http://10.0.0.5:1234/v1.
 * A path that is given is kept as written. A user name or password is refused.
 */
export function checkUrl(baseUrl: string, kind: "cloud" | "local"): string {
  let raw = baseUrl.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `${kind === "cloud" ? "https" : "http"}://${raw}`;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("the base URL isn't a valid URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("the base URL must be http or https");
  // A request can't carry them (fetch refuses such a URL), and a key belongs in API key, which is never shown back.
  if (url.username || url.password) throw new Error("the base URL can't carry a user name or password: put the key in API key");
  raw = raw.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)\/*(?=[?#]|$)/i, "$1/v1");
  return raw.replace(/\/+$/, "");
}


/** A download's or upload's models folder by name (docs/briefs/models-folders.md); absent means the most free space. */
export function folderField(d: Record<string, unknown>): { folder?: string } {
  if (d.folder === undefined) return {};
  if (typeof d.folder !== "string" || !/^(Main|[a-z0-9][a-z0-9_-]{0,31})$/.test(d.folder)) throw new Error("folder is one of the host's models folders, by name");
  return { folder: d.folder };
}


/** A download request checked as the host would (host/API.md "Downloads"), so a bad one is refused here with the reason. */
export function downloadBody(b: unknown): ({ source: Hub; repo: string; revision?: string; files: string[] } | { source: "url"; url: string; sha256?: string }) & { folder?: string } {
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error("send { source, repo, files } or { source: \"url\", url }");
  const d = b as Record<string, unknown>;
  if (d.source === "url") {
    const url = typeof d.url === "string" ? d.url : "";
    let u: URL;
    try { u = new URL(url); } catch { throw new Error("that isn't a link"); }
    if (u.protocol !== "https:") throw new Error("a link must be https");
    if (url.length > 1024) throw new Error("a link is at most 1024 characters");
    if (u.username || u.password) throw new Error("a link can't carry a user name or password");
    if (d.sha256 !== undefined && (typeof d.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(d.sha256))) throw new Error("sha256 is 64 hex characters");
    return { source: "url", url, ...(d.sha256 ? { sha256: d.sha256 as string } : {}), ...folderField(d) };
  }
  if (d.source !== "huggingface" && d.source !== "modelscope" && d.source !== "civitai") throw new Error("source is huggingface, modelscope, civitai or url");
  if (typeof d.repo !== "string" || !d.repo.trim()) throw new Error("say which repository");
  if (!Array.isArray(d.files) || !d.files.length || !d.files.every((f) => typeof f === "string" && f)) throw new Error("say which files");
  if (d.revision !== undefined && (typeof d.revision !== "string" || !d.revision)) throw new Error("revision is a branch, tag or commit");
  return { source: d.source, repo: d.repo.trim(), files: d.files as string[], ...(d.revision ? { revision: d.revision as string } : {}), ...folderField(d) };
}
