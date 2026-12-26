// A list of command rules, as Project settings → Code and Settings → Permissions edit it (docs/ux.md).
import type { CommandRule } from "./api.ts";
import { applyEdit, type ListEdit } from "./lists.ts";
import { Icon } from "./icons.tsx";
import { ErrorText } from "./ui.tsx";

const normal = (prefix: string) => prefix.trim().split(/\s+/).join(" ");

/** What the server would refuse, said before Save; empty rows are dropped on Save and refuse nothing. */
export function commandRuleError(rules: CommandRule[]): string {
  const filled = rules.filter(r => r.prefix.trim());
  return filled.some(r => /[\x00-\x1f\x7f-\x9f]/.test(r.prefix) || r.prefix.trim().split(/\s+/).length > 8 || r.prefix.trim().split(/\s+/).some(w => w.length > 64))
    || new Set(filled.map(r => normal(r.prefix))).size < filled.length
    ? "A command prefix has 1 to 8 words, each at most 64 characters, with no control characters. Each prefix can have one rule." : "";
}

/** The rules stored now with the edits made here; rows left empty go. */
export const applyRules = (now: CommandRule[], edit: ListEdit<CommandRule>): CommandRule[] =>
  applyEdit(now, { from: edit.from, to: edit.to.filter((r) => r.prefix.trim()) }, (r) => normal(r.prefix));

/** A row per rule (prefix, Allow | Ask | Forbid, ✕), the empty state, the error and Add rule; the form around it saves. */
export function CommandRuleRows({ rules, onChange }: { rules: CommandRule[]; onChange: (rules: CommandRule[]) => void }) {
  return <>
    {!rules.length && <p className="muted">No rules: commands ask as the mode says.</p>}
    {rules.map((rule, i) => <div className="command-rule" key={i}>
      <input className="mono" aria-label="Command prefix" placeholder="npm test" autoFocus={!rule.prefix} value={rule.prefix} onChange={e => onChange(rules.map((r, n) => n === i ? { ...r, prefix: e.target.value } : r))} />
      <div className="seg" role="group" aria-label={`Decision for ${rule.prefix || "new rule"}`}>
        {(["allow", "ask", "forbid"] as const).map(decision => <button type="button" key={decision} aria-pressed={rule.decision === decision} onClick={() => onChange(rules.map((r, n) => n === i ? { ...r, decision } : r))}>{decision[0]!.toUpperCase() + decision.slice(1)}</button>)}
      </div>
      <button type="button" className="icon sm" aria-label={`Remove ${rule.prefix || "rule"}`} onClick={() => onChange(rules.filter((_, n) => n !== i))}><Icon name="close" /></button>
    </div>)}
    <ErrorText error={commandRuleError(rules)} />
    <button type="button" className="sm" disabled={rules.length >= 100} onClick={() => onChange([...rules, { prefix: "", decision: "ask" }])}>Add rule</button>
  </>;
}
