import { readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { BOT_MARKERS, CAMOUCAT_DRIVER } from "./web.ts";
import { BROWSER_PROFILE } from "./workspace/sandbox.ts";

// The `browse` tool's browser (DESIGN.md, "The `browse` tool"): one Camoucat per
// thread, in its sandbox, driven by browse.cjs there. lyricad talks to the
// driver over the process's stdin and stdout, one JSON line each way.

/** The driver, run by the sandbox's node (browse.cjs). */
export const BROWSE_SCRIPT = CAMOUCAT_DRIVER + readFileSync(new URL("./browse.cjs", import.meta.url), "utf8");
/** A browser nobody used for this long is closed, once no download is going; its profile stays. */
export const BROWSE_IDLE_MS = 10 * 60_000;
/** Allow the same time for a cold start and a single action. */
export const BROWSE_MS = 90_000;

/** The command that starts the driver. */
export const browseArgv = (): string[] => ["flock", "-n", "-F", BROWSER_PROFILE, "node", "-e", BROWSE_SCRIPT, BROWSER_PROFILE, JSON.stringify(BOT_MARKERS)];

export const BROWSE_ACTIONS = ["open", "read", "click", "type", "select", "attach", "scroll", "back", "screenshot", "close"] as const;
export type BrowseAction = typeof BROWSE_ACTIONS[number];
/** The actions that only look: Plan mode's. */
export const BROWSE_READS: ReadonlySet<string> = new Set(["open", "read", "scroll", "back", "screenshot", "close"]);

/** A form an action would send: where, and what is in it (a password as dots). */
export interface BrowseForm { site: string; to: string; method: string; button: string; fields: { name: string; value: string }[] }
/** The driver's answer: the page as it is now, or a screenshot. */
export interface BrowseReply { url?: string; title?: string; text?: string; notes?: string[]; fail?: string; image?: string; sends?: BrowseForm | null; unapproved?: boolean; changed?: boolean; site?: string; what?: string; downloads?: BrowseDownload[]; status?: number; check?: string }
/**
 * A file the action downloaded: the site's name for it, and where it was saved in the thread's folder (`path`, with its
 * size), or that it is still `going` (its size so far; a later action answers it again), or why not. `file` is the driver's id for it in the profile, until lyricad moves it.
 */
export interface BrowseDownload { name: string; file?: string; bytes?: number; path?: string; fail?: string; going?: boolean }
export interface BrowseCall { action: BrowseAction; url?: string; ref?: number; text?: string; submit?: boolean; direction?: "up" | "down"; path?: string }

/** Live user input is separate from BrowseCall. Never give these operations to the model. */
export type BrowserInput =
  | { kind: "click" | "down" | "move" | "up"; x: number; y: number }
  | { kind: "wheel"; x: number; y: number; dx: number; dy: number }
  | { kind: "text"; text: string }
  | { kind: "key"; key: string }
  | { kind: "form"; id: number; allow: boolean };
export interface BrowserFrame {
  origin: string;
  image?: string;
  width?: number;
  height?: number;
  post?: { id: number; origin: string; method: string };
}
export interface BrowserSize { width: number; height: number }
export type BrowserView = (events: BrowserInput[], size?: BrowserSize) => Promise<BrowserFrame>;
export type BrowserOffer = (origin: string, view: BrowserView, closed: AbortSignal) => Promise<boolean>;

export type BrowserProcess = { stdin: Writable; stdout: Readable; kill(signal?: NodeJS.Signals): boolean; on(event: "close", listener: () => void): unknown };

/** What the approval card shows for a form: where it goes, then each field. */
export function browseFormText(f: BrowseForm): string {
  return [`${f.method} to ${f.to}${f.button ? ` (${f.button})` : ""}`, ...f.fields.map((x) => `${x.name}: ${x.value}`)].join("\n");
}

/** The card's sentence. */
export const browseFormWarning = (f: BrowseForm): string => `This sends a form${f.to === f.site ? ` on ${f.site}` : ` from ${f.site} to ${f.to}`}.`;

/** The reason the agent gets when a form is sent without the hook's go-ahead for that call: it never is. */
export const BROWSE_UNAPPROVED = "That would send a form, which needs the user's go-ahead. Nothing was sent.";
/** The reason when the form isn't the one on the card any more: what is sent is what the user saw. */
export const BROWSE_CHANGED = "The form changed after the user's go-ahead for it. Nothing was sent; the same action again asks them, with the form as it is now.";
/** The same for attaching a file, which gives it to the site: it always asks. */
export const BROWSE_UNAPPROVED_FILE = "Attaching a file gives it to the site, which needs the user's go-ahead. Nothing was attached.";

/** What the agent is told when its browser was closed for a network change: a page of numbered things is gone, so only open goes on. */
export const BROWSE_MOVED = "This conversation's network settings changed, so the browser was closed. Open the page again; logins were kept.";

export class Browser {
  /** The network the running browser started with (`place`), and whether a change of it closed one the agent hasn't been told of. */
  private placed: string | undefined;
  private moved = false;
  private manual?: AbortController;
  private child: BrowserProcess | undefined;
  private starting: Promise<BrowserProcess> | undefined;
  private next = 1;
  private buffer = "";
  private readonly waiting = new Map<number, { resolve: (r: BrowseReply) => void; reject: (e: Error) => void }>();
  /** The calls the user said yes to, by tool call id, with the form the card showed: each is good for one action. */
  private readonly approved = new Map<string, BrowseForm | undefined>();
  private idle: NodeJS.Timeout | undefined;
  /** Whether a download was still going at the last answer, and the ones that ended since, for the next action to say. */
  private going = false;
  private ended: BrowseDownload[] = [];
  /** The downloads of answers nobody waited for any more (a stopped call's), being kept. */
  private late: Promise<unknown> = Promise.resolve();

  /** `save` moves a download (its id in the profile, the site's name) into the thread's folder and answers the path the agent sees. */
  constructor(private readonly start: () => Promise<BrowserProcess>, private readonly idleMs = BROWSE_IDLE_MS, private readonly limitMs = BROWSE_MS,
    private readonly save?: (file: string, name: string) => Promise<string>,
    /** Copies a file from the thread's folder (by its path there) into the profile, for a file field; answers its path in the browser's run. */
    private readonly stage?: (path: string) => Promise<string>,
    /** What a browser started now could reach, as text to compare: a process keeps the network it started with. */
    private readonly place?: () => string) {}

  get running(): boolean { return !!this.child; }

  /** Closes a browser whose network isn't the one its thread has now; the next page opens with the new one. */
  async follow(): Promise<void> {
    if (!(this.child || this.starting) || this.place?.() === this.placed) return;
    this.moved = true;
    await this.close();
  }

  /**
   * What a call on a numbered thing would do, for the gate: the form it
   * would send, if any, and the action in words for a card (`click button
   * "Add to cart" on shop.example`). Nothing while the browser is closed:
   * there is no page to act on.
   */
  async look(call: Pick<BrowseCall, "action" | "ref" | "submit" | "text" | "path">, signal?: AbortSignal): Promise<{ form?: BrowseForm; words: string; gives?: string }> {
    await this.follow();
    if (!this.child || call.ref === undefined) return { words: call.action };
    // Attaching gives a file to the site: it always asks, naming the file and the site.
    if (call.action === "attach") {
      const r = await this.ask({ op: "sends", action: "attach", ref: call.ref }, signal);
      return { words: `attach ${call.path ?? ""} to ${r.what || `number ${call.ref}`}${r.site ? ` on ${r.site}` : ""}`, gives: r.site || "the site" };
    }
    const r = await this.ask({ op: "sends", action: call.action, ref: call.ref, submit: !!call.submit, text: call.text }, signal);
    const on = `${r.what || `number ${call.ref}`}${r.site ? ` on ${r.site}` : ""}`;
    const words = call.action === "type" ? `type ${JSON.stringify(call.text ?? "")} into ${on}${call.submit ? ", then Enter" : ""}`
      : call.action === "select" ? `choose ${JSON.stringify(call.text ?? "")} in ${on}` : `${call.action} ${on}`;
    return { ...(r.sends ? { form: r.sends } : {}), words };
  }

  /** The user's yes to one call: to sending `form`, as the card showed it, or without one to attaching a file. */
  approve(toolCallId: string, form?: BrowseForm): void { this.approved.set(toolCallId, form); }

  /** One action. Without a yes for this call, the driver sends no form. */
  async act(toolCallId: string, call: BrowseCall, signal?: AbortSignal): Promise<BrowseReply> {
    if (this.manual) return { fail: "The user has control of the browser." };
    if (!BROWSE_ACTIONS.includes(call.action)) return { fail: "Unknown browser action." };
    const approved = this.approved.has(toolCallId), form = this.approved.get(toolCallId);
    this.approved.delete(toolCallId);
    await this.follow();
    const moved = this.moved;
    this.moved = false;
    if (moved && call.action !== "open" && call.action !== "close") return { fail: BROWSE_MOVED };
    if (call.action === "close") { await this.close(); return {}; }
    const { action, ...rest } = call;
    if (action === "attach") {
      if (!approved) return { fail: BROWSE_UNAPPROVED_FILE };
      if (!this.stage || !call.path) return { fail: "there is no file to attach" };
      const file = await this.stage(call.path).catch((err: Error) => err);
      if (file instanceof Error) return { fail: `couldn't read ${call.path}: ${file.message}` };
      return this.withDownloads(await this.ask({ op: "attach", ref: call.ref, file }, signal));
    }
    const r = await this.ask({ op: action, ...rest, ...(form ? { approved: form } : {}) }, signal);
    if (r.unapproved) return { fail: r.changed ? BROWSE_CHANGED : BROWSE_UNAPPROVED };
    return this.withDownloads(r);
  }

  /** An action's answer with its downloads kept, and those that ended while the browser was idle. */
  private async withDownloads(r: BrowseReply): Promise<BrowseReply> {
    const kept = await this.keep(r);
    await this.late;
    const downloads = [...this.ended.splice(0), ...kept];
    return downloads.length ? { ...r, downloads } : r;
  }

  /** The downloads of an answer, each finished one moved into the thread's folder. */
  private async keep(r: BrowseReply): Promise<BrowseDownload[]> {
    const downloads = r.downloads ?? [];
    this.going = downloads.some((d) => d.going);
    for (const d of downloads) {
      if (!d.file) continue;
      try { d.path = this.save ? await this.save(d.file, d.name) : undefined; } catch (err) { d.fail = (err as Error).message; }
      if (!d.path) d.fail ??= "there is nowhere to save it";
      delete d.file;
    }
    return downloads;
  }

  /** Nobody used it for a while: closed, unless a download is still going, which closing would lose. */
  private async idled(): Promise<void> {
    await this.late;
    if (this.waiting.size) return;
    if (this.going) {
      this.going = false;
      const downloads = await this.ask({ op: "downloads" }).then((r) => this.keep(r)).catch((): BrowseDownload[] => []);
      this.ended.push(...downloads.filter((d) => !d.going));
      // Asking set the timer again, as an action that came meanwhile does when it ends.
      if (this.going || this.waiting.size) return;
    }
    await this.close();
  }

  /** Reserve the existing tab until Resume. Cancel closes a viewed page so unfinished input isn't read back. */
  async handover(offer: BrowserOffer): Promise<boolean> {
    await this.follow();
    const child = this.child;
    if (!child || this.manual || this.waiting.size) throw new Error("Open a page and finish other browser actions first.");
    const control = this.manual = new AbortController();
    let viewed = false, resumed = false;
    const exchange = async (op: string, events?: BrowserInput[], size?: BrowserSize) => {
      if (this.child !== child || this.manual !== control) throw new Error("Browser handover ended.");
      const r = await this.ask({ op, events, size }, undefined, control) as BrowseReply & { frame?: BrowserFrame };
      if (!r.frame || r.fail) throw new Error("The browser could not share this page.");
      return r.frame;
    };
    try {
      const { origin } = await exchange("site");
      if (await offer(origin, (events, size) => { viewed = true; return exchange("view", events, size); }, control.signal) && viewed) {
        await exchange("release");
        resumed = true;
      }
      return resumed;
    } finally {
      try { if (viewed && !resumed && this.child === child) await this.close(); }
      finally { this.manual = undefined; }
    }
  }

  /** Closes the browser, letting it write its cookies first. */
  async close(): Promise<void> {
    clearTimeout(this.idle);
    const child = this.child ?? (await this.starting?.catch(() => undefined));
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 8000);
      child.on("close", () => { clearTimeout(timer); resolve(); });
      child.stdin.end();
    });
  }

  private async open(): Promise<BrowserProcess> {
    if (this.child) return this.child;
    this.starting ??= (async () => {
      this.placed = this.place?.();
      const child = await this.start();
      let late = false;
      const ready = new Promise<void>((resolve, reject) => { this.waiting.set(0, { resolve: () => resolve(), reject: (e) => reject(late ? new Error(`the browser didn't start in ${this.limitMs / 1000} seconds`) : e) }); });
      child.stdin.on("error", () => {});
      const decoder = new StringDecoder("utf8"); // a character can be split between two chunks
      child.stdout.on("data", (d: Buffer) => this.read(decoder.write(d)));
      child.on("close", () => {
        if (this.child === child) {
          this.manual?.abort();
          this.child = undefined;
        }
        clearTimeout(this.idle);
        this.buffer = "";
        for (const w of this.waiting.values()) w.reject(new Error("the browser closed"));
        this.waiting.clear();
      });
      const timer = setTimeout(() => { late = true; child.kill("SIGKILL"); }, this.limitMs);
      try { await ready; } finally { clearTimeout(timer); }
      this.child = child;
      return child;
    })().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private read(d: string): void {
    this.buffer += d;
    let i: number;
    while ((i = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, i);
      this.buffer = this.buffer.slice(i + 1);
      let m: BrowseReply & { id?: number; ready?: boolean };
      try { m = JSON.parse(line); } catch { continue; }
      const id = m.ready || (m.id === undefined && m.fail) ? 0 : m.id;
      const w = id === undefined ? undefined : this.waiting.get(id);
      if (!w) {
        // A stopped call's answer: the driver tells of each download once, so they are kept for the next action to say.
        if (m.downloads) this.late = Promise.all([this.late, this.keep(m).then((all) => { this.ended.push(...all.filter((d) => !d.going)); })]);
        continue;
      }
      this.waiting.delete(id!);
      id === 0 && m.fail ? w.reject(new Error(m.fail)) : w.resolve(m);
    }
  }

  private async ask(op: Record<string, unknown>, signal?: AbortSignal, control?: AbortController): Promise<BrowseReply> {
    const child = await this.open();
    if (this.manual !== control || control?.signal.aborted) throw new Error("The browser changed hands.");
    clearTimeout(this.idle);
    const id = this.next++;
    try {
      return await new Promise<BrowseReply>((resolve, reject) => {
        // Past the limit the browser is taken as stuck and closed, so the next call starts a fresh one.
        const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`the browser didn't answer in ${this.limitMs / 1000} seconds and was closed`)); }, this.limitMs);
        const onAbort = () => { this.waiting.delete(id); clearTimeout(timer); reject(new Error("aborted")); };
        signal?.addEventListener("abort", onAbort, { once: true });
        const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
        this.waiting.set(id, { resolve: (r) => { done(); resolve(r); }, reject: (e) => { done(); reject(e); } });
        if (signal?.aborted) return onAbort();
        child.stdin.write(JSON.stringify({ id, ...op }) + "\n");
      });
    } finally {
      // Calls can overlap: only the last to end leaves a timer.
      clearTimeout(this.idle);
      if (this.child && !this.waiting.size) { this.idle = setTimeout(() => { void this.idled(); }, this.idleMs); this.idle.unref?.(); }
    }
  }
}
