// Settings backup and import (docs/daemon.md, "Settings backup"): a sealed file brings connections back with their
// secrets, a file without secrets holds none, a wrong passphrase or a changed file saves nothing, and the
// server's file and its identity are an administrator's to restore.
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { SettingsFileHeader, SettingsImported } from "../src/api.ts";
import { browser, daemon, login, runtime } from "./helpers.ts";

const PASSPHRASE = "correct horse battery";
const KEY = "sk-test-0000-not-a-real-key";
const MACHINE_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nnot-a-real-key\n-----END OPENSSH PRIVATE KEY-----";

async function setup() {
  const rt = await runtime();
  const { d, base, logs } = await daemon(rt);
  await browser(base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(base, "ada", "pw");
  const sam = await login(base, "sam", "pw2");
  const db = <T>(userId: string, fn: (db: ReturnType<NonNullable<typeof d.services>["users"]["userDb"]>) => T): T => {
    const opened = d.services!.users.userDb(userId);
    return fn(opened);
  };
  /** An endpoint with a key and one model, a preset that picks the model, and a machine. */
  const seed = (userId: string, ids = { endpoint: "11111111-aaaa-4aaa-8aaa-111111111111", offering: "22222222-bbbb-4bbb-8bbb-222222222222" }) => db(userId, (u) => {
    u.prepare("INSERT INTO endpoints (id, name, kind, api, base_url, api_key, created_at) VALUES (?, 'Garden box', 'local', 'openai', 'http://10.0.0.5:8080/v1', ?, '2026-01-01T00:00:00Z')").run(ids.endpoint, KEY);
    u.prepare("INSERT INTO offerings (id, endpoint, model, manual, created_at) VALUES (?, ?, 'tomato-7b', 1, '2026-01-01T00:00:00Z')").run(ids.offering, ids.endpoint);
    u.prepare("INSERT INTO model_presets (id, name, scope, entries, updated_at) VALUES ('33333333-cccc-4ccc-8ccc-333333333333', 'Evenings', 'general', ?, '2026-01-01T00:00:00Z')").run(JSON.stringify({ chat: { offering: ids.offering } }));
    u.prepare("INSERT INTO machines (name, host, port, username, private_key, host_key) VALUES ('shed', '10.0.0.9', 22, 'ada', ?, 'SHA256:test')").run(MACHINE_KEY);
    return ids;
  });
  const wipe = (userId: string) => db(userId, (u) => { for (const t of ["offerings", "endpoints", "machines"]) u.prepare(`DELETE FROM ${t}`).run(); u.prepare("DELETE FROM model_presets WHERE builtin IS NULL").run(); });
  const u = `/api/u/${rt.ada.id}`, su = `/api/u/${rt.sam.id}`;
  const text = (file: Buffer) => gunzipSync(file).toString("utf8");
  const header = (file: Buffer) => JSON.parse(text(file).split("\n")[0]!) as SettingsFileHeader & { t: string };
  const send = (who: typeof ada, path: string, file: Buffer, more: Record<string, unknown> = {}) => who.post<SettingsImported & { error?: string }>(path, { file: file.toString("base64"), parts: header(file).parts, ...more });
  return { rt, d, logs, ada, sam, u, su, db, seed, wipe, text, header, send };
}

describe("settings backup", () => {
  it("won't move a saved Claude Console key to a Custom endpoint during a secrets-free import", async () => {
    const { rt, ada, sam, u, su, db, seed, send } = await setup();
    seed(rt.ada.id);
    const file = (await ada.bytes("POST", `${u}/settings/export`, { parts: ["endpoints"], secrets: false })).bytes;
    db(rt.sam.id, (x) => x.prepare("INSERT INTO endpoints (id, name, kind, api, base_url, api_key, created_at) VALUES ('44444444-dddd-4ddd-8ddd-444444444444', 'Garden box', 'cloud', 'claude-console', 'https://api.anthropic.com/v1', ?, '2026-01-01T00:00:00Z')").run(KEY));
    const importing = await send(sam, `${su}/settings/import`, file);
    expect(importing.status).toBe(400);
    expect(importing.body.error).toContain("Rename the endpoint here before importing");
    expect(db(rt.sam.id, (x) => x.prepare("SELECT api, base_url, api_key FROM endpoints").all())).toEqual([{ api: "claude-console", base_url: "https://api.anthropic.com/v1", api_key: KEY }]);
  });

  it("names the endpoint whose name is another one's here, and saves nothing", async () => {
    const { rt, ada, u, db, seed, send } = await setup();
    seed(rt.ada.id);
    const file = (await ada.bytes("POST", `${u}/settings/export`, { parts: ["endpoints"], secrets: false })).bytes;
    db(rt.ada.id, (x) => {
      x.prepare("UPDATE endpoints SET name = 'Old box' WHERE name = 'Garden box'").run();
      x.prepare("INSERT INTO endpoints (id, name, kind, api, base_url, created_at) VALUES ('44444444-dddd-4ddd-8ddd-444444444444', 'Garden box', 'local', 'openai', 'http://10.0.0.6:8080/v1', '2026-01-01T00:00:00Z')").run();
    });
    const importing = await send(ada, `${u}/settings/import`, file);
    expect(importing.status).toBe(400);
    expect(importing.body.error).toContain("Another endpoint here has the name “Garden box”");
    expect(db(rt.ada.id, (x) => x.prepare("SELECT name FROM endpoints WHERE base_url LIKE 'http://10.0.0.%' ORDER BY name").all())).toEqual([{ name: "Garden box" }, { name: "Old box" }]);
  });

  it("leaves a Claude plan's sign-in as it is here, whatever a file says of it", async () => {
    const { rt, ada, u, db, text, send } = await setup();
    db(rt.ada.id, (x) => x.prepare("INSERT INTO endpoints (id, name, kind, api, base_url, api_key, created_at) VALUES ('66666666-ffff-4fff-8fff-666666666666', 'Claude', 'cloud', 'claude', 'https://api.anthropic.com', 'signed-in', '2026-01-01T00:00:00Z')").run());
    const file = (await ada.bytes("POST", `${u}/settings/export`, { parts: ["endpoints"], secrets: false })).bytes;
    expect(text(file)).not.toContain("signed-in");
    expect((await send(ada, `${u}/settings/import`, file)).status).toBe(200);
    expect(db(rt.ada.id, (x) => x.prepare("SELECT api_key FROM endpoints WHERE api = 'claude'").get())).toEqual({ api_key: "signed-in" });
  });

  it("a sealed file hides everything but its facts and brings connections back with their secrets", async () => {
    const { rt, logs, ada, u, db, seed, wipe, text, header, send } = await setup();
    const ids = seed(rt.ada.id);
    const parts = (await ada.get<{ parts: string[] }>(`${u}/settings/export`)).body.parts;
    expect(parts).toEqual(expect.arrayContaining(["profile", "models", "endpoints", "machines"]));
    expect((await ada.bytes("POST", `${u}/settings/export`, { parts, passphrase: "short" })).status).toBe(400);
    const made = await ada.bytes("POST", `${u}/settings/export`, { parts, passphrase: PASSPHRASE });
    expect(made.status).toBe(200);
    const file = made.bytes;
    expect(header(file)).toMatchObject({ t: "lyrica", format: 1, kind: "settings", scope: "user", secrets: true, endpoints: 1, hosts: 0 });
    // Looked for outside the sealed data: random base64 holds a short word like "Ada" now and then.
    const clear = text(file).replace(/"data":"[A-Za-z0-9+/=]*"/g, '"data":""');
    expect(clear).not.toBe(text(file));
    for (const hidden of [KEY, "Garden box", "10.0.0.5", "shed", "Evenings", "Ada"]) expect(clear).not.toContain(hidden);

    wipe(rt.ada.id);
    const wrong = await send(ada, `${u}/settings/import`, file, { passphrase: "not the passphrase" });
    expect([wrong.status, wrong.body.error]).toEqual([400, "Wrong passphrase for this file."]);
    const cut = await send(ada, `${u}/settings/import`, gzipSync(text(file).replace(/"data":"(.{8})/, (_, s: string) => `"data":"${s.split("").reverse().join("")}`)), { passphrase: PASSPHRASE });
    expect([cut.status, cut.body.error]).toEqual([400, "File is cut off."]);
    expect(db(rt.ada.id, (x) => x.prepare("SELECT count(*) AS n FROM endpoints").get())).toEqual({ n: 0 });

    const back = await send(ada, `${u}/settings/import`, file, { passphrase: PASSPHRASE });
    expect(back.status).toBe(200);
    expect(back.body).toMatchObject({ endpoints: 1, hosts: 0, skipped: 0 });
    db(rt.ada.id, (x) => {
      expect(x.prepare("SELECT id, api_key FROM endpoints WHERE name = 'Garden box'").get()).toEqual({ id: ids.endpoint, api_key: KEY });
      expect(x.prepare("SELECT private_key FROM machines WHERE name = 'shed'").get()).toEqual({ private_key: MACHINE_KEY });
      expect(JSON.parse((x.prepare("SELECT entries FROM model_presets WHERE name = 'Evenings'").get() as { entries: string }).entries)).toEqual({ chat: { offering: ids.offering } });
    });
    for (const secret of [KEY, PASSPHRASE]) expect(logs.join("\n")).not.toContain(secret);
  });

  it("a file without secrets holds none, keeps the keys already here, and points a preset at this server's own copy of a model", async () => {
    const { rt, d, ada, sam, u, su, db, seed, text, header, send } = await setup();
    const ids = seed(rt.ada.id);
    // The user's own command rules travel in New threads.
    const rules = [{ prefix: "npm publish", decision: "ask" }];
    await ada.put(`${u}/command-rules`, rules);
    const parts = (await ada.get<{ parts: string[] }>(`${u}/settings/export`)).body.parts;
    const file = (await ada.bytes("POST", `${u}/settings/export`, { parts, secrets: false })).bytes;
    expect(header(file)).toMatchObject({ secrets: false });
    expect(header(file).sealed).toBeUndefined();
    expect(text(file)).toContain("Garden box");
    for (const secret of [KEY]) expect(text(file)).not.toContain(secret);

    // The other user already has the same endpoint and model under other IDs, with a key of their own.
    const theirs = { endpoint: "44444444-dddd-4ddd-8ddd-444444444444", offering: "55555555-eeee-4eee-8eee-555555555555" };
    db(rt.sam.id, (x) => {
      x.prepare("INSERT INTO endpoints (id, name, kind, api, base_url, api_key, created_at) VALUES (?, 'Garden box', 'local', 'openai', 'http://10.0.0.6:8080/v1', 'their-own-key', '2026-01-01T00:00:00Z')").run(theirs.endpoint);
      x.prepare("INSERT INTO offerings (id, endpoint, model, manual, created_at) VALUES (?, ?, 'tomato-7b', 1, '2026-01-01T00:00:00Z')").run(theirs.offering, theirs.endpoint);
    });
    const done = await send(sam, `${su}/settings/import`, file, { parts: parts.filter((p) => p !== "profile") });
    expect(done.status).toBe(200);
    // The machine's key didn't travel, so the machine is left out and said so.
    expect(done.body).toMatchObject({ endpoints: 1, skipped: 1 });
    db(rt.sam.id, (x) => {
      expect(x.prepare("SELECT id, base_url, api_key FROM endpoints").all()).toEqual([{ id: theirs.endpoint, base_url: "http://10.0.0.5:8080/v1", api_key: "their-own-key" }]);
      expect(x.prepare("SELECT id FROM offerings").all()).toEqual([{ id: theirs.offering }]);
      expect(JSON.parse((x.prepare("SELECT entries FROM model_presets WHERE name = 'Evenings'").get() as { entries: string }).entries)).toEqual({ chat: { offering: theirs.offering } });
      expect(x.prepare("SELECT count(*) AS n FROM machines").get()).toEqual({ n: 0 });
    });
    expect(ids.endpoint).not.toBe(theirs.endpoint);
    expect((await sam.get(`${su}/command-rules`)).body).toEqual(rules);
    // The profile wasn't asked for, so the other user's name is their own still.
    expect(d.services!.users.get(rt.sam.id)!.profile.displayName).toBe("Sam");
  });

  it("Models alone point at this server's own copy of a model, and leave a list alone whose model isn't here", async () => {
    const { rt, ada, sam, u, su, db, seed, send } = await setup();
    const { endpoint, offering } = seed(rt.ada.id);
    const other = "77777777-aaaa-4aaa-8aaa-777777777777", shared = "88888888-bbbb-4bbb-8bbb-888888888888", mine = "55555555-eeee-4eee-8eee-555555555555";
    const lists = (...ids: string[]) => JSON.stringify({ chat: ids.map((offeringId) => ({ offeringId })) });
    db(rt.ada.id, (x) => {
      x.prepare("INSERT INTO offerings (id, endpoint, model, manual, created_at) VALUES (?, ?, 'basil-3b', 1, '2026-01-01T00:00:00Z')").run(other, endpoint);
      // The other model is only on the first server; the last is the server's own, which a user's file can't know more of.
      x.prepare("UPDATE model_presets SET entries = ? WHERE name = 'Evenings'").run(lists(offering, other, shared));
      x.prepare("INSERT OR REPLACE INTO model_columns (column, preset, entries) VALUES ('general', NULL, ?)").run(lists(other));
      for (const id of [offering, other]) x.prepare("INSERT INTO starred_offerings (offering) VALUES (?)").run(id);
    });
    const file = (await ada.bytes("POST", `${u}/settings/export`, { parts: ["models", "endpoints"], secrets: false })).bytes;
    db(rt.sam.id, (x) => {
      x.prepare("INSERT INTO endpoints (id, name, kind, api, base_url, api_key, created_at) VALUES ('44444444-dddd-4ddd-8ddd-444444444444', 'Garden box', 'local', 'openai', 'http://10.0.0.6:8080/v1', 'their-own-key', '2026-01-01T00:00:00Z')").run();
      x.prepare("INSERT INTO offerings (id, endpoint, model, manual, created_at) VALUES (?, '44444444-dddd-4ddd-8ddd-444444444444', 'tomato-7b', 1, '2026-01-01T00:00:00Z')").run(mine);
      x.prepare("INSERT OR REPLACE INTO model_columns (column, preset, entries) VALUES ('general', NULL, ?)").run(lists(mine));
    });
    const done = await send(sam, `${su}/settings/import`, file, { parts: ["models"] });
    expect(done.body).toMatchObject({ skipped: 3 });
    db(rt.sam.id, (x) => {
      expect(x.prepare("SELECT entries FROM model_presets WHERE name = 'Evenings'").get()).toEqual({ entries: lists(mine, shared) });
      expect(x.prepare("SELECT entries FROM model_columns WHERE column = 'general'").get()).toEqual({ entries: lists(mine) });
      expect(x.prepare("SELECT offering FROM starred_offerings").all()).toEqual([{ offering: mine }]);
      expect(x.prepare("SELECT base_url FROM endpoints").all()).toEqual([{ base_url: "http://10.0.0.6:8080/v1" }]);
    });
  });

  it("the server's file is an administrator's, and the server's identity is restored only when asked for", async () => {
    const { d, ada, sam, u, su, header, send } = await setup();
    const self = d.keyring.self();
    self.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('web.searxng', 'http://ada:secret-word@10.0.0.7:8888')").run();
    expect((await sam.get(`${su}/admin/settings/export`)).status).toBe(403);
    const parts = (await ada.get<{ parts: string[] }>(`${u}/admin/settings/export`)).body.parts;
    expect(parts).toEqual(expect.arrayContaining(["name", "identity", "search"]));
    const file = (await ada.bytes("POST", `${u}/admin/settings/export`, { parts, passphrase: PASSPHRASE })).bytes;
    expect(header(file)).toMatchObject({ kind: "settings", scope: "server" });
    // No host was ever paired, so the export made the server's identity.
    const old = self.prepare("SELECT key FROM host_identity").get() as { key: string };
    expect(old.key).toContain("PRIVATE KEY");
    const open = (await ada.bytes("POST", `${u}/admin/settings/export`, { parts, secrets: false })).bytes;
    expect(header(open).parts).not.toContain("identity");
    expect(gunzipSync(open).toString("utf8")).not.toContain("secret-word");

    const asUser = await send(ada, `${u}/settings/import`, file, { passphrase: PASSPHRASE });
    expect([asUser.status, asUser.body.error]).toEqual([400, "Server settings file. Imported by an administrator in Administration."]);
    expect((await send(sam, `${su}/admin/settings/import`, file, { passphrase: PASSPHRASE })).status).toBe(403);

    self.prepare("UPDATE host_identity SET key = 'new-key', cert = 'new-cert'").run();
    self.prepare("DELETE FROM settings WHERE key = 'web.searxng'").run();
    expect((await send(ada, `${u}/admin/settings/import`, file, { passphrase: PASSPHRASE })).status).toBe(200);
    expect(self.prepare("SELECT key FROM host_identity").get()).toEqual({ key: "new-key" });
    expect(self.prepare("SELECT value FROM settings WHERE key = 'web.searxng'").get()).toEqual({ value: "http://ada:secret-word@10.0.0.7:8888" });
    expect((await send(ada, `${u}/admin/settings/import`, file, { passphrase: PASSPHRASE, identity: true })).status).toBe(200);
    expect(self.prepare("SELECT key FROM host_identity").get()).toEqual(old);
  });
});
