import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { openEncrypted, type Borrowed, type Db } from "./db.ts";
import { removeTrees } from "./remove-tree.ts";
import { migrate } from "./migrations.ts";
import { WrongPassword, type Keyring, type WrappedKey } from "./keyring.ts";
import { checkProfile, type Profile } from "./profile.ts";
import { forgetVectors } from "./store/vector-cache.ts";

export interface User {
  id: string;
  /** Used to sign in. Separate from the display name, so renames never affect it. */
  login: string;
  admin: boolean;
  profile: Profile;
}

/**
 * A user's user.db as Users shares it: open from first use until the user is
 * locked or deleted, so callers never close it, and the type has no close.
 */
export type UserDb = Borrowed;

/** null clears the accent, monogram or time zone. */
export type ProfileChange = Partial<Pick<Profile, "displayName" | "pronouns">> & { accent?: string | null; monogram?: string | null; timeZone?: string | null };

export class AuthError extends Error {
  constructor() { super("wrong login or password"); }
}

export class Forbidden extends Error {}


/** A user's data key under the server's recovery key: AES-256-GCM, base64 fields. */
interface RecoveryWrap { nonce: string; ct: string; tag: string }

interface Row { id: string; login: string; admin: number; profile: string }
const toUser = (r: Row): User => ({ id: r.id, login: r.login, admin: r.admin === 1, profile: JSON.parse(r.profile) });
const COLUMNS = "id, login, admin, profile";

/** self.db setting: deleted users whose folder is still on disk. */
const DELETE_PENDING = "delete.pending";

function getList(db: Db, key: string): string[] {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as string[] : [];
}

function setList(db: Db, key: string, ids: string[]): void {
  if (ids.length) db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, JSON.stringify(ids));
  else db.prepare("DELETE FROM settings WHERE key = ?").run(key);
}

/** Local accounts. The index lives in self.db; each user's data lives in their own user.db. */
export class Users {
  /** Unlocked against for unknown logins, so the time taken doesn't tell which names exist. */
  private dummy: Promise<WrappedKey> | undefined;
  /** Users whose user.db this process has already migrated. */
  private readonly migrated = new Set<string>();
  /** Each unlocked user's open user.db (`userDb`). Closed before their key is dropped. */
  private readonly userDbs = new Map<string, Db>();

  constructor(private readonly keyring: Keyring) {
    keyring.onLock((userId) => this.closeUserDb(userId));
  }

  private get db(): Db { return this.keyring.self(); }

  userDir(userId: string): string { return join(this.keyring.home, "users", userId); }

  async createUser(login: string, password: string, profile: Omit<Profile, "previousNames">, opts: { admin: boolean }): Promise<User> {
    login = login.trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(login)) throw new Error("login names use letters, digits, '.', '_' and '-'");
    if (!password) throw new Error("password must not be empty");
    if (this.find(login)) throw new Error(`user ${login} already exists`);
    if (!opts.admin && this.adminCount() === 0) throw new Error("the first user must be an administrator");
    const full: Profile = { ...profile, displayName: profile.displayName.trim(), previousNames: [] };
    checkProfile(full);

    const user: User = { id: randomUUID(), login, admin: opts.admin, profile: full };
    const dataKey = randomBytes(32);
    const wrapped = await this.keyring.wrap(dataKey, password);
    const recovery = this.recoveryWrap(dataKey);
    mkdirSync(this.userDir(user.id), { recursive: true, mode: 0o700 });
    const db = openEncrypted(join(this.userDir(user.id), "user.db"), { raw: dataKey });
    try { migrate(db, "user"); } finally { db.close(); }
    dataKey.fill(0);

    this.db.prepare("INSERT INTO users (id, login, admin, profile, wrapped_key, recovery_wrap, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(user.id, user.login, user.admin ? 1 : 0, JSON.stringify(full), JSON.stringify(wrapped), recovery, new Date().toISOString());
    return user;
  }

  /** The server's recovery key, made once and kept in self.db's settings; each user's data key is kept under it too. */
  private recoveryKey(): Buffer {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'recovery.key'").get() as { value: string } | undefined;
    if (row) return Buffer.from(row.value, "base64");
    const key = randomBytes(32);
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('recovery.key', ?)").run(key.toString("base64"));
    return key;
  }

  private recoveryWrap(dataKey: Buffer): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.recoveryKey(), nonce);
    const ct = Buffer.concat([cipher.update(dataKey), cipher.final()]);
    const wrap: RecoveryWrap = { nonce: nonce.toString("base64"), ct: ct.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
    return JSON.stringify(wrap);
  }

  private recoveryUnwrap(wrap: string): Buffer {
    const w = JSON.parse(wrap) as RecoveryWrap;
    const b = (s: string) => Buffer.from(s, "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.recoveryKey(), b(w.nonce));
    decipher.setAuthTag(b(w.tag));
    return Buffer.concat([decipher.update(b(w.ct)), decipher.final()]);
  }

  /**
   * An administrator sets a user's password (DESIGN.md, "Users"): the data
   * key from its recovery copy goes under the new password, so nothing is
   * lost. The user is told until they change the password themselves. The
   * administrator confirms with their own password (AuthError when wrong),
   * so an open session isn't enough.
   */
  async setPassword(actor: User, actorPassword: string, target: User, newPassword: string): Promise<void> {
    if (!this.get(actor.id)?.admin) throw new Forbidden("only an administrator can set another user's password");
    if (!newPassword) throw new Error("password must not be empty");
    if (!(await this.checkPassword(actor, actorPassword))) throw new AuthError();
    const row = this.db.prepare("SELECT recovery_wrap FROM users WHERE id = ?").get(target.id) as { recovery_wrap: string } | undefined;
    if (!row) throw new Error(`no such user: ${target.login}`);
    const dataKey = this.recoveryUnwrap(row.recovery_wrap);
    const wrapped = await this.keyring.wrap(dataKey, newPassword);
    dataKey.fill(0);
    this.db.prepare("UPDATE users SET wrapped_key = ?, password_set_by = ?, password_set_at = ? WHERE id = ?")
      .run(JSON.stringify(wrapped), actor.id, new Date().toISOString(), target.id);
  }

  /** Whether this is the user's password. Nothing is unlocked. */
  async checkPassword(user: User, password: string): Promise<boolean> {
    const row = this.db.prepare("SELECT wrapped_key FROM users WHERE id = ?").get(user.id) as { wrapped_key: string } | undefined;
    if (!row) return false;
    try {
      (await this.keyring.unwrap(JSON.parse(row.wrapped_key), password)).fill(0);
      return true;
    } catch (err) {
      if (err instanceof WrongPassword) return false;
      throw err;
    }
  }

  /** When an administrator set the password, and who unless they were deleted since, until the user changes it. */
  passwordSetBy(userId: string): { by?: string; at: string } | undefined {
    const r = this.db.prepare("SELECT password_set_by AS by, password_set_at AS at FROM users WHERE id = ?").get(userId) as { by: string | null; at: string | null } | undefined;
    return r?.at ? { ...(r.by ? { by: r.by } : {}), at: r.at } : undefined;
  }

  /** Checks the password and unlocks the user's key. */
  async authenticate(login: string, password: string): Promise<User> {
    const user = this.find(login);
    if (!user) return this.unknown(password);
    try {
      await this.keyring.unlockUser(user.id, password);
    } catch (err) {
      if (err instanceof WrongPassword) throw new AuthError();
      throw err;
    }
    return user;
  }

  /** For a login that doesn't exist: Argon2 runs anyway, so the time taken doesn't tell. Always throws AuthError. */
  private async unknown(password: string): Promise<never> {
    this.dummy ??= this.keyring.wrap(randomBytes(32), randomBytes(16).toString("hex"));
    await this.keyring.unwrap(await this.dummy, password).catch(() => {});
    throw new AuthError();
  }

  /** Checks a password without unlocking anything. Throws AuthError if it's wrong. */
  private async verify(user: User, password: string): Promise<void> {
    const row = this.db.prepare("SELECT wrapped_key FROM users WHERE id = ?").get(user.id) as { wrapped_key: string } | undefined;
    if (!row) throw new AuthError();
    try {
      (await this.keyring.unwrap(JSON.parse(row.wrapped_key), password)).fill(0);
    } catch (err) {
      if (err instanceof WrongPassword) throw new AuthError();
      throw err;
    }
  }

  /**
   * Links two users that belong to the same person, so one browser may hold
   * both. It takes both passwords: one person proves they are both. The other
   * user is named by login, and an unknown login costs the same Argon2 as a
   * known one, so linking can't be used to find which names exist.
   */
  async link(a: User, aPassword: string, otherLogin: string, bPassword: string): Promise<void> {
    await this.verify(a, aPassword);
    const b = this.find(otherLogin);
    if (!b) return this.unknown(bPassword);
    await this.verify(b, bPassword);
    if (a.id === b.id) throw new Error("a user is already themself");
    const [x, y] = [a.id, b.id].sort() as [string, string];
    this.db.prepare("INSERT OR IGNORE INTO user_links (a, b) VALUES (?, ?)").run(x, y);
  }

  /** Either of the two may undo a link. */
  unlink(actor: User, other: User): void {
    const [x, y] = [actor.id, other.id].sort() as [string, string];
    if (!this.db.prepare("DELETE FROM user_links WHERE a = ? AND b = ?").run(x, y).changes) throw new Error(`${other.login} isn't linked to ${actor.login}`);
  }

  /** The users linked to this one. */
  linked(userId: string): string[] {
    return (this.db.prepare("SELECT CASE WHEN a = ? THEN b ELSE a END AS id FROM user_links WHERE a = ? OR b = ?").all(userId, userId, userId) as { id: string }[])
      .map((r) => r.id);
  }

  /** Whether logging out keeps the user's key in memory (so sleep can run). Their choice, in their user.db; on by default. */
  stayUnlocked(userId: string): boolean {
    return (this.userDb(userId).prepare("SELECT value FROM settings WHERE key = 'stay_unlocked'").get() as { value: string } | undefined)?.value !== "off";
  }

  setStayUnlocked(userId: string, on: boolean): void {
    this.userDb(userId).prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('stay_unlocked', ?)").run(on ? "on" : "off");
  }

  /** Rewraps the same data key under the new password. Data is not re-encrypted. */
  async changePassword(user: User, oldPassword: string, newPassword: string): Promise<void> {
    if (!newPassword) throw new Error("password must not be empty");
    const row = this.db.prepare("SELECT wrapped_key FROM users WHERE id = ?").get(user.id) as { wrapped_key: string };
    let dataKey: Buffer;
    try {
      dataKey = await this.keyring.unwrap(JSON.parse(row.wrapped_key), oldPassword);
    } catch (err) {
      if (err instanceof WrongPassword) throw new AuthError();
      throw err;
    }
    const wrapped = await this.keyring.wrap(dataKey, newPassword);
    dataKey.fill(0);
    this.db.prepare("UPDATE users SET wrapped_key = ?, password_set_by = NULL, password_set_at = NULL WHERE id = ?").run(JSON.stringify(wrapped), user.id);
  }

  setAdmin(actor: User, target: User, admin: boolean): void {
    if (!this.get(actor.id)?.admin) throw new Forbidden("only an administrator can change administrator status");
    const current = this.get(target.id);
    if (!current) throw new Error(`no such user: ${target.login}`);
    if (!admin && current.admin && this.adminCount() === 1) throw new Forbidden("the last administrator can't be demoted");
    this.db.prepare("UPDATE users SET admin = ? WHERE id = ?").run(admin ? 1 : 0, current.id);
  }

  /** Changes display name, pronouns, accent, monogram or time zone, as the user themself or an administrator. A rename keeps the old name. */
  updateProfile(actor: User, target: User, change: ProfileChange): Profile {
    const current = this.get(target.id);
    if (!current) throw new Error(`no such user: ${target.login}`);
    if (actor.id !== current.id && !this.get(actor.id)?.admin) throw new Forbidden("only the user or an administrator can change a profile");
    const old = current.profile;
    const next: Profile = {
      displayName: change.displayName?.trim() ?? old.displayName,
      pronouns: change.pronouns ?? old.pronouns,
      previousNames: [...old.previousNames],
    };
    const accent = change.accent === undefined ? old.accent : change.accent ?? undefined;
    const monogram = change.monogram === undefined ? old.monogram : change.monogram ?? undefined;
    if (accent !== undefined) next.accent = accent;
    if (monogram !== undefined) next.monogram = monogram;
    const timeZone = change.timeZone === undefined ? old.timeZone : change.timeZone ?? undefined;
    if (timeZone !== undefined) next.timeZone = timeZone;
    if (next.displayName !== old.displayName) {
      next.previousNames.push({ name: old.displayName, until: new Date().toISOString().slice(0, 10) });
    }
    checkProfile(next);
    this.db.prepare("UPDATE users SET profile = ? WHERE id = ?").run(JSON.stringify(next), current.id);
    return next;
  }

  /** Administrators see everyone; other users see themselves. */
  listUsers(actor: User): User[] {
    const all = this.all();
    return this.get(actor.id)?.admin ? all : all.filter((u) => u.id === actor.id);
  }

  /** Every user, for the operator's admin commands. */
  all(): User[] {
    return (this.db.prepare(`SELECT ${COLUMNS} FROM users ORDER BY created_at, login`).all() as Row[]).map(toUser);
  }

  find(login: string): User | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM users WHERE login = ?`).get(login.trim()) as Row | undefined;
    return row && toUser(row);
  }

  get(id: string): User | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM users WHERE id = ?`).get(id) as Row | undefined;
    return row && toUser(row);
  }

  /**
   * The user's user.db, migrated to this release's schema the first time in
   * this process. The user must be unlocked (Locked if not). One connection
   * per user is opened at first use and shared by every caller until the
   * user is locked (Keyring.onLock) or deleted: callers never close it.
   */
  userDb(userId: string): UserDb {
    const key = this.keyring.userKey(userId);
    const open = this.userDbs.get(userId);
    if (open?.open) return open;
    const db = openEncrypted(join(this.userDir(userId), "user.db"), { raw: key });
    if (!this.migrated.has(userId)) {
      try { migrate(db, "user"); } catch (err) { db.close(); throw err; }
      this.migrated.add(userId);
    }
    this.userDbs.set(userId, db);
    return db;
  }

  /** Closes the user's shared user.db, if open. At Lock (through Keyring.onLock) and when the user is deleted. */
  closeUserDb(userId: string): void {
    this.userDbs.get(userId)?.close();
    this.userDbs.delete(userId);
  }

  /**
   * Deletes a user (DESIGN.md, "Deleting a user"), as another administrator:
   * their row, with the wrapped key and its recovery copy, and every self.db
   * row naming them, in one transaction with secure delete on. Their folder
   * (pools, user.db, home) is then unreadable, since no copy of the key is
   * left, and waits in `delete.pending` for `removeUserFiles`. Their running
   * work must be stopped, their key dropped and their home unmounted first.
   */
  deleteUser(actor: User, target: User): void {
    const id = this.checkDelete(actor, target).id, db = this.db;
    this.closeUserDb(id);
    const secure = db.pragma("secure_delete", { simple: true });
    db.pragma("secure_delete = ON");
    try {
      db.transaction(() => {
        db.prepare("DELETE FROM users WHERE id = ?").run(id);
        db.prepare("DELETE FROM user_links WHERE a = ? OR b = ?").run(id, id);
        db.prepare("DELETE FROM thread_shares WHERE from_user = ? OR to_user = ?").run(id, id);
        // PersonaProposals records the sender as `user:<id>`.
        db.prepare("DELETE FROM persona_proposals WHERE sent_by = 'user:' || ?").run(id);
        // A password they set for someone keeps its date, so that user is still told, without naming them.
        db.prepare("UPDATE users SET password_set_by = NULL WHERE password_set_by = ?").run(id);
        db.prepare("DELETE FROM workspace_paths WHERE user_id = ?").run(id);
        // A redirect only this user still had to apply goes with their row, as their next sync would have dropped it.
        const redirects = db.prepare("SELECT from_id FROM redirect_pending WHERE user = ?").all(id) as { from_id: string }[];
        db.prepare("DELETE FROM redirect_pending WHERE user = ?").run(id);
        const unused = db.prepare("DELETE FROM offering_redirects WHERE from_id = ? AND NOT EXISTS (SELECT 1 FROM redirect_pending WHERE from_id = ?)");
        for (const r of redirects) unused.run(r.from_id, r.from_id);
        db.prepare("DELETE FROM shared_refs WHERE user = ?").run(id);
        db.prepare("DELETE FROM shared_refs_indexed WHERE user = ?").run(id);
        db.prepare("DELETE FROM host_pins WHERE user = ?").run(id);
        for (const key of ["wipe.pending", "wipe.home"]) setList(db, key, getList(db, key).filter((x) => x !== id));
        setList(db, DELETE_PENDING, [...new Set([...getList(db, DELETE_PENDING), id])]);
      })();
    } finally {
      db.pragma(`secure_delete = ${secure ? "ON" : "OFF"}`);
    }
    this.migrated.delete(id);
  }

  /** Refuses a delete the rules don't allow: only an administrator, never themself. Since the actor is another administrator, one always remains. */
  checkDelete(actor: User, target: User): User {
    if (!this.get(actor.id)?.admin) throw new Forbidden("only an administrator can delete a user");
    const current = this.get(target.id);
    if (!current) throw new Error(`no such user: ${target.login}`);
    if (current.id === actor.id) throw new Forbidden("you can't delete yourself");
    return current;
  }

  /** Deleted users whose folder is still on disk. */
  pendingDeletes(): string[] {
    return getList(this.db, DELETE_PENDING);
  }

  /**
   * Removes a deleted user's folder and clears their mark. Their home must be unmounted. The folder holds their
   * encrypted home, so it can be hundreds of thousands of files: it goes on a worker thread (removeTrees).
   */
  async removeUserFiles(userId: string): Promise<void> {
    if (this.get(userId)) throw new Error("this user hasn't been deleted");
    this.closeUserDb(userId);
    forgetVectors(this.userDir(userId) + "/");
    await removeTrees([this.userDir(userId)]);
    setList(this.db, DELETE_PENDING, getList(this.db, DELETE_PENDING).filter((x) => x !== userId));
  }

  private adminCount(): number {
    return (this.db.prepare("SELECT count(*) AS n FROM users WHERE admin = 1").get() as { n: number }).n;
  }
}
