import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SKILL_LIMITS, type ExecutionTarget, type Skill } from "@lyrica/core";
import { readFileSync } from "node:fs";
import { Type } from "typebox";

// Skills (DESIGN.md, "Skills"): one line per skill in every thread's prompt, the body read only when a task calls
// for it. Library skills (the person's and the agent's, in user.db) read with read_memory s:<name>; a repository's with read.
// Each line names that tool as its attribute: `read="s:<name>"` sent the agent to the file reader with a skill's id.

export const SKILLS_IN_ALL = 4000;
export const SKILLS_LISTED = 40;
const REPO_SKILLS_MAX = 20;
export const SKILLS_HEADING = "Your skills: procedures for jobs that come up again. Before doing a job one describes, open it with the tool its line names and follow it.";

export interface ListedSkill { name: string; description: string; /** Where to read it: s:<name> or a file path. */ at: string }

/** Skills that ship with Lyrica, read like library skills (s:<name>); a library skill of the same name wins. */
export const BUILTIN_SKILLS: Record<string, { body: string; listed: ListedSkill }> = Object.fromEntries(
  ["add-machine", "gentoo", "image-translate", "model-host", "nixos", "pdf", "secrets", "video"].map((file) => {
    const body = readFileSync(new URL(`./${file}.md`, import.meta.url), "utf8").trim();
    const { name, description } = skillFrontmatter(body, file)!;
    return [name, { body, listed: { name, description, at: `s:${name}` } }];
  }),
);

const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** The skills section: library skills first, then repositories', whole lines within the limits. */
export function skillsIndex(skills: ListedSkill[]): string | undefined {
  const lines: string[] = [];
  let left = SKILLS_IN_ALL - SKILLS_HEADING.length;
  for (const s of skills.slice(0, SKILLS_LISTED)) {
    const line = `<skill name="${attr(s.name)}" ${s.at.startsWith("s:") ? "read_memory" : "read"}="${attr(s.at)}">${attr(s.description)}</skill>`;
    if (line.length + 1 > left) break;
    left -= line.length + 1;
    lines.push(line);
  }
  return lines.length ? [SKILLS_HEADING, ...lines].join("\n") : undefined;
}

/** A frontmatter field's value: on its own line, or the indented lines under it, as YAML folds a long one (`>-`, `|`, or nothing after the colon). */
function frontmatterField(lines: string[], key: string): string | undefined {
  const at = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (at < 0) return undefined;
  const first = lines[at]!.slice(key.length + 1).trim();
  const after = lines.slice(at + 1);
  const end = after.findIndex((l) => l.trim() && !/^\s/.test(l));
  const under = (end < 0 ? after : after.slice(0, end)).map((l) => l.trim());
  // A block's header may name its indentation and trailing newlines, and carry a comment.
  const value = [...(/^[>|][-+\d]*(?:\s+#.*)?$/.test(first) ? [] : [first]), ...under].filter(Boolean).join(" ");
  return value.replace(/^(["'])(.*)\1$/, "$2").trim();
}

/** A SKILL.md's frontmatter name and description, or undefined without a description. */
export function skillFrontmatter(text: string, fallbackName: string): { name: string; description: string } | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return undefined;
  const lines = m[1]!.split(/\r?\n/);
  const description = frontmatterField(lines, "description");
  if (!description) return undefined;
  return { name: (frontmatterField(lines, "name") || fallbackName).slice(0, SKILL_LIMITS.name), description: description.replace(/\s+/g, " ").slice(0, SKILL_LIMITS.description) };
}

/**
 * Each checkout's .claude/skills and .agents/skills, by their SKILL.md frontmatter. No model or network request.
 * With `cache` (one per thread), a checkout is read again only when its HEAD moves: one git call per turn otherwise.
 */
export async function repoSkills(target: ExecutionTarget, checkouts: string[], cache?: Map<string, ListedSkill[]>): Promise<ListedSkill[]> {
  if (!target.run || !checkouts.length) return [];
  const run = (args: string[]) => target.run!(args, { timeoutMs: 5000 }).catch(() => undefined);
  const out: ListedSkill[] = [];
  const seen = new Set<string>();
  for (const checkout of checkouts) {
    // The top and HEAD in one call; a repository without commits has no HEAD, so it is read uncached.
    const both = await run(["git", "-C", checkout, "rev-parse", "--show-toplevel", "HEAD"]);
    const [top, head] = both?.code === 0 ? both.stdout.toString().trim().split("\n") : [(await run(["git", "-C", checkout, "rev-parse", "--show-toplevel"]))?.stdout.toString().trim()];
    if (!top || seen.has(top)) continue;
    seen.add(top);
    const key = head && `${top}@${head}`;
    const cached = key ? cache?.get(key) : undefined;
    if (cached) { out.push(...cached); continue; }
    const found: ListedSkill[] = [];
    const listed = await run(["git", "-C", top, "ls-files", "--", ":(glob).claude/skills/*/SKILL.md", ":(glob).agents/skills/*/SKILL.md"]);
    if (listed?.code !== 0) continue;
    for (const path of listed.stdout.toString().split("\n").filter(Boolean).slice(0, REPO_SKILLS_MAX)) {
      const file = `${top}/${path}`;
      const r = await run(["head", "-c", "4096", "--", file]);
      const meta = r?.code === 0 ? skillFrontmatter(r.stdout.toString(), path.split("/").at(-2)!) : undefined;
      if (meta) found.push({ ...meta, at: file });
    }
    if (key && cache) {
      for (const k of cache.keys()) if (k.startsWith(`${top}@`)) cache.delete(k);
      cache.set(key, found);
    }
    out.push(...found);
  }
  return out;
}

export interface SkillToolOptions {
  /** Saves the agent's draft from this call: always waiting for the person's approval. */
  propose(input: { name: string; description: string; body: string }, toolCallId: string): Skill;
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });

/** save_skill's words in every thread's prompt and tool list, which the daemon's context headroom counts. */
export const SKILL_TOOL_TEXT = {
  description: "Save a skill: a procedure for a job that comes up again. Saving a name replaces that skill in the same scope.",
  snippet: "save a reusable procedure as a skill",
  guideline: "Save a skill with save_skill after a job you'll do again worked, or when asked to remember how to do something: the steps that worked, no credentials and no facts about the person (those are notes). In a project thread the person chooses whether it applies to that project or to every thread.",
  name: "Lowercase words joined by -, such as render-check.",
  when: `One line, at most ${SKILL_LIMITS.description} characters: when to use it.`,
  body: `The steps in Markdown, at most ${SKILL_LIMITS.body} characters.`,
};

export function registerSkillTool(pi: ExtensionAPI, o: SkillToolOptions): void {
  const t = SKILL_TOOL_TEXT;
  pi.registerTool({
    name: "save_skill",
    label: "Save skill",
    description: t.description,
    promptSnippet: t.snippet,
    promptGuidelines: [t.guideline],
    parameters: Type.Object({
      name: Type.String({ description: t.name }),
      description: Type.String({ description: t.when }),
      body: Type.String({ description: t.body }),
    }),
    async execute(toolCallId, params) {
      const s = o.propose(params, toolCallId);
      return text(s.project
        ? `Saved ${s.name} as a draft: it's on a card for the person to choose its project or every thread, and you can use it once they approve it.`
        : `Saved ${s.name} as a draft: it's on a card for the person to approve, and you can use it once they do.`);
    },
  });
}
