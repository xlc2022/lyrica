// The conversation: stored messages, then what's streaming now.
import { BrowserPrompt } from "./BrowserHandover.tsx";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { del, get, post, put, threadPath, u, type GoAhead, type ImagePart, type LiveCall, type Making, type Queued, type VideoPart, type ImageRetryOptions, type MemoryDetail, type MemoryMarked, type Message, type MessagePage, type MessagePart, type PermissionRequest, type Pool, type QuestionState, type Reaction, type SendResponse, type Speech, type ThreadRef, type ThreadSummary } from "./api.ts";
import { SkillCard } from "./Skills.tsx";
import { isQuestionPart, QuestionCard, ROOT_TOOL, SECRET_TOOL } from "./Question.tsx";
import { OutputBox } from "./CommandOutput.tsx";
import { ANSWER, repeatedFailures, storedLiveCopies, storedUserItems, type LiveItem } from "./live.ts";
import { useMentionText, useMentionTitles, useThreadMentions } from "./mentions.ts";
import { GoAheadMenu } from "./Modes.tsx";
import { ScheduleText } from "./Routines.tsx";
import { Icon } from "./icons.tsx";
import SHARED_UI from "./shared.json";
import { go, href, idHref, recalledHref } from "./route.ts";
import { RowMenu } from "./Machines.tsx";
import { ask, EDIT_MESSAGE_EVENT, type EditMessageRequest, EDIT_IMAGE_EVENT, type EditImageRequest } from "./links.ts";
import type { ShellContext } from "./Shell.tsx";
import type { useThread } from "./stream.ts";
import { FoldCard, stateTitle, stateWord, SuggestedCard, ThreadCard, type ProjectEnv } from "./Project.tsx";
import { ChecklistButton, StepLine } from "./Checklist.tsx";
import { findThread } from "./Thread.tsx";
import { EditBox, MessageActions, MessageMenu, type Rewinder } from "./Rewind.tsx";
import { shortModel } from "./ModelLabel.tsx";
import { CallStats, callLine } from "./CallStats.tsx";
import { ConfirmDialog, ErrorText, fullTime, Prose, sendsOnEnter, useAction, useDismiss, useKept, useKeptFocus, wakeTime, type Kept } from "./ui.tsx";
import { OfflinePage } from "./OfflinePage.tsx";
import { ContextAnswered, ContextQuestion } from "./ContextQuestion.tsx";
import { basename, fileTarget, InlineImage, isImagePath, isUnderWorkdir, largeUrl, Lightbox, PathText, SHARED, useFileLinks, type FileLinks } from "./paths.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { ArgList, resultFacts, ToolArgs } from "./ToolArgs.tsx";
import { Highlighted, langOfPath } from "./highlight.tsx";
import { JobNotice, parseJobNotice } from "./JobNotice.tsx";
import type { ReactNode } from "react";
import { foldLooks, raisedIn, toldIn, type Told } from "./looks.ts";
import { sortImages, type MessageImages as SortedImages, type RejectedImage } from "./rejects.ts";
import { agentName } from "./name.ts";
import { ReactButton, ReactionChips } from "./Reactions.tsx";
import { ReadAloudButton } from "./Voice.tsx";
import { MakingCards } from "./Making.tsx";
import { ArtifactCard } from "./Artifacts.tsx";
import { forwardedParts } from "../../core/src/forwarded.ts";

interface Props {
  ctx: ShellContext;
  pool: Pool;
  base: string;
  threadId: string;
  /** A subagent's thread: its messages say who sent them, and its replies are the subagent's. */
  subagent: boolean;
  thread: ReturnType<typeof useThread>;
  /** Branch, regenerate, edit and delete; not in a subagent's thread. */
  rewinder?: Rewinder;
  /** Messages from here on are being deleted (waiting for Undo). */
  hideFrom?: number;
  /** A child thread's parent's title, for what the parent sent. */
  parentTitle?: string;
  /** Whether Read aloud can be used here now, for its button's state. */
  speech?: Speech;
  /** Read aloud's problems, for the conversation's error line. */
  onError?: (message: string) => void;
  /** Text of a waiting message's edit whose message left the queue meanwhile. */
  onEditLost?: (text: string) => void;
  /** The waiting messages being edited, by ID, each with its text. */
  queueEdits?: QueueEdits;
  /** A project chat: its threads' cards go under the messages that started them, and its updates stay off the chat. */
  project?: ProjectEnv;
  /** A project's thread: its project, for the Suggested threads card it may show. */
  parentProject?: ProjectEnv;
}

export function Conversation({ ctx, pool, base, threadId, subagent, thread, rewinder, hideFrom, parentTitle, speech, onError, onEditLost, queueEdits, project, parentProject }: Props) {
  const { messages, live, hasMore, loadOlder, loaded } = thread;
  const [run, loading, error] = useAction();
  // Expanded tool markers, by call ID, so they stay open when the stored copy replaces the live one.
  const [openTools, setOpenTools] = useState<ReadonlySet<string>>(new Set());
  const toggleTool = (id: string) => setOpenTools((o) => { const n = new Set(o); if (!n.delete(id)) n.add(id); return n; });
  // Reasoning open in the live copy, by its text so far, handed to the stored copy that replaces it (Marker).
  const openThoughts = useRef(new Set<string>()).current;
  // The rows a Fold in card's dialog is open for, by call ID, so the dialog stays open when the stored copy replaces the live one.
  const [folding, setFolding] = useState<ReadonlyMap<string, number[]>>(new Map());
  const fold = useCallback((id: string, rows?: number[]) => setFolding((m) => { const n = new Map(m); if (rows) n.set(id, rows); else n.delete(id); return n; }), []);
  // What is typed in a card, and a subagent's work shown in one, for the stored copy that replaces the live one. Gone with the page: it may hold a password.
  const kept = useRef<Kept>(new Map()).current;
  // A waiting message that goes while it is being edited leaves its edited text to the message box.
  useEffect(() => {
    for (const [id, edit] of queueEdits ?? []) if (!live.queued.some((q) => q.id === id)) {
      queueEdits!.delete(id);
      if (edit.text.trim() && edit.text !== edit.from) onEditLost?.(edit.text);
    }
  }, [live.queued]); // eslint-disable-line react-hooks/exhaustive-deps
  // Subagents whose work is shown in their delegate card here: their approvals show there too.
  const [shown, setShown] = useState<ReadonlySet<string>>(new Set());
  const show = (id: string, on: boolean) => setShown((o) => { const n = new Set(o); if (on) n.add(id); else n.delete(id); return n; });
  // The image open large, held here: the message it was opened from may be replaced by its stored copy meanwhile.
  const [large, setLarge] = useState<{ path: string; url: string }>();
  const openLarge = useCallback((path: string, files: FileLinks) => setLarge({ path, url: largeUrl(files, path) }), []);
  const questions = new Map<string, QuestionState>();
  for (const m of messages) for (const p of m.parts) {
    if (p.type === "tool" && isQuestionPart(p)) {
      const q = thread.questions.find(q => q.n === m.n);
      if (q) questions.set(p.toolCallId, q);
    }
  }
  // A card still in the running turn carries the state its tool's end gave it, so it can be answered while the agent writes.
  for (const m of live.items) if (m.role === "assistant") for (const p of m.parts) {
    if (p.type === "tool" && p.question && !questions.has(p.toolCallId)) questions.set(p.toolCallId, p.question);
  }
  const env: Env = {
    // Mid-turn a reload would drop the reply still being written (its live copy ends with the refresh): the card shows its
    // answer by itself, and the turn's end reloads.
    questions, questionChanged: () => { if (!live.busy) thread.dispatch({ type: "refresh" }); ctx.refreshThreads(); ctx.refreshNotifications(); },
    busy: live.busy, settingsVersion: live.settings, lastUser: messages.findLast(m => m.role === "user")?.n, userId: ctx.user.id, you: ctx.user.displayName, pool, base, threadId, subagent, openTools, toggleTool, openThoughts, kept, folding, fold,
    permissions: live.permissions, making: live.making, ticks: live.subagents, show, rewinder, parentTitle, speech, onError: onError ?? (() => {}), project, parentProject,
    lastHers: messages.findLast((m) => m.role === "assistant")?.n, large: openLarge, threads: ctx.threads,
    ...(live.liveCall && !live.gpuWait ? { liveCall: live.liveCall } : {}),
  };
  const liveCopies = hideFrom === undefined ? storedLiveCopies(live.items, messages) : new Set<number>();
  const shownMessages = hideFrom === undefined && !liveCopies.size ? messages : messages.filter((m) => (hideFrom === undefined || m.n < hideFrom) && !liveCopies.has(m.n));
  // Anchors are entry numbers, including entries the API doesn't display. Use the first
  // message at or after the anchor (contracts.md), so a card stays put as later messages arrive.
  // Threads with no remaining anchor sit under the last message instead.
  const cards = new Map<number, ThreadSummary[]>();
  for (const t of project?.overview.threads ?? []) {
    const anchor = t.anchor;
    const message = anchor === undefined ? undefined : shownMessages.find((m) => m.n >= anchor);
    const n = (message ?? shownMessages.at(-1))?.n;
    if (n !== undefined) cards.set(n, [...cards.get(n) ?? [], t]);
  }
  const looks = useMemo(() => foldLooks(shownMessages, pool), [shownMessages, pool]);
  const storedUsers = storedUserItems(live.items, messages);
  return (
    <>
      {hasMore && <button type="button" className="older" disabled={loading} onClick={() => run(loadOlder)}>Show earlier messages</button>}
      <ErrorText error={error} />
      {loaded && !project && !messages.length && !live.items.length && !live.queued.length && <p className="muted empty">Say hello.</p>}
      {!shownMessages.length && project?.overview.threads.map(t => <ThreadCard key={t.id} t={t} userId={ctx.user.id} env={project} />)}
      {conversationNodes(shownMessages, hideFrom === undefined ? live.items.filter((_, i) => !storedUsers.has(i)) : [], live.busy, env, ctx.user.displayName, looks, cards)}
      {live.busy && live.gpuWait
        ? <p className="thinking-dots" role="status"><span>{live.gpuWait.loading ? "Loading the model…" : `Waiting for the GPU, busy with ${live.gpuWait.busyWith ?? "other work"}…`}</span></p>
        : live.busy && !live.items.some((x) => x.role === "assistant") && <p className="thinking-dots" role="status">{env.liveCall && callLine(env.liveCall.call, 0) ? <><span className="sr-only">{agentName()} is thinking…</span><CallStats live={env.liveCall} /></> : <span>{agentName()} is thinking…</span>}</p>}
      {/* A compaction running (the agent's, a /compact, or Pi's at the window's edge): the stored Compacted marker takes its place. */}
      {live.compacting && <div className="marker" data-type="compacting" role="status"><span className="marker-line">Compacting <span className="state" data-state="running">running</span></span></div>}
      {live.permissions.filter((p) => !p.subagent || !shown.has(p.subagent.threadId) || p.subagent.threadId === threadId)
        .map((p) => <PermissionPrompt key={p.requestId} base={base} p={p} env={env} />)}
      {live.errors.map((e, i) => <p key={i} className="error turn-error" role="alert">{e}</p>)}
      {live.offline && (
        <p className="turn-error" role="status" title={live.offline.tried.map((t) => `${t.label}: ${t.reason}`).join("\n")}>
          No model reachable.{live.queued.length ? " Sent when one is back." : ""}
        </p>
      )}
      {live.queued.map((q, i) => (
        <QueuedRow key={q.id} base={base} i={i} q={q} who={ctx.user.displayName} busy={live.busy} edits={queueEdits} onError={onError ?? (() => {})} />
      ))}
      {/* Under the message it holds (docs/ux.md, "The context window question"). */}
      {live.contextAsk && <ContextQuestion key={live.contextAsk.offeringId} base={base} ask={live.contextAsk} />}
      {large && createPortal(<Lightbox path={large.path} url={large.url} bare onClose={() => setLarge(undefined)} />, document.body)}
    </>
  );
}

/** The waiting messages being edited, by ID: the text each edit began with, and its text now. */
export type QueueEdits = Map<string, { from: string; text: string }>;

/**
 * A message waiting behind the agent's turn: the faded row (docs/ux.md, "A message waiting behind the agent's turn").
 * All three actions name the waiting message by ID and report a refusal above the message box.
 */
function QueuedRow({ base, i, q, who, busy, edits, onError }: { base: string; i: number; q: Queued; who: string; busy: boolean; edits?: QueueEdits; onError: (message: string) => void }) {
  // The text as it was when editing began, for the editor to open on.
  const [editing, setEditing] = useState<string | undefined>();
  const close = () => { edits?.delete(q.id); setEditing(undefined); };
  const save = (text: string) => put(`${base}/queue/${i}`, { text, id: q.id }).then(close, (err: Error) => onError(err.message));
  return (
    <div className="msg user queued">
      <div className="who">
        <span>{who} · {SHARED_UI.messages.waiting}</span>
        {/* While the agent works: into its turn after its current step, rather than after the turn. */}
        {busy && <button type="button" className="link sm steer" title={`Sent into the turn after the current step, not when the turn ends.`}
          onClick={() => post(`${base}/queue/${i}/steer`, { id: q.id }).catch((err: Error) => onError(err.message))}>Steer now</button>}
        {editing === undefined && <button type="button" className="link sm edit" title="Edits the waiting message. Keeps its place in the queue."
          onClick={() => setEditing(q.text)}>Edit</button>}
        {editing === undefined && !q.generated && <button type="button" className="link sm" title={SHARED_UI.messages.deleteQueued}
          onClick={() => del(`${base}/queue/${encodeURIComponent(q.id)}`).catch((err: Error) => onError(err.message))}>Delete</button>}
      </div>
      {editing === undefined ? <div className="body">{q.text}</div> : <EditBox text={editing} onChange={(text) => edits?.set(q.id, { from: editing, text })} onCancel={close} onSend={save} />}
    </div>
  );
}

export interface Env {
  questions: Map<string, QuestionState>;
  questionChanged: () => void;
  busy: boolean;
  settingsVersion: number;
  lastUser?: number;
  userId: string;
  parentTitle?: string;
  you: string;
  pool: Pool;
  /** The open thread's API path, where its permission requests are answered. */
  base: string;
  threadId: string;
  subagent: boolean;
  openTools: ReadonlySet<string>;
  toggleTool: (id: string) => void;
  /**
   * Reasoning open in a live reply, by its whole text so far: reasoning has no ID, so the stored copy that replaces the
   * live one at turn end opens if its text is one of these, and takes it out.
   */
  openThoughts: Set<string>;
  /** What was typed or opened in a card, for the stored copy that replaces the live one. */
  kept: Kept;
  /** Rendering a live reply, not yet stored. */
  live?: boolean;
  /** Fold in dialogs open, by call ID: the rows each asks about. */
  folding: ReadonlyMap<string, number[]>;
  fold: (id: string, rows?: number[]) => void;
  permissions: PermissionRequest[];
  /** What the agent's image calls are making now, by call: each shows a placeholder under its marker. */
  making: Record<string, Making>;
  ticks: Record<string, number>;
  /** A delegate card shows or hides a subagent's work. */
  show: (threadId: string, on: boolean) => void;
  rewinder?: Rewinder;
  /** The agent's last stored message, which takes over a reading begun while it was written. */
  lastHers?: number;
  speech?: Speech;
  onError: (message: string) => void;
  project?: ProjectEnv;
  parentProject?: ProjectEnv;
  /** The thread list, where a child's card finds its checklist. */
  threads: ThreadSummary[];
  /** Opens an image from a message large, over the conversation. */
  large: (path: string, files: FileLinks) => void;
  /** The model request the turn waits on, unless it waits for the GPU: its counts take the dots' place. */
  liveCall?: { call: LiveCall; since: number };
}

/** The agent's messages that hold only markers, waiting to be drawn together once the run ends. */
export interface Quiet { key: string; n?: number; parts: MessagePart[]; streaming: boolean; live?: boolean }

/** A part that is one of the agent's inner workings: a marker, never text, an image or a card. */
export function isMarker(p: MessagePart): boolean {
  if (p.type === "thinking" || p.type === "recall" || p.type === "remember") return true;
  if (p.type !== "tool") return false;
  // A root step or a secret's card is a question card once its call has returned, so it ends a run; while it runs, or when it failed, a marker.
  if (p.name === ROOT_TOOL || p.name === SECRET_TOOL) return !!p.isError || p.result === undefined;
  // Rejecting or clearing attempts shows no image: a marker, which can fold into a run. The agent's other image calls show an image.
  if (p.name === "image") return ["reject", "clear_rejected"].includes((p.args as { action?: string } | null)?.action ?? "");
  if (p.name === "delegate" || p.name === "propose_plan") return false;
  if (p.name === "threads") return (p.args as { action?: string } | null)?.action === "steps" || isPoll(p);
  return true;
}

/** `sleep N`, optionally then `echo` of a word or two, trimmed and without a last `;`: what the agent runs to wait. Its words, unquoted, are what it prints. */
const SLEEP = /^sleep\s+\d+(?:\.\d+)?[smh]?(?:\s*(?:&&|;)\s*echo((?:\s+(?:"[^"\n]*"|'[^'\n]*'|[^\s"';&|]+))*))?$/;
/** The guard's refusal of a third identical thread read (extension/src/turn-tools.ts): about the agent's waiting, nothing to show. */
const READ_AGAIN = "You already read this thread";

/**
 * A call that only waits or checks on a thread, with nothing of its own to show (docs/ux.md §6): a sleep whose output is
 * only its echo, a thread read, or the guard's refusal of a read made again. A sleep that printed anything else, or failed,
 * is not one.
 */
export function isPoll(p: MessagePart): boolean {
  if (p.type !== "tool") return false;
  const args = (p.args ?? {}) as { command?: unknown; action?: unknown };
  if (p.name === "threads" && args.action === "read") return !p.isError || String(p.result ?? "").startsWith(READ_AGAIN);
  if (p.name !== "bash" || p.isError || typeof args.command !== "string") return false;
  const m = SLEEP.exec(args.command.trim().replace(/;$/, "").trimEnd());
  if (!m) return false;
  if (p.result === undefined) return true;
  const out = p.result.trim();
  const echoed = [...(m[1] ?? "").matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((w) => w[1] ?? w[2] ?? w[3]).join(" ");
  return out === "" || out === "(no output)" || out === echoed;
}

/** A poll that only waited: a sleep or a refused read. One folds its run; a single read of a thread stays its card. */
const waits = (p: MessagePart) => isPoll(p) && !(p.type === "tool" && p.name === "threads" && !p.isError);

/**
 * The conversation's nodes, in order: stored messages, then the live ones. The agent's messages that are only markers get no
 * header line; a run of three or more such markers, or any with a sleep or a refused read in it (waits), up to its next
 * text, image or card or the person's next message, folds into one ToolRun marker (docs/ux.md §6, Lyrica's inner workings). Along the way, the images the agent's image parts
 * showed since the person's last message are collected, so its prose doesn't show the same image again. The agent's messages
 * around rejected attempts, from the first to the last (rejects.ts, `fold`), fold under the "<n> rejected" marker.
 */
function conversationNodes(stored: Message[], liveItems: LiveItem[], busy: boolean, env: Env, you: string,
  looks: { told: Map<string, Told[]>; folded: Set<string> }, cards: Map<number, ThreadSummary[]>): ReactNode[] {
  const nodes: ReactNode[] = [];
  let quiet: Quiet[] = [];
  let shown = new Set<string>();
  // The agent's tool calls since the person's last message or its last words: the pages among them show under its next words.
  let read: MessagePart[] = [];
  // The messages folding under a "<n> rejected" marker, while the fold runs: its group, the key it ends at, and its turns so far.
  let fold: { key: string; ns: number[]; group: RejectedImage[]; until: string; untilParts?: number; turns: ReactNode[]; streaming: boolean } | undefined;
  const liveEnv: Env = { ...env, live: true };
  const quietNode = (q: Quiet) => <section key={q.key} className="turn quiet" id={q.n !== undefined ? `m-${q.n}` : undefined}><Parts parts={q.parts} env={q.live ? liveEnv : env} bare streaming={q.streaming} /></section>;
  const flush = () => {
    if (!quiet.length) return;
    const markers = quiet.reduce((a, q) => a + q.parts.length, 0);
    if (markers >= 3 || quiet.some((q) => q.parts.some(waits))) nodes.push(<ToolRun key={runKey(quiet)} runs={quiet} env={env} />);
    else for (const q of quiet) nodes.push(quietNode(q));
    quiet = [];
  };
  const endFold = () => {
    if (!fold) return;
    nodes.push(<RejectedImages key={`fold:${fold.key}`} parts={fold.group} env={env} ns={fold.ns} turns={fold.turns} streaming={fold.streaming} />);
    fold = undefined;
  };
  type E = { key: string; stored?: Message; live?: LiveItem; streaming: boolean };
  const all: E[] = [
    ...stored.map((m): E => ({ key: m.id, stored: m, streaming: false })),
    ...liveItems.map((item, i): E => ({ key: `live-${i}`, live: item, streaming: busy && i === liveItems.length - 1 })),
  ];
  // A retry that failed the same way as the attempt before it: one error line, not one per attempt.
  const repeats = repeatedFailures(all.map((e) => e.stored ?? e.live));
  const entries = all.filter((_, i) => !repeats.has(i));
  // The agent's rejected attempts fold into one group per turn, and its pick shows last (rejects.ts).
  const images = sortImages(entries.map((e) => e.stored
    ? { key: e.key, user: e.stored.role === "user", parts: e.stored.role === "assistant" ? e.stored.parts : undefined }
    : { key: e.key, user: e.live?.role === "user", parts: e.live?.role === "assistant" ? e.live.parts : undefined }));
  for (const e of entries) {
    let m = e.stored;
    let agentParts = m ? (m.role === "assistant" && !m.error && !cards.has(m.n) ? m.parts : undefined) : e.live?.role === "assistant" && !e.live.error ? e.live.parts : undefined;
    let own = images.get(e.key);
    // A fold holds only the agent's messages: anything else in its way (a notice, an error) ends it early, and the rest stays in the open.
    if (fold && !agentParts) endFold();
    if (agentParts && own?.fold) {
      flush();
      const [group] = own.groups.values();
      fold = { key: e.key, ns: [], group: group!, until: own.fold, ...(own.foldParts === undefined ? {} : { untilParts: own.foldParts }), turns: [], streaming: false };
      // Its thumbnails stand at the top of the fold's box, not as a marker inside it.
      own = { ...own, groups: new Map() };
    }
    if (agentParts) read.push(...agentParts);
    // The fold's last message is split where the kept image's call begins: the agent's words before it fold, the call and the image stay.
    if (fold && agentParts && e.key === fold.until && fold.untilParts) {
      const at = fold.untilParts;
      const before = agentParts.slice(0, at);
      const model = m?.model ?? (e.live?.role === "assistant" ? e.live.model : undefined);
      const modelDisplayName = m?.modelDisplayName ?? (e.live?.role === "assistant" ? e.live.modelDisplayName : undefined);
      const seenBefore = new Set(shown);
      for (const p of before) if (p.type === "image") for (const path of p.paths) shown.add(path);
      const imagesOf = (from: number, to: number): SortedImages | undefined => own && {
        parts: new Map([...own.parts].filter(([i]) => i >= from && i < to).map(([i, v]) => [i - from, v])),
        groups: new Map([...own.groups].filter(([i]) => i >= from && i < to).map(([i, v]) => [i - from, v])),
      };
      fold.turns.push(<Parts key={`${e.key}-folded`} parts={before} env={m ? env : liveEnv} model={model} modelDisplayName={modelDisplayName} at={m?.createdAt} shown={seenBefore} images={imagesOf(0, at)} />);
      if (m) fold.ns.push(m.n);
      endFold();
      agentParts = agentParts.slice(at);
      own = imagesOf(at, Infinity);
      if (m) m = { ...m, parts: agentParts };
    }
    const into = fold ? fold.turns : nodes;
    // A live reply with nothing in it yet (the agent's next request, its prompt still being read) joins the run of calls before it,
    // so the run keeps the reply's counts under it rather than a name line standing alone until the first marker arrives.
    if (agentParts && (agentParts.length ? agentParts.every(isMarker) : !!e.live && !fold && quiet.length > 0)) {
      const q = { key: e.key, n: m?.n, parts: agentParts, streaming: e.streaming, live: !m };
      if (fold) into.push(quietNode(q)); else quiet.push(q);
    } else {
      if (!fold) flush();
      const user = m ? m.role === "user" : e.live?.role === "user";
      if (user) { shown = new Set(); read = []; }
      let sources: Source[] | undefined;
      if (agentParts?.some((p) => p.type === "text" && p.text.trim())) { sources = sourcesOf(read); read = []; }
      for (const p of agentParts ?? []) if (p.type === "image") for (const path of p.paths) shown.add(path);
      const seen = new Set(shown);
      if (m) into.push(<StoredMessage key={m.id} m={m} env={env} you={you} told={looks.told.get(m.id)} folded={looks.folded.has(m.id)} cards={cards.get(m.n)} shown={seen} images={own} sources={sources} />);
      else if (e.live) into.push(<LiveMessage key={e.key} item={e.live.role === "assistant" && agentParts ? { ...e.live, parts: agentParts } : e.live} env={liveEnv} you={you} streaming={e.streaming} shown={seen} images={own} sources={sources} />);
    }
    if (fold) { fold.streaming = e.streaming; if (m) fold.ns.push(m.n); if (e.key === fold.until) endFold(); }
  }
  endFold();
  flush();
  return nodes;
}

/**
 * A run's identity: its first call's ID, which stays put while the live copy's keys shift and the stored copy replaces
 * it. Keyed by it, the run's box isn't remounted mid-turn, which would lose where the person had scrolled it.
 */
export function runKey(runs: Quiet[]): string {
  const first = runs.flatMap((r) => r.parts).find((p) => p.type === "tool");
  return `run:${first?.type === "tool" ? first.toolCallId : runs[0]!.key}`;
}

/**
 * A run of the agent's tool calls as one marker: "<n> tool calls", running while the turn goes on and "· <m> failed" after it, which opens
 * to its calls in the conversation's own scroll (never a box that scrolls inside it), every marker in it opening as before. Open state follows the first call's ID, so it survives
 * the stored copy replacing the live one.
 */
function ToolRun({ runs, env }: { runs: Quiet[]; env: Env }) {
  const parts = runs.flatMap((r) => r.parts);
  const key = runKey(runs);
  const open = env.openTools.has(key);
  const tools = parts.filter((p) => p.type === "tool");
  const streaming = runs.at(-1)!.streaming;
  const running = streaming || tools.some((p) => p.type === "tool" && p.result === undefined);
  // The guard turning away a read made again is about the agent's waiting, not a failure to show.
  const failed = tools.filter((p) => p.type === "tool" && p.isError && !isPoll(p)).length;
  const n = tools.length || parts.length;
  const word = tools.length ? (n === 1 ? "tool call" : "tool calls") : (n === 1 ? "step" : "steps");
  return (
    <div className="marker tool-run" data-type="toolrun" id={runs[0]!.n !== undefined ? `m-${runs[0]!.n}` : undefined}>
      <button type="button" aria-expanded={open} onClick={() => env.toggleTool(key)}>
        {/* One run of text, so its words sit a space apart rather than the button's flex gap. */}
        <span><span className="num">{n}</span> {word}{running ? <> <span className="state" data-state="running">running</span></> : failed ? <> · <span className="state" data-state="failed"><span className="num">{failed}</span> failed</span></> : null}</span>
        <Icon name="down" />
      </button>
      {/* Open, the reply's one indicator ends the box, after the newest call. Closed, its counts stand under the marker
          while a model request has them; between requests, while the agent's tools run, the marker's "running" says it all. */}
      {open ? (
        <div className="marker-body run-body">
          {runs.map((r) => r.parts.map((p, i) => (p.type === "text" || p.type === "image" || p.type === "video" || p.type === "artifact" ? null : <Marker key={`${r.key}-${i}`} part={p} env={r.live ? { ...env, live: true } : env} />)))}
          {streaming && <CallStats live={env.liveCall} />}
        </div>
      ) : streaming && env.liveCall && callLine(env.liveCall.call, 0) && <div className="run-call"><CallStats live={env.liveCall} /></div>}
    </div>
  );
}

function StoredMessage({ m, env, you, cards, told, folded, shown, images, sources }: { m: Message; env: Env; you: string; cards?: ThreadSummary[]; told?: Told[]; folded?: boolean; shown?: ReadonlySet<string>; images?: SortedImages; sources?: Source[] }) {
  const after = cards?.map((t) => <ThreadCard key={t.id} t={t} userId={env.userId} env={env.project!} />);
  if (m.role === "user") {
    if (m.from?.kind === "parent" || m.from?.kind === "thread") return <><FromThread text={m.parts.map((p) => (p.type === "text" ? p.text : "")).join("")} from={m.from} env={env} n={m.n} />{after}</>;
    if (m.from?.kind === "routine") return <><ScheduledMarker text={m.parts.map(p => p.type === "text" ? p.text : "").join("")} schedule={m.from.schedule} env={env} n={m.n} />{after}</>;
    if (m.from?.kind === "wakeup") return <><ScheduledMarker text={m.parts.map((p) => (p.type === "text" ? p.text : "")).join("")} setAt={m.from.setAt} dueAt={m.from.dueAt} env={env} n={m.n} />{after}</>;
    if (m.from?.kind === "watching") return <><LookMarker text={m.parts.map((p) => (p.type === "text" ? p.text : "")).join("")} told={told ?? []} env={env} n={m.n} />{after}</>;
    const fromAgent = m.from?.kind === "lyrica";
    const who = fromAgent ? agentName() : m.from?.kind === "user" ? (m.from.name || you) : you;
    return <><UserMessage text={m.parts.map((p) => (p.type === "text" ? p.text : "")).join("")} you={who} n={m.n} at={m.createdAt} rewinder={env.rewinder} env={env} fromAgent={fromAgent} reactions={m.reactions} />{after}</>;
  }
  if (m.role === "notice") {
    return <>{m.parts.map((p, i) => (p.type === "delegation"
      ? <Notice key={i} text={p.text} status={p.status} threads={p.threads} env={env} />
      : p.type === "compacted" ? <CompactedMarker key={i} part={p} env={env} />
      : <Notice key={i} text={p.type === "text" ? p.text : ""} env={env} />))}{after}</>;
  }
  return (
    <>
      <Parts parts={m.parts} env={env} model={m.model} modelDisplayName={m.modelDisplayName} n={m.n} at={m.createdAt} folded={folded} reactions={m.reactions} shown={shown} images={images} sources={sources} />
      {m.error && <p className="error turn-error">{m.error}</p>}
      {m.paid && <p className="warn-text turn-paid">{m.paid}</p>}
      {after}
    </>
  );
}

const WATCHING_MARK = "[Watching threads]\n\n";
/** The line lyricad puts on what a parent or a sibling thread sent, as a live item carries it (core/src/threads.ts). */
const FROM_PARENT = /^\[From t:([^\]\s]+)\]\n\n/;
/** The line lyricad puts on a card's answer, as a live item carries it (core/src/threads.ts, answerMark). */
/** The line lyricad puts on the agent's note when a wake-up fires, as a live item carries it (core/src/threads.ts, WAKEUP). */
const WAKEUP = /^\[Wake-up, set ([0-9T:-]+Z)(?:, due ([0-9T:-]+Z))?\]\n\n/;

/**
 * A look at the project's threads (docs/ux.md §6: one-line markers for the agent's inner workings): "Checked the other threads",
 * with how many it told, expanding to the threads looked at and what it sent each. Never the person's bubble.
 */
function LookMarker({ text, told, env, n }: { text: string; told: Told[]; env: Env; n?: number }) {
  const [open, setOpen] = useState(false);
  const ids = [...new Set([...text.matchAll(/^In \[t:([^\]\s]+)\]:/gm)].map((m) => m[1]!))];
  const raised = raisedIn(text);
  const waits = text.split("\n").filter((line) => line.startsWith("In [t:") && line.includes("it is waiting for an approval: "));
  return (
    <div className="marker look" data-type="watching" id={n !== undefined ? `m-${n}` : undefined}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>Checked the other threads{told.length > 0 && <> · told <span className="num">{told.length}</span></>}</span><Icon name="down" />
      </button>
      {open && (
        <div className="marker-body">
          {ids.length > 0 && <div className="prose small"><AgentProse text={`Looked at ${ids.map((id) => `[t:${id}]`).join(", ")}.`} env={env} /></div>}
          {waits.map((line) => <div key={line} className="prose small"><AgentProse text={line} env={env} /></div>)}
          {told.map((t, i) => (
            <div key={i} className="prose small look-told">
              <AgentProse text={`To ${t.threads.map((x) => `[t:${x.pool === env.pool ? "" : `${x.pool}/`}${x.id}]`).join(", ") || "a thread"}: ${t.text}`} env={env} elsewhere />
            </div>
          ))}
          {raised && <div className="prose small"><AgentProse text={`Raised: ${raised}`} env={env} /></div>}
          {env.rewinder && n !== undefined && <div className="row"><MessageMenu n={n} role="user" rewinder={env.rewinder} branch /></div>}
        </div>
      )}
    </div>
  );
}

function LiveMessage({ item, env, you, streaming, shown, images, sources }: { item: LiveItem; env: Env; you: string; streaming: boolean; shown?: ReadonlySet<string>; images?: SortedImages; sources?: Source[] }) {
  if (item.role === "user") {
    if (item.text.startsWith(WATCHING_MARK)) { const text = item.text.slice(WATCHING_MARK.length); return <LookMarker text={text} told={toldIn(text, env.pool)} env={env} />; }
    const parent = FROM_PARENT.exec(item.text);
    if (parent) return <FromThread text={item.text.slice(parent[0].length)} from={{ kind: "thread", threadId: parent[1]! }} env={env} />;
    const routine = /^\[Routine, ([^\]\n]+)\]\n\n/.exec(item.text);
    if (routine) return <ScheduledMarker text={item.text.slice(routine[0].length)} schedule={routine[1]!} env={env} />;
    const wake = WAKEUP.exec(item.text);
    if (wake) return <ScheduledMarker text={item.text.slice(wake[0].length)} setAt={wake[1]!} dueAt={wake[2]} env={env} />;
    // A card's answer, taken into the running turn: the person's own words, as its stored copy shows them.
    const answer = ANSWER.exec(item.text);
    return <UserMessage text={answer ? item.text.slice(answer[0].length) : item.text} you={you} env={env} />;
  }
  // A look kept without a turn: the same marker, until its stored copy replaces this one.
  if (item.role === "notice" && item.status === "watching") {
    const text = item.text.startsWith(WATCHING_MARK) ? item.text.slice(WATCHING_MARK.length) : item.text;
    return <LookMarker text={text} told={item.told ? item.told.map((t) => ({ threads: [{ pool: env.pool, id: t.threadId }], text: t.text })) : toldIn(text, env.pool)} env={env} />;
  }
  if (item.role === "notice") return <Notice text={item.text} status={item.status} threads={item.threads} env={env} />;
  if (item.role === "context") return <ContextAnswered model={item.model} tokens={item.tokens} />;
  return (
    <>
      <Parts parts={item.parts} env={env} model={item.model} modelDisplayName={item.modelDisplayName} streaming={streaming && !item.error} shown={shown} images={images} sources={sources} />
      {item.error && <p className="error turn-error" role="alert">{item.error}</p>}
    </>
  );
}

/** A message in the person's place; `fromAgent` when the agent wrote it (a subagent's task), so the threads it mentions show by title. Its paths are links. */
function UserMessage({ text, you, n, at, rewinder, env, fromAgent, reactions }: { text: string; you: string; n?: number; at?: string; rewinder?: Rewinder; env: Pick<Env, "userId" | "pool" | "threadId" | "large">; fromAgent?: boolean; reactions?: Reaction[] }) {
  const files = useFileLinks(env.userId, env.pool, env.threadId);
  const menu = rewinder && n !== undefined;
  const editing = menu ? rewinder.edits.get(n) : undefined;
  return (
    <div className="msg user" id={n !== undefined ? `m-${n}` : undefined}>
      <div className="who sent">
        <span className="who-head">
          <span className="who-name" title={you}>{you}</span>
          {at && <SentAt at={at} />}
        </span>
        {menu && rewinder.pinned.has(n) && <span className="badge pin-badge">pinned</span>}
      </div>
      {menu && editing !== undefined
        ? <EditBox text={editing} onCancel={() => rewinder.edit(n)} onSend={(t) => { rewinder.edit(n, t); return rewinder.rewind(n, { action: "edit", text: t }, n); }} />
        : fromAgent ? <div className="body prose"><AgentProse text={text} env={env} /></div> : <div className="body"><PathText text={text} files={files} large={(p) => env.large(p, files)} /></div>}
      {n !== undefined && <ReactionChips n={n} reactions={reactions} reactor={rewinder} agent={agentName()} />}
      {menu && editing === undefined && (
        <MessageActions n={n} role="user" rewinder={rewinder} text={text} onEdit={() => rewinder.edit(n, text)}
          react={<ReactButton n={n} reactions={reactions} reactor={rewinder} />} />
      )}
    </div>
  );
}

/**
 * When a message was sent: muted and mono after the name (and the model), its full date and time as the
 * tooltip. Only a stored message has a time, so a reply that is still streaming shows none.
 */
function SentAt({ at }: { at: string }) {
  if (Number.isNaN(Date.parse(at))) return null;
  return <span className="muted sent-at"><Sep /><time className="num" dateTime={at} title={fullTime(at)}>{wakeTime(at)}</time></span>;
}

/** The dot between the parts of a message's header line, with the same air on both sides. */
function Sep() {
  return <span className="sep"> · </span>;
}

/**
 * The agent's message: prose for text, one-line markers for everything else. `bare`: only markers, drawn without a header line
 * (the run they belong to is its inner workings). `shown`: image paths its image parts already showed this turn, so its
 * prose keeps them as links. `images`: how its image parts show, with the turn's rejected attempts (rejects.ts).
 */
/**
 * A page the agent read in a turn: its URL, the title web_fetch headed it with (a picture's name for a picture from the
 * offline copy), what to show for where it came from, whether it is on the server's own loopback, which a browser
 * can't open, and whether it came from the offline copy (core/src/kiwix.ts): a picture, which lyricad serves
 * (`/web/picture`), or an article, which it reads for the app (`/web/page`).
 */
export interface Source { url: string; title?: string; host: string; local?: boolean; picture?: boolean; offline?: boolean }

/** Which offline copy a fetch read from, as kiwix.ts names it ("the offline copy of Wikipedia (2026-08)"), without the date. */
const OFFLINE = /^(?:A picture from|Outside content from \S+ \() ?the offline copy of (.+?)(?: \(\d{4}-\d{2}\))?(?::|\), not from the user:)/;

/** The same for a web_search the offline copy answered alone (one naming Wikipedia). */
const OFFLINE_SEARCH = /^Outside content from a search of the offline copy of (.+?)(?: \(\d{4}-\d{2}\))? for "/;

/** "Offline Wikipedia" when a web_fetch result came from the offline copy instead of the address the agent asked for, or a web_search's from it alone. */
export function offlineCopyOf(result: string | undefined): string | undefined {
  const copy = result === undefined ? undefined : (OFFLINE.exec(result) ?? OFFLINE_SEARCH.exec(result))?.[1]?.trim();
  return copy ? `Offline ${copy}` : undefined;
}

/** A picture's name from its path: the file name with underscores as spaces and without its extensions. */
function pictureName(url: URL): string {
  let name = url.pathname.split("/").pop() ?? "";
  try { name = decodeURIComponent(name); } catch { /* as it is */ }
  return name.replace(/(\.(webp|png|jpe?g|gif|svg))+$/i, "").replace(/_/g, " ").trim();
}

/** A browse result's page: the address it names, then its title on the first line inside the markers (extension/src/web.ts). */
const BROWSED = /^Outside content from (\S+), not from the user:\n<<<web [0-9a-f]+>>>\n(.*)\n/;

/** The server's own loopback: 127.0.0.0/8, localhost or ::1. */
const isLoopback = (host: string) => /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/i.test(host);

/**
 * The pages the agent's web_fetch and browse calls read (since the person's last message or its last words, conversationNodes), once each in the order it read them: the URL it asked for (http or
 * https only), and the "# " title line that follows the outside-content marker in the result (core/src/web.ts). A read from
 * the offline copy (core/src/kiwix.ts) names the copy ("Offline Wikipedia") in place of the host, and a picture
 * from it takes the picture's name as its title.
 */
export function sourcesOf(parts: MessagePart[]): Source[] {
  const seen = new Map<string, Source>();
  for (const p of parts) {
    if (p.type !== "tool" || p.isError || p.result === undefined) continue;
    // A page browse showed: the address and title it answered with, its first two lines inside the markers.
    if (p.name === "browse") {
      const m = BROWSED.exec(p.result);
      let url: URL;
      try { url = new URL(m?.[1] ?? ""); } catch { continue; }
      if ((url.protocol !== "http:" && url.protocol !== "https:") || seen.has(url.href)) continue;
      const local = isLoopback(url.hostname);
      // A read on from an offset starts mid-page, where the first line isn't the title.
      const midway = Number((p.args as { offset?: unknown } | null)?.offset ?? 0) > 0;
      seen.set(url.href, { url: url.href, title: midway ? undefined : m![2]!.trim() || undefined, host: url.hostname.replace(/^www\./, ""), ...(local ? { local } : {}) });
      continue;
    }
    if (p.name !== "web_fetch") continue;
    let url: URL;
    try { url = new URL(String((p.args as { url?: unknown } | null)?.url ?? "").trim()); } catch { continue; }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || seen.has(url.href)) continue;
    const local = isLoopback(url.hostname);
    const copy = OFFLINE.exec(p.result)?.[1]?.trim();
    const picture = p.result.startsWith("A picture from ");
    const title = picture ? pictureName(url) : /^<<<web [0-9a-f]+>>>\n# (.+)$/m.exec(p.result)?.[1]?.trim();
    const host = copy ? `Offline ${copy}` : url.hostname.replace(/^www\./, "");
    seen.set(url.href, { url: url.href, title: title || undefined, host, ...(local ? { local } : {}), ...(copy ? (picture ? { picture: true } : { offline: true }) : {}) });
  }
  return [...seen.values()];
}

/**
 * Principle 1: where the agent's answer came from, under its reply (docs/ux.md, "The pages read for a reply"). One read from the
 * offline copy opens in the app, as the agent read it: an article in a viewer, a picture large, both through lyricad.
 * Any other opens in a new tab, except one on the server's loopback while this page isn't itself on a loopback
 * address: the browser can't reach it, so it is a plain chip.
 */
function Sources({ sources, env }: { sources: Source[]; env: Pick<Env, "userId" | "pool" | "threadId" | "large"> }) {
  const label = useId();
  const files = useFileLinks(env.userId, env.pool, env.threadId);
  const here = isLoopback(window.location.hostname);
  const [open, setOpen] = useState<Source>();
  return (
    <div className="sources">
      <span className="sources-label" id={label}>Sources</span>
      <ul aria-labelledby={label}>
        {sources.map((s) => {
          const tip = s.title ? `${s.title}\n${s.url}` : s.url;
          const inner = <>{s.title && <span className="source-title">{s.title}</span>}<span className="source-host">{s.host}</span></>;
          return (
            <li key={s.url}>
              {s.picture && files.picture ? <button type="button" className="source" title={tip} onClick={() => env.large(s.url, files)}>{inner}</button>
                : s.offline ? <button type="button" className="source" title={tip} onClick={() => setOpen(s)}>{inner}</button>
                : s.local && !here ? <span className="source" title={`${tip}\nOnly the server can open this address.`}>{inner}</span>
                : <a className="source" href={s.url} target="_blank" rel="noopener noreferrer" title={tip}>{inner}</a>}
            </li>
          );
        })}
      </ul>
      {open && createPortal(<OfflinePage url={open.url} title={open.title || open.host} online={open.local && !here ? undefined : new URL(open.url).hostname} env={env} onClose={() => setOpen(undefined)} />, document.body)}
    </div>
  );
}

function Parts({ parts, env, model, modelDisplayName, streaming, n, at, folded, reactions, bare, shown, images, sources = [] }: { parts: MessagePart[]; env: Env; model?: string; modelDisplayName?: string; streaming?: boolean; n?: number; at?: string; folded?: boolean; reactions?: Reaction[]; bare?: boolean; shown?: ReadonlySet<string>; images?: SortedImages; sources?: Source[] }) {
  const out: React.ReactNode[] = [];
  let prose: string[] = [];
  const flush = (key: number) => {
    if (!prose.length) return;
    out.push(
      <div key={`p${key}`} className="msg agent">
        <div className="body prose">
          <AgentProse text={prose.join("")} env={env} skipImages={shown} />
        </div>
      </div>,
    );
    prose = [];
  };
  parts.forEach((p, i) => {
    if (p.type === "text") { prose.push(p.text); return; }
    // In a project chat, a thread's start has its card under the message; no marker, so a turn that only started one takes no room.
    if (p.type === "tool" && p.name === "threads" && env.project && !p.isError && (p.args as { action?: string } | null)?.action === "start") return;
    // After a look, the threads the agent told are in the look's marker; the messages would show twice.
    if (folded && p.type === "tool" && p.name === "threads" && !p.isError && (p.args as { action?: string } | null)?.action === "message") return;
    flush(i);
    if (p.type === "video") { out.push(<MessageVideo key={i} part={p} env={env} />); return; }
    if (p.type === "artifact") { out.push(<ArtifactCard key={i} part={p} pool={env.pool} />); return; }
    if (p.type !== "image") {
      out.push(<Marker key={i} part={p} env={env} />);
      // Where the image or clip will be: its placeholder, until it arrives.
      const making = p.type === "tool" && p.name === "image" ? env.making[p.toolCallId] : undefined;
      if (making && p.type === "tool") out.push(<MakingCards key={`m${i}`} args={p.args} making={making} label={makingLabel(p.args)} url={(path) => `${env.base}/file?path=${encodeURIComponent(path)}`} />);
      return;
    }
    const group = images?.groups.get(i);
    if (group) out.push(<RejectedImages key={`r${i}`} parts={group} env={env} />);
    const shownPart = images?.parts.has(i) ? images.parts.get(i) : p;
    if (shownPart) out.push(<MessageImages key={i} part={shownPart} env={env} />);
  });
  flush(parts.length);
  // The one indicator while the agent writes, at the end of the live reply and only when its last part isn't text: the request's
  // counts when its server or Lyrica knows them, else three muted dots fading in turn.
  if (streaming && parts.at(-1)?.type !== "text") out.push(<CallStats key="dots" live={env.liveCall} />);
  // Read aloud only where the agent wrote words: a turn of cards and markers has nothing to read.
  const worded = parts.some((p) => p.type === "text" && p.text.trim());
  // A turn with nothing to show (a project chat's thread start, whose card stands under the message) takes no room.
  if (!out.length && !streaming) return null;
  if (bare) return <>{out}</>;
  // In a subagent's thread, the replies are the subagent's own work.
  const who = env.subagent ? "Subagent" : agentName();
  return (
    <section className="turn" id={n !== undefined ? `m-${n}` : undefined} aria-label={model ? `${who} (${model})` : who}>
      <div className="who sent">
        <span className="who-head">
          <span className="who-name" title={model ?? who}>{who}{model && <span className="muted"><Sep />{modelDisplayName ?? shortModel(model)}</span>}</span>
          {at && <SentAt at={at} />}
        </span>
        {env.rewinder && n !== undefined && env.rewinder.pinned.has(n) && <span className="badge pin-badge">pinned</span>}
      </div>
      {out}
      {sources.length > 0 && <Sources sources={sources} env={env} />}
      {n !== undefined && <ReactionChips n={n} reactions={reactions} reactor={env.rewinder} agent={who} />}
      {env.rewinder && n !== undefined && (
        <MessageActions n={n} role="assistant" rewinder={env.rewinder} model={model} text={parts.filter((p) => p.type === "text").map((p) => p.text).join("\n")}
          readAloud={worded && <ReadAloudButton url={`${env.base}/messages/${n}/speech`} also={n === env.lastHers ? `${env.base}/messages/live/speech` : undefined} speech={env.speech} onError={env.onError} />}
          react={<ReactButton n={n} reactions={reactions} reactor={env.rewinder} />} />
      )}
      {/* With Read aloud while agent writes on, the reply being written has the one button in its row, once it has words. */}
      {env.rewinder && n === undefined && streaming && worded && env.speech?.readAloudLive && (
        <div className="msg-actions" role="group" aria-label="Message actions"><ReadAloudButton url={`${env.base}/messages/live/speech`} speech={env.speech} onError={env.onError} /></div>
      )}
    </section>
  );
}

/** Where a made image was, once it is no longer in the thread's files. */
const GONE = "No longer in Files";

/** The model that made an image or clip, as `<endpoint>/<model>`: a shared endpoint's `shared.` belongs to its ID, not its name. */
const modelShown = (label: string) => label.replace(/^shared\./, "");

/** Principle 1: made images stay in the conversation, with their facts and rare actions (ux §3 and §6). */
function MessageImages({ part, env }: { part: ImagePart; env: Env }) {
  const links = useFileLinks(env.userId, env.pool, env.threadId);
  const files: FileLinks = { ...links, url: (path) => `${env.base}/file?path=${encodeURIComponent(path)}` };
  const [deleting, setDeleting] = useState<string>();
  // Deleted here, or no longer loading (deleted in Files): its place says so, without the image's actions.
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(new Set());
  // Two or more make a grid, as their placeholders did: the facts line once under it, a ⋯ under each.
  const grid = part.paths.length > 1;
  const made = <span className="cap">Made with {modelShown(part.model)}{part.tier && <> · {part.tier}</>}</span>;
  return (
    <div className={`message-images${grid ? " image-grid" : ""}`}>
      {deleting && (
        <ConfirmDialog title={`Delete ${basename(deleting)}?`} danger confirm="Delete" sentence={`${basename(deleting)} is deleted for good. This can't be undone.`}
          onCancel={() => setDeleting(undefined)}
          onConfirm={() => {
            const path = deleting;
            setDeleting(undefined);
            void post(`${env.base}/files/delete`, { paths: [path] }).then(() => setDeleted((d) => new Set(d).add(path)), (e: Error) => env.onError(e.message));
          }} />
      )}
      {part.paths.map((path) => deleted.has(path) ? <p key={path} className="message-image-gone muted">{GONE}</p> : (
        <div key={path} className="message-image">
          <InlineImage src={path} alt={basename(path)} label={basename(path)} files={files} large={(p) => env.large(p, files)} onGone={() => setDeleted((d) => new Set(d).add(path))} />
          <div className="image-facts">
            {!grid && made}
            <RowMenu label={`Image actions for ${basename(path)}`} items={[
              { label: "Download", onPick: () => { const a = document.createElement("a"); a.href = files.url(path); a.download = basename(path); a.click(); } },
              { label: SHARED_UI.files.copyPath, onPick: () => { void navigator.clipboard.writeText(path).catch((e: Error) => env.onError(e.message)); } },
              { label: "Show in Files", onPick: () => go({ page: "files", userId: env.userId, pool: env.pool, threadId: env.threadId, path }) },
              { label: "Edit…", onPick: () => { ask<EditImageRequest>(EDIT_IMAGE_EVENT, { base: env.base, path }); } },
              { label: "Delete…", danger: true, onPick: () => setDeleting(path) },
            ]} />
          </div>
        </div>
      ))}
      {grid && <div className="image-facts">{made}</div>}
    </div>
  );
}

/**
 * A clip the agent made (ux §3): its poster with a play button, which becomes the browser's own player, then the same facts
 * and rare actions as an image's. Without a poster the player shows at once.
 */
function MessageVideo({ part, env }: { part: VideoPart; env: Env }) {
  const url = `${env.base}/file?path=${encodeURIComponent(part.path)}`;
  const poster = `${env.base}/files/thumb?path=${encodeURIComponent(part.path)}`;
  const name = basename(part.path);
  const [playing, setPlaying] = useState(false);
  const [noPoster, setNoPoster] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [gone, setGone] = useState(false);
  if (gone) return <p className="message-image-gone muted">{GONE}</p>;
  // Sized to its shape before anything loads: at most 320 px tall and 420 px wide, as an image is.
  const ratio = part.width && part.height ? part.width / part.height : 16 / 9;
  return (
    <div className="message-image message-video" style={{ width: `min(100%, ${Math.round(Math.min(420, 320 * ratio))}px)` }}>
      {deleting && (
        <ConfirmDialog title={`Delete ${name}?`} danger confirm="Delete" sentence={`${name} is deleted for good. This can't be undone.`}
          onCancel={() => setDeleting(false)}
          onConfirm={() => { setDeleting(false); void post(`${env.base}/files/delete`, { paths: [part.path] }).then(() => setGone(true), (e: Error) => env.onError(e.message)); }} />
      )}
      {playing || noPoster
        ? <video className="clip" style={{ aspectRatio: ratio }} controls autoPlay={playing} playsInline src={url} poster={noPoster ? undefined : poster} aria-label={name} />
        : (
          <button type="button" className="clip clip-poster" style={{ aspectRatio: ratio }} aria-label={`Play ${name}`} title="Play" onClick={() => setPlaying(true)}>
            <img src={poster} alt="" onError={() => setNoPoster(true)} />
            <span className="clip-play"><Icon name="play" /></span>
          </button>
        )}
      <div className="image-facts">
        <span className="cap">Made with {modelShown(part.model)} · <span className="num">{part.duration.toFixed(1)}</span> s{part.audio && <> · sound</>}</span>
        <RowMenu label={`Clip actions for ${name}`} items={[
          { label: "Download", onPick: () => { const a = document.createElement("a"); a.href = url; a.download = name; a.click(); } },
          { label: SHARED_UI.files.copyPath, onPick: () => { void navigator.clipboard.writeText(part.path).catch((e: Error) => env.onError(e.message)); } },
          { label: "Show in Files", onPick: () => go({ page: "files", userId: env.userId, pool: env.pool, threadId: env.threadId, path: part.path }) },
          { label: "Delete…", danger: true, onPick: () => setDeleting(true) },
        ]} />
      </div>
    </div>
  );
}

/**
 * The agent's rejected attempts in a turn, as one closed marker, "<n> rejected", that opens to their images as small
 * thumbnails, each with its facts and actions, and under them the turns that folded with them (`turns`: the agent's messages
 * from the first attempt to the last, with their reasoning, words and tool calls). Open state follows the first
 * attempt's name, so the stored copy keeps it. Once the agent has deleted them at the person's word, the marker reads
 * "<n> rejected · deleted", and opens only when turns folded under it. Closed, the marker stands for its folded
 * messages (`ns`): it takes the first one's id, and names them all in `data-folds`, so a jump to one lands on it.
 */
function RejectedImages({ parts, env, ns, turns, streaming }: { parts: RejectedImage[]; env: Env; ns?: number[]; turns?: ReactNode[]; streaming?: boolean }) {
  const key = `rejected:${basename(parts[0]!.paths[0]!)}`;
  const open = env.openTools.has(key);
  const left = parts.filter((p) => !p.deleted);
  const gone = parts.length - left.length;
  const count = <span><span className="num">{parts.length}</span> rejected{!left.length && <> · deleted</>}{streaming && <> <span className="state" data-state="running">running</span></>}</span>;
  // Open, the messages carry their own ids, so the marker drops its copy.
  const id = ns?.length && !open ? `m-${ns[0]}` : undefined;
  const folds = ns?.length ? ns.join(" ") : undefined;
  if (!left.length && !turns?.length) return <div className="marker tool-run rejected-run" data-type="rejected" id={id} data-folds={folds}><span className="marker-static">{count}</span></div>;
  return (
    <div className="marker tool-run rejected-run" data-type="rejected" id={id} data-folds={folds}>
      <button type="button" aria-expanded={open} onClick={() => env.toggleTool(key)}>
        {count}
        <Icon name="down" />
      </button>
      {open && (
        <div className="marker-body rejected-body">
          {left.length > 0 && <div className="rejected-thumbs">
            {left.map((p) => <MessageImages key={p.paths[0]} part={p} env={env} />)}
            {gone > 0 && <p className="muted"><span className="num">{gone}</span> deleted</p>}
          </div>}
          {turns && turns.length > 0 && <div className="rejected-turns">{turns}</div>}
        </div>
      )}
    </div>
  );
}

function Marker({ part, env }: { part: Exclude<MessagePart, { type: "text" | "image" | "video" | "artifact" }>; env: Env }) {
  const thought = part.type === "thinking" ? part.text : undefined;
  // Stored reasoning opens if its live copy was open: the stored copy mounts in place of the live one at turn end.
  const [handed] = useState(() => !env.live && thought !== undefined && env.openThoughts.has(thought));
  const [localOpen, setLocalOpen] = useState(handed);
  // Open live reasoning holds its text so far for its stored copy, which takes it, so no later reasoning that reads the same opens.
  const held = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (handed && thought !== undefined) env.openThoughts.delete(thought);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const hold = env.live && localOpen ? thought : undefined;
    if (held.current === hold) return;
    if (held.current !== undefined) env.openThoughts.delete(held.current);
    if (hold !== undefined) env.openThoughts.add(hold);
    held.current = hold;
  }, [env.live, env.openThoughts, localOpen, thought]);
  const files = useFileLinks(env.userId, env.pool, env.threadId);
  const open = part.type === "tool" ? env.openTools.has(part.toolCallId) : localOpen;
  const toggle = () => (part.type === "tool" ? env.toggleTool(part.toolCallId) : setLocalOpen(!localOpen));
  if (part.type === "tool" && part.name === "delegate") return <SubagentCard part={part} env={env} />;
  if (part.type === "tool" && part.name === "save_skill" && part.result !== undefined && !part.isError) return <SkillCard args={part.args} call={part.toolCallId} userId={env.userId} />;
  // While the agent's plan waits for an answer, its card shows it; the marker would be a second copy.
  if (part.type === "tool" && part.name === "propose_plan" && part.result === undefined) return null;
  if (part.type === "tool" && (part.name === ROOT_TOOL || part.name === SECRET_TOOL) && !part.isError && part.result !== undefined) {
    return <QuestionCard args={part.args} name={part.name} root={part.root} state={env.questions.get(part.toolCallId)} base={env.base} onChange={env.questionChanged} store={env.kept} id={part.toolCallId} />;
  }
  if (part.type === "tool" && part.name === "threads") {
    const action = (part.args as { action?: string } | null)?.action;
    if (action === "ask" && !part.isError) return <QuestionCard args={part.args} state={env.questions.get(part.toolCallId)} base={env.base} onChange={env.questionChanged} />;
    if (action === "fold") return <FoldCard part={part} userId={env.userId} pool={env.pool} projectId={env.threadId} env={env.project} asked={env.folding.get(part.toolCallId)} setAsked={(rows) => env.fold(part.toolCallId, rows)} />;
    if (action === "draft") return <a href={href({ page: "project", userId: env.userId, pool: env.pool, threadId: env.threadId })}>Project settings</a>;
    // The card is the suggestion's, and it shows only once the call ran clean: a refused or still-running suggestion shows
    // as the call it is, never as the person's words with a Start under them.
    if (action === "suggest" && part.result !== undefined && !part.isError) return <SuggestedCard part={part} you={env.you} userId={env.userId} pool={env.pool} projectId={env.threadId} env={env.project ?? env.parentProject} />;
    // The agent's checklist shows in the header's facts line; its call is a marker like any tool's.
    if (action !== "steps" && action !== "suggest") return <ThreadsCard part={part} env={env} />;
  }
  if (part.type === "delegation") return <Notice text={part.text} status={part.status} threads={part.threads} env={env} />;
  let label: React.ReactNode;
  let body: React.ReactNode;
  switch (part.type) {
    case "thinking":
      label = open ? SHARED_UI.reasoning.hide : SHARED_UI.reasoning.show;
      body = <p className="thought">{part.text}</p>;
      break;
    case "recall": {
      const threads = new Set(part.ids.map(bareId).filter((id) => /^[te]:/.test(id)).map((id) => id.replace(/^e:([^#]*)#.*$/, "$1"))).size;
      const pages = part.pages ?? 0;
      const counts = [pages && `${pages} ${pages === 1 ? "page" : "pages"}`, threads && `${threads} ${threads === 1 ? "thread" : "threads"}`].filter(Boolean).join(" and ") || `${part.ids.length} ${part.ids.length === 1 ? "memory" : "memories"}`;
      label = <>Recalled {counts}{part.words && <span className="warn"> · by words only</span>}</>;
      body = open ? <MarkedList ids={part.ids} env={env} /> : null;
      break;
    }
    case "remember":
      return <Remembered ids={part.ids} env={env} />;
    case "tool": {
      const state = part.result === undefined ? "running" : part.isError ? "failed" : "done";
      // A call the agent is still writing shows its arguments so far, until it runs with the whole of them.
      const drafting = part.draft !== undefined && isEmpty(part.args);
      const args = drafting ? part.draft : part.args;
      // Its summary takes only the fields the agent has finished, those another follows, so it never shows half a path or flickers as a command grows.
      const summed = drafting && args && typeof args === "object" ? Object.fromEntries(Object.entries(args).slice(0, -1)) : args;
      // A call on a machine names it first, and an MCP call its server.
      const mcp = mcpOf(part.name);
      const place = mcp?.server ?? machineOf(summed);
      // A web_fetch or web_search the offline copy answered says so: the URL the agent asked for was never fetched online, and the search never left the server.
      const copy = (part.name === "web_fetch" || part.name === "web_search") && !part.isError ? offlineCopyOf(part.result) : undefined;
      label = <>{place && <b className="place">{place}</b>}<b className="tool-name">{mcp?.tool ?? part.name}</b> <code>{summarizeArgs(summed)}</code> {copy && <><span className="via">from {copy}</span> </>}<span className="state" data-state={state}>{state}</span></>;
      if (part.name === "image") {
        const args = (part.args ?? {}) as { action?: string; tier?: string; images?: unknown };
        const making = makingLabel(args);
        // A clip made in the background: the call only started it, and the clip shows when it is made.
        const shown = state === "done" && part.result?.startsWith("Making the clip in the background") ? "started" : state;
        label = <><span>{making}{args.action === "create" && args.tier && <> · {args.tier}</>} <span className="state" data-state={shown}>{shown}</span></span></>;
      }
      const facts = resultFacts(part.name, args, part.result, part.isError);
      body = (
        <>
          <ToolArgs name={mcp?.tool ?? part.name} args={args} drafting={drafting} fileHref={fileHref(files, !machineOf(args))} />
          {part.name === "bash" && !env.subagent
            ? <OutputBox base={env.base} call={part.toolCallId} running={part.result === undefined} fallback={part.result} failed={part.isError} label={(args as { background?: unknown } | null)?.background === true ? "Job output" : "Output"} />
            : facts ?? (part.result !== undefined && (readText(part) ? <ReadText {...readText(part)!} env={env} /> : <pre className={part.isError ? "tool-error" : ""}>{part.result}</pre>))}
          {readImage(part) && <ReadImage path={readImage(part)!} env={env} />}
        </>
      );
      break;
    }
  }
  return (
    <div className="marker" data-type={part.type}>
      <button type="button" aria-expanded={open} onClick={toggle}>{label}</button>
      {open && <div className="marker-body">{body}</div>}
      {part.type === "tool" && part.name === "image" && part.imageRefusal && <ImageRefusalLinks part={part} env={env} />}
    </div>
  );
}

/** An ID without its pool prefix. */
const bareId = (id: string) => id.replace(/^(?:general|private)\//, "");

/** A marker's IDs by the pool each is in: a bare ID is the thread's own pool's. */
function byPool(ids: string[], pool: Pool): [Pool, string[]][] {
  const out = new Map<Pool, string[]>();
  for (const id of ids) {
    const p = (/^(general|private)\//.exec(id)?.[1] as Pool | undefined) ?? pool;
    out.set(p, [...(out.get(p) ?? []), bareId(id)]);
  }
  return [...out];
}

/** What the marker's IDs are now: lines with their page's title, pages, messages. A memory gone since is left out. */
function useMarked(ids: string[], env: Env): { items: (MemoryMarked & { pool: Pool })[] | undefined; error?: string; reload: () => void } {
  const [items, setItems] = useState<(MemoryMarked & { pool: Pool })[]>();
  const [error, setError] = useState<string>();
  const [tick, setTick] = useState(0);
  const key = ids.join(",");
  useEffect(() => {
    let live = true;
    Promise.all(byPool(ids, env.pool).map(async ([pool, bare]) =>
      (await get<MemoryMarked[]>(`${u(env.userId, "memory", pool, "marked")}?ids=${encodeURIComponent(bare.slice(0, 50).join(","))}`)).map((m) => ({ ...m, pool }))))
      .then((all) => { if (live) setItems(all.flat()); }, (e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, env.userId, env.pool, tick]);
  return { items, error, reload: () => setTick((t) => t + 1) };
}

/** Recalled: the pages as links with their lines under each, then the messages. */
function MarkedList({ ids, env }: { ids: string[]; env: Env }) {
  const { items, error } = useMarked(ids, env);
  if (error) return <ErrorText error={error} />;
  if (!items) return <p className="muted">Loading…</p>;
  if (!items.length) return <p className="muted">Deleted since.</p>;
  const pages = new Map<string, { pool: Pool; title: string; lines: MemoryMarked[] }>();
  const entries: (MemoryMarked & { pool: Pool })[] = [];
  for (const m of items) {
    if (m.kind === "entry" || m.kind === "thread") { entries.push(m); continue; }
    const id = m.kind === "line" ? m.page! : m.id;
    const at = pages.get(`${m.pool}/${id}`) ?? { pool: m.pool, title: m.title, lines: [] };
    if (m.kind === "line") at.lines.push(m);
    pages.set(`${m.pool}/${id}`, at);
  }
  return (
    <ul className="recalled">
      {[...pages].map(([key, p]) => (
        <li key={key}>
          <a href={href({ page: "memory", userId: env.userId, pool: p.pool, id: key.slice(p.pool.length + 1) })}>{p.title}</a>
          {p.lines.length > 0 && <ul>{p.lines.map((l) => <li key={l.id}><a href={href({ page: "memory", userId: env.userId, pool: p.pool, id: l.id })}>{l.text}</a></li>)}</ul>}
        </li>
      ))}
      {entries.map((m) => <li key={m.id}><a href={recalledHref(env.userId, m.pool, m.id)}>{m.title}</a>{m.text && <span className="muted"> {m.text}</span>}</li>)}
    </ul>
  );
}

/** Remembered in a page: opens to the line, Open page and Undo, which deletes the line as Delete… would. */
function Remembered({ ids, env }: { ids: string[]; env: Env }) {
  const [open, setOpen] = useState(false);
  const { items, error: loadError, reload } = useMarked(ids, env);
  const [undone, setUndone] = useState<Set<string>>(new Set());
  const [run, busy, error] = useAction();
  const lines = (items ?? []).filter((m) => m.kind === "line" && !undone.has(m.id));
  const titles = [...new Set(lines.map((l) => l.title))];
  if (items && !lines.length) return <div className="marker" data-type="remember"><button type="button" disabled>{undone.size ? "Undone" : "Remembered · deleted since"}</button></div>;
  const label = !items ? "Remembered" : titles.length === 1 ? `Remembered in ${titles[0]}` : `Remembered in ${titles.length} pages`;
  return (
    <div className="marker" data-type="remember">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{label}</button>
      {open && (
        <div className="marker-body">
          <ul className="recalled">
            {lines.map((l) => (
              <li key={l.id}>
                <span>{l.text}</span>
                <span className="actions">
                  <a href={href({ page: "memory", userId: env.userId, pool: l.pool, id: l.page! })}>Open page</a>
                  <button type="button" className="sm" disabled={busy} onClick={() => run(async () => { await del(u(env.userId, "memory", l.pool, l.id)); setUndone((s) => new Set([...s, l.id])); reload(); })}>Undo</button>
                </span>
              </li>
            ))}
          </ul>
          <ErrorText error={loadError ?? error} />
        </div>
      )}
    </div>
  );
}

/** A path's link into Files, where the thread can reach it: in its own or the shared folder, not on a machine. */
const fileHref = (files: FileLinks, local: boolean) => (path: string): string | undefined => {
  const target = local ? fileTarget(path) : undefined;
  return target && (isUnderWorkdir(target) || target.startsWith(`${SHARED}/`)) ? files.href(target) : undefined;
};

/** What an image call's marker says it is doing. */
function makingLabel(a: unknown): string {
  const args = (a ?? {}) as { action?: string; images?: unknown };
  const n = Array.isArray(args.images) ? args.images.length : 1;
  return args.action === "edit" ? "Editing an image" : args.action === "upscale" ? "Upscaling an image"
    : args.action === "reject" ? (n === 1 ? "Rejecting an image" : `Rejecting ${n} images`) : args.action === "pick" ? "Picking an image"
    : args.action === "clear_rejected" ? "Deleting rejected images" : args.action === "video" ? "Making a clip"
    : args.action === "animate" ? "Animating an image" : args.action === "motion" ? "Copying a clip's moves" : args.action === "edit_video" ? "Editing a clip" : args.action === "extend" ? "Extending a clip"
    : args.action === "upscale_video" ? "Upscaling a clip" : "Making an image";
}

/** The file a `read` call showed the agent as an image, in this thread's folders; not on a machine, whose files the panel can't reach. */
export function readImage(part: Extract<MessagePart, { type: "tool" }>): string | undefined {
  if (part.name !== "read" || part.isError || !part.result?.startsWith("Read image file") || machineOf(part.args)) return undefined;
  const path = (part.args as { path?: unknown } | null)?.path;
  if (typeof path !== "string" || path.startsWith("~")) return undefined;
  const target = fileTarget(path);
  return target && isImagePath(target) ? target : undefined;
}

/** Files whose text reads as prose: rendered as Markdown, or wrapped. */
const MARKDOWN = /\.(md|markdown|mdx)$/i;
const WRAPPED = /\.(txt|text|log|csv|tsv)$/i;
/** Pi's note after a read that stopped short ("[Showing lines 1-200 of 950. Use offset=201 to continue.]"). */
const READ_NOTE = /\n\n\[((?:Showing lines|\d+ more lines in file)[^\]\n]*)\]$/;

/** A `read` call's text, the file's path and how to show it; nothing for an image, a failed read or another tool. */
export function readText(part: Extract<MessagePart, { type: "tool" }>): { path: string; text: string; note?: string; kind: "markdown" | "wrapped" | "code"; /** In this thread's sandbox, not on a machine. */ local: boolean } | undefined {
  if (part.name !== "read" || part.isError || part.result === undefined || part.result.startsWith("Read image file")) return undefined;
  const path = (part.args as { path?: unknown } | null)?.path;
  if (typeof path !== "string") return undefined;
  const note = READ_NOTE.exec(part.result);
  const text = note ? part.result.slice(0, note.index) : part.result;
  return { path, text, note: note?.[1]!.replace(/\. Use .*$/, ""), kind: MARKDOWN.test(path) ? "markdown" : WRAPPED.test(path) ? "wrapped" : "code", local: !machineOf(part.args) };
}

/**
 * What a `read` call read, laid out as the file is: code and HTML keep their lines and indentation and
 * scroll sideways, Markdown is rendered, plain text wraps. A strip names the file (a link into Files when the thread
 * can reach it) and copies the text; pi's note on a partial read sits under it.
 */
function ReadText({ path, text, note, kind, local, env }: { path: string; text: string; note?: string; kind: "markdown" | "wrapped" | "code"; local: boolean; env: Env }) {
  const files = useFileLinks(env.userId, env.pool, env.threadId);
  const target = local ? fileTarget(path) : undefined;
  return (
    <div className="read-text" data-kind={kind}>
      <div className="code-head">
        {target && (isUnderWorkdir(target) || target.startsWith(`${SHARED}/`)) ? <a className="code-lang" href={files.href(target)}>{basename(path)}</a> : <span className="code-lang">{basename(path)}</span>}
        <CopyButton text={text} label="Copy" ariaLabel="Copy file text" className="code-copy" />
      </div>
      {kind === "markdown" ? <div className="read-body prose small"><Prose text={text} /></div> : <pre className="read-body">{kind === "code" ? <Highlighted text={text} lang={langOfPath(path)} /> : text}</pre>}
      {note && <p className="cap read-note">{note.split(/(\d+)/).map((t, i) => (i % 2 ? <span key={i} className="num">{t}</span> : t))}</p>}
    </div>
  );
}

/**
 * The image a `read` call looked at, as a small thumbnail under its result that opens large, served
 * like any file in the thread's folders, so a file the agent can't reach there isn't shown. Gone: the muted line; any other
 * failure: no preview, the result line stays.
 */
function ReadImage({ path, env }: { path: string; env: Env }) {
  const files = useFileLinks(env.userId, env.pool, env.threadId);
  const [state, setState] = useState<"shown" | "gone" | "broken">("shown");
  if (state === "broken") return null;
  if (state === "gone") return <p className="message-image-gone muted">{GONE}</p>;
  return (
    <div className="read-image">
      <InlineImage src={path} alt={basename(path)} label={basename(path)} files={files} large={(p) => env.large(p, files)}
        onGone={() => setState("gone")} onBroken={() => setState("broken")} />
    </div>
  );
}

function ImageRefusalLinks({ part, env }: { part: Extract<MessagePart, { type: "tool" }>; env: Env }) {
  const [options, setOptions] = useState<ImageRetryOptions>();
  const [run, busy, error] = useAction();
  const path = `${env.base}/image-calls/${encodeURIComponent(part.toolCallId)}`;
  useEffect(() => {
    let live = true;
    setOptions(undefined);
    if (!env.busy && !env.subagent) void get<ImageRetryOptions>(path).then(o => { if (live) setOptions(o); }, () => {});
    return () => { live = false; };
  }, [path, env.busy, env.settingsVersion, env.lastUser]);
  const retry = (next: boolean) => void run(async () => { await post(path, { next }); });
  const edit = () => void run(async () => {
    const current = await get<ImageRetryOptions>(path);
    if (current.canEdit && current.userMessage) ask<EditMessageRequest>(EDIT_MESSAGE_EVENT, { base: env.base, text: current.userMessage.text });
    setOptions(current);
  });
  return <>
    <span className="image-refusal-note">{part.imageRefusal?.remaining
      ? `The model declined the rest. Retry only the remaining ${part.imageRefusal.remaining}.`
      : "The model declined this image."}</span>
    {!busy && !env.busy && <div className="image-refusal-links">
      {options?.canEdit && <button type="button" className="link sm" onClick={edit}>Edit message</button>}
      <button type="button" className="link sm" onClick={() => retry(false)}>Resend</button>
      {options?.next && <button type="button" className="link sm" onClick={() => retry(true)}>Try {options.next.label}</button>}
    </div>}
    <ErrorText error={error} />
  </>;
}

/** What a `delegate` card is titled by its action, besides run and message. */
const DELEGATE_HEADS: Record<string, string> = { status: "Subagent status", wait: "Subagent wait", stop: "Subagent run stopped", models: "Subagent models" };

type DelegateStep = { task?: string; role?: string };
type DelegateArgs = DelegateStep & {
  action?: string; tier?: string; message?: string; tasks?: DelegateStep[]; chain?: DelegateStep[];
  loop?: { task?: string }; council?: { question?: string }; workflow?: string; input?: string;
};

/** What a run was asked to do: its task, its steps (numbered), a loop's task, a council's question or a saved workflow. */
function delegateText(a: DelegateArgs): string | undefined {
  const steps = a.tasks ?? a.chain;
  if (steps?.length) return steps.length === 1 ? steps[0]!.task : steps.map((t, i) => `${i + 1}. ${t.task ?? ""}`).join("\n");
  return a.task ?? a.loop?.task ?? a.council?.question ?? (a.workflow ? `${a.workflow}${a.input ? `: ${a.input}` : ""}` : undefined);
}

/** Each subagent thread's task, from the `delegate` runs among these parts: a step's own task where the run had several, else the run's. */
export function delegateTasks(parts: MessagePart[]): Map<string, string> {
  const tasks = new Map<string, string>();
  for (const p of parts) {
    if (p.type !== "tool" || p.name !== "delegate" || !p.threads?.length) continue;
    const a = (p.args ?? {}) as DelegateArgs;
    const steps = a.tasks ?? a.chain;
    p.threads.forEach((t, i) => {
      const text = steps?.length === p.threads!.length ? steps[i]!.task : delegateText(a);
      if (text) tasks.set(t.id, text);
    });
  }
  return tasks;
}

/**
 * A `delegate` call. A run is headed by its subagents' roles and, when they share one, the model
 * they ran on (until they start, the role it asked for); a message names whom it went to; status,
 * wait, stop and models by what they are, status and models with what came back. A failed call says why.
 */
function SubagentCard({ part, env }: { part: Extract<MessagePart, { type: "tool" }>; env: Env }) {
  const args = (part.args ?? {}) as DelegateArgs;
  const action = args.action ?? "run";
  const state = part.result === undefined ? "running" : part.isError ? "failed" : "done";
  const threads = part.threads ?? [];
  const asked = [...new Set([args.role, ...(args.tasks ?? args.chain ?? []).map((t) => t.role)].filter((r): r is string => !!r))];
  const roles = [...new Set(threads.map((t) => t.role).filter((r): r is string => !!r))];
  const role = (roles.length ? roles : asked).join(", ");
  const models = new Set(threads.map((t) => t.model));
  const model = models.size === 1 ? threads[0]?.model : undefined;
  // A role is a lowercase name, so its head starts with a capital; the other heads are written as they show.
  const head = action === "run" ? (role ? role[0]!.toUpperCase() + role.slice(1) : "Subagent")
    : action === "message" ? (role ? `Message to the ${role}` : "Message to a subagent")
    : DELEGATE_HEADS[action] ?? "Subagent";
  const text = action === "run" ? delegateText(args) : action === "message" ? args.message : undefined;
  return (
    <div className="subagent">
      <div className="sub-head">
        <span className="status" data-state={state} aria-label={state} />
        <b>{head}</b>
        {model ? <span className="muted" title={model}>{shortModel(model)}</span> : action === "run" && args.tier && <span className="muted">{args.tier}</span>}
        <ThreadLinks threads={part.threads} env={env} />
      </div>
      {text && <div className="prose"><AgentProse text={text} env={env} /></div>}
      {part.isError ? <ToolError text={String(part.result ?? "")} env={env} />
        : (action === "status" || action === "models") && part.result && <pre>{part.result}</pre>}
      {threads.map((t, i) => <SubagentWork key={t.id} id={`${part.toolCallId} ${t.id}`} thread={t} label={threads.length > 1 ? `${t.role ?? "Subagent"} ${i + 1}` : "Its work"} env={env} />)}
    </div>
  );
}

/** What a `threads` card is titled by its action, besides start and message. */
const THREADS_HEADS: Record<string, string> = {
  list: "Threads", read: "Thread read", stop: "Thread stopped", resolve: "Thread resolved", reopen: "Thread reopened",
  later: "Wake-up", routine: "Routines", compact: "Compaction", model: "Model switch", ask: "Question",
};

/** A `threads` call: a child thread started (with its checklist's count and current step), messaged or listed, linking to it. */
function ThreadsCard({ part, env }: { part: Extract<MessagePart, { type: "tool" }>; env: Env }) {
  const args = (part.args ?? {}) as { action?: string; title?: string; task?: string; text?: string; to?: string; summary?: string };
  if (args.action === "compact" && args.summary) return <CompactionCard part={part} summary={args.summary} env={env} />;
  // The guard turning away a read made again is about the agent's waiting: a done card with its sentence muted, not a failure.
  const refused = part.isError && isPoll(part);
  const state = part.result === undefined ? "running" : part.isError && !refused ? "failed" : "done";
  // A message names the thread it went to, and a read the thread it read (known once it runs), by its current title: "a thread" until then, and a forgotten one has no Open.
  const to = (args.action === "message" && args.to !== "parent") || args.action === "read" ? part.threads?.[0] : undefined;
  const titleOf = useMentionTitles(to ? `[${to.pool === env.pool ? "" : `${to.pool}/`}t:${to.id}]` : "", env.userId, env.pool);
  const toTitle = to && (env.pool === "general" && to.pool === "private" ? null : titleOf(to.pool, to.id));
  // No action yet while the agent writes the call: the tool's own name, until it runs. The head names what the call does, never more.
  const head = args.action === "start" ? `Child thread: ${args.title ?? ""}`
    : args.action === "message" ? (args.to === "parent" ? "Update to the parent thread" : `Message to ${toTitle === null ? "a forgotten thread" : toTitle ?? "a thread"}`)
    : args.action === "read" && to ? `Read ${toTitle === null ? "a forgotten thread" : toTitle ?? "a thread"}`
    : args.action === "ask" && part.isError ? "Question not asked"
    : (args.action && THREADS_HEADS[args.action]) ?? "Threads";
  const started = args.action === "start" ? part.threads?.[0] : undefined;
  const child = started && findThread(env.threads, started.pool, started.id);
  return (
    <div className="subagent threads-card">
      <div className="sub-head">
        <span className="status" data-state={state} aria-label={state} />
        <b className={to ? "to-thread" : undefined} title={toTitle ? head : undefined}>{head}</b>
        {!!child?.steps?.length && <ChecklistButton steps={child.steps} card />}
        {args.to === "parent" || toTitle === null ? null : <ThreadLinks threads={part.threads} env={env} />}
      </div>
      {child?.steps && child.state !== "resolved" && <StepLine steps={child.steps} />}
      {(args.task ?? args.text) && <div className="prose"><AgentProse text={(args.task ?? args.text)!} env={env} /></div>}
      {refused ? <p className="muted">{String(part.result ?? "")}</p> : part.isError && <ToolError text={String(part.result ?? "")} env={env} />}
    </div>
  );
}

/**
 * The agent's compaction (docs/ux.md §6): the card's head opens to the summary it wrote, read from its stored call,
 * in a box that scrolls past 320 px. Closed until tapped.
 */
function CompactionCard({ part, summary, env }: { part: Extract<MessagePart, { type: "tool" }>; summary: string; env: Env }) {
  const open = env.openTools.has(part.toolCallId);
  const state = part.result === undefined ? "running" : part.isError ? "failed" : "done";
  return (
    <div className="subagent threads-card compaction">
      <button type="button" className="sub-head" aria-expanded={open} onClick={() => env.toggleTool(part.toolCallId)}>
        <span className="status" data-state={state} aria-label={state} />
        <b>Compaction</b>
        <Icon name="down" />
      </button>
      {open && <div className="compaction-summary prose small"><AgentProse text={summary} env={env} /></div>}
      {part.isError && <ToolError text={String(part.result ?? "")} env={env} />}
    </div>
  );
}

/** A stored compaction, the agent's or Pi's at the window's edge: a marker, Compacted · 41k → 6k, that opens to the summary that replaced the older messages. */
function CompactedMarker({ part, env }: { part: Extract<MessagePart, { type: "compacted" }>; env: Env }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="marker" data-type="compacted">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{compactedLabel(part)}</span>{part.summary && <Icon name="down" />}
      </button>
      {open && part.summary && <div className="marker-body compaction-summary"><div className="prose small"><AgentProse text={part.summary} env={env} /></div></div>}
    </div>
  );
}

/**
 * A message written in another thread (the parent's, or a sibling's in a project): collapsed
 * to one line, since it was said elsewhere, and expanded on tap; a long one shows its first lines
 * and Show more.
 */
function FromThread({ text, from, env, n }: { text: string; from: { kind: "parent" | "thread"; threadId: string }; env: Env; n?: number }) {
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState(false);
  const [long, setLong] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const title = useMentionText(`[t:${from.threadId}]`, env.userId, env.pool);
  const name = from.kind === "parent" ? env.parentTitle || title : title;
  // The person's words a project chat passed on, checked as their quote (lyricad refuses that heading on any other message): shown as theirs, apart from the chat's note.
  const forward = forwardedParts(text);
  // Clamped until Show more; the button shows only when the clamp hides something.
  useLayoutEffect(() => {
    if (!open || more) return;
    const el = body.current;
    if (el) setLong(el.scrollHeight > el.clientHeight + 1);
  }, [open, more, text]);
  return (
    <div className="msg user from-thread" id={n !== undefined ? `m-${n}` : undefined}>
      <button type="button" className="from-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{forward ? "Forwarded from " : "Message received from "}<span className="from-name">{name}</span></span><Icon name="down" />
      </button>
      {open && (
        <>
          <div className="who">
            {agentName()}<span className="muted"> · from <a href={href({ page: "thread", userId: env.userId, pool: env.pool, threadId: from.threadId })}>{name}</a></span>
            {/* Branch and delete, as any message; the agent didn't write it, so there is no Edit. */}
            {env.rewinder && n !== undefined && <MessageMenu n={n} role="user" rewinder={env.rewinder} branch />}
          </div>
          <div ref={body} className="body prose" data-clamped={more ? undefined : ""}>
            {forward ? (
              <>
                <div className="suggestion-request"><span className="muted">{env.you}</span><div>{forward.words}</div></div>
                {forward.note && <AgentProse text={forward.note} env={env} elsewhere />}
              </>
            ) : <AgentProse text={text} env={env} elsewhere />}
          </div>
          {long && <button type="button" className="link show-more" onClick={() => setMore(!more)}>{more ? "Show less" : "Show more"}</button>}
        </>
      )}
    </div>
  );
}

/**
 * The agent's scheduled note: Routine ran with its schedule, or Woke up with when it was set
 * (and when it was due, if it fired late), opening to the note as a tinted block, as Message received does.
 */
export function ScheduledMarker({ text, setAt, dueAt, schedule, env, n }: { text: string; setAt?: string; dueAt?: string; schedule?: string; env: Env; n?: number }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="msg user from-thread" data-type={schedule ? "routine" : "wakeup"} id={n !== undefined ? `m-${n}` : undefined}>
      <button type="button" className="from-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{schedule ? <>Routine ran · <ScheduleText text={schedule} /></> : <>Woke up · set <span className="num">{wakeTime(setAt!)}</span>{dueAt && <> · due <span className="num">{wakeTime(dueAt)}</span></>}</>}</span><Icon name="down" />
      </button>
      {open && (
        <>
          <div className="who">
            {agentName()}
            {env.rewinder && n !== undefined && <MessageMenu n={n} role="user" rewinder={env.rewinder} branch />}
          </div>
          <div className="body prose"><AgentProse text={text} env={env} /></div>
        </>
      )}
    </div>
  );
}

/** A failed tool call's message, written for the agent: threads it names show by their current title. */
function ToolError({ text, env }: { text: string; env: Pick<Env, "userId" | "pool"> }) {
  return <p className="error">{useMentionText(text, env.userId, env.pool)}</p>;
}

/** A subagent's work, inline: its transcript, its waiting approvals, and a message box. */
function SubagentWork({ id, thread, label, env }: { id: string; thread: ThreadRef; label: string; env: Env }) {
  const [open, setOpen] = useKept(env.kept, `work ${id}`, false);
  const toggle = () => setOpen(!open);
  useEffect(() => { if (open) { env.show(thread.id, true); return () => env.show(thread.id, false); } }, [open, thread.id]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="sub-work">
      <button type="button" className="quiet" aria-expanded={open} onClick={toggle} title={thread.model}>{open ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}</button>
      {open && (
        <>
          <Transcript thread={thread} env={env} />
          {env.permissions.filter((p) => p.subagent?.threadId === thread.id).map((p) => <PermissionPrompt key={p.requestId} base={env.base} p={p} env={env} />)}
          <MessageBox thread={thread} env={env} store={env.kept} id={id} />
        </>
      )}
    </div>
  );
}

/** A subagent's stored thread, read-only, reloaded as it works. */
function Transcript({ thread, env }: { thread: ThreadRef; env: Env }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [error, setError] = useState("");
  const tick = env.ticks[thread.id] ?? 0;
  useEffect(() => {
    let current = true;
    get<MessagePage>(threadPath(env.userId, thread.pool, thread.id, "messages")).then(
      (page) => { if (current) { setMessages(page.messages); setError(""); } },
      (e: Error) => current && setError(e.message),
    );
    return () => { current = false; };
  }, [env.userId, thread.pool, thread.id, tick]);
  const inner = { ...env, pool: thread.pool, threadId: thread.id, subagent: true, rewinder: undefined };
  return (
    <div className="transcript" aria-label="The subagent's work">
      <ErrorText error={error} />
      {messages.map((m) => <StoredMessage key={m.id} m={m} env={inner} you={env.you} />)}
    </div>
  );
}

/** Opens each subagent thread a run made: one Open link, or more than one behind a Threads pill (docs/ux.md §5). */
function ThreadLinks({ threads, env }: { threads?: ThreadRef[]; env: Env }) {
  if (!threads?.length) return null;
  if (threads.length === 1) {
    const t = threads[0]!;
    return <span className="open"><a href={href({ page: "thread", userId: env.userId, pool: t.pool, threadId: t.id })}>Open</a></span>;
  }
  return <ThreadsPill threads={threads} env={env} />;
}

/** A run's threads behind one "Threads 3 >" button in the card's head (docs/ux.md §5): it opens to them, each row its title cut to one line and its state as a dot and a word (docs/ux.md §5); a row opens the panel at 1180 px and wider and the page below. */
function ThreadsPill({ threads, env }: { threads: ThreadRef[]; env: Env }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(anchor, open, close);
  return (
    <span className="picker-anchor open threads-pill" ref={anchor}>
      <button type="button" className="link" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>
        Threads <span className="num">{threads.length}</span> <Icon name="right" className="chev-ic" />
      </button>
      {open && (
        <div className="picker threads-pop" role="dialog" aria-label="The threads this run made">
          {threads.map((t) => {
            const s = findThread(env.threads, t.pool, t.id);
            return (
              <a key={t.id} className="picker-item thread-item" href={href({ page: "thread", userId: env.userId, pool: t.pool, threadId: t.id })} onClick={close}>
                {!s || s.state === "idle" || s.state === "queued" ? <span /> : <span className="status" data-state={s.needsYou ? "needsYou" : s.state} aria-hidden="true" />}
                <span className="title">{s?.title || "New thread"}</span>
                {s && <span className="tstate" data-state={s.needsYou ? "needsYou" : s.state ?? "idle"} title={stateTitle(s)}>{stateWord(s)}</span>}
              </a>
            );
          })}
        </div>
      )}
    </span>
  );
}

const NOTICE_HEADS: Record<string, string> = {
  question: "Subagent asks", note: "Subagent note", user_message: "Message to a subagent", interrupted: "Subagent interrupted",
  update: "Child thread", limit: "Tool limit", "checks-passed": "Checks", "checks-failed": "Checks", job: "Background command",
  clip: "Clip", "clip-failed": "Clip",
};
/** A project's checks at the end of a code turn: a dot and a word after the head. */
const CHECK_STATES: Record<string, ReactNode> = {
  "checks-passed": <span className="status-word"><span className="dot up" aria-hidden="true" />passed</span>,
  "checks-failed": <span className="status-word"><span className="dot down" aria-hidden="true" />failed</span>,
  "clip-failed": <span className="status-word"><span className="dot down" aria-hidden="true" />failed</span>,
};

/** Something a subagent run delivered into the thread: a result, a question, a note, or what someone wrote to one. */
function Notice({ text, status, threads, env }: { text: string; status?: string; threads?: ThreadRef[]; env: Env }) {
  // A child thread's update or wait, in a project chat too, where its card also holds the first line: a long one shows
  // its first lines and Show more, so a report doesn't fill the chat.
  const clamps = status === "update" || status === "waiting";
  const [more, setMore] = useState(false);
  const [long, setLong] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!clamps || more) return;
    const el = body.current;
    if (el) setLong(el.scrollHeight > el.clientHeight + 1);
  }, [clamps, more, text]);
  const job = status === "job" ? parseJobNotice(text) : undefined;
  if (job) return <JobNotice job={job} base={env.base} />;
  return (
    <div className="subagent delivered" data-status={status}>
      <div className="sub-head">
        <b>{NOTICE_HEADS[status ?? ""] ?? "Subagent result"}</b>
        {CHECK_STATES[status ?? ""]}
        <ThreadLinks threads={threads} env={env} />
      </div>
      <div ref={body} className="prose" data-clamped={clamps && !more ? "" : undefined}><AgentProse text={text} env={env} /></div>
      {long && <button type="button" className="link show-more" onClick={() => setMore(!more)}>{more ? "Show less" : "Show more"}</button>}
    </div>
  );
}

/**
 * The agent's text, with each thread it mentions shown by its current title, this thread's paths as links and its images
 * shown. `elsewhere`: the text was written in another thread, whose /workspace is not this one's, so paths stay text.
 */
function AgentProse({ text, env, elsewhere, skipImages }: { text: string; env: Pick<Env, "userId" | "pool" | "threadId" | "large">; elsewhere?: boolean; /** Images shown already this turn, kept as links. */ skipImages?: ReadonlySet<string> }) {
  const files = useFileLinks(env.userId, env.pool, env.threadId);
  const { large } = env;
  const onLarge = useCallback((path: string) => large(path, files), [large, files]);
  return <Prose text={useThreadMentions(text, env.userId, env.pool)} files={elsewhere ? undefined : files} onLarge={onLarge} copyCode skipImages={skipImages} />;
}

/**
 * Writes to a subagent as the user: it joins its work, answers its question,
 * or continues it, and Lyrica is told.
 */
export function MessageBox({ thread, env, onSent, store, id = "" }: { thread: ThreadRef; env: Pick<Env, "userId">; onSent?: () => void; store?: Kept; id?: string }) {
  const [text, setText] = useKept(store, `note ${id}`, "");
  const field = useKeptFocus<HTMLTextAreaElement>(store, `note ${id} caret`);
  const [sent, setSent] = useState(false);
  const [run, busy, error] = useAction();
  const send = () => run(async () => {
    await post<SendResponse>(threadPath(env.userId, thread.pool, thread.id, "messages"), { text: text.trim() });
    setText("");
    setSent(true);
    onSent?.();
  });
  return (
    <form className="sub-message" onSubmit={(e) => { e.preventDefault(); if (text.trim()) send(); }}>
      <textarea ref={field} rows={2} aria-label="Message to the subagent" placeholder={`Message to the subagent, copied to the agent`} value={text}
        onChange={(e) => { setText(e.target.value); setSent(false); }}
        onKeyDown={(e) => { if (sendsOnEnter(e)) { e.preventDefault(); if (text.trim() && !busy) send(); } }} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy || !text.trim()}>Send</button>
        {sent && <span className="muted" role="status">Sent.</span>}
      </div>
      <ErrorText error={error} />
    </form>
  );
}

/** One line for a tool call: the command, path, Proxmox action or first argument; never the machine, which is named on its own. */
export function summarizeArgs(args: unknown): string {
  if (!args || typeof args !== "object") return String(args ?? "");
  const { machine: _, ...a } = args as Record<string, unknown>;
  // A call the agent is still writing has no arguments yet: its marker is the tool's name alone.
  if (!Object.keys(a).length) return "";
  if (typeof a.action === "string") return [a.action, a.vm, a.url].filter((x) => typeof x === "string" && x).join(" ");
  const main = a.command ?? a.path ?? a.query ?? a.url ?? Object.values(a)[0];
  return typeof main === "string" ? main.split("\n")[0]! : JSON.stringify(main ?? "");
}

const isEmpty = (a: unknown): boolean => !a || (typeof a === "object" && !Object.keys(a).length);

/** An MCP tool's server and its own name there, from Pi's `mcp__<server>__<tool>`. */
export function mcpOf(name: string): { server: string; tool: string } | undefined {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? { server: m[1]!, tool: m[2]! } : undefined;
}

/** The machine a call runs on, when its arguments name one. */
function machineOf(args: unknown): string | undefined {
  const m = args && typeof args === "object" ? (args as { machine?: unknown }).machine : undefined;
  return typeof m === "string" && m ? m : undefined;
}

/**
 * What is being approved: a file's text or an edit as a tool call shows it, a command as Bash, a path or the Proxmox
 * action and VM in mono, anything else as the list of its arguments.
 */
function PermissionArgs({ tool, args, env }: { tool: string; args: unknown; env: Env }) {
  const files = useFileLinks(env.userId, env.pool, env.threadId);
  const a = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : undefined;
  if (a && (tool === "write" || tool === "edit")) return <div className="tool-args-box"><ToolArgs name={tool} args={a} drafting={false} fileHref={fileHref(files, !machineOf(a))} source /></div>;
  if (typeof a?.command === "string") return <pre><Highlighted text={a.command} lang="bash" /></pre>;
  const text = permissionText(tool, args);
  if (a && text === undefined) {
    const { machine: _, ...rest } = a;
    return <ArgList args={rest} source />;
  }
  return <pre>{text ?? JSON.stringify(args)}</pre>;
}

/** What is being approved, in mono, when it fits one line: the command, the path, or the Proxmox action and VM. */
function permissionText(tool: string, args: unknown): string | undefined {
  if (!args || typeof args !== "object") return JSON.stringify(args);
  const { machine: _, ...a } = args as Record<string, unknown>;
  if (typeof a.command === "string") return a.command;
  if (typeof a.browse === "string") return a.browse;
  if (typeof a.repository === "string") return `${a.repository} · ${String(a.account ?? "")}`;
  if (tool === "proxmox" && typeof a.action === "string") return [a.action, a.vm].filter((x) => typeof x === "string" && x).join(" ");
  if (typeof a.path === "string" && Object.keys(a).length === 1) return a.path;
  return undefined;
}

export function PermissionPrompt({ base, p, env }: { base: string; p: PermissionRequest; env: Env }) {
  const [run, busy, error] = useAction();
  const answer = (allow: boolean, mode?: GoAhead, allowInThread?: boolean, alwaysAllow?: true) => run(() => post(`${base}/permissions/${encodeURIComponent(p.requestId)}`, { allow, mode, allowInThread, alwaysAllow }));
  const left = useCountdown(p.expiresAt, !!p.browserSite);
  if (p.browserSite) return <BrowserPrompt path={`${base}/permissions/${encodeURIComponent(p.requestId)}/browser`} site={p.browserSite} left={left} cancel={() => answer(false)} error={error} />;
  if (p.tool === "propose_plan" && !p.subagent) {
    // The agent's plan, from Plan mode: going ahead switches the thread to the mode picked.
    const plan = String((p.args as { plan?: unknown } | null)?.plan ?? "");
    const steps = plan.split("\n").filter((l) => /^\s*(\d+[.)]|[-*])\s/.test(l)).length;
    return (
      <div className="permission plan" role="group" aria-label={`${agentName()}'s plan`} data-pending="Plan">
        <div className="plan-head"><b>Plan</b>{steps > 1 && <span className="muted">{steps} steps</span>}</div>
        <div className="prose"><AgentProse text={plan} env={env} /></div>
        <div className="row">
          <GoAheadMenu disabled={busy} onPick={(m) => answer(true, m)} />
          <button type="button" disabled={busy} onClick={() => answer(false)}>Keep planning</button>
          <span className="muted">{left}</span>
        </div>
        <ErrorText error={error} />
      </div>
    );
  }
  if (p.tool === "models" && !p.subagent) return <ServingPrompt p={p} answer={answer} busy={busy} left={left} error={error} />;
  if (p.tool === "download_model" && !p.subagent) return <DownloadPrompt p={p} answer={answer} busy={busy} left={left} error={error} />;
  const sub = p.subagent;
  // A subagent's request shows here and in its parent's thread; the first answer counts.
  const who = !sub ? <>{agentName()} wants</>
    : sub.threadId === env.threadId ? <>This subagent ({sub.role}) wants</>
    : <>{agentName()}'s <a href={href({ page: "thread", userId: env.userId, pool: env.pool, threadId: sub.threadId })}>{sub.role} subagent</a> wants</>;
  if (p.server) {
    // An MCP call its server doesn't mark read-only: the server first, the tool in mono, its arguments in full.
    return (
      <div className="permission" role="group" data-pending="Approval" aria-label={`Allow ${p.server}'s ${p.serverTool ?? p.tool}${sub ? ` for the ${sub.role} subagent` : ""}?`}>
        <p><b>{p.server}</b> · {who} to use <b className="mono">{p.summary ?? p.serverTool ?? p.tool}</b>:</p>
        {p.args && typeof p.args === "object" && !Array.isArray(p.args) ? <ArgList args={p.args as Record<string, unknown>} source /> : <pre>{JSON.stringify(p.args ?? {}, null, 2)}</pre>}
        <div className="row">
          <button type="button" className="primary" disabled={busy} onClick={() => answer(true)}>Allow</button>
          <button type="button" disabled={busy} title={`Stop asking about ${p.serverTool ?? p.tool} on ${p.server} for the rest of this thread`}
            onClick={() => answer(true, undefined, true)}>Allow in this thread</button>
          <button type="button" disabled={busy} onClick={() => answer(false)}>Deny</button>
          <span className="muted">{left}</span>
        </div>
        <ErrorText error={error} />
      </div>
    );
  }
  return (
    <div className="permission" role="group" data-pending="Approval" aria-label={`Allow ${p.tool}${p.machine ? ` on ${p.machine}` : ""}${sub ? ` for the ${sub.role} subagent` : ""}?`}>
      <p>{p.machine && <><b className="mono">{p.machine}</b> · </>}{who} to use <b>{p.summary ?? p.tool}</b>{p.machine && p.cwd ? <> in <span className="mono">{p.cwd}</span></> : null}</p>
      {p.warning && <p role="alert">{p.warning}</p>}
      {p.firstUse && p.machine && <p className="muted"><span className="mono">{p.machine}</span> isn't allowed in this thread yet. Allow covers this reply only.</p>}
      <PermissionArgs tool={p.tool} args={p.args} env={env} />
      <div className="row">
        <button type="button" className="primary" disabled={busy} onClick={() => answer(true)}>Allow</button>
        {p.alwaysAllow && <button type="button" className="always-allow" disabled={busy} onClick={() => answer(true, undefined, undefined, true)}>Always allow <span className="mono">{p.alwaysAllow}</span></button>}
        <button type="button" disabled={busy} onClick={() => answer(false)}>Deny</button>
        {(p.suspect || (p.firstUse && p.machine)) && <button type="button" disabled={busy} title={p.suspect ? undefined : `Uses ${p.machine} in this thread from now on without this question. Its Mode limit still applies.`}
          onClick={() => answer(true, undefined, true)}>Allow in this thread</button>}
        <span className="muted">{left}</span>
      </div>
      <ErrorText error={error} />
    </div>
  );
}

/** The agent's `download_model` call: what, from where and to which host, in one question; the files in mono. */
function DownloadPrompt({ p, answer, busy, left, error }: { p: PermissionRequest; answer: (allow: boolean) => void; busy: boolean; left: string; error: string }) {
  const a = (p.args ?? {}) as { host?: string; repo?: string; files?: string[]; companions?: boolean };
  const files = Array.isArray(a.files) ? a.files : [];
  return (
    <div className="permission" role="group" data-pending="Approval" aria-label={`Download from ${a.repo ?? "a repository"}?`}>
      <p>
        Download from <b className="mono">{a.repo}</b>{a.host ? <> to <b>{a.host}</b></> : null}?
        {a.companions !== false && " A model's vision projector and MTP or DFlash file come with it."}
      </p>
      <pre>{files.join("\n")}</pre>
      <div className="row">
        <button type="button" className="primary" disabled={busy} onClick={() => answer(true)}>Allow</button>
        <button type="button" disabled={busy} onClick={() => answer(false)}>Deny</button>
        <span className="muted">{left}</span>
      </div>
      <ErrorText error={error} />
    </div>
  );
}

/** The agent's `models` tool proposal: the change in one question, its numbers in mono. */
function ServingPrompt({ p, answer, busy, left, error }: { p: PermissionRequest; answer: (allow: boolean) => void; busy: boolean; left: string; error: string }) {
  const a = (p.args ?? {}) as { name?: string; host?: string; contextLength?: number; kvBytes?: number | null; documented?: { factor: number; by: string } | null; now?: boolean };
  const gb = (n: number) => { const g = n / 1024 ** 3; return g >= 10 ? String(Math.round(g)) : g.toFixed(1); };
  return (
    <div className="permission" role="group" data-pending="Approval" aria-label={`Serve ${a.name ?? "this model"} with a longer context for every thread?`}>
      <p>
        Serve <b>{a.name}</b>{a.host && <> on <b>{a.host}</b></>} with <span className="mono">{(a.contextLength ?? 0).toLocaleString("en-US")}</span> tokens of context for every thread? {a.now ? "It reloads now, and replies in progress on it stop" : "It reloads"}
        {typeof a.kvBytes === "number" ? <>, and its KV cache grows to <span className="mono">{gb(a.kvBytes)}</span> GB.</> : "."}
        {a.documented && <> {a.documented.by} documents <span className="mono">{a.documented.factor}</span>.</>}
      </p>
      <div className="row">
        <button type="button" className="primary" disabled={busy} onClick={() => answer(true)}>Allow</button>
        <button type="button" disabled={busy} onClick={() => answer(false)}>Deny</button>
        <span className="muted">{left}</span>
      </div>
      <ErrorText error={error} />
    </div>
  );
}

/** A request that times out says when; one that waits for the person (no `expiresAt`) shows nothing. */
function useCountdown(iso: string | undefined, browser: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!iso) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [iso]);
  if (!iso) return "";
  const s = Math.max(0, Math.round((Date.parse(iso) - now) / 1000));
  const duration = `${s >= 60 ? `${Math.floor(s / 60)} min ` : ""}${s % 60} s`;
  if (browser) return s > 0 ? `Expires in ${duration}` : "Closing…";
  return s > 0 ? `Denied in ${duration} if nobody answers` : "Denying…";
}

const tokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
/** A stored compaction's marker label: tokens before and, when known, after, in mono. */
function compactedLabel(p: { before: number; after?: number }): ReactNode {
  return <>Compacted · <span className="num">{tokens(p.before)}</span>{p.after !== undefined && <> → <span className="num">{tokens(p.after)}</span></>}</>;
}
