// Files named in a conversation (DESIGN, "Files and images"; docs/ux.md §6):
// a path under the thread's folder, /shared or another thread's folder in its family
// (/thread-workspaces/<id>), and a markdown link to a file,
// opens the file in the Files panel, and an image the agent writes shows in the message.
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "./icons.tsx";
import type { Element, Root, Text } from "hast";
import { threadPath, u, type Pool, type ThreadSummary } from "./api.ts";
import { href } from "./route.ts";
import { CopyIconButton } from "./CopyButton.tsx";
import SHARED_UI from "./shared.json";

export const WORKDIR = "/workspace";
export const SHARED = "/shared";
/** Where each of a family's thread folders is mounted for the others: `${FAMILY_ROOT}/<id>`. */
export const FAMILY_ROOT = "/thread-workspaces";
/** A path as the panel shows it: the thread folder by name, its files without the prefix, a grant's as they are. */
export const shown = (p: string) => (p === WORKDIR ? "Thread folder" : p === SHARED ? "Shared folder" : p.startsWith(`${WORKDIR}/`) ? p.slice(WORKDIR.length + 1) : p);

export const threadTree = (t: ThreadSummary): ThreadSummary[] => [t, ...t.children.flatMap(threadTree)];

/** A project thread's part of the shared folder, named for display only. */
export function sharedTitle(name: string, titles: ReadonlyMap<string, string>): string | undefined {
  try { return titles.get(decodeURIComponent(name)); } catch { return undefined; }
}

/**
 * A path under the thread's folder, /shared or a family thread's folder (/thread-workspaces/<id>/…), as written in prose: it starts the word (not inside `/home/ada/workspace`,
 * `~/workspace` or a URL) and ends before a space, a quote, a bracket or trailing punctuation.
 */
export const PATH = /(?<![\w.~/:-])\/(?:workspace|shared|thread-workspaces\/[\w%.~-]*[\w%~])(?:\/[^\s"'`<>()[\]{}|,;]*[^\s"'`<>()[\]{}|,;:.!?])?(?![\w-])/g;
/** Each path in a text, with where it starts. */
export const findPaths = (text: string): { path: string; at: number }[] => [...text.matchAll(PATH)].map((m) => ({ path: m[0], at: m.index }));
export const isUnderWorkdir = (p: string) => p === WORKDIR || p.startsWith(`${WORKDIR}/`);

/**
 * The file a markdown link or image names, as an absolute path, or nothing for a URL or an anchor: an absolute path
 * or `file://` URL as it is, a relative one against the thread's folder, each name's escapes decoded except `%2F`.
 * The Files panel refuses what the agent can't reach.
 */
export function fileTarget(href: string | undefined): string | undefined {
  if (!href || /^(?:[#?]|\/\/)/.test(href)) return undefined;
  let p = href;
  if (/^file:\/\//i.test(p)) p = p.slice(7);
  else if (/^[a-z][a-z\d+.-]*:/i.test(p)) return undefined;
  p = p.replace(/[?#].*$/, "");
  // Each name decoded on its own, and one whose escapes would make a slash (a thread's part of /shared,
  // `web%2F20cfd56f`, is named by its encoded id) kept as written: no file's name holds a slash.
  p = p.split("/").map((s) => { try { const d = decodeURIComponent(s); return d.includes("/") ? s : d; } catch { return s; } }).join("/");
  if (!p) return undefined;
  const parts: string[] = [];
  for (const s of (p.startsWith("/") ? p : `${WORKDIR}/${p}`).split("/")) {
    if (s === "..") parts.pop();
    else if (s && s !== ".") parts.push(s);
  }
  return `/${parts.join("/")}`;
}

/** Where a path in this thread leads: the Files panel with the file shown, the file's own bytes, and its thumbnail. */
export interface FileLinks {
  href: (path: string) => string;
  url: (path: string) => string;
  thumb: (path: string) => string;
  /** A remote image through lyricad, which serves only the offline copy of Wikipedia's (docs/ux.md §6). */
  picture?: (url: string) => string;
}

/** A remote image's address, as against a path. */
export const isRemote = (src: string) => /^https?:\/\//i.test(src);

/** What shows an image large: a remote one through lyricad, a file by its path. */
export const largeUrl = (files: FileLinks, path: string) => (isRemote(path) && files.picture ? files.picture(path) : files.url(path));

export function useFileLinks(userId: string, pool: Pool, threadId: string): FileLinks {
  return useMemo(() => ({
    href: (path) => href({ page: "files", userId, pool, threadId, ...(path === WORKDIR ? {} : { path }) }),
    url: (path) => `${threadPath(userId, pool, threadId)}/files/content?path=${encodeURIComponent(path)}`,
    thumb: (path) => `${threadPath(userId, pool, threadId)}/files/thumb?path=${encodeURIComponent(path)}`,
    picture: (url) => `${u(userId, "web", "picture")}?url=${encodeURIComponent(url)}`,
  }), [userId, pool, threadId]);
}

/** An image the web UI shows inline, by its extension (an SVG stays a link: `…/files/content` serves it as text). */
export const isImagePath = (p: string) => /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(p);

/**
 * Plain text with each path under the thread's folder as a link. With `large`, an image's path shows as its
 * thumbnail instead, opening large (docs/ux.md §6, an uploaded image in the person's message); the line break after
 * the path goes with it, since an upload puts the path on a line of its own.
 */
export function PathText({ text, files, large }: { text: string; files: FileLinks; large?: (path: string) => void }) {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(PATH)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (large && isImagePath(m[0])) {
      out.push(<InlineImage key={m.index} src={m[0]} alt={basename(m[0])} label={basename(m[0])} files={files} large={large} />);
      if (text[last] === "\n") last++;
    } else out.push(<a key={m.index} className="fpath" href={files.href(m[0])}>{m[0]}</a>);
  }
  if (last < text.length) out.push(text.slice(last));
  return <>{out.map((n, i) => <Fragment key={i}>{n}</Fragment>)}</>;
}

/** A rehype plugin: each path in the agent's prose becomes a link, except inside a link or a code block (a command stays a command). */
export function rehypePaths(files: FileLinks) {
  return () => (tree: Root) => { walk(tree, files); };
}

function walk(node: Root | Element, files: FileLinks) {
  const children = node.children;
  for (let i = 0; i < children.length; i++) {
    const c = children[i]!;
    if (c.type === "element") {
      if (c.tagName === "a" || c.tagName === "pre") continue;
      walk(c, files);
    } else if (c.type === "text" && (c.value.includes(WORKDIR) || c.value.includes(SHARED))) {
      const parts = split(c.value, files);
      if (parts) { children.splice(i, 1, ...parts); i += parts.length - 1; }
    }
  }
}

function split(value: string, files: FileLinks): (Element | Text)[] | undefined {
  const out: (Element | Text)[] = [];
  let last = 0;
  for (const m of value.matchAll(PATH)) {
    if (m.index > last) out.push({ type: "text", value: value.slice(last, m.index) });
    // `dataPath` keeps the path itself, so a paragraph can find the images its links name (ui.tsx, linkedImages).
    out.push({ type: "element", tagName: "a", properties: { href: files.href(m[0]), className: ["fpath"], dataPath: m[0] }, children: [{ type: "text", value: m[0] }] });
    last = m.index + m[0].length;
  }
  if (!out.length) return undefined;
  if (last < value.length) out.push({ type: "text", value: value.slice(last) });
  return out;
}

/** An image the agent can reach, shown in the message by its thumbnail and opened large on a click; any other image stays a link. */
export function InlineImage({ src, alt, label, files, large, onGone, onBroken }: { src: string; alt: string; label?: string; files: FileLinks; large: (path: string) => void; /** The file is gone. */ onGone?: () => void; /** It won't load for another reason. */ onBroken?: () => void }) {
  return (
    <button type="button" className="inline-img" onClick={() => large(src)} aria-label={label ?? `${alt || basename(src)}, open large`}>
      <Thumb path={src} alt={alt || basename(src)} files={files} onGone={onGone} onBroken={onBroken} />
    </button>
  );
}

/**
 * A remote image in the agent's prose: shown, opening large, when lyricad serves it (a picture of the offline copy of
 * Wikipedia); otherwise, and until it has loaded, the link with its alt text. The browser asks only lyricad, never
 * the image's own host (docs/ux.md §6).
 */
export function RemotePicture({ url, alt, files, large }: { url: string; alt: string; files: FileLinks; large: (path: string) => void }) {
  const src = files.picture?.(url);
  // One that loaded before (the live message's copy, replaced by the stored one when the turn ends) shows at once.
  const [shown, setShown] = useState<boolean | undefined>(() => (src && loadedPictures.has(src) ? true : undefined));
  const name = basename(url.replace(/[?#].*$/, ""));
  const link = <a href={url} target="_blank" rel="noopener noreferrer">{alt || url}</a>;
  if (!src || shown === false) return link;
  return shown ? (
    <button type="button" className="inline-img" onClick={() => large(url)} aria-label={`${alt || name}, open large`}>
      <img src={src} alt={alt || name} />
    </button>
  ) : <>{link}<img src={src} alt="" hidden onLoad={() => { loadedPictures.add(src); setShown(true); }} onError={() => setShown(false)} /></>;
}
/** The pictures that have loaded in this page, by their lyricad address. */
const loadedPictures = new Set<string>();

/** The thumbnail, or the image itself where the server makes none. */
export function Thumb({ path, alt, files, onGone, onBroken }: { path: string; alt: string; files: FileLinks; /** Neither the thumbnail nor the image loads, and the server says the file isn't there. */ onGone?: () => void; /** Neither loads, for any other reason (refused, offline). */ onBroken?: () => void }) {
  const [full, setFull] = useState(false);
  // Both failing may only mean the network or the server is down: it's gone only when the server says so.
  const gone = () => void fetch(files.url(path)).then((r) => { void r.body?.cancel(); if (r.status === 404) onGone?.(); else onBroken?.(); }, () => onBroken?.());
  return <img src={full ? files.url(path) : files.thumb(path)} alt={alt} loading="lazy" onError={() => (full ? gone() : setFull(true))} />;
}

/**
 * A clip's tile: the poster kept as its thumbnail, or, where it has none (an uploaded clip), the clip's own first
 * frame, read from its metadata and never saved. A play mark sits over either.
 */
/** A clip's length as a clock: 0:05, 1:02, 1:00:00; at least 0:01. */
export function clipLength(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  const two = (n: number) => String(n).padStart(2, "0");
  return s < 3600 ? `${Math.floor(s / 60)}:${two(s % 60)}` : `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

/** A file extension's format word, as the file viewer's facts line says it. */
const FORMAT: Record<string, string> = { png: "PNG", jpg: "JPEG", jpeg: "JPEG", gif: "GIF", webp: "WebP", avif: "AVIF", bmp: "BMP", svg: "SVG", mp4: "MP4", webm: "WebM" };
export const formatOf = (name: string) => { const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : ""; return FORMAT[ext]; };

/** A clip's tile: its poster with the play mark, and its length when known (`seconds`). */
export function VideoThumb({ path, files, seconds }: { path: string; files: FileLinks; seconds?: number }) {
  const [poster, setPoster] = useState(true);
  return (
    <span className="vthumb">
      {poster ? <img src={files.thumb(path)} alt="" loading="lazy" onError={() => setPoster(false)} />
        : <video src={`${files.url(path)}#t=0.1`} preload="metadata" muted playsInline aria-hidden="true" tabIndex={-1} />}
      <span className="vplay" aria-hidden="true"><Icon name="play" /></span>
      {seconds !== undefined && <span className="vlen num" aria-hidden="true">{clipLength(seconds)}</span>}
    </span>
  );
}

export const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** Fit to the window or actual size for a large picture or clip (docs/ux.md §6, the file viewer): it is shown
 * fitted, never enlarged, and `over` says its own pixels are more than it was given, which is when **Actual size**
 * shows. Actual size keeps across steps; turned on by a click on the picture, the point clicked stays under the
 * pointer, else the middle shows. */
export function useFit() {
  const [pic, setPic] = useState<HTMLImageElement | HTMLVideoElement | null>(null);
  const [actual, setActual] = useState(false);
  const [over, setOver] = useState(false);
  const aim = useRef<{ fx: number; fy: number; x: number; y: number } | undefined>(undefined);
  useEffect(() => {
    if (!pic || actual) return;
    const check = () => {
      const [w, h] = pic instanceof HTMLVideoElement ? [pic.videoWidth, pic.videoHeight] : [pic.naturalWidth, pic.naturalHeight];
      setOver(w > 0 && h > 0 && (pic.clientWidth + 1 < w || pic.clientHeight + 1 < h));
    };
    const ro = new ResizeObserver(check);
    ro.observe(pic);
    pic.addEventListener("load", check);
    pic.addEventListener("loadedmetadata", check);
    check();
    return () => { ro.disconnect(); pic.removeEventListener("load", check); pic.removeEventListener("loadedmetadata", check); };
  }, [pic, actual]);
  useLayoutEffect(() => {
    const box = pic?.parentElement;
    if (!actual || !pic || !box) return;
    const p = aim.current;
    aim.current = undefined;
    const b = box.getBoundingClientRect(), r = pic.getBoundingClientRect();
    const left = r.left - b.left + box.scrollLeft, top = r.top - b.top + box.scrollTop;
    box.scrollLeft = p ? left + p.fx * r.width - p.x : (box.scrollWidth - box.clientWidth) / 2;
    box.scrollTop = p ? top + p.fy * r.height - p.y : (box.scrollHeight - box.clientHeight) / 2;
  }, [actual]); // eslint-disable-line react-hooks/exhaustive-deps
  /** A click on the picture: in at the point clicked, or back to fitted. */
  const click = (e: React.MouseEvent<HTMLElement>) => {
    if (!over && !actual) return;
    const box = e.currentTarget.parentElement;
    if (!actual && box) {
      const r = e.currentTarget.getBoundingClientRect(), b = box.getBoundingClientRect();
      aim.current = { fx: (e.clientX - r.left) / r.width, fy: (e.clientY - r.top) / r.height, x: e.clientX - b.left, y: e.clientY - b.top };
    }
    setActual((a) => !a);
  };
  return { ref: setPic, actual, over, toggle: () => setActual((a) => !a), click };
}
export type Fit = ReturnType<typeof useFit>;

/** **Actual size**, a labelled toggle, once the picture is larger than the room it has. */
export function ActualSize({ fit }: { fit: Fit }) {
  return fit.over ? <button type="button" className="sm" aria-pressed={fit.actual} title="At full size, scrolling. Off: fitted to the window." onClick={fit.toggle}>Actual size</button> : null;
}

/** An image shown large over the page; the Files panel's Images tab and a message's inline images share it. */
export function Lightbox({ path, url, onClose, bare }: { path: string; url: string; onClose: () => void; bare?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const el = ref.current; if (el && !el.open) el.showModal(); return () => el?.close(); }, []);
  const [dims, setDims] = useState<string>();
  const name = basename(path);
  const fit = useFit();
  return (
    <dialog ref={ref} className="lightbox" aria-label={name} data-actual={fit.actual || undefined} onCancel={(e) => { e.preventDefault(); onClose(); }}
      onClick={(e) => { if (e.target === ref.current) onClose(); }}>
      <div className="fhead">
        <span className="fname mono">{bare ? name : shown(path)}</span>
        {/* Its own pixels and its format, read from the image once it has loaded; nothing while unknown (no 0×0). */}
        {dims && <span className="lb-facts muted num">{dims}{formatOf(name) && <> {formatOf(name)}</>}</span>}
        <ActualSize fit={fit} />
        <button type="button" className="icon sm" aria-label="Download" title="Download" onClick={() => { const a = document.createElement("a"); a.href = url; a.download = name; a.click(); }}><Icon name="download" /></button>
        <CopyIconButton text={path} label={SHARED_UI.files.copyPath} className="icon sm" />
        <button type="button" className="icon sm" aria-label="Close" title="Close" onClick={onClose}><Icon name="close" /></button>
      </div>
      <div className="lb-img"><img ref={fit.ref} src={url} alt={name} data-fit={fit.over ? (fit.actual ? "out" : "in") : undefined} onClick={fit.click} onLoad={(e) => { const { naturalWidth: w, naturalHeight: h } = e.currentTarget; setDims(w > 0 && h > 0 ? `${w}×${h}` : undefined); }} /></div>
    </dialog>
  );
}
