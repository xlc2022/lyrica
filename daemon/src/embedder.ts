import { EMBED_BATCH, isUnreachable, NoModel, type Memory, type Models, type Pool, type Users } from "@lyrica/core";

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
    const ctx = { userId, pool, localOnly: pool === "private" };
    const found = this.o.models.indexModel(userId, pool);
    if (!found) return 0;
    const { model, offeringId, local } = found;
    const keepOut = local ? [] : this.o.models.localOnlyThreads(userId);
    const view = this.o.memory.openThreadView(userId, pool);
    try {
      const key = `${userId}/${pool}`;
      if (!this.checked.has(key)) { view.own.requeueLostVectors(); this.checked.add(key); }
      const pending = view.own.unembedded(model, EMBED_BATCH, keepOut);
      if (!pending.length) return 0;
      const toEmbed = pending.filter((p) => p.text);
      let vectors: (Float32Array | undefined)[] = [];
      if (toEmbed.length) {
        try {
          const out = await this.o.models.embed(ctx, toEmbed.map((p) => p.text), { only: offeringId });
          // The offering's model ID changed meanwhile: nothing is stored, and the next pass starts with what the list names then.
          if (out.model !== model) return 0;
          vectors = out.vectors;
        } catch (err) {
          if (err instanceof NoModel || isUnreachable(err)) return 0;
          // The model refused the batch (an input it can't take): each item alone, and one it still refuses is marked
          // refused, so one bad item doesn't hold up the pool and Status counts it (Memory line).
          vectors = await Promise.all(toEmbed.map(async (p) => {
            try {
              const one = await this.o.models.embed(ctx, [p.text], { only: offeringId });
              // The list moved to another model meanwhile: not a refusal; the next pass starts over with that model.
              if (one.model !== model) throw new NoModel(`the embedding model is now ${one.model}`);
              return one.vectors[0];
            } catch (e) {
              if (e instanceof NoModel || isUnreachable(e)) throw e;
              return undefined;
            }
          })).catch(() => undefined) ?? [];
          if (!vectors.length) return 0;
          this.o.log(`embedding ${pool} memory: ${vectors.filter((v) => !v).length} of ${toEmbed.length} refused by the model, counted in Status`);
        }
      }
      const rows = pending.map((p) => {
        const at = toEmbed.indexOf(p);
        const vec = at >= 0 ? vectors[at] : undefined;
        // `seen`: an item deleted or rewritten while the model worked is left out, and the next pass embeds what's there now.
        return { id: p.id, kind: p.kind, vec, ...(at >= 0 && !vec ? { refused: true } : {}), seen: p.seen, row: p.row };
      });
      view.own.putVectors(model, rows);
      return rows.length;
    } finally {
      view.close();
    }
  }
}
