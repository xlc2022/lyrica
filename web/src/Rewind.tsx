// Each message's actions: the row of icon buttons under it (copy, regenerate, edit, branch) and its ⋯ menu (pin,
// regenerate with another model, delete). Deleting waits a few seconds, so it can be undone.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ModelRef, Pins, Pool, RemovalPlan, RewindRequest, ThreadSettings } from "./api.ts";
import { CopyIconButton } from "./CopyButton.tsx";
import { Icon } from "./icons.tsx";
import { agentName } from "./name.ts";
import { isChatModel, matchesModel } from "./ModelLabel.tsx";
import { useMentionText } from "./mentions.ts";
import { composing, useAction, useDismiss, useInView } from "./ui.tsx";
import { modelName } from "./ModelLabel.tsx";
import SHARED_UI from "./shared.json";

/** What a thread lets its messages do. Absent in a subagent's thread. */
export interface Rewinder {
  settings?: ThreadSettings;
  busy: boolean;
  /** The last turn's user message: "Delete" removes from there. */
  lastTurn?: number;
  /** The pinned messages' numbers. */
  pinned: ReadonlySet<number>;
  pin(n: number, on: boolean): void;
  /** Puts the user's reaction `emoji` on message `n`, or takes it off. */
  react(n: number, emoji: string, on: boolean): void;
  branch(n: number): void;
  /** The user's messages open in the editor, each with its text. */
  edits: ReadonlyMap<number, string>;
  /** Opens message `n` in the editor with `text`, or closes it. */
  edit(n: number, text?: string): void;
  /**
   * Removes from message `n` (and sends again, for regenerate and edit). Messages from `hide` on are hidden meanwhile.
   * Settles once it is done or refused, or waits on the user: a confirmation, or Undo.
   */
  rewind(n: number, req: Omit<RewindRequest, "seen">, hide: number): Promise<void>;
  /** In a project chat: starts a thread of the project from message `n`, with its text as the task. */
  startThread?(n: number): void;
}

/**
 * A message's actions (docs/ux.md §6, "A message's actions"): a quiet row of icon buttons under the message, each named
 * by its tooltip. The agent's: Copy, Regenerate, Branch, Read aloud, React, ⋯. The user's: Copy, Edit, Branch, React, ⋯. The
 * rare actions stay behind ⋯ (`MessageMenu`). `text` is what Copy puts on the clipboard; `readAloud` and `react` are
 * the buttons the conversation supplies, since it holds their state.
 */
export function MessageActions({ n, role, rewinder, text, model, onEdit, readAloud, react }: {
  n: number; role: "user" | "assistant"; rewinder: Rewinder; text: string; /** The model that wrote the reply. */ model?: string;
  onEdit?: () => void; readAloud?: ReactNode; react?: ReactNode;
}) {
  const { busy } = rewinder;
  return (
    <div className="msg-actions" role="group" aria-label="Message actions">
      <CopyIconButton text={text} />
      {role === "assistant" && (
        <button type="button" className="icon-btn quiet" aria-label={SHARED_UI.messages.regenerate} title={SHARED_UI.messages.regenerate} disabled={busy}
          onClick={() => void rewinder.rewind(n, { action: "regenerate" }, n)}><Icon name="refresh" /></button>
      )}
      {role === "user" && onEdit && <button type="button" className="icon-btn quiet" aria-label={SHARED_UI.messages.edit} title={SHARED_UI.messages.edit} disabled={busy} onClick={onEdit}><Icon name="edit" /></button>}
      <button type="button" className="icon-btn quiet" aria-label="Branch" title="Branch" onClick={() => rewinder.branch(n)}><Icon name="branch" /></button>
      {readAloud}
      {react}
      <MessageMenu n={n} role={role} rewinder={rewinder} model={model} />
    </div>
  );
}

/**
 * The rare actions behind a message's ⋯ (More actions): Pin or Unpin, Regenerate with… (the chat models
 * the thread may use under a search, the model that wrote the reply, `model`, first), Start a thread in a project chat,
 * and Delete. Branch, Regenerate and Edit are buttons in the row; a marker that opens to a message written elsewhere
 * (`FromThread`, the look and scheduled markers) uses this menu alone, with Branch in it, since it has no row.
 */
export function MessageMenu({ n, role, rewinder, model, branch }: {
  n: number; role: "user" | "assistant"; rewinder: Rewinder; model?: string;
  /** Branch as a menu item, for a marker without the row. */ branch?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState(false);
  const [q, setQ] = useState("");
  const ref = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => { setOpen(false); setModels(false); setQ(""); }, []);
  // The conversation scrolls independently of the page. Keep the menu within its visible area,
  // including when Regenerate with… grows the list or the conversation moves while it is open.
  useLayoutEffect(() => {
    const anchor = ref.current, menu = menuRef.current;
    if (!open || !anchor || !menu) return;
    const fit = () => {
      const button = anchor.querySelector("button")!.getBoundingClientRect();
      const scroll = anchor.closest(".scroll")?.getBoundingClientRect();
      const top = Math.max(8, scroll?.top ?? 0);
      const bottom = Math.min(window.innerHeight - 8, scroll?.bottom ?? window.innerHeight);
      const above = Math.max(0, button.top - top - 4);
      const below = Math.max(0, bottom - button.bottom - 4);
      const height = Math.min(menu.scrollHeight, window.innerHeight * 0.6);
      const flip = below < height && above > below;
      menu.style.top = flip ? "auto" : "";
      menu.style.bottom = flip ? "calc(100% + 4px)" : "";
      menu.style.maxHeight = `${Math.max(0, Math.min(window.innerHeight * 0.6, flip ? above : below))}px`;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(menu);
    addEventListener("resize", fit);
    addEventListener("scroll", fit, true);
    return () => { observer.disconnect(); removeEventListener("resize", fit); removeEventListener("scroll", fit, true); };
  }, [open, models, q]);
  useDismiss(ref, open, close);
  const { busy, lastTurn } = rewinder;
  const act = (fn: () => unknown) => () => { close(); fn(); };
  const regenerate = (model: ModelRef) => rewinder.rewind(n, { action: "regenerate", model }, n);
  const inLastTurn = lastTurn !== undefined && n >= lastTurn;
  // Regenerate with…: the chat models, the reply's own model first, then the rest in the thread's order; the search narrows both.
  const chat = (rewinder.settings?.allowed ?? []).flatMap((ep) => ep.models.filter(isChatModel).map((m) => ({ m, ep })));
  const shown = chat.filter(({ m, ep }) => !q.trim() || matchesModel(q, m, ep));
  const own = shown.filter(({ m }) => m.modelId === model);
  const rest = shown.filter(({ m }) => m.modelId !== model);
  const item = ({ m, ep }: (typeof chat)[number]) => (
    <button key={m.id} type="button" role="menuitem" className="sub-item" disabled={busy}
      onClick={act(() => regenerate({ offeringId: m.id }))}>
      {modelName(m)} <span className="muted">· {ep.name}</span>
    </button>
  );
  return (
    <span className="msg-menu" ref={ref}>
      <button type="button" className="icon-btn quiet" aria-label="More actions" title="More actions" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="more" />
      </button>
      {open && (
        <div ref={menuRef} className="menu" role="menu">
          {rewinder.pinned.has(n)
            ? <button type="button" role="menuitem" onClick={act(() => rewinder.pin(n, false))}>Unpin</button>
            : <button type="button" role="menuitem" onClick={act(() => rewinder.pin(n, true))}>Pin</button>}
          {branch && <button type="button" role="menuitem" onClick={act(() => rewinder.branch(n))}>Branch from here</button>}
          {rewinder.startThread && <button type="button" role="menuitem" disabled={busy} onClick={act(() => rewinder.startThread!(n))}>Start a thread</button>}
          {role === "assistant" && (
            <button type="button" role="menuitem" disabled={busy} aria-expanded={models} onClick={() => setModels(!models)}>Regenerate with…</button>
          )}
          {models && chat.length > 0 && (
            <input type="search" aria-label="Search models" placeholder={`Search ${chat.length} models`} value={q}
              // Focused at once where there is a keyboard; on touch it would raise one over the list.
              autoFocus={!matchMedia("(pointer: coarse)").matches}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !composing(e)) { e.preventDefault(); const first = shown[0]; if (first && !busy) act(() => regenerate({ offeringId: first.m.id }))(); } }} />
          )}
          {models && own.map(item)}
          {models && own.length > 0 && rest.length > 0 && <div className="sep sub-sep" role="separator" />}
          {models && rest.map(item)}
          {models && q.trim() && !shown.length && <p className="cap muted small">No models match.</p>}
          {/* The last turn has Delete; earlier messages, Delete from here. */}
          {inLastTurn
            ? <button type="button" role="menuitem" className="danger" disabled={busy} onClick={act(() => rewinder.rewind(lastTurn, { action: "delete" }, lastTurn))}>Delete</button>
            : <button type="button" role="menuitem" className="danger" disabled={busy} onClick={act(() => rewinder.rewind(n, { action: "delete" }, n))}>Delete from here</button>}
        </div>
      )}
    </span>
  );
}

/** Editing one of the user's messages in place: the edited text is sent, and what followed is replaced. The box stays, with its text, until its owner closes it. */
export function EditBox({ text, onChange, onSend, onCancel }: { text: string; onChange?: (text: string) => void; onSend: (text: string) => Promise<unknown>; onCancel: () => void }) {
  const [value, setValue] = useState(text);
  const [run, busy] = useAction();
  return (
    <form className="edit-box" onSubmit={(e) => { e.preventDefault(); if (value.trim() && !busy) void run(() => onSend(value)); }}>
      <textarea rows={3} aria-label="Edit your message" value={value} autoFocus onChange={(e) => { setValue(e.target.value); onChange?.(e.target.value); }} />
      <div className="row">
        <button type="submit" disabled={busy || !value.trim()}>Save</button>
        <button type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

const UNDO_MS = 5000;

/**
 * Removal waits a few seconds before the request goes, so Undo is just not
 * sending it. Leaving the thread sends it at once, and so does `settle`, which
 * answers whether it was done (nothing when none waits).
 */
export function useUndo() {
  const [pending, setPending] = useState<{ hide: number; label: string }>();
  const next = useRef<{ go: (leaving?: boolean) => Promise<boolean>; timer: ReturnType<typeof setTimeout> }>(undefined);
  const settle = useCallback((leaving?: boolean): Promise<boolean> | undefined => {
    const p = next.current;
    if (!p) return undefined;
    next.current = undefined;
    clearTimeout(p.timer);
    setPending(undefined);
    return p.go(leaving);
  }, []);
  useEffect(() => {
    // Closing or reloading the page doesn't take the removal back.
    const leave = () => void settle(true);
    addEventListener("pagehide", leave);
    return () => { removeEventListener("pagehide", leave); void settle(); };
  }, [settle]);
  const later = useCallback((label: string, hide: number, go: (leaving?: boolean) => Promise<boolean>) => {
    void settle();
    next.current = { go, timer: setTimeout(() => void settle(), UNDO_MS) };
    setPending({ hide, label });
  }, [settle]);
  const undo = useCallback(() => {
    if (next.current) clearTimeout(next.current.timer);
    next.current = undefined;
    setPending(undefined);
  }, []);
  return { pending, later, undo, settle };
}

/**
 * Scrolls `root`, the thread's own conversation, to a message and marks where it landed, for a moment. `atOnce` in a thread just
 * opened, so its first updates don't find it still on the way and pull it back down. A message
 * folded under a closed marker (Messages.tsx, `data-folds`) lands on that marker. Messages are
 * numbered per thread, so one in the panel, or in a subagent's open transcript, can carry the same number.
 */
export function jumpTo(root: HTMLElement | null, n: number, opts: { atOnce?: boolean } = {}) {
  const own = (selector: string) => [...root?.querySelectorAll<HTMLElement>(selector) ?? []].find((x) => !x.closest(".transcript"));
  const el = own(`[id="m-${n}"]`) ?? own(`[data-folds~="${n}"]`);
  el?.scrollIntoView({ block: "center", behavior: opts.atOnce ? "instant" : "smooth" });
  el?.classList.remove("flash");
  void el?.offsetWidth;
  el?.classList.add("flash");
}

/** "3 pinned ▾" in the thread's header: a popover of the pinned messages, each going to its place in the conversation (`onPick`). */
export function PinnedBadge({ pins, you, userId, pool, onPick }: { pins: Pins; you: string; userId: string; pool: Pool; onPick: (n: number) => void }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(anchor, open, close);
  useInView(anchor, open);
  if (!pins.pins.length) return null;
  const show = (n: number) => { close(); onPick(n); };
  return (
    <span className="picker-anchor" ref={anchor}>
      <button type="button" className="link" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}
        title={pins.shortened ? `Some pinned messages reach the agent as their first line only` : undefined}>
        <span className="num">{pins.pins.length}</span>&nbsp;pinned{pins.shortened && <span className="warn"> · shortened</span>} <span className="caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="picker" role="dialog" aria-label="Pinned">
          {pins.pins.map((p) => (
            <button key={p.n} type="button" className="picker-item pin-item" onClick={() => show(p.n)}>
              <span className="muted">{p.role === "user" ? you : agentName()} · </span><PinPreview text={p.text} userId={userId} pool={pool} />
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

/** Whether a removal has anything to confirm: files, branches, commands, pins or subagents. */
/** One or two lines: the first line, threads the message mentions by their current title, at most about 90 characters. */
function PinPreview({ text, userId, pool }: { text: string; userId: string; pool: Pool }) {
  const first = useMentionText(text.trim().split("\n")[0]!, userId, pool);
  return <>{first.length > 90 ? `${first.slice(0, 90)}…` : first}</>;
}

export function hasConsequences(p: RemovalPlan): boolean {
  return p.files.length + p.branches.length + p.commands.length + p.threads.length + p.pins + p.subagents > 0;
}

/**
 * Before turns that did things are removed: what goes with them, each undo
 * ticked by default and untickable. Files changed since, and branches with
 * commits of their own, are listed but kept unless ticked. Child threads the
 * turns started are deleted, and those they messaged lose those messages, so
 * what they were told doesn't come back to the agent.
 */
export function RemovalConfirm({ plan, onConfirm, onCancel }: { plan: RemovalPlan; onConfirm: (skip: string[]) => void; onCancel: () => void }) {
  const items = [...plan.files, ...plan.branches, ...plan.threads];
  const [ticked, setTicked] = useState(() => new Set(items.filter((x) => x.ticked).map((x) => x.id)));
  const toggle = (id: string, on: boolean) => setTicked((t) => { const n = new Set(t); if (on) n.add(id); else n.delete(id); return n; });
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, true, onCancel);
  const undoable = [...plan.files.filter((f) => f.action !== "keep"), ...plan.branches, ...plan.threads];
  const kept = plan.files.filter((f) => f.action === "keep");
  const num = (n: number) => <span className="num">{n}</span>;
  return (
    <div className="confirm removal" role="group" aria-label="Remove messages" ref={ref}>
      {/* The one sentence Remove answers; the lists' headings say the rest. */}
      <p>
        Remove {num(plan.messages)} {plan.messages === 1 ? "message" : "messages"}
        {plan.subagents > 0 && <> and {num(plan.subagents)} {plan.subagents === 1 ? "subagent thread" : "subagent threads"}</>}?
        {plan.pins > 0 && <> {num(plan.pins)} {plan.pins === 1 ? "is" : "are"} pinned.</>}
      </p>
      {undoable.length > 0 && (
        <div className="removal-list">
          <h4 title="Untick to keep">Undone</h4>
          {plan.files.filter((f) => f.action !== "keep").map((f) => (
            <label key={f.id} className="check">
              <input type="checkbox" checked={ticked.has(f.id)} onChange={(e) => toggle(f.id, e.target.checked)} />
              <span>{f.action === "delete" ? "Delete" : "Put back"} <code>{f.path}</code></span>
            </label>
          ))}
          {plan.branches.map((b) => (
            <label key={b.id} className="check">
              <input type="checkbox" checked={ticked.has(b.id)} onChange={(e) => toggle(b.id, e.target.checked)} />
              <span>Delete branch <code>{b.branch}</code> in <code>{b.repo}</code>{b.commits && <span className="badge" title="Has commits no other branch has">has commits</span>}</span>
            </label>
          ))}
          {plan.threads.map((t) => (
            <label key={t.id} className="check">
              <input type="checkbox" checked={ticked.has(t.id)} onChange={(e) => toggle(t.id, e.target.checked)} />
              {t.action === "delete"
                ? <span title="Started in these messages">Delete thread <strong>{t.title || "New thread"}</strong></span>
                : <span title="It stops, and loses what these messages sent it and everything after. Its files stay.">Take back what {agentName()} told <strong>{t.title || "New thread"}</strong></span>}
            </label>
          ))}
        </div>
      )}
      {kept.length > 0 && (
        <div className="removal-list">
          <h4>Kept</h4>
          {kept.map((f) => (
            <div key={f.id} className="kept">
              <code>{f.path}</code>
              <span className="badge" title={f.reason === "changed since" ? "Something else changed it since" : "This thread's files can't be reached now"}>{f.reason}</span>
            </div>
          ))}
        </div>
      )}
      {plan.commands.length > 0 && (
        <div className="removal-list">
          <h4 title="What commands changed isn't tracked">Not undone</h4>
          <details className="removal-commands">
            <summary>{num(plan.commands.length)} {plan.commands.length === 1 ? "command" : "commands"} <span className="caret" aria-hidden="true">▾</span></summary>
            {plan.commands.map((c, i) => <code key={i}>{c}</code>)}
          </details>
        </div>
      )}
      <div className="row">
        <button type="button" className="danger solid" onClick={() => onConfirm(items.filter((x) => !ticked.has(x.id)).map((x) => x.id))}>Remove</button>
        <button type="button" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
