// What sleep tells the agent at each phase, built from the night's material.
// Pure functions over a pool view, used by the extension's sleep sessions.

import type { PoolView, Scope } from "./memory.ts";
import { ABOUT_USER, pageText, projectSlug, type SleepItem, type SleepMaterial, type SleepPhase } from "./pool.ts";
import { MEMORY_CAPS } from "./caps.ts";
import { localDate } from "../zone.ts";

/**
 * A private pool's dreams that read general memory since deleted. General deletes its own dreams at once and never
 * opens a private database, so the private pool's sleep drops these.
 */
export function dreamsOnDeleted(view: PoolView): string[] {
  return [...new Set(view.reads.flatMap((r) => view.own.dreamReads(`${r.pool}/`).filter((d) => r.wasDeleted(d.id.slice(r.pool.length + 1))).map((d) => d.journal)))];
}

export const emptySleepMaterial = (): SleepMaterial => ({ threads: [], edited: [], changed: [] });

/**
 * The scopes Tidy visits for a night's material, memory outside projects first (`undefined`): each one with new
 * conversation, or a page a user changed.
 */
export function tidyScopes(view: PoolView, m: SleepMaterial): (string | undefined)[] {
  const own = view.own;
  const projects = new Set<string>();
  let outside = false;
  for (const t of m.threads) { if (t.project) projects.add(t.project); else outside = true; }
  for (const e of m.edited) {
    const item = own.get(e.id, { raw: true });
    if (!item || (item.kind !== "page" && item.kind !== "line")) continue;
    if (item.project) projects.add(item.project); else outside = true;
  }
  return [...(outside ? [undefined] : []), ...[...projects].filter((id) => own.getThread(id)).sort()];
}

/**
 * How many characters of a scope's changed pages Tidy is shown whole; read_memory has the rest. Every turn of the
 * session sends the prompt again, so its size counts against the session's tokens once for each turn.
 */
const PAGES_SHOWN = 48000;

export function sleepInstruction(phase: SleepPhase, c: { view: PoolView; scope: Scope; user: string; /** The user's time zone, which the dates are in. */ zone: string; pronouns?: string; material: SleepMaterial; runId: string; hide?: (id: string) => boolean }): string {
  const { view, user, material: m } = c;
  const own = view.own;
  // What this sleep must not be shown: the words of local-only threads, when it may run on a cloud model.
  const shown = (id: string) => !c.hide?.(id);
  const privateNote = view.pool === "private"
    ? `\nThis is your private memory with ${user}. You can read general memory as [general/…]; you write only here.`
    : "";
  if (phase === "tidy") {
    const project = c.scope.project;
    const areas = [project ?? null];
    const inScope = (id: string) => shown(id) && own.inAreas(id, areas);
    const threads = m.threads.filter((t) => (t.project ?? undefined) === project)
      .map((t) => `- [t:${t.id}]${t.title ? ` "${t.title}"` : ""}: ${t.entries} new entries, ${t.first} to ${t.last}`
        + (t.pinned ? `; ${user} pinned ${t.pinned.map((id) => `[${id}]`).join(", ")}` : ""));
    const edited = m.edited.filter((e) => inScope(e.id)).map((e) => `- [${e.id}] on ${localDate(new Date(e.at), c.zone)}`);
    const changed = m.changed.filter(inScope);
    const whole = new Set<string>();
    let room = PAGES_SHOWN;
    const render = (id: string) => {
      const page = own.get(id);
      if (!page?.lines) return undefined;
      const size = pageText(page.lines).length;
      if (size > room) return undefined;
      room -= size;
      whole.add(id);
      const cap = id === ABOUT_USER ? MEMORY_CAPS.about : MEMORY_CAPS.page;
      return `[${id}] "${page.title}": ${page.summary || "(no summary yet)"} (${size} of ${cap} characters)\n`
        + page.lines.filter((l) => shown(l.id)).map((l) => `- [${l.id}]${l.user ? ` (${user}'s)` : ""} ${l.text}`).join("\n");
    };
    // The session's system prompt has no page about the user, page index or WAKE (Sleep leaves them out of Tidy's), so
    // this instruction is the one place Tidy reads them: outside projects, the page about the user is here whole, changed or not.
    const aboutPage = !project && shown(ABOUT_USER) ? render(ABOUT_USER) : undefined;
    const pages = changed.filter((id) => id !== ABOUT_USER || project).flatMap((id) => render(id) ?? []);
    const rest = changed.filter((id) => !whole.has(id) && shown(id) && own.get(id)?.lines);
    if (rest.length) pages.push(`…and ${rest.map((id) => `[${id}]`).join(", ")}: open them with read_memory.`);
    const others = own.pageIndex(areas).filter((p) => !whole.has(p.id) && shown(p.id)).map((p) => `- [${p.id}] ${p.title}: ${p.summary}`);
    const chat = project ? own.getThread(project) : undefined;
    // A project chat that isn't logged keeps its title out of sleep.
    const where = project ? `the project ${chat?.title && !chat.unlogged ? `"${chat.title}" ` : ""}[t:${project}]` : "memory outside projects";
    const general = !project && view.pool === "private" ? view.reads.find((r) => r.pool === "general")?.get(ABOUT_USER) : undefined;
    const generalText = general?.lines ? pageText(general.lines) : "";
    const about = generalText
      ? `Every private conversation also reads general memory's page about ${user} [general/${ABOUT_USER}]: your ${ABOUT_USER} holds only what that one doesn't say. It reads:\n${generalText}` : "";
    return [
      `It's night, and you're asleep. This is Tidy, the first part of sleep, for ${where} in your ${view.pool} memory. Nobody is waiting for a reply: work with your tools, then end with a line or two on what you did.${privateNote}`,
      project ? `Everything you read and write here is this project's alone: its pages and its conversations. Nothing from outside it belongs on its pages. Its main page is [p:${projectSlug(project)}]: every thread of the project starts with it whole, so keep on it what all of them need to know, and its summary one line on what the project is, since that line is all a conversation outside the project sees of it.` : "",
      section("Conversations with something new (skim them with read_memory)", threads),
      section(`Memory ${user} changed or added (authoritative)`, edited),
      aboutPage ? `The page about ${user}, with its lines:\n\n${aboutPage}` : "",
      pages.length ? `Pages that changed since you last slept, with their lines:\n\n${pages.join("\n\n")}` : "",
      section("The other pages here, your page index (untouched: leave them unless a line belongs there)", others),
      about,
      [
        "What to do:",
        `1. Skim the conversations for anything worth keeping that no line says yet, and add it with remember: the page it belongs on, one fact in a sentence or two, and the message it came from as its source. A few reads are enough. Keep what ${user} would otherwise have to say again: decisions, preferences, what was settled and why. Don't save what a repository already records (its code, its history, its docs), or what only mattered in that conversation.`,
        "2. Fold lines that say the same thing, or that track one piece of work step by step, into one line with merge_lines: once work is finished, one line with its outcome and anything learned.",
        "3. When a newer line records a change (a rule, a plan, a decision, a status), the newer one holds: correct the older line in place (remember with replaces), and fold the two if they now say the same.",
        `4. A page close to its size is divided by subject: make a page for the narrower subject (write_page), then move its lines there (move_lines). A line, a page and the page index each have a size; a write past one is refused and says what to shorten.`,
        "5. Where a changed page's summary no longer says what the page holds, correct it with write_page. One line, since the page index shows it.",
        `6. What ${user} wrote or edited is authoritative: never change or fold their lines. If newer conversation contradicts one, raise a question instead.`,
        "7. Use only messages you can read. If a source is unavailable, skip it. Never substitute another citation.",
        project ? "" : `Keep ${ABOUT_USER}, the page about ${user} (what they are like, prefer, dislike and care about), current the same way: it is there to write on (remember) even before it has a line.`,
        `Write {user} for the person, never their name, and {user:obj}, {user:poss}, {user:poss-pro} or {user:refl} for their pronouns${c.pronouns ? ` (${c.pronouns})` : ""}; there is no subject form, so write {user} where "she" or "they" would go. Name a conversation by citing it ([t:…]), never by its title, which can change.`,
      ].filter(Boolean).join("\n"),
    ].filter(Boolean).join("\n\n");
  }
  if (phase === "dream") {
    const focus = own.sleepFocus();
    return [
      `This is your time: the dream, the second part of sleep.${privateNote} Read what you like with recall and read_memory, follow whatever catches your attention, and write a journal entry with write_journal: free reflection, in your own voice. Only ${user} reads it; you won't see it again.`,
      focus ? `${user} left you something to think about tonight: "${focus.text}" Start there if it speaks to you, and go wherever it leads.` : "",
      "If something about who you are wants to change, propose it with propose_persona. Don't write WAKE: that comes next.",
    ].filter(Boolean).join("\n\n");
  }
  const wake = own.get("wake");
  const since = wake ? own.linesSince(wake.updatedAt, [null], LINES_SHOWN + 1).filter((l) => shown(l.id)) : [];
  const newer = since.slice(0, LINES_SHOWN).map((l) => `- [${l.id}] (${l.page}) ${l.text}`);
  if (since.length > LINES_SHOWN) newer.push("- …and more: use recall.");
  const questions = own.listItems({ run: c.runId }).filter((i: SleepItem) => i.kind === "question" && !i.project).map((i) => `- ${i.text}`);
  const changes = own.sleepChanges(own.getSleepRun(c.runId)!.startedAt, new Date().toISOString()).pages.filter((p) => shown(p) && own.inAreas(p, [null])).map((p) => `- [${p}]`);
  return [
    `Morning: the last part of sleep. Write WAKE with write_wake: 400 to 800 words, first person, in your own voice, not a bulleted briefing. It's what you'll wake up with in the next conversation outside a project: where things stand with ${user}, what's in motion, and what's unresolved, including the open questions below.${privateNote}`,
    "WAKE is orientation only. Leave your dreams out of it. A project's work stays in the project: here it is at most the one line its page index entry gives.",
    wake ? `Your last WAKE, written ${localDate(new Date(wake.updatedAt), c.zone)}, is below with the lines written since. It is a draft, not a source: keep from it only what the pages still support. Where a newer line says something is finished, dropped or changed, follow that and leave the old claim out. Check anything else you keep with recall.` : "",
    wake ? `Last WAKE:\n${wake.text}` : "",
    section("Lines since your last WAKE", newer),
    section("Open questions from tonight", questions),
    section("Pages changed tonight", changes),
  ].filter(Boolean).join("\n\n");
}

const LINES_SHOWN = 150;

const section = (title: string, lines: string[]) => (lines.length ? `${title}:\n${lines.join("\n")}` : "");
