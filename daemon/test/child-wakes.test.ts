import { Memory, Models, Users, Workspace, type Pool } from "@lyrica/core";
import { appendMessage, appendPiMessage, type Delegation, type ThreadContext } from "@lyrica/extension";
import { afterEach, describe, expect, it, vi } from "vitest";
import { freshKeyring, profile } from "../../core/test/helpers.ts";
import { ChildThreads, MAX_WAKE_ROUNDS } from "../src/children.ts";
import type { ThreadHost } from "../src/hosted.ts";

const close: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); for (const fn of close.splice(0)) fn(); });

async function setup(wakeMs = 0) {
  const keyring = await freshKeyring();
  const users = new Users(keyring);
  const user = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
  await users.authenticate("ada", "pw");
  const memory = new Memory(keyring, users);
  const models = new Models(keyring, users);
  const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
  const view = memory.openThreadView(user.id, "general");
  close.push(() => view.close());
  const parent = view.own.createThread({ interface: "web", project: true });
  const child = view.own.createThread({ interface: "web", parent: parent.id, child: true });
  const busy = new Set<string>();
  const wakes: string[] = [];
  const notices: string[] = [];
  const joined: boolean[] = [];
  const replies: string[] = [];
  const sends: string[] = [];
  const waiting = new Set<string>();
  const stops: boolean[] = [];
  let childWakeTurn = false;
  const host = {
    busy: (_u: string, _p: Pool, t: string) => busy.has(t),
    status: (_u: string, _p: Pool, t: string) => waiting.has(t) ? "waiting" : busy.has(t) ? "working" : "idle",
    changed: () => {}, delivered: () => {}, peek: () => undefined, withdrawHeld: () => {},
    get: (_u: string, _p: Pool, t: string) => ({
      get childWakeTurn() { return childWakeTurn; },
      appendParent: (text: string) => { replies.push(text); },
      send: async (text: string) => { busy.add(t); sends.push(text); return { queued: false }; },
      stop: async (withdraw = false) => { busy.delete(t); stops.push(withdraw); },
      wakeChild: async (note?: string) => { childWakeTurn = !note; busy.add(t); wakes.push(t); },
    }),
  } as unknown as ThreadHost;
  let paused = false;
  const children = new ChildThreads({ users, memory, models, workspace, host: () => host,
    // A notice is stored in the parent, as the real delivery stores one into a stored thread or an idle session.
    delegation: { deliver: (ref: { threadId: string }, text: string, d: { joinRunning: boolean }) => { notices.push(text); joined.push(d.joinRunning); appendMessage(view.own, ref.threadId, text, d); } } as unknown as Delegation,
    paused: () => paused, limits: { concurrency: 1 }, wakeMs });
  children.adopt(user.id, "general", child.id, parent.id, undefined);
  const from = { user, pool: "general", threadId: child.id, interface: "web", view } as ThreadContext;
  const flush = async () => { await new Promise<void>(r => setImmediate(r)); };
  const end = () => { busy.delete(parent.id); children.turn(user.id, "general", parent.id, false); children.ended(user.id, "general", parent.id, "done"); };
  const parentFrom = { ...from, threadId: parent.id } as ThreadContext;
  /** The parent's model answers in its running turn: whatever was delivered before this, it has read. */
  const answer = (text = "Noted.", stopReason = "stop") => { appendPiMessage(view.own, parent.id, { role: "assistant", content: [{ type: "text", text }], stopReason, timestamp: Date.now() }); };
  return { children, parentFrom, users, user, parent, child, from, busy, waiting, stops, wakes, answer, notices, joined, replies, sends, host, flush, end, pause: (p: boolean) => { paused = p; } };
}

describe("child wake guards", () => {
  it("a question wakes its project chat once, and resolving withdraws it and clears waiting immediately", async () => {
    const s = await setup();
    const store = s.from.view.own;
    const args = { action: "ask", question: "Which flowers?", options: [{ label: "Tulips", consequence: "Plant bulbs." }, { label: "Roses", consequence: "Plant shrubs." }], recommended: 0 };
    const n = store.nextEntryN(s.child.id);
    store.appendEntry(s.child.id, { piId: "question", role: "assistant", text: "", data: { type: "message", message: { content: [{ type: "toolCall", id: "q", name: "threads", arguments: args }] } } });
    store.askQuestion(s.child.id, n);
    await s.children.asked(s.from);
    await s.flush();
    expect(s.wakes).toEqual([s.parent.id]);
    expect(s.notices).toHaveLength(1);
    const db = s.users.userDb(s.user.id);
    expect(db.prepare("SELECT needs_you FROM child_threads WHERE thread = ?").get(s.child.id)).toEqual({ needs_you: 1 });
    s.children.setResolved(s.user.id, "general", s.child.id, true);
    expect(store.openQuestion(s.child.id)).toBeUndefined();
    expect(store.questions(s.child.id)[0]).toMatchObject({ n, answer: "withdrawn" });
    expect(db.prepare("SELECT needs_you FROM child_threads WHERE thread = ?").get(s.child.id)).toEqual({ needs_you: 0 });
  });

  it("only the person clears an open card: another thread's message is held, and the parent can't stop or resolve it away", async () => {
    const s = await setup();
    const store = s.from.view.own;
    const args = { action: "ask", question: "Download the image?", options: [{ label: "Yes", consequence: "It downloads." }, { label: "No", consequence: "It waits." }], recommended: 0 };
    const n = store.nextEntryN(s.child.id);
    store.appendEntry(s.child.id, { piId: "question", role: "assistant", text: "", data: { type: "message", message: { content: [{ type: "toolCall", id: "q", name: "threads", arguments: args }] } } });
    store.askQuestion(s.child.id, n);
    await s.children.asked(s.from);
    expect(await s.children.message(s.parentFrom, s.child.id, "You have a yes for the whole job.")).toBe("held");
    expect(s.replies).toEqual(["You have a yes for the whole job."]);
    expect(s.sends).toEqual([]);
    expect(store.openQuestion(s.child.id)?.n).toBe(n);
    const db = s.users.userDb(s.user.id);
    expect(db.prepare("SELECT needs_you FROM child_threads WHERE thread = ?").get(s.child.id)).toEqual({ needs_you: 1 });
    await expect(s.children.resolve(s.parentFrom, s.child.id, true)).rejects.toThrow(/only the person can answer it/);
    s.busy.add(s.child.id);
    expect(await s.children.stop(s.parentFrom, s.child.id)).toBe(true);
    expect(s.stops).toEqual([false]);
    expect(store.openQuestion(s.child.id)?.n).toBe(n);
    // The person answers: messages go through again.
    s.children.userWrote(s.user.id, "general", s.child.id);
    expect(db.prepare("SELECT needs_you FROM child_threads WHERE thread = ?").get(s.child.id)).toEqual({ needs_you: 0 });
    expect(await s.children.message(s.parentFrom, s.child.id, "Thanks.")).toBe("started");
    // A permission card waiting holds it the same way.
    s.busy.delete(s.child.id);
    s.waiting.add(s.child.id);
    expect(await s.children.message(s.parentFrom, s.child.id, "Carry on without stopping for cards.")).toBe("held");
    expect(s.sends).toEqual(["Thanks."]);
  });

  it("a bare needsYou is attention: the project chat's reply reaches the thread, settles it, and it may then resolve it", async () => {
    const s = await setup();
    await s.children.message(s.from, "parent", "Which router? The person must say.", { needsYou: true });
    const db = s.users.userDb(s.user.id);
    const waiting = () => (db.prepare("SELECT needs_you FROM child_threads WHERE thread = ?").get(s.child.id) as { needs_you: number }).needs_you;
    expect(waiting()).toBe(1);
    // Another thread of the project reaches it too, and isn't the project chat settling its own request.
    const other = s.parentFrom.view.own.createThread({ interface: "web", parent: s.parent.id, child: true });
    s.children.adopt(s.user.id, "general", other.id, s.parent.id, undefined);
    const otherFrom = { ...s.from, threadId: other.id } as ThreadContext;
    expect(await s.children.message(otherFrom, s.child.id, "DNS moves tonight.")).toBe("started");
    expect(waiting()).toBe(1);
    // No card is open, so the project chat's answer starts a turn and the waiting clears.
    s.busy.delete(s.child.id);
    expect(await s.children.message(s.parentFrom, s.child.id, "Ask her which router.")).toBe("started");
    expect(s.sends).toEqual(["DNS moves tonight.", "Ask her which router."]);
    expect(waiting()).toBe(0);
    s.busy.delete(s.child.id);
    await expect(s.children.resolve(s.parentFrom, s.child.id, true)).resolves.toBeUndefined();
  });

  it("a root step's card holds a thread until the person answers it", async () => {
    const s = await setup();
    const store = s.from.view.own;
    const n = store.nextEntryN(s.child.id);
    store.appendEntry(s.child.id, { piId: "root", role: "assistant", text: "", data: { type: "message", message: { content: [{ type: "toolCall", id: "r", name: "run_as_root", arguments: { machine: "nas", why: "Install the service unit." } }] } } });
    store.askQuestion(s.child.id, n);
    expect(await s.children.message(s.parentFrom, s.child.id, "Yes, run it.")).toBe("held");
    expect(s.replies).toEqual(["Yes, run it."]);
    expect(s.sends).toEqual([]);
    // The person answers: the same reply goes through now.
    s.children.userWrote(s.user.id, "general", s.child.id);
    expect(await s.children.message(s.parentFrom, s.child.id, "Go on then.")).toBe("started");
    expect(s.sends).toEqual(["Go on then."]);
  });

  it("a paused project's chat takes no wake-up, plan-limit resume or job wake until it resumes", async () => {
    const s = await setup();
    const other = s.parentFrom.view.own.createThread({ interface: "web" });
    expect(s.children.mayWake(s.user.id, "general", s.parent.id)).toBe(true);
    s.pause(true);
    expect(s.children.mayWake(s.user.id, "general", s.parent.id)).toBe(false);
    expect(s.children.mayWake(s.user.id, "general", s.child.id)).toBe(false);
    // A thread outside any project isn't held.
    expect(s.children.mayWake(s.user.id, "general", other.id)).toBe(true);
    s.pause(false);
    expect(s.children.mayWake(s.user.id, "general", s.parent.id)).toBe(true);
  });

  it("needsYou waits while paused, then wakes on resume", async () => {
    const s = await setup();
    s.pause(true);
    await s.children.message(s.from, "parent", "Choose the flowers.", { needsYou: true });
    await s.flush();
    expect(s.notices).toHaveLength(1);
    expect(s.wakes).toEqual([]);
    s.pause(false);
    s.children.resume(s.user.id);
    await s.flush();
    expect(s.wakes).toEqual([s.parent.id]);
  });

  it("wakes the parent without a child's slot, and coalesces pending questions", async () => {
    const s = await setup();
    // The one slot is taken by the asking child itself: waiting for it would leave both waiting.
    s.busy.add(s.child.id);
    expect(await s.children.message(s.from, "parent", "First?", { question: true })).toBe("wakes");
    expect(await s.children.message(s.from, "parent", "Second?", { question: true })).toBe("wakes");
    await s.flush();
    expect(s.wakes).toEqual([s.parent.id]);
    expect(await s.children.message(s.from, "parent", "Halfway there.")).toBe("update");
  });

  it("saves a message to an idle thread past the limit, and wakes it when a slot frees", async () => {
    const s = await setup();
    const other = s.parentFrom.view.own.createThread({ interface: "web", parent: s.parent.id, child: true });
    s.children.adopt(s.user.id, "general", other.id, s.parent.id, undefined);
    s.busy.add(other.id);
    expect(await s.children.message(s.parentFrom, s.child.id, "Plant the tulips.")).toBe("queued");
    expect(s.replies).toEqual(["Plant the tulips."]);
    expect(s.sends).toEqual([]);
    s.busy.delete(other.id);
    s.children.turn(s.user.id, "general", other.id, false);
    await s.flush();
    expect(s.wakes).toEqual([s.child.id]);
  });

  it("Lock starts nothing in the slots it frees, and tells the parent of the threads that waited for one", async () => {
    const s = await setup();
    const add = () => { const t = s.parentFrom.view.own.createThread({ interface: "web", parent: s.parent.id, child: true }); s.children.adopt(s.user.id, "general", t.id, s.parent.id, undefined); return t.id; };
    const running = add(), queued = add();
    s.busy.add(running);
    // As `start` leaves a thread past the limit.
    s.users.userDb(s.user.id).prepare("UPDATE child_threads SET queued = 1 WHERE thread = ?").run(queued);
    const queue = (s.children as unknown as { queue: Map<string, object> }).queue;
    queue.set(`${s.user.id}/general/${queued}`, { task: "Plan the beds.", parent: s.parent.id });
    expect(await s.children.message(s.parentFrom, s.child.id, "Plant the tulips.")).toBe("queued");
    await s.children.lock(s.user.id);
    await s.flush();
    expect(s.sends).toEqual([]);
    expect(s.wakes).toEqual([]);
    expect(queue.size).toBe(0);
    expect(s.notices).toEqual([
      expect.stringContaining(`[t:${running}] was stopped`), expect.stringContaining(`[t:${s.child.id}] was stopped`), expect.stringContaining(`[t:${queued}] didn't start before the user locked`),
    ]);
    // After unlock the parent can message it.
    expect(await s.children.message(s.parentFrom, queued, "Plan the beds.")).toBe("started");
  });

  it("wakes on a final report, including a user-started child's turn", async () => {
    const s = await setup();
    await s.children.message(s.from, "parent", "Beds planned.");
    expect(s.wakes).toEqual([]);
    s.children.ended(s.user.id, "general", s.child.id, "done");
    await s.flush();
    expect(s.wakes).toEqual([s.parent.id]);
  });

  it("batches reports close together into one wake, while a question or an error wakes at once", async () => {
    const s = await setup(80);
    // The batch window runs on a faked clock: on a slow runner two reports could take longer than 80 real ms.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const other = s.parentFrom.view.own.createThread({ interface: "web", parent: s.parent.id, child: true });
    s.children.adopt(s.user.id, "general", other.id, s.parent.id, undefined);
    const report = async (from: ThreadContext, text: string) => {
      await s.children.message(from, "parent", text);
      s.children.ended(s.user.id, "general", from.threadId, "done");
      await s.flush();
    };
    const otherFrom = { ...s.from, threadId: other.id } as ThreadContext;
    await report(s.from, "Beds planned.");
    await report(otherFrom, "Seeds ordered.");
    expect(s.wakes).toEqual([]);
    await vi.advanceTimersByTimeAsync(80);
    expect(s.wakes).toEqual([s.parent.id]);
    // A report during that wake's turn doesn't join it (a model call of its own): it wakes the parent again after, batched.
    await report(s.from, "Beds dug.");
    expect(s.joined.at(-1)).toBe(false);
    s.end();
    expect(s.wakes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(80);
    expect(s.wakes).toHaveLength(2);
    s.end();
    // A question wakes at once, and joins a running wake's turn.
    expect(await s.children.message(otherFrom, "parent", "Which seeds?", { question: true })).toBe("wakes");
    await s.flush();
    expect(s.wakes).toHaveLength(3);
    await s.children.message(s.from, "parent", "Tulips or roses?", { question: true });
    expect(s.joined.at(-1)).toBe(true);
  });

  it("never wakes the parent for notices its turn already answered", async () => {
    const s = await setup(80);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    // The person is talking in the project chat: a child's report lands in that turn, which answers it.
    s.busy.add(s.parent.id);
    await s.children.message(s.from, "parent", "Beds planned.");
    s.answer();
    s.children.ended(s.user.id, "general", s.child.id, "done");
    s.end();
    await vi.advanceTimersByTimeAsync(80);
    expect(s.wakes).toEqual([]);
    // A turn that failed after the notice didn't answer it: that one wakes.
    s.busy.add(s.parent.id);
    await s.children.message(s.from, "parent", "Seeds ordered.");
    s.answer("", "error");
    s.children.ended(s.user.id, "general", s.child.id, "done");
    s.end();
    await vi.advanceTimersByTimeAsync(80);
    expect(s.wakes).toEqual([s.parent.id]);
    // A report during that wake's turn lands before its next step, which answers it: no second wake after.
    await s.children.message(s.from, "parent", "Beds dug.");
    s.answer();
    s.children.ended(s.user.id, "general", s.child.id, "done");
    s.end();
    await vi.advanceTimersByTimeAsync(80);
    expect(s.wakes).toHaveLength(1);
  });

  it("a bad end wakes once until the user writes in the child", async () => {
    const s = await setup();
    const fail = async () => {
      await s.children.message(s.parentFrom, s.child.id, "Try the task.");
      s.busy.delete(s.child.id);
      s.children.ended(s.user.id, "general", s.child.id, "error");
      await s.flush();
    };
    await fail();
    expect(s.wakes).toHaveLength(1);
    s.end();
    await fail();
    expect(s.wakes).toHaveLength(1);
    expect(s.notices).toHaveLength(1);
    s.children.userWrote(s.user.id, "general", s.child.id);
    await fail();
    expect(s.wakes).toHaveLength(2);
  });

  it("a queued child that did not start before restart wakes its parent", async () => {
    const s = await setup();
    const db = s.users.userDb(s.user.id);
    db.prepare("UPDATE child_threads SET queued = 1 WHERE thread = ?").run(s.child.id);
    s.children.recover(s.user.id);
    await s.flush();
    expect(s.notices[0]).toContain("didn't start");
    expect(s.wakes).toEqual([s.parent.id]);
    s.children.recover(s.user.id);
    expect(s.notices).toHaveLength(1);
  });

  it("a woken parent's answer starts the child, for a few rounds until the person writes", async () => {
    const s = await setup();
    const round = async (n: number) => {
      await s.children.message(s.from, "parent", `Question ${n}?`, { question: true });
      await s.flush();
      const d = await s.children.message(s.parentFrom, s.child.id, `Answer ${n}.`);
      s.busy.delete(s.child.id);
      s.children.turn(s.user.id, "general", s.child.id, false);
      s.end();
      return d;
    };
    for (let n = 1; n <= MAX_WAKE_ROUNDS; n++) expect(await round(n)).toBe("started");
    expect(await round(MAX_WAKE_ROUNDS + 1)).toBe("saved");
    expect(s.replies).toEqual([`Answer ${MAX_WAKE_ROUNDS + 1}.`]);
    s.children.userWrote(s.user.id, "general", s.parent.id);
    expect(await round(MAX_WAKE_ROUNDS + 2)).toBe("started");
    expect(s.sends).toHaveLength(MAX_WAKE_ROUNDS + 1);
  });

  it("waits while the daemon drains, then starts one pending wake", async () => {
    const s = await setup();
    s.host.draining = true;
    await s.children.message(s.from, "parent", "Which flowers?", { question: true });
    expect(s.wakes).toEqual([]);
    s.host.draining = false;
    s.children.drainWakes();
    await s.flush();
    expect(s.wakes).toEqual([s.parent.id]);
  });

});
