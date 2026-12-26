// The file viewer (DESIGN "Files and images", docs/ux.md §6, A file opened from a library): a file from a thread's
// Files or a project's Files and images, large, with the thread whose library it is beside it. An HTML page runs in a
// sandbox with an opaque origin (daemon/src/file-view.ts), its console under it; SVG and Markdown show rendered with
// their Source a segment away; images, PDFs, audio and video in the browser's own viewers; text as text.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { get, type Pool, type ThreadSettings, type ThreadSummary } from "./api.ts";
import { Icon } from "./icons.tsx";
import { CopyIconButton } from "./CopyButton.tsx";
import { href } from "./route.ts";
import { ActualSize, clipLength, formatOf, useFit, type Fit } from "./paths.tsx";
import { PanelFrame, useWide, type ShellContext } from "./Shell.tsx";
import { Thread, findThread } from "./Thread.tsx";
import { ErrorText, fullTime, Prose, shortTime, useLoad } from "./ui.tsx";
import SHARED_UI from "./shared.json";

/** Text this large is shown; anything bigger is offered as a download. */
export const TEXT_LIMIT = 512 * 1024;
/** Console lines kept for one page. */
const CONSOLE_LIMIT = 200;

export type ViewKind = "html" | "svg" | "markdown" | "pdf" | "image" | "audio" | "video" | "text" | "other";

/** What a file shows as, by its name; `undefined` when only its type, read with its bytes, can tell (text or not). */
export function viewKindOf(name: string): ViewKind | undefined {
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "svg") return "svg";
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "pdf") return "pdf";
  if (["png", "jpg", "jpeg", "gif", "webp"].includes(ext)) return "image";
  if (["mp3", "wav", "ogg", "m4a"].includes(ext)) return "audio";
  if (["mp4", "webm"].includes(ext)) return "video";
  return undefined;
}

/** Kinds that step to the previous or next of their list: what shows as a picture. */
const STEPS = new Set<ViewKind | undefined>(["image", "svg"]);

/** The word for a kind in the facts line. */
const KIND_WORD: Record<ViewKind, string> = { html: "HTML", svg: "SVG", markdown: "Markdown", pdf: "PDF", image: "Image", audio: "Audio", video: "Video", text: "Text", other: "File" };
/** What a picture or clip says of itself once it has loaded: its own pixels, and a clip's length in seconds. */
type MediaFacts = { width: number; height: number; seconds?: number };
/** Kinds with a Preview and a Source. */
const HAS_SOURCE = new Set<ViewKind>(["html", "svg", "markdown"]);

/**
 * What the viewer shows when it isn't a library's file: `content` is its source as text and `view` its page (as
 * `…/files/content` and `…/files/view` are for a file), `settings` the thread settings that say whether its internet
 * is off. `heading` takes the path's place in the header, `facts` follow the kind, and `actions` come before Thread.
 */
export interface ViewerSource { /** What it shows as, whatever its name. */ kind: ViewKind; content: (download?: boolean) => string; view: string; settings?: string; /** A built React page: with the thread's internet off it still runs, sealed from the network. */ sealed?: boolean; heading: ReactNode; facts?: ReactNode; actions?: ReactNode }

/** `madeBy`: the thread recorded as having written it, shown beside it in place of the library's own thread. */
export interface ViewerFile { path: string; name: string; size: number; modified: string; madeBy?: string }

export interface ConsoleLine { level: string; text: string }

/** A console message from the page's own frame, or nothing: anything else posting to this window is ignored. */
export function consoleLine(data: unknown): ConsoleLine | undefined {
  if (!data || typeof data !== "object") return undefined;
  const d = data as { lyricaConsole?: unknown; level?: unknown; text?: unknown };
  if (d.lyricaConsole !== 1 || typeof d.text !== "string") return undefined;
  const level = typeof d.level === "string" && ["log", "info", "warn", "error", "debug"].includes(d.level) ? d.level : "log";
  return { level, text: d.text.slice(0, 4000) };
}

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/**
 * `base` is the library's `…/files` route. `thread`: the thread whose library it is; the thread that wrote the file
 * (`file.madeBy`, in the same pool) is shown in its place where there is one. It shows beside the file from the
 * split width up and a toggle away below it; without one the file shows on its own. Download and Copy are buttons in
 * the header (Copy takes a text file's contents, any other file's path, as Copy path); `onMenu`, where given, adds a ⋯ that opens the library's own menu (rendered as `children`, inside the dialog).
 * `list`: the files it was opened among, in their order; a picture steps to the previous or next picture of them
 * with the buttons on its sides or Left and Right, through `onStep`, stopping at the ends.
 */
export function Viewer({ ctx, threads, file, base, shownPath, thread, list, onStep, onMenu, onClose, children, from }: {
  ctx: ShellContext; threads: ThreadSummary[]; file: ViewerFile; base: string; shownPath: string;
  thread?: { pool: Pool; threadId: string }; list?: ViewerFile[]; onStep?: (f: ViewerFile) => void;
  onMenu?: (e: React.MouseEvent) => void; onClose: () => void; children?: ReactNode;
  /** Something that isn't a file in a library (an artifact's version): where it is read from, and its own header. */
  from?: ViewerSource;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const wide = useWide();
  const [besideHidden, setBesideHidden] = useState(false);
  const [narrowPane, setNarrowPane] = useState<"file" | "thread">("file");
  useEffect(() => { const el = ref.current; if (el && !el.open) el.showModal(); return () => el?.close(); }, []);
  // Going anywhere else (a link in the thread, Open as a page) closes the viewer.
  useEffect(() => { addEventListener("hashchange", onClose); return () => removeEventListener("hashchange", onClose); }, [onClose]);
  const contentUrl = from ? from.content : (download = false) => `${base}/content?path=${encodeURIComponent(file.path)}${download ? "&download=1" : ""}`;
  const viewUrl = from ? from.view : `${base}/view?path=${encodeURIComponent(file.path)}`;
  const settingsUrl = from ? from.settings : `${base.replace(/\/files$/, "")}/settings`;
  const download = () => { const a = document.createElement("a"); a.href = contentUrl(true); a.download = file.name; a.click(); };
  const pictures = STEPS.has(viewKindOf(file.name)) && onStep ? (list ?? []).filter((f) => STEPS.has(viewKindOf(f.name))) : [];
  const at = pictures.findIndex((f) => f.path === file.path);
  const steps: Steps | undefined = at >= 0 && pictures.length > 1
    ? { at, count: pictures.length, go: (by) => { const f = pictures[at + by]; if (f) onStep!(f); } } : undefined;
  // Left and Right step, unless a field, a menu, a drawer or the thread beside has the keys. Heard on the document,
  // not the dialog: a click that focuses nothing (any click in Safari, which doesn't focus buttons) leaves the body
  // focused, and the dialog would never see the key.
  const stepsRef = useRef(steps);
  stepsRef.current = steps;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = stepsRef.current;
      if (!s || e.defaultPrevented || (e.key !== "ArrowLeft" && e.key !== "ArrowRight") || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable], [role='menu'], .ctx-menu, .drawer, .viewer-thread")) return;
      e.preventDefault();
      s.go(e.key === "ArrowLeft" ? -1 : 1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // The thread that wrote the file, where one is recorded and still there; else the library's own.
  const known = thread && ((file.madeBy && findThread(threads, thread.pool, file.madeBy)) || findThread(threads, thread.pool, thread.threadId));
  const showThread = !!known && (wide ? !besideHidden : narrowPane === "thread");
  const showFile = wide || narrowPane === "file" || !known;
  const toggleThread = () => (wide ? setBesideHidden((h) => !h) : setNarrowPane((p) => (p === "file" ? "thread" : "file")));
  const threadHref = known ? href({ page: "thread", userId: ctx.user.id, pool: known.pool, threadId: known.id }) : "";

  return (
    <dialog ref={ref} className="viewer" aria-label={file.name} data-split={(wide && showThread) || undefined}
      // Escape closes the topmost thing: a menu or drawer open inside first, then the viewer. A file picker inside it says `cancel` too.
      onCancel={(e) => { if (e.target !== e.currentTarget) return; e.preventDefault(); if (!document.activeElement?.closest("[role='menu'], .ctx-menu, .drawer")) onClose(); }}>
      {showFile && (
        <FilePane file={file} shownPath={shownPath} contentUrl={contentUrl()} viewUrl={viewUrl} settingsUrl={settingsUrl} steps={steps} heading={from?.heading} facts={from?.facts} kind={from?.kind} sealed={from?.sealed}
          actions={(copy) => <>
            <button type="button" className="icon sm" aria-label="Download" title="Download" onClick={download}><Icon name="download" /></button>
            {from ? from.actions : copy}
            {onMenu && <button type="button" className="icon sm" aria-label={SHARED_UI.files.actions} aria-haspopup="menu" title={SHARED_UI.files.actions} onClick={onMenu}><Icon name="more" /></button>}
            {known && <button type="button" className="sm" title={`Thread: ${known.title || "New thread"}`} aria-pressed={showThread} onClick={toggleThread}>Thread</button>}
          </>}
          // With the thread beside, Close moves to the end of its header, the far right of the viewer.
          close={!(wide && showThread) && <button type="button" className="icon sm viewer-close" aria-label="Close" title="Close" onClick={onClose}><Icon name="close" /></button>}
          onDownload={download} />
      )}
      {showThread && known && (
        <section className="viewer-thread" aria-label={known.title || "New thread"}>
          <PanelFrame value={{ crumbs: [{ label: known.title || "New thread", href: threadHref }], expand: threadHref, noReturn: true, ...(wide ? { close: onClose, closeLabel: "Close" } : { close: toggleThread }) }}>
            <Thread key={`${known.pool}/${known.id}`} ctx={ctx} pool={known.pool} threadId={known.id} threads={threads} />
          </PanelFrame>
        </section>
      )}
      {children}
    </dialog>
  );
}

/** A picture's place among the pictures it was opened with, and the step to the one before or after. */
type Steps = { at: number; count: number; go: (by: -1 | 1) => void };

type Loaded = { kind: "loading" } | { kind: ViewKind; text?: string } | { kind: "error"; message: string };

/** The file itself: its header line, then what it shows as. */
function FilePane({ file, shownPath, contentUrl, viewUrl, settingsUrl, steps, heading, facts, kind: given, sealed, actions, close, onDownload }: {
  kind?: ViewKind; sealed?: boolean; file: ViewerFile; shownPath: string; contentUrl: string; viewUrl: string; settingsUrl?: string; steps?: Steps; heading?: ReactNode; facts?: ReactNode;
  /** The header's buttons, given its copy button: Copy, the text itself, once a file's text is read; else Copy path. */ actions: (copy: ReactNode) => ReactNode;
  /** Close, after the actions; on a phone it stays on the path's line and the actions take the line below. */ close: ReactNode; onDownload: () => void;
}) {
  const byName = given ?? viewKindOf(file.name);
  const [state, setState] = useState<Loaded>({ kind: "loading" });
  const [source, setSource] = useState(false);
  const [media, setMedia] = useState<MediaFacts | undefined>();
  const fit = useFit();
  useEffect(() => {
    let live = true;
    setMedia(undefined);
    // Only text is read here; the rest is shown from its address. A name that says nothing is told by its type.
    const wantsText = byName === undefined || byName === "markdown" || byName === "html" || byName === "svg";
    if (!wantsText) { setState({ kind: byName }); return; }
    const ctl = new AbortController();
    fetch(contentUrl, { credentials: "same-origin", signal: ctl.signal }).then(async (r): Promise<Loaded> => {
      if (!r.ok) throw new Error(r.status === 404 ? "File no longer exists." : (await r.json().catch(() => ({ error: "the file can't be read" })) as { error: string }).error);
      const type = r.headers.get("content-type") ?? "";
      const textual = type.startsWith("text/") || /json|xml|javascript|yaml|csv/.test(type);
      if (byName === undefined && type.startsWith("image/")) { ctl.abort(); return { kind: "image" }; }
      if (byName === undefined && (!textual || file.size > TEXT_LIMIT)) { ctl.abort(); return { kind: "other" }; }
      // An HTML or SVG page bigger than the text limit still shows; only its Source is missing.
      if (file.size > TEXT_LIMIT) { ctl.abort(); return { kind: byName ?? "other" }; }
      return { kind: byName ?? "text", text: await r.text() };
    }).then((s) => { if (live) setState(s); }, (e: Error) => { if (live && e.name !== "AbortError") setState({ kind: "error", message: e.message }); });
    return () => { live = false; ctl.abort(); };
  }, [contentUrl, byName, file.size]);

  const kind = state.kind === "loading" || state.kind === "error" ? byName : state.kind;
  const text = "text" in state ? state.text : undefined;
  // What the picture or clip says of itself, read from it once it has loaded; nothing shows while it is loading or
  // where the value is unknown (no 0×0, no NaN).
  const dims = media && media.width > 0 && media.height > 0 ? `${media.width}×${media.height}` : undefined;
  const fmt = formatOf(file.name);
  const format = (kind === "image" || kind === "video") && fmt !== KIND_WORD[kind] ? fmt : undefined;
  const length = media?.seconds !== undefined && media.seconds > 0 ? clipLength(media.seconds) : undefined;
  const sourceable = !!kind && HAS_SOURCE.has(kind) && text !== undefined;
  const raw = sourceable && source;
  return (
    <section className="viewer-file" aria-label={shownPath}>
      <div className="viewer-head">
        {heading ?? <span className="fname mono" title={shownPath}>{shownPath}</span>}
        <span className="viewer-facts muted">{kind ? KIND_WORD[kind] : "File"}{steps && <> <span className="num">{steps.at + 1}</span> of <span className="num">{steps.count}</span></>}{facts && <> · {facts}</>}{dims && <> · <span className="num">{dims}</span>{format && <> {format}</>}</>}{length && <> · <span className="num">{length}</span></>} · <span className="num">{size(file.size)}</span> · <span className="num" title={fullTime(file.modified)}>{shortTime(file.modified)}</span></span>
        <span className="viewer-acts">
          {sourceable && (
            <div className="seg" role="group" aria-label="Show">
              <button type="button" aria-pressed={!source} onClick={() => setSource(false)}>Preview</button>
              <button type="button" aria-pressed={source} onClick={() => setSource(true)}>Source</button>
            </div>
          )}
          {!raw && (kind === "image" || kind === "video") && <ActualSize fit={fit} />}
          {actions(text !== undefined
            ? <CopyIconButton key="text" text={text} label="Copy" className="icon sm" />
            : <CopyIconButton key="path" text={file.path} label={SHARED_UI.files.copyPath} className="icon sm" />)}
        </span>
        {close}
      </div>
      <div className={`viewer-body${raw || kind === "text" || kind === "markdown" ? " viewer-scroll" : ""}`}>
        {state.kind === "loading" && <p className="empty">Loading…</p>}
        {state.kind === "error" && <ErrorText error={state.message} />}
        {state.kind !== "loading" && state.kind !== "error" && (raw ? <pre className="viewer-text">{text}</pre> : (
          <Shown kind={state.kind} file={file} text={text} contentUrl={contentUrl} viewUrl={viewUrl} settingsUrl={settingsUrl} sealed={sealed} onDownload={onDownload} onMeta={setMedia} fit={fit} />
        ))}
        {/* aria-disabled, not disabled, at an end: a disabled button would drop the focus, and the keys with it. */}
        {steps && !raw && (
          <>
            <button type="button" className="viewer-step prev" aria-label="Previous image" title="Previous image (Left)" aria-disabled={steps.at === 0} onClick={() => steps.go(-1)}><Icon name="back" /></button>
            <button type="button" className="viewer-step next" aria-label="Next image" title="Next image (Right)" aria-disabled={steps.at === steps.count - 1} onClick={() => steps.go(1)}><Icon name="right" /></button>
          </>
        )}
      </div>
    </section>
  );
}

function Shown({ kind, file, text, contentUrl, viewUrl, settingsUrl, sealed, onDownload, onMeta, fit }: { kind: ViewKind; file: ViewerFile; text?: string; contentUrl: string; viewUrl: string; settingsUrl?: string; sealed?: boolean; onDownload: () => void; onMeta?: (facts: MediaFacts) => void; fit: Fit }) {
  // Fitted to the window unless Actual size is on; a click on a large picture switches, as Actual size does.
  const zoom = fit.over ? (fit.actual ? "out" : "in") : undefined;
  switch (kind) {
    case "html": return <HtmlPage url={viewUrl} settingsUrl={settingsUrl} name={file.name} sealed={sealed} />;
    case "svg": return <div className="viewer-media"><img src={viewUrl} alt={file.name} /></div>;
    case "image": return <div className="viewer-media" data-actual={fit.actual || undefined}><img ref={fit.ref} data-fit={zoom} onClick={fit.click} src={contentUrl} alt={file.name} onLoad={(e) => onMeta?.({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })} /></div>;
    // The browser's own PDF viewer; it won't show in a sandboxed frame, and the page route checks the bytes are a PDF's.
    case "pdf": return <iframe className="viewer-frame" src={viewUrl} title={file.name} />;
    case "audio": return <div className="viewer-media"><audio controls src={contentUrl} aria-label={file.name} /></div>;
    case "video": return <div className="viewer-media" data-actual={fit.actual || undefined}><video ref={fit.ref} controls src={contentUrl} aria-label={file.name} onLoadedMetadata={(e) => { const v = e.currentTarget; onMeta?.({ width: v.videoWidth, height: v.videoHeight, seconds: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : undefined }); }} /></div>;
    case "markdown": return <div className="viewer-prose prose"><Prose text={text ?? ""} /></div>;
    case "text": return <pre className="viewer-text">{text || <span className="muted">Empty</span>}</pre>;
    default: return <p className="empty">No preview for this kind of file. <button type="button" className="link" onClick={onDownload}>Download</button></p>;
  }
}

/**
 * The page in a sandboxed frame (scripts and popups only: no same origin, no top navigation, no forms), and its
 * console. With the thread's internet off the route serves it with nothing run, and a muted line says so; a `sealed`
 * page (a built React artifact) still runs then, loading nothing from outside, and the line says that.
 */
function HtmlPage({ url, settingsUrl, name, sealed }: { url: string; settingsUrl?: string; name: string; sealed?: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const settings = useLoad(() => (settingsUrl ? get<ThreadSettings>(settingsUrl) : Promise.resolve(undefined)), [settingsUrl]);
  const offline = settings.data?.network.internet === false;
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [open, setOpen] = useState(true);
  useEffect(() => {
    setLines([]);
    const on = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow) return;
      const line = consoleLine(e.data);
      if (line) setLines((l) => (l.length >= CONSOLE_LIMIT ? [...l.slice(1), line] : [...l, line]));
    };
    addEventListener("message", on);
    return () => removeEventListener("message", on);
  }, [url]);
  return (
    <>
      {offline && <p className="viewer-note muted">{sealed ? "It can't load or send anything: this thread's internet is off." : "Scripts don't run here: this thread's internet is off."}</p>}
      <iframe ref={frame} className="viewer-frame" src={url} title={name} sandbox="allow-scripts allow-popups" referrerPolicy="no-referrer" />
      {lines.length > 0 && (
        <section className="viewer-console" aria-label="Console">
          <button type="button" className="viewer-console-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            <Icon name={open ? "down" : "right"} /><span className="eyebrow">Console</span><span className="num muted">{lines.length}</span>
          </button>
          {open && (
            <ol className="viewer-console-lines">
              {lines.map((l, i) => <li key={i} className={`mono c-${l.level}`}>{l.text}</li>)}
            </ol>
          )}
        </section>
      )}
    </>
  );
}
