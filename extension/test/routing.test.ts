import type { Topic } from "@lyrica/core";
import { describe, expect, it } from "vitest";
import { isHarnessRepository, SELF_PRIMER } from "../src/primer.ts";
import { MAX_TOPICS, PERSIST_TURNS, scoreTopic, TopicRouter } from "../src/routing.ts";

const topic = (id: string, triggers: string[], priority = 1): Topic => ({ id, summary: "", triggers, priority, text: `${id} text` });
const topics = [
  topic("music", ["music", "song", "chord", "piano"], 2),
  topic("literature", ["poem", "poetry", "novel"], 2),
  topic("language", ["word", "etymology", "grammar"], 2),
  topic("organization", ["archive", "notes", "schedule"], 1),
  topic("narrative", ["story", "plot", "arc"], 2),
];
const ids = (r: { topic: Topic }[]) => r.map((t) => t.topic.id);

describe("topic routing", () => {
  it("scores trigger overlap plus priority, on whole words", () => {
    expect(scoreTopic(topics[0]!, "a song with one chord")).toBe(4);
    expect(scoreTopic(topics[0]!, "two songs")).toBe(3);
    expect(scoreTopic(topics[4]!, "the archive is in the archway")).toBe(0);
    expect(scoreTopic(topics[0]!, "nothing relevant")).toBe(0);
    for (const [trigger, text] of [["café", "two cafés"], ["C++", "a C++17 build"], ["кошка", "моя кошка"], ["日本語", "私は日本語を話す"]] as const) expect(scoreTopic(topic("t", [trigger]), text), trigger).toBe(2);
    expect(scoreTopic(topic("t", ["кошка"]), "кошкам")).toBe(0);
  });

  it("picks at most three topics, best first", () => {
    const routed = new TopicRouter().route(topics, "a song, a poem, a word, a story, notes about a chord");
    expect(routed).toHaveLength(MAX_TOPICS);
    expect(routed[0]!.topic.id).toBe("music");
    expect(ids(routed)).not.toContain("organization");
  });

  it("persists a topic for three turns with a decaying score, then expires", () => {
    const router = new TopicRouter();
    const first = router.route(topics, "play me a song");
    expect(first[0]).toMatchObject({ fresh: true, turnsLeft: PERSIST_TURNS });

    const scores: number[] = [];
    for (let turn = 1; turn <= PERSIST_TURNS; turn++) {
      const r = router.route(topics, "how was your day?");
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ fresh: false, turnsLeft: PERSIST_TURNS - turn });
      scores.push(r[0]!.score);
    }
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(router.route(topics, "and tomorrow?")).toEqual([]);
    expect(router.route(topics, "still nothing")).toEqual([]);
  });

  it("only a new trigger resets the count", () => {
    const router = new TopicRouter();
    router.route(topics, "a song");
    router.route(topics, "hm");
    router.route(topics, "hm");
    expect(router.route(topics, "another song")[0]).toMatchObject({ fresh: true, turnsLeft: PERSIST_TURNS });
  });

  it("lets fresh topics push out persisting ones", () => {
    const router = new TopicRouter();
    router.route(topics, "song, poem and a word");
    const r = router.route(topics, "a story about the archive notes and schedule");
    expect(ids(r).slice(0, 2)).toEqual(["organization", "narrative"]);
    expect(r).toHaveLength(MAX_TOPICS);
  });
});

describe("the agent's self-primer", () => {
  it("comes up when the harness's own code does, and not in ordinary talk", () => {
    expect(scoreTopic(SELF_PRIMER, "could you open a pull request for that fix in your code?")).toBeGreaterThan(0);
    expect(scoreTopic(SELF_PRIMER, "write the update note before I press Update")).toBeGreaterThan(0);
    expect(scoreTopic(SELF_PRIMER, "I can't commit to Friday, and the branch of the river flooded")).toBe(0);
    expect(SELF_PRIMER.text).toContain("update/<date>");
  });

  it("stays out of work on any other repository, and comes every turn in a thread with the harness's own", () => {
    // Its rules (lyrica/<name> branches, merging its own pull requests) are wrong for another project's code.
    for (const text of ["open a PR for the garden repo", "CI is red on the pull request", "what's in this codebase?"]) expect(scoreTopic(SELF_PRIMER, text)).toBe(0);
    expect(scoreTopic(SELF_PRIMER, "why does lyricad restart?")).toBeGreaterThan(0);
    const router = new TopicRouter();
    expect(router.route([SELF_PRIMER], "fix the failing test", [SELF_PRIMER.id]).map((r) => r.topic.id)).toEqual(["self"]);
    expect(isHarnessRepository("xlc2022/lyrica")).toBe(true);
    expect(isHarnessRepository("ada/Lyrica")).toBe(true);
    expect(isHarnessRepository("ada/lyrica-notes")).toBe(false);
  });
});
