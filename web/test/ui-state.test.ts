import { describe, expect, it } from "vitest";
import { tickStates } from "../src/ui.tsx";
import { reseedDraft } from "../src/library.ts";
import { answers } from "../src/answers.ts";
import type { GitAccountInfo, MachineInfo, McpServerInfo, Message, ThreadStep } from "../src/api.ts";
import { gitState } from "../src/Git.tsx";
import { machineState } from "../src/Machines.tsx";
import { mcpState } from "../src/Mcp.tsx";
import { foldLooks, raisedIn, toldIn } from "../src/looks.ts";
import { join, openContext } from "../src/Voice.tsx";
import { FLYOUT_CLOSE_MS, HOVER_OPEN_MS, flyoutBox, hoverIntent } from "../src/flyout.tsx";
import { checklistOf } from "../src/Checklist.tsx";

// What a confirm's checkboxes send (web/src/ui.tsx): deleting a thread with "Also delete its child thread" ticked must take the child too.

const keep = { label: "Keep memories", ticked: false }, kids = { label: "Also delete its child thread", ticked: true };

describe("a confirm's options", () => {
  it("start at their defaults and keep what the user set", () => {
    expect(tickStates([keep, kids], {})).toEqual([false, true]);
    expect(tickStates([keep, kids], { "Also delete its child thread": false, "Keep memories": true })).toEqual([true, false]);
  });

  it("give an option that appeared after the confirm opened its default, as its checkbox shows it", () => {
    // The thread's child count loaded after Delete… was chosen: the child option wasn't there at first.
    expect(tickStates([keep, kids], { "Keep memories": true })).toEqual([true, true]);
  });
});

// An open copy's serving draft (web/src/library.ts reseedDraft): a change from elsewhere replaces it only while it is untouched.

describe("a copy's serving draft", () => {
  it("starts from the saved settings", () => {
    expect(reseedDraft(undefined, undefined, { contextLength: 65536 })).toEqual({ contextLength: 65536 });
  });

  it("takes a new saved value while untouched, so Save stays off and can't put the old one back", () => {
    const old = { contextLength: 65536, kvCacheType: "q8_0" };
    expect(reseedDraft({ kvCacheType: "q8_0", contextLength: 65536 }, old, { contextLength: 131072, kvCacheType: "q8_0" })).toEqual({ contextLength: 131072, kvCacheType: "q8_0" });
  });

  it("keeps what the user typed", () => {
    const draft = { contextLength: 65536, flashAttention: "on" };
    expect(reseedDraft(draft, { contextLength: 65536 }, { contextLength: 131072 })).toBe(draft);
  });
});

describe("answers to a resource fetched again", () => {
  it("shows an answer while a newer fetch is still on its way, and never an older one after it", () => {
    const o = answers();
    const first = o.send();
    const second = o.send();
    const third = o.send();
    expect(o.take(second)).toBe(true);
    expect(o.take(first)).toBe(false);
    expect(o.take(third)).toBe(true);
  });

  it("shows an error only for the newest fetch", () => {
    const o = answers();
    const first = o.send();
    const second = o.send();
    expect(o.latest(first)).toBe(false);
    expect(o.latest(second)).toBe(true);
  });

  it("drops answers to a resource it has moved on from", () => {
    const o = answers();
    const before = o.send();
    o.reset();
    const after = o.send();
    expect(o.take(before)).toBe(false);
    expect(o.latest(before)).toBe(false);
    expect(o.take(after)).toBe(true);
  });
});

// A private machine, Git account or MCP server whose address has left the user's network is refused until they confirm
// it. The row's state function is what offers that: Off network, with Use anyway only while the refusal stands.

const since = "2026-11-10T10:00:00Z";
const refusedState = { kind: "offNetwork" as const, since };

describe("a row that went off network", () => {
  it("offers Use anyway while refused, and not once the user has accepted it", () => {
    const machine = (over: Partial<MachineInfo>) => ({ name: "vault", kind: "ssh", pool: "private", hostKey: "SHA256:x", offNetwork: false, ...over }) as MachineInfo;
    const account = (over: Partial<GitAccountInfo>) => ({ name: "forge", kind: "forgejo", pool: "private", offNetwork: false, ...over }) as GitAccountInfo;
    const server = (over: Partial<McpServerInfo>) => ({ name: "house", pool: "private", offNetwork: false, ...over }) as McpServerInfo;
    const refused = { tone: "warn", word: "Off network", refused: true };
    const accepted = { tone: "warn", word: "Off network" };
    expect(machineState(machine({ state: refusedState }))).toEqual(refused);
    expect(gitState(account({ state: refusedState }))).toEqual(refused);
    expect(mcpState(server({ state: refusedState }))).toEqual(refused);
    expect(machineState(machine({ offNetwork: true }))).toEqual(accepted);
    expect(gitState(account({ offNetwork: true }))).toEqual(accepted);
    expect(mcpState(server({ offNetwork: true }))).toEqual(accepted);
    // A general one is never refused for it: nothing to confirm.
    expect(machineState(machine({ pool: "general", state: refusedState }))).toEqual(accepted);
    expect(gitState(account({ pool: "general", state: refusedState }))).toBeUndefined();
    expect(mcpState(server({ pool: "general", state: refusedState }))).toBeUndefined();
  });
});

const look = (id: string, from: Extract<Message["from"], { kind: "watching" }>): Message => ({ id, n: 1, createdAt: "", role: "user", from, parts: [{ type: "text", text: "In [t:a]: it posted an update." }] });
const turn = (id: string, ...texts: string[]): Message => ({
  id, n: 2, createdAt: "", role: "assistant",
  parts: texts.map((text, i) => ({ type: "tool" as const, toolCallId: `c${i}`, name: "threads", args: { action: "message", text }, threads: [{ pool: "general" as const, id: `t${i}` }] })),
});

describe("a look at the project's threads", () => {
  it("counts what it told from its own record, and leaves the agent's next turn messages as its own", () => {
    const l = look("l", { kind: "watching", told: [{ threadId: "a", text: "Add tulips." }, { threadId: "b", text: "Stop." }] });
    const { told, folded } = foldLooks([l, turn("t", "Another thing.")], "general");
    expect(told.get("l")).toEqual([
      { threads: [{ pool: "general", id: "a" }], text: "Add tulips." },
      { threads: [{ pool: "general", id: "b" }], text: "Stop." },
    ]);
    expect(folded.size).toBe(0);
  });

  it("shows no told when the look told no thread, even if the agent's next turn messaged one", () => {
    const { told, folded } = foldLooks([look("l", { kind: "watching", told: [] }), turn("t", "Hello.")], "general");
    expect(told.get("l")).toEqual([]);
    expect(folded.size).toBe(0);
  });

  it("counts an older look by the agent's next turn messages, and folds that turn into it", () => {
    const { told, folded } = foldLooks([look("l", { kind: "watching" }), turn("t", "One.", "Two.")], "general");
    expect(told.get("l")?.map((t) => t.text)).toEqual(["One.", "Two."]);
    expect([...folded]).toEqual(["t"]);
  });

  it("reads the told and raised lines of a look's text", () => {
    const text = 'In [t:a]: it posted.\n\nTold [t:b]: "Say \\"hi\\"."\nRaised: "Is this right?"';
    expect(toldIn(text, "general")).toEqual([{ threads: [{ pool: "general", id: "b" }], text: 'Say "hi".' }]);
    expect(raisedIn(text)).toBe("Is this right?");
    expect(raisedIn("In [t:a]: it posted.\n\nTold no thread.")).toBeUndefined();
  });
});

// Dictation's recorder: the microphone's context, and the clip's limit.

class FakeContext {
  static made: number[] = [];
  readonly sampleRate: number;
  closed = false;
  constructor(opts?: { sampleRate?: number }) { this.sampleRate = opts?.sampleRate ?? 48_000; FakeContext.made.push(this.sampleRate); }
  close() { this.closed = true; return Promise.resolve(); }
  createMediaStreamSource() {
    // Firefox: a microphone connects only to a context at the device's own rate.
    if (this.sampleRate !== 48_000) throw Object.assign(new Error("not supported"), { name: "NotSupportedError" });
    return { connect: () => undefined };
  }
}

describe("dictation", () => {
  it("falls back to the default-rate context where the microphone won't connect at 16 kHz", () => {
    FakeContext.made = [];
    const { ctx } = openContext({} as MediaStream, FakeContext);
    expect(FakeContext.made).toEqual([16_000, 48_000]);
    expect(ctx.sampleRate).toBe(48_000);
  });

  it("cuts a clip at ten minutes, at 16 kHz and after resampling", () => {
    const tenMinutes = 600 * 16_000;
    const long = [new Float32Array(tenMinutes), new Float32Array(16_000)];
    expect(join(long, 16_000).length).toBe(tenMinutes);
    const at48 = [new Float32Array(600 * 48_000 + 48_000 * 3)];
    expect(join(at48, 48_000).length).toBe(tenMinutes);
    // A short clip keeps every sample, resampled.
    expect(join([new Float32Array(4800)], 48_000).length).toBe(1600);
  });
});

// Where a flyout goes and when hovering opens or closes it (docs/ux.md §3).

const item = { x: 200, y: 100, width: 220, height: 36 };
const size = { x: 0, y: 0, width: 220, height: 140 };
const view = { width: 1280, height: 800 };

it("opens to the right with its top at the item's", () => {
  expect(flyoutBox(item, size, view)).toEqual({ left: 420, top: 100 });
});

it("flips to the left when there is no room on the right", () => {
  expect(flyoutBox({ ...item, x: 1050 }, size, view)).toEqual({ left: 830, top: 100 });
});

it("shifts up to stay on screen", () => {
  expect(flyoutBox({ ...item, y: 740 }, size, view)).toEqual({ left: 420, top: 652 });
});

it("opens a flyout after the intent delay once the pointer rests on its item", () => {
  expect(hoverIntent("", { kind: "item", key: "project" })).toEqual({ action: "open", key: "project", delay: HOVER_OPEN_MS });
});

it("switches to a sibling's submenu, which closes the open one", () => {
  expect(hoverIntent("share", { kind: "item", key: "group" })).toEqual({ action: "open", key: "group", delay: HOVER_OPEN_MS });
});

it("keeps an open flyout while the pointer moves toward it and rests inside", () => {
  expect(hoverIntent("share", { kind: "flyout" })).toBeNull();
  expect(hoverIntent("share", { kind: "item", key: "share" })).toBeNull();
});

it("closes when the pointer rests on a sibling item, or after it leaves the menu", () => {
  expect(hoverIntent("group", { kind: "item", key: null })).toEqual({ action: "close", delay: HOVER_OPEN_MS });
  expect(hoverIntent("group", { kind: "outside" })).toEqual({ action: "close", delay: FLYOUT_CLOSE_MS });
});

// A thread's checklist on its card and in its header: the count done, and the step the card shows (web/src/Checklist.tsx).

const step = (state: ThreadStep["state"], text: string): ThreadStep => ({ state, text });

describe("a checklist", () => {
  it("counts the done steps out of all of them", () => {
    const { done, total } = checklistOf([step("done", "Read the brief"), step("doing", "Build the card"), step("todo", "Check it on a phone")]);
    expect([done, total]).toEqual([1, 3]);
  });

  it("shows the step under way, even after a later one is done", () => {
    expect(checklistOf([step("done", "Sow"), step("todo", "Water"), step("doing", "Weed"), step("done", "Fence")]).current).toEqual(step("doing", "Weed"));
  });

  it("shows the first to do when none is under way", () => {
    expect(checklistOf([step("done", "Sow"), step("todo", "Water"), step("todo", "Weed")]).current).toEqual(step("todo", "Water"));
  });

  it("shows no step once all are done, and counts nothing in an empty list", () => {
    expect(checklistOf([step("done", "Sow"), step("done", "Water")])).toEqual({ done: 2, total: 2 });
    expect(checklistOf([])).toEqual({ done: 0, total: 0 });
  });
});

// Administration → Status's stale-units operator warning (web/src/StaleUnitsLine.tsx).
describe("stale systemd units warning", () => {
  it("stays silent when up to date, names a single stale unit, and summarizes multiple", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { StaleUnitsLine } = await import("../src/StaleUnitsLine.tsx");
    expect(renderToStaticMarkup(StaleUnitsLine({ units: undefined }))).toBe("");
    expect(renderToStaticMarkup(StaleUnitsLine({ units: [] }))).toBe("");
    expect(renderToStaticMarkup(StaleUnitsLine({ units: ["lyricad.service"] }))).toContain("lyricad.service is older than this release. Run install.sh to update it.");
    expect(renderToStaticMarkup(StaleUnitsLine({ units: ["lyricad.service", "lyrica-update.service"] }))).toContain("Some units are older than this release. Run install.sh to update them.");
  });
});
