// Writing a message: Enter sends (Shift+Enter for a new line, except on touch
// keyboards), files attach from the "+" menu, by drag or paste. The box holds
// the text above one row with "+", the mic (dictation goes in at the caret),
// the thread's mode (Shift+Tab cycles) and Send (Stop during a turn with an
// empty draft). "/" at the start opens the commands (Commands.tsx). The unsent text is kept on lyricad, one
// draft per thread, never in the browser.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { upload, type Pool, type ThreadSettings, type ThreadSettingsChange } from "./api.ts";
import { draftOf } from "./drafts.ts";
import { useHandover } from "./new-thread.ts";
import { Icon } from "./icons.tsx";
import { agentName } from "./name.ts";
import { ATTACH_EVENT, ATTACH_KEY, EDIT_IMAGE_EVENT, EDIT_MESSAGE_EVENT, type EditMessageRequest, take, type AttachRequest, type EditImageRequest } from "./links.ts";
import { basename, findPaths, isImagePath, PATH, Thumb, type FileLinks } from "./paths.tsx";
import { ModePicker, nextMode, ToolsMenu, type GrantedMachine } from "./Modes.tsx";
import { FailedClip, MicButton, stopReading, useDictation } from "./Voice.tsx";
import { sendsOnEnter, useAlive } from "./ui.tsx";
import { useCommands, type CommandEnv } from "./Commands.tsx";
import SHARED_UI from "./shared.json";

interface Upload { id: number; name: string; progress: number; error?: string }

export function ComposerRow({ settings, onSettings, onAttach, onTools, mic, children }: {
  settings?: ThreadSettings; onSettings: (change: ThreadSettingsChange) => void;
  onAttach: (files: Iterable<File>) => void; onTools?: () => void;
  mic: ComponentProps<typeof MicButton>; children?: ReactNode;
}) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <div className="composer-row">
      <ToolsMenu settings={settings} onAttach={() => picker.current?.click()} onChange={onSettings} onOpen={onTools} />
      <input ref={picker} type="file" multiple hidden onChange={(e) => { onAttach(e.target.files ?? []); e.target.value = ""; }} />
      <MicButton {...mic} />
      <span className="spacer" />
      {children}
    </div>
  );
}

export function Composer({ pool, base, busy, onSend, onStop, settings, machines, onSettings, onError, onLost, commands }: {
  pool: Pool; base: string; busy: boolean; /** `draft`: the unsent text as this box last loaded or saved it, which the send clears. */
  onSend: (text: string, draft?: string) => Promise<boolean>;
  /** Stops the turn and hands back the text of the follow-ups that drops. */
  /** Answers the text of the messages it dropped. */
  onStop: () => Promise<string>;
  settings?: ThreadSettings;
  /** The thread's granted machines with their limits, for the mode menu. */
  machines?: GrantedMachine[];
  onSettings: (change: ThreadSettingsChange) => void;
  /** Dictation's, commands' and the unsent text's problems, for the conversation's error line. */
  onError: Dispatch<SetStateAction<string>>;
  /** Says what went wrong once the thread has been left, where nothing here shows it. */
  onLost: (message: string) => void;
  /** What "/" commands work on (Commands.tsx); absent, the box has none. */
  commands?: CommandEnv;
}) {
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [dragging, setDragging] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const nextId = useRef(0);
  const alive = useAlive();

  // The unsent text (drafts.ts): one copy per thread, so a second box for it beside an open file shows the same.
  const unsent = useMemo(() => draftOf(base), [base]);
  const report = useRef(onError);
  report.current = onError;
  // Where the caret stood from the end, when text came in above it.
  const caret = useRef<[number, number]>(undefined);
  const subscribe = useCallback((show: () => void) => {
    let told = "";
    const tell = () => {
      const { problem } = unsent, was = told;
      told = problem;
      if (problem || was) report.current((shown) => problem || (shown === was ? "" : shown));
    };
    const leave = unsent.subscribe((change) => {
      if (change === "problem") return tell();
      const el = area.current;
      if (change === "above" && el && document.activeElement === el) caret.current = [el.value.length - el.selectionStart, el.value.length - el.selectionEnd];
      show();
    });
    tell();
    return leave;
  }, [unsent]);
  const draft = useSyncExternalStore(subscribe, () => unsent.text);
  const setDraft = useCallback((next: string | ((d: string) => string)) => unsent.set(next), [unsent]);
  useLayoutEffect(() => {
    const el = area.current, from = caret.current;
    caret.current = undefined;
    if (el && from) el.setSelectionRange(el.value.length - from[0], el.value.length - from[1]);
  }, [draft]);

  // Attach from the Files panel: its paths go in on their own lines, as an upload's does. Chosen on the
  // Files page on a phone, they wait in session storage for this thread's box.
  const addPaths = useCallback((paths: string[]) => {
    setDraft((d) => (d && !d.endsWith("\n") ? `${d}\n` : d) + paths.map((p) => `${p}\n`).join(""));
    area.current?.focus();
  }, [setDraft]);
  useEffect(() => {
    const on = (e: Event) => {
      const { detail } = e as CustomEvent<AttachRequest>;
      if (detail.base !== base) return;
      detail.handled = true;
      addPaths(detail.paths);
    };
    addEventListener(ATTACH_EVENT, on);
    const kept = take<AttachRequest>(ATTACH_KEY, base);
    if (kept) addPaths(kept.paths);
    return () => removeEventListener(ATTACH_EVENT, on);
  }, [base, addPaths]);

  useEffect(() => {
    const on = (e: Event) => {
      const { detail } = e as CustomEvent<EditImageRequest>;
      if (detail.base !== base) return;
      detail.handled = true;
      setDraft((d) => d.trim() ? `${d.replace(/\s+$/, "")}\nEdit ${detail.path}: ` : `Edit ${detail.path}: `);
      onSettings({ images: true });
      area.current?.focus();
    };
    addEventListener(EDIT_IMAGE_EVENT, on);
    return () => removeEventListener(EDIT_IMAGE_EVENT, on);
  }, [base, onSettings, setDraft]);

  useEffect(() => {
    const on = (e: Event) => {
      const { detail } = e as CustomEvent<EditMessageRequest>;
      if (detail.base !== base) return;
      detail.handled = true; unsent.handBack(detail.text); area.current?.focus();
    };
    addEventListener(EDIT_MESSAGE_EVENT, on);
    return () => removeEventListener(EDIT_MESSAGE_EVENT, on);
  }, [base, unsent]);

  // Dictated text goes in at the caret, with a space on each side where it meets other text.
  const insert = useCallback((text: string) => {
    const el = area.current;
    const at = el ? el.selectionStart : draft.length;
    const end = el ? el.selectionEnd : at;
    setDraft((d) => {
      const before = d.slice(0, at);
      const after = d.slice(end);
      const piece = (before && !/\s$/.test(before) ? " " : "") + text + (after && !/^\s/.test(after) ? " " : "");
      const caret = before.length + piece.length;
      requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(caret, caret); });
      return before + piece + after;
    });
  }, [draft.length, setDraft]);
  const mic = useDictation({ base, onText: insert, onError });

  // "/" commands: a popover above the box while one is typed; a sent line naming one runs it instead.
  const [said, setSaid] = useState("");
  const menuId = useId();
  const cmd = useCommands(draft, (t) => { setDraft(t); area.current?.focus(); }, commands,
    { say: setSaid, fail: onError, back: (line) => { unsent.handBack(line); area.current?.focus(); }, id: menuId });

  const moving = useHandover({
    // /new empties the box, then starts the thread.
    pool, base, area, empty: () => unsent.loaded && !unsent.text,
    gave: () => { unsent.set(""); unsent.save(); },
    take: setDraft,
  });

  // Grow with the text, up to the CSS max-height. The text is measured in a hidden copy of the box: collapsing the box
  // itself to measure it would, for that layout, hand its height to the conversation above, and a conversation
  // following its streaming tail would bounce on every keystroke (#986).
  // Before paint, so the conversation above makes room for a new line in the same frame as the line itself.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = `${fitHeight(el) + 2}px`;
  }, [draft]);

  // Images named in the draft (an upload puts its path on a line of its own) show as thumbnails above the box, each
  // with an ✕ that takes its line out, or its path where a sentence names it (docs/ux.md §6, The message box).
  const images = useMemo(() => [...new Set(findPaths(draft).map((p) => p.path).filter(isImagePath))], [draft]);
  const links = useMemo((): FileLinks => ({
    href: () => "", url: (p) => `${base}/files/content?path=${encodeURIComponent(p)}`, thumb: (p) => `${base}/files/thumb?path=${encodeURIComponent(p)}`,
  }), [base]);
  const detach = (path: string) => setDraft((d) => d.split("\n").filter((line) => line.trim() !== path).join("\n")
    // What Edit… wrote goes whole; elsewhere only the path does.
    .replaceAll(`Edit ${path}: `, "").replace(PATH, (p) => (p === path ? "" : p)));

  const attach = (files: Iterable<File>) => {
    for (const file of files) {
      const id = nextId.current++;
      const release = unsent.hold(); // left meanwhile, the thread's unsent text still gets the path
      setUploads((u) => [...u, { id, name: file.name, progress: 0 }]);
      const update = (patch: Partial<Upload>) => setUploads((u) => u.map((x) => (x.id === id ? { ...x, ...patch } : x)));
      upload(`${base}/uploads?name=${encodeURIComponent(file.name)}`, file, (progress) => update({ progress }))
        .then(({ path }) => {
          setDraft((d) => (d && !d.endsWith("\n") ? `${d}\n` : d) + path + "\n");
          setUploads((u) => u.filter((x) => x.id !== id));
          area.current?.focus();
        }, (e: Error) => { if (alive.current) update({ error: e.message }); else onLost(`${file.name} not uploaded: ${e.message}`); })
        .finally(release);
    }
  };

  const submit = async () => {
    const text = draft.trim();
    if (!text || moving()) return;
    if (!uploads.length && cmd.runLine(text)) return;
    if (uploads.some((x) => !x.error)) return;
    stopReading();
    await unsent.send(text, (stored) => onSend(text, stored));
  };

  // The thread's box gets the text even when it was left meanwhile.
  const stop = async () => {
    const release = unsent.hold();
    try { unsent.handBack(await onStop()); } finally { release(); }
  };

  return (
    <form
      className="composer"
      data-dragging={dragging}
      data-has-text={!!draft.trim()}
      data-mic={mic.state}
      onSubmit={(e) => { e.preventDefault(); void submit(); }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => { e.preventDefault(); setDragging(false); attach(e.dataTransfer.files); }}
    >
      <div className="composer-wrap">
        {cmd.menu}
        <p className="sr-only" aria-live="polite">{said}</p>
        {images.length > 0 && (
          <ul className="attachments" aria-label="Attached images">
            {images.map((p) => (
              <li key={p}>
                <Thumb path={p} alt={basename(p)} files={links} />
                <button type="button" className="icon sm" aria-label={`Remove ${basename(p)}`} title="Remove" onClick={() => detach(p)}><Icon name="close" /></button>
              </li>
            ))}
          </ul>
        )}
        {uploads.length > 0 && (
          <ul className="uploads" aria-label="Uploads">
            {uploads.map((x) => (
              <li key={x.id}>
                <span className="name">{x.name}</span>
                {x.error
                  ? <><span className="error">{x.error}</span><button type="button" className="icon sm" aria-label={`Dismiss ${x.name}`} onClick={() => setUploads((u) => u.filter((y) => y.id !== x.id))}><Icon name="close" /></button></>
                  : <progress max={1} value={x.progress} aria-label={`Uploading ${x.name}`} />}
              </li>
            ))}
          </ul>
        )}
        <FailedClip mic={mic} />
        <div className="composer-box">
          <textarea
            ref={area}
            rows={1}
            aria-label="Message"
            placeholder={mic.state === "recording" ? "Listening…" : busy ? SHARED_UI.messages.followUp : `Message ${agentName()}`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => unsent.save()}
            onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); attach(e.clipboardData.files); } }}
            {...cmd.aria}
            onKeyDown={(e) => {
              if (mic.state === "idle" && cmd.onKeyDown(e)) return;
              if (e.key === "Tab" && e.shiftKey && settings) { e.preventDefault(); onSettings({ mode: nextMode(settings.mode, settings.bypassAllowed, settings.parentMode) }); return; }
              // While listening: Enter stops and transcribes, Escape throws the clip away.
              if (mic.state === "recording" && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void mic.stop(); return; }
              if (mic.state !== "idle" && e.key === "Escape") { e.preventDefault(); mic.discard(); return; }
              if (sendsOnEnter(e)) { e.preventDefault(); void submit(); }
            }}
          />
        </div>
        <ComposerRow settings={settings} onSettings={onSettings} onAttach={attach}
          mic={{ state: mic.state, seconds: mic.seconds, speech: settings?.speech, onStart: () => void mic.start(), onStop: () => void mic.stop() }}>
          {settings && <ModePicker mode={settings.mode} machines={machines} bypass={settings.bypassAllowed} parent={settings.parentMode} onChange={(mode) => onSettings({ mode })} />}
          {/* Keyed apart: Stop can put text back in the box, and one button turned into Send during the click would send it. */}
          {busy && !draft.trim()
            ? <button key="stop" type="button" className="icon send" aria-label="Stop" title="Stop" onClick={() => void stop()}><Icon name="stop" /></button>
            : <button key="send" type="submit" className="icon send" aria-label="Send" title={busy ? "Send when the turn ends" : "Send"} disabled={!draft.trim()}><Icon name="up" /></button>}
        </ComposerRow>
      </div>
    </form>
  );
}

/** The hidden box `fitHeight` measures text in, made once. */
let measurer: HTMLTextAreaElement | undefined;

/** The height a textarea's text needs, measured in a hidden copy so the textarea's own layout never changes. */
function fitHeight(el: HTMLTextAreaElement): number {
  if (!measurer) {
    measurer = document.createElement("textarea");
    measurer.setAttribute("aria-hidden", "true");
    measurer.tabIndex = -1;
    Object.assign(measurer.style, { position: "fixed", top: "0", left: "-10000px", visibility: "hidden", overflow: "hidden", height: "0", pointerEvents: "none" });
  }
  if (!measurer.isConnected) document.body.append(measurer);
  const cs = getComputedStyle(el);
  for (const k of ["fontFamily", "fontSize", "fontWeight", "fontStyle", "fontStretch", "fontVariant", "fontFeatureSettings", "letterSpacing", "wordSpacing", "lineHeight", "tabSize", "textIndent", "textTransform", "whiteSpace", "overflowWrap", "wordBreak",
    "boxSizing", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "borderStyle", "minHeight"] as const) {
    measurer.style[k] = cs[k];
  }
  measurer.style.width = `${el.getBoundingClientRect().width}px`;
  measurer.value = el.value;
  return measurer.scrollHeight;
}
