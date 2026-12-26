import { describe, expect, it } from "vitest";
import { sameText } from "../src/memory.ts";
import { givenText, ownText, textToolCalls } from "../src/repair.ts";
import { hasTextCall } from "../src/turn-tools.ts";
import { removalLines, commits } from "../src/workspace.ts";

// Model replies and command output reach these on lyricad's thread; each
// crafted 64 KB input here took a second or more before it was made linear.

const fill = (unit: string, end = "") => unit.repeat(Math.ceil(65536 / unit.length)) + end;
const quick = (run: () => unknown) => {
  const started = performance.now();
  run();
  expect(performance.now() - started).toBeLessThan(300);
};

describe("text patterns over crafted input", () => {
  it("compares notes quickly", () => quick(() => sameText(fill("["), fill("{user"))));

  it("looks for a tool call written as text quickly in a reply that repeats its opening tag", () => {
    // The local reply cap is far above 64 KB, and this took 20 seconds.
    for (const tag of ["<tool_call>\n", "<function=bash>\n"]) quick(() => expect(hasTextCall(tag.repeat(65_536))).toBe(false));
  });

  it("tells a repeated call from the agent's own quickly, in a reply and a conversation made of tags and escapes", () => {
    const given = fill('\\\\"\\n&lt;&<function=bash>');
    quick(() => givenText([{ role: "user", content: given }]));
    const packed = givenText([{ role: "user", content: given }]);
    for (const reply of [fill("<tool_call>"), fill("<function=bash>"), fill("`<tool_call>"), `<tool_call><function=bash>${fill("<parameter=a1>bash")}`]) quick(() => { ownText(reply, packed); textToolCalls(reply, packed); });
  });

  it("tells a commit quickly, within one part of a command", () => {
    quick(() => commits(fill("t\0git\0", "t")));
    expect(commits("cd x && git -C y commit -m z")).toBe(true);
    expect(commits("git status; echo commit")).toBe(false);
    expect(commits("gitcommit")).toBe(false);
  });

  it("reads saved bundles quickly, split at the last colon-slash", () => {
    quick(() => removalLines("BUNDLE:" + fill(":/", ":")));
    expect(removalLines("x\nBUNDLE:/w/a:/b:/s/a-1.bundle\r\nBUNDLE:/w:/.bundle\nBUNDLE::/x.bundle\nBUNDLE:/w:x.bundle")).toEqual([
      { dir: "/w/a:/b", bundle: "/s/a-1.bundle" }, { dir: "/w", bundle: "/.bundle" }, { dir: "", bundle: "/x.bundle" },
    ]);
  });
});
