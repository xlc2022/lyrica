// A thread's menu in the sidebar (docs/ux.md §6): right-click, or a long press
// on a phone, with a letter shortcut for each item; the thread header's ⋯ opens
// the same menu. Open beside for a child row, where the sidebar passes it; Mark
// as unread, Rename, Share with, Export, Move to group, Hide and Delete; Pin; Make
// project and Move to project for a top-level thread, Detach for a child row
// outside a project, Resolve and Reopen for a project's thread.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { del, get, patch, post, put, threadPath, u, type Person, type ThreadDeleting, type ThreadGroup, type ThreadSettings, type ThreadSummary } from "./api.ts";
import { FoldConfirm, type FoldRow } from "./FoldConfirm.tsx";
import { go, type Route } from "./route.ts";
import { agentName } from "./name.ts";
import { Flyout, useCanHover, useFlyout } from "./flyout.tsx";
import { ConfirmDialog, ErrorText, menuArrows } from "./ui.tsx";
import { Icon } from "./icons.tsx";
import { ExportDialog, MarkdownExport } from "./Transfer.tsx";

/** Where the menu opens: at a pointer, or under a button with `end` set, `x` being the edge its right side keeps to. */
export interface MenuAt { x: number; y: number; thread: ThreadSummary; end?: boolean }

/** Opens the menu from a right-click, or from a press held for half a second. The click after a long press is swallowed. */
export function useThreadMenu() {
  const [at, setAt] = useState<MenuAt>();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const held = useRef(false);
  const handlers = (thread: ThreadSummary) => ({
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      // From the keyboard (Shift+F10, the Menu key) there is no pointer: open under the row.
      const r = e.clientX === 0 && e.clientY === 0 ? e.currentTarget.getBoundingClientRect() : null;
      setAt({ x: r ? r.left + 24 : e.clientX, y: r ? r.bottom : e.clientY, thread });
    },
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType === "mouse") return;
      held.current = false;
      clearTimeout(timer.current);
      const { clientX: x, clientY: y } = e;
      timer.current = setTimeout(() => { held.current = true; setAt({ x, y, thread }); }, 500);
    },
    onPointerUp: () => clearTimeout(timer.current),
    onPointerMove: () => clearTimeout(timer.current),
    onPointerCancel: () => clearTimeout(timer.current),
    onClick: (e: React.MouseEvent) => { if (held.current) { e.preventDefault(); held.current = false; } },
  });
  return { at, close: () => setAt(undefined), handlers };
}

function Item({ label, kbd, danger, sub, submenu, expanded, title, onClick }: {
  label: ReactNode; title?: string; kbd?: string; danger?: boolean; sub?: boolean;
  /** The flyout this item opens on a device that can hover (docs/ux.md §3). */ submenu?: string; expanded?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" role="menuitem" className={`${danger ? "danger" : ""}${sub ? " has-sub" : ""}`} title={title} data-key={kbd} data-submenu={submenu} aria-expanded={submenu ? !!expanded : undefined} onClick={onClick}>
      <span>{label}</span>{kbd && <kbd>{kbd}</kbd>}
    </button>
  );
}

export function ThreadMenu({ at, userId, route, groups, onGroups, onChange, onToast, onOpenBeside, onGone, onClose }: {
  at: MenuAt; userId: string; route?: Route; groups: ThreadGroup[];
  /** The groups changed (one was made). */
  onGroups: () => void;
  /** The thread changed; the list reloads. */
  onChange: () => void;
  /** What Pin and Unpin did, for the shell's toast. */
  onToast: (text: string) => void;
  /** Open a child thread in the panel beside the open one; only the sidebar passes it, from 1180 px up with a thread open. */
  onOpenBeside?: (t: ThreadSummary) => void;
  /** The thread was deleted. Without it, deleting the open thread (per `route`) goes home. */
  onGone?: () => void;
  onClose: () => void;
}) {
  const t = at.thread;
  const base = threadPath(userId, t.pool, t.id);
  const ref = useRef<HTMLDivElement>(null);
  const [sub, setSub] = useState<"" | "group" | "rename" | "newgroup" | "delete" | "project" | "continue" | "share" | "move" | "detach" | "export">("");
  const [exporting, setExporting] = useState<"" | "markdown" | "lyrica">("");
  const [draft, setDraft] = useState(t.title ?? "");
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState<ThreadDeleting>();
  const [people, setPeople] = useState<Person[]>();
  const [recipient, setRecipient] = useState<Person>();
  const [projects, setProjects] = useState<ThreadSummary[]>([]);
  const [moving, setMoving] = useState<{ project: ThreadSummary; settings: ThreadSettings; chosen: FoldRow[] }>();
  const eligible = !t.child && !t.parent && !t.project && !t.subagent;
  useEffect(() => {
    if (!eligible) return;
    let active = true;
    void (async () => {
      const source = await get<ThreadSettings>(`${base}/settings`);
      const all = await get<ThreadSummary[]>(`${u(userId, "threads")}?all=1`);
      const candidates = all.filter(p => p.project && !p.hidden && p.pool === t.pool)
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
      // Pinned projects, then the ten most recent; settings are read only to keep a local-only thread to local-only projects.
      const shown = [...candidates.filter(p => p.pinned), ...candidates.filter(p => !p.pinned).slice(0, 10)];
      if (!source.localOnly) { if (active) setProjects(shown); return; }
      const loaded = await Promise.allSettled(shown.map(async thread => ({ thread, localOnly: (await get<ThreadSettings>(threadPath(userId, thread.pool, thread.id, "settings"))).localOnly })));
      if (active) setProjects(loaded.flatMap(r => r.status === "fulfilled" && r.value.localOnly ? [r.value.thread] : []));
    })().catch((e: Error) => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [base, eligible, userId, t.pool]);
  const chooseProject = async (p: ThreadSummary) => {
    try {
      const [settings, projectSettings, all] = await Promise.all([
        get<ThreadSettings>(`${base}/settings`),
        get<ThreadSettings>(threadPath(userId, t.pool, p.id, "settings")),
        get<ThreadSummary[]>(`${u(userId, "threads")}?all=1`),
      ]);
      setMoving({ project: p, settings: projectSettings, chosen: [{ thread: all.find(row => row.id === t.id && row.pool === t.pool) ?? t, settings, index: 0 }] });
    } catch (e) { setError((e as Error).message); }
  };
  const canHover = useCanHover();
  // On a device that can hover these submenus open beside their item instead of replacing the menu (docs/ux.md §3).
  const fly = canHover && (sub === "share" || sub === "group" || sub === "move" || sub === "export") ? sub : "";
  const hover = useFlyout(sub, setSub, canHover && (sub === "" || !!fly));
  const children = t.children.length;
  // The other users on this server, read when Share with opens.
  useEffect(() => {
    if (sub !== "share" || people) return;
    get<Person[]>(u(userId, "people")).then(setPeople, (e: Error) => setError(e.message));
  }, [sub, people, userId]);

  // Keep the menu on screen.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Measured at the left edge, since a fixed box near the right one narrows to fit.
    el.style.left = "0px";
    const r = el.getBoundingClientRect();
    el.style.left = `${Math.max(8, Math.min(at.end ? at.x - r.width : at.x, innerWidth - r.width - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(at.y, innerHeight - r.height - 8))}px`;
  }, [at, sub, groups.length, projects.length, error]);
  // Escape closes the topmost thing; a click elsewhere closes the menu; letters pick items.
  useEffect(() => {
    if (sub === "delete" || sub === "project" || sub === "continue" || sub === "detach" || recipient || moving || exporting) return;
    // Closing a flyout from the keyboard puts focus back on its item.
    const back = () => { const open = fly; setSub(""); if (open) requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>(`[data-submenu="${sub}"]`)?.focus()); };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); if (sub) back(); else onClose(); return; }
      if (e.target instanceof HTMLInputElement || e.metaKey || e.ctrlKey || e.altKey) return;
      // → opens the item's flyout, ← closes one level.
      const focus = document.activeElement as HTMLElement | null;
      if (e.key === "ArrowRight" && focus?.dataset.submenu) {
        e.preventDefault(); setSub(focus.dataset.submenu as typeof sub);
        requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>(".flyout button")?.focus());
        return;
      }
      if (e.key === "ArrowLeft" && sub) { e.preventDefault(); back(); return; }
      // Letters and arrows act inside the open flyout when focus is there, else in the menu itself.
      const scope = (focus?.closest(".flyout") as HTMLElement | null) ?? ref.current;
      if (menuArrows(e, scope)) return;
      const btn = scope?.querySelector<HTMLButtonElement>(`button[data-key="${e.key.toUpperCase()}"]`);
      if (!btn) return;
      e.preventDefault(); btn.click();
      // A letter that opens a flyout moves into it, so the next letter picks there (X then M is Markdown, not Move to group).
      // Two frames: the flyout is hidden until it has placed itself in the first.
      if (btn.dataset.submenu) requestAnimationFrame(() => requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>(".flyout button")?.focus()));
    };
    const down = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    addEventListener("keydown", key);
    addEventListener("pointerdown", down);
    return () => { removeEventListener("keydown", key); removeEventListener("pointerdown", down); };
  }, [sub, recipient, moving, exporting, onClose]);
  useEffect(() => { if (!sub) ref.current?.querySelector("button")?.focus(); }, [sub]);

  const act = (fn: () => Promise<unknown>, said?: string) => fn().then(() => { onChange(); if (said) onToast(said); onClose(); }, (e: Error) => setError(e.message));
  const change = (c: { title?: string; hidden?: boolean; group?: string | null; unread?: boolean; project?: true }) => act(() => patch(base, c));
  const inProject = t.state !== undefined;
  const forget = (withChildren: boolean, keepMemories: boolean) => {
    setDeleting({ step: "stopping", threads: 0 });
    setError("");
    return act(async () => {
      await del(base, { children: withChildren, keepMemories });
      // The open thread is gone: leave it.
      if (onGone) onGone();
      else if (route?.page === "thread" && route.threadId === t.id) go({ page: "home", userId });
    }).finally(() => setDeleting(undefined));
  };
  // While the delete runs, how far it has got (docs/ux.md, "Deleting a thread").
  useEffect(() => {
    if (!deleting) return;
    const timer = setInterval(() => { void get<ThreadDeleting>(`${base}/deleting`).then(setDeleting, () => {}); }, DELETE_POLL_MS);
    return () => clearInterval(timer);
  }, [base, !!deleting]);

  if (moving) {
    const projectBase = threadPath(userId, t.pool, moving.project.id);
    return <FoldConfirm move chosen={moving.chosen} tree={moving.chosen.map(r => r.thread)} settings={moving.settings} base={projectBase} projectName={moving.project.title || "the project"}
      onFold={r => post(`${projectBase}/fold`, { threadId: r.thread.id })} onCancel={onClose}
      onDone={() => { onChange(); go({ page: "project", userId, pool: t.pool, threadId: moving.project.id }); onClose(); }} />;
  }
  // docs/ux.md §6, "Exporting a thread or project". Markdown shows nothing unless it has to ask first.
  if (exporting === "lyrica") return <ExportDialog userId={userId} thread={t} onClose={onClose} />;
  if (exporting === "markdown") return <MarkdownExport userId={userId} thread={t} onError={onToast} onClose={onClose} />;
  if (recipient) {
    // DESIGN.md, "Share with": a copy as it is now; the sender's later messages and memory never go; a private thread asks first.
    const name = t.title || "this thread";
    return (
      <ConfirmDialog title={`Send a copy to ${recipient.displayName}?`} confirm="Send a copy" onCancel={() => setRecipient(undefined)}
        onConfirm={() => act(() => post(`${base}/share`, { to: recipient.id }))}
        sentence={`${recipient.displayName} gets “${name}” as it is now, to add to their General or Private threads or decline; later messages and memories don't go with it${t.pool === "private" ? ", and this thread is private." : "."}`} />
    );
  }
  if (sub === "project") {
    return (
      <ConfirmDialog title="Make this a project?" confirm="Make project" onCancel={onClose} onConfirm={() => change({ project: true })}
<<<<<<< HEAD
        sentence={`This thread becomes the project chat, and threads ${agentName()} starts from it become the project's threads. There is no way back.`} />
=======
        sentence={`This thread becomes the project chat, and threads started from it become the project's threads. There is no way back.`} />
>>>>>>> origin/main
    );
  }
  if (sub === "detach") {
    // A refusal (say, the thread is working) shows in the menu.
    return (
      <ConfirmDialog title={`Detach ${t.title || "this thread"}?`} confirm="Detach" onCancel={onClose}
        onConfirm={() => post(`${base}/detach`).then(() => { onChange(); onToast("Now a thread of its own"); onClose(); }, (e: Error) => { setError(e.message); setSub(""); })}
        sentence="It becomes a thread of its own. Its messages stay, but it and the thread it came from can no longer message each other. There is no way back." />
    );
  }
  if (sub === "continue") {
    return (
      <ConfirmDialog title={`Start a project from ${t.title || "this thread"}?`} confirm="Continue as project" onCancel={onClose}
        onConfirm={() => act(async () => { const project = await post<ThreadSummary>(`${base}/continue-as-project`); go({ page: "project", userId, pool: t.pool, threadId: project.id }); })}
        sentence="Its child threads move into the new project and can't be taken back out." />
    );
  }
  if (sub === "delete") {
    return (
      <ConfirmDialog title="Delete this thread?" danger confirm="Delete" onCancel={onClose} onConfirm={([keep, kids]) => void forget(!!kids, !!keep)}
        error={error} working={deleting && { title: `Deleting ${t.title || "this thread"}`, body: <DeleteProgress now={deleting} /> }}
        sentence={([keep]) => keep
<<<<<<< HEAD
          ? `Its messages are deleted. What ${agentName()} learned from it stays in memory. This can't be undone.`
          : `Its messages are deleted, and so is what ${agentName()} learned only from it. This can't be undone.`}
=======
          ? `Its messages are deleted. Memories learned from it stay. This can't be undone.`
          : `Its messages are deleted, and so are memories learned only from it. This can't be undone.`}
>>>>>>> origin/main
        options={[{ label: "Keep memories", ticked: false }, ...(children > 0 ? [{ label: `Also delete its ${children === 1 ? "child thread" : `${children} child threads`}`, ticked: true }] : [])]} />
    );
  }
  // The submenu contents, shared by the in-place replacement and the flyout.
  const shareItems = (
    <>
      {people?.map((p) => <Item key={p.id} label={<>{p.displayName}{p.linked && <span className="cap"> your persona</span>}</>} onClick={() => setRecipient(p)} />)}
      {people && !people.length && <span className="empty">No one else on this server.</span>}
    </>
  );
  const exportItems = (
    <>
      <Item label="Markdown" kbd="M" title="The conversation alone, to read anywhere." onClick={() => setExporting("markdown")} />
      <Item label="Lyrica file…" kbd="L" title="Everything, to import again here or on another server." onClick={() => setExporting("lyrica")} />
    </>
  );
  const groupItems = (
    <>
      {groups.map((g) => <Item key={g.id} label={<>{t.group === g.id ? "✓ " : ""}{g.name}</>} onClick={() => change({ group: t.group === g.id ? null : g.id })} />)}
      {t.group && <Item label="Not in a group" onClick={() => change({ group: null })} />}
      {groups.length > 0 && <div className="sep" role="separator" />}
      <Item label="New group…" kbd="N" onClick={() => { setDraft(""); setSub("newgroup"); }} />
    </>
  );
  const projectItems = <>{projects.map(p => <Item key={p.id} label={p.title || "New project"} onClick={() => void chooseProject(p)} />)}</>;
  let body: ReactNode;
  if (!fly && sub === "share") {
    body = (<><button type="button" className="back" onClick={() => setSub("")}>‹ Share with</button>{shareItems}</>);
  } else if (!fly && sub === "export") {
    body = (<><button type="button" className="back" onClick={() => setSub("")}>‹ Export</button>{exportItems}</>);
  } else if (!fly && sub === "group") {
    body = (<><button type="button" className="back" onClick={() => setSub("")}>‹ Move to group</button>{groupItems}</>);
  } else if (!fly && sub === "move") {
    body = (<><button type="button" className="back" onClick={() => setSub("")}>‹ Move to project</button>{projectItems}</>);
  } else if (sub === "rename" || sub === "newgroup") {
    const rename = sub === "rename";
    body = (
      <form onSubmit={(e) => {
        e.preventDefault();
        const name = draft.trim();
        if (!name) return;
        if (rename) void change({ title: name });
        else void act(async () => { const g = await post<ThreadGroup>(u(userId, "thread-groups"), { name }); onGroups(); await patch(base, { group: g.id }); });
      }}>
        <input autoFocus aria-label={rename ? "Title" : "Group name"} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setSub(rename ? "" : "group"); } }} />
        <button type="submit" className="primary sm" disabled={!draft.trim()}>{rename ? "Rename" : "Add"}</button>
      </form>
    );
  } else {
    body = (
      <>
        <span className="eyebrow">{t.title || (t.project ? "New project" : "New thread")}</span>
        {t.child && onOpenBeside && <Item label="Open beside" kbd="B" onClick={() => { onOpenBeside(t); onClose(); }} />}
        <Item label={t.unread ? "Mark as read" : "Mark as unread"} kbd="U" onClick={() => change({ unread: !t.unread })} />
        <Item label="Rename…" kbd="R" onClick={() => { setDraft(t.title ?? ""); setSub("rename"); }} />
        {!t.project && !t.subagent && <Item label="Share with" kbd="S" sub submenu="share" expanded={sub === "share"} onClick={() => setSub("share")} />}
        {!t.subagent && <Item label="Export" kbd="X" sub submenu="export" expanded={sub === "export"} onClick={() => setSub("export")} />}
        <Item label="Move to group" kbd="M" sub submenu="group" expanded={sub === "group"} onClick={() => setSub("group")} />
        {!t.child && !t.parent && <Item label={t.pinned ? "Unpin" : "Pin"} kbd="P" onClick={() => act(() => (t.pinned ? del(`${base}/pin`) : put(`${base}/pin`, {})), t.pinned ? "Unpinned" : "Pinned to the top")} />}
        {!t.child && !t.parent && !t.project && <Item label="Make project…" title="Turns this thread into a project." kbd="K" onClick={() => setSub("project")} />}
        {!t.child && !t.parent && !t.project && !t.subagent && <Item label="Continue as project" kbd="C" title="Starts a new project from this thread; the thread stays." onClick={() => setSub("continue")} />}
        {eligible && projects.length > 0 && <Item label="Move to project" kbd="J" sub submenu="move" expanded={sub === "move"} title="Moves this thread and its child threads into a project." onClick={() => setSub("move")} />}
        {t.parent && !t.subagent && !inProject && <Item label="Detach…" kbd="T" title="Makes it a thread of its own, apart from the thread it came from." onClick={() => setSub("detach")} />}
        {inProject && <Item label={t.state === "resolved" ? "Reopen" : "Resolve"} kbd="E" onClick={() => act(() => post(`${base}/${t.state === "resolved" ? "reopen" : "resolve"}`))} />}
        <div className="sep" role="separator" />
        <Item label={t.hidden ? "Unhide" : "Hide"} kbd="H" onClick={() => change({ hidden: !t.hidden })} />
        <Item label="Delete…" kbd="D" danger onClick={() => setSub("delete")} />
      </>
    );
  }
  // Outside the sidebar's scrolling and sliding layer, including the nested flyout.
  return createPortal(
    <div ref={ref} className="ctx-menu" role="menu" aria-label={`${t.title || "New thread"} menu`} style={{ left: at.x, top: at.y }} {...hover}>
      {body}
      <ErrorText error={error} />
      {fly && <Flyout parentRef={ref} anchor={fly}>{sub === "share" ? shareItems : sub === "export" ? exportItems : sub === "move" ? projectItems : groupItems}</Flyout>}
    </div>, document.body
  );
}

/** How often the delete dialog asks how far a delete has got. */
const DELETE_POLL_MS = 700;

const DELETE_STEPS: [ThreadDeleting["step"], string][] = [["stopping", "Stopping its work"], ["messages", "Deleting messages and memories"], ["files", "Removing files"]];

/** A thread's delete as it runs: its three steps, the current one with the spinner, and how many threads it takes. */
function DeleteProgress({ now }: { now: ThreadDeleting }) {
  const at = DELETE_STEPS.findIndex(([s]) => s === now.step);
  return (
    <>
      <ol className="delete-steps" aria-live="polite">
        {DELETE_STEPS.map(([s, words], i) => (
          <li key={s} className={i < at ? "done" : i === at ? "now" : "next"} aria-current={i === at ? "step" : undefined}>
            {i === at ? <span className="spinner" role="status" aria-label="Working" /> : <span className="step-mark" aria-hidden="true">{i < at && <Icon name="check" />}</span>}
            {words}
          </li>
        ))}
      </ol>
      {now.threads > 1 && <p className="delete-count"><span className="num">{now.threads}</span> threads</p>}
    </>
  );
}
