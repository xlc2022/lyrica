import { afterEach, expect, it } from "vitest";
import { PushStore, migrate } from "../src/index.ts";
import { openEncrypted } from "../src/db.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratchDb = () => { const dir = mkdtempSync(join(tmpdir(), "lyrica-push-")); dirs.push(dir); return openEncrypted(join(dir, "user.db"), { raw: Buffer.alloc(32, 7) }); };

it("keeps durable text-free delivery IDs", () => {
  const db = scratchDb();
  migrate(db, "user");
  const store = new PushStore(db);
  store.save({ url: "https://receiver.example/secret", token: "secret", link: false, origin: "https://app.example" });
  expect(new PushStore(db).settings()?.token).toBe("secret");
  store.sent(["question:1"], 100);
  expect(new PushStore(db).pending(["question:1", "question:2"], 200)).toEqual(["question:2"]);
  store.pending([], 300);
  expect(store.pending(["question:1"], 400)).toEqual(["question:1"]);
  store.sent(["question:1"], 100);
  expect(store.pending(["question:1"], 31 * 86400_000)).toEqual(["question:1"]);
  store.off();
  expect(store.settings()).toBeUndefined();
  db.close();
});
