import type { Pool, Task } from "../types/index.ts";
import { type CallRecord, type CallSampling, type EndpointUse, originalLabel, type Pace, type Resolution, SPEED_CALLS, SPEED_WINDOW_MS, speeds, type UsageRow } from "./catalog.ts";
import type { ModelStore } from "./store.ts";
import type { Models } from "./index.ts";

type CallRow = {
  at: string; pool: Pool; thread: string; task: Task; offering: string; label: string; endpoint: string; kind: "cloud" | "local"; fallback: string | null; note: string | null;
  read_tokens: number | null; prompt_tokens: number | null; output_tokens: number | null; window: number | null; ttft_ms: number | null; gen_ms: number | null; processed: number | null;
  audio_seconds?: number | null;
  sampling_ms?: number | null; steps?: number | null; images?: number | null; pixels?: number | null; clip?: number | null;
};

const toCall = (r: CallRow): CallRecord => ({
  at: r.at, pool: r.pool, threadId: r.thread, task: r.task, offeringId: r.offering, label: r.label, endpointName: r.endpoint, kind: r.kind,
  ...(r.fallback ? { fallback: r.fallback } : {}), ...(r.note ? { note: r.note } : {}),
  ...(typeof r.audio_seconds === "number" ? { audioSeconds: r.audio_seconds } : {}),
  ...(typeof r.images === "number" ? { images: r.images } : {}),
  ...(r.clip ? { clip: true as const } : {}),
  ...(typeof r.sampling_ms === "number" && typeof r.steps === "number" ? { sampling: { ms: r.sampling_ms, steps: r.steps, images: r.images ?? 1, ...(typeof r.pixels === "number" ? { pixels: r.pixels } : {}) } } : {}),
  ...(r.gen_ms !== null ? { pace: speeds({ ...(r.read_tokens != null ? { readTokens: r.read_tokens } : {}), promptTokens: r.prompt_tokens ?? 0, outputTokens: r.output_tokens ?? 0, window: r.window ?? 0, ttftMs: r.ttft_ms ?? 0, genMs: r.gen_ms, processed: r.processed ?? 0 }) } : {}),
});

/** What the ledger reads through Models: model labels and their offerings. */
export type LedgerCatalog = Pick<Models, "displayNames" | "offering">;

/**
 * Model call records and token totals in each user's user.db: counts and
 * times, never text. Usage, call history and speeds read them.
 */
export class UsageLedger {
  constructor(private readonly store: ModelStore, private readonly models: LedgerCatalog) {}

  /**
   * Records which model answered a call, and returns the record's id. Never
   * any of the conversation's text. A retry within the turn (`retry`)
   * rewrites that turn's record, so a turn is one call.
   */
  recordCall(userId: string, call: { pool: Pool; threadId: string; task: Task; resolution: Resolution; note?: string; audioSeconds?: number; images?: number; clip?: boolean }, opts: { retry?: boolean } = {}): number {
    const r = call.resolution;
    // call_totals groups by label, so renaming must never split a model's counts.
    const label = r.offering.displayName ? originalLabel(r.endpoint, r.offering) : r.label;
    const first = r.skipped[0];
    const fallback = first && `${first.label} was skipped (${first.reason.replace(/^it /, "")}), so ${r.label} answered${r.endpoint.kind === "cloud" && r.profile === "Custom" ? ", a cloud model" : ""}`;
    return this.store.withUser(userId, (db) => {
      const last = opts.retry ? (db.prepare("SELECT max(id) AS id FROM model_calls WHERE pool = ? AND thread = ? AND task = ?").get(call.pool, call.threadId, call.task) as { id: number | null }).id : null;
      if (last !== null) {
        db.prepare("UPDATE model_calls SET offering = ?, label = ?, endpoint = ?, kind = ?, fallback = ?, note = ? WHERE id = ?")
          .run(r.offering.id, label, r.endpoint.name, r.endpoint.kind, fallback ?? null, call.note ?? null, last);
        return last;
      }
      const seconds = call.audioSeconds !== undefined && Number.isFinite(call.audioSeconds) ? Math.max(0, Math.round(call.audioSeconds * 10) / 10) : null;
      const images = call.images !== undefined && Number.isFinite(call.images) ? Math.max(1, Math.round(call.images)) : null;
      return Number(db.prepare("INSERT INTO model_calls (at, pool, thread, task, offering, label, endpoint, kind, fallback, note, audio_seconds, images, clip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(new Date().toISOString(), call.pool, call.threadId, call.task, r.offering.id, label, r.endpoint.name, r.endpoint.kind, fallback ?? null, call.note ?? null, seconds, images, call.clip ? 1 : null).lastInsertRowid);
    });
  }

  /**
   * Adds a finished turn's counts and times to its call record (the thread's
   * latest for the task). Never text, so a "Do not log" thread records it too.
   */
  recordPace(userId: string, threadId: string, pace: Omit<Pace, "tokPerSec" | "promptTokPerSec">, task: Task = "chat", pool?: Pool): void {
    const n = (v: number) => Math.max(0, Math.round(Number.isFinite(v) ? v : 0));
    this.store.withUser(userId, (db) => db.prepare(`UPDATE model_calls SET read_tokens = ?, prompt_tokens = ?, output_tokens = ?, window = ?, ttft_ms = ?, gen_ms = ?, processed = ?
      WHERE id = (SELECT max(id) FROM model_calls WHERE thread = ? AND task = ? AND (? IS NULL OR pool = ?))`)
      .run(pace.readTokens === undefined ? null : n(pace.readTokens), n(pace.promptTokens), n(pace.outputTokens), n(pace.window), n(pace.ttftMs), n(pace.genMs), n(pace.processed), threadId, task, pool ?? null, pool ?? null));
  }

  /**
   * Adds what the host measured of an image or video call to its record (`recordCall`'s id, so two calls from one
   * thread never swap timings): sampling time, steps, how many it made and the first one's pixels. Never the prompt or the picture.
   */
  recordSampling(userId: string, callId: number, s: CallSampling): void {
    const n = (v: number) => Math.max(0, Math.round(Number.isFinite(v) ? v : 0));
    this.store.withUser(userId, (db) => db.prepare("UPDATE model_calls SET sampling_ms = ?, steps = ?, images = ?, pixels = ? WHERE id = ?")
      .run(n(s.ms), n(s.steps), Math.max(1, n(s.images)), s.pixels === undefined ? null : n(s.pixels), callId));
  }

  /** The user's recent calls, newest first. With a thread, that thread's only; with `speech: false`, no Dictation or Read aloud. */
  recentCalls(userId: string, opts: { limit?: number; threadId?: string; threadIds?: string[]; pool?: Pool; speech?: false } = {}): CallRecord[] {
    const where = [...(opts.pool ? ["pool = @pool"] : []), ...(opts.threadId ? ["thread = @thread"] : []), ...(opts.threadIds ? ["thread IN (SELECT value FROM json_each(@threads))"] : []),
      ...(opts.speech === false ? ["task NOT LIKE 'speech.%'"] : [])];
    const rows = this.store.withUser(userId, (db) => db.prepare(`SELECT * FROM model_calls ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT @limit`)
      .all({ ...(opts.pool ? { pool: opts.pool } : {}), ...(opts.threadId ? { thread: opts.threadId } : {}), ...(opts.threadIds ? { threads: JSON.stringify(opts.threadIds) } : {}), limit: opts.limit ?? 50 })) as CallRow[];
    if (!rows.length) return [];
    const { byId } = this.models.displayNames(userId);
    return rows.map((r) => ({ ...toCall(r), ...byId.get(r.offering) }));
  }

  /** How many times each endpoint answered, counted over `model_calls` in these pools rather than over any preview list,
   * and how fast it wrote lately: output tokens over generation time (and prompt tokens read over time to first token)
   * across its last SPEED_CALLS measured turns of the past day, `speedCalls` of them. No measured turn, no speeds.
   * A call counts for the endpoint its model is on now, and by the endpoint's name only when that model is gone, so a rename keeps the count.
   * Endpoints with no calls aren't listed; a call to an endpoint since removed counts nowhere. */
  endpointUses(userId: string, pools: Pool[], now = Date.now()): EndpointUse[] {
    if (!pools.length) return [];
    const c = this.store.catalog(userId);
    const endpoints = [...c.endpoints.values()];
    const owners = Object.fromEntries([...endpoints.map((e) => [`${e.kind}/${e.name}`, e.id]), ...[...c.offerings.values(), ...c.disabled.values()].map((o) => [o.id, o.endpointId])]);
    const owned = `WITH owners AS MATERIALIZED (SELECT key, value FROM json_each(@owners)),
      calls AS (SELECT c.*, coalesce(o.value, n.value) AS owner FROM model_calls c LEFT JOIN owners o ON o.key = c.offering LEFT JOIN owners n ON n.key = c.kind || '/' || c.endpoint
        WHERE c.pool IN (SELECT value FROM json_each(@pools)))`;
    const params = { owners: JSON.stringify(owners), pools: JSON.stringify(pools), since: new Date(now - SPEED_WINDOW_MS).toISOString(), last: SPEED_CALLS };
    const [rows, paced] = this.store.withUser(userId, (db) => [
      db.prepare(`${owned} SELECT owner, count(*) AS calls FROM calls WHERE owner IS NOT NULL GROUP BY owner`).all({ owners: params.owners, pools: params.pools }),
      db.prepare(`${owned} SELECT owner, count(*) AS n, sum(output_tokens) AS out, sum(gen_ms) AS gen, sum(processed) AS processed, sum(ttft_ms) AS ttft FROM (
          SELECT owner, output_tokens, gen_ms, coalesce(processed, 0) AS processed, coalesce(ttft_ms, 0) AS ttft_ms,
            row_number() OVER (PARTITION BY owner ORDER BY id DESC) AS rn
          FROM calls WHERE owner IS NOT NULL AND at >= @since AND gen_ms >= 50 AND output_tokens > 0
        ) WHERE rn <= @last GROUP BY owner`).all(params),
    ]) as [{ owner: string; calls: number }[], { owner: string; n: number; out: number; gen: number; processed: number; ttft: number }[]];
    const count = new Map(rows.map((r) => [r.owner, r.calls]));
    const pace = new Map(paced.map((r) => [r.owner, r]));
    return endpoints.flatMap((e) => {
      const calls = count.get(e.id);
      if (!calls) return [];
      const p = pace.get(e.id);
      const s = p && speeds({ promptTokens: 0, outputTokens: p.out, window: 0, ttftMs: p.ttft, genMs: p.gen, processed: p.processed });
      return [{ endpointId: e.id, calls, ...(s?.tokPerSec !== undefined ? { tokPerSec: s.tokPerSec, speedCalls: p!.n } : {}),
        ...(s?.tokPerSec !== undefined && s.promptTokPerSec !== undefined ? { promptTokPerSec: s.promptTokPerSec } : {}) }];
    });
  }

  /** Paged call metadata, restricted to the displayed pools before counting. */
  callHistory(userId: string, opts: { limit: number; offset: number; q: string; pools: Pool[]; threadIds?: string[] }) {
    const { byId } = this.models.displayNames(userId);
    const matching = opts.q ? [...byId].filter(([, m]) => m.label.toLowerCase().includes(opts.q.toLowerCase())).map(([id]) => id) : [];
    const where = "pool IN (SELECT value FROM json_each(@pools)) AND (offering IN (SELECT value FROM json_each(@matching)) OR instr(lower(label || ' ' || endpoint || ' ' || task || ' ' || thread || ' ' || at || ' ' || coalesce(fallback, '') || ' ' || coalesce(note, '')), lower(@q)) > 0)" +
      (opts.threadIds ? " AND thread IN (SELECT value FROM json_each(@threads))" : "");
    const params = { pools: JSON.stringify(opts.pools), matching: JSON.stringify(matching), q: opts.q, ...(opts.threadIds ? { threads: JSON.stringify(opts.threadIds) } : {}) };
    return this.store.withUser(userId, (db) => {
      const total = (db.prepare(`SELECT count(*) AS n FROM model_calls WHERE ${where}`).get(params) as { n: number }).n;
      const rows = db.prepare(`SELECT * FROM model_calls WHERE ${where} ORDER BY id DESC LIMIT @limit OFFSET @offset`).all({ ...params, limit: opts.limit, offset: opts.offset }) as CallRow[];
      return { total, entries: rows.map((r) => ({ ...toCall(r), ...byId.get(r.offering) })) };
    });
  }

  /**
   * Adds one call's tokens to a thread's running totals, for calls Lyrica
   * doesn't make itself (Claude Code in the thread's sandbox, counted by its relay):
   * no call record, only the count the usage view sums.
   */
  addCallTotals(userId: string, pool: Pool, threadId: string, label: string, kind: "local" | "cloud", input: number, output: number): void {
    const n = (v: number) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
    const [i, o] = [n(input), n(output)];
    if (!i && !o) return;
    this.store.withUser(userId, (db) => db.prepare(`INSERT INTO call_totals (pool, thread, label, kind, tokens, input_tokens, output_tokens, gpu_ms, calls) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1)
      ON CONFLICT (pool, thread, label, kind) DO UPDATE SET tokens = tokens + excluded.tokens, input_tokens = input_tokens + excluded.input_tokens,
        output_tokens = output_tokens + excluded.output_tokens, calls = calls + 1`).run(pool, threadId, label, kind, i + o, i, o));
  }

  /**
   * Turns and recursively nested subagents, filtered by both pool and thread. A subagent's own tokens count through its run, never its call records,
   * so a project tree that lists it isn't counted twice; Claude Code run from a subagent's thread, which its run doesn't count, still counts there.
   * A local subagent's GPU time, which its run doesn't keep, comes from its call records, under its parent.
   * `input` and `output` split `tokens` where it is known: totals folded before user step 17 count in `tokens` alone.
   */
  usage(userId: string, pool: Pool, threadIds: string[]): UsageRow[] {
    const rows = this.store.withUser(userId, (db) => db.prepare(`
      SELECT thread AS threadId, label, kind, sum(tokens) AS tokens, sum(input) AS input, sum(output) AS output, sum(gpu_ms) AS gpuMs FROM (
        SELECT thread, label, kind, coalesce(read_tokens, prompt_tokens, 0) + coalesce(output_tokens, 0) AS tokens,
          coalesce(read_tokens, prompt_tokens, 0) AS input, coalesce(output_tokens, 0) AS output,
          CASE WHEN kind = 'local' THEN coalesce(ttft_ms, 0) + coalesce(gen_ms, 0) ELSE 0 END AS gpu_ms
        FROM model_calls WHERE pool = @pool AND thread IN (SELECT value FROM json_each(@threads)) AND task = 'chat'
          AND (prompt_tokens IS NOT NULL OR read_tokens IS NOT NULL OR output_tokens IS NOT NULL) AND thread NOT IN (SELECT thread FROM subagent_runs WHERE pool = @pool)
        UNION ALL SELECT thread, label, kind, tokens, input_tokens, output_tokens, gpu_ms FROM call_totals
          WHERE pool = @pool AND thread IN (SELECT value FROM json_each(@threads))
            AND (label = 'Claude Code' OR label LIKE 'Claude Code/%' OR thread NOT IN (SELECT thread FROM subagent_runs WHERE pool = @pool))
      ) GROUP BY thread, label, kind`).all({ pool, threads: JSON.stringify(threadIds) })) as
      { threadId: string; label: string; kind: "local" | "cloud"; tokens: number; input: number; output: number; gpuMs: number }[];
    const result: UsageRow[] = rows.map(r => ({ threadId: r.threadId, label: r.label, kind: r.kind, tokens: r.tokens, input: r.input, output: r.output, ...(r.kind === "local" ? { gpuMs: r.gpuMs } : {}) }));
    const runs = this.store.withUser(userId, db => db.prepare(`WITH RECURSIVE descendants(root, thread) AS (
      SELECT value, value FROM json_each(@threads)
      UNION SELECT d.root, r.thread FROM descendants d JOIN subagent_runs r ON r.parent = d.thread AND r.pool = @pool
    ) SELECT d.root AS threadId, r.model AS label, r.offering, r.input_tokens AS input, r.output_tokens AS output
      FROM descendants d JOIN subagent_runs r ON r.thread = d.thread AND r.pool = @pool
      WHERE d.thread != d.root`).all({ pool, threads: JSON.stringify(threadIds) })) as { threadId: string; label: string; offering: string | null; input: number; output: number }[];
    for (const r of runs) {
      // A subagent that used nothing yet, or failed before its first answer, has no row.
      if (!r.input && !r.output) continue;
      const kind = r.offering ? this.models.offering(userId, r.offering)?.endpoint.kind : undefined;
      const existing = result.find(x => x.threadId === r.threadId && x.label === r.label && x.kind === kind);
      if (existing) { existing.tokens += r.input + r.output; existing.input += r.input; existing.output += r.output; }
      else result.push({ threadId: r.threadId, label: r.label, ...(kind ? { kind } : {}), tokens: r.input + r.output, input: r.input, output: r.output });
    }
    // The cache's share, from call records that measured it, counted where their tokens are: a subagent's under its parent. Folded totals never measured it.
    const cache = this.store.withUser(userId, db => db.prepare(`WITH RECURSIVE descendants(root, thread) AS (
      SELECT value, value FROM json_each(@threads)
      UNION SELECT d.root, r.thread FROM descendants d JOIN subagent_runs r ON r.parent = d.thread AND r.pool = @pool
    ) SELECT d.root AS threadId, c.label, c.kind, sum(max(c.read_tokens - c.processed, 0)) AS cached, sum(c.read_tokens) AS measured
      FROM descendants d JOIN model_calls c ON c.thread = d.thread AND c.pool = @pool
      WHERE c.task = 'chat' AND c.read_tokens > 0 AND c.processed IS NOT NULL
        AND (d.thread != d.root OR d.thread NOT IN (SELECT thread FROM subagent_runs WHERE pool = @pool))
      GROUP BY d.root, c.label, c.kind`).all({ pool, threads: JSON.stringify(threadIds) })) as { threadId: string; label: string; kind: "local" | "cloud"; cached: number; measured: number }[];
    for (const c of cache) {
      const row = result.find(x => x.threadId === c.threadId && x.label === c.label && (x.kind === undefined || x.kind === c.kind));
      if (row) { row.cached = (row.cached ?? 0) + c.cached; row.measured = (row.measured ?? 0) + c.measured; }
    }
    // A local subagent's GPU time, from its measured call records and their folded totals, counted under its parent as its tokens are.
    const gpu = this.store.withUser(userId, db => db.prepare(`WITH RECURSIVE descendants(root, thread) AS (
      SELECT value, value FROM json_each(@threads)
      UNION SELECT d.root, r.thread FROM descendants d JOIN subagent_runs r ON r.parent = d.thread AND r.pool = @pool
    ) SELECT d.root AS threadId, c.label, sum(c.gpu_ms) AS gpuMs FROM descendants d JOIN (
        SELECT thread, label, coalesce(ttft_ms, 0) + coalesce(gen_ms, 0) AS gpu_ms FROM model_calls
          WHERE pool = @pool AND task = 'chat' AND kind = 'local' AND (ttft_ms IS NOT NULL OR gen_ms IS NOT NULL)
        UNION ALL SELECT thread, label, gpu_ms FROM call_totals WHERE pool = @pool AND kind = 'local' AND gpu_ms > 0
      ) c ON c.thread = d.thread
      WHERE d.thread != d.root GROUP BY d.root, c.label`).all({ pool, threads: JSON.stringify(threadIds) })) as { threadId: string; label: string; gpuMs: number }[];
    for (const g of gpu) {
      const row = result.find(x => x.threadId === g.threadId && x.label === g.label && x.kind !== "cloud");
      if (row) row.gpuMs = (row.gpuMs ?? 0) + g.gpuMs;
    }
    const { byLabel } = this.models.displayNames(userId);
    for (const row of result) row.label = byLabel.get(row.label) ?? row.label;
    return result;
  }

  /** Each copy's median speeds over its last twenty measured calls, for this user. */
  speedsByOffering(userId: string): Map<string, { tokPerSec?: number; promptTokPerSec?: number }> {
    const rows = this.store.withUser(userId, (db) => db.prepare(`SELECT * FROM (
      SELECT *, row_number() OVER (PARTITION BY offering ORDER BY id DESC) AS k FROM model_calls WHERE gen_ms IS NOT NULL
    ) WHERE k <= 20`).all()) as CallRow[];
    const by = new Map<string, Pace[]>();
    for (const r of rows) { const p = toCall(r).pace; if (p) by.set(r.offering, [...(by.get(r.offering) ?? []), p]); }
    const median = (xs: (number | undefined)[]) => {
      const v = xs.filter((x): x is number => x !== undefined).sort((a, b) => a - b);
      return v.length ? (v.length % 2 ? v[(v.length - 1) / 2]! : Math.round(((v[v.length / 2 - 1]! + v[v.length / 2]!) / 2) * 10) / 10) : undefined;
    };
    return new Map([...by].map(([id, ps]) => {
      const tok = median(ps.map((p) => p.tokPerSec));
      const prompt = median(ps.map((p) => p.promptTokPerSec));
      return [id, { ...(tok !== undefined ? { tokPerSec: tok } : {}), ...(prompt !== undefined ? { promptTokPerSec: prompt } : {}) }];
    }));
  }
}
