// The context window question (docs/ux.md, "The context window question"): the turn's model has no known
// context window, so nothing was sent. Save sets the model's window for every thread and sends what waits.
import { useId, useState } from "react";
import { post, type ContextAsk } from "./api.ts";
import { ErrorText, useAction } from "./ui.tsx";

/** The longest window the field takes, in tokens; larger values clamp to it (the server refuses past it too). */
export const CONTEXT_MAX = 10_000_000;

const clamp = (text: string) => Math.min(CONTEXT_MAX, Math.max(1, Number(text) || 1));

export function ContextQuestion({ base, ask }: { base: string; ask: ContextAsk }) {
  const title = `How long is ${ask.model}'s context window?`;
  const id = useId();
  const [text, setText] = useState("");
  const [run, busy, error] = useAction();
  // Not now leaves a line saying why the message waits; Set it opens the card again here.
  const [reopened, setReopened] = useState(false);
  if (!ask.canSet) return (
    <section className="question-card context-card" aria-label="No reply" role="alert">
      <div className="question-title">No reply</div>
      <p className="error">{ask.model}'s context window is unknown. Ask an administrator to set it.</p>
    </section>
  );
  const save = () => run(() => post(`${base}/context`, { contextWindow: clamp(text) }));
  if (ask.dismissed && !reopened) return (
    <p className="muted context-line">Not sent: {ask.model}'s context window is unknown. <button type="button" className="link sm" onClick={() => setReopened(true)}>Set it</button></p>
  );
  return (
    <section className="question-card context-card" aria-label={title} data-pending="Question">
      <div className="question-title">{title}</div>
      <div className="card-keep">
        <label htmlFor={id} title="Saved as this model's context window in Models → Text models, for every thread.">Context window</label>
        <input id={id} type="text" inputMode="numeric" value={text} disabled={busy}
          onChange={(e) => setText(e.target.value.replace(/[^0-9]/g, "").slice(0, 8))}
          onBlur={() => text && setText(String(clamp(text)))}
          onKeyDown={(e) => { if (e.key === "Enter" && text) save(); }} />
        <span className="muted">tokens, of <span className="num">{CONTEXT_MAX.toLocaleString("en-US")}</span></span>
      </div>
      <ErrorText error={error} />
      <div className="question-options">
        <button type="button" className="primary" disabled={busy || !text} title="Saved for this model in every thread; the reply starts." onClick={save}><span>Save</span></button>
        <button type="button" disabled={busy} onClick={() => run(() => post(`${base}/context`, {})).then((ok) => ok && setReopened(false))}><span>Not now</span></button>
      </div>
    </section>
  );
}

/** The question once answered: under the message it held, until the turn is stored. */
export function ContextAnswered({ model, tokens }: { model: string; tokens: number }) {
  return (
    <section className="question-card context-card" aria-label={`How long is ${model}'s context window?`}>
      <div className="question-title">How long is {model}'s context window?</div>
      <p className="question-result">✓ <span className="num">{tokens.toLocaleString("en-US")}</span> tokens</p>
    </section>
  );
}
