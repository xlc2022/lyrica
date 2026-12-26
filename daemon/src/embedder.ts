import { EMBED_BATCH, EndpointRefused, HostRefused, isUnreachable, NoModel, type Memory, type Models, type Pool, type Users } from "@lyrica/core";

// The embedder: vectors for recall by meaning (docs/memory.md, "Recall by meaning").
// On each tick, for each unlocked user and pool, it resolves the pool's
// Embeddings model, embeds a batch of what the index holds without a vector
// from that model, and stores them. A pool whose model changed starts over,
// since one index holds one model's vectors. It logs counts only, never text.

export interface EmbedderOptions {
  users: Users;
  memory: Memory;
  models: Models;
  hasKey: (userId: string) => boolean;
  log: (line: string) => void;
}

/** How long a pool rests after its embedding model couldn't be reached or has nothing to do. */
const REST_MS = 60_000;
/** At most this many batches per pool per tick so backfills catch up ~8× faster without starving interactive turns. */
const MAX_BATCHES_PER_TICK = 8;
/** Stop draining a pool for this tick once its passes have spent this long. */
const TICK_BUDGET_MS = 2_000;

/**
 * Whether a failed call may be about its text, so each text is tried alone and one that fails again is marked refused.
 * A server that is away, lacks the model or won't let Lyrica in says nothing about the text: it waits for the next pass.
 */
function mayRefuseText(err: unknown): boolean {
  if (err instanceof HostRefused) return err.code === "invalid" || err.code === "too_large";
  if (err instanceof EndpointRefused) return [400, 413, 422].includes(err.status);
  return !(err instanceof NoModel) && !isUnreachable(err);
}

export class Embedder {
  private running = false;
  private readonly restUntil = new Map<string, number>();
  /** The pools whose lost vectors were looked for since the start. */
  private readonly checked = new Set<string>();
  constructor(private readonly o: EmbedderOptions) {}

  /** One pass over every unlocked pool, one at a time; a pass still running isn't joined by another. */
  async tick(now = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const u of this.o.users.all()) {
        if (!this.o.hasKey(u.id)) continue;
        for (const pool of ["general", "private"] as const) {
          const key = `${u.id}/${pool}`;
          if ((this.restUntil.get(key) ?? 0) > now) continue;
          const started = Date.now();
          for (let batch = 0; batch < MAX_BATCHES_PER_TICK; batch++) {
            const did = await this.pool(u.id, pool).catch((err: Error) => { this.o.log(`embedding ${pool} memory failed: ${err.name}`); return 0; });
            if (did < EMBED_BATCH) { this.restUntil.set(key, now + REST_MS); break; }
            if (Date.now() - started >= TICK_BUDGET_MS) break;
          }
        }
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * Embeds one batch for a pool. Returns how many items got a vector or were
   * marked skipped (0 with nothing to do or no model). The private pool's
   * model is local by its column; the general pool's may be a cloud one,
   * and then the words of its local-only threads stay out (the cloud
   * boundary holds in the background as in a turn) until the list resolves
   * to a local model.
   *
   * Each batch goes to the model the list names and to no other: no
   * fallback. A local model's batch may hold a local-only thread's words,
   * which a cloud model later in the list must never get; and one index
   * holds one model's vectors, so a fallback's answer would replace the
   * whole index during a passing outage. The listed model counts even while
   * its machine is marked down; the next pass tries it again.
   */
  async pool(userId: string, pool: Pool): Promise<number> {
    const found = this.o.models.indexModel(userId, pool);
    if (!found) return 0;
    const { model, offeringId, local } = found;
    const ctx = { userId, pool, localOnly: local || pool === "private" };
    const keepOut = () => local ? [] : this.o.models.localOnlyThreads(userId);
    const view = this.o.memory.openThreadView(userId, pool);
    try {
      const key = `${userId}/${pool}`;
      if (!this.checked.has(key)) { view.own.requeueLostVectors(); this.checked.add(key); }
      const pending = view.own.unembedded(model, EMBED_BATCH, keepOut());
      if (!pending.length) return 0;
      const toEmbed = pending.filter((p) => p.text);
      const vectors = new Map<string, Float32Array | undefined>();
      // Resolution may wait for a host. Check again at dispatch, including on every fresh request
      // after a refusal. A stale item stays pending, never marked refused.
      const stale = new Error("embedding input changed");
      const send = async (items: typeof pending, retry: boolean) => {
        const beforeSend = () => {
          if (!this.o.hasKey(userId)) throw stale;
          const current = this.o.models.indexModel(userId, pool);
          if (current?.offeringId !== offeringId || current.model !== model || current.local !== local) throw stale;
          if (local && !retry) return;
          const eligible = view.own.unembedded(model, items.length, keepOut(), items.map((p) => p.id));
          if (items.some((p) => !eligible.some((q) => q.id === p.id && q.row === p.row && q.seen === p.seen && q.text === p.text))) throw stale;
        };
        const out = await this.o.models.embed(ctx, items.map((p) => p.text), { only: offeringId, beforeSend });
        if (out.model !== model) throw new NoModel("the embedding model changed");
        items.forEach((p, i) => vectors.set(p.id, out.vectors[i]));
      };
      if (toEmbed.length) {
        try {
          await send(toEmbed, false);
        } catch (err) {
          if (err === stale || !mayRefuseText(err)) return 0;
          // Isolate a bad input without flooding the endpoint with a whole batch of simultaneous calls.
          for (let i = 0; i < toEmbed.length; i += 4) {
            const results = await Promise.allSettled(toEmbed.slice(i, i + 4).map(async (p) => {
              try {
                await send([p], true);
              } catch (e) {
                if (e === stale) return;
                if (!mayRefuseText(e)) throw e;
                vectors.set(p.id, undefined);
              }
            }));
            if (results.some((r) => r.status === "rejected")) return 0;
          }
          const refused = [...vectors.values()].filter((v) => !v).length;
          if (refused) this.o.log(`embedding ${pool} memory: ${refused} of ${vectors.size} refused by the model, counted in Status`);
        }
      }
      const rows = pending.filter((p) => !p.text || vectors.has(p.id)).map((p) => {
        const vec = vectors.get(p.id);
        return { id: p.id, kind: p.kind, vec, ...(p.text && !vec ? { refused: true } : {}), seen: p.seen, row: p.row };
      });
      if (!rows.length) return 0;
      view.own.putVectors(model, rows);
      return rows.length;
    } finally {
      view.close();
    }
  }
}
