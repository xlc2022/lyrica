// Exporting and importing a thread or a project (docs/ux.md §6, "Exporting a thread or project" and "Importing a
// thread or project"): Markdown is saved at once, a Lyrica file after its dialog, and a chosen or dropped Lyrica file
// is imported after its own. The browser reads only the file's first line; lyricad reads the rest.
import { useEffect, useState } from "react";
import { get, HttpError, post, sentence, threadPath, u, type LyricaFileHeader, type Pool, type SettingsFileHeader, type ThreadExportCounting, type ThreadExportInfo, type ThreadImported, type ThreadImporting, type ThreadMarkdown, type ThreadSettings, type ThreadSummary } from "./api.ts";
import { agentName } from "./name.ts";
import { settingsHeader } from "./Backup.tsx";
import { ConfirmDialog, Dialog, ErrorText } from "./ui.tsx";
import { Icon } from "./icons.tsx";
import { ImportMemory, memoryFile } from "./Memory.tsx";

/** The one file format this build reads (core's BUNDLE_FORMAT). */
const FORMAT = 2;
/** How much of a file the browser reads to find its first line. */
const HEADER_LIMIT = 64 * 1024;
const POLL_MS = 700;

const UNITS = ["KiB", "MiB", "GiB", "TiB"];
/** A size in binary units, one decimal from 10 down: "812 KiB", "1.2 GiB". */
export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  let n = bytes / 1024, i = 0;
  while (n >= 1024 && i < UNITS.length - 1) { n /= 1024; i++; }
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${UNITS[i]}`;
}

const nameOf = (t: ThreadSummary) => t.title || (t.project ? "this project" : "this thread");
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function save(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

/** The one sentence both Export dialogs say (the owner's words, 2026-12-01). */
const PLAINTEXT = "Exported conversations are plaintext.";

/**
 * Export › Markdown: the conversation alone, saved at once; a private or local-only thread asks first. Renders
 * nothing until it has to ask.
 */
export function MarkdownExport({ userId, thread, onError, onClose }: { userId: string; thread: ThreadSummary; onError: (reason: string) => void; onClose: () => void }) {
  const base = threadPath(userId, thread.pool, thread.id);
  const [ask, setAsk] = useState(false);
  const [error, setError] = useState("");
  const run = async () => {
    const md = await post<ThreadMarkdown>(`${base}/export/markdown`);
    save(new Blob([md.markdown], { type: "text/markdown" }), md.name);
    onClose();
  };
  useEffect(() => {
    let active = true;
    void (async () => {
      const guarded = thread.pool === "private" || (await get<ThreadSettings>(`${base}/settings`)).localOnly;
      if (!active) return;
      if (guarded) setAsk(true); else await run();
    })().catch((e: Error) => { if (active) { onError(e.message); onClose(); } });
    return () => { active = false; };
  }, [base]);
  if (!ask) return null;
  return <ConfirmDialog title={`Export ${nameOf(thread)} as Markdown?`} confirm="Export" error={error} onCancel={onClose}
    onConfirm={() => void run().catch((e: Error) => setError(e.message))} sentence={PLAINTEXT} />;
}

/** Export › Lyrica file…: what goes in the file, then the browser's own download. */
export function ExportDialog({ userId, thread, onClose }: { userId: string; thread: ThreadSummary; onClose: () => void }) {
  const base = threadPath(userId, thread.pool, thread.id);
  const [info, setInfo] = useState<ThreadExportInfo>();
  const [error, setError] = useState("");
  const [memories, setMemories] = useState(true);
  const [files, setFiles] = useState(true);
  const [children, setChildren] = useState(true);
  const [count, setCount] = useState<ThreadExportCounting>();
  useEffect(() => {
    let active = true;
    // Export waits for the count: its progress, a thread at a time, until it answers.
    const timer = setInterval(() => { void get<ThreadExportCounting>(`${base}/export/counting`).then((c) => { if (active) setCount(c); }, () => {}); }, POLL_MS);
    const stop = () => clearInterval(timer);
    get<ThreadExportInfo>(`${base}/export`).then((i) => { stop(); if (active) { setInfo(i); if (!i.files) setFiles(false); } }, (e: Error) => { stop(); if (active) setError(e.message); });
    return () => { active = false; stop(); };
  }, [base]);
  const counting = !info && !error;
  const percent = count?.of ? Math.min(100, Math.floor((count.done / count.of) * 100)) : 0;
  const start = () => {
    const a = document.createElement("a");
    a.href = `${base}/export/lyrica?memories=${+memories}&files=${+files}&children=${+children}`;
    a.download = "";
    a.click();
    onClose();
  };
  return (
    <Dialog labelledBy="export-title" onCancel={onClose} onSubmit={() => { if (info) start(); }}>
      <h2 id="export-title">Export {nameOf(thread)}?</h2>
      <p>{PLAINTEXT}</p>
      <label className="check" title={info?.kind === "project" ? "The project's pages." : "Lines written from this thread, each with its page's title."}>
        <input type="checkbox" checked={memories} onChange={(e) => setMemories(e.target.checked)} /> Memories{info && <span className="num export-size">{info.kind === "project" ? plural(info.memories, "page") : plural(info.memories, "line")}</span>}
      </label>
      <label className="check" title={info && !info.files ? "Its files can't be read now." : "Uploads, images, clips and artifacts."}>
        <input type="checkbox" checked={files} disabled={!!info && !info.files} onChange={(e) => setFiles(e.target.checked)} /> Files{info && info.bytes > 0 && <span className="num export-size">{size(info.bytes)}</span>}
      </label>
      {info?.kind === "thread" && info.children > 0 && (
        <label className="check"><input type="checkbox" checked={children} onChange={(e) => setChildren(e.target.checked)} /> Child threads</label>
      )}
      {counting && <>
        <div className="bar" role="progressbar" aria-label="Counting" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
          aria-valuetext={count && count.of > 1 ? `${count.done} of ${count.of} threads` : "Counting"}>
          <span className="seg-loaded" style={{ width: `${percent}%` }} />
        </div>
        <p className="meta zip-facts" aria-live="polite">
          <span className="spinner" role="status" aria-label="Working" />
          <span>Counting{count && count.of > 1 && <> · <span className="num">{count.done.toLocaleString()}</span> of <span className="num">{count.of.toLocaleString()}</span> threads</>}</span>
        </p>
      </>}
      <ErrorText error={error} />
      <div className="dlg-actions">
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="primary" autoFocus disabled={!info}>Export</button>
      </div>
    </Dialog>
  );
}

/** Any Lyrica file's first line as it stands (a thread's, a project's or a settings file's): the browser reads no more of a file than this. */
export async function firstLine(file: File): Promise<Record<string, unknown>> {
  const notOne = new Error("Not a Lyrica file.");
  let text = "";
  try {
    const reader = file.stream().pipeThrough(new DecompressionStream("gzip")).pipeThrough(new TextDecoderStream()).getReader();
    while (!text.includes("\n") && text.length < HEADER_LIMIT) {
      const { done, value } = await reader.read();
      if (done) break;
      text += value;
    }
    void reader.cancel().catch(() => {});
  } catch { throw notOne; }
  let line: unknown;
  try { line = JSON.parse(text.slice(0, text.indexOf("\n") < 0 ? undefined : text.indexOf("\n"))); } catch { throw notOne; }
  if (!line || typeof line !== "object" || (line as { t?: unknown }).t !== "lyrica") throw notOne;
  return line as Record<string, unknown>;
}

/** A thread's or project's first line, read here so the dialog can say what the file holds before any of it is sent. */
function headerOf(line: Record<string, unknown>): LyricaFileHeader {
  const h = line as Partial<LyricaFileHeader>;
  if (typeof h.format !== "number" || (h.pool !== "general" && h.pool !== "private")) throw new Error("Not a Lyrica file.");
  if (h.format > FORMAT) throw new Error("File from a newer release.");
  if (h.format < FORMAT) throw new Error("File from an older release.");
  return h as LyricaFileHeader;
}

/** The file itself as the request's body, so lyricad reads it as it arrives. */
function send(url: string, file: File): Promise<ThreadImported> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.onerror = () => reject(new HttpError(0, "The upload was interrupted."));
    xhr.onload = () => {
      let data: (Partial<ThreadImported> & { error?: string }) | undefined;
      try { data = JSON.parse(xhr.responseText) as typeof data; } catch { data = undefined; }
      if (xhr.status >= 200 && xhr.status < 300 && data?.thread) resolve(data as ThreadImported);
      else reject(new HttpError(xhr.status, (data?.error && sentence(data.error)) || `The import failed (${xhr.status}).`));
    };
    xhr.send(file);
  });
}

/** The largest memory export the browser reads whole to tell it from a Lyrica file. */
const MEMORY_FILE_MAX = 64 * 1024 * 1024;

const IMPORT_STEPS: [ThreadImporting["step"], string][] = [["reading", "Reading the file"], ["files", "Adding files"], ["messages", "Adding messages and memories"]];

/** Import…, or a Lyrica file dropped on the sidebar: what the file holds, where it goes, then its progress. */
export function ImportDialog({ userId, file, onDone, onSettings, onClose }: { userId: string; file: File; onDone: (made: ThreadImported) => void; onSettings: (header: SettingsFileHeader) => void; onClose: () => void }) {
  const [header, setHeader] = useState<LyricaFileHeader>();
  const [error, setError] = useState("");
  const [here, setHere] = useState(false);
  const [pool, setPool] = useState<Pool>("general");
  const [memories, setMemories] = useState(false);
  const [step, setStep] = useState<ThreadImporting["step"]>();
  /** lyricad refused the file itself (cut off, changed): trying again can't help, so only Close is left. */
  const [refused, setRefused] = useState(false);
  /** A memory export, not a Lyrica file: the Memory page's own Import… takes it. */
  const [memoryExport, setMemoryExport] = useState(false);
  useEffect(() => {
    let active = true;
    void (async () => {
      const line = await firstLine(file).catch(async (e: Error) => {
        if (file.size <= MEMORY_FILE_MAX && memoryFile(await file.text())) { if (active) setMemoryExport(true); return undefined; }
        throw e;
      });
      if (!line) return;
      // A settings file goes to the Backup section it belongs to (docs/ux.md §6, "Backing up settings").
      if (line.kind === "settings") {
        const settings = await settingsHeader(file);
        if (active) onSettings(settings);
        return;
      }
      const h = headerOf(line);
      const all = await get<ThreadSummary[]>(`${u(userId, "threads")}?all=1`).catch(() => []);
      if (!active) return;
      setHeader(h); setPool(h.pool); setMemories(h.user === userId);
      setHere(all.some((t) => t.id === h.root));
    })().catch((e: Error) => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [file, userId]);
  useEffect(() => {
    if (!step) return;
    const timer = setInterval(() => { void get<ThreadImporting>(u(userId, "threads", "import")).then((now) => setStep(now.step), () => {}); }, POLL_MS);
    return () => clearInterval(timer);
  }, [userId, !!step]);
  const title = header?.title || (header?.kind === "project" ? "this project" : header ? "this thread" : file.name);
  if (memoryExport) return <ImportMemory userId={userId} file={file} onImported={() => {}} onClose={onClose} />;
  const run = () => {
    setStep("reading"); setError("");
    send(`${u(userId, "threads", "import")}?pool=${pool}&memories=${+(memories && !!header?.whole)}`, file).then(onDone, (e: Error) => { setStep(undefined); setError(e.message); setRefused(e instanceof HttpError && e.status === 400); });
  };
  if (step) {
    const at = IMPORT_STEPS.findIndex(([s]) => s === step);
    return (
      <Dialog labelledBy="import-title" onCancel={() => {}} onSubmit={() => {}}>
        <h2 id="import-title">Importing {title}</h2>
        <ol className="delete-steps" aria-live="polite">
          {IMPORT_STEPS.map(([s, words], i) => (
            <li key={s} className={i < at ? "done" : i === at ? "now" : "next"} aria-current={i === at ? "step" : undefined}>
              {i === at ? <span className="spinner" role="status" aria-label="Working" /> : <span className="step-mark" aria-hidden="true">{i < at && <Icon name="check" />}</span>}
              {words}
            </li>
          ))}
        </ol>
      </Dialog>
    );
  }
  const exported = header ? new Date(header.exportedAt) : undefined;
  const ready = header && !refused ? header : undefined;
  return (
    <Dialog labelledBy="import-title" onCancel={onClose} onSubmit={() => { if (ready) run(); }}>
      <h2 id="import-title">{ready ? `Import ${title}?` : title}</h2>
      {ready && (
        <>
          <p className="mono import-facts">
            {[ready.kind === "project" ? "Project" : "Thread", ...(ready.threads > 1 ? [plural(ready.threads, "thread")] : []), plural(ready.messages, "message"),
              ...(ready.memories ? [plural(ready.memories, "memory", "memories")] : []), ...(ready.bytes ? [size(ready.bytes)] : []),
              ...(exported && !Number.isNaN(exported.getTime()) ? [`exported ${exported.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`] : [])].join(" · ")}
          </p>
          <label className="field"><span>Pool</span>
            <select value={pool} onChange={(e) => setPool(e.target.value as Pool)}>
              {ready.pool === "general" && <option value="general">General</option>}
              <option value="private">Private</option>
            </select>
          </label>
          {ready.whole && ready.memories > 0 && (
            <label className="check" title={`Memories learned from it, and lookups made in it.`}>
              <input type="checkbox" checked={memories} onChange={(e) => setMemories(e.target.checked)} /> Memories
            </label>
          )}
          {here && <p className="warn-text">Already here. Importing adds a second copy.</p>}
        </>
      )}
      <ErrorText error={error} />
      <div className="dlg-actions">
        <button type="button" onClick={onClose}>{ready ? "Cancel" : "Close"}</button>
        {ready && <button type="submit" className="primary" autoFocus>Import</button>}
      </div>
    </Dialog>
  );
}
