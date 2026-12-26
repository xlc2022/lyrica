// One hosted thread's marked messages (from another thread, a look, an answered
// card, or a follow-up moved in with Steer now) on their way into a turn:
// handed to Pi's steering queue while a turn runs, or kept for the next one.

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { FROM_PARENT } from "@lyrica/core";
import type { attachImages } from "@lyrica/extension";

export type ImageContent = Awaited<ReturnType<typeof attachImages>>[number];

/**
 * A marked message (from another thread, or a look) for the running or next
 * turn: `handed` once it is in Pi's steering queue, `prompt` while it is the
 * message a turn starts with.
 */
export interface Steer { text: string; handed: boolean; prompt: boolean; /** The person's own follow-up, moved in with Steer now. */ person?: true; /** Its images are still being read: it isn't handed to a running turn without them. */ reading?: true; /** The images it names, for a model that sees (attach.ts). */ images?: ImageContent[] }

/** The part of an open session the steering reaches. */
type Session = { session: AgentSession };

export class Steering {
  /** Marked messages no turn has taken yet. Never dropped: what no turn takes is kept in the stored thread. */
  private list: Steer[] = [];
  /** Steers in the order they came, while one waits on its images. */
  private chain: Promise<unknown> = Promise.resolve();

  get size(): number { return this.list.length; }

  /** The first waiting, which a turn may start with. */
  first(): Steer | undefined { return this.list[0]; }

  add(s: Steer): void { this.list.push(s); }

  /** False once a turn took it, or it was kept or dropped. */
  has(s: Steer): boolean { return this.list.includes(s); }

  remove(s: Steer): void { this.list = this.list.filter((x) => x !== s); }

  /** Runs `go` after the steers before it, so steers keep their order while one waits on its images. */
  inOrder(go: () => Promise<unknown>): Promise<unknown> {
    const done = this.chain.then(go, go);
    this.chain = done.catch(() => {});
    return done;
  }

  /**
   * Pi takes a steer after the current tool call, or after the reply being
   * written, and stores it as a user message. It goes straight to the
   * agent's queue, so nothing in it is expanded and it is queued at once.
   */
  hand(opened: Session, s: Steer): void {
    s.handed = true;
    opened.session.agent.steer({ role: "user", content: [{ type: "text", text: s.text }, ...s.images ?? []], timestamp: Date.now() });
  }

  /** Marked messages that came while no session was open: Pi takes them after this turn's first message. */
  handWaiting(opened: Session): void {
    for (const s of this.list) if (!s.handed && !s.prompt && !s.reading) this.hand(opened, s);
  }

  /** Pi took a user message: true when it was a marked one, which then leaves the list. */
  took(text: string): boolean {
    const i = this.list.findIndex((s) => (s.handed || s.prompt) && s.text === text);
    if (i < 0) return false;
    this.list.splice(i, 1);
    return true;
  }

  /** A discarded session may already have drained Pi's queue: nothing took those messages yet. */
  unhand(): void { for (const s of this.list) s.handed = false; }

  /** After a turn: the steers it didn't take come out of Pi's queue, to go into the next turn or be kept. */
  untake(opened: Session | undefined): void {
    opened?.session.agent.clearSteeringQueue();
    // A turn's own first message went with it.
    this.list = this.list.filter((s) => !s.prompt);
    this.unhand();
  }

  /** Every marked message still waiting, taken out to be kept in the stored thread. */
  takeAll(): Steer[] { return this.list.splice(0); }

  /** Marked messages from `threads` are dropped (`HostedThread.dropMarked`). */
  dropFrom(threads: ReadonlySet<string>): void {
    this.list = this.list.filter((s) => { const m = FROM_PARENT.exec(s.text); return !m || !threads.has(m[1]!); });
  }
}
