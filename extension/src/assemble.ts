import { CORE_LIMIT, MEMORY_CAPS, coreText, pronounLabel, zoneOf, type Persona, type Profile } from "@lyrica/core";
import type { MemorySections } from "./memory.ts";
import type { RoutedTopic } from "./routing.ts";

/** Character budgets per prompt section. */
export interface Budgets {
  persona: number;
  topics: number;
  notice: number;
  opening: number;
  wake: number;
  about: number;
  pages: number;
  project: number;
  pinned: number;
  user: number;
  recall: number;
  time: number;
}

export const DEFAULT_BUDGETS: Budgets = {
  persona: CORE_LIMIT,
  topics: 9000,
  notice: 400,
  opening: 1500,
  wake: 4000,
  // Memory's caps are enforced where it is written (MEMORY_CAPS), so what fits a cap is given whole: a private thread
  // reads its own page about the user and general's; a project's thread with Outside memory on reads three indexes.
  about: 2 * MEMORY_CAPS.about,
  pages: 3 * MEMORY_CAPS.index,
  // Instructions (INSTRUCTIONS_LIMIT, 5,000), the main page (MEMORY_CAPS.page) and the project's threads.
  project: 25000,
  // About 2,000 tokens.
  pinned: 8000,
  user: 600,
  // Five lines, each with the line before and after it, at MEMORY_CAPS.line each.
  recall: 8000,
  time: 300,
};

export interface PromptInput {
  persona: Persona;
  topics: RoutedTopic[];
  memory: MemorySections;
  /** The person the agent is talking with. */
  profile: Profile;
  now: Date;
}

export interface Section {
  name: keyof Budgets;
  text: string;
  budget: number;
  truncated: boolean;
  /** "system" stays in the cacheable system prompt; "turn" goes in this turn's message. */
  place: "system" | "turn";
}

export interface Assembled {
  /** The persona core: Pi's `customPrompt`. */
  customPrompt: string;
  /** Stable sections for Pi's `sections`, in order: notice, wake, about, pages, project, pinned, user. Pi adds the tags. */
  sections: Record<string, string>;
  /** The topics routed for this message, each a `<topic>` block: they go in a turn's message once, when first routed. */
  topics: { id: string; text: string }[];
  /** Content that changes every turn (opening, recall, time), sent as a message so the prompt prefix stays cacheable. */
  turn: string;
  report: Section[];
}

/**
 * Splits the agent's context into a stable system prompt (persona core, an unlogged
 * notice, WAKE, the page about the user, page index, who the agent is
 * talking with), the routed topics, and a per-turn message (opening, recall, time).
 */
export function assemble(input: PromptInput, budgets: Budgets = DEFAULT_BUDGETS): Assembled {
  const report: Section[] = [];
  const add = (name: keyof Budgets, body: string | undefined, place: Section["place"]) => {
    const raw = body?.trim();
    if (!raw) return undefined;
    const text = fit(raw, budgets[name]);
    report.push({ name, text, budget: budgets[name], truncated: text !== raw, place });
    return text;
  };

  const customPrompt = add("persona", coreText(input.persona.core), "system") ?? "";

  const sections: Record<string, string> = {};
  const topics = topicBlocks(input.topics, budgets.topics);
  const stable: [keyof Budgets, string | undefined][] = [
    ["notice", input.memory.notice],
    ["wake", input.memory.wake],
    ["about", input.memory.about],
    ["pages", input.memory.pageIndex],
    ["project", input.memory.project],
    ["pinned", input.memory.pinned && pinnedBlock(input.memory.pinned, budgets.pinned).text],
    ["user", whoLine(input.profile)],
  ];
  for (const [name, body] of stable) {
    const text = add(name, body, "system");
    if (text) sections[name] = text;
  }

  const turn = (["opening", "recall", "time"] as const)
    .map((name) => {
      const text = add(name, name === "time" ? timeLine(input.now, zoneOf(input.profile), input.memory.lastTalk) : input.memory[name], "turn");
      return text && `<${name}>\n${text}\n</${name}>`;
    })
    .filter(Boolean)
    .join("\n\n");

  return { customPrompt, sections, topics, turn, report };
}

function topicBlocks(topics: RoutedTopic[], budget: number): { id: string; text: string }[] {
  let room = budget;
  const blocks: { id: string; text: string }[] = [];
  for (const { topic } of topics) {
    const raw = topic.text.trim();
    if (room < 200 || !raw) continue;
    const body = fit(raw, room);
    blocks.push({ id: topic.id, text: `<topic id="${topic.id}">\n${body}\n</topic>` });
    room -= body.length;
  }
  return blocks;
}

/** A pinned message, as the pinned section holds it. */
export interface PinnedText { id: string; role: string; text: string }

const PIN_LINE = 200;

/**
 * The thread's pinned messages, word for word, oldest first. Over budget, the
 * oldest are shortened to their first line until the rest fit.
 */
export function pinnedBlock(pins: PinnedText[], budget: number): { text: string; shortened: boolean } {
  const block = (p: PinnedText, short: boolean) => {
    const first = p.text.trim().split("\n")[0]!.slice(0, PIN_LINE);
    const body = short && first.length < p.text.trim().length ? `${first} …` : p.text.trim();
    return `[${p.id}] ${p.role === "user" ? "User" : "You"}: ${body}`;
  };
  // The oldest are shortened first, then, once all are, the oldest left out, so the newest stay whole longest.
  const render = (short: number, dropped = 0) => pins.slice(dropped).map((p, i) => block(p, i + dropped < short)).join("\n\n");
  let short = 0;
  let dropped = 0;
  let text = render(0);
  while (text.length > budget && short < pins.length) text = render(++short);
  while (text.length > budget && dropped < pins.length - 1) text = render(short, ++dropped);
  const fitted = fit(text, budget);
  return { text: fitted, shortened: short > 0 || fitted !== text };
}

/** Cuts text to at most `budget` characters, at a paragraph or line break when one is near. */
export function fit(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const head = text.slice(0, Math.max(0, budget - 2));
  const cut = Math.max(head.lastIndexOf("\n\n"), head.lastIndexOf("\n"));
  return `${cut > budget / 2 ? head.slice(0, cut) : head}\n…`;
}

function whoLine(p: Profile): string {
  const lines = [`You are talking with ${p.displayName} (pronouns: ${pronounLabel(p.pronouns)}).`];
  if (p.previousNames.length) {
    const prev = p.previousNames.map((n) => `${n.name} (until ${n.until})`).join(", ");
    lines.push(`Earlier conversations may call ${p.displayName} by a previous name: ${prev}.`);
  }
  return lines.join("\n");
}

/** The time line alone: a Claude plan's plain prompt's whole turn message (docs/models.md). */
export function turnTime(now: Date, profile: Profile): string {
  return timeLine(now, zoneOf(profile));
}

/** The user's local date and time, naming the zone, so "today" and the weekday are theirs. */
function timeLine(now: Date, zone: string, lastTalk?: Date): string {
  const fmt = new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeStyle: "short", timeZone: zone });
  const line = `It is ${fmt.format(now)} (${zone}).`;
  return lastTalk ? `${line} You last talked ${ago(now.getTime() - lastTalk.getTime())}.` : line;
}

function ago(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return min <= 1 ? "a minute ago" : `${min} minutes ago`;
  const h = Math.round(min / 60);
  if (h < 48) return h === 1 ? "an hour ago" : `${h} hours ago`;
  return `${Math.round(h / 24)} days ago`;
}
