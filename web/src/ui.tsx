// Small pieces shared by every page.
import { Component, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Markdown, { type Components, type Options } from "react-markdown";
import { Icon } from "./icons.tsx";
import remarkGfm from "remark-gfm";
import { basename, fileTarget, InlineImage, isImagePath, isRemote, largeUrl, Lightbox, RemotePicture, rehypePaths, type FileLinks } from "./paths.tsx";
import type { Element as HastElement, Parents as HastParents } from "hast";
import remarkMath from "remark-math";
import { prepareMarkdown } from "./markdown.ts";
import { RichCode, richPre } from "./RichBlock.tsx";
import type { Display, Pool } from "./api.ts";
import { answers } from "./answers.ts";

/** Whether the display filters hide a pool. Hiding only changes what's shown. */
export const hidden = (d: Display, pool: Pool) => (pool === "private" ? !d.showPrivate : !d.showGeneral);

/** Whether an input method takes this key press. Safari ends the composition before the Enter that confirms a word, and marks that press only with key code 229. */
export const composing = (e: ReactKeyboardEvent) => e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229;

/**
 * Whether a key press in a message box sends it: Enter does, Shift+Enter makes a new line, and so does Enter on a
 * touch keyboard (where Send is the button) or while an input method is still composing a word.
 */
export function sendsOnEnter(e: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
  return e.key === "Enter" && !e.shiftKey && !composing(e) && !matchMedia("(pointer: coarse)").matches;
}

/** Whether the component still shows, for what comes back after it was left. */
export function useAlive(): RefObject<boolean> {
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  return alive;
}

/** A drawer: the focus moves into it once, as it opens (its page renders again whenever something changes), and Escape calls `onEscape`. Returns the ref for its element. */
export function useDrawer(onEscape: () => void): RefObject<HTMLElement | null> {
  const ref = useRef<HTMLElement>(null);
  const escape = useRef(onEscape);
  escape.current = onEscape;
  useEffect(() => {
    ref.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // A dialog over the drawer closes first; one the drawer is in (the file viewer) stays, since the key is used up here.
      const top = [...document.querySelectorAll("dialog:modal")].at(-1);
      if (top && !top.contains(ref.current)) return;
      e.preventDefault();
      escape.current();
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, []);
  return ref;
}

/** Shows `fallback` in place of a part that failed to draw or to load, so the rest of the page stays. */
export class ErrorBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

/** What stands in place of a part that failed: what is wrong, and Reload, since the installed app has no reload of its own. */
export function Failed({ text }: { text: string }) {
  return <div className="failed" role="alert"><p className="error">{text}</p><button type="button" className="sm" title="Loads the page again. Changes not saved yet are lost." onClick={() => location.reload()}>Reload</button></div>;
}

/** What was typed or opened in cards that are drawn afresh when a stored message replaces its live copy, by the card's key. In memory only. */
export type Kept = Map<string, unknown>;

/** State that a card's next copy takes over from `kept`. Without `kept`, plain state. */
export function useKept<T>(kept: Kept | undefined, key: string, initial: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => (kept?.has(key) ? kept.get(key) as T : initial));
  return [value, (next) => { kept?.set(key, next); setValue(next); }];
}

/** Hands the focus and the caret of a card's text field to the field that replaces it, so typing goes on. */
export function useKeptFocus<E extends HTMLInputElement | HTMLTextAreaElement>(kept: Kept | undefined, key: string): RefObject<E | null> {
  const field = useRef<E>(null);
  useLayoutEffect(() => {
    const el = field.current;
    const caret = kept?.get(key) as [number, number] | undefined;
    kept?.delete(key);
    if (caret && el) { el.focus({ preventScroll: true }); el.setSelectionRange(...caret); }
    return () => { if (el && document.activeElement === el) kept?.set(key, [el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length]); };
  }, [kept, key]);
  return field;
}

/** Runs a request, tracking whether it's in flight and its error in plain words. */
export function useAction(): [(fn: () => Promise<unknown>) => Promise<boolean>, boolean, string] {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alive = useAlive();
  const run = useCallback(async (fn: () => Promise<unknown>) => {
    setBusy(true); setError("");
    try { await fn(); return true; } catch (e) { if (alive.current) setError((e as Error).message); return false; } finally { if (alive.current) setBusy(false); }
  }, [alive]);
  return [run, busy, error];
}

/**
 * Loads something, and reloads when `deps` change or `reload()` is called. `refresh` holds values that only mean
 * "fetch it again" (an event counter, say), not a different thing: while one fetch is still on its way, an earlier
 * one's answer that comes back first still shows, since it is newer than what is shown (answers.ts).
 */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[], refresh: unknown[] = []): { data?: T; error: string; reload: () => void; set: (t: T) => void } {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const order = useRef<ReturnType<typeof answers>>(undefined);
  order.current ??= answers();
  // A different resource: answers to the last one's fetches no longer show. Declared first, so it runs before the fetch.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => order.current!.reset(), deps);
  useEffect(() => {
    const o = order.current!;
    const a = o.send();
    fn().then((d) => { if (o.take(a)) { setData(d); setError(""); } }, (e: Error) => { if (o.latest(a)) setError(e.message); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, ...refresh, tick]);
  return { data, error, reload: useCallback(() => setTick((t) => t + 1), []), set: useCallback((t: T) => { setData(t); setError(""); }, []) };
}

/** Below the shell's phone breakpoint (app.css). */
export function usePhone(): boolean {
  const [phone, setPhone] = useState(() => matchMedia("(max-width: 760px)").matches);
  useEffect(() => {
    const mq = matchMedia("(max-width: 760px)");
    const on = () => setPhone(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return phone;
}

/** Closes a popup on Escape or a click outside `ref`. */
export function useDismiss(ref: React.RefObject<HTMLElement | null>, open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    const click = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) close(); };
    addEventListener("keydown", key);
    addEventListener("pointerdown", click);
    return () => { removeEventListener("keydown", key); removeEventListener("pointerdown", click); };
  }, [ref, open, close]);
}

/**
 * Keeps a header popover (the anchor's `.picker`) inside the window, 16px from each edge: it opens under its button
 * and slides left as far as it would run off the right. Placed fixed where it would open, so a pane that clips its
 * overflow (the thread beside the chat, the main column beside the sidebar) never cuts it: it overlaps its neighbour
 * instead. On a phone the picker is fixed across the screen by CSS.
 */
export function useInView(anchor: React.RefObject<HTMLElement | null>, open: boolean) {
  useLayoutEffect(() => {
    const el = open ? anchor.current?.querySelector<HTMLElement>(":scope > .picker") : null;
    if (!el) return;
    const fit = () => {
      Object.assign(el.style, { position: "", left: "", right: "", top: "", translate: "" });
      if (getComputedStyle(el).position !== "absolute") return;
      const r = el.getBoundingClientRect(), right = document.documentElement.clientWidth - 16;
      const dx = Math.max(16 - r.left, Math.min(0, right - r.right));
      Object.assign(el.style, { position: "fixed", left: `${r.left + dx}px`, right: "auto", top: `${r.top}px` });
    };
    fit();
    const seen = new ResizeObserver(fit);
    seen.observe(el);
    // Fixed, it no longer scrolls with its button; a scrolling drawer or page moves it along.
    const scrolled = (e: Event) => { if (!el.contains(e.target as Node)) fit(); };
    addEventListener("resize", fit);
    addEventListener("scroll", scrolled, true);
    return () => { seen.disconnect(); removeEventListener("resize", fit); removeEventListener("scroll", scrolled, true); };
  }, [anchor, open]);
}

/**
 * Text clamped to three lines until its own link opens the rest in place (docs/ux.md §6): what a
 * sleep item on the welcome page and a From sleep row in Notifications do, so reading one doesn't
 * mean starting a chat. The link shows only while the clamp hides something, so it is measured when
 * the text changes and whenever the width does; measuring is skipped while open, or opening would
 * take the link away. The caller styles `.<its class>:not([data-more])` for the clamp.
 */
export function ClampedText({ className, text, prefix }: { className: string; text: string; prefix?: ReactNode }) {
  const el = useRef<HTMLSpanElement>(null);
  const [more, setMore] = useState(false);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const node = el.current;
    if (!node || more) return;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(node);
    return () => watch.disconnect();
  }, [more, text]);
  return <>
    <span ref={el} className={className} {...(more ? { "data-more": "" } : {})}>{prefix}{text}</span>
    {clipped && <button type="button" className="link show-more" aria-expanded={more} onClick={() => setMore(!more)}>{more ? "Show less" : "Show more"}</button>}
  </>;
}

/** Arrow keys move between a menu's items (WCAG 2.1.1); Home and End jump to the ends. Returns whether the key was taken. */
export function menuArrows(e: KeyboardEvent, menu: HTMLElement | null): boolean {
  if (!menu || !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return false;
  const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])')];
  if (!items.length) return false;
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : e.key === "ArrowDown" ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
  e.preventDefault();
  items[next]!.focus();
  return true;
}

/**
 * A name edited in place after a double-click (docs/ux.md §6, "Renaming in place"): the field takes the
 * name's spot with it selected; Enter or leaving the field saves a changed name, Escape or an unchanged one
 * puts the name back. Clicks inside it never reach the row or link around it.
 */
/** A name field opens on the name's start, selected up to a file's extension, so typing keeps ".mp4". */
export function nameFocus(input: HTMLInputElement, file: boolean) {
  const dot = file ? input.value.lastIndexOf(".") : -1;
  input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
  input.scrollLeft = 0;
}

/** `file`: the name is a file's, selected up to its extension. */
export function InlineRename({ value, label, className, file, onSave, onDone }: { value: string; label: string; className?: string; file?: boolean; onSave: (name: string) => Promise<unknown>; onDone: () => void }) {
  const [draft, setDraft] = useState(value);
  const done = useRef(false);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const name = draft.trim();
    if (save && name && name !== value) void onSave(name).finally(onDone);
    else onDone();
  };
  const stop = (e: React.SyntheticEvent) => { e.stopPropagation(); if ("preventDefault" in e && (e.type === "click" || e.type === "dblclick")) e.preventDefault(); };
  return (
    <input className={className ? `rename ${className}` : "rename"} autoFocus aria-label={label} value={draft} onChange={(e) => setDraft(e.target.value)}
      onFocus={(e) => nameFocus(e.target, !!file)} onBlur={() => finish(true)}
      onKeyDown={(e) => { e.stopPropagation(); if (composing(e)) return; if (e.key === "Enter") { e.preventDefault(); finish(true); } else if (e.key === "Escape") { e.preventDefault(); finish(false); } }}
      onClick={stop} onDoubleClick={stop} onPointerDown={stop} onContextMenu={stop} />
  );
}

export function DrawerClose({ onClose }: { onClose: () => void }) {
  return <button type="button" className="icon" aria-label="Close" title="Close" onClick={onClose}><Icon name="close" /></button>;
}

/** A named group of related actions, or the drawer's ⋯ for occasional actions. */
export function DrawerMenu({ label, items, text, disabled }: {
  label: string; text?: boolean; disabled?: boolean;
  items: { label: string; detail?: string; danger?: boolean; /** Why it can't be picked now, shown under it. */ off?: string; onPick: () => void }[];
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);
  useLayoutEffect(() => {
    if (open) ref.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [open]);
  if (!items.length) return null;
  return (
    <span className="row-menu" ref={ref} onKeyDown={(e) => {
      if (!open) return;
      if (e.key === "Escape") { e.stopPropagation(); close(); trigger.current?.focus(); }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
        const index = rows.indexOf(document.activeElement as HTMLButtonElement);
        rows[(index + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
      }
    }} onBlur={(e) => {
      // A press on a button can blur the previous one without moving focus in Safari.
      // useDismiss handles outside presses. Close here when Tab moves to another control.
      if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) close();
    }}>
      <button type="button" ref={trigger} disabled={disabled} className={text ? "link sm" : "icon sm"} aria-label={label}
        title={text ? undefined : label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {text ? <>{label}<span aria-hidden="true" className="caret">▾</span></> : <Icon name="more" />}
      </button>
      {open && (
        <div className="menu" role="menu" aria-label={label}>
          {items.map((item) => (
            <button key={item.label} type="button" role="menuitem" className={item.danger ? "danger" : ""} aria-disabled={!!item.off || undefined}
              onClick={() => { if (item.off) return; close(); trigger.current?.focus(); item.onPick(); }}>
              {item.label}{(item.off || item.detail) && <span className="cap">{item.off || item.detail}</span>}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

/** A drawer with an explicit submit. Keep the actions in the form but outside its scrolling body. */
export function DrawerForm({ onSubmit, actions, footRef, children }: {
  onSubmit: () => void; actions: ReactNode; footRef?: React.Ref<HTMLDivElement>; children: ReactNode;
}) {
  return (
    <form className="drawer-form" onSubmit={(e) => { e.preventDefault(); onSubmit(); }}>
      <div className="drawer-body">{children}</div>
      <div className="drawer-foot row" ref={footRef}>{actions}</div>
    </form>
  );
}

/** A section's one Save, at the card's foot and in view while the card is taller than the screen (docs/ux.md §7). */
export function SaveBar({ busy, saved, disabled, children }: { busy: boolean; saved: boolean; disabled?: boolean; children?: React.ReactNode }) {
  return (
    <div className="savebar">
      <button type="submit" className="primary" disabled={busy || disabled}>Save</button>
      {children}
      {saved && <span className="muted" role="status">Saved.</span>}
    </div>
  );
}

export function ErrorText({ error }: { error?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    // Submitting from the fixed footer can leave an error above or below the visible fields.
    if (ref.current?.closest(".drawer-form")) ref.current.scrollIntoView({ block: "nearest" });
  }, [error]);
  return error ? <p ref={ref} className="error" role="alert">{error}</p> : null;
}

/** One line at the foot of the screen about what just happened, with Dismiss; `after` takes it away by itself (ms). */
export function Toast({ text, after, onClose }: { text: string; after?: number; onClose: () => void }) {
  useEffect(() => {
    if (!after) return;
    const t = setTimeout(onClose, after);
    return () => clearTimeout(t);
  }, [after, onClose]);
  return (
    <div className="toast" role="status">
      <span>{text}</span>
      <button type="button" className="icon sm" aria-label="Dismiss" onClick={onClose}><Icon name="close" /></button>
    </div>
  );
}

/**
 * Around a control greyed out with `aria-disabled` for `reason`: a tap or click shows the reason under it, which a phone
 * can't read from a tooltip. A tap elsewhere, Escape or leaving the control closes it. No reason: the control alone.
 */
export function Greyed({ reason, children }: { reason?: string; children: ReactNode }) {
  const [shown, setShown] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const open = shown && !!reason;
  useEffect(() => {
    if (!open) return;
    tip.current?.scrollIntoView({ block: "nearest" });
    const press = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setShown(false); };
    // The innermost open surface closes first: not the drawer around it.
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setShown(false); } };
    addEventListener("pointerdown", press, true);
    addEventListener("keydown", key, true);
    return () => { removeEventListener("pointerdown", press, true); removeEventListener("keydown", key, true); };
  }, [open]);
  if (!reason) return <>{children}</>;
  return (
    <span className="greyed" ref={box} onClick={() => setShown(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setShown(false); }}>
      {children}
      {open && <span className="preview" role="tooltip" ref={tip}>{reason}</span>}
    </span>
  );
}

/** A switch with a label; a hint is its tooltip, never a caption (docs/ux.md §4). `locked`: greyed out for the reason the hint gives, which a tap shows. */
export function Switch({ label, hint, checked, disabled, locked, onChange }: {
  label: string; hint?: string; checked: boolean; disabled?: boolean; locked?: boolean; onChange: (v: boolean) => void;
}) {
  return (
    <Greyed reason={locked ? hint : undefined}>
      <label className="switch" title={hint}>
        <input type="checkbox" aria-description={hint} checked={checked} disabled={disabled} aria-disabled={locked || undefined}
          onChange={(e) => { if (!locked) onChange(e.target.checked); }} />
        <span>{label}</span>
      </label>
    </Greyed>
  );
}

/** Asks before doing something that can't be undone, in place rather than in a browser dialog. */
/** A checkbox in a confirm: its words and whether it starts ticked. */
export interface ConfirmOption { label: string; ticked: boolean }

/** The ticked state of a confirm's options, starting from their defaults. */
/** Each option's state: what the user set it to, else its default. Keyed by label, so an option that appears after the confirm opened (a child count that loaded late) still starts at its default. */
export const tickStates = (options: ConfirmOption[] | undefined, changed: Readonly<Record<string, boolean>>): boolean[] =>
  (options ?? []).map((o) => changed[o.label] ?? o.ticked);

function useTicks(options: ConfirmOption[] | undefined): [boolean[], (i: number, v: boolean) => void] {
  const [changed, setChanged] = useState<Record<string, boolean>>({});
  return [tickStates(options, changed), (i, v) => { const label = options?.[i]?.label; if (label !== undefined) setChanged((c) => ({ ...c, [label]: v })); }];
}

function Options({ options, ticks, set }: { options?: ConfirmOption[]; ticks: boolean[]; set: (i: number, v: boolean) => void }) {
  return <>{options?.map((o, i) => (
    <label key={o.label} className="check"><input type="checkbox" checked={ticks[i]} onChange={(e) => set(i, e.target.checked)} />{" "}{o.label}</label>
  ))}</>;
}

/** A control that asks before it acts, in place. `options` add checkboxes, each with its own default; `onConfirm` gets their states. `question` may follow them. */
export function Confirm({ label, question, confirm, danger, options, onConfirm }: {
  label: string; question: string | ((ticked: boolean[]) => string); confirm: string; danger?: boolean; options?: ConfirmOption[]; onConfirm: (ticked: boolean[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [ticks, set] = useTicks(options);
  if (!open) return <button type="button" className={danger ? "danger" : ""} onClick={() => setOpen(true)}>{label}</button>;
  return (
    <div className="confirm" role="group" aria-label={label}>
      <p>{typeof question === "function" ? question(ticks) : question}</p>
      <Options options={options} ticks={ticks} set={set} />
      <div className="row">
        <button type="button" className={danger ? "danger solid" : "primary"} onClick={() => { setOpen(false); onConfirm(ticks); }}>{confirm}</button>
        <button type="button" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </div>
  );
}

// Every time the app shows is in the user's own time zone (Settings → Profile), not the browser's.
let zone: string | undefined;
/** The shell sets it from Me before each render; undefined is the browser's own. */
export function setTimeZone(z: string | undefined): void { zone = z; }
/** The zone times show in. */
export const timeZone = (): string => zone ?? browserZone();
export const browserZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** toLocaleDateString in the user's zone and the reader's locale. */
export const dateText = (at: string | number | Date, opts: Intl.DateTimeFormatOptions): string => new Date(at).toLocaleDateString([], { ...opts, timeZone: timeZone() });

/** A moment's calendar day in the user's zone, as days since 1970, to compare and count days. */
export function dayNumber(at: string | number | Date): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: timeZone(), year: "numeric", month: "numeric", day: "numeric" })
    .formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) / 864e5;
}

/** The hour of the day, 0–23, in the user's zone. */
export const hourOf = (at: string | number | Date): number =>
  Number(new Intl.DateTimeFormat("en-US", { timeZone: timeZone(), hour: "numeric", hourCycle: "h23" }).format(new Date(at))) % 24;

/** A time of day as 24-hour HH:MM, as every time in the app is shown (docs/ux.md, "When a message was sent"). */
export function clock(at: string | Date): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: timeZone(), hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at));
}

export const shortTime = (iso: string) => {
  const d = new Date(iso);
  const now = new Date();
  if (dayNumber(d) === dayNumber(now)) return clock(d);
  if (now.getTime() - d.getTime() < 6 * 864e5) return dateText(d, { weekday: "short" });
  return dateText(d, { day: "numeric", month: "short" });
};

/** A wake-up's or a snapshot's time in local HH:MM, with the date before it when it isn't today (docs/ux.md §6). */
export function wakeTime(iso: string): string {
  const d = new Date(iso);
  const hm = clock(d);
  return dayNumber(d) === dayNumber(new Date()) ? hm : `${dateText(d, { day: "numeric", month: "short" })} ${hm}`;
}

/** A time in full, for a tooltip: the weekday, date and 24-hour time in the reader's locale. */
export function fullTime(iso: string): string {
  return new Date(iso).toLocaleString([], { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: timeZone() });
}

/**
 * Links open in a new tab, except Lyrica's own (a mentioned thread, a file the agent can reach). A link to a file, by its
 * absolute path or relative to the thread's folder, opens it in the Files panel. A remote image is linked by its alt
 * text, never loaded from its host; the offline copy of Wikipedia's shows through lyricad. A file's shows in the
 * message and opens large (docs/ux.md §6). A paragraph or list item whose links name images the agent can reach (a
 * markdown link, or a bare path as a command's result names one) keeps its links and shows those images under it,
 * each once, so an image a command made gets its thumbnail like one the agent's image tool made.
 */
function markdown(files: FileLinks | undefined, large: (path: string) => void, skipped: () => ReadonlySet<string> | undefined = () => undefined): Components {
  const linked = (node: HastElement | undefined) => {
    const paths = files ? linkedImages(node, skipped()) : [];
    return paths.length ? <div className="linked-images">{paths.map((p) => <InlineImage key={p} src={p} alt={basename(p)} files={files!} large={large} />)}</div> : undefined;
  };
  return {
    // The thumbnails follow the paragraph (a div can't sit inside a p) and end a list item.
    p: ({ node, children }) => { const imgs = linked(node); return imgs ? <><p>{children}</p>{imgs}</> : <p>{children}</p>; },
    li: ({ node, children, ...props }) => <li {...props}>{children}{linked(node)}</li>,
    a: ({ node: _, ...props }) => {
      if (props.href?.startsWith("#/")) return <a {...props} />;
      if (props.href?.startsWith("#")) return <a {...props} onClick={jump} />;
      const file = files && fileTarget(props.href);
      // Mono only when the link's text is the path itself; words stay prose.
      const path = typeof props.children === "string" && props.children.startsWith("/");
      return file ? <a {...props} className={path ? "fpath" : undefined} href={files.href(file)} title={file} /> : <a {...props} target="_blank" rel="noopener noreferrer" />;
    },
    img: ({ src, alt }) => {
      if (typeof src !== "string" || !src) return <>{alt}</>;
      const file = files && fileTarget(src);
      // An image already shown in this turn (an image part's) stays a link to it, so it isn't shown twice.
      return file && files && skipped()?.has(file) ? <a className="fpath" href={files.href(file)}>{alt || basename(file)}</a>
        : file && files ? <InlineImage src={file} alt={alt ?? ""} files={files} large={large} />
        : files && isRemote(src) ? <RemotePicture url={src} alt={alt ?? ""} files={files} large={large} />
        : <a href={src} target="_blank" rel="noopener noreferrer">{alt || src}</a>;
    },
  };
}
/**
 * The images a paragraph's or list item's links point at, in order and each once: a markdown link to a file (by its
 * href) or a bare path (`dataPath`, rehypePaths), with an image's extension, not already shown this turn (`skipped`),
 * and not a link wrapping an image, which shows already. A nested list's items find their own.
 */
export function linkedImages(node: HastParents | undefined, skipped?: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const visit = (n: HastParents) => {
    for (const c of n.children) {
      if (c.type !== "element") continue;
      if (c.tagName === "a") {
        if (c.children.some((k) => k.type === "element" && k.tagName === "img")) continue;
        const { dataPath, href } = c.properties;
        const path = typeof dataPath === "string" ? dataPath : fileTarget(typeof href === "string" ? href : undefined);
        if (path && isImagePath(path) && !skipped?.has(path) && !out.includes(path)) out.push(path);
      } else if (!["img", "pre", "code", "ul", "ol"].includes(c.tagName)) visit(c);
    }
  };
  if (node) visit(node);
  return out;
}
/**
 * An in-page link (a footnote's mark and its ↩) scrolls to its target in the same message: the hash is the app's
 * route, and every message numbers its footnotes from 1.
 */
function jump(e: MouseEvent<HTMLAnchorElement>) {
  e.preventDefault();
  const id = decodeURIComponent(e.currentTarget.hash.slice(1));
  (e.currentTarget.closest(".prose") ?? document).querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest" });
}
const PLAIN = markdown(undefined, () => {});
/**
 * GitHub's Markdown (tables, task lists, strikethrough, footnotes, bare links) and math between $$ marks, never a single
 * $, which is a price far more often (docs/ux.md §6, Tables in a message; Diagrams, charts and math in a message).
 */
const REMARK: Options["remarkPlugins"] = [remarkGfm, [remarkMath, { singleDollarTextMath: false }]];
const PRE = { plain: richPre(false), copy: richPre(true) };

/**
 * GitHub's Markdown with raw HTML skipped, a table written on one line put back on its lines, and diagrams, charts and
 * math drawn (RichBlock.tsx); with `files`, the thread's paths are links and its images show. `onLarge` lets the
 * caller hold the opened image: a message's prose is replaced when its stored copy arrives, which would close a
 * lightbox whose state lived here. `a` draws the links instead (a memory's titled citations). `copyCode` gives each
 * fenced block its language and Copy (a message's prose, docs/ux.md §6); the other pages' code blocks stay as they are.
 */
export function Prose({ text, files, onLarge, a, copyCode, skipImages }: { text: string; files?: FileLinks; onLarge?: (path: string) => void; a?: Components["a"]; copyCode?: boolean; /** Images of the thread's shown already, kept as links. */ skipImages?: ReadonlySet<string> }) {
  const [large, setLarge] = useState<string>();
  // The renderer mounts each tag with its component as the element's type, so new components remount every image and
  // link in the message. A streaming message re-renders on every token with a new skipImages set (and some callers
  // pass a new onLarge), which reloaded every picture and flashed it back to its link; read the latest through a ref.
  const latest = useRef({ open: onLarge ?? setLarge, skipImages });
  latest.current = { open: onLarge ?? setLarge, skipImages };
  const components = useMemo(() => ({
    ...(files ? markdown(files, (path) => latest.current.open(path), () => latest.current.skipImages) : PLAIN),
    ...(a ? { a } : {}), code: RichCode, pre: copyCode ? PRE.copy : PRE.plain,
  }), [files, a, copyCode]);
  const plugins = useMemo(() => (files ? [rehypePaths(files)] : []), [files]);
  return (
    <>
      <Markdown skipHtml components={components} remarkPlugins={REMARK} rehypePlugins={plugins}>{prepareMarkdown(text)}</Markdown>
      {large && files && createPortal(<Lightbox path={large} url={largeUrl(files, large)} onClose={() => setLarge(undefined)} />, document.body)}
    </>
  );
}

/**
 * A dialog confirms an action with a consequence: the sentence and two buttons (docs/ux.md §6).
 * `options` add checkboxes, each with its own default, in order; `sentence` may follow their state; `onConfirm` gets their states.
 */
export function ConfirmDialog({ title, commit, sentence, confirm, cancel, danger, options, busy, working, error, onConfirm, onCancel }: {
  title: string; /** A commit in mono after the title (Roll back). */ commit?: string; sentence: string | ((ticked: boolean[]) => string); confirm: string; /** The cancel button's word; default Cancel. */ cancel?: string;
  danger?: boolean; options?: ConfirmOption[]; /** While the action runs: it can't be confirmed twice. */ busy?: boolean;
  /** Once confirmed, while the action runs: the dialog shows this title and body in place of its question, with no buttons, and can't be closed. */
  working?: { title: string; body: ReactNode };
  error?: string; onConfirm: (ticked: boolean[]) => void; onCancel: () => void;
}) {
  const [ticks, set] = useTicks(options);
  if (working) return (
    <Dialog labelledBy="confirm-title" onCancel={() => {}} onSubmit={() => {}}>
      <h2 id="confirm-title">{working.title}</h2>
      {working.body}
    </Dialog>
  );
  return (
    <Dialog labelledBy="confirm-title" onCancel={onCancel} onSubmit={() => onConfirm(ticks)}>
      <h2 id="confirm-title">{title}{commit && <> <span className="mono dlg-commit">{commit}</span></>}</h2>
      <p>{typeof sentence === "function" ? sentence(ticks) : sentence}</p>
      <Options options={options} ticks={ticks} set={set} />
      <ErrorText error={error} />
      <div className="dlg-actions">
        <button type="button" autoFocus={danger} onClick={onCancel}>{cancel ?? "Cancel"}</button>
        <button type="submit" className={danger ? "danger primary" : "primary"} disabled={busy} autoFocus={!danger}>{confirm}</button>
      </div>
    </Dialog>
  );
}

/**
 * Closes a <dialog> on a click outside it. The press must begin there too: text selected by dragging out of a field
 * ends with a click on the dialog itself, and would close it with what was typed.
 */
export function useOutsideClick(onClose: () => void) {
  const pressed = useRef(false);
  return {
    onPointerDown: (e: React.PointerEvent) => { pressed.current = e.target === e.currentTarget; },
    onClick: (e: React.MouseEvent) => { if (pressed.current && e.target === e.currentTarget) onClose(); },
  };
}

/**
 * On the first thing in a dialog, opens it. React attaches it before it focuses the `autoFocus` control after it, which
 * can take the focus only once the dialog shows (an effect of the dialog's own runs too late).
 */
function showDialog(first: HTMLElement | null) {
  const dialog = first?.parentElement as HTMLDialogElement | undefined;
  if (dialog && !dialog.open) dialog.showModal();
  return () => dialog?.close();
}

/** A modal dialog around one form: Escape and a click outside it cancel, and submitting it is its action. */
export function Dialog({ labelledBy, className, onCancel, onSubmit, children }: {
  labelledBy: string; className?: string; onCancel: () => void; onSubmit: () => void; children: React.ReactNode;
}) {
  const outside = useOutsideClick(onCancel);
  // A repeated Escape closes a dialog in Chrome even where its cancel is refused, so one still here opens again. A held
  // Enter that opened the dialog doesn't go on to press the button it focuses.
  return (
    <dialog className={className} aria-labelledby={labelledBy} onCancel={(e) => { e.preventDefault(); onCancel(); }} {...outside}
      onClose={(e) => { if (e.currentTarget.isConnected && !e.currentTarget.open) e.currentTarget.showModal(); }}
      onKeyDown={(e) => { if (e.key === "Escape") e.stopPropagation(); else if (e.key === "Enter" && e.repeat && e.target instanceof HTMLButtonElement) e.preventDefault(); }}>
      <span hidden ref={showDialog} />
      <form method="dialog" className="dlg" onSubmit={(e) => { e.preventDefault(); onSubmit(); }}>{children}</form>
    </dialog>
  );
}

/**
 * Choosing several rows (docs/ux.md §6, the Files panel and To review): Ctrl- or Cmd-click adds a row or takes it
 * away, Shift-click takes every row between it and the last one picked. `pick` says whether the click chose; a plain
 * click clears the selection and is left to the row. `order` is the rows as shown.
 */
export function useSelection(order: string[]) {
  const [sel, setSel] = useState<Set<string>>(() => new Set());
  const last = useRef<string>(undefined);
  const toggle = (key: string) => {
    setSel((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
    last.current = key;
  };
  const pick = (e: React.MouseEvent, key: string) => {
    if (e.shiftKey && last.current) {
      const a = order.indexOf(last.current), b = order.indexOf(key);
      if (a >= 0 && b >= 0) { setSel((s) => new Set([...s, ...order.slice(Math.min(a, b), Math.max(a, b) + 1)])); return true; }
    }
    if (e.metaKey || e.ctrlKey || e.shiftKey) { toggle(key); return true; }
    last.current = key;
    if (sel.size) setSel(new Set());
    return false;
  };
  return { sel, setSel, pick, toggle };
}

/**
 * A long press on a touch screen does what a right-click does: `open` gets where the finger was, and the click after
 * it is swallowed. `skip` leaves a press alone (one on a button inside the thing).
 */
export function useLongPress() {
  const held = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  return useCallback((open: (at: { clientX: number; clientY: number }) => void, skip?: (e: React.PointerEvent) => boolean) => ({
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType === "mouse" || skip?.(e)) return;
      held.current = false;
      clearTimeout(timer.current);
      const { clientX, clientY } = e;
      timer.current = setTimeout(() => { held.current = true; open({ clientX, clientY }); }, 500);
    },
    onPointerUp: () => clearTimeout(timer.current),
    onPointerMove: () => clearTimeout(timer.current),
    onPointerCancel: () => clearTimeout(timer.current),
    onClickCapture: (e: React.MouseEvent) => { if (held.current) { e.preventDefault(); e.stopPropagation(); held.current = false; } },
  }), []);
}

/** The current minute, for clocks in headers. */
export function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  // Every 15 s, and as each minute turns, so a clock never shows the minute before.
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const next = () => { t = setTimeout(() => { setNow(new Date()); next(); }, Math.min(15_000, 60_000 - (Date.now() % 60_000) + 20)); };
    next();
    return () => clearTimeout(t);
  }, []);
  return now;
}

/** The page's theme, for what draws its own colours (the emoji picker, a diagram or chart in a message): the user's pick, else the system's. */
export function useTheme(): "dark" | "light" {
  // Light where there is no page (a message rendered to a string in a test).
  const read = () => (typeof document !== "undefined" && (document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches)) ? "dark" : "light");
  const [theme, setTheme] = useState<"dark" | "light">(read);
  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setTheme(read());
    mq.addEventListener("change", on);
    const mo = new MutationObserver(on);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => { mq.removeEventListener("change", on); mo.disconnect(); };
  }, []);
  return theme;
}

/** `list` with the item at `from` taken out and put back at `to`. */
export const moved = <T,>(list: readonly T[], from: number, to: number): T[] => {
  const next = [...list];
  const [x] = next.splice(from, 1);
  next.splice(to, 0, x!);
  return next;
};

/**
 * Drag to reorder a list whose rows also have Move up and Move down. A mouse or pen drags a row from anywhere but a
 * control; a finger holds the row for a moment first, so a swipe still scrolls. Other rows slide aside while it moves,
 * and on release `onMove(from, to)` gets the old and new index. The rows stay where they were dropped until `order`
 * (the list's identity, as shown) changes or the save ends. Pointer events, so mouse, pen and touch alike.
 */
export function useReorder(count: number, order: string, busy: boolean, onMove: (from: number, to: number) => void) {
  type Drag = { from: number; to: number; dy: number; held?: string };
  type Press = { id: number; from: number; x: number; y: number; on: boolean; touch: boolean; rects: DOMRect[]; timer?: ReturnType<typeof setTimeout> };
  const [drag, setDrag] = useState<Drag | null>(null);
  const rows = useRef<(HTMLElement | null)[]>([]);
  const press = useRef<Press | null>(null);
  const container = useRef<HTMLElement | null>(null);
  const moveRef = useRef(onMove);
  moveRef.current = onMove;
  const orderRef = useRef(order);
  orderRef.current = order;
  const dragRef = useRef(drag);
  dragRef.current = drag;
  // A dropped row stays put until the list comes back in its new order, or the save fails.
  useEffect(() => { setDrag((d) => (d?.held !== undefined && d.held !== order ? null : d)); }, [order]);
  const wasBusy = useRef(busy);
  useEffect(() => { if (wasBusy.current && !busy) setDrag((d) => (d?.held !== undefined ? null : d)); wasBusy.current = busy; }, [busy]);
  // While a finger drags, the page mustn't scroll: only a listener that isn't passive can stop it, so not React's.
  const stop = useRef((e: TouchEvent) => { if (press.current?.on) e.preventDefault(); });
  const list = useCallback((el: HTMLElement | null) => {
    container.current?.removeEventListener("touchmove", stop.current);
    container.current = el;
    el?.addEventListener("touchmove", stop.current, { passive: false });
  }, []);
  const target = (p: Press, dy: number) => {
    const r = p.rects[p.from]!;
    const mid = r.top + r.height / 2 + dy;
    let to = 0;
    p.rects.forEach((x, j) => { const m = x.top + x.height / 2; if (j < p.from ? m < mid - 0.5 : j > p.from && m <= mid + 0.5) to++; });
    return to;
  };
  const begin = (p: Press) => {
    p.on = true;
    getSelection()?.removeAllRanges();
    if (p.touch) navigator.vibrate?.(10);
    setDrag(dragRef.current = { from: p.from, to: p.from, dy: 0 });
  };
  const end = (drop: boolean) => {
    const p = press.current;
    press.current = null;
    if (!p) return;
    clearTimeout(p.timer);
    if (!p.on) return;
    const d = dragRef.current;
    if (!d || !drop || d.to === d.from) { setDrag(null); return; }
    const a = p.rects[d.from]!, b = p.rects[d.to]!;
    setDrag({ ...d, dy: d.to > d.from ? b.bottom - a.bottom : b.top - a.top, held: orderRef.current });
    moveRef.current(d.from, d.to);
  };
  const row = (i: number) => ({
    ref: (el: HTMLElement | null) => { rows.current[i] = el; },
    onPointerDown: (e: React.PointerEvent) => {
      if (busy || count < 2 || !e.isPrimary || e.button !== 0) return;
      if ((e.target as Element).closest("button, a, input, select, textarea, label, [role=menu]")) return;
      const rects = rows.current.slice(0, count).map((el) => el!.getBoundingClientRect());
      const p: Press = { id: e.pointerId, from: i, x: e.clientX, y: e.clientY, on: false, touch: e.pointerType === "touch", rects };
      press.current = p;
      if (p.touch) p.timer = setTimeout(() => { if (press.current === p) begin(p); }, 250);
    },
    onPointerMove: (e: React.PointerEvent) => {
      const p = press.current;
      if (!p || e.pointerId !== p.id) return;
      const dy = e.clientY - p.y;
      if (!p.on) {
        // A finger that moves before the hold is a scroll; a mouse that moves a few pixels is a drag.
        if (Math.hypot(e.clientX - p.x, dy) < (p.touch ? 8 : 4)) return;
        if (p.touch) { end(false); return; }
        begin(p);
        (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
      }
      const first = p.rects[0]!, last = p.rects[count - 1]!, r = p.rects[p.from]!;
      const clamped = Math.max(first.top - r.top, Math.min(last.bottom - r.bottom, dy));
      setDrag(dragRef.current = { from: p.from, to: target(p, clamped), dy: clamped });
    },
    onPointerUp: (e: React.PointerEvent) => { if (press.current?.id === e.pointerId) end(true); },
    onPointerCancel: () => end(false),
    onLostPointerCapture: (e: React.PointerEvent) => { if (press.current?.id === e.pointerId && press.current.on) end(true); },
    onContextMenu: (e: React.MouseEvent) => { if (press.current?.touch) e.preventDefault(); },
    style: shift(i),
    "data-reorder": "",
    "data-dragging": drag && drag.held === undefined && drag.from === i ? "" : undefined,
  });
  // The dragged row follows the pointer; those between its old and new place slide over by its height and the gap.
  // Once the list comes back in another order the drop is done, and the rows sit in their new places untransformed.
  const shift = (i: number): React.CSSProperties | undefined => {
    const d = drag && (drag.held === undefined || drag.held === order) ? drag : null;
    const rects = press.current?.rects ?? lastRects.current;
    // A row that can be dragged says so with the cursor; its text isn't selectable, as a press drags or holds instead.
    if (!d || !rects?.[d.from]) return count > 1 && !busy ? { cursor: "grab", userSelect: "none", WebkitUserSelect: "none", WebkitTouchCallout: "none" } as React.CSSProperties : undefined;
    const moving = { transition: "transform 0.15s ease" };
    if (i === d.from) return { transform: `translateY(${d.dy}px)`, ...(d.held ? moving : { cursor: "grabbing" }) };
    const a = rects[d.from]!;
    const between = d.to > d.from ? i > d.from && i <= d.to : i < d.from && i >= d.to;
    const step = !between ? 0 : d.to > d.from ? -(rects[d.from + 1]!.top - a.top) : a.bottom - rects[d.from - 1]!.bottom;
    return { transform: `translateY(${step}px)`, ...moving };
  };
  // The rects of the last drag, for the rows held after a drop.
  const lastRects = useRef<DOMRect[]>(undefined);
  if (press.current?.rects) lastRects.current = press.current.rects;
  return { list, row, active: !!drag && drag.held === undefined };
}
