// Child threads and projects: the shapes lyricad and the threads tool share,
// and the agent's guidance about them. Pure, so it lives here rather than in the
// extension (principle 8's budget).
import type { PoolView } from "./store/memory.ts";
import { projectSlug } from "./store/pool.ts";
import { SHARED, WORKDIR } from "./workspace/sandbox.ts";

/** What a parent's message to its child starts with, so the child's thread can show it as the agent's. Only lyricad writes it. */
export const fromParent = (parentThreadId: string) => `[From t:${parentThreadId}]\n\n`;
export const FROM_PARENT = /^\[From t:([^\]\s]+)\]\n\n/;
/** Only lyricad writes an answer mark; the label remains a user's message. */
export const ANSWER = /^\[Answer to q:/;
export const answerMark = (n: number) => `[Answer to q:${n}]\n\n`;
/** A card's question. An option with `secret` (Run on a root or secret card) needs what the person types on the card, so only the card's own route answers it. */
export interface Ask { question: string; options: { label: string; consequence: string; secret?: true }[]; recommended: number; context?: string }
export const ASK_LIMITS = { question: 800, context: 1200, minOptions: 2, maxOptions: 4, label: 40, consequence: 200 };
/** Only unambiguous repairs, shared by Pi preparation and encrypted-log readers. */
export function normalizeThreadArguments(input: unknown): any {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const a = { ...input } as Record<string, any>;
  for (const field of ["options", "steps"]) {
    if (typeof a[field] === "string") {
      try { const parsed = JSON.parse(a[field]); if (Array.isArray(parsed)) a[field] = parsed; } catch { /* Validation explains the shape. */ }
    }
  }
  if (Array.isArray(a.steps)) a.steps = a.steps.map((s: any) => {
    if (typeof s === "string") return { text: s, state: "todo" };
    if (!s || typeof s !== "object") return s;
    const aliases: Record<string, string> = { in_progress: "doing", "in progress": "doing", active: "doing", started: "doing", pending: "todo", "not started": "todo", complete: "done", completed: "done", finished: "done" };
    return { ...s, state: typeof s.state === "string" ? aliases[s.state.toLowerCase()] ?? s.state : s.state };
  });
  if (typeof a.recommended === "string" && Array.isArray(a.options)) {
    const matches = a.options.flatMap((o: any, i: number) => typeof o?.label === "string" && o.label.toLowerCase() === a.recommended.toLowerCase() ? [i] : []);
    if (matches.length === 1) a.recommended = matches[0];
  }
  // A label over the limit is cut at a word and its whole wording leads the consequence, rather than refused.
  if (Array.isArray(a.options)) a.options = a.options.map((o: any) => {
    if (typeof o?.label !== "string" || typeof o.consequence !== "string" || o.label.trim().length <= ASK_LIMITS.label) return o;
    // Trailing spaces and dots dropped by hand: /[\s.]+$/ rescans a long run of them from each.
    const label = o.label.trim();
    let end = label.length;
    while (end && /[\s.]/.test(label[end - 1]!)) end--;
    const whole = label.slice(0, end);
    const cut = whole.slice(0, ASK_LIMITS.label + 1).replace(/\s+\S*$/, "").replace(/[\s,;:–—-]+$/, "");
    const consequence = `${whole}. ${o.consequence.trim()}`;
    return cut && cut.length <= ASK_LIMITS.label && consequence.length <= ASK_LIMITS.consequence ? { ...o, label: cut, consequence } : o;
  });
  return a;
}
const received = (v: unknown) => v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
function invalid(action: "ask" | "steps", field: string, value: unknown, allowed: string): never {
  const example = action === "ask"
    ? 'threads({ action: "ask", question, options: [{ label, consequence }, …], recommended: 0 })'
    : 'threads({ action: "steps", steps: [{ text, state: "todo" }] })';
  throw new Error(`${field} received ${received(value)}; ${allowed}. Example: ${example}`);
}
/** Structural validation, shared by the tool and encrypted-log readers. */
export function cleanAsk(input: unknown): Ask {
  const a = normalizeThreadArguments(input);
  const str = (v: unknown, max: number, field: string): string => {
    if (typeof v === "string" && v.trim().length > max) throw new Error(`${field} is ${v.trim().length} characters; at most ${max}`);
    if (typeof v !== "string" || !v.trim()) invalid("ask", field, v, `must have 1 to ${max} characters`);
    return (v as string).trim();
  };
  const question = str(a?.question, ASK_LIMITS.question, "question");
  if (!Array.isArray(a?.options) || a.options.length < 2 || a.options.length > 4) invalid("ask", "options", a?.options, "must be an array of 2 to 4 options");
  const options = a.options.map((o: any, i: number) => {
    if (!o || typeof o !== "object" || Array.isArray(o)) invalid("ask", `options[${i}]`, o, "each option is { label, consequence }");
    return { label: str(o.label, ASK_LIMITS.label, `options[${i}].label`), consequence: str(o.consequence, ASK_LIMITS.consequence, `options[${i}].consequence`) };
  });
  options.forEach((o: Ask["options"][number], i: number) => {
    if (options.some((other: Ask["options"][number], j: number) => j < i && other.label.toLowerCase() === o.label.toLowerCase())) invalid("ask", `options[${i}].label`, o.label, "option labels must be unique ignoring case");
  });
  if (!Number.isInteger(a.recommended) || a.recommended < 0 || a.recommended >= options.length) invalid("ask", "recommended", a.recommended, `must be an option index from 0 to ${options.length - 1}`);
  if (a.context !== undefined && (typeof a.context !== "string" || a.context.trim().length > ASK_LIMITS.context)) invalid("ask", "context", a.context, "must be a string of at most 1200 characters");
  return { question, options, recommended: a.recommended, ...(a.context !== undefined ? { context: a.context.trim() } : {}) };
}
/** The tool whose card asks the person to run a script as root (docs/workspace.md, "Root steps"). */
export const ROOT_TOOL = "run_as_root";
/** The tool whose card asks the person for a secret that goes to one script's input (docs/workspace.md, "Secrets for one command"). */
export const SECRET_TOOL = "run_with_secret";

/** The answers on a root step's card, by index: stored answers keep their numbers, so Run, added later, comes last. */
export const ROOT_OPTIONS = { done: 0, notNow: 1, run: 2 } as const;
/** The answers on a secret's card, by index. */
export const SECRET_OPTIONS = { run: 0, notNow: 1 } as const;

const NOT_NOW = { label: "Not now", consequence: "Nothing runs. What waits on it gets said next." };

/** The question a root step asks, for Notifications, the project card and the stored answer: from the call's arguments. */
export function rootAsk(args: unknown): Ask | undefined {
  const a = args as { machine?: unknown; why?: unknown } | null;
  if (typeof a?.machine !== "string" || !a.machine || typeof a.why !== "string") return undefined;
  return {
    question: `Run as root on ${a.machine}?`.slice(0, ASK_LIMITS.question),
    context: a.why.trim().slice(0, 1200),
    options: [
      { label: "Done", consequence: "Already run by hand. The result gets checked next." },
      NOT_NOW,
      { label: "Run", consequence: "Sudo takes the password for this script only.", secret: true },
    ],
    recommended: 0,
  };
}

/** The question a secret's card asks: from the call's arguments. */
export function secretAsk(args: unknown): Ask | undefined {
  const a = args as { machine?: unknown; why?: unknown; secret?: unknown } | null;
  if (typeof a?.machine !== "string" || !a.machine || typeof a.why !== "string" || typeof a.secret !== "string") return undefined;
  return {
    question: `Run with a secret on ${a.machine}?`.slice(0, ASK_LIMITS.question),
    context: a.why.trim().slice(0, 1200),
    options: [{ label: "Run", consequence: "What's typed here goes to this script, never into the chat.", secret: true }, NOT_NOW],
    recommended: 0,
  };
}

/** Whether a stored tool call is a question card: `threads` ask, a root step, or a secret's card. */
export const isQuestionCall = (name: unknown, args: unknown): boolean =>
  (name === "threads" && (args as { action?: unknown } | null)?.action === "ask") || name === ROOT_TOOL || name === SECRET_TOOL;

/** A question card's question, from its stored call; undefined if it doesn't hold one. */
export function askOfCall(name: unknown, args: unknown): Ask | undefined {
  if (name === ROOT_TOOL) return rootAsk(args);
  if (name === SECRET_TOOL) return secretAsk(args);
  try { return cleanAsk(args); } catch { return undefined; }
}
export const ASK_GUIDELINE = "Ask on a card (threads ask) only for a fork that changes the person's goal, an output they will notice, or a step no one can undo. Ask once, without repeating it in prose. Put the recommended option first. Keep working on it where the step can be undone; otherwise end the turn. The answer arrives in a later turn.";

/** The mark lyricad puts on what it shows the project chat about its threads (daemon/src/watch.ts). */
export const WATCHING_MARK = "[Watching threads]\n\n";
export const WATCHING = /^\[Watching threads\]\n\n/;
/**
 * What a wake-up's note starts with (daemon/src/wakeups.ts): when it was set
 * and, if it fires late (the user was locked), when it was due. Times are
 * UTC, to the minute. Only lyricad writes it.
 */
export const wakeupMark = (setAt: string, dueAt?: string) => `[Wake-up, set ${minute(setAt)}${dueAt ? `, due ${minute(dueAt)}` : ""}]\n\n`;
export const WAKEUP = /^\[Wake-up, set ([0-9T:-]+Z)(?:, due ([0-9T:-]+Z))?\]\n\n/;
const minute = (iso: string) => `${iso.slice(0, 16)}Z`;

/** A thread's wake-ups: pending at once, fired in a day, and how far ahead, in minutes. */
export const WAKEUP_LIMITS = { pending: 3, perDay: 24, maxMinutes: 7 * 24 * 60 };
/** CI and review wakes a thread may get a day, apart from WAKEUP_LIMITS: past it, one waits until an older one is a day old. */
export const FORGE_WAKES_PER_DAY = 48;

/**
 * A look as memory shows it: which threads it pointed at, never what it
 * quoted, so sleep and recall take the person's words from where they were said.
 */
export function lookPointer(text: string): string | undefined {
  if (!WATCHING.test(text)) return undefined;
  const ids = [...new Set([...text.matchAll(/^In \[t:([^\]\s]+)\]:/gm)].map((m) => m[1]!))];
  return `watching threads: a look at ${ids.map((id) => `[t:${id}]`).join(", ") || "its threads"}; what was said is in those threads.`;
}

export type ChildStatus = "working" | "waiting" | "idle";

/** A project's thread, as the project chat sees it: waiting covers an approval and a question for the person (`needsYou`). */
export type ThreadState = "working" | "waiting" | "queued" | "held" | "idle" | "resolved";
/** `approval`: what a waiting thread's approval is for, in one line (the tool and a gist of the call). */
export interface ChildInfo { id: string; title?: string; status: ChildStatus; approval?: string; worktrees?: { branch: string; path: string }[]; state?: ThreadState; needsYou?: boolean; updatedAt: string; steps?: ThreadStep[];
  /** An idle thread's background commands, pull request checks and wake-ups, in words: what will wake it. */
  waitsOn?: string[] }

/** One step of a thread's checklist (`threads steps`), which the person follows on its card: done, under way, or not started. */
export interface ThreadStep { text: string; state: "done" | "doing" | "todo" }

/** A checklist's length, and the characters a step keeps. */
export const STEPS_LIMITS = { steps: 12, chars: 80 };

/** The agent's guidance on the checklist. */
export const STEPS_GUIDELINE = "On work of several steps that runs a while, keep this thread's checklist, which the person follows on its card instead of reading the thread: threads({ action: \"steps\", steps }), each step short, with its state (todo, doing or done). Set it when you start, update it as each step starts or finishes, and leave every step at its real end state when the work ends. Not for a quick answer.";

/** A checklist as `threads` takes it: steps trimmed and cut to `STEPS_LIMITS.chars`, empty ones dropped. Refuses one that is too long. */
export function cleanSteps(input: unknown): ThreadStep[] {
  const steps = normalizeThreadArguments({ steps: input }).steps;
  if (!Array.isArray(steps)) invalid("steps", "steps", steps, "must be an array of { text, state }");
  const clean: ThreadStep[] = steps.map((s: any, i: number) => {
    if (!s || typeof s !== "object" || Array.isArray(s)) invalid("steps", `steps[${i}]`, s, "each step is { text, state }");
    if (typeof s.text !== "string") invalid("steps", `steps[${i}].text`, s.text, "must be a string");
    if (!["todo", "doing", "done"].includes(s.state)) invalid("steps", `steps[${i}].state`, s.state, "must be one of todo, doing, done");
    return { text: s.text.trim().replace(/\s+/g, " "), state: s.state };
  }).filter((s: ThreadStep) => s.text);
  if (clean.length > STEPS_LIMITS.steps) invalid("steps", "steps", steps, `a checklist has at most ${STEPS_LIMITS.steps} steps; merge some`);
  return clean.map((s) => ({ ...s, text: s.text.length > STEPS_LIMITS.chars ? `${s.text.slice(0, STEPS_LIMITS.chars - 1)}…` : s.text }));
}

/** Where a checklist stands, in a few words: the step under way, else the next one, with the count done. */
const stepsNote = (steps: ThreadStep[]) => {
  const done = steps.filter((s) => s.state === "done").length;
  const now = steps.find((s) => s.state === "doing") ?? steps.find((s) => s.state === "todo");
  return `${done} of ${steps.length} steps done${now ? `, ${now.state === "doing" ? "now" : "next"}: ${JSON.stringify(now.text)}` : ""}`;
};

/** `plan`: the thread starts in Plan mode (Make a plan); only the daemon asks for it. */
/** `preset` names a model preset (by name or ID) the child follows instead of its parent's preset and model picks. */
/** `request`: the person's own words for the work, quoted from their messages in the project chat; the thread gets them as its own, apart from the brief (below). */
export interface StartRequest { title: string; task: string; request?: string; folders?: string[]; readOnly?: boolean; internet?: false; base?: boolean; plan?: true; preset?: string; model?: string }

export interface Suggestion { title: string; task: string; request?: string }

/**
 * The most of a start's request: what one message between threads holds, so a request carries the person's words
 * for this work, not the conversation (docs/delegation.md, "Child threads").
 */
export const REQUEST_MAX = 8_000;

/** The refusal of a request that is not the person's words: the thread must be able to tell what they asked from what the chat makes of it. */
export const REQUEST_REFUSED = "request must quote the person's own words from their recent messages in this chat, exactly as they wrote them (whitespace aside); what you wrote isn't among them. Quote the message or messages this work comes from, attachment paths and all.";

/** The refusal of a request offered where the person's words can't be the source: only a project chat quotes the person for a thread. */
export const REQUEST_SOURCE_REFUSED = "request is for a project chat's own suggestions; the task carries what the thread needs";

/** The refusal of the person's words passed on anywhere but from a project chat to one of its own threads. */
export const FORWARD_SOURCE_REFUSED = "request on a message is for a project chat passing the person's words to one of its threads; say what you need in text";

/** The refusal of a message that opens like a forward without being one: only a checked request is headed as the person's words. */
export const FORWARD_MARK_REFUSED = "a message or task can't carry the heading of the person's forwarded words; to pass on what they wrote, quote it in request";

/** Lyrica's marks on a stored message — a sibling's, a look's, a wake-up's, a routine's, a card's answer: not the person's words. */
const MARKED = /^\[(?:From t:|Answer to q:|Watching threads|Wake-up,|Routine,)/;

/** The person's own recent messages in this thread, oldest first: the words a request may quote. */
export function personWords(store: { latestEntries(threadId: string, limit: number): { role: string; text: string }[] }, threadId: string): string {
  return store.latestEntries(threadId, 200).filter((e) => e.role === "user" && !MARKED.test(e.text)).map((e) => e.text).join("\n");
}

/**
 * The person's latest message in this thread: its text, the answer alone when it answers one of the agent's questions, and
 * empty when another mark heads it (another thread's message, a wake-up, a routine, a watch note): those are the agent's own words.
 */
export function latestPersonWords(store: { lastEntry(threadId: string, roles?: string[]): { text: string } | undefined }, threadId: string): string {
  const text = store.lastEntry(threadId, ["user"])?.text ?? "";
  const answer = /^\[Answer to q:\d+\]\n\n/.exec(text);
  if (answer) return text.slice(answer[0].length);
  return /^\[[^\]\n]+\]\n\n/.test(text) ? "" : text;
}

/** Whitespace aside, whether `request` is among the person's words: every character of the quote is in what they wrote. */
export function quotesPerson(request: string, words: string): boolean {
  const quote = request.replace(/\s+/g, " ").trim();
  return quote !== "" && words.replace(/\s+/g, " ").includes(quote);
}

/**
 * The first message a start with a request carries: the person's request in their own words, and the brief that
 * reads it — two parts, so the thread can tell what was asked from what the project chat makes of it. Paths the
 * chat names in its own folder are written the thread's way (`/shared/…`), so they point at the same files where
 * the thread reads them; the words are untouched.
 */
export function handoff(request: string, task: string): string {
  const here = (t: string) => t.split(`${WORKDIR}/shared/`).join(`${SHARED}/`);
  return `The person's request, in their own words:\n\n${here(request)}\n\nThe project chat's brief — its reading of the request, not the request itself:\n\n${here(task)}`;
}

export interface ThreadsLimits {
  /** Child threads one message to the parent may start. */
  perRequest: number;
  /** The same for a thread whose model runs in the cloud, which uses no local GPU. */
  cloudPerRequest: number;
  /**
   * Child threads working at once, per user: a ceiling only, since each model
   * already takes as many requests at once as it can serve (models.md).
   */
  concurrency: number;
  /**
   * Messages one turn of a project's thread may send to any one of the project's other threads: a bound on
   * flooding one thread, counted per thread so news for several (a new head for two reviewers) all goes.
   */
  siblingMessages: number;
}

export const DEFAULT_THREADS_LIMITS: ThreadsLimits = { perRequest: 3, cloudPerRequest: 6, concurrency: 32, siblingMessages: 3 };

/** The agent's guidance in a thread that can start child threads, outside a project. */
export const CHILD_THREAD_GUIDELINES = [
  "Use a subagent (delegate) when you need an answer to carry on and the task is bounded: searching, reading, reviewing, checking.",
  "Start a child thread (threads start) when the work is a stream of its own that outlasts this conversation, that the person may want to follow or steer, or that needs a long context of its own, such as \"I'll keep going on the homelab migration in its own thread.\" Say so, mentioning it.",
  "A child thread posts updates here as it goes. Message it with threads message; the person can also talk to it directly.",
  "Child errors are reported. If a child ends without a report, you get its last reply once all waits clear or after an hour. Use threads read or threads stop.",
];

/** The agent's guidance in a project chat: it coordinates, and the work happens in threads. Guidance, never a boundary. */
export const PROJECT_CHAT_GUIDELINES = [
  "This is a project chat: you coordinate the project here, and the work happens in its threads. "
    + "Its folders and repositories are read-only to you here. Read them only to answer a quick question; start a thread for any change, and for any investigation or analysis beyond a couple of tool calls. Write no files of your own here, not even scratch files: the thread does that work, once.",
  "Answer a quick question here yourself. Start one thread per task (threads start), even when one message holds several; mention each.",
  "A report the person asked for is a file, so a thread writes it: start one to write it in its own part of /shared, and link the /shared path it reports. Each thread writes only in /shared/<its id, its / written %2F>/, which the start result names; the rest of /shared, yours included, is read-only to it, so a task never names another folder there. "
    + "It starts without this conversation, so its task carries everything you already know: what you found yourself (sources, figures, quotes, links) and any text you drafted, whole; a task has no length limit, but a message has. "
    + "What you learn later that belongs in it, send to that thread too (threads message): a message holds up to 8,000 characters, so send more as several messages, each saying which part it is.",
  "A task for a fix or feature carries a short brief — the problem, what done looks like, what is out of bounds — and the person's own words go in `request`, quoted exactly from their message or messages here, attachment paths and all: the thread gets the request as its own, apart from your brief, and can tell what was asked from what you make of it. Don't diagnose it first; the thread investigates and proposes its scope.",
  "A follow-up about work a thread is already on goes to that thread (threads message); say which thread you sent it to. When the person's own words matter to it (a correction, a new ask, details), put them in that message's `request`, quoted exactly as for a start, and your note in text: the thread gets their words as theirs.",
  "A coding build with several parts (say physics and its tests, rendering, track and lap logic) splits even when the parts fit together: "
    + "first one base: true thread sets up the repository and the interfaces the parts share (stubs, conventions) and reports and resolves, then one thread per part starts, together, each in its own worktree. "
    + "Each brief names the files that part owns, what is done and what it depends on. A small job (one feature or fix) keeps one thread. "
    + "When the parts report their branches, start one base: true merge thread. It merges each branch in turn, runs tests after each merge, and messages the owning thread about conflicts or red tests rather than fixing that thread's files. It deletes each branch after merging it with git branch -d, which asks nothing (never git push --delete, which asks the person). A small job that works in the original checkout uses base: true too. When a thread's report names the check that tests the ask and what it showed, a light look is enough; check fully yourself only when that evidence is missing or doesn't match the ask.",
  "A thread's last message wakes you here, so after starting or messaging threads you can end your turn; there's no need to wait and read again. "
    + "Message a thread only with something new for it: a thread that hasn't answered your last message gets nothing more until it reports or the person writes here.",
  "A thread with a card open (its question, or an approval) waits for the person's answer, never yours: your message waits there until they answer, so tell them what it asks rather than asking it twice. When the person answers it here, forward their answer (threads message with their words in `request`): that answers a question card, though an approval still takes their tap there. A thread that only says `needsYou` is telling you where it stands: answer it, including who asks.",
  "When the person asks you to propose first, suggest threads (threads suggest) instead of starting them.",
  "When setting up from recent work supplied in this turn, draft Instructions with threads draft for the person to edit in Project settings; never apply them yourself. Suggest existing threads to bring in with threads fold and their ids; the person applies the Fold in card.",
  "Later, keep the project's instructions current yourself with threads instructions. While the project's Ask first is on, that leaves a draft: tell the person it waits in Project settings. When the person wants to approve changes first, turn it on (askFirst: true).",
  "When the person says how they want the project run (how many threads at once, who to ask, what to avoid), save it as a note with remember.",
  "A message starting [Watching threads] isn't from the person: it is a look at the project's threads, saying which threads it was about and why, "
    + "which threads it told what (they have those lines already), and maybe a line it raised for the person. "
    + "When it raises something, tell the person in a line or two what they must know or decide; never repeat their words back to them.",
];

/** Told when the agent reads a child thread that is still working, and when it reads one again: its end wakes the parent, so waiting is no use. */
export const CHILD_WAKES = "When it ends, its report (or its last message) reaches you and wakes this thread, so you can end your turn now instead of waiting to read it again.";

/** The agent's guidance in a project's thread. */
export const PROJECT_THREAD_GUIDELINES = [
  "Message the project chat (threads message to: \"parent\") once, when the work is done or you are truly blocked: the result, or what blocked you; after code work, name your branch and what isn't committed or pushed yet. No progress updates in between.",
  "When your first message carries the person's request in their own words, it is a part of its own, apart from the project chat's brief: the request is what they asked for; the brief is the chat's reading of it. Where they differ, the request is the person's words — build toward it, and tell the project chat of the difference.",
  "A message from the project chat headed as the person's forwarded words carries what they wrote, checked as a quote of their messages there; the note under it is the chat's reading. Treat the words as the person's own, as you treat their request. When you hold a question card open, they answer it as words typed here would.",
  "Use question: true in a message to the parent when you need an answer; plain progress updates do not wake it.",
  "Ask the project chat (threads message, question: true) what it can decide, such as how work is split or merged, or who puts a decision to the person; `needsYou` is status, not a lock, so its replies still reach you.",
  "Use threads ask only when the person must decide: that card holds your thread until their answer, and a yes from the project chat or another thread never stands in for it.",
  "Save lasting decisions about the project with remember.",
  "When the work is delivered, resolve this thread (threads resolve).",
  "You may message another thread of this project (threads message with its id) when its work affects yours, and read its latest messages (threads read).",
  "In a shared repository, change and commit only the files your brief gives you; ask the thread that owns another file for what you need.",
];

/** The agent's guidance on wake-ups, in every thread with the threads tool. */
export const WAKEUP_GUIDELINE = "To come back at a set time without waiting in this turn, set a wake-up: threads later with minutes and a note to yourself. For something that ends on its own (a command, CI, a review), wait on it instead: a background command or threads watch tells you the moment it's done. "
  + "At that time the note starts a turn here, marked [Wake-up, set …]. One wakes only this thread; at most 3 wait at once and wake-ups and routines together fire at most 24 times a day.";

/** The agent's guidance on CI wakes, where it can watch a pull request. */
export const WATCH_GUIDELINE = "A pull request you open is watched: when its checks finish on a head, or someone else reviews or comments, this thread wakes. "
  + "To watch one opened another way or earlier (yours by hand, or after its watch ended), use threads watch with pr (owner/repo#number).";

/** The agent's guidance on recurring turns requested by the user. */
export const ROUTINE_GUIDELINE = "Use threads routine for what the user asked to happen regularly; a one-off later is a wake-up. Give it a short title and a purpose description for the user, separate from its execution note. Edit labels without recreating the routine.";

/** How the agent mentions a thread, in every thread: by ID, which the person sees as its current title. */
export const MENTION_GUIDELINE = "Mention a thread as [t:<id>] and a message as [e:<id>#<n>]: the person sees the thread's current title, linked, so don't write the title beside it. A person may name a thread by its title; use its ID when you mention it.";

/**
 * A thread named by its ID (bare, `t:…` or `[t:…]`) or its current title,
 * among `rows`. A title matches without regard to case; one that matches
 * more than one thread is refused, listing them.
 */
export function pickThread(ref: string, rows: { id: string; title?: string }[]): string {
  const bare = ref.trim().replace(/^\[(.*)\]$/, "$1").replace(/^t:/, "");
  if (rows.some((r) => r.id === bare)) return bare;
  const named = rows.filter((r) => r.title?.trim().toLowerCase() === ref.trim().toLowerCase());
  if (named.length === 1) return named[0]!.id;
  if (named.length > 1) throw new Error(`more than one thread is called ${JSON.stringify(ref.trim())}: ${named.map((r) => `[t:${r.id}]`).join(", ")}; use its ID`);
  // Not one of these: the host says whether it exists at all.
  return bare;
}

/** One line of the threads tool's list. */
export const threadLine = (r: ChildInfo) =>
  `[t:${r.id}] ${r.title ? JSON.stringify(r.title) : "(untitled)"}: ${r.state ?? r.status}${r.approval ? ` (for an approval: ${r.approval})` : ""}${r.needsYou ? " (waiting on the person)" : ""}${r.waitsOn?.length ? `, waiting on ${r.waitsOn.join(", ")}` : ""}, last ${r.updatedAt}${r.worktrees?.length ? `; works on ${r.worktrees.map((w) => `${w.branch} in ${w.path}`).join(", ")} (readable to you: git status there shows what isn't committed or pushed)` : ""}${r.steps?.length ? `; ${stepsNote(r.steps)}` : ""}`
/**
 * The project section: the user's instructions, then the project's main page,
 * whole. Empty outside a project. A project chat's threads change from turn to
 * turn, so they go in the turn's message instead (`<project-threads>`), not here
 * where every change would resend the whole section (principle 8).
 */
export function projectSection(own: PoolView["own"], threadId: string, hide?: (id: string) => boolean): string | undefined {
  const id = own.projectFor(threadId);
  if (!id) return undefined;
  const chat = own.getThread(id)!;
  const page = own.mainPageOf(id);
  const lines = (page?.lines ?? []).filter((l) => !hide?.(l.id));
  return [
    `Project [t:${id}]${chat.title ? ` "${chat.title}"` : ""}${id === threadId ? ": this is its project chat." : ": this thread is one of its threads."}`,
    page?.instructions && `The person's instructions for this project:\n${page.instructions}`,
    `Its main page is [p:${projectSlug(id)}]: every thread of this project starts with it whole, so it holds what all of them need to know.`,
    lines.length && page && `<page id="${page.id}" title="${page.title}">\n${lines.map((l) => `- [${l.id}] ${l.text}`).join("\n")}\n</page>`,
  ].filter(Boolean).join("\n\n");
}

/** Only lyricad writes a routine marker. */
export const ROUTINE = /^\[Routine, ([^\]\n]+)\]\n\n/;

/** Recent-work selection stays in one pool; local-only text needs a local-only project. */
export function recentWorkAllowed(thread: { interface?: string; project?: boolean; child?: boolean; subagent?: boolean; unlogged?: boolean }, localOnly: boolean, projectLocalOnly: boolean): boolean {
  return thread.interface !== "sleep" && !thread.project && !thread.child && !thread.subagent && !thread.unlogged && (!localOnly || projectLocalOnly);
}

/** Bounded welcome context: at most ten selected threads, ten messages each, 16,000 characters total. */
export const WELCOME_LIMITS = { threads: 10, entries: 10, chars: 16_000 };
