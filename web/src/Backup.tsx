// Settings backup (docs/ux.md §6, "Backing up settings"): Export… and Import… in the Backup section of Settings
// (the user's own settings) and of Administration (the server's). Both open their fields in place, as Change
// passphrase… does. The browser reads only a file's first line; lyricad reads the rest.
import { useEffect, useRef, useState } from "react";
import { errorFrom, get, HttpError, post, u, type SettingsExportInfo, type SettingsFileHeader, type SettingsImported, type SettingsScope } from "./api.ts";
import { her } from "./name.ts";
import { Icon } from "./icons.tsx";
import { Section } from "./Panel.tsx";
import { firstLine, save } from "./Transfer.tsx";
import { ErrorText } from "./ui.tsx";

/** The newest settings file this build reads (core's SETTINGS_FORMAT). */
const FORMAT = 1;
/** The shortest passphrase an export takes (core's BACKUP_PASSPHRASE_MIN). */
const PASSPHRASE_MIN = 12;
/** The largest file lyricad reads (daemon's SETTINGS_FILE_LIMIT). */
const FILE_LIMIT = 24 * 1024 * 1024;

const LABELS: Record<SettingsScope, Record<string, string>> = {
  user: {
    profile: "Profile and appearance", models: "Models and tasks", endpoints: "Endpoints and hosts", threads: "New threads", sleep: "Sleep", machines: "Machines",
    git: "Git accounts", mcp: "MCP servers", agents: "Claude Code and Codex", push: "Push", skills: "Skills",
  },
  server: { name: "Agent name and persona", sleep: "Sleep", endpoints: "Endpoints and hosts", identity: "Server identity", search: "Web search", web: "Web access" },
};
/** Parts that are nothing but a secret: a file without secrets has none of them. */
const SECRET_ONLY = new Set(["agents", "push", "identity"]);
const IDENTITY_HINT = "For a server that replaces the one this file came from. Model hosts then work without pairing again. Two running servers must not share one.";

const plural = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;
const list = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
/** What a file or an import holds, counted: its endpoints, its hosts, and how many other parts. */
function counted(h: { parts: string[]; endpoints: number; hosts: number }): string[] {
  const others = h.parts.filter((p) => p !== "endpoints" || (!h.endpoints && !h.hosts)).length;
  return [...(h.endpoints ? [plural(h.endpoints, "endpoint")] : []), ...(h.hosts ? [plural(h.hosts, "host")] : []), ...(others ? [`${plural(others, "other part")}`] : [])];
}

/** A settings file handed over from the sidebar's drop or the thread list's Import…, for the Backup section that opens next. */
let handed: { file: File; header: SettingsFileHeader } | undefined;
export function handSettingsFile(file: File, header: SettingsFileHeader): void { handed = { file, header }; }

/** A settings file's first line, or the sentence that says why it can't be imported here. */
export async function settingsHeader(file: File): Promise<SettingsFileHeader> {
  const h = (await firstLine(file)) as Partial<SettingsFileHeader>;
  if (h.kind !== "settings") throw new Error("This file holds a thread or project. Import it from the thread list.");
  if (typeof h.format !== "number" || h.format > FORMAT) throw new Error("This file is from a newer Lyrica.");
  if ((h.scope !== "user" && h.scope !== "server") || !Array.isArray(h.parts)) throw new Error("This isn't a Lyrica file.");
  return h as SettingsFileHeader;
}

const base64 = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onerror = () => reject(new Error("This browser couldn't read the file."));
  reader.onload = () => resolve(String(reader.result).replace(/^[^,]*,/, ""));
  reader.readAsDataURL(file);
});

function Parts({ scope, parts, on, disabled, onChange }: { scope: SettingsScope; parts: string[]; on: Set<string>; disabled?: (part: string) => boolean; onChange: (next: Set<string>) => void }) {
  return (
    <fieldset className="backup-parts">
      <legend className="sr-only">Parts</legend>
      {parts.map((p) => (
        <label key={p} className="check">
          <input type="checkbox" checked={on.has(p) && !disabled?.(p)} disabled={disabled?.(p)} onChange={(e) => { const next = new Set(on); if (e.target.checked) next.add(p); else next.delete(p); onChange(next); }} /> {LABELS[scope][p] ?? p}
        </label>
      ))}
    </fieldset>
  );
}

export function BackupSection({ userId, scope }: { userId: string; scope: SettingsScope }) {
  const at = scope === "user" ? u(userId, "settings") : u(userId, "admin", "settings");
  const [mode, setMode] = useState<"idle" | "export" | "import">("idle");
  const [status, setStatus] = useState("");
  const [incoming, setIncoming] = useState<{ file: File; header: SettingsFileHeader }>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (handed?.header.scope !== scope) return;
    setIncoming(handed); setMode("import"); setStatus("");
    handed = undefined;
  }, [scope]);
  const choose = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".lyrica";
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return;
      setError(""); setStatus("");
      settingsHeader(file).then((header) => {
        if (header.scope !== scope) throw new Error(header.scope === "server" ? "This is a server's settings file. An administrator imports it in Administration." : "This is a user's settings file. Import it in Settings.");
        if (file.size > FILE_LIMIT) throw new Error("That file is too large.");
        setIncoming({ file, header }); setMode("import");
      }).catch((e: Error) => setError(e.message));
    };
    input.click();
  };
  // Focus goes back to the button that opened the fields, so a keyboard user stays in place.
  const opener = useRef<"export" | "import">(undefined);
  const exportButton = useRef<HTMLButtonElement>(null), importButton = useRef<HTMLButtonElement>(null);
  const close = (said = "") => { opener.current = mode === "idle" ? undefined : mode; setMode("idle"); setIncoming(undefined); setStatus(said); };
  useEffect(() => {
    if (mode !== "idle" || !opener.current) return;
    (opener.current === "export" ? exportButton : importButton).current?.focus();
    opener.current = undefined;
  }, [mode]);
  return (
    <Section title="Backup">
      {mode === "idle" && (
        <>
          <div className="row backup-actions">
            <button ref={exportButton} type="button" className="sm" onClick={() => { setMode("export"); setStatus(""); setError(""); }}>Export…</button>
            <button ref={importButton} type="button" className="sm" onClick={choose}>Import…</button>
          </div>
          <ErrorText error={error} />
          {status && <p className="muted small" role="status">{status}</p>}
        </>
      )}
      {mode === "export" && <ExportForm at={at} scope={scope} onClose={close} />}
      {mode === "import" && incoming && <ImportForm at={at} scope={scope} file={incoming.file} header={incoming.header} onClose={close} />}
    </Section>
  );
}

function ExportForm({ at, scope, onClose }: { at: string; scope: SettingsScope; onClose: (said?: string) => void }) {
  const [parts, setParts] = useState<string[]>();
  const [on, setOn] = useState(new Set<string>());
  const [secrets, setSecrets] = useState(true);
  const [passphrase, setPassphrase] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { get<SettingsExportInfo>(`${at}/export`).then((i) => { setParts(i.parts); setOn(new Set(i.parts)); }, (e: Error) => setError(e.message)); }, [at]);
  const gone = (p: string) => !secrets && SECRET_ONLY.has(p);
  const chosen = (parts ?? []).filter((p) => on.has(p) && !gone(p));
  const ready = !!chosen.length && (!secrets || (passphrase.length >= PASSPHRASE_MIN && passphrase === again));
  const run = async () => {
    setBusy(true); setError("");
    try {
      const res = await fetch(`${at}/export`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ parts: chosen, secrets, ...(secrets ? { passphrase } : {}) }) });
      if (!res.ok) throw await errorFrom(res);
      save(await res.blob(), /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "lyrica-settings.lyrica");
      onClose("Exported.");
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ready && !busy) void run(); }}>
      {parts && <Parts scope={scope} parts={parts} on={on} disabled={gone} onChange={setOn} />}
      <label className="check" title="API keys, tokens, sign-ins and private keys. They travel only in an encrypted file.">
        <input type="checkbox" checked={secrets} onChange={(e) => setSecrets(e.target.checked)} /> Secrets
      </label>
      {secrets && (
        <>
          <label className="field"><span>Passphrase</span>
            <input type="password" autoComplete="new-password" autoFocus aria-describedby="backup-passphrase-rule" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
          </label>
          <p id="backup-passphrase-rule" className="backup-note">At least {PASSPHRASE_MIN} characters.</p>
          <label className="field"><span>Passphrase again</span>
            <input type="password" autoComplete="new-password" aria-describedby={again && again !== passphrase ? "backup-passphrase-differs" : undefined} value={again} onChange={(e) => setAgain(e.target.value)} />
          </label>
          {again && again !== passphrase && <p id="backup-passphrase-differs" className="backup-note" role="status">The two passphrases differ.</p>}
        </>
      )}
      <p>{secrets ? "The file is encrypted with this passphrase. Without it the file can't be opened." : "Please note exported settings are plaintext. API keys, tokens, sign-ins and private keys are left out."}</p>
      <ErrorText error={error} />
      <div className="row">
        <button className="primary" disabled={!ready || busy}>Export</button>
        <button type="button" onClick={() => onClose()}>Cancel</button>
      </div>
    </form>
  );
}

const STEPS = ["Reading the file", "Saving settings"];

function ImportForm({ at, scope, file, header, onClose }: { at: string; scope: SettingsScope; file: File; header: SettingsFileHeader; onClose: (said?: string) => void }) {
  const parts = header.parts.filter((p) => p !== "identity");
  const [on, setOn] = useState(new Set(parts));
  const [identity, setIdentity] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [step, setStep] = useState(-1);
  const [error, setError] = useState("");
  const exported = new Date(header.exportedAt);
  const ready = (on.size > 0 || identity) && (!header.sealed || !!passphrase);
  const run = async () => {
    setStep(0); setError("");
    try {
      const body = await base64(file);
      setStep(1);
      const done = await post<SettingsImported>(`${at}/import`, { file: body, parts: [...on, ...(identity ? ["identity"] : [])], identity, ...(header.sealed ? { passphrase } : {}) });
      const what = counted(done);
      onClose(`${what.length ? `Imported ${list(what)}.` : "Nothing was imported."}${done.skipped ? ` ${done.skipped.toLocaleString()} ${done.skipped === 1 ? "was left out. It needs a key" : "were left out. They need keys"} this file doesn't carry, or this server refused ${done.skipped === 1 ? "it" : "them"}.` : ""}`);
    } catch (e) {
      setStep(-1);
      setError(e instanceof HttpError && e.status === 413 ? "That file is too large." : (e as Error).message);
    }
  };
  if (step >= 0) {
    return (
      <div>
        <h3 className="backup-running">Importing</h3>
        <ol className="delete-steps" aria-live="polite">
          {STEPS.map((words, i) => (
            <li key={words} className={i < step ? "done" : i === step ? "now" : "next"} aria-current={i === step ? "step" : undefined}>
              {i === step ? <span className="spinner" role="status" aria-label="Working" /> : <span className="step-mark" aria-hidden="true">{i < step && <Icon name="check" />}</span>}
              {words}
            </li>
          ))}
        </ol>
      </div>
    );
  }
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ready) void run(); }}>
      <p className="mono import-facts">
        {[scope === "server" ? "Server settings" : "Settings", ...counted(header), ...(Number.isNaN(exported.getTime()) ? [] : [`exported ${exported.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`])].join(" · ")}
      </p>
      {header.sealed && (
        <label className="field"><span>Passphrase</span>
          <input type="password" autoComplete="off" autoFocus value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
        </label>
      )}
      <Parts scope={scope} parts={parts} on={on} onChange={setOn} />
      {header.parts.includes("identity") && (
        <label className="check" title={IDENTITY_HINT}>
          <input type="checkbox" checked={identity} onChange={(e) => setIdentity(e.target.checked)} /> Server identity
        </label>
      )}
      {identity && <p className="warn-text">Two running servers must not share one identity.</p>}
      {header.secrets && (on.has("endpoints") || on.has("agents")) && <p className="warn-text">Sign-ins in this file are for a move. If the server it came from keeps using them, one of the two is signed out.</p>}
      {header.secrets && on.has("search") && <p className="warn-text">A Mullvad configuration works on one server at a time.</p>}
      <p>Settings with the same name are replaced. Nothing is deleted.{!header.secrets && ` Keys and sign-ins already saved with ${her()} stay.`}</p>
      <ErrorText error={error} />
      <div className="row">
        <button className="primary" disabled={!ready}>Import</button>
        <button type="button" onClick={() => onClose()}>Cancel</button>
      </div>
    </form>
  );
}
