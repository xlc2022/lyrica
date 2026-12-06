import { useState } from "react";
import type { LoraStrength } from "./api.ts";
import { SERVING_TIPS } from "./serving-tips.ts";

/** An adapter's name: its file name without `.gguf`. */
const loraName = (file: string) => (file.split("/").pop() ?? file).replace(/\.gguf$/i, "");

/**
 * Models' LoRAs, in a thread's drawer or a project's New threads: a typed strength "of 2" per adapter the
 * conversation model loads, empty for the model's own (its placeholder), 0 turning it off for this chat. Each is
 * saved when the field is left, clamped to 0..2; `onChange` gets the strengths set, by file.
 */
export function LoraStrengths({ loras, disabled, bare, onChange }: {
  loras: LoraStrength[]; disabled?: boolean; onChange: (list: { file: string; strength: number }[]) => void;
  /** Its label is the row's (a project's New threads). */
  bare?: boolean;
}) {
  const [texts, setTexts] = useState<Record<string, string>>({});
  const shown = (l: LoraStrength) => texts[l.file] ?? (l.strength === null ? "" : String(l.strength));
  const commit = (file: string) => {
    const text = texts[file];
    setTexts(({ [file]: _, ...rest }) => rest);
    if (text === undefined) return;
    const n = Number(text);
    const next = loras.flatMap((l) => {
      if (l.file !== file) return l.strength === null ? [] : [{ file: l.file, strength: l.strength }];
      return text.trim() === "" || !Number.isFinite(n) ? [] : [{ file, strength: Math.min(2, Math.max(0, Math.round(n * 100) / 100)) }];
    });
    onChange(next);
  };
  const differs = loras.some((l) => l.strength !== null && l.strength !== l.modelStrength);
  return (
    <div className={bare ? "lora-strengths" : "field lora-strengths"}>
      {!bare && <span title={SERVING_TIPS.chatLoras}>LoRAs</span>}
      {loras.map((l) => (
        <label key={l.file} className="lora-strength">
          <code className="raw" title={l.file}>{loraName(l.file)}</code>
          <span className="with-unit">
            <input type="number" min={0} max={2} step={0.1} disabled={disabled} aria-label={`Strength of ${loraName(l.file)}`} placeholder={String(l.modelStrength)}
              value={shown(l)} onChange={(e) => setTexts((t) => ({ ...t, [l.file]: e.target.value }))} onBlur={() => commit(l.file)}
              onKeyDown={(e) => { if (e.key === "Enter") commit(l.file); }} />
            <span className="unit">of 2</span>
          </span>
        </label>
      ))}
      {differs && <p className="meta muted">Chats with other strengths on this model take turns, and each reads its prompt again.</p>}
    </div>
  );
}
