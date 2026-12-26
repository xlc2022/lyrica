// A thread's unsent text while the page holds it: one copy per thread, whichever message boxes show it, kept in step
// with the draft on lyricad. It outlives its boxes for as long as something is still on its way (a send, an upload, a
// save to try again), so text a refused send gives back is kept though the thread has been left. In memory only,
// never in the browser's storage.
import { draft as loadDraft, HttpError, saveDraft } from "./api.ts";

const SAVE_AFTER_MS = 1000;
const RETRY_MS = 3000;
const RETRY_MAX_MS = 60_000;

/** `above`: text came in over what was there, so a caret keeps its distance from the end. */
export type DraftChange = "text" | "above" | "problem";

const held = new Map<string, Draft>();

/** The unsent text of the thread at `base`. */
export function draftOf(base: string): Draft {
  let d = held.get(base);
  if (!d) held.set(base, d = new Draft(base));
  return d;
}

// Leaving the page can't wait for an earlier save.
if (typeof addEventListener === "function") addEventListener("pagehide", () => { for (const d of held.values()) d.save(true); });

export class Draft {
  #text = "";
  /** What lyricad holds; unknown until it has been loaded, and nothing is saved over it until then. */
  #stored: string | undefined;
  #loading = false;
  #boxes = new Set<(change: DraftChange) => void>();
  /** Sends and uploads whose outcome may still change the text. */
  #holds = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #saves: Promise<unknown> = Promise.resolve();
  #saving = 0;
  #failures = 0;
  /** The last load or save was refused for good (logged out, gone, too long): the same request would be again. */
  #refused = false;
  /** Why the text couldn't be loaded or saved, until it is. */
  problem = "";

  constructor(readonly base: string) {}

  get text(): string { return this.#text; }
  get loaded(): boolean { return this.#stored !== undefined; }
  /** What lyricad holds, as far as this page knows. */
  get stored(): string | undefined { return this.#stored; }

  /** A box shows the text: loads the stored one the first time. */
  subscribe = (box: (change: DraftChange) => void): (() => void) => {
    held.set(this.base, this);
    this.#boxes.add(box);
    if (!this.loaded) this.#load();
    return () => {
      this.#boxes.delete(box);
      this.save();
      this.#release();
    };
  };

  set(next: string | ((text: string) => string)): void {
    this.#change(typeof next === "function" ? next(this.#text) : next, "text");
  }

  /** Text that comes back to the box goes above what was typed meanwhile. */
  handBack(text: string): void { if (text) this.#above(text, "\n\n"); }

  /** Keeps the text here until the returned function is called, whether or not a box shows it. */
  hold(): () => void {
    held.set(this.base, this);
    this.#holds++;
    let done = false;
    return () => { if (!done) { done = true; this.#holds--; this.#release(); } };
  }

  /**
   * Takes the text to send it with `send`, which gets the draft lyricad holds (the send clears that) and answers
   * whether it was taken. Refused, the text comes back.
   */
  async send(text: string, send: (draft?: string) => Promise<boolean>): Promise<void> {
    const release = this.hold();
    this.#wait();
    const before = this.#stored;
    if (this.loaded) this.#stored = "";
    this.#change("", "text");
    try {
      await this.#saves; // an earlier save lands before the send clears it
      if (!(await send(before))) {
        if (this.#stored === "") this.#stored = before;
        this.handBack(text);
      }
    } finally { release(); }
  }

  /** Saves now what waits to be saved. `leaving`: the page is going, so the request must outlive it. */
  save(leaving = false): void {
    if (!this.loaded) return;
    this.#wait();
    const text = this.#text;
    const before = this.#stored;
    if (before === text) return;
    this.#refused = false;
    this.#stored = text;
    this.#saving++;
    const saved = () => { this.#failures = 0; this.#report(""); };
    const failed = (e: Error) => {
      // A later save, or a send, has moved on from this text.
      if (this.#stored !== text) return;
      this.#stored = before;
      this.#report(e.message);
      if (passing(e)) this.#wait(() => this.save(), this.#backOff());
      else this.#refused = true;
    };
    const settled = () => { this.#saving--; this.#release(); };
    // Browsers cap a keepalive body at 64 KB, so a draft near the limit may not save on leaving; the blur and timed saves still have it.
    if (leaving) void saveDraft(this.base, text, true).then(saved, failed).finally(settled);
    else this.#saves = this.#saves.then(() => saveDraft(this.base, text)).then(saved, failed).finally(settled);
  }

  #load(): void {
    if (this.#loading) return;
    this.#loading = true;
    this.#refused = false;
    this.#wait();
    loadDraft(this.base).then((d) => {
      this.#loading = false;
      this.#failures = 0;
      this.#stored = d.text;
      this.#report("");
      if (d.text) this.#above(d.text.replace(/\n$/, ""), "\n", d.text);
      else this.#change(this.#text, "text");
      this.#release();
    }, (e: Error) => {
      this.#loading = false;
      this.#report(`This thread's unsent text didn't load: ${e.message}`);
      if (passing(e)) this.#wait(() => this.#load(), this.#backOff());
      else this.#refused = true;
      this.#release();
    });
  }

  #above(text: string, gap: string, alone = text): void {
    if (this.#text) this.#change(`${text}${gap}${this.#text}`, "above");
    else this.#change(alone, "text");
  }

  #change(text: string, change: DraftChange): void {
    const changed = text !== this.#text;
    this.#text = text;
    if (changed) for (const box of [...this.#boxes]) box(change);
    if (!this.loaded) {
      if (!this.#timer && !this.#refused) this.#load();
    } else if (text === this.#stored) this.#wait();
    else this.#wait(() => this.save(), SAVE_AFTER_MS);
  }

  /** One request waits at a time; without one, none does. */
  #wait(next?: () => void, ms = 0): void {
    clearTimeout(this.#timer);
    this.#timer = next && setTimeout(() => { this.#timer = undefined; next(); }, ms);
  }

  #backOff(): number { return Math.min(RETRY_MS * 2 ** this.#failures++, RETRY_MAX_MS); }

  #report(problem: string): void {
    if (problem === this.problem) return;
    this.problem = problem;
    for (const box of [...this.#boxes]) box("problem");
  }

  /** Forgotten once no box shows it and nothing is on its way; text that can't be saved for good goes too, as after a logout. */
  #release(): void {
    if (this.#boxes.size || this.#holds || this.#saving || this.#loading) return;
    const unsaved = this.loaded ? this.#text !== this.#stored : !!this.#text;
    if (unsaved && !this.#refused) return;
    this.#wait();
    if (held.get(this.base) === this) held.delete(this.base);
  }
}

/** Whether a failure may pass by itself: lyricad out of reach, busy or restarting. */
function passing(e: Error): boolean { return !(e instanceof HttpError) || e.status === 0 || e.status >= 500 || !!e.updating; }
