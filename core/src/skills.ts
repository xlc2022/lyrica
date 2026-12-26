import type { Db } from "./db.ts";
import { removeSecrets } from "./secrets.ts";
import type { Pool } from "./types/index.ts";

// Skills (DESIGN.md, "Skills"): named procedures, kept in each pool's own database like the
// rest of its memory, so a Private thread's skill can't reach a General thread. Each skill is universal
// (project '') or belongs to one project chat. The person's are active at once; the agent's always wait
// for the person's approval (a project thread's draft offers a project skill or a universal one).

export const SKILLS_SCHEMA = `
CREATE TABLE skills (
  name TEXT NOT NULL,
  state TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL,
  body TEXT NOT NULL,
  author TEXT NOT NULL,
  thread TEXT,
  call TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (name, state, project)
);
CREATE INDEX skills_call ON skills(call);
`;

export const SKILL_LIMITS = { name: 64, description: 200, body: 8000, library: 100 } as const;
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
// Tab and newline are fine in a body; other control characters are not.
const CONTROL = /[\0-\x08\x0b-\x1f\x7f]/;

export type SkillState = "active" | "waiting" | "declined";
export type SkillAuthor = "user" | "lyrica";
export type SkillScope = "project" | "universal";

export interface SkillDraft { name: string; description: string; body: string }
export interface Skill extends SkillDraft {
  pool: Pool;
  state: SkillState;
  author: SkillAuthor;
  /** The project chat whose skill this is, or that a waiting draft comes from; absent means universal. */
  project?: string;
  /** Where the agent saved it: its thread and the save_skill call. */
  thread?: string;
  call?: string;
  at: string;
}

/** A skill Settings lists: a declined draft isn't one. */
export type ListedSkill = Skill & { state: "active" | "waiting" };

/** A skill's fields, checked: trimmed, within SKILL_LIMITS, or a plain Error. */
export function checkSkill(input: unknown): SkillDraft {
  if (typeof input !== "object" || input === null) throw new Error("A skill has a name, a description and a body.");
  const o = input as Record<string, unknown>;
  const field = (key: keyof SkillDraft) => {
    const v = o[key];
    if (typeof v !== "string" || !v.trim()) throw new Error(`A skill needs a ${key}.`);
    return v.trim();
  };
  const name = field("name"), description = field("description"), body = field("body");
  if (name.length > SKILL_LIMITS.name || !NAME.test(name)) throw new Error(`A skill's name is lowercase letters and digits joined by -, at most ${SKILL_LIMITS.name} characters.`);
  if (description.length > SKILL_LIMITS.description || /[\0-\x1f\x7f]/.test(description)) throw new Error(`A skill's description is one line of at most ${SKILL_LIMITS.description} characters.`);
  if (body.length > SKILL_LIMITS.body || CONTROL.test(body)) throw new Error(`A skill's body is at most ${SKILL_LIMITS.body} characters, with no control characters.`);
  return { name, description, body };
}

interface Row { name: string; state: SkillState; project: string; description: string; body: string; author: SkillAuthor; thread: string | null; call: string | null; at: string }

/** The draft the person answered isn't the one that waits now. */
export class DraftReplaced extends Error {
  constructor() { super("The draft changed after it was shown. Nothing was saved or declined."); this.name = "DraftReplaced"; }
}

/** One pool's skills, on that pool's database: a thread view's `own` or `reads`, or the owner view's. */
export class SkillLibrary {
  constructor(private readonly db: Db, readonly pool: Pool, private readonly now: () => Date = () => new Date()) {}

  private toSkill = (r: Row): Skill => ({
    pool: this.pool, name: r.name, state: r.state, description: r.description, body: r.body, author: r.author,
    ...(r.project ? { project: r.project } : {}),
    ...(r.thread ? { thread: r.thread } : {}), ...(r.call ? { call: r.call } : {}), at: r.at,
  });

  /**
   * The skills Settings lists, active and waiting: waiting first, then by name and scope. A declined draft stays out;
   * its row is kept only so the agent's card can say Declined (`declinedCalls`) until Remove, a later declined draft or
   * an import of that name.
   */
  all(): ListedSkill[] {
    return (this.db.prepare("SELECT * FROM skills WHERE state != 'declined' ORDER BY state = 'waiting' DESC, name, project, state").all() as Row[]).map(this.toSkill) as ListedSkill[];
  }

  /** The save_skill calls whose drafts the person declined, for their cards. */
  declinedCalls(): string[] {
    return (this.db.prepare("SELECT call FROM skills WHERE state = 'declined' AND call IS NOT NULL").all() as { call: string }[]).map((r) => r.call);
  }

  /** True for a waiting draft that is the first its thread asks about: no draft of the thread was answered, and none waits longer. */
  firstOfThread(sk: Pick<Skill, "thread" | "call">): boolean {
    const row = this.db.prepare("SELECT state, call FROM skills WHERE thread = ? ORDER BY state = 'waiting', at, rowid LIMIT 1").get(sk.thread) as { state: SkillState; call: string | null } | undefined;
    return row?.state === "waiting" && row.call === sk.call;
  }

  /** Every active skill of the pool, universal and project ones. */
  active(): Skill[] {
    return (this.db.prepare("SELECT * FROM skills WHERE state = 'active' ORDER BY name, project").all() as Row[]).map(this.toSkill);
  }

  /**
   * The active skills one thread reads: universal ones, and a project's own when it has one. A project skill of the
   * same name comes first, so it wins the name.
   */
  visible(project?: string): Skill[] {
    const rows = project
      ? this.db.prepare("SELECT * FROM skills WHERE state = 'active' AND (project = '' OR project = ?) ORDER BY name, project = ''").all(project) as Row[]
      : this.db.prepare("SELECT * FROM skills WHERE state = 'active' AND project = '' ORDER BY name").all() as Row[];
    const seen = new Set<string>();
    return rows.filter((r) => !seen.has(r.name) && !!seen.add(r.name)).map(this.toSkill);
  }

  /** An active skill by name, the project's own first when `project` is given; otherwise universal. */
  read(name: string, project?: string): Skill | undefined {
    const row = (project
      ? this.db.prepare("SELECT * FROM skills WHERE state = 'active' AND name = ? AND (project = ? OR project = '') ORDER BY project = '' LIMIT 1").get(name, project)
      : this.db.prepare("SELECT * FROM skills WHERE state = 'active' AND name = ? AND project = ''").get(name)) as Row | undefined;
    return row && this.toSkill(row);
  }

  /** The skill the agent's save_skill call made, in whatever state it is now. */
  byCall(call: string): Skill | undefined {
    const row = this.db.prepare("SELECT * FROM skills WHERE call = ?").get(call) as Row | undefined;
    return row && this.toSkill(row);
  }

  /** True when this pool holds a project chat with that ID. */
  hasProject(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM threads WHERE id = ? AND project = 1").get(id);
  }

  /** The person's own universal skill, active at once; a universal skill of that name is replaced. */
  put(input: unknown): ListedSkill {
    const draft = checkSkill(input);
    return this.db.transaction((): ListedSkill => {
      this.cap("name = @name AND project = ''", { name: draft.name }, 1);
      this.db.prepare("DELETE FROM skills WHERE name = ? AND state IN ('active', 'waiting') AND project = ''").run(draft.name);
      return { ...this.insert({ ...draft, pool: this.pool, state: "active", author: "user", at: this.now().toISOString() }), state: "active" };
    })();
  }

  /**
   * The agent's draft, always waiting beside the active skill of that name and scope. `project`: the project chat
   * the thread belongs to, kept with the draft so the person can save it as that project's skill or a universal one.
   */
  propose(input: unknown, thread: string, call: string, project?: string): Skill {
    const draft = checkSkill(input);
    if (project && !this.hasProject(project)) throw new Error(`${project} isn't a project`);
    return this.db.transaction(() => {
      // One draft of a name waits at a time (approve and decline find it by name). The thread that wrote it may revise
      // it; another thread's draft of that name is refused rather than replaced unseen.
      const held = this.db.prepare("SELECT thread FROM skills WHERE name = ? AND state = 'waiting'").get(draft.name) as { thread: string | null } | undefined;
      if (held && held.thread !== thread) throw new Error(`A draft named ${draft.name} is waiting for approval: choose another name.`);
      this.cap("name = @name AND state = 'waiting'", { name: draft.name }, 1);
      this.db.prepare("DELETE FROM skills WHERE name = ? AND state = 'waiting'").run(draft.name);
      return this.insert({ ...draft, pool: this.pool, state: "waiting", author: "lyrica", thread, call, at: this.now().toISOString(), ...(project ? { project } : {}) });
    })();
  }

  /**
   * Approves the agent's waiting draft: `project` saves it for the project its thread was in, `universal` for every
   * thread. It replaces the active skill of the same name and scope. A draft from a project thread needs a scope.
   * `call`: the save_skill call of the draft the person read, so a revision that came since isn't approved unread.
   */
  approve(name: string, scope?: SkillScope, call?: string): Skill {
    return this.db.transaction(() => {
      const waiting = this.db.prepare("SELECT * FROM skills WHERE name = ? AND state = 'waiting'").get(name) as Row | undefined;
      if (!waiting) throw new Error("No skill of that name is waiting.");
      if (call !== undefined && waiting.call !== call) throw new DraftReplaced();
      let target = "";
      if (waiting.project) {
        if (scope !== "project" && scope !== "universal") throw new Error("Choose a project skill or a universal skill.");
        if (scope === "project") {
          if (!this.hasProject(waiting.project)) throw new Error("The project is gone.");
          target = waiting.project;
        }
      } else {
        if (scope === "project") throw new Error("This skill is not from a project thread.");
        if (scope === "universal") target = "";
      }
      this.cap("name = @name AND state = 'active' AND project = @project", { name, project: target }, 0);
      this.db.prepare("DELETE FROM skills WHERE name = ? AND state = 'active' AND project = ?").run(name, target);
      this.db.prepare("UPDATE skills SET state = 'active', project = ? WHERE name = ? AND state = 'waiting'").run(target, name);
      return this.toSkill(this.db.prepare("SELECT * FROM skills WHERE name = ? AND state = 'active' AND project = ?").get(name, target) as Row);
    })();
  }

  /** Declines the agent's waiting draft (`call` as approve takes it); the active skill of that name and scope, if any, stays. */
  decline(name: string, call?: string): void {
    this.db.transaction(() => {
      const waiting = this.db.prepare("SELECT call FROM skills WHERE name = ? AND state = 'waiting'").get(name) as { call: string | null } | undefined;
      if (!waiting) throw new Error("No skill of that name is waiting.");
      if (call !== undefined && waiting.call !== call) throw new DraftReplaced();
      this.db.prepare("DELETE FROM skills WHERE name = ? AND state = 'declined'").run(name);
      this.db.prepare("UPDATE skills SET state = 'declined' WHERE name = ? AND state = 'waiting'").run(name);
    })();
  }

  /**
   * Skills kept through a wipe, active as they were, without the threads that made them; a name already here stays.
   * Project skills are dropped: their project goes with the wipe, and a universal name already here wins.
   */
  restore(skills: Skill[]): void {
    this.db.transaction(() => {
      for (const s of skills) {
        if (s.project || this.read(s.name)) continue;
        this.insert({ name: s.name, description: s.description, body: s.body, pool: this.pool, state: "active", author: s.author, at: s.at });
      }
    })();
  }

  /**
   * An imported skill (Settings → Skills → Import), the person's and active. `project` scopes it to that project chat.
   * A name already holding the same description and steps in that scope is a duplicate; one held by anything else
   * there, the agent's waiting draft included, takes the first free `name-2`, `name-3`… so nothing here is replaced.
   */
  importSkill(draft: SkillDraft, project?: string): { name: string; duplicate: boolean } {
    if (project && !this.hasProject(project)) throw new Error(`${project} isn't a project`);
    const scope = project ?? "";
    return this.db.transaction(() => {
      const taken = (name: string) => this.db.prepare("SELECT description, body FROM skills WHERE name = ? AND state IN ('active', 'waiting') AND project = ?").all(name, scope) as { description: string; body: string }[];
      let name = draft.name;
      for (let n = 2; ; n++) {
        const rows = taken(name);
        if (rows.some((r) => r.description === draft.description && r.body === draft.body)) return { name, duplicate: true };
        if (!rows.length) break;
        const suffix = `-${n}`;
        name = `${draft.name.slice(0, SKILL_LIMITS.name - suffix.length).replace(/-+$/, "")}${suffix}`;
      }
      this.cap("0", {}, 1);
      this.db.prepare("DELETE FROM skills WHERE name = ? AND state = 'declined' AND project = ?").run(name, scope);
      this.insert({ ...draft, name, pool: this.pool, state: "active", author: "user", at: this.now().toISOString(), ...(project ? { project } : {}) });
      return { name, duplicate: false };
    })();
  }

  /** Removes a skill, every version of it in every scope. */
  remove(name: string): void {
    this.db.prepare("DELETE FROM skills WHERE name = ?").run(name);
  }

  /**
   * Checks the pool's cap (active and waiting skills together) after removing only the rows `exclude` names and
   * adding `add` rows. Other scopes of the same name still count.
   */
  private cap(exclude: string, params: Record<string, string>, add: number): void {
    const { n } = this.db.prepare(`SELECT count(*) AS n FROM skills WHERE state IN ('active', 'waiting') AND NOT (${exclude})`).get(params) as { n: number };
    if (n + add > SKILL_LIMITS.library) throw new Error(`A pool holds at most ${SKILL_LIMITS.library} skills: remove one first.`);
  }

  private insert(s: Skill): Skill {
    this.db.prepare("INSERT INTO skills (name, state, project, description, body, author, thread, call, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(s.name, s.state, s.project ?? "", s.description, s.body, s.author, s.thread ?? null, s.call ?? null, s.at);
    return s;
  }
}

// Export and import (DESIGN.md, "Skills"): skills as one Markdown file the browser saves, each
// under a header with its name, pool, description and, for a project skill, its project, its steps as the text.
// Credentials are taken out both ways.

const SKILL_BLOCK = /^---\r?\nlyrica: skill(?: \d+)?\r?\n/m;
/** The most skills one import takes: two full pools. */
export const SKILL_IMPORT_LIMIT = 2 * SKILL_LIMITS.library;

/** Active skills as one Markdown file; a project skill names its project chat. */
export function exportSkills(skills: Skill[], at = new Date()): { name: string; markdown: string; count: number } {
  const blocks = skills.filter((s) => s.state === "active").map((s) => [
    "---", "lyrica: skill 1", `name: ${s.name}`, `pool: ${s.pool}`,
    ...(s.project ? [`project: ${JSON.stringify(s.project)}`] : []),
    `description: ${JSON.stringify(removeSecrets(s.description))}`, "---", "",
    removeSecrets(s.body).trim(), "",
  ].join("\n"));
  const name = blocks.length === 1 ? `${skills.find((s) => s.state === "active")!.name}.md` : `lyrica-skills-${at.toISOString().slice(0, 10)}.md`;
  return { name, markdown: blocks.join("\n"), count: blocks.length };
}

/** The skills in one file, as written; `checkSkill` decides which fit. */
export function parseSkills(text: string): { name: string; description: string; body: string; pool?: Pool; project?: string }[] {
  return text.replace(/^\uFEFF/, "").split(SKILL_BLOCK).slice(1).flatMap((part) => {
    const end = /^---[ \t]*$/m.exec(part);
    if (!end) return [];
    const fields: Record<string, string> = {};
    for (const line of part.slice(0, end.index).split(/\r?\n/)) {
      const m = /^([a-z]+):\s?(.*)$/.exec(line);
      if (!m) continue;
      let v = m[2]!.trim();
      try { const j: unknown = JSON.parse(v); if (typeof j === "string") v = j; } catch { /* written bare */ }
      fields[m[1]!] = v;
    }
    const pool = fields.pool === "general" || fields.pool === "private" ? fields.pool : undefined;
    const project = fields.project || undefined;
    return [{ name: fields.name ?? "", description: fields.description ?? "", body: part.slice(end.index + end[0].length).trim(), ...(pool ? { pool } : {}), ...(project ? { project } : {}) }];
  });
}

export interface SkillImportResult {
  imported: { pool: Pool; name: string; project?: string }[];
  duplicates: number;
  renamed: number;
  /** Blocks that aren't a valid skill, a pool already full, or a project skill whose project isn't in the pool. */
  skipped: number;
}

/** Project skills in a file whose project chat isn't in the chosen pool: import drops them. */
export function checkImport(libraries: Record<Pool, SkillLibrary>, texts: string[], pool?: Pool): { dropped: { name: string }[] } {
  const dropped: { name: string }[] = [];
  for (const s of texts.flatMap(parseSkills)) {
    if (!s.project) continue;
    const to = pool ?? s.pool ?? "private";
    if (!libraries[to].hasProject(s.project)) dropped.push({ name: s.name || "unnamed" });
  }
  return { dropped };
}

/**
 * Imports skills into the person's own libraries: each to `pool`, or the pool it was exported from (private when the
 * file doesn't say). Each is theirs and active; a project skill keeps its project when that project chat is in the
 * chosen pool, and otherwise is skipped. Nothing already there is replaced.
 */
export function importSkills(libraries: Record<Pool, SkillLibrary>, texts: string[], pool?: Pool): SkillImportResult {
  const found = texts.flatMap(parseSkills);
  if (found.length > SKILL_IMPORT_LIMIT) throw new Error(`An import takes at most ${SKILL_IMPORT_LIMIT} skills.`);
  const result: SkillImportResult = { imported: [], duplicates: 0, renamed: 0, skipped: 0 };
  for (const s of found) {
    let draft: SkillDraft;
    try {
      draft = checkSkill({ name: s.name, description: removeSecrets(s.description), body: removeSecrets(s.body) });
    } catch { result.skipped++; continue; }
    const to = pool ?? s.pool ?? "private";
    const project = s.project && libraries[to].hasProject(s.project) ? s.project : undefined;
    if (s.project && !project) { result.skipped++; continue; }
    try {
      const done = libraries[to].importSkill(draft, project);
      if (done.duplicate) { result.duplicates++; continue; }
      if (done.name !== draft.name) result.renamed++;
      result.imported.push({ pool: to, name: done.name, ...(project ? { project } : {}) });
    } catch { result.skipped++; }
  }
  return result;
}
