import { describe, expect, it } from "vitest";
import { plainError, replyError, TOO_LARGE_ERROR, toMessages, markersFor, shortResult, turnRecall, turnNoticeEvent, imagePart, noticeEvent, toolEndEvent, videoPart } from "../src/messages.ts";
import { PAID_FALLBACK, WORDS_ONLY, EMPTY_REPLY, EMPTY_REPLY_NOTICE, TURN_TOOL_NOTICE, DELEGATE_MESSAGE } from "@lyrica/extension";

describe("a reply's error in plain words", () => {
  it("shows a server's JSON error as its message alone", () => {
    expect(plainError('503: {"code":"busy","message":"The GPU is busy with a chat model."}')).toBe("The GPU is busy with a chat model.");
    expect(plainError('400 {"error":{"code":"invalid","message":"messages is missing."}}')).toBe("messages is missing.");
    expect(plainError("500: {not json}")).toBe("500: {not json}");
    expect(plainError("Something else went wrong.")).toBe("Something else went wrong.");
  });

  it("says what to do when a reply's request was too large for the server, whoever refused it", () => {
    // The model host's refusal before 413, its 413, Anthropic's and a proxy's.
    for (const m of ['400 {"error":{"code":"invalid","message":"The request is too large."}}', "413 The request is larger than the model host takes (64 MiB).",
      "413 status code (no body)", '{"type":"error","error":{"type":"request_too_large"}}', "Request Entity Too Large"]) expect(replyError(m)).toBe(TOO_LARGE_ERROR);
    expect(replyError('400 {"error":{"code":"invalid","message":"messages is missing."}}')).toBe("messages is missing.");
  });

  it("says why a model couldn't load, not that the request was too large", () => {
    const reason = "This model needs about 30.0 GB on GPU 0; it has 48.0 GB, of which 0.0 GB is pinned and 24.0 GB is used by other programs and 0.5 GB is kept free.";
    for (const m of [`507 ${reason}`, `507 {"error":{"code":"too_big","message":"${reason}"}}`]) expect(replyError(m)).toBe(`The model couldn't load: ${reason}`);
    expect(replyError("507 A context of 131072 tokens needs about 2.1 GB more than GPU 1 has; lower the context length."))
      .toBe("The model couldn't load: A context of 131072 tokens needs about 2.1 GB more than GPU 1 has; lower the context length.");
  });
});

const said = (text: string) => ({ type: "message", message: { role: "user", content: text } });
const reply = (content: unknown[]) => ({ type: "message", message: { role: "assistant", content, model: "paid/thinker", stopReason: "stop" } });

it("puts a paid fallback's line under the turn's last reply, and only that turn's", () => {
  const entries = [
    { type: "custom", customType: PAID_FALLBACK, data: { model: "router/paid/thinker", from: "router/free/thinker:free", reason: "it no longer exists" } },
    said("Hello"),
    reply([{ type: "toolCall", id: "c1", name: "recall", arguments: {} }]),
    { type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "recall", content: "nothing" } },
    reply([{ type: "text", text: "Hi." }]),
    said("Again"),
    reply([{ type: "text", text: "Hi again." }]),
  ].map((data, i) => ({ n: i + 1, createdAt: "2026-10-21", data }));
  const replies = toMessages("web/a", "general", entries).filter((m) => m.role === "assistant");
  expect(replies.map((m) => m.paid)).toEqual([undefined, "router/paid/thinker costs money. It answered because router/free/thinker:free was skipped (no longer exists).", undefined]);
});

it("keeps one line per turn when Pi retries, and drops it when the retry lands on a free model", () => {
  const paid = (from: string) => ({ type: "custom", customType: PAID_FALLBACK, data: { model: "router/paid/thinker", from, reason: "it no longer exists" } });
  const failed = { type: "message", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "connection reset" } };
  const entries = [
    paid("gpu/a"), said("One"), failed, paid("gpu/b"), reply([{ type: "text", text: "First." }]),
    paid("gpu/c"), said("Two"), failed, { type: "custom", customType: PAID_FALLBACK, data: { cleared: true } }, reply([{ type: "text", text: "Second." }]),
    paid("gpu/d"), said("Three"), reply([{ type: "text", text: "Third." }]),
  ].map((data, i) => ({ n: i + 1, createdAt: "2026-10-21", data }));
  const lines = toMessages("web/a", "general", entries).filter((m) => m.role === "assistant").map((m) => m.paid?.match(/gpu\/\w/)?.[0]);
  expect(lines).toEqual([undefined, "gpu/b", undefined, undefined, "gpu/d"]);
});

it("keeps a tool's first lines, and more of a read so its card can show the file", () => {
  const lines = Array.from({ length: 100 }, (_, i) => `    line ${i}`).join("\n");
  const content = [{ type: "text", text: lines }];
  expect(shortResult(content, "bash")).toBe(`${lines.split("\n").slice(0, 6).join("\n")}…`);
  const read = shortResult(content, "read");
  expect(read).toBe(`${lines.split("\n").slice(0, 60).join("\n")}…`);
  expect(read.startsWith("    line 0\n    line 1")).toBe(true);
  expect(shortResult([{ type: "text", text: "x".repeat(7000) }], "read")).toHaveLength(6001);
});

it("keeps a failed command's last line under its cut output, so its row says why", () => {
  // A machine check whose last program wasn't there: the first lines, then the exit line.
  const text = ["=== uname ===", "Linux nautica", "=== os-release ===", 'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"', 'NAME="Debian GNU/Linux"', 'VERSION_ID="13"', "=== docker ps ===", "bash: line 1: docker: command not found", "", "Command exited with code 127"].join("\n");
  const short = shortResult([{ type: "text", text }], "bash", true);
  expect(short).toBe(`${text.split("\n").slice(0, 6).join("\n")}…\nCommand exited with code 127`);
  expect(shortResult([{ type: "text", text }], "bash")).toBe(`${text.split("\n").slice(0, 6).join("\n")}…`);
});

it("marks a memory read where it was found, and nothing for a read that found nothing", () => {
  // A private thread opening a general memory by its bare ID: the marker links to general memory, not to a private memory that isn't there.
  expect(markersFor("read_memory", { id: "e:web/ab12#3" }, "[general/e:web/ab12#2] user (2026-11-19 10:00): photo\n\n[general/e:web/ab12#3] user (2026-11-19 10:01): another"))
    .toEqual([{ type: "recall", ids: ["general/e:web/ab12#3"] }]);
  expect(markersFor("read_memory", { id: "n:20261119-a1b2c3d4" }, "[n:20261119-a1b2c3d4] (note, updated 2026-11-19)\nA note")).toEqual([{ type: "recall", ids: ["n:20261119-a1b2c3d4"] }]);
  expect(markersFor("read_memory", { id: "e:web/gone#1" }, "Nothing found for e:web/gone#1.")).toEqual([]);
});

it("marks the lines remember saved and the lines recall found, and a search made by words only", () => {
  // remember answers one row per line; a refused one makes no marker.
  const saved = "Saved [l:a1b2c3d4] on [p:homelab].\nNot saved (The UPS holds…): a line holds at most 300 characters.\nSaved [l:e5f6a7b8] on [p:tank]. It reads much like [l:00000000]: if it changes that line, save it again with replaces set to it.";
  expect(markersFor("remember", {}, saved)).toEqual([{ type: "remember", ids: ["l:a1b2c3d4", "l:e5f6a7b8"] }]);
  expect(markersFor("remember", {}, "Not saved (x): no.")).toEqual([]);
  // recall's hits are lines and messages, as formatHit writes them; WORDS_ONLY says no Embeddings model answered.
  const hits = '[l:a1b2c3d4] (line on [p:homelab] "Homelab", 2026-12-12) tank is the new server\n[e:web/ab12#3] (entry by Ada, 2026-12-11) at night';
  expect(markersFor("recall", { query: "tank" }, hits)).toEqual([{ type: "recall", ids: ["l:a1b2c3d4", "e:web/ab12#3"], pages: 1 }]);
  expect(markersFor("recall", { query: "tank" }, `${hits}\n\n${WORDS_ONLY}`)).toEqual([{ type: "recall", ids: ["l:a1b2c3d4", "e:web/ab12#3"], pages: 1, words: true }]);
});

it("marks automatic recall from the turn's own record: the lines it found, not the lines shown around them", () => {
  expect(turnRecall({ told: {}, recalled: { lines: ["l:b2", "general/l:d4"], context: ["l:a1", "l:c3"], pages: ["p:bike", "general/p:tea"], words: true, judge: "off" } }))
    .toEqual({ type: "recall", ids: ["l:b2", "general/l:d4"], pages: 2, words: true });
  expect(turnRecall({ told: {}, recalled: { lines: [], context: [], pages: [], judge: "judged" } })).toBeUndefined();
  expect(turnRecall({ told: {} })).toBeUndefined();
});

const text = "Turn stopped after `2500` tool calls.";

it("a stored tool-limit entry comes back as a notice of kind limit, by its kind, not its words", () => {
  const messages = toMessages("web/a", "general", [
    { n: 1, createdAt: "2026-10-12", data: { type: "custom_message", customType: TURN_TOOL_NOTICE, content: text, display: true } },
  ]);
  expect(messages[0]).toMatchObject({ role: "notice", parts: [{ type: "delegation", text, status: "limit" }] });
});

it("a tool-limit entry appended live is emitted as a notice of kind limit", () => {
  expect(turnNoticeEvent(TURN_TOOL_NOTICE, text)).toEqual({ type: "notice", text, status: "limit" });
  expect(turnNoticeEvent("lyrica-turn", text)).toBeUndefined();
});

it("replies with only thinking, twice, fail the turn live and show as that reply's error after reload", () => {
  expect(turnNoticeEvent(EMPTY_REPLY_NOTICE, EMPTY_REPLY)).toEqual({ type: "error", message: EMPTY_REPLY, reply: true });
  const thinking = { role: "assistant", content: [{ type: "thinking", thinking: "planning" }], stopReason: "stop" };
  const messages = toMessages("web/a", "general", [
    { n: 1, createdAt: "2026-10-20", data: { type: "message", message: thinking } },
    { n: 2, createdAt: "2026-10-20", data: { type: "message", message: thinking } },
    { n: 3, createdAt: "2026-10-20", data: { type: "custom_message", customType: EMPTY_REPLY_NOTICE, content: EMPTY_REPLY, display: true } },
  ]);
  expect(messages).toHaveLength(2);
  expect(messages[1]).toMatchObject({ role: "assistant", error: EMPTY_REPLY });
});

const image = { type: "image" as const, paths: ["/workspace/images/result.png"], model: "workstation/Art", tier: "quality" as const };
const details = { image };

describe("image message metadata (principle 1)", () => {
  it("attaches the image part to the assistant message that made the tool call", () => {
    const messages = toMessages("web/a", "general", [
      { n: 1, createdAt: "2026-10-12", data: { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "i1", name: "image", arguments: { action: "create" } }] } } },
      { n: 2, createdAt: "2026-10-12", data: { type: "message", message: { role: "toolResult", toolCallId: "i1", toolName: "image", content: [{ type: "text", text: "Saved result.png." }, { type: "image", data: "bytes", mimeType: "image/png" }], details } } },
    ]);
    expect(messages[0]?.parts).toContainEqual(image);
    expect(JSON.stringify(messages)).not.toContain('"data":"bytes"');
  });
  it("sends image paths/model/tier on tool_end without the image bytes", () => {
    const event = toolEndEvent({ toolCallId: "i1", toolName: "image", isError: false,
      result: { content: [{ type: "text", text: "Saved result.png." }, { type: "image", data: "bytes", mimeType: "image/png" }], details } }, "general");
    expect(event).toMatchObject({ type: "tool_end", image });
    expect(JSON.stringify(event)).not.toContain('"data":"bytes"');
  });
  it("shows a clip's path and facts in stored and live messages, without its bytes or poster", () => {
    const video = { type: "video" as const, path: "/workspace/videos/clip.mp4", model: "workstation/Clip", width: 1280, height: 704, duration: 5.04, audio: false };
    const result = { content: [{ type: "text", text: "Saved clip.mp4. Its first frame:" }, { type: "image", data: "bytes", mimeType: "image/png" }], details: { video } };
    const messages = toMessages("web/a", "general", [
      { n: 1, createdAt: "2026-10-28", data: { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "v1", name: "image", arguments: { action: "video" } }] } } },
      { n: 2, createdAt: "2026-10-28", data: { type: "message", message: { role: "toolResult", toolCallId: "v1", toolName: "image", ...result } } },
    ]);
    expect(messages[0]?.parts).toContainEqual(video);
    const event = toolEndEvent({ toolCallId: "v1", toolName: "image", isError: false, result }, "general");
    expect(event).toMatchObject({ type: "tool_end", video });
    expect(JSON.stringify([messages, event])).not.toContain('"data":"bytes"');
    expect(videoPart("image", { video: { ...video, path: 17 } })).toBeUndefined();
    expect(videoPart("read", { video })).toBeUndefined();
  });
  it("shows a clip made in the background as the agent's under its call's marker, stored and live, and a failed one as a notice", () => {
    const video = { type: "video" as const, path: "/workspace/videos/clip.mp4", model: "workstation/Clip", width: 1280, height: 704, duration: 5.04, audio: false };
    const args = { action: "animate", image: "/workspace/uploads/a.png", prompt: "She waves" };
    const call = { type: "tool", name: "image", toolCallId: "c1:made", args, result: "The clip is ready.", isError: false };
    const messages = toMessages("web/a", "general", [
      { n: 1, createdAt: "2026-10-28", data: { type: "custom_message", customType: DELEGATE_MESSAGE, content: "The clip is ready.", display: true, details: { status: "clip", video, call: { toolCallId: "c1", args }, id: "a" } } },
      { n: 2, createdAt: "2026-10-28", data: { type: "custom_message", customType: DELEGATE_MESSAGE, content: "The clip failed: out of memory", display: true, details: { status: "clip-failed", id: "b" } } },
      // One delivered before clips carried their call: the clip alone.
      { n: 3, createdAt: "2026-10-28", data: { type: "custom_message", customType: DELEGATE_MESSAGE, content: "The clip is ready.", display: true, details: { status: "clip", video, id: "d" } } },
    ]);
    expect(messages.map((m) => [m.role, m.parts])).toEqual([
      ["assistant", [call, video]],
      ["notice", [{ type: "delegation", text: "The clip failed: out of memory", status: "clip-failed" }]],
      ["assistant", [video]],
    ]);
    expect(noticeEvent("The clip is ready.", { status: "clip", video, call: { toolCallId: "c1", args }, id: "c" }, "general"))
      .toMatchObject({ type: "notice", status: "clip", video, call });
  });
  it("ignores malformed metadata and another tool's metadata", () => {
    expect(imagePart("read", details)).toBeUndefined();
    expect(imagePart("image", { image: { ...image, paths: [17] } })).toBeUndefined();
    expect(imagePart("image", { image: { ...image, tier: "unknown" } })).toBeUndefined();
  });
});

it("projects refusal codes in stored and live markers, without provider text or bytes", () => {
  const imageRefusal = { code: "image_refusal", offeringId: "art", endpointId: "ep" };
  const result = { content: [{ type: "text", text: "Image generation was refused (image_refusal)." }], details: { imageRefusal }, isError: true };
  const messages = toMessages("web/a", "general", [
    { n: 1, createdAt: "2026-10-12", data: { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "i1", name: "image", arguments: { action: "create" } }] } } },
    { n: 2, createdAt: "2026-10-12", data: { type: "message", message: { role: "toolResult", toolCallId: "i1", toolName: "image", ...result } } },
    { n: 3, createdAt: "2026-10-12", data: { type: "custom_message", customType: "lyrica-image-retry", content: result.content, details: { toolCallId: "retry", args: { action: "create" }, result } } },
  ]);
  expect(messages[0]?.parts[0]).toMatchObject({ isError: true, imageRefusal });
  expect(messages[1]?.parts[0]).toMatchObject({ toolCallId: "retry", isError: true, imageRefusal });
  expect(toolEndEvent({ toolCallId: "i1", toolName: "image", isError: true, result }, "general")).toMatchObject({ type: "tool_end", imageRefusal });
});
