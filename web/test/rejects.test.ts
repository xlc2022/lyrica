import { describe, expect, it } from "vitest";
import type { MessagePart } from "../src/api.ts";
import { rejectedPath, sortImages, type TurnEntry } from "../src/rejects.ts";

const A = "/workspace/images/aaaaaaaa-0000-0000-0000-000000000000.png";
const B = "/workspace/images/bbbbbbbb-0000-0000-0000-000000000000.png";
const C = "/workspace/images/cccccccc-0000-0000-0000-000000000000.png";
const made = (path: string, model = "Flux"): MessagePart => ({ type: "image", paths: [path], model, tier: "fast" });
const tool = (id: string, args: unknown, isError = false): MessagePart => ({ type: "tool", toolCallId: id, name: "image", args, result: "ok", isError });
const agent = (key: string, ...parts: MessagePart[]): TurnEntry => ({ key, parts });
const user = (key: string): TurnEntry => ({ key, user: true });

describe("the agent's rejected image attempts", () => {
  it("folds a turn's rejects into one group where the first was, and shows the last attempt on its own", () => {
    const out = sortImages([user("u"), agent("1", made(A)), agent("2", tool("r1", { action: "reject", images: [A] })), agent("3", made(B)),
      agent("4", tool("r2", { action: "reject", images: ["images/bbbbbbbb-0000-0000-0000-000000000000.png"] })), agent("5", made(C))]);
    expect(out.get("1")!.groups.get(0)).toEqual([
      { type: "image", paths: [rejectedPath(A)], model: "Flux", tier: "fast" },
      { type: "image", paths: [rejectedPath(B)], model: "Flux", tier: "fast" },
    ]);
    expect(out.get("1")!.parts.get(0)).toBeNull();
    expect(out.get("3")!.parts.get(0)).toBeNull();
    expect(out.get("3")!.groups.size).toBe(0);
    expect(out.get("5")!.parts.get(0)).toEqual(made(C));
    // The turns from the first attempt through the last rejected one fold under the marker; the kept one's message has nothing before its image, so it stays out whole.
    expect(out.get("1")!.fold).toBe("4");
    expect(out.get("1")!.foldParts).toBeUndefined();
  });

  it("folds no turn when a kept image shares the first attempt's message, and stops a fold before a kept image", () => {
    const both = sortImages([user("u"), agent("1", made(A), made(B)), agent("2", tool("r", { action: "reject", images: [A] }))]);
    expect(both.get("1")!.groups.get(0)).toHaveLength(1);
    expect(both.get("1")!.fold).toBeUndefined();
    // A rejected after B was kept: the fold ends at A's message, before B's.
    const after = sortImages([user("u"), agent("1", made(A)), agent("2", made(B)), agent("3", made(C)), agent("4", tool("r", { action: "reject", images: [A, C] }))]);
    expect(after.get("1")!.groups.get(0)).toHaveLength(2);
    expect(after.get("1")!.fold).toBe("1");
    expect(after.get("2")!.parts.get(0)).toEqual(made(B));
  });

  it("folds the agent's words about the rejects up to the call that made the kept image", () => {
    const text: MessagePart = { type: "text", text: "The shorts came out wrong. Once more." };
    const create = tool("c", { action: "create", prompt: "A lantern" });
    const out = sortImages([user("u"), agent("1", made(A)), agent("2", tool("r", { action: "reject", images: [A] }), text), agent("3", text, create, made(B), { type: "text", text: "That's the one." })]);
    expect(out.get("1")!.fold).toBe("3");
    expect(out.get("1")!.foldParts).toBe(1);
    // With nothing of the agent's before the call, the fold ends at the message before.
    const bare = sortImages([user("u"), agent("1", made(A)), agent("2", tool("r", { action: "reject", images: [A] }), text), agent("3", create, made(B))]);
    expect(bare.get("1")!.fold).toBe("2");
    expect(bare.get("1")!.foldParts).toBeUndefined();
  });

  it("shows a picked earlier attempt last, with its first part's facts, and keeps a failed reject's image in place", () => {
    const out = sortImages([user("u"), agent("1", made(A, "Flux")), agent("2", tool("r", { action: "reject", images: [A] })), agent("3", made(B, "Z-Image")),
      agent("4", tool("x", { action: "reject", images: [B] }, true)),
      agent("5", tool("r2", { action: "reject", images: [B] }), tool("p", { action: "pick", image: rejectedPath(A) }), { type: "image", paths: [A], model: "", picked: true })]);
    expect(out.get("1")!.parts.get(0)).toBeNull();
    expect(out.get("3")!.groups.get(0)).toEqual([{ type: "image", paths: [rejectedPath(B)], model: "Z-Image", tier: "fast" }]);
    expect(out.get("5")!.parts.get(2)).toEqual({ type: "image", paths: [A], model: "Flux", tier: "fast", picked: true });
    // A is picked back, so the group is B's; the fold runs into the pick's message, up to the pick itself.
    expect(out.get("1")!.fold).toBeUndefined();
    expect(out.get("3")!.fold).toBe("5");
    expect(out.get("3")!.foldParts).toBe(1);
  });

  it("keeps each turn's rejects in that turn, and marks them deleted once the agent clears them", () => {
    const out = sortImages([user("u1"), agent("1", made(A)), agent("2", tool("r", { action: "reject", images: [A] })), agent("3", made(B)),
      user("u2"), agent("4", tool("c", { action: "clear_rejected" }))]);
    expect(out.get("1")!.groups.get(0)).toEqual([{ type: "image", paths: [rejectedPath(A)], model: "Flux", tier: "fast", deleted: true }]);
    expect(out.get("3")!.parts.get(0)).toEqual(made(B));
  });
});
