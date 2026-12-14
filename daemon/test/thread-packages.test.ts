// What the nightly sweep takes back from threads whose work has ended (docs/workspace.md, "Dependencies"): a thread
// outside any project never resolves, so its packages go once it has had no turn for AUTO_RESOLVE_DAYS.
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import type { ThreadEvent, ThreadSummary } from "../src/api.ts";
import { sweepPackages } from "../src/sweep.ts";
import { browser, daemon, enc, localModel, login, runtime } from "./helpers.ts";

afterEach(() => vi.restoreAllMocks());

describe("a plain thread's packages", () => {
  it("go after 7 days without a turn, and stay for one that had a turn yesterday", async () => {
    const rt = await runtime();
    const { base, d } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const model = await fakeOpenAI({ label: "local", models: [{ id: "qwen3.8-27b" }] });
    await localModel(ada, rt.ada.id, model.baseUrl);
    const u = `/api/u/${rt.ada.id}`;
    const thread = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Build" })).body;
    const path = `${u}/threads/general/${enc(thread.id)}`;
    model.reply({ text: "Built." });
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    await ada.post(`${path}/messages`, { text: "build it" });
    await stream.until((e: ThreadEvent) => e.type === "turn_end");
    stream.close();

    const children = d.services!.children;
    const day = 86_400_000;
    // Its last turn was "yesterday": kept.
    expect(children.idleWork(rt.ada.id, new Date(Date.now() + day)).map((w) => w.thread)).not.toContain(thread.id);
    // Eight days on: its packages may go.
    const later = new Date(Date.now() + 8 * day);
    expect(children.idleWork(rt.ada.id, later)).toContainEqual({ pool: "general", thread: thread.id });
    // The sweep asks the workspace to remove them, and counts it.
    const removed = vi.spyOn(d.services!.workspace, "removePackages").mockResolvedValue(2);
    const emptied = vi.spyOn(d.services!.workspace, "emptyTmp").mockResolvedValue(true);
    const counts = { snapshots: 0, records: 0, folders: 0, worktrees: 0, packages: 0, caches: 0, stores: 0, failed: 0 };
    const lines: string[] = [];
    vi.spyOn(d.services!.workspace, "trimCache").mockResolvedValue(false);
    vi.spyOn(d.services!.workspace, "collectNix").mockRejectedValue(new Error("No space left on device"));
    await sweepPackages(d.services!, rt.ada.id, later, counts, (l) => lines.push(l));
    expect(removed).toHaveBeenCalledWith({ userId: rt.ada.id, pool: "general", threadId: thread.id });
    // Its lasting /tmp goes with them, started in the same tick as the check, not after a removal that can take minutes.
    expect(emptied).toHaveBeenCalledWith({ userId: rt.ada.id, pool: "general", threadId: thread.id });
    removed.mockClear();
    emptied.mockClear();
    let release = () => {};
    removed.mockImplementation(() => new Promise((r) => { release = () => r(1); }));
    const slow = sweepPackages(d.services!, rt.ada.id, later, { ...counts }, () => {});
    await vi.waitFor(() => expect(removed).toHaveBeenCalled());
    expect(emptied).toHaveBeenCalled();
    release();
    await slow;
    removed.mockResolvedValue(2);
    expect(counts).toMatchObject({ packages: 1, caches: 0, stores: 0, failed: 2 });
    // A failure is logged with its reason, never a path or a name.
    expect(lines).toEqual(["sweep: collecting a Nix store's garbage failed: No space left on device", "sweep: collecting a Nix store's garbage failed: No space left on device"]);
    // A thread that started a turn after the list was made is asked again just before its removal, and skipped.
    removed.mockClear();
    emptied.mockClear();
    const real = children.idleWork.bind(children);
    vi.spyOn(children, "idleWork").mockImplementation((user, at, only) => (only ? [] : real(user, at)));
    await sweepPackages(d.services!, rt.ada.id, later, { ...counts, packages: 0, failed: 0 }, () => {});
    expect(removed).not.toHaveBeenCalled();
    expect(emptied).not.toHaveBeenCalled();
  });
});
