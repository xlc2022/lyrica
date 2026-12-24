import { useEffect, useRef, useState, type CompositionEvent, type FormEvent, type KeyboardEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { request, type BrowserFrame, type BrowserInput } from "./api.ts";
import { Dialog, DrawerClose, ErrorText } from "./ui.tsx";
import { agentName } from "./name.ts";

export function BrowserPrompt({ path, site, left, cancel, error }: {
  path: string; site: string; left: string; cancel: () => void; error: string;
}) {
  const [open, setOpen] = useState(false);
  const [viewer] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, "0")).join(""));
  return <div className="permission" role="group" aria-label="Browser handover" data-pending="Browser">
    <b>{agentName()} needs you in the browser</b>
    <div className="code">{site}</div>
    <p>Check the site before typing. {agentName()} can use this page and any saved logins after you resume.</p>
    <div className="row">
      <button type="button" className="primary" onClick={() => setOpen(true)}>Open browser</button>
      <button type="button" onClick={cancel}>Cancel</button>
      <span className="muted">{left}</span>
    </div>
    <ErrorText error={error} />
    {open && createPortal(<Viewer path={path} viewer={viewer} left={left} site={site} cancel={cancel} close={() => setOpen(false)} error={error} />, document.body)}
  </div>;
}

const keys = ["Enter", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"];
type Point = { x: number; y: number };

function Viewer({ path, site, viewer, left, cancel, close, error }: {
  path: string; site: string; viewer: string; left: string; cancel: () => void; close: () => void; error: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const keyboard = useRef<HTMLInputElement>(null);
  const queue = useRef<BrowserInput[]>([]);
  const finish = useRef(false);
  const [ready, setReady] = useState(false);
  const [origin, setOrigin] = useState(site);
  const [post, setPost] = useState<BrowserFrame["post"]>();
  const answerable = useRef<number | undefined>(undefined);
  const [sending, setSending] = useState<boolean>();
  const [problem, setProblem] = useState("");
  const [zoom, setZoom] = useState(false);
  const [drag, setDrag] = useState(false);
  const [ending, setEnding] = useState(false);
  /** A word the phone's keyboard or an input method is still making in the hidden field: sent when it ends. */
  const composing = useRef(false);
  const pointer = useRef<{ start: Point; last: Point; moved: boolean; drag: boolean } | null>(null);

  // One request in flight. Drain pending input before Resume. Never replay input on a failed request.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    let previous = site;
    const box = canvas.current!.parentElement!;
    let size = box.clientWidth < 900 ? {
      width: Math.max(320, box.clientWidth), height: Math.min(1200, Math.max(240, box.clientHeight)),
    } : undefined;
    const tick = async () => {
      let answer: Extract<BrowserInput, { kind: "form" }> | undefined;
      try {
        if (document.hidden) { timer = window.setTimeout(tick, 500); return; }
        const events = queue.current.splice(0, 32);
        const send = (body: object) => request<BrowserFrame>("POST", path, { viewer, ...body }, { signal });
        if (finish.current && !events.length) {
          await send({ action: "resume" });
          return;
        }
        // After dispatch a second press cannot retract the first, even before React repaints.
        answer = events.find((e) => e.kind === "form");
        if (answer) {
          answerable.current = undefined;
          setSending(answer.allow);
        }
        const frame = await send({ action: "view", events, size });
        size = undefined;
        if (signal.aborted) return;
        if (frame.origin !== previous) {
          queue.current = [];
          pointer.current = null;
          previous = frame.origin;
        }
        setOrigin(frame.origin);
        answerable.current = frame.post?.id;
        setSending(undefined);
        answer = undefined;
        setPost(frame.post);
        const waiting = frame.post;
        if (waiting) {
          // This frame may have been asked for before the press: keep an answer to the form it still shows.
          queue.current = queue.current.filter((e) => e.kind === "form" && e.id === waiting.id);
          finish.current = false;
          setEnding(false);
        }
        if (frame.image) {
          const data = atob(frame.image);
          const bytes = new Uint8Array(data.length);
          for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i);
          const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
          const c = canvas.current;
          if (!c || signal.aborted) { bitmap.close(); return; }
          if (c.width !== frame.width || c.height !== frame.height) {
            c.width = frame.width || bitmap.width;
            c.height = frame.height || bitmap.height;
          }
          c.getContext("2d")!.drawImage(bitmap, 0, 0, c.width, c.height);
          bitmap.close();
        }
        setReady(!!frame.image);
        timer = window.setTimeout(tick, queue.current.length || finish.current ? 0 : 90);
      } catch (err) {
        if (!signal.aborted) {
          setSending(undefined);
          setProblem(answer ? "Couldn’t confirm the form decision. Reopen the browser to check the page." : (err as Error).message);
        }
      }
    };
    timer = window.setTimeout(tick, 0);
    return () => { controller.abort(); clearTimeout(timer); queue.current = []; };
  }, [path, viewer, site]);

  const enabled = ready && !ending && !problem;
  function send(e: BrowserInput) {
    if (!enabled || (e.kind === "form" ? e.id !== answerable.current : !!post)) return;
    if (e.kind === "text" && e.text.length > 4096) {
      setProblem("Too much text. Reopen the browser and paste a shorter selection.");
      return;
    }
    const pending = queue.current;
    const last = pending.at(-1);
    // Only the latest of two moves goes, and of two answers to a form.
    if (last && last.kind === e.kind && (e.kind === "move" || e.kind === "form")) pending.pop();
    if (pending.length >= 128) { setProblem("The connection fell behind. Reopen the browser to continue."); return; }
    pending.push(e);
  }
  function point(e: React.MouseEvent<HTMLCanvasElement>) {
    const c = e.currentTarget, r = c.getBoundingClientRect();
    return { x: Math.max(0, Math.min(c.width - 1, (e.clientX - r.left) * c.width / r.width)),
      y: Math.max(0, Math.min(c.height - 1, (e.clientY - r.top) * c.height / r.height)) };
  }
  function start(e: PointerEvent<HTMLCanvasElement>) {
    if (!e.isPrimary || e.button || !enabled || post) return;
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = point(e);
    const hold = drag || e.pointerType === "mouse";
    pointer.current = { start: p, last: p, moved: false, drag: hold };
    if (hold) send({ kind: "down", ...p });
  }
  function move(e: PointerEvent<HTMLCanvasElement>) {
    const down = pointer.current;
    if (!down || !e.isPrimary) return;
    const p = point(e);
    if (!down.moved && Math.hypot(p.x - down.start.x, p.y - down.start.y) < 8) return;
    down.moved = true;
    if (down.drag) send({ kind: "move", ...p });
    else if (!zoom) send({ kind: "wheel", ...down.start, dx: down.last.x - p.x, dy: down.last.y - p.y });
    down.last = p;
  }
  function end(e: PointerEvent<HTMLCanvasElement>) {
    const down = pointer.current;
    if (!down || !e.isPrimary) return;
    pointer.current = null;
    if (down.drag) send({ kind: "up", ...point(e) });
    else if (!down.moved && e.type === "pointerup") send({ kind: "click", ...point(e) });
  }
  function key(e: KeyboardEvent) {
    // Leave Tab available to move focus back to the drawer controls.
    if (e.key === "Tab") return;
    // Safari ends the word before the key that accepted it, which only its key code 229 then tells apart.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.key === "Process" || e.key === "Unidentified") return;
    if ((e.ctrlKey || e.metaKey) && e.key === "a") send({ kind: "key", key: "Control+a" });
    else if (keys.includes(e.key)) send({ kind: "key", key: e.key });
    else if (e.target === canvas.current && !e.metaKey && !e.ctrlKey && e.key.length === 1) send({ kind: "text", text: e.key });
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  /** Sends what the hidden field holds past its leading space, which a Backspace deletes, and clears it. */
  function typed(e: FormEvent<HTMLInputElement> | CompositionEvent<HTMLInputElement>) {
    const field = e.currentTarget;
    const text = field.value.startsWith(" ") ? field.value.slice(1) : field.value;
    if (!field.value) send({ kind: "key", key: "Backspace" });
    else if (text) send({ kind: "text", text });
    field.value = " ";
  }
  /** Ends a word still being made, so it goes before the button pressed; leaving the field ends it, and going back keeps the phone's keyboard open. */
  function settle() {
    if (!composing.current) return;
    keyboard.current?.blur();
    keyboard.current?.focus({ preventScroll: true });
  }
  return <Dialog labelledBy="browser-site" className="browser-dialog" onCancel={close} onSubmit={() => {}}>
    <div className="drawer">
      <div className="drawer-head">
        <div><b id="browser-site" dir="ltr">{origin}</b><div className="muted">{left}</div></div>
        <DrawerClose onClose={close} />
      </div>
      <div className="browser-screen" data-zoom={zoom}>
        {!ready && !problem && <span role="status">Connecting…</span>}
        <canvas tabIndex={0} aria-label="Live browser" ref={canvas} hidden={!ready || !!problem}
          style={{ touchAction: zoom && !drag ? "pan-x pan-y" : "none" }}
          onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={end}
          onWheel={(e) => send({ kind: "wheel", ...point(e), dx: e.deltaX, dy: e.deltaY })} onKeyDown={key} />
        <ErrorText error={problem || error} />
      </div>
      {post ? <div className="browser-controls">
        <b role="status">{sending === undefined ? `Send this form to ${post.origin} (${post.method})?`
          : sending ? `Sending form to ${post.origin}…` : "Cancelling submission…"}</b>
        <button type="button" disabled={!enabled || sending !== undefined} onClick={() => send({ kind: "form", id: post.id, allow: false })}>Don’t send</button>
        <button type="button" className="primary" disabled={!enabled || sending !== undefined} onClick={() => send({ kind: "form", id: post.id, allow: true })}>Send form</button>
      </div> : <div className="browser-controls">
        <button type="button" disabled={!enabled} onClick={() => setZoom(!zoom)}>{zoom ? "Fit" : "Zoom"}</button>
        <button type="button" disabled={!enabled} aria-pressed={drag} onClick={() => setDrag(!drag)}>Drag</button>
        <button type="button" disabled={!enabled} onClick={() => keyboard.current?.focus({ preventScroll: true })}>Keyboard</button>
        <input ref={keyboard} className="browser-keys" tabIndex={-1} aria-label="Type in browser" defaultValue=" " autoCorrect="off" autoCapitalize="off" autoComplete="off" spellCheck={false}
          onKeyDown={key} onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={(e) => { composing.current = false; typed(e); }}
          onInput={(e) => { if (!composing.current && !(e.nativeEvent as InputEvent).isComposing) typed(e); }} />
        <button type="button" disabled={!enabled} onClick={() => { settle(); send({ kind: "key", key: "Tab" }); }}>Tab</button>
        <button type="button" disabled={!enabled} onClick={() => { settle(); send({ kind: "key", key: "Enter" }); }}>Enter</button>
      </div>}
      <div className="drawer-foot">
        <button type="button" onClick={cancel}>Cancel</button>
        <button type="button" className="primary" disabled={!enabled || !!post} onClick={() => { settle(); finish.current = true; setEnding(true); }}>Resume</button>
      </div>
    </div>
  </Dialog>;
}
