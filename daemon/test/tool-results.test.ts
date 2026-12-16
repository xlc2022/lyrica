import { expect, it } from "vitest";
import { markersFor, shortResult, turnRecall } from "../src/messages.ts";
import { WORDS_ONLY } from "@lyrica/extension";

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
