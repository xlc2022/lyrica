// Administration → Reset and Settings → Reset (docs/ux.md §6 "Wiping memory", and Settings' Sweep orphan data):
// Wipe memory… (everyone's) or Wipe my memory… (the user's own) opens a dialog
// with its sentence, Keep universal skills (ticked), an unticked box and the person's own password.
// While anything runs, the server sends it a stop and the dialog waits, showing
// what it is stopping, until the wipe can go ahead.
import { useEffect, useState } from "react";
import { get, HttpError, post, u, type CleanUpResult, type WipeBusy, type WipeResult } from "./api.ts";
import { Section, retryMinutes } from "./Panel.tsx";
import type { ShellContext } from "./Shell.tsx";
import { Dialog, ErrorText, useAction } from "./ui.tsx";

export const KIND: Record<WipeBusy["kind"], string> = { turn: "Reply", subagent: "Subagent", sleep: "Sleep" };
export const POOL = { general: "General", private: "Private" } as const;
export const POLL_MS = 1500;

/** `mine`: Settings' wipe of the user's own memory; otherwise Administration's wipe of everyone's. */
export function WipeSection({ ctx, mine }: { ctx: ShellContext; mine?: boolean }) {
  const [open, setOpen] = useState(false);
  const [wiped, setWiped] = useState<WipeResult>();
  return (
    <Section title="Reset">
      {mine && <CleanUp userId={ctx.user.id} />}
      <div className="row">
        <button type="button" className="danger" onClick={() => { setWiped(undefined); setOpen(true); }}>{mine ? "Wipe my memory…" : "Wipe memory…"}</button>
      </div>
      {wiped && <p className="meta">Memory wiped.{wiped.filesLeft && " Some thread files couldn't be deleted. The nightly sweep will try again."}</p>}
      {open && <WipeDialog userId={ctx.user.id} mine={!!mine} onCancel={() => setOpen(false)} onWiped={(r) => { setOpen(false); setWiped(r); }} />}
    </Section>
  );
}

/** Sweep orphan data (docs/ux.md §6 "Sweeping orphan data"): the nightly sweep of the user's own files, at once, then what it removed. */
function CleanUp({ userId }: { userId: string }) {
  const [run, busy, error] = useAction();
  const [done, setDone] = useState<CleanUpResult>();
  return (
    <>
      <div className="row">
        <button type="button" disabled={busy} onClick={() => { setDone(undefined); void run(async () => setDone(await post<CleanUpResult>(u(userId, "clean-up")))); }}
          title="Removes what deleted threads left behind, change snapshots older than 30 days and old subagent worktrees. It also runs every night.">
          {busy ? "Sweeping…" : "Sweep orphan data"}
        </button>
      </div>
      {done && <p className="meta" role="status">{cleanedUp(done)}</p>}
      <ErrorText error={error} />
    </>
  );
}

/** "Removed 3 folders and 12 snapshots.", naming only what there was, or "No orphan data found."; and that some of it couldn't go. */
export function cleanedUp(c: CleanUpResult): string {
  const n = (k: number, one: string, many: string) => (k ? `${k} ${k === 1 ? one : many}` : "");
  const parts = [n(c.folders, "folder", "folders"), n(c.worktrees, "worktree", "worktrees"), n(c.snapshots, "snapshot", "snapshots"), n(c.records, "change record", "change records")].filter(Boolean);
  const left = c.failed ? "Some orphan data couldn't be removed. The nightly sweep will try again." : "";
  if (!parts.length) return left || "No orphan data found.";
  return `Removed ${parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`}.${left && ` ${left}`}`;
}

function WipeDialog({ userId, mine, onCancel, onWiped }: { userId: string; mine: boolean; onCancel: () => void; onWiped: (r: WipeResult) => void }) {
  const [understood, setUnderstood] = useState(false);
  // Universal skills are procedures, not what was said: kept unless the person unticks them; project skills go.
  const [keepSkills, setKeepSkills] = useState(true);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Set once a stop went out: what is still running, polled until nothing is.
  const [stopping, setStopping] = useState<WipeBusy[] | undefined>();
  const path = mine ? u(userId, "me", "wipe") : u(userId, "admin", "wipe");

  useEffect(() => {
    if (!stopping?.length) return;
    const timer = setInterval(() => { void get<WipeResult>(path).then((r) => setStopping(r.busy)).catch(() => {}); }, POLL_MS);
    return () => clearInterval(timer);
  }, [path, stopping?.length]);

  const wipe = async () => {
    setBusy(true); setError("");
    try {
      const r = await post<WipeResult>(path, { password, understood, keepSkills });
      if (r.wiped) onWiped(r);
      else setStopping(r.busy);
    } catch (e) {
      const err = e as Error;
      if (err instanceof HttpError && err.status === 401) setError("Wrong password.");
      else if (err instanceof HttpError && err.status === 429) setError(`Too many tries. Try again in ${retryMinutes(err.message)} min.`);
      else setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const waiting = !!stopping?.length;
  return (
    <Dialog labelledBy="wipe-title" onCancel={onCancel} onSubmit={() => { if (!waiting && understood && password) void wipe(); }}>
      {stopping ? (
        <>
          <h2 id="wipe-title">{waiting ? (mine ? "Stopping your work" : "Stopping everything") : "Everything has stopped"}</h2>
          {waiting ? (
            <p className="wipe-wait"><span className="spinner" role="status" aria-label="Stopping" />{mine ? "A stop was sent to your running work." : "A stop was sent to everything running."} The wipe can go ahead once all of it has stopped.</p>
          ) : <p>Nothing is running now. The wipe can go ahead.</p>}
          {waiting && (
            <details className="wipe-busy">
              <summary><span className="num">{stopping.length}</span> running <span className="caret" aria-hidden="true">▾</span></summary>
              <ul>{stopping.map((b, i) => <li key={i}>{KIND[b.kind]} · {b.user}{b.pool ? ` · ${POOL[b.pool]}` : ""}</li>)}</ul>
            </details>
          )}
        </>
      ) : (
        <>
          <h2 id="wipe-title">{mine ? "Wipe your memory?" : "Wipe all memory?"}</h2>
          <p>{mine
            ? "Your threads, projects and memories in General and Private are deleted, with their thread files and project skills. Your password, endpoints, models and settings stay. This can't be undone."
            : "Every user's threads, projects and memories in General and Private are deleted, with their thread files and project skills. Users, passwords, endpoints, models and settings stay. This can't be undone."}</p>
          <label className="check" title="Project skills go with their projects."><input type="checkbox" checked={keepSkills} onChange={(e) => setKeepSkills(e.target.checked)} /> Keep universal skills</label>
          <label className="check"><input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} /> I understand this can't be undone</label>
          <label className="field"><span>Your password</span><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        </>
      )}
      <ErrorText error={error} />
      <div className="dlg-actions">
        <button type="button" onClick={onCancel}>Cancel</button>
        <button type="submit" className="danger primary" disabled={busy || waiting || !understood || !password}>Wipe memory</button>
      </div>
    </Dialog>
  );
}
