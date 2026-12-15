import { describe, expect, it } from "vitest";
import { isMarker, isPoll, offlineCopyOf, readImage, readText, runKey, sourcesOf, summarizeArgs, type Quiet } from "../src/Messages.tsx";

describe("a part that can fold into a run of tool calls", () => {
  const tool = (name: string, args: unknown, extra: Record<string, unknown> = {}) => ({ type: "tool" as const, toolCallId: "c1", name, args, ...extra });
  it("is the agent's thinking, a recall and an ordinary call, running or done", () => {
    expect(isMarker({ type: "thinking", text: "hm" })).toBe(true);
    expect(isMarker(tool("bash", { command: "ls" }))).toBe(true);
    expect(isMarker(tool("bash", { command: "ls" }, { result: "a\nb", isError: false }))).toBe(true);
  });
  it("is not a card the person answers: a root step once its call returned, or a question, so neither hides inside a run", () => {
    const root = { machine: "box", path: "/home/ada/mark.sh", why: "/etc isn't writable by her account." };
    expect(isMarker(tool("run_as_root", root, { result: "Asked.", isError: false }))).toBe(false);
    expect(isMarker(tool("threads", { action: "ask", question: "Which scope?", options: [], recommended: 0 }, { result: "Asked.", isError: false }))).toBe(false);
  });
  it("is a root step still running, or one refused, which is an error line", () => {
    expect(isMarker(tool("run_as_root", { machine: "box", path: "mark.sh", why: "x" }))).toBe(true);
    expect(isMarker(tool("run_as_root", { machine: "box", path: "mark.sh", why: "x" }, { result: "the path must be absolute", isError: true }))).toBe(true);
  });
});

describe("a tool call's marker line", () => {
  it("is empty for a call the agent is still writing, and the main argument once it runs", () => {
    expect(summarizeArgs({})).toBe("");
    expect(summarizeArgs({ machine: "nas" })).toBe("");
    expect(summarizeArgs({ command: "ls -la\nmore" })).toBe("ls -la");
    expect(summarizeArgs({ action: "start", vm: "101" })).toBe("start 101");
  });
});

describe("the image a read call previews", () => {
  const read = (args: unknown, result = "Read image file [image/png]", isError = false) =>
    readImage({ type: "tool", toolCallId: "c1", name: "read", args, result, isError });
  it("is the file the agent read as an image, a relative path against the thread's folder", () => {
    expect(read({ path: "/workspace/view2/final_z.png" })).toBe("/workspace/view2/final_z.png");
    expect(read({ path: "view2/final_z.png" })).toBe("/workspace/view2/final_z.png");
    expect(read({ path: "/shared/a.jpg" }, "Read image file [image/jpeg]\n[Current model does not support images.]")).toBe("/shared/a.jpg");
  });
  it("is nothing for text, a failed or running read, a machine's file, a home path or another tool", () => {
    expect(read({ path: "/workspace/notes.md" }, "hello")).toBeUndefined();
    expect(read({ path: "/workspace/a.png" }, "ENOENT", true)).toBeUndefined();
    expect(readImage({ type: "tool", toolCallId: "c1", name: "read", args: { path: "/workspace/a.png" } })).toBeUndefined();
    expect(read({ path: "/home/ada/a.png", machine: "nas" })).toBeUndefined();
    expect(read({ path: "~/a.png" })).toBeUndefined();
    expect(readImage({ type: "tool", toolCallId: "c1", name: "bash", args: { path: "/workspace/a.png" }, result: "Read image file [image/png]" })).toBeUndefined();
  });
});

describe("the text a read call shows", () => {
  const read = (path: string, result: string, extra: Record<string, unknown> = {}) =>
    readText({ type: "tool", toolCallId: "c1", name: "read", args: { path, ...extra }, result, isError: false });
  it("keeps the file's text as it is, takes pi's note off the end, and picks a layout by the name", () => {
    expect(read("src/a.ts", "  if (x) {\n\treturn 1;\n  }")).toEqual({ path: "src/a.ts", text: "  if (x) {\n\treturn 1;\n  }", note: undefined, kind: "code", local: true });
    expect(read("/workspace/notes.md", "# Notes\n\n[Showing lines 1-60 of 900. Use offset=61 to continue.]")).toMatchObject({ text: "# Notes", note: "Showing lines 1-60 of 900", kind: "markdown" });
    expect(read("/workspace/page.html", "<p>hi</p>\n\n[12 more lines in file. Use offset=40 to continue.]")).toMatchObject({ text: "<p>hi</p>", note: "12 more lines in file", kind: "code" });
    expect(read("/var/log/app.log", "line", { machine: "nas" })).toMatchObject({ kind: "wrapped", local: false });
  });
  it("is nothing for an image, a failed read or another tool", () => {
    expect(read("/workspace/a.png", "Read image file [image/png]")).toBeUndefined();
    expect(readText({ type: "tool", toolCallId: "c1", name: "read", args: { path: "a.ts" }, result: "ENOENT", isError: true })).toBeUndefined();
    expect(readText({ type: "tool", toolCallId: "c1", name: "bash", args: { path: "a.ts" }, result: "x" })).toBeUndefined();
  });
});

describe("a call that only waits", () => {
  const bash = (command: string, result?: string, isError = false) => isPoll({ type: "tool", toolCallId: "c1", name: "bash", args: { command }, result, isError });
  const read = (result?: string, isError = false) => isPoll({ type: "tool", toolCallId: "c1", name: "threads", args: { action: "read", id: "t1" }, result, isError });
  it("is a sleep that printed only its echo, running or done, and a thread read or the guard's refusal of one", () => {
    expect(bash("sleep 120 && echo \"done\"", "done\n")).toBe(true);
    expect(bash("sleep 60; echo 'still waiting'", "still waiting")).toBe(true);
    expect(bash("sleep 5m", "")).toBe(true);
    expect(bash("sleep 180 && echo done")).toBe(true);
    expect(read("Working: step 2 of 4")).toBe(true);
    expect(read("You already read this thread twice with these arguments. If it is still working: ...", true)).toBe(true);
  });
  it("is not a sleep that printed something else or failed, a sleep with more after it, or a read that failed otherwise", () => {
    expect(bash("sleep 60 && echo done", "done\nTerminated")).toBe(false);
    expect(bash("sleep 60 && echo done", "done", true)).toBe(false);
    expect(bash("sleep 60 && tail -5 build.log", "ok")).toBe(false);
    expect(bash("sleep 60 && echo $(cat status)", "ready")).toBe(false);
    expect(read("No thread t1.", true)).toBe(false);
    expect(isPoll({ type: "thinking", text: "Let me wait." })).toBe(false);
  });
});

describe("a run of tool calls' identity", () => {
  const call = (id: string) => ({ type: "tool" as const, toolCallId: id, name: "recall", args: {}, result: "", isError: false });
  const run = (keys: string[]): Quiet[] => keys.map((key, i) => ({ key, parts: [call(`c${i + 1}`)], streaming: false }));
  it("stays the same while the live copy's keys shift and the stored copy replaces it, so its box keeps its scroll", () => {
    const live = runKey(run(["live-1", "live-2", "live-3"]));
    expect(runKey(run(["live-0", "live-1", "live-2"]))).toBe(live);
    expect(runKey(run(["e:t#2", "e:t#3", "live-0"]))).toBe(live);
  });
  it("falls back to its first message's key when none of its markers is a tool call", () => {
    expect(runKey([{ key: "live-1", parts: [{ type: "thinking", text: "hm" }], streaming: true }])).toBe("run:live-1");
  });
});

describe("the sources under the agent's reply", () => {
  const fetch = (url: unknown, result?: string, isError = false) =>
    ({ type: "tool" as const, toolCallId: "c", name: "web_fetch", args: { url }, result, isError });
  it("are the pages the agent's web_fetch calls read, once each, with the title the page was headed by", () => {
    const page = "Outside content from https://moths.example/a, not from the user:\n<<<web 0a1b2c3d>>>\n# Moths at night\nhttps://moths.example/a\n\ntext\n<<<end web 0a1b2c3d>>>";
    expect(sourcesOf([
      fetch("https://moths.example/a", page),
      { type: "text", text: "So" },
      fetch("https://moths.example/a", page),
      fetch("https://www.old.example/b", "plain text from before the markers"),
    ])).toEqual([
      { url: "https://moths.example/a", title: "Moths at night", host: "moths.example" },
      { url: "https://www.old.example/b", title: undefined, host: "old.example" },
    ]);
  });
  it("mark a read from the offline copy, name the copy in place of the host, and a picture from it by its name", () => {
    const article = "Outside content from http://127.0.0.1:8889/content/zim/A/Moth (the offline copy of Moths (2026-08)), not from the user:\n<<<web 0a1b2c3d>>>\n# Moth\nhttp://127.0.0.1:8889/content/zim/A/Moth\n\ntext\n<<<end web 0a1b2c3d>>>";
    const wiki = "Outside content from https://en.wikipedia.org/wiki/Moth (the offline copy of Wikipedia (2026-08)), not from the user:\n<<<web 0a1b2c3d>>>\n# Moth\n\ntext\n<<<end web 0a1b2c3d>>>";
    expect(sourcesOf([
      fetch("http://127.0.0.1:8889/content/wikipedia_en_all_maxi_2026-08/I/Luna_moth_%28Actias%29.jpg.webp", "A picture from the offline copy of Wikipedia (2026-08): http://127.0.0.1:8889/content/wikipedia_en_all_maxi_2026-08/I/Luna_moth_%28Actias%29.jpg.webp"),
      fetch("http://127.0.0.1:8889/content/zim/A/Moth", article),
      fetch("https://en.wikipedia.org/wiki/Moth", wiki),
      fetch("http://localhost:8001/status", "plain"),
    ])).toEqual([
      { url: "http://127.0.0.1:8889/content/wikipedia_en_all_maxi_2026-08/I/Luna_moth_%28Actias%29.jpg.webp", title: "Luna moth (Actias)", host: "Offline Wikipedia", local: true, picture: true },
      { url: "http://127.0.0.1:8889/content/zim/A/Moth", title: "Moth", host: "Offline Moths", local: true, offline: true },
      { url: "https://en.wikipedia.org/wiki/Moth", title: "Moth", host: "Offline Wikipedia", offline: true },
      { url: "http://localhost:8001/status", title: undefined, host: "localhost", local: true },
    ]);
  });
  it("are the pages browse showed too, once each, by the address and title it answered with, but not a failed action or a screenshot", () => {
    const shown = (url: string, title: string) => `Outside content from ${url}, not from the user:\n<<<web 0a1b2c3d>>>\n${title}\n${url}\n\n[1] link "Next"\n<<<end web 0a1b2c3d>>>`;
    const browse = (result: string, isError = false) => ({ type: "tool" as const, toolCallId: "b", name: "browse", args: { action: "click", ref: 1 }, result, isError });
    expect(sourcesOf([
      browse(shown("https://www.shop.example/", "Shop")),
      browse(shown("https://www.shop.example/cart", "Your cart")),
      browse(shown("https://www.shop.example/", "Shop")),
      browse(`That number isn't on the page any more.\n${shown("https://www.shop.example/x", "X")}`, true),
      browse("A screenshot of https://www.shop.example/"),
      browse(shown("about:blank", "")),
    ])).toEqual([
      { url: "https://www.shop.example/", title: "Shop", host: "shop.example" },
      { url: "https://www.shop.example/cart", title: "Your cart", host: "shop.example" },
    ]);
    // A read on from an offset starts mid-page: its first line isn't the title, so it gives none.
    const midway = { type: "tool" as const, toolCallId: "r", name: "browse", args: { action: "read", offset: 12000 }, result: shown("https://long.example/", '[41] link "Next"'), isError: false };
    expect(sourcesOf([midway])).toEqual([{ url: "https://long.example/", title: undefined, host: "long.example" }]);
  });
  it("say when a fetch or a search came from the offline copy instead of online", () => {
    expect(offlineCopyOf("Outside content from https://en.wikipedia.org/wiki/Moth (the offline copy of Wikipedia (2026-08)), not from the user:\n<<<web 0a>>>")).toBe("Offline Wikipedia");
    expect(offlineCopyOf("A picture from the offline copy of Wikipedia (2026-08): http://127.0.0.1:8889/content/x/I/a.webp")).toBe("Offline Wikipedia");
    expect(offlineCopyOf("Outside content from a search of the offline copy of Wikipedia (2026-08) for \"V24 engine wikipedia\", not from the user:\n<<<web 0a>>>")).toBe("Offline Wikipedia");
    expect(offlineCopyOf("Outside content from a web search for \"V24 engine\", not from the user:\n<<<web 0a>>>")).toBeUndefined();
    expect(offlineCopyOf("Outside content from https://moths.example/a, not from the user:\n<<<web 0a>>>")).toBeUndefined();
    expect(offlineCopyOf(undefined)).toBeUndefined();
  });
  it("leave out failed and running fetches, other tools and anything that isn't http or https", () => {
    expect(sourcesOf([
      fetch("https://a.example", "Couldn't fetch", true),
      fetch("https://b.example"),
      fetch("javascript:alert(1)", "x"),
      fetch(42, "x"),
      { type: "tool", toolCallId: "c", name: "web_search", args: { query: "q" }, result: "1. A" },
    ])).toEqual([]);
  });
});
