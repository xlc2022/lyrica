import { describe, expect, it } from "vitest";
import type { Display, MemoryLink, UserMap } from "../src/api.ts";
import { linkCitations, plainWords, wordDiff, firstWords } from "../src/memory.ts";
import { fromEditable, linkMentions, plainMentions, readableLinks, toEditable } from "../src/mentions.ts";

const show: Display = { theme: "device", sort: "date", showGeneral: true, showPrivate: true, showHidden: false, projects: "all" } as Display;
const links: Record<string, MemoryLink> = {
  "p:garden": { kind: "page", pool: "general", title: "The garden", snippet: "Four beds.", updatedAt: "2026-10-09T10:00:00Z" },
  "l:0a1b2c3d": { kind: "line", pool: "general", snippet: "Seeds arrive Friday.", updatedAt: "2026-10-09T10:00:00Z", origin: "lyrica" },
  "t:web/3f7a2c": { kind: "thread", pool: "general", title: "Garden bed plan", snippet: "", updatedAt: "2026-10-09T10:00:00Z" },
};
const hidePrivate: Display = { ...show, showPrivate: false };
const text = "Seeds arrive Friday [l:0a1b2c3d]. The beds are in [p:garden], planned in [t:web/3f7a2c]; the rest is in [l:00000000] and [private/l:11111111].";

describe("citations in a memory's text", () => {
  it("read as titles and dated marks, never as IDs, and say when a pool is hidden", () => {
    const { markdown, words } = linkCitations(text, "general", "u1", links, show);
    expect(markdown).not.toMatch(/\[[a-z]+:[^\]]+\]\(/);
    expect(markdown).toContain("[The garden](#/u/u1/memory/general/p%3Agarden)");
    expect(markdown).toContain("[Garden bed plan](#/u/u1/t/general/web%2F3f7a2c)");
    expect(markdown).toContain("in a deleted line and a deleted line.");
    expect([...words.values()].find((w) => w.cite)!.text).toMatch(/\d/);
    const hiddenPrivate = linkCitations(text, "general", "u1", links, hidePrivate);
    expect(hiddenPrivate.markdown).toContain("and Private is hidden.");
    expect(hiddenPrivate.markdown).toContain("The garden");
  });
  it("read plainly for a sentence or a difference, with the source marks dropped", () => {
    expect(plainWords(text, "general", links, hidePrivate, "u1")).toBe("Seeds arrive Friday. The beds are in The garden, planned in Garden bed plan; the rest is in a deleted line and Private is hidden.");
    expect(firstWords("Ada wants the cluster off the old NAS. [e:web/3f7a2c#41]")).toBe("Ada wants the cluster off the old NAS.");
    // A page's Markdown reads as plain words: no heading marks, emphasis, ticks or link targets; snake_case stays.
    expect(firstWords("# Ada\n## Food and drink\n- Likes **strong** `oolong` from [the shop](https://x.example) and tea_cakes", 80))
      .toBe("Ada Food and drink Likes strong oolong from the shop and tea_cakes");
    // Too long, it ends with its first sentence if that fits, else at a whole word: never "a clean loc…".
    expect(firstWords("The garden shed has a new lock. The key is under the blue pot by the door.")).toBe("The garden shed has a new lock.");
    expect(firstWords("Sam's backup script lives in a clean local Git repo under /srv/backups with its tests"))
      .toBe("Sam's backup script lives in a clean local Git repo under…");
    expect(firstWords("e.g. the shed, the greenhouse and the long bed by the fence all need new netting")).toBe("e.g. the shed, the greenhouse and the long bed by the fence…");
  });
});

describe("word differences", () => {
  it("join back to either text and mark only what changed", () => {
    const from = "The job runs at 03:00 against nas-old and keeps 30 days.";
    const to = "The job now runs at 03:00 against tank and keeps 14 days.";
    const ops = wordDiff(from, to);
    expect(ops.filter((o) => o.kind !== "ins").map((o) => o.text).join("")).toBe(from);
    expect(ops.filter((o) => o.kind !== "del").map((o) => o.text).join("")).toBe(to);
    expect(ops.filter((o) => o.kind === "del").map((o) => o.text.trim())).toEqual(["nas-old", "30"]);
    expect(ops.filter((o) => o.kind === "ins").map((o) => o.text.trim())).toEqual(["now", "tank", "14"]);
    expect(wordDiff("same words", "same words")).toEqual([{ kind: "same", text: "same words" }]);
    expect(wordDiff("", "new")).toEqual([{ kind: "ins", text: "new" }]);
  });
});

describe("thread mentions in the agent's text", () => {
  it("shows each as its current title, linked; a gone thread as plain text", () => {
    const titles: Record<string, string | null> = { "general/web/aa": "Move [DNS]", "general/web/bb": null };
    const text = "See [t:web/aa], and [e:web/aa#4]; [t:web/bb] ended. Also [t:web/cc].";
    expect(linkMentions(text, "ada", "general", (p, id) => titles[`${p}/${id}`])).toBe(
      "See [Move \\[DNS\\]](#/u/ada/t/general/web%2Faa), and [Move \\[DNS\\]](#/u/ada/t/general/web%2Faa); a forgotten thread ended. "
      + "Also [a thread](#/u/ada/t/general/web%2Fcc).",
    );
  });

  it("follows the pool a mention names", () => {
    expect(linkMentions("[general/t:web/aa]", "ada", "private", () => "DNS")).toBe("[DNS](#/u/ada/t/general/web%2Faa)");
    expect(linkMentions("[private/t:web/aa]", "ada", "general", () => "Secret")).toBe("a forgotten thread");
  });

  it("shows plain titles where a link can't go", () => {
    const titles: Record<string, string | null> = { "general/web/aa": "DNS", "general/web/bb": null };
    expect(plainMentions("[t:web/aa], [t:web/bb], [t:web/cc], [private/t:web/dd]", "general", (p, id) => titles[`${p}/${id}`]))
      .toBe("DNS, a forgotten thread, a thread, a forgotten thread");
  });
});

describe("user mentions in a cited page's title", () => {
  it("read as the user's name inside the citation's link", () => {
    const users: UserMap = { "ada-1": { displayName: "Ada", pronouns: { subj: "she", obj: "her", poss: "her", possPro: "hers", refl: "herself" } } };
    const links: Record<string, MemoryLink> = { "p:about": { kind: "page", pool: "general", title: "[[u:ada-1]] and [[u:ada-1:poss]] tea", snippet: "", updatedAt: "2026-10-09T10:00:00Z" } };
    const show = { showGeneral: true, showPrivate: true } as Parameters<typeof linkCitations>[4];
    expect(linkCitations("See [p:about].", "general", "u1", readableLinks(links, users), show).markdown)
      .toBe("See [Ada and her tea](#/u/u1/memory/general/p%3Aabout).");
  });
});

describe("user mentions while a line is edited", () => {
  const user = (displayName: string) => ({ displayName, pronouns: { subj: "they", obj: "them", poss: "their", possPro: "theirs", refl: "themself" } });
  it("shows a name, and keeps the token of one that would name someone else", () => {
    const users: UserMap = { a: user("Sam"), b: user("Sam"), c: user("Ada") };
    const text = "[[u:a]] met [[u:c:obj]].";
    expect(toEditable(text, users)).toBe("[[u:a]] met [[Ada:obj]].");
    expect(fromEditable(toEditable(text, users), users)).toBe(text);
  });
});
