import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkImport, exportSkills, importSkills, migrate, openEncrypted, SKILL_LIMITS, SkillLibrary, type Db } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const scratchDb = (file: string) => { const dir = mkdtempSync(join(tmpdir(), "lyrica-skills-")); dirs.push(dir); return openEncrypted(join(dir, file), { raw: Buffer.alloc(32, 7) }); };

function library(pool: "general" | "private" = "general", db?: Db) {
  const own = db ?? scratchDb(`${pool}.db`);
  if (!db) migrate(own, "pool");
  return { db: own, skills: new SkillLibrary(own, pool) };
}
function project(db: Db, id: string): void {
  db.prepare("INSERT INTO threads (id, interface, project, created_at) VALUES (?, 'web', 1, '2026-01-01')").run(id);
}
const draft = (name: string, body = "Do it.") => ({ name, description: `When ${name} comes up.`, body });

describe("skills", () => {
  it("keep the agent's draft waiting beside the active skill until the person approves it, or declines it", () => {
    const s = library().skills;
    s.put(draft("release", "v1"));
    const waiting = s.propose(draft("release", "v2"), "web/t1", "call-1");
    expect(waiting).toMatchObject({ state: "waiting", pool: "general" });
    expect(s.read("release")?.body).toBe("v1");
    expect(s.byCall("call-1")?.state).toBe("waiting");
    s.approve("release");
    expect(s.read("release")?.body).toBe("v2");
    expect(s.active()).toHaveLength(1);
    s.propose(draft("release", "v3"), "web/t1", "call-2");
    s.decline("release");
    expect(s.byCall("call-2")?.state).toBe("declined");
    expect(s.all().map((k) => [k.name, k.state])).toEqual([["release", "active"]]);
    expect(s.declinedCalls()).toEqual(["call-2"]);
    expect(s.read("release")?.body).toBe("v2");
    expect(() => s.approve("release")).toThrow(/waiting/);
    s.remove("release");
    expect([s.all(), s.declinedCalls()]).toEqual([[], []]);
  });

  it("refuse a draft whose name another thread's waiting draft holds, so neither vanishes before the person sees it", () => {
    const { db, skills: s } = library();
    project(db, "web/p1");
    s.propose(draft("release", "from p1"), "web/t1", "call-1", "web/p1");
    expect(() => s.propose(draft("release", "from outside"), "web/t2", "call-2")).toThrow(/release.*waiting for approval/);
    expect(s.byCall("call-1")?.body).toBe("from p1");
    expect(s.byCall("call-2")).toBeUndefined();
    // The thread that wrote the draft can still revise it.
    s.propose(draft("release", "from p1, revised"), "web/t1", "call-3", "web/p1");
    expect(s.all().map((k) => [k.state, k.body])).toEqual([["waiting", "from p1, revised"]]);
    // An answer to the draft read before the revision changes nothing.
    expect(() => s.approve("release", "project", "call-1")).toThrow(/changed after it was shown/);
    expect(() => s.decline("release", "call-1")).toThrow(/changed after it was shown/);
    expect(s.approve("release", "project", "call-3")).toMatchObject({ state: "active", body: "from p1, revised" });
  });

  it("scope a project thread's skill to its project or make it universal, and let a project skill win its name there", () => {
    const { db, skills: s } = library();
    project(db, "web/p1");
    project(db, "web/p2");
    s.put(draft("release", "universal v1"));
    s.propose(draft("release", "project v2"), "web/t1", "call-p", "web/p1");
    expect(() => s.approve("release")).toThrow(/Choose a project skill or a universal skill/);
    s.approve("release", "project");
    expect(s.visible().map((k) => [k.project, k.body])).toEqual([[undefined, "universal v1"]]);
    expect(s.visible("web/p1").map((k) => [k.project, k.body])).toEqual([["web/p1", "project v2"]]);
    expect(s.visible("web/p2").map((k) => [k.project, k.body])).toEqual([[undefined, "universal v1"]]);
    expect(s.read("release", "web/p1")?.body).toBe("project v2");
    expect(s.read("release", "web/p2")?.body).toBe("universal v1");
    // Saving in one scope replaces only that scope's skill of the name.
    s.propose(draft("release", "project v3"), "web/t1", "call-p2", "web/p1");
    s.approve("release", "project");
    expect(s.read("release", "web/p1")?.body).toBe("project v3");
    expect(s.read("release")?.body).toBe("universal v1");
    s.propose(draft("release", "universal v4"), "web/t2", "call-u", "web/p2");
    s.approve("release", "universal");
    expect(s.read("release")?.body).toBe("universal v4");
    expect(s.read("release", "web/p1")?.body).toBe("project v3");
    // The person's own skill is universal and leaves the project's skill of that name alone.
    s.put(draft("release", "mine"));
    expect(s.read("release")?.body).toBe("mine");
    expect(s.read("release", "web/p1")?.body).toBe("project v3");
    // A draft outside a project is universal; it cannot be saved as a project skill.
    s.propose(draft("ci-fix"), "web/t3", "call-out");
    expect(() => s.approve("ci-fix", "project")).toThrow(/not from a project/);
    s.approve("ci-fix");
    expect(s.read("ci-fix")?.author).toBe("lyrica");
    // Remove clears every version of the name in every scope.
    s.remove("release");
    expect(s.all().map((k) => k.name)).toEqual(["ci-fix"]);
  });

  it("refuse bad names, long fields and a full pool", () => {
    const s = library().skills;
    expect(() => s.put(draft("Release Notes"))).toThrow(/lowercase/);
    expect(() => s.put({ ...draft("a"), description: "x".repeat(201) })).toThrow(/200/);
    expect(() => s.put(draft("a", "x".repeat(SKILL_LIMITS.body + 1)))).toThrow(/8000/);
    for (let i = 0; i < SKILL_LIMITS.library; i++) s.put(draft(`s${i}`));
    expect(() => s.put(draft("one-more"))).toThrow(/at most 100/);
    s.put(draft("s0", "replaced"));
    s.remove("s1");
    s.put(draft("one-more"));
  });

  it("hold at most 100 skills per pool across scopes and refuse a new one when full", () => {
    const { db, skills: s } = library();
    project(db, "web/p1");
    for (let i = 0; i < 99; i++) s.put(draft(`s${i}`));
    s.propose(draft("x"), "web/t1", "call-x", "web/p1");
    s.approve("x", "project");
    expect(s.active().length).toBe(100);
    expect(() => s.put(draft("x"))).toThrow(/at most 100/);
    expect(() => s.propose(draft("y"), "web/t2", "call-y")).toThrow(/at most 100/);
    expect(() => s.importSkill(draft("y"))).toThrow(/at most 100/);
    s.remove("x");
    s.put(draft("x"));
    expect(s.active().filter((k) => k.name === "x")).toMatchObject([{ name: "x", pool: "general" }]);
  });

  it("restore after a wipe keeps universal skills and drops project skills", () => {
    const from = library();
    project(from.db, "web/p1");
    from.skills.put(draft("release"));
    from.skills.propose(draft("deploy"), "web/t1", "call-1", "web/p1");
    from.skills.approve("deploy", "project");
    const to = library().skills;
    to.restore(from.skills.active());
    expect(to.active().map((k) => [k.name, k.project])).toEqual([["release", undefined]]);
  });
});

describe("skills export and import", () => {
  it("round-trips active skills by pool, keeping a project skill for the project in the target pool", () => {
    const from = library();
    project(from.db, "web/garden");
    from.skills.put(draft("release", "List what changed."));
    from.skills.propose(draft("deploy", "Water at dawn."), "web/t1", "call-p", "web/garden");
    from.skills.approve("deploy", "project");
    from.skills.propose(draft("waiting-one"), "web/t2", "call-w");
    const out = exportSkills(from.skills.all());
    expect(out.count).toBe(2);
    expect(out.markdown).not.toContain("waiting-one");
    expect(out.markdown).toContain('project: "web/garden"');

    const to = library();
    project(to.db, "web/garden");
    to.skills.propose(draft("release", "The agent's own steps."), "web/t3", "call-2");
    const libs = { general: to.skills, private: library("private").skills };
    expect(checkImport(libs, [out.markdown])).toEqual({ dropped: [] });
    const r = importSkills(libs, [out.markdown]);
    expect(r).toMatchObject({ duplicates: 0, renamed: 1, skipped: 0 });
    expect(r.imported).toEqual([{ pool: "general", name: "deploy", project: "web/garden" }, { pool: "general", name: "release-2" }]);
    expect(to.skills.read("deploy", "web/garden")).toMatchObject({ author: "user", state: "active", body: "Water at dawn." });
    expect(to.skills.byCall("call-2")?.state).toBe("waiting");
  });

  it("drops a project skill when its project isn't in the chosen pool, and tells the browser before importing", () => {
    const from = library();
    project(from.db, "web/garden");
    from.skills.propose(draft("deploy", "Water at dawn."), "web/t1", "call-p", "web/garden");
    from.skills.approve("deploy", "project");
    from.skills.put(draft("release", "List what changed."));
    const out = exportSkills(from.skills.active());

    const to = { general: library().skills, private: library("private").skills };
    expect(checkImport(to, [out.markdown])).toEqual({ dropped: [{ name: "deploy" }] });
    expect(importSkills(to, [out.markdown])).toMatchObject({ imported: [{ pool: "general", name: "release" }], skipped: 1 });
    expect(to.general.all().map((k) => [k.name, k.project])).toEqual([["release", undefined]]);

    // Into one chosen pool, including an invalid block.
    const one = { general: library().skills, private: library("private").skills };
    const bad = "---\nlyrica: skill 1\nname: Not Valid\ndescription: x\n---\n\nsteps\n";
    expect(importSkills(one, [out.markdown, bad], "private")).toMatchObject({ imported: [{ pool: "private", name: "release" }], skipped: 2 });
    expect(one.general.active()).toEqual([]);
  });

  it("takes credentials out of what it exports", () => {
    const s = library().skills;
    s.put(draft("deploy", "Use the token ghp_abcdefghijklmnopqrstuvwxyz0123456789 to push."));
    expect(exportSkills(s.all()).markdown).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });
});
