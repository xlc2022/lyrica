import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import { sentence, type CommandOutputInfo, saveName } from "../src/api.ts";
import { shortLabel, shortModel } from "../src/ModelLabel.tsx";
import { callLine, tokens } from "../src/CallStats.tsx";
import { clock, dayNumber, fullTime, hourOf, setTimeZone, timeZone, wakeTime } from "../src/ui.tsx";
import { endLine } from "../src/CommandOutput.tsx";
import { apart, sortMedia } from "../src/MediaTools.tsx";
import { fileTarget, findPaths } from "../src/paths.tsx";
import { fromUrl } from "../src/Git.tsx";
import { retryMinutes } from "../src/Panel.tsx";
import { checkName } from "../src/name.ts";

describe("lyricad's reasons as sentences", () => {
  it("capitalizes a phrase, but never a host or other name it starts with", () => {
    expect(sentence("this server has no route to git.example.net")).toBe("This server has no route to git.example.net.");
    expect(sentence("git.example.net didn't answer")).toBe("git.example.net didn't answer.");
    expect(sentence("git.example.net's certificate isn't valid: it has expired")).toBe("git.example.net's certificate isn't valid: it has expired.");
    expect(sentence("100.66.1.2 didn't answer")).toBe("100.66.1.2 didn't answer.");
    expect(sentence("/usr/bin/env runs anything, so it can't be allowed")).toBe("/usr/bin/env runs anything, so it can't be allowed.");
    expect(sentence("that token is sam's, not ada's.")).toBe("That token is sam's, not ada's.");
  });
});

// Principle 1: a model reads as its name, quantisation and host, never as a path.
describe("short model names", () => {
  it("names a split host file by name and quantisation, without folders or shard suffix", () => {
    const label = "shared.Mystria/lyrica/huggingface/peasantsmith/DeepSeek-V4.1-Flash-1214-Maya-GGUF/Maya-S/DeepSeek-V4.1-Flash-1214-Maya-S-IQ2_XXS-00001-of-00006.gguf";
    expect(shortLabel(label)).toBe("DeepSeek V4.1 Flash 1214 Maya S · IQ2_XXS · Mystria");
  });

  it("keeps Unsloth's UD- with its quantisation", () => {
    expect(shortModel("lyrica/huggingface/unsloth/Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-UD-Q4_K_XL.gguf")).toBe("Qwen4 35B A3B · UD-Q4_K_XL");
    expect(shortModel("models/Qwen3-Embedding-0.6B-Q8_0.gguf")).toBe("Qwen3 Embedding 0.6B · Q8_0");
  });

  it("leaves a file without a quantisation, and cloud IDs, as written", () => {
    expect(shortModel("models/qwen.gguf")).toBe("qwen");
    expect(shortLabel("OpenRouter/anthropic/claude-opus-5-5")).toBe("claude-opus-5-5 · OpenRouter");
    expect(shortModel("gpt-6.1-sol")).toBe("gpt-6.1-sol");
  });

  it("shows a recipe or custom name as it is", () => {
    expect(shortModel({ modelId: "a/b-Q4_K_M.gguf", displayName: "Work model" })).toBe("Work model");
  });
});

describe("the request's counts in place of the dots", () => {
  it("says tokens whole below 10,000, then in thousands", () => {
    expect([tokens(812), tokens(9_999), tokens(48_213), tokens(131_072)]).toEqual(["812", "9,999", "48.2k", "131k"]);
  });

  it("shows llama.cpp's read of the new tokens, then what it writes", () => {
    const reading = callLine({ ms: 3_000, prompt: 48_213, cached: 46_001, read: 1_340, readRate: 1_840 }, 3)!;
    expect(reading.text).toBe("Reading 1,340 of 2,212 new · 1,840 tok/s");
    expect(reading.tip).toContain("48.2k prompt tokens, 46.0k from cache");
    expect(callLine({ ms: 9_000, prompt: 48_213, cached: 46_001, read: 2_212, output: 412, outputRate: 38.4, writing: "thinking" }, 9)!.text)
      .toBe("Thinking · 412 tokens · 38.4 tok/s");
  });

  it("falls back to the prompt's estimate and a clock, then a counted output, on a server that says nothing", () => {
    expect(callLine({ ms: 12_000, prompt: 48_213 }, 12)!.text).toBe("Prompt 48.2k · 12 s");
    const counted = callLine({ ms: 15_000, prompt: 48_213, output: 412, counted: true, writing: "tool" }, 15)!;
    expect(counted.text).toBe("Writing a tool call · ≈412 tokens");
    expect(counted.tip).toContain("counted from the text");
  });

  it("leaves the dots while nothing is known", () => {
    expect(callLine({ ms: 100 }, 0)).toBeUndefined();
  });
});

// A message's time in its header line, and the tooltip with the whole date (web/src/ui.tsx).
// The date follows the reader's locale ("11 Oct" or "Oct 11"), so the checks look at its shape.

// Local times, so the checks hold in any time zone.
const at = (month: number, day: number, hour: number, minute: number) => new Date(2026, month - 1, day, hour, minute);

describe("a message's time", () => {
  beforeEach(() => { vi.useFakeTimers({ now: new Date(2026, 9, 12, 16, 0) }); });
  afterEach(() => { vi.useRealTimers(); });

  it("is HH:MM for today, with a leading zero", () => {
    expect(wakeTime(at(10, 12, 14, 32).toISOString())).toBe("14:32");
    expect(wakeTime(at(10, 12, 9, 5).toISOString())).toBe("09:05");
  });

  it("has the day and month before it on another day, even just past midnight", () => {
    const yesterday = wakeTime(at(10, 11, 14, 32).toISOString());
    expect(yesterday).toMatch(/ 14:32$/);
    expect(yesterday).toContain("11");
    const tomorrow = wakeTime(at(10, 13, 0, 1).toISOString());
    expect(tomorrow).toMatch(/ 00:01$/);
    expect(tomorrow).toContain("13");
  });

  it("has the weekday, the whole date and the 24-hour time as its tooltip, whatever the day", () => {
    for (const d of [at(10, 12, 14, 32), at(10, 11, 9, 5), at(1, 3, 23, 59)]) {
      const tip = fullTime(d.toISOString());
      expect(tip).toContain(d.toLocaleDateString([], { weekday: "long" }));
      expect(tip).toContain("2026");
      expect(tip).toContain(String(d.getDate()));
      expect(tip).toMatch(new RegExp(`${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}$`));
    }
  });
});

describe("times in the user's own zone", () => {
  afterEach(() => { setTimeZone(undefined); vi.useRealTimers(); });

  it("shows the clock, the day and the hour where the user is, not where the browser is", () => {
    vi.useFakeTimers({ now: new Date("2026-10-21T23:30:00Z") });
    const iso = "2026-10-21T23:30:00Z";
    setTimeZone("Asia/Tokyo"); // already Thursday 08:30 there
    expect(clock(iso)).toBe("08:30");
    expect(hourOf(iso)).toBe(8);
    expect(wakeTime(iso)).toBe("08:30");
    expect(wakeTime("2026-10-21T12:00:00Z")).toMatch(/21.* 21:00$/); // Wednesday evening there: another day
    expect(dayNumber(iso) - dayNumber("2026-10-21T12:00:00Z")).toBe(1);
    expect(fullTime(iso)).toMatch(/Thursday.*08:30$/);
    setTimeZone("America/Los_Angeles"); // still Wednesday 16:30
    expect(clock(iso)).toBe("16:30");
    expect(dayNumber(iso) - dayNumber("2026-10-21T12:00:00Z")).toBe(0);
    expect(timeZone()).toBe("America/Los_Angeles");
  });
});

describe("command output's end line", () => {
  it("names the agent when it stopped a job itself, and gives any other reason as stored", () => {
    const stopped = (reason?: string) => endLine({ state: "stopped", reason } as CommandOutputInfo);
    expect(stopped("stopped by the agent")).toBe("Stopped by Lyrica");
    expect(stopped("the turn ended")).toBe("Stopped: the turn ended");
  });
});

// The Images and Videos grids' Sort and Auto-name's suggestions kept apart (docs/ux.md §6).

const e = (name: string, modified: string) => ({ name, path: `/workspace/${name}`, modified });
const list = [e("b.png", "2026-11-02T10:00:00Z"), e("a10.png", "2026-11-03T10:00:00Z"), e("a2.png", "2026-11-01T10:00:00Z")];

describe("media sort", () => {
  it("orders by date either way, or by name with numbers read as numbers", () => {
    expect(sortMedia(list, "newest").map((x) => x.name)).toEqual(["a10.png", "b.png", "a2.png"]);
    expect(sortMedia(list, "oldest").map((x) => x.name)).toEqual(["a2.png", "b.png", "a10.png"]);
    expect(sortMedia(list, "name").map((x) => x.name)).toEqual(["a2.png", "a10.png", "b.png"]);
  });

  it("keeps a suggestion apart from another row's in the same folder only", () => {
    const rows = [{ path: "/workspace/x.png", draft: "cat.png" }, { path: "/workspace/sub/y.png", draft: "dog.png" }];
    expect(apart("cat.png", "/workspace", rows)).toBe("cat-2.png");
    expect(apart("dog.png", "/workspace", rows)).toBe("dog.png");
  });
});

// Which paths in a message become links (web/src/paths.tsx).

const paths = (text: string) => findPaths(text).map((p) => p.path);

describe("paths named in a message", () => {
  it("finds a path under the thread's folder, bare or in brackets, quotes or code, without trailing punctuation", () => {
    expect(paths("see /workspace/notes.md.")).toEqual(["/workspace/notes.md"]);
    expect(paths("(/workspace/x) and `/workspace/y`, then \"/workspace/z\"!")).toEqual(["/workspace/x", "/workspace/y", "/workspace/z"]);
    expect(paths("the folder /workspace itself and /workspace/uploads/a b.png")).toEqual(["/workspace", "/workspace/uploads/a"]);
    expect(paths("![tray](/workspace/uploads/tray-a.png)")).toEqual(["/workspace/uploads/tray-a.png"]);
    expect(paths("notes in /shared/sf2-d/build-notes.md.")).toEqual(["/shared/sf2-d/build-notes.md"]);
    expect(paths("the report is /thread-workspaces/web%2Fa1b2/report.md.")).toEqual(["/thread-workspaces/web%2Fa1b2/report.md"]);
  });
  it("leaves another folder's workspace and a URL alone", () => {
    expect(paths("my code is in /home/ada/workspace/app")).toEqual([]);
    expect(paths("~/workspace/notes.md and https://git.example/org/workspace/readme")).toEqual([]);
    expect(paths("/workspaces/app and /workspace-old/x")).toEqual([]);
    expect(paths("/home/ada/shared/x and /shared-old/y")).toEqual([]);
    expect(paths("/thread-workspaces alone and /home/ada/thread-workspaces/x")).toEqual([]);
  });
});

describe("a repository's pasted URL", () => {
  it("names the repository from any of its pages, and keeps a nested name on another kind of host", () => {
    const accounts = [{ name: "gh", kind: "github", host: "github.com" }, { name: "lab", kind: "other", host: "git.example" }] as Parameters<typeof fromUrl>[1];
    expect(fromUrl("https://github.com/ada/site/tree/main", accounts)).toEqual([{ name: "ada/site", account: "gh" }]);
    expect(fromUrl("https://github.com/ada/site.git", accounts)).toEqual([{ name: "ada/site", account: "gh" }]);
    expect(fromUrl("https://git.example/group/team/site.git/", accounts)).toEqual([{ name: "group/team/site", account: "lab" }]);
    expect(fromUrl("https://github.com/ada", accounts)).toEqual([]);
  });
});

describe("a markdown link to a file", () => {
  it("opens the file it names: absolute as it is, relative against the thread's folder", () => {
    expect(fileTarget("/shared/sf2-d/moonbridge-garden.html")).toBe("/shared/sf2-d/moonbridge-garden.html");
    expect(fileTarget("./sf2-d/build-notes.md")).toBe("/workspace/sf2-d/build-notes.md");
    expect(fileTarget("site/a%20b.html#top")).toBe("/workspace/site/a b.html");
    expect(fileTarget("../../shared/x.png")).toBe("/shared/x.png");
    // A thread's part of /shared is named by its encoded id: %2F stays, or the link leads to a folder that isn't there.
    expect(fileTarget("/workspace/shared/web%2F20cfd56f/a%20b.md")).toBe("/workspace/shared/web%2F20cfd56f/a b.md");
    expect(fileTarget("/thread-workspaces/web%2Fa1b2/report.md")).toBe("/thread-workspaces/web%2Fa1b2/report.md");
    expect(fileTarget("/shared/web%252F20cfd56f/x.md")).toBe("/shared/web%2F20cfd56f/x.md");
    expect(fileTarget("file:///home/ada/notes.md")).toBe("/home/ada/notes.md");
  });
  it("leaves a URL, an anchor and Lyrica's own links alone", () => {
    for (const h of ["https://example.com/a.html", "mailto:ada@example.com", "#/u/1/t/general/x", "#top", "//cdn.example/x.js", "", undefined]) expect(fileTarget(h)).toBeUndefined();
  });
});

describe("retryMinutes", () => {
  it("rounds the limiter's seconds up to whole minutes, at least one", () => {
    expect(retryMinutes("too many attempts; try again in 30 s")).toBe(1);
    expect(retryMinutes("too many attempts; try again in 61 s")).toBe(2);
    expect(retryMinutes("too many attempts")).toBe(1);
  });
});

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe("the agent's name", () => {
  it("trims a name and counts Unicode code points", () => {
    expect(checkName("  Lyrica  ")).toBe("Lyrica");
    expect(checkName("🌙".repeat(40))).toBe("🌙".repeat(40));
    expect(() => checkName("🌙".repeat(41))).toThrow("1 to 40 characters");
  });

  it("refuses empty names and controls or line separators inside a name", () => {
    for (const name of ["", "   ", "x".repeat(41), "Ly\n rica", "Ly\t rica", "Ly\u0000rica", "Ly\u0085rica", "Ly\u2028rica", "Ly\u2029rica"]) {
      expect(() => checkName(name)).toThrow();
    }
    expect(checkName("\nLyrica\n")).toBe("Lyrica");
  });

  it("saves through the existing administrator endpoint", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ name: "Lyrica" }), { status: 200 }));
    globalThis.fetch = fetch;
    expect(await saveName("user/one", "Lyrica")).toEqual({ name: "Lyrica" });
    expect(fetch).toHaveBeenCalledWith("/api/u/user%2Fone/admin/name", expect.objectContaining({ method: "PUT", body: JSON.stringify({ name: "Lyrica" }) }));
  });
});
