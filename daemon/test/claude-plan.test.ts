import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Locked, type ClaudePlanDirs } from "@lyrica/core";
import { useClaudePlanHome } from "@lyrica/extension";
import { describe, expect, it } from "vitest";
import { fakeClaude, recorded } from "../../extension/test/fake-claude.ts";
import type { ClaudePlanStatus, EndpointInfo, PlanSignInStarted } from "../src/api.ts";
import { browser, daemon, login, runtime } from "./helpers.ts";

// The Claude plan's routes (docs/models.md, "Claude on the user's plan"):
// sign-in through Claude Code's own command, Plain prompt, Sign out and
// Remove. A stand-in plays Claude Code (extension/test/fake-claude.ts).

function planDirs(): ClaudePlanDirs {
  const root = join(realpathSync(mkdtempSync(join(tmpdir(), "lyricad-claude-plan-"))), "claude-plan");
  const d = { config: join(root, "config"), sessions: join(root, "sessions"), work: join(root, "work"), tmp: join(root, "tmp") };
  for (const p of Object.values(d)) mkdirSync(p, { recursive: true, mode: 0o700 });
  return d;
}

describe("the Claude plan's routes", () => {
  it("sign in with the code Claude Code asks for, keep Plain prompt, sign out and remove, and say when the home isn't mounted", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const u = `/api/u/${rt.ada.id}`;

    // While the home isn't mounted Claude Code has no folder to run in (a runner with gocryptfs mounts it, so lock it here).
    useClaudePlanHome(() => { throw new Locked("the home workspace is not mounted"); }, fakeClaude(join(realpathSync(mkdtempSync(join(tmpdir(), "lyricad-claude-locked-"))), "record.jsonl")));
    const locked = await ada.post<{ error: string }>(`${u}/plans/sign-in`, { plan: "claude", name: "Claude" });
    expect([locked.status, locked.body.error]).toEqual([409, "the home workspace is not mounted"]);

    const dirs = planDirs();
    const record = join(realpathSync(mkdtempSync(join(tmpdir(), "lyricad-claude-record-"))), "record.jsonl");
    useClaudePlanHome(() => dirs, fakeClaude(record));
    expect((await ada.get<ClaudePlanStatus>(`${u}/plans/claude`)).body).toEqual({ installed: true });

    const started = await ada.post<PlanSignInStarted>(`${u}/plans/sign-in`, { plan: "claude", name: "Claude" });
    expect(started.status).toBe(200);
    expect(started.body.url).toBe("https://claude.com/cai/oauth/authorize?code=true&state=made-up");
    const refused = await ada.post<{ error: string }>(`${u}/plans/sign-in/${started.body.id}`, { code: "bad-code" });
    expect([refused.status, refused.body.error]).toEqual([400, "Claude Code refused the sign-in: OAuth error: Invalid code"]);

    const again = await ada.post<PlanSignInStarted>(`${u}/plans/sign-in`, { plan: "claude", name: "Claude" });
    const made = await ada.post<EndpointInfo>(`${u}/plans/sign-in/${again.body.id}`, { code: "good-code#state" });
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({ api: "claude", kind: "cloud", shared: false, planAccount: "ada@example.com" });
    expect(made.body.signedOut).toBeUndefined();
    expect(made.body.plainPrompt).toBeUndefined();
    expect(made.body.models.length).toBeGreaterThan(0);
    const id = made.body.id;

    const plain = await ada.patch<EndpointInfo>(`${u}/endpoints/${id}`, { plainPrompt: true });
    expect(plain.body.plainPrompt).toBe(true);
    expect((await ada.patch<EndpointInfo>(`${u}/endpoints/${id}`, { plainPrompt: false })).body.plainPrompt).toBeUndefined();

    const out = await ada.post<EndpointInfo>(`${u}/endpoints/${id}/sign-out`, {});
    expect(out.body).toMatchObject({ id, signedOut: true });
    expect(recorded(record).filter((r) => r.args?.join(" ") === "auth logout")).toHaveLength(1);

    expect((await ada.del(`${u}/endpoints/${id}`)).status).toBe(200);
    expect(recorded(record).filter((r) => r.args?.join(" ") === "auth logout")).toHaveLength(2);
  });

  it("remove a plan on a server without Claude Code, and one signed out while the home isn't mounted", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const u = `/api/u/${rt.ada.id}`, dirs = planDirs(), credential = join(dirs.config, ".credentials.json");
    const program = fakeClaude(join(realpathSync(mkdtempSync(join(tmpdir(), "lyricad-claude-gone-"))), "record.jsonl"));
    const signIn = async () => {
      useClaudePlanHome(() => dirs, program);
      const started = await ada.post<PlanSignInStarted>(`${u}/plans/sign-in`, { plan: "claude", name: "Claude" });
      return (await ada.post<EndpointInfo>(`${u}/plans/sign-in/${started.body.id}`, { code: "good-code#state" })).body.id;
    };
    const first = await signIn();
    useClaudePlanHome(() => dirs, `${program}-gone`);
    expect((await ada.del(`${u}/endpoints/${first}`)).status).toBe(200);
    expect(existsSync(credential)).toBe(false);

    const second = await signIn();
    const locked = () => useClaudePlanHome(() => { throw new Locked("the home workspace is not mounted"); }, program);
    locked();
    expect((await ada.del(`${u}/endpoints/${second}`)).status).toBe(409);
    useClaudePlanHome(() => dirs, program);
    expect((await ada.post(`${u}/endpoints/${second}/sign-out`, {})).status).toBe(200);
    locked();
    expect((await ada.del(`${u}/endpoints/${second}`)).status).toBe(200);
  });
});
