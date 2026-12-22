// Notifications (DESIGN.md "Where things are"; docs/ux.md §6): one list over
// everything waiting for the user, from GET …/notifications. The sidebar link
// carries the count of decisions; the welcome page shows the first few; the
// Notifications page has the whole list with filters, sorting, paging and the
// actions on each row.
import { useMemo, useState } from "react";
import { get, request, threadPath, u, type Notification, type NotificationAction, type NotificationPage, type NotificationType, type Pool, type ThreadSummary } from "./api.ts";
import { Icon } from "./icons.tsx";
import { firstWords } from "./memory.ts";
import { QuestionCard, loadQuestionCard } from "./Question.tsx";
import type { QuestionCardData } from "./api.ts";
import { go, href } from "./route.ts";
import { PageHead, type ShellContext } from "./Shell.tsx";
import { ClampedText, ErrorText, shortTime, useAction, useLoad, wakeTime } from "./ui.tsx";

const TYPES: Record<NotificationType, { glyph: string; label: string }> = {
  question: { glyph: "?", label: "Question" },
  permission: { glyph: "?", label: "Approval" },
  share: { glyph: "⇄", label: "Shared with you" },
  update: { glyph: "↻", label: "Thread update" },
  approval: { glyph: "✓", label: "Persona change" },
  suggestion: { glyph: "✎", label: "Persona suggestion" },
  sleep: { glyph: "☾", label: "From sleep" },
  rollback: { glyph: "↶", label: "Update rolled back" },
  limit: { glyph: "⏸", label: "Plan limit" },
};
const PAGE = 20;
type Sort = "newest" | "oldest" | "type" | "scope";

/** How many decisions wait: the sidebar's count. */
export function useWaiting(userId: string) {
  const page = useLoad(() => get<NotificationPage>(`${u(userId, "notifications")}?limit=0`), [userId]);
  return { waiting: page.data?.waiting ?? 0, reload: page.reload };
}

/**
 * Runs the actions of one row or several; an `opens` action answers with the thread to go to. One that fails stops none
 * of the others: the first failure's reason shows once all have run. `done` is told the index of each that succeeded.
 */
function useAct(ctx: ShellContext, reload: () => void) {
  const [run, busy, error] = useAction();
  const act = (actions: NotificationAction[], done?: (i: number) => void) => run(async () => {
    let opened: ThreadSummary | undefined;
    const failed: unknown[] = [];
    for (const [i, a] of actions.entries()) {
      try {
        const r = await request<unknown>(a.method, a.path, a.body ?? {});
        if (a.opens && r && typeof r === "object" && "id" in r) opened = r as ThreadSummary;
        done?.(i);
      } catch (e) { failed.push(e); }
    }
    reload();
    ctx.refreshNotifications();
    ctx.refreshThreads();
    // A From sleep row is the same item as on the From sleep card and the Sleep page.
    ctx.sleep.reload();
    if (failed.length) throw failed[0];
    if (opened) { go({ page: "thread", userId: ctx.user.id, pool: opened.pool, threadId: opened.id }); }
  });
  return [act, busy, error] as const;
}

/** A detail that opens with a number ("3 entries, …") shows the number in mono (docs/ux.md §2). */
function numFirst(text: string) {
  const m = /^(\d[\d,.]*)(\s.*)$/s.exec(text);
  return m ? <><span className="num">{m[1]}</span>{m[2]}</> : text;
}

/** Where a row leads: a button among a row's actions, or on a question a link closing its facts line (docs/ux.md §6). */
function Where({ n, userId, link }: { n: Notification; userId: string; link?: boolean }) {
  const cls = link ? undefined : "sm btn";
  if (n.thread) return <a className={cls} href={href({ page: "thread", userId, pool: n.thread.pool, threadId: n.thread.id })}>Open thread</a>;
  if (n.section) {
    const [page, section] = n.section.split("/") as ["settings" | "admin", string];
    return <a className={cls} href={href({ page, userId, section })}>Open</a>;
  }
  return null;
}

/** The open card in a question row, under its facts (§6). */
export function RowCard({ card, error, base, onChange }: { card?: QuestionCardData; error?: string; base: string; onChange: () => void }) {
  return <div className="ncard"><ErrorText error={error ?? ""} />{card && <QuestionCard {...card} base={base} onChange={onChange} />}</div>;
}

function Row({ n, ctx, picked, onPick, act, busy, reload }: {
  n: Notification; ctx: ShellContext; picked?: boolean; onPick?: (v: boolean) => void; act: (a: NotificationAction[]) => Promise<boolean>; busy: boolean; reload: () => void;
}) {
  const t = TYPES[n.type];
  const [open, setOpen] = useState(false);
  const question = n.type === "question";
  // A card whose Run needs what the person types opens in place from its row: the real card, from its route, so the
  // row never answers it and Done keeps only its own meaning (§6).
  const runCard = question && !!n.run && !!n.thread;
  const [openCard, setOpenCard] = useState(false);
  const shown = useLoad(async () => (openCard && n.thread ? loadQuestionCard(threadPath(ctx.user.id, n.thread.pool, n.thread.id)) : undefined),
    [openCard, n.id, ctx.changed]);
  return (
    <li className={`nrow${onPick ? "" : " nopick"}${question ? " nquestion" : ""}${n.type === "sleep" ? " nsleep" : ""}`}>
      {/* The name holds the title's first words, not its whole text: a From sleep row's title is
          its whole item (#591), so the full title made the checkbox announce all of it. */}
      {onPick && <input type="checkbox" className="npick" checked={!!picked} onChange={(e) => onPick(e.target.checked)} aria-label={`Select ${firstWords(n.title, 80)}`} />}
      <span className="ico" aria-hidden="true">{n.type === "question" ? <Icon name="bell" /> : t.glyph}</span>
      <div className="main-col">
        {/* A long From sleep row reads itself here rather than sending the person to Start a chat (§6). */}
        {n.type === "sleep" ? <ClampedText className="name" text={n.title} /> : <span className="name">{n.title}</span>}
        {n.detail && <span className="meta">{numFirst(n.detail)}</span>}
        {n.until && <span className="meta">Carries on when it resets at <span className="num">{wakeTime(n.until)}</span>.</span>}
        {n.threads && <>
          <button type="button" className="link nthreads-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            <span className="caret" aria-hidden="true">{open ? "▾" : "▸"}</span> Waiting threads
          </button>
          {open && <ul className="nthreads">{n.threads.map((x) => <li key={`${x.pool}/${x.id}`}><a href={href({ page: "thread", userId: ctx.user.id, pool: x.pool, threadId: x.id })}>{x.title}</a></li>)}</ul>}
        </>}
        <span className="nkind">{t.label} · <span className={`k${n.scope === "private" ? " private" : ""}`}>{n.scope}</span> · <span className="when">{shortTime(n.at)}</span>{question && (n.thread || n.section) && <> · <Where n={n} userId={ctx.user.id} link /></>}</span>
      </div>
      {runCard && openCard && <RowCard card={shown.data} error={shown.error} base={threadPath(ctx.user.id, n.thread!.pool, n.thread!.id)}
        onChange={() => { shown.reload(); reload(); ctx.refreshNotifications(); }} />}
      <div className="actions">
        {!question && <Where n={n} userId={ctx.user.id} />}
        {/* A Run that needs what the person types opens the card in place; its answers wait on the card. */}
        {runCard ? <button type="button" className="sm" aria-expanded={openCard} title={`Asks for: ${n.run}`} onClick={() => setOpenCard(!openCard)}>{openCard ? "Hide card" : "Show card"}</button>
          : n.actions.map((a, i) => <button key={a.label} type="button" className={`sm${question && i === 0 ? " primary" : ""}${a.danger ? " danger" : ""}`} disabled={busy} title={a.title ?? (question && i === 0 ? "Recommended" : undefined)} onClick={() => act([a])}>{a.label}</button>)}
      </div>
    </li>
  );
}

/** The welcome page's card: the first few decisions, and the way to all of them. */
export function NotificationsCard({ ctx }: { ctx: ShellContext }) {
  const userId = ctx.user.id;
  const page = useLoad(() => get<NotificationPage>(`${u(userId, "notifications")}?type=decision&limit=4`), [userId, ctx.changed]);
  const [act, busy, error] = useAct(ctx, page.reload);
  return (
    <section className="card" aria-labelledby="h-notifications">
      <div className="section-head"><h2 id="h-notifications">Notifications</h2>{page.data && <a href={href({ page: "notifications", userId })}>All {page.data.waiting}</a>}</div>
      <ErrorText error={page.error || error} />
      {page.data && (page.data.items.length ? <ul className="list">{page.data.items.map((n) => <Row key={n.id} n={n} ctx={ctx} act={act} busy={busy} reload={page.reload} />)}</ul>
        : <p className="empty">Nothing waiting.</p>)}
    </section>
  );
}

/** Questions never share a decision, even when their option labels happen to match. */
export function sharedActions(selected: Notification[]): NotificationAction[] {
  return selected.length && !selected.some(n => n.type === "question")
    ? selected[0]!.actions.filter(a => selected.every(n => n.actions.some(x => x.label === a.label))) : [];
}

/** The Notifications page: the whole list. */
export function NotificationsPage({ ctx }: { ctx: ShellContext }) {
  const userId = ctx.user.id;
  const [type, setType] = useState<"all" | "decision" | NotificationType>("all");
  const [scope, setScope] = useState<"all" | Pool>("all");
  const [sort, setSort] = useState<Sort>("newest");
  const [limit, setLimit] = useState(PAGE);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const query = `${u(userId, "notifications")}?${new URLSearchParams({ ...(type !== "all" ? { type } : {}), ...(scope !== "all" ? { scope } : {}), sort, limit: String(limit) })}`;
  const page = useLoad(() => get<NotificationPage>(query), [query, ctx.changed]);
  const [act, busy, error] = useAct(ctx, page.reload);
  const items = page.data?.items ?? [];
  const total = page.data?.total ?? 0;
  const sel = useMemo(() => items.filter((n) => picked.has(n.id)), [items, picked]);
  // Bulk: the actions every selected row has, each with the count; none when they share none.
  const shared = sharedActions(sel);
  const pick = (id: string, on: boolean) => setPicked((s) => { const next = new Set(s); if (on) next.add(id); else next.delete(id); return next; });
  // A row whose action failed stays selected.
  const bulk = (label: string) => act(sel.map((n) => n.actions.find((x) => x.label === label)!), (i) => pick(sel[i]!.id, false));
  const chips: [typeof type, string][] = [["all", `All ${page.data?.all ?? ""}`.trim()], ["decision", "Needs a decision"], ...(page.data?.types ?? []).map((t): [NotificationType, string] => [t, TYPES[t].label])];
  const groups = sort === "type" || sort === "scope"
    ? [...new Map(items.map((n) => [sort === "type" ? TYPES[n.type].label : n.scope, items.filter((x) => (sort === "type" ? TYPES[x.type].label : x.scope) === (sort === "type" ? TYPES[n.type].label : n.scope))])).entries()]
    : null;
  const row = (n: Notification) => <Row key={n.id} n={n} ctx={ctx} picked={picked.has(n.id)} onPick={(v) => pick(n.id, v)} act={act} busy={busy} reload={page.reload} />;
  return (
    <main className="main">
      <PageHead ctx={ctx} title="Notifications" />
      <div className="scroll">
        <section className="card notifications" aria-label="Notifications">
          <div className="ntop seg-row" role="group" aria-label="Show">
            {chips.map(([k, label]) => <button key={k} type="button" className="chip" aria-pressed={type === k} onClick={() => { setType(k); setLimit(PAGE); }}>{label}</button>)}
          </div>
          <div className="ntop">
            <label className="cap">Sort <select value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
              <option value="newest">Newest first</option><option value="oldest">Oldest first</option><option value="type">By type</option><option value="scope">By pool</option>
            </select></label>
            <label className="cap">Where <select value={scope} onChange={(e) => { setScope(e.target.value as "all" | Pool); setLimit(PAGE); }}>
              <option value="all">Everywhere</option><option value="general">General</option><option value="private">Private</option>
            </select></label>
            <span className="spacer" />
            {page.data && <span className="cap"><span className="num">{total}</span> {total === 1 ? "item" : "items"}{total > items.length ? <>, <span className="num">{items.length}</span> shown</> : ""}</span>}
          </div>
          <div className="bulk" role="toolbar" aria-label="Selected">
            <label className="check"><input type="checkbox" checked={items.length > 0 && items.every((n) => picked.has(n.id))} onChange={(e) => setPicked(e.target.checked ? new Set(items.map((n) => n.id)) : new Set())} /> Select all{total > items.length ? ` ${items.length} shown` : ""}</label>
            <span className="meta">{sel.length ? `${sel.length} selected` : ""}</span>
            <span className="spacer" />
            {shared.map((a, i) => (
              <button key={a.label} type="button" className={`sm${i === 0 && !a.danger ? " primary" : ""}${a.danger ? " danger" : ""}`} disabled={busy}
                onClick={() => bulk(a.label)}>{a.label} <span className="num">{sel.length}</span></button>
            ))}
          </div>
          <ErrorText error={page.error || error} />
          {page.data && !items.length && <p className="empty">Nothing waiting.{type !== "all" || scope !== "all" ? " Try a wider filter." : ""}</p>}
          {items.length > 0 && (groups
            ? groups.map(([label, list]) => <div key={label} className="ngroup"><div className="eyebrow">{label} · {list.length}</div><ul className="list">{list.map(row)}</ul></div>)
            : <ul className="list">{items.map(row)}</ul>)}
          {total > items.length && <div className="more-row"><button type="button" onClick={() => setLimit(limit + PAGE)}>Show {Math.min(PAGE, total - items.length)} more of {total - items.length}</button></div>}
        </section>
      </div>
    </main>
  );
}
