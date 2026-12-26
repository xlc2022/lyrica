import { PLAN_IMAGE_MODEL } from "./images.ts";
import type { Db } from "../db.ts";
import type { Keyring } from "../keyring.ts";
import { Forbidden, type User, type UserDb, type Users } from "../users.ts";
import { collectRefs, moveSettings, rewrite, type Use } from "./refs.ts";
import { addNotice } from "./schema.ts";
import { type Catalog, type EndpointRow, isPlan, type Offering, type OfferingRow, SHARED, toEndpoint, toOffering } from "./catalog.ts";

/**
 * The catalog's storage: shared endpoints in self.db, a user's own in their
 * user.db, opened through withUser so redirects made while they were locked
 * are applied first. Also retiring offerings, the shared references index and
 * settings rows. Models reads and writes through it.
 */
export class ModelStore {
  /** Users whose user.db was migrated and indexed since this process started. */
  private readonly ready = new Set<string>();

  constructor(private readonly keyring: Keyring, private readonly users: Users) {}

  catalog(userId: string): Catalog {
    const now = Date.now();
    const read = (db: UserDb, shared: boolean) => ({
      endpoints: (db.prepare("SELECT * FROM endpoints ORDER BY name").all() as EndpointRow[]).map((r) => toEndpoint(r, shared, now)),
      offerings: (db.prepare("SELECT * FROM offerings ORDER BY model").all() as OfferingRow[]).map((r) => toOffering(r, now)),
    });
    const own = this.withUser(userId, (db) => read(db, false));
    const shared = read(this.self(), true);
    // A plan's chat models don't make images, whatever a switch set: its image model does.
    const plans = new Set([...own.endpoints, ...shared.endpoints].filter((e) => isPlan(e.api)).map((e) => e.id));
    for (const o of [...own.offerings, ...shared.offerings]) {
      if (plans.has(o.endpointId) && o.modelId !== PLAN_IMAGE_MODEL) { delete o.image; delete o.edit; delete o.upscale; delete o.video; delete o.animate; delete o.motion; delete o.videoEdit; delete o.useFor; }
    }
    const all = [...own.offerings, ...shared.offerings];
    return {
      endpoints: new Map([...own.endpoints, ...shared.endpoints].map((e) => [e.id, e])),
      offerings: new Map(all.filter((o) => !o.disabled).map((o) => [o.id, o])),
      disabled: new Map(all.filter((o) => o.disabled).map((o) => [o.id, o])),
    };
  }

  isShared(endpointId: string): boolean {
    return !!this.self().prepare("SELECT 1 FROM endpoints WHERE id = ?").get(endpointId);
  }

  setting(userId: string, key: string): string | undefined {
    return this.withUser(userId, (db) => (db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value);
  }

  setSetting(userId: string, key: string, value: string): void {
    this.withUser(userId, (db) => db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value));
  }

  threadChoice(userId: string, threadId: string, column: "preset" | "thinking" | "fallback" | "context", value: string | number | null): void {
    this.withUser(userId, (db) => {
      db.prepare("INSERT OR IGNORE INTO thread_choices (thread) VALUES (?)").run(threadId);
      db.prepare(`UPDATE thread_choices SET ${column} = ? WHERE thread = ?`).run(value, threadId);
    });
  }

  self(): Db { return this.keyring.self(); }

  withUser<T>(userId: string, fn: (db: UserDb) => T): T {
    const self = this.self();
    const db = this.users.userDb(userId);
    this.sync(userId, db, self);
    if (!this.ready.has(userId)) { this.index(userId, db); this.ready.add(userId); }
    return fn(db);
  }

  /** Applies the shared redirects this user hasn't applied yet, then drops redirects nobody still needs. */
  private sync(userId: string, db: UserDb, self: Db): void {
    const pending = self.prepare("SELECT r.from_id, r.label FROM redirect_pending p JOIN offering_redirects r ON r.from_id = p.from_id WHERE p.user = ?")
      .all(userId) as { from_id: string; label: string }[];
    if (!pending.length) return;
    const map = new Map(pending.map((r) => [r.from_id, this.follow(r.from_id) ?? null]));
    const labels = new Map(pending.map((r) => [r.from_id, r.label]));
    // The rewrite and its notice together; if anything stops before the pending rows go, the rewrite runs again and changes nothing.
    db.transaction(() => {
      const lines = rewrite(db, map, (id) => labels.get(id) ?? id, (id) => this.labelIn(self, id), (id) => this.lorasIn(self, id));
      if (lines.length) addNotice(db, lines);
    })();
    const done = self.prepare("DELETE FROM redirect_pending WHERE from_id = ? AND user = ?");
    const unused = self.prepare("DELETE FROM offering_redirects WHERE from_id = ? AND NOT EXISTS (SELECT 1 FROM redirect_pending WHERE from_id = ?)");
    self.transaction(() => { for (const r of pending) { done.run(r.from_id, userId); unused.run(r.from_id, r.from_id); } })();
    this.index(userId, db);
  }

  /** Records which shared models this user's lists name: shared offerings and redirected IDs only. */
  index(userId: string, db: UserDb): void {
    const self = this.self();
    const shared = new Set((self.prepare("SELECT id FROM offerings UNION SELECT from_id FROM offering_redirects").all() as { id: string }[]).map((r) => r.id));
    const refs = [...collectRefs(db).keys()].filter((id) => shared.has(id));
    self.transaction(() => {
      self.prepare("DELETE FROM shared_refs WHERE user = ?").run(userId);
      const add = self.prepare("INSERT OR IGNORE INTO shared_refs (user, ref) VALUES (?, ?)");
      for (const r of refs) add.run(userId, r);
      self.prepare("INSERT OR IGNORE INTO shared_refs_indexed (user) VALUES (?)").run(userId);
      const pins = (db.prepare("SELECT DISTINCT pin FROM endpoints WHERE api = 'host' AND pin IS NOT NULL ORDER BY pin").all() as { pin: string }[]).map((r) => r.pin);
      self.prepare("INSERT OR REPLACE INTO host_pins (user, pins) VALUES (?, ?)").run(userId, JSON.stringify(pins));
    })();
  }

  /** Where this user's own lists use each offering. */
  uses(userId: string): Map<string, Use[]> {
    return this.withUser(userId, (db) => collectRefs(db));
  }

  /** A model's label as stored in `db`, with `prefix` (`shared.` for self.db). */
  labelIn(db: UserDb, id: string, prefix = SHARED): string | undefined {
    const o = db.prepare("SELECT e.name, o.model FROM offerings o JOIN endpoints e ON e.id = o.endpoint WHERE o.id = ?").get(id) as { name: string; model: string } | undefined;
    return o && `${prefix}${o.name}/${o.model}`;
  }

  /** The LoRA files a chat model in `db` loads. */
  private lorasIn(db: UserDb, id: string): string[] {
    const o = db.prepare("SELECT found, hand FROM offerings WHERE id = ?").get(id) as { found: string; hand: string } | undefined;
    const loras = o && ({ ...JSON.parse(o.found), ...JSON.parse(o.hand) } as Pick<Offering, "chatLoras">).chatLoras;
    return (loras ?? []).map((l) => l.file);
  }

  /**
   * Retires offerings: `pairs` lists each from → to (null for
   * removed), then `change` runs in the same transaction. A personal one's
   * owner rewrites their lists at once; a shared one's redirects are followed
   * at once and wait for each user, who rewrites their lists at their next
   * open.
   */
  retire(actor: User, shared: boolean, pairs: (db: UserDb) => [string, string | null][], change: (db: UserDb) => void): void {
    if (shared) {
      if (!this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can change shared endpoints");
      this.retireShared(pairs, change);
      return;
    }
    this.withUser(actor.id, (db) => {
      db.transaction(() => {
        const list = pairs(db);
        const labels = new Map(list.map(([from]) => [from, this.labelIn(db, from, "") ?? from]));
        change(db);
        rewrite(db, new Map(list), (id) => labels.get(id) ?? id, (id) => this.labelIn(db, id, "") ?? this.labelIn(this.self(), id), (id) => this.lorasIn(db, id));
      })();
      this.index(actor.id, db);
    });
  }

  /** The shared half of retire: redirects every user's lists catch up with. */
  retireShared(pairs: (db: UserDb) => [string, string | null][], change: (db: UserDb) => void): void {
    const self = this.self();
    const users = this.users.all();
    self.transaction(() => {
      const list = pairs(self);
      const now = new Date().toISOString();
      for (const [from, to] of list) {
        // Earlier redirects to `from` now point straight at its target, so chains stay one hop long and can't loop.
        self.prepare("UPDATE offering_redirects SET to_id = ? WHERE to_id = ?").run(to, from);
        self.prepare("INSERT OR REPLACE INTO offering_redirects (from_id, to_id, label, created_at) VALUES (?, ?, ?, ?)").run(from, to, this.labelIn(self, from) ?? from, now);
        for (const u of users) self.prepare("INSERT OR IGNORE INTO redirect_pending (from_id, user) VALUES (?, ?)").run(from, u.id);
      }
      change(self);
      const map = new Map(list);
      moveSettings(self, map);
    })();
  }

  /** Shared endpoints change only with an administrator; own endpoints, only as their user. */
  write(actor: User, endpointId: string, fn: (db: UserDb) => void): void {
    if (this.isShared(endpointId)) {
      if (!this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can change shared endpoints");
      return fn(this.self());
    }
    this.withUser(actor.id, (db) => {
      if (!db.prepare("SELECT 1 FROM endpoints WHERE id = ?").get(endpointId)) throw new Error(`no endpoint ${endpointId}`);
      fn(db);
    });
  }

  place(actor: User, shared: boolean, fn: (db: UserDb) => void): void {
    if (!shared) return this.withUser(actor.id, fn);
    if (!this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can change shared endpoints");
    fn(this.self());
  }

  /** Follows redirects. Undefined for a removed model. */
  follow(id: string): string | undefined {
    const db = this.self();
    for (let hops = 0; hops < 16; hops++) {
      const r = db.prepare("SELECT to_id FROM offering_redirects WHERE from_id = ?").get(id) as { to_id: string | null } | undefined;
      if (!r) return id;
      if (!r.to_id) return undefined;
      id = r.to_id;
    }
    return undefined;
  }
}
