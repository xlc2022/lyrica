// Talking to lyricad. The types all come from daemon/src/api.ts.
import { agentName } from "./name.ts";
import type { CommandsRunning, DraftChange, DraftInfo, NameSetting, Pool } from "@lyrica/daemon/api";

export type * from "@lyrica/daemon/api";
export { STARTS_MAX, THREAD_TASKS } from "@lyrica/daemon/api";

/** A refused request, with lyricad's reason in plain words. */
export class HttpError extends Error {
  /** 409 while an update drains: the message stays in the box (docs/daemon.md "Updates"). */
  updating?: boolean;
  /** A model host's refusal the page acts on: need_repo asks for the Repository, above_recommended offers Save anyway. */
  code?: string;
  /** 409 for a network change while commands it takes access from run: sent again, it says what becomes of them. */
  running?: CommandsRunning;
  constructor(readonly status: number, message: string) { super(message); }
}

const PLAIN: Record<number, string> = {
  401: "Not logged in.",
  403: "Not allowed.",
  404: "No longer exists.",
  413: "File too large.",
  429: "Too many attempts. Wait a little and try again.",
};
/** The plain sentence for a status with no reason of its own; 503 says the agent's name. */
const plain = (status: number): string | undefined => (status === 503 ? `${agentName()} is locked.` : PLAIN[status]);

/** Called on 401 and 503, so the app can go back to login or unlock. */
let onAuthLost: (status: number) => void = () => {};
export function whenAuthLost(fn: (status: number) => void) { onAuthLost = fn; }

export async function request<T>(method: string, path: string, body?: unknown, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined || body instanceof Blob ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body),
      ...init,
    });
  } catch {
    throw new HttpError(0, `Server unreachable. Check the connection.`);
  }
  if (!res.ok) throw await errorFrom(res);
  const text = await res.text();
  return (text ? safeJson(text) : undefined) as T;
}

/** A refused response as an HttpError with lyricad's reason, read from its body. */
export async function errorFrom(res: Response): Promise<HttpError> {
  if (res.status === 401 || res.status === 503) onAuthLost(res.status);
  const data = safeJson(await res.text().catch(() => ""));
  const reason = data && typeof data === "object" && "error" in data ? sentence(String(data.error)) : "";
  const err = new HttpError(res.status, reason || plain(res.status) || `Something went wrong (${res.status}).`);
  if (data && typeof data === "object" && "updating" in data && data.updating === true) err.updating = true;
  if (data && typeof data === "object" && "code" in data && typeof data.code === "string") err.code = data.code;
  if (data && typeof data === "object" && "running" in data) err.running = data.running as CommandsRunning;
  return err;
}

/**
 * lyricad's reasons are lower-case phrases; show them as sentences. One that
 * starts with a host or another dotted, slashed or numbered name
 * (git.example.net, ada/notes) keeps its case: a name is never capitalized.
 */
export function sentence(s: string): string {
  const first = /^\S*/.exec(s)![0];
  const name = /[.:/@\d]/.test(first.replace(/['’]s$/, "").replace(/[,;:]$/, ""));
  return s && (name ? s[0]! : s[0]!.toUpperCase()) + s.slice(1) + (/[.!?]$/.test(s) ? "" : ".");
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

export const get = <T>(path: string) => request<T>("GET", path);
export const post = <T>(path: string, body: unknown = {}) => request<T>("POST", path, body);
export const put = <T>(path: string, body: unknown) => request<T>("PUT", path, body);
export const patch = <T>(path: string, body: unknown) => request<T>("PATCH", path, body);
export const del = <T>(path: string, body?: unknown) => request<T>("DELETE", path, body);

const enc = encodeURIComponent;
/** `/api/u/:userId` plus the rest, each segment encoded. */
export const u = (userId: string, ...rest: string[]) => ["/api/u", userId, ...rest].map((s, i) => (i ? enc(s) : s)).join("/");
/** Changes the agent's name on this deployment, for administrators. */
export const saveName = (userId: string, name: string) => put<NameSetting>(u(userId, "admin", "name"), { name });
export const threadPath = (userId: string, pool: Pool, threadId: string, ...rest: string[]) => u(userId, "threads", pool, threadId, ...rest);

/** The composer's unsent text for a thread (`base` is its `…/threads/:pool/:threadId`), kept on lyricad. */
export const draft = (base: string) => get<DraftInfo>(`${base}/draft`);
/** Keeps it; "" clears it. `keepalive` lets the save outlive the page. Too long a draft says so, not "file". */
export const saveDraft = (base: string, text: string, keepalive = false) =>
  request<DraftInfo>("PUT", `${base}/draft`, { text } satisfies DraftChange, { keepalive }).catch((e: unknown) => {
    throw e instanceof HttpError && e.status === 413 ? new HttpError(413, "The draft is too long to keep.") : e;
  });

/** Uploads report progress, which fetch can't, so they use XMLHttpRequest. */
export function upload(url: string, file: File, onProgress: (fraction: number) => void): Promise<{ path: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onerror = () => reject(new HttpError(0, "The upload was interrupted."));
    xhr.onload = () => {
      const data = safeJson(xhr.responseText) as { path?: string; error?: string } | undefined;
      if (xhr.status >= 200 && xhr.status < 300 && data?.path) resolve({ path: data.path });
      else reject(new HttpError(xhr.status, (data?.error && sentence(data.error)) || plain(xhr.status) || `The upload failed (${xhr.status}).`));
    };
    xhr.send(file);
  });
}
