// CI wakes (DESIGN.md, "CI wakes"): the poller. The relay's record
// (Workspace.onPullCreate) stores a watch in the thread's pool; lyricad's tick
// polls each unlocked user's watches through their account's forge API, turns
// the pages into one snapshot with the pure forge modules, decides, and hands
// the note to the wake-up path (principles 6 and 7). It stays inside rate
// limits: one request at a time per token, Retry-After and x-ratelimit-reset
// honoured, and ten-minute polling once a token is low or a repository is
// webhooked. Nothing here logs a body.

import {
  decideWatch, forgejoPullRequest, githubPullRequest,
  type ForgeKind, type ForgePollResult, type ForgePullRequest, type ForgeWakeNote, type ForgeWatchState,
  type Memory, type Pool, type PoolStore, type Watch, type Workspace,
} from "@lyrica/core";
import type { Wakeups } from "./wakeups.ts";
import type { OpenPull } from "./api.ts";

export interface ForgeWatchOptions {
  memory: Memory;
  workspace: Workspace;
  wakeups: Wakeups;
  /** Failure names only, never a body or a note. */
  log: (line: string) => void;
  /** A thread's open pull request as the watcher sees it changed (its checks, head or draft, or it closed), so open views reload it. */
  changed?: (userId: string, pool: Pool, threadId: string) => void;
}

/** One account as the poller sees it: its stored config, read fresh each poll. */
interface Account {
  /** The account config name, the rate and cache key. */
  name: string;
  kind: ForgeKind;
  host: string;
  /** The forge login, for decideWatch's own-account exclusion. */
  account: string;
  token: string;
}

interface Rate { waitUntil: number; remaining?: number; limit?: number; resetAt?: number }
interface Cached { etag: string; body: unknown; next?: string }

const POLL_MS = 2 * 60_000;
const EASY_MS = 10 * 60_000;
const WEBHOOK_WINDOW_MS = 24 * 60 * 60_000;
const MAX_WATCHES = 10;
const MAX_BACKOFF_MS = 24 * 60 * 60_000;
const PAGE = 100;

/** GitHub's next page, from a Link header, as a path under the API's base URL; undefined on the last page. */
function nextLink(link: string | null, base: string): string | undefined {
  if (!link) return undefined;
  const m = /<([^>]+)>\s*;\s*rel="next"/.exec(link);
  if (!m) return undefined;
  const u = new URL(m[1]!);
  // GitHub Enterprise's API is under /api/v3, which its links name and every request adds again.
  const prefix = new URL(base).pathname.replace(/\/$/, "");
  return `${u.pathname.startsWith(`${prefix}/`) ? u.pathname.slice(prefix.length) : u.pathname}${u.search}`;
}

/** GitHub also refuses with 403 when a rate limit is reached: a secondary limit says so only in Retry-After or its message. */
function rateLimited(res: Response, body: unknown): boolean {
  if (res.status !== 403) return res.status === 429;
  const message = (body as { message?: unknown } | null | undefined)?.message;
  return res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0" || (typeof message === "string" && /rate limit/i.test(message));
}

/** How long a 429 (or exhausted rate limit) asks to wait before the next request. */
function retryAfterMs(res: Response): number {
  const retry = res.headers.get("retry-after");
  if (retry !== null) {
    const seconds = Number(retry);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_BACKOFF_MS);
    const at = Date.parse(retry);
    if (Number.isFinite(at)) return Math.min(Math.max(0, at - Date.now()), MAX_BACKOFF_MS);
  }
  // A secondary limit answers with requests left, and the reset is then the hourly limit's, not its own.
  const reset = Number(res.headers.get("x-ratelimit-reset") ?? NaN);
  if (Number.isFinite(reset) && (res.headers.get("x-ratelimit-remaining") ?? "0") === "0") return Math.min(Math.max(0, reset * 1000 - Date.now()), MAX_BACKOFF_MS);
  return 60_000;
}

/** The head SHA a pull body names, so the checks calls go to the right commit. */
function headOf(body: unknown): string {
  const pull = body as { head?: unknown } | null;
  const head = typeof pull === "object" && pull ? pull.head : undefined;
  const sha = typeof head === "object" && head ? (head as { sha?: unknown }).sha : undefined;
  if (typeof sha !== "string" || sha === "") throw new Error("the pull request has no head sha");
  return sha;
}

/** The pull request's page on its forge, for the changes view's link. */
function pullUrl(a: Account, w: Watch): string {
  return `https://${a.host}/${w.repo}/${a.kind === "github" ? "pull" : "pulls"}/${w.number}`;
}

function kindWord(kind: ForgeWakeNote["reviews"][number]["kind"]): string {
  switch (kind) {
    case "approved": return "approved";
    case "changesRequested": return "requested changes";
    case "commented": return "commented";
    case "reviewComment": return "left review comments";
    case "comment": return "commented";
  }
}

/** The one metadata-only note for a thread, matching the shape the wake-up path expects. */
function renderNote(n: ForgeWakeNote): string {
  const head = n.head ? n.head.slice(0, 7) : "";
  const pr = `PR #${n.number}${head ? ` (${head})` : ""}`;
  if (n.tokenUnreadable) return `${pr}: the account's token can't read the checks, so I've stopped watching.`;
  if (n.ended) return `${pr}: ${n.ended === "merged" ? "merged" : "closed without merging"}, so I've stopped watching.`;
  const parts: string[] = [];
  if (n.ci?.kind === "finished") parts.push(`checks finished — ${n.ci.checks.map((c) => `${c.name}: ${c.result}`).join(", ")}`);
  else if (n.ci?.kind === "noChecks") parts.push("no checks reported 15 minutes after the head commit");
  if (n.reviews.length) parts.push(n.reviews.map((g) => `${g.author} ${kindWord(g.kind)}${g.count > 1 ? ` (${g.count})` : ""}`).join(", "));
  // Principle 6: a red run is the agent's to fix before it calls the work blocked.
  const red = n.ci?.kind === "finished" && n.ci.checks.some((c) => c.result !== "passed");
  return `${pr}: ${parts.join("; ")}.${red ? ` ${CI_RED}` : ""}`;
}

/** Added to a note whose checks didn't all pass. */
export const CI_RED = "Read the failing check's log (on GitHub, gh run view <run> --log-failed). It's yours to fix unless you show otherwise: call it flaky only once a re-run of just the failed jobs (gh run rerun <run> --failed) passes, and not yours only once a base-branch run's log shows the same test failing (a base run that failed on other tests doesn't count). Otherwise fix and push at least once before calling it blocked.";

/** GitHub won't show a page to this token. Never a rate limit, which `api` says as 429. */
class Refused extends Error {
  constructor(readonly status: 401 | 403) { super(`GitHub answered ${status}`); }
}

export class ForgeWatcher {
  /** Unlocked users whose watches are polled. */
  private readonly unlocked = new Set<string>();
  /** When each watch was last polled, by `user/pool/id`. */
  private readonly lastPoll = new Map<string, number>();
  /** When a watch's last poll failed, until one works: it is tried again after POLL_MS. Apart from `lastPoll`, since a failed poll saw nothing (`pending`). */
  private readonly failedAt = new Map<string, number>();
  /** One request at a time per token, and what the last answer asked for. */
  private readonly chain = new Map<string, Promise<unknown>>();
  private readonly rate = new Map<string, Rate>();
  /** GitHub's last ETag, body and next page per path, in memory only, so unchanged pages cost no rate limit. */
  private readonly cache = new Map<string, Cached>();
  /** Threads already told about the eleventh pull request, by `user/pool/thread`. */
  private readonly toldFull = new Set<string>();
  private running = false;
  private readonly codeState = new Map<string, { thread: string; line: string; pull: OpenPull }>();

  codePulls(userId: string, pool: Pool, threadId: string): string[] {
    return [...this.codeState].filter(([key, value]) => key.startsWith(`${userId}/${pool}/`) && value.thread === threadId).map(([, value]) => value.line);
  }

  /** A thread's open pull request on a repository as the last poll saw it, for the changes view; none until a poll. */
  openPull(userId: string, pool: Pool, threadId: string, repo: string): OpenPull | undefined {
    return [...this.codeState].find(([key, value]) => key.startsWith(`${userId}/${pool}/`) && value.thread === threadId && value.pull.repo === repo)?.[1].pull;
  }

  /** Every open pull request of a thread as the last poll saw them, in the order its watches were recorded. */
  openPulls(userId: string, pool: Pool, threadId: string): OpenPull[] {
    return [...this.codeState].filter(([key, value]) => key.startsWith(`${userId}/${pool}/`) && value.thread === threadId).map(([, value]) => value.pull);
  }

  constructor(private readonly o: ForgeWatchOptions) {}

  /**
   * A thread's watched pull requests whose checks it hasn't been told of yet: never polled, a head not reported on,
   * or not polled since `since` (a turn's end, whose push may have moved the head). What its next CI wake answers.
   * `own`: the pool's store, when the caller already has it open (a project's thread list).
   */
  pending(userId: string, pool: Pool, threadId: string, since = 0, own?: PoolStore): Watch[] {
    let watches: Watch[];
    if (own) watches = own.watches(threadId);
    else {
      const view = this.o.memory.openThreadView(userId, pool);
      try { watches = view.own.watches(threadId); } finally { view.close(); }
    }
    // Notified keys are `<head>:<what was told>` (core/src/forge/decide.ts).
    return watches.filter((w) => !w.head || !w.notifiedHeads.some((k) => k.startsWith(`${w.head}:`)) || (this.lastPoll.get(`${userId}/${pool}/${w.id}`) ?? 0) < since);
  }

  load(userId: string): void { this.unlocked.add(userId); }

  /** At Lock: their watches leave memory; the pool keeps them. */
  drop(userId: string): void {
    this.unlocked.delete(userId);
    for (const key of this.codeState.keys()) if (key.startsWith(`${userId}/`)) this.codeState.delete(key);
    for (const k of [...this.lastPoll.keys()]) if (k.startsWith(`${userId}/`)) this.lastPoll.delete(k);
    for (const k of [...this.failedAt.keys()]) if (k.startsWith(`${userId}/`)) this.failedAt.delete(k);
    for (const k of [...this.rate.keys()]) if (k.startsWith(`${userId}/`)) this.rate.delete(k);
    for (const k of [...this.cache.keys()]) if (k.startsWith(`${userId}/`)) this.cache.delete(k);
  }

  /**
   * The relay's record: a run of `threadId` opened a pull request. Store a
   * watch for it in the thread's pool. At most 10 per thread; an eleventh is
   * not watched and the thread is told once.
   */
  record(userId: string, pool: Pool, threadId: string, repo: string, number: number): void {
    const r = this.add(userId, pool, threadId, repo, number);
    if (r.kind !== "full") return;
    const key = `${userId}/${pool}/${r.thread}`;
    if (this.toldFull.has(key)) return;
    this.toldFull.add(key);
    const view = this.o.memory.openThreadView(userId, pool);
    let id: number;
    try {
      id = view.own.addWakeup(r.thread, new Date().toISOString(), `You've opened more than ${MAX_WATCHES} pull requests; #${number} (${repo}) isn't watched.`, new Date().toISOString(), "forge");
    } finally {
      view.close();
    }
    this.o.wakeups.wake(userId, pool, r.thread, id);
  }

  /**
   * The agent's `threads watch`: watch a pull request on one of the thread's repositories that its relay didn't see opened
   * (opened by hand, elsewhere, before its watch existed, or after its watch ended). Returns what the agent is told.
   */
  async watch(userId: string, pool: Pool, threadId: string, repo: string, number: number): Promise<string> {
    const thread = this.ownerOf(userId, pool, threadId);
    const s = this.o.workspace.settings(userId);
    const r = s.effective(thread).repositories.find((x) => x.name.toLowerCase() === repo.toLowerCase());
    if (!r) throw new Error(`${repo} isn't one of this thread's repositories`);
    const a = this.accountFor(userId, { account: r.account } as Watch);
    if (!a) throw new Error(`${repo}'s account isn't a GitHub, Forgejo or Gitea account, so its pull requests can't be watched`);
    if (!(await this.o.workspace.forgeAccountUsable(userId, a.name))) throw new Error(`${repo}'s account can't be reached from here now`);
    // One look first, so a wrong number fails here rather than as an unreadable watch later.
    const pull = await this.api(`${userId}/${a.name}`, a, `/repos/${r.name}/pulls/${number}`);
    if (pull.status === 404) throw new Error(`${r.name} has no pull request #${number} that this account can see`);
    if (pull.status !== 200) throw new Error(`the forge answered ${pull.status || "nothing"}; try again later`);
    const state = (pull.body as { state?: unknown; merged?: unknown } | undefined);
    if (state?.state !== "open") throw new Error(`#${number} is ${state?.merged ? "merged" : "closed"}; only an open pull request is watched`);
    const added = this.add(userId, pool, thread, r.name, number);
    if (added.kind === "already") return `#${number} (${r.name}) is already watched: its CI results and reviews wake this thread.`;
    if (added.kind === "full") throw new Error(`this thread watches ${MAX_WATCHES} pull requests already`);
    if (added.kind === "no") throw new Error(`${r.name}'s pull requests can't be watched`);
    return `Watching #${number} (${r.name}): this thread wakes when its checks finish on a head, and on others' reviews and comments.`;
  }

  /**
   * Whether `threads watch` is offered: the user has a Git account whose pull requests can be watched. It doesn't
   * follow the thread's repositories, so adding or removing one leaves the agent's tools, and a local model's prompt cache,
   * as they were; watch says when a repository isn't the thread's.
   */
  watchable(userId: string, _threadId: string): boolean {
    return this.o.workspace.settings(userId).gitAccounts().some((a) => !!this.accountFor(userId, { account: a.name } as Watch));
  }

  /** The thread a watch belongs to: a subagent's run works for the thread that delegated to it. */
  private ownerOf(userId: string, pool: Pool, threadId: string): string {
    const view = this.o.memory.openThreadView(userId, pool);
    try {
      let t = view.own.getThread(threadId);
      for (let i = 0; t?.subagent && t.parent && i < 10; i++) t = view.own.getThread(t.parent);
      return t?.id ?? threadId;
    } finally {
      view.close();
    }
  }

  private add(userId: string, pool: Pool, threadId: string, repo: string, number: number): { kind: "added" | "already" | "full" | "no"; thread: string } {
    const thread = this.ownerOf(userId, pool, threadId);
    const s = this.o.workspace.settings(userId);
    const r = s.effective(thread).repositories.find((x) => x.name === repo);
    if (!r) return { kind: "no", thread };
    const a = s.gitAccount(r.account);
    if (!a || (a.kind !== "github" && a.kind !== "forgejo" && a.kind !== "gitea")) return { kind: "no", thread }; // "other" isn't watched
    const view = this.o.memory.openThreadView(userId, pool);
    try {
      const own = view.own.watches(thread);
      if (own.some((w) => w.repo === repo && w.number === number)) return { kind: "already", thread };
      if (own.length >= MAX_WATCHES) return { kind: "full", thread };
      view.own.addWatch(thread, { repo, kind: a.kind, host: a.host, account: a.name, number });
      return { kind: "added", thread };
    } finally {
      view.close();
    }
  }

  /** lyricad's tick: polls each unlocked user's due watches. */
  tick(now = new Date()): void {
    if (this.running) return;
    this.running = true;
    void (async () => {
      try {
        for (const userId of [...this.unlocked]) {
          for (const pool of ["general", "private"] as const) await this.pollPool(userId, pool, now);
        }
      } catch (err) {
        this.o.log(`a forge poll round failed: ${(err as Error).name}`);
      } finally {
        this.running = false;
      }
    })();
  }

  /** A signed webhook: nudge that repository's watches at once, and ease them to ten minutes. */
  async webhook(userId: string, accountName: string, repo: string, now = new Date()): Promise<void> {
    const a = this.o.workspace.settings(userId).gitAccount(accountName);
    if (!a || (a.kind !== "forgejo" && a.kind !== "gitea")) return;
    const view = this.o.memory.openThreadView(userId, a.pool);
    const due: Watch[] = [];
    try {
      for (const w of view.own.watches()) {
        if (w.account === accountName && w.repo === repo) {
          due.push(w);
          view.own.markWatchWebhook(w.id, now.toISOString());
        }
      }
    } finally {
      view.close();
    }
    for (const w of due) await this.pollOne(userId, a.pool, w, now, true);
  }

  private async pollPool(userId: string, pool: Pool, now: Date): Promise<void> {
    const view = this.o.memory.openThreadView(userId, pool);
    let watches: Watch[];
    try {
      watches = view.own.watches();
    } catch {
      return; // locked mid-tick
    } finally {
      view.close();
    }
    for (const w of watches) await this.pollOne(userId, pool, w, now);
  }

  private accountFor(userId: string, w: Watch): Account | undefined {
    const a = this.o.workspace.settings(userId).gitAccount(w.account);
    if (!a || (a.kind !== "github" && a.kind !== "forgejo" && a.kind !== "gitea")) return undefined;
    return { name: a.name, kind: a.kind, host: a.host, account: a.account, token: a.token };
  }

  /** A Git account's new name, in every watch that polls through it. */
  renamed(userId: string, from: string, to: string): void {
    for (const pool of ["general", "private"] as const) {
      const view = this.o.memory.openThreadView(userId, pool);
      try { view.own.renameWatchAccount(from, to); } finally { view.close(); }
    }
  }

  /** Whether the thread still has the watch's repository through its account, in its pool: taking either away ends the watch. */
  private stands(userId: string, pool: Pool, w: Watch): boolean {
    const s = this.o.workspace.settings(userId);
    return s.gitAccount(w.account)?.pool === pool && s.effective(w.thread).repositories.some((r) => r.name === w.repo && r.account === w.account);
  }

  private intervalFor(userId: string, w: Watch, nowMs: number): number {
    const rate = this.rate.get(`${userId}/${w.account}`);
    if (rate?.remaining !== undefined && rate.limit !== undefined && rate.limit > 0 && rate.remaining < rate.limit / 5) return EASY_MS;
    if (w.webhookAt && nowMs - Date.parse(w.webhookAt) < WEBHOOK_WINDOW_MS) return EASY_MS;
    return POLL_MS;
  }

  private async pollOne(userId: string, pool: Pool, w: Watch, now: Date, force = false): Promise<void> {
    const id = `${userId}/${pool}/${w.id}`;
    if (!this.stands(userId, pool, w)) {
      const view = this.o.memory.openThreadView(userId, pool);
      try { view.own.removeWatch(w.id); } finally { view.close(); }
      if (this.codeState.delete(id)) this.o.changed?.(userId, pool, w.thread);
      return;
    }
    const last = this.lastPoll.get(id) ?? 0;
    if (!force && (now.getTime() - last < this.intervalFor(userId, w, now.getTime()) || now.getTime() - (this.failedAt.get(id) ?? 0) < POLL_MS)) return;
    const a = this.accountFor(userId, w);
    if (!a) return;
    const key = `${userId}/${a.name}`;
    const rate = this.rate.get(key);
    if (rate && now.getTime() < rate.waitUntil) return;
    if (!(await this.o.workspace.forgeAccountUsable(userId, a.name))) return;
    let poll: ForgePollResult;
    try {
      poll = await this.snapshot(key, a, w);
    } catch (err) {
      // Its own messages name only an HTTP status, never a body; anything else is logged by its name alone.
      const why = /^(GitHub|the pull request|the combined status|the forge) answered \d+$/.test((err as Error).message) ? (err as Error).message : (err as Error).name;
      this.o.log(`a forge poll of ${w.repo}#${w.number} failed: ${why}`); // transient; keep watching
      this.failedAt.set(id, now.getTime());
      return;
    }
    // Taken away during the poll: nothing of it is shown or told, and the next tick ends the watch.
    if (!this.stands(userId, pool, w)) return;
    const before = this.codeState.get(id);
    if (poll.kind === "snapshot" && poll.pull.state === "open") {
      this.codeState.set(id, {
        thread: w.thread, line: `${w.repo} PR #${w.number}: ${poll.pull.checks.map(c => `${c.name}: ${c.result ?? "pending"}`).join(", ") || "no checks reported"}`,
        pull: { repo: w.repo, number: w.number, head: poll.pull.head, ...(poll.pull.headBranch ? { branch: poll.pull.headBranch } : {}), ...(poll.pull.baseSha ? { baseSha: poll.pull.baseSha } : {}), url: pullUrl(a, w), ...(poll.pull.draft ? { draft: true as const } : {}), checks: poll.pull.checks.map((c) => ({ name: c.name, result: c.result })) },
      });
    } else this.codeState.delete(id);
    // The chip in the thread header and on its project card shows what the last poll saw; without this it waited for
    // the thread's next tool call, and stayed on "running" once the agent merged in the same turn the checks finished.
    const after = this.codeState.get(id);
    if (JSON.stringify(before?.pull) !== JSON.stringify(after?.pull)) this.o.changed?.(userId, pool, w.thread);
    const view = this.o.memory.openThreadView(userId, pool);
    let wakeId: number | undefined;
    try {
      // Read again, with no wait before it is saved: a webhook's poll and the tick's, or two webhooks', can run side by side, and the first to finish has told.
      const latest = view.own.watches(w.thread).find((x) => x.id === w.id);
      if (!latest) return;
      const last: ForgeWatchState = { head: latest.head, headSince: latest.headSince, notifiedHeads: latest.notifiedHeads, seenReviews: latest.seenReviews };
      const out = decideWatch({ number: w.number, account: a.account, now: now.toISOString(), last, poll });
      const note = out.note ? renderNote(out.note) : null;
      wakeId = view.own.settleWatch(w.id, out.next, out.stop, note ? { thread: w.thread, dueAt: now.toISOString(), text: note } : null);
    } catch (err) {
      this.o.log(`a forge poll of ${w.repo}#${w.number} couldn't be saved: ${(err as Error).name}`);
      return;
    } finally {
      view.close();
    }
    if (wakeId !== undefined) this.o.wakeups.wake(userId, pool, w.thread, wakeId, now);
    this.lastPoll.set(id, now.getTime());
    this.failedAt.delete(id);
  }

  /** All of one watch's API pages, joined into the shape the pure module wants. */
  private async snapshot(key: string, a: Account, w: Watch): Promise<ForgePollResult> {
    const pull = await this.api(key, a, `/repos/${w.repo}/pulls/${w.number}`);
    if (pull.status === 401 || pull.status === 403 || pull.status === 404) return { kind: "unreadable", status: pull.status };
    if (pull.status !== 200 || pull.body === undefined) throw new Error(`the pull request answered ${pull.status}`);
    const sha = headOf(pull.body);
    if (a.kind === "github") {
      let checkRuns: unknown[], statuses: unknown[], checkSuites: unknown[];
      try {
        checkRuns = await this.githubPages(key, a, `/repos/${w.repo}/commits/${sha}/check-runs`);
        statuses = await this.githubPages(key, a, `/repos/${w.repo}/commits/${sha}/status`);
        // The suites tell a pending job between a workflow's others: without them a poll could read as all finished.
        checkSuites = await this.githubPages(key, a, `/repos/${w.repo}/commits/${sha}/check-suites`);
      } catch (err) {
        if (err instanceof Refused) return { kind: "unreadable", status: err.status };
        throw err;
      }
      const reviews = await this.githubPages(key, a, `/repos/${w.repo}/pulls/${w.number}/reviews`);
      const reviewComments = await this.githubPages(key, a, `/repos/${w.repo}/pulls/${w.number}/comments`);
      const issueComments = await this.githubPages(key, a, `/repos/${w.repo}/issues/${w.number}/comments`);
      return { kind: "snapshot", pull: githubPullRequest({ pull: pull.body, checkRuns: { check_runs: checkRuns }, status: { statuses }, checkSuites, reviews, reviewComments, issueComments }) };
    }
    const status = await this.api(key, a, `/repos/${w.repo}/commits/${sha}/status`);
    if (status.status === 401 || status.status === 403) return { kind: "unreadable", status: status.status };
    if (status.status !== 200 || status.body === undefined) throw new Error(`the combined status answered ${status.status}`);
    const reviews = await this.forgejoPages(key, a, `/repos/${w.repo}/pulls/${w.number}/reviews`);
    const comments = await this.forgejoPages(key, a, `/repos/${w.repo}/issues/${w.number}/comments`);
    return { kind: "snapshot", pull: forgejoPullRequest(a.kind, { pull: pull.body, status: status.body, reviews, comments }) };
  }

  /** GitHub pages joined by their Link header; a page is a list or an object with `check_runs`, `check_suites` or `statuses`. */
  private async githubPages(key: string, a: Account, path: string): Promise<unknown[]> {
    const out: unknown[] = [];
    let url: string | undefined = `${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE}`;
    for (let i = 0; url && i < 200; i++) {
      const res = await this.api(key, a, url);
      if (res.status === 401 || res.status === 403) throw new Refused(res.status);
      if (res.status !== 200 || res.body === undefined) throw new Error(`GitHub answered ${res.status}`);
      if (Array.isArray(res.body)) out.push(...res.body);
      else {
        const obj = res.body as { check_runs?: unknown; check_suites?: unknown; statuses?: unknown };
        const page = obj.check_runs ?? obj.check_suites ?? obj.statuses;
        if (Array.isArray(page)) out.push(...page);
      }
      url = res.next;
    }
    return out;
  }

  /** Forgejo/Gitea pages by `page` and `limit`; a short page is the last, and so is one with nothing new: Gitea gives a pull request's every comment whatever the page. */
  private async forgejoPages(key: string, a: Account, path: string): Promise<unknown[]> {
    const out: unknown[] = [];
    const limit = 50;
    const seen = new Set<unknown>();
    for (let page = 1; page <= 200; page++) {
      const res = await this.api(key, a, `${path}${path.includes("?") ? "&" : "?"}page=${page}&limit=${limit}`);
      if (res.status !== 200 || res.body === undefined) throw new Error(`the forge answered ${res.status}`);
      if (!Array.isArray(res.body)) throw new Error("the forge's list isn't a list");
      const fresh = res.body.filter((x: { id?: unknown } | null) => !seen.has(x?.id));
      for (const x of fresh) seen.add((x as { id?: unknown } | null)?.id);
      out.push(...fresh);
      if (res.body.length < limit || !fresh.length) break;
    }
    return out;
  }

  /** One request, serialized per account, honouring Retry-After and ETag. */
  private api(key: string, a: Account, path: string): Promise<{ status: number; body?: unknown; next?: string }> {
    return this.enqueue(key, async () => {
      const rate = this.rate.get(key);
      if (rate && Date.now() < rate.waitUntil) return { status: 0 };
      const { base, authorization } = this.o.workspace.forgeBase(a);
      const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "lyrica", Authorization: authorization };
      const cached = a.kind === "github" ? this.cache.get(`${key}/${path}`) : undefined;
      if (cached) headers["If-None-Match"] = cached.etag;
      let res: Response;
      try {
        res = await this.o.workspace.forgeFetch()(`${base}${path}`, { headers, signal: AbortSignal.timeout(15_000), redirect: "error" });
      } catch {
        return { status: 0 };
      }
      let body: unknown;
      if (res.status !== 204 && res.status !== 304) {
        try { body = await res.json(); } catch { body = undefined; }
      }
      const limited = rateLimited(res, body);
      this.noteRate(key, res, limited);
      // Said as 429 whatever the status, so a limit is waited out and never read as a token that can't see the pull request.
      if (limited) return { status: 429 };
      // An unchanged page leaves out what it said before, its next page included.
      if (res.status === 304 && cached) return { status: 200, body: cached.body, next: cached.next };
      const next = nextLink(res.headers.get("link"), base);
      const etag = res.headers.get("etag");
      if (a.kind === "github" && etag && res.status === 200) this.cache.set(`${key}/${path}`, { etag, body, next });
      return { status: res.status, body, next };
    });
  }

  /** Remembers what a response said about the token's rate limit. */
  private noteRate(key: string, res: Response, limited: boolean): void {
    const prev = this.rate.get(key) ?? { waitUntil: 0 };
    const next: Rate = { ...prev };
    // An answer without a header says nothing: it must not overwrite what the last one reported (a missing header is null, and Number(null) is 0).
    const remaining = res.headers.get("x-ratelimit-remaining");
    const limit = res.headers.get("x-ratelimit-limit");
    const reset = res.headers.get("x-ratelimit-reset");
    if (remaining !== null && Number.isFinite(Number(remaining))) next.remaining = Number(remaining);
    if (limit !== null && Number.isFinite(Number(limit))) next.limit = Number(limit);
    if (reset !== null && Number.isFinite(Number(reset))) next.resetAt = Number(reset) * 1000;
    if (limited) next.waitUntil = Date.now() + retryAfterMs(res);
    else if (next.remaining === 0 && next.resetAt !== undefined && next.resetAt > Date.now()) next.waitUntil = next.resetAt;
    this.rate.set(key, next);
  }

  /** One request at a time per token, in arrival order. */
  private enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = (this.chain.get(key) ?? Promise.resolve()) as Promise<unknown>;
    const next = prev.then(fn, fn);
    this.chain.set(key, next.then(() => undefined, () => undefined));
    return next;
  }
}
