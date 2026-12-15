// Machines (DESIGN.md "Machines", docs/ux.md section 6): the Machines section
// of Settings with a row per machine and its drawer, and under it the Add
// machine page (settings/machines/new), which Replace key
// (settings/machines/<name>/key) opens at its Fingerprint step.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  del, get, patch, post, u,
  type MachineChange, type MachineInfo, type MachineInput, type MachineLimit, type MachineProbe, type Pool,
  sentence,
} from "./api.ts";
import { CopyButton } from "./CopyButton.tsx";
import { ModeItem, MODES } from "./Modes.tsx";
import { checkSudoers, nixosSudo, nixosSudoModule, ROOT_LIMITS, sudoersCommand } from "../../core/src/workspace/sudoers.ts";
import { cleanupWhere, machineCleanup } from "../../core/src/workspace/machine-cleanup.ts";
import { Icon } from "./icons.tsx";
import { agentName } from "./name.ts";
import { go, href } from "./route.ts";
import type { ShellContext } from "./Shell.tsx";
import { ConfirmDialog, Dialog, ErrorText, useAction, useDismiss, useLoad } from "./ui.tsx";

/** The three modes a machine's limit can be, loosest last. */
const LIMITS: MachineLimit[] = ["ask", "acceptEdits", "auto"];
const POOLS: Record<Pool, string> = { general: "General", private: "Private" };
/** The account her own machines start with; the key block makes it where the machine lacks it. */
const HER_ACCOUNT = "lyrica";

/** An SSH machine's account@host[:port] as its account and the rest, which the drawer edits; a Proxmox address has no account. */
function splitAddress(m: MachineInfo): { account?: string; rest: string } {
  const at = m.kind === "ssh" ? m.address.indexOf("@") : -1;
  return at < 0 ? { rest: m.address } : { account: m.address.slice(0, at), rest: m.address.slice(at + 1) };
}

/**
 * At most one state per row: a dot's colour and its word, with the duration in mono where there is one. `refused` is a
 * private machine she is kept from because its address left the user's network: the row's ⋯ has Use anyway while it stands.
 */
export function machineState(m: MachineInfo, now = Date.now()): { tone: "ok" | "warn" | "bad"; word: string; detail?: string; refused?: true } | undefined {
  if (m.state?.kind === "keyChanged") return { tone: "bad", word: "Key changed" };
  if (m.state?.kind === "unreachable") return { tone: "warn", word: "Unreachable", detail: duration(now - Date.parse(m.state.since)) };
  if (m.state?.kind === "offNetwork") return { tone: "warn", word: "Off network", ...(m.pool === "private" ? { refused: true } : {}) };
  if (m.offNetwork) return { tone: "warn", word: "Off network" };
  if (m.state?.kind === "online") return { tone: "ok", word: "Online" };
  return undefined;
}

/** "16 days", "3 h", "20 min": one unit, no decimals. */
export function duration(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} days`;
}

/** The facts line under a machine's name: address, pool, how she reaches it, and its limit as a phrase. */
function facts(m: MachineInfo): string {
  return [m.address, POOLS[m.pool], m.kind === "proxmox" ? "Proxmox API · token" : "SSH · key", `up to ${MODES[m.limit].label}`].join(" · ");
}

/** The row's state as a dot class (docs/ux.md: green ok, amber warn, red bad). */
const DOT: Record<"ok" | "warn" | "bad", string> = { ok: "up", warn: "away", bad: "down" };

/** Where the Machines section's own pages live: `rest` is what follows `settings/machines/` in the hash. */
export function MachinesSection({ ctx, rest }: { ctx: ShellContext; rest: string }) {
  const [first, second] = rest.split("/");
  if (first === "new" && !second) return <MachinePage ctx={ctx} />;
  if (first && second === "key") return <MachinePage ctx={ctx} name={first} />;
  return <MachinesList ctx={ctx} />;
}

function MachinesList({ ctx }: { ctx: ShellContext }) {
  const userId = ctx.user.id;
  const machines = useLoad(() => get<MachineInfo[]>(u(userId, "machines")), [userId]);
  const [run, , error] = useAction();
  const [open, setOpen] = useState<string>();
  const [removing, setRemoving] = useState<MachineInfo>();
  // A private machine she is refused because it went off network: her threads may use it again once its dialog is confirmed.
  const [using, setUsing] = useState<MachineInfo>();
  const list = machines.data ?? [];
  const current = list.find((m) => m.name === open);
  // The answer is the whole row: merged into the old one, a state it no longer has would stay.
  const replace = (m: MachineInfo) => machines.set(list.map((x) => (x.name === m.name ? m : x)));
  return (
    <section className="card" aria-labelledby="h-machines">
      <div className="section-head">
        <h2 id="h-machines">Machines</h2>
        <a href={href({ page: "settings", userId, section: "machines/new" })}>Add machine</a>
      </div>
      <ErrorText error={machines.error || error} />
      {machines.data && !list.length && <p className="muted">None yet.</p>}
      {list.length > 0 && (
        <ul className="list machines">
          {list.map((m) => {
            const state = machineState(m);
            return (
              <li key={m.name} className="machine-row">
                <button type="button" className="machine-open" aria-haspopup="dialog" aria-expanded={open === m.name} onClick={() => setOpen(m.name)}>
                  <span className="machine-name">{m.name}{m.asUser && <> <span className="pill warn">Your account</span></>}</span>
                  <span className="machine-facts">{facts(m)}</span>
                </button>
                {state && (
                  <span className="state-word">
                    <span className={`dot ${DOT[state.tone]}`} aria-hidden="true" />{state.word}{state.detail && <span className="num mono"> {state.detail}</span>}
                  </span>
                )}
                <RowMenu label={`Actions for ${m.name}`} items={[
                  { label: "Edit", onPick: () => setOpen(m.name) },
                  { label: "Replace key", onPick: () => go({ page: "settings", userId, section: `machines/${encodeURIComponent(m.name)}/key` }) },
                  ...(state?.refused ? [{ label: "Use anyway", onPick: () => setUsing(m) }] : []),
                  { label: "Remove", danger: true, onPick: () => setRemoving(m) },
                ]} />
              </li>
            );
          })}
        </ul>
      )}
      {current && (
        <>
          <MachineDrawer userId={userId} machine={current} onSaved={(m) => { replace(m); setOpen(undefined); }} onClose={() => setOpen(undefined)} />
          <div className="scrim drawer-scrim" aria-hidden="true" onClick={() => setOpen(undefined)} />
        </>
      )}
      {removing && (
        <RemoveMachine machine={removing} onCancel={() => setRemoving(undefined)}
          onConfirm={() => { const m = removing; setRemoving(undefined); void run(async () => { await del(u(userId, "machines", m.name)); machines.reload(); }); }} />
      )}
      {using && (
        <ConfirmDialog title="Outside your network" sentence={offNetworkSentence(using.name, "Use it anyway?")}
          confirm="Use anyway" onCancel={() => setUsing(undefined)}
          onConfirm={() => { const m = using; setUsing(undefined); void run(async () => { replace(await post<MachineInfo>(u(userId, "machines", m.name, "confirm-off-network"), {})); }); }} />
      )}
    </section>
  );
}

/**
 * Remove's dialog: its sentence, then what she left on the machine as optional commands, a code block each with
 * Copy in its head as the Add machine page's sudo blocks have it. Removing never runs them: she can't reach the
 * machine as anyone but herself, and the user may keep her account for another Lyrica.
 */
function RemoveMachine({ machine, onCancel, onConfirm }: { machine: MachineInfo; onCancel: () => void; onConfirm: () => void }) {
  const steps = machineCleanup(machine);
  return (
    <Dialog labelledBy="remove-machine-title" className="remove-machine" onCancel={onCancel} onSubmit={onConfirm}>
      <h2 id="remove-machine-title">Remove machine</h2>
      <p>Remove {machine.name}? Every thread that uses it loses it, and the agent's key for it is forgotten.</p>
      {steps.length > 0 && (
        <section className="machine-sudo" aria-labelledby="remove-machine-cleanup">
          <h3 className="eyebrow" id="remove-machine-cleanup">Clean up {machine.name}</h3>
          <p className="muted small">Optional, before or after removing it: run any of these on the machine {cleanupWhere(machine)}.</p>
          {steps.map((s) => (
            <div className="code-block" key={s.name}>
              <div className="code-head"><span className="code-lang">{s.name}</span><CopyButton text={s.command} label="Copy" ariaLabel={`Copy ${s.name.toLowerCase()}`} className="code-copy" /></div>
              <p className="muted sudo-hint">{s.hint}</p>
              <pre><code>{s.command}</code></pre>
            </div>
          ))}
        </section>
      )}
      <div className="dlg-actions">
        <button type="button" onClick={onCancel}>Cancel</button>
        <button type="submit" className="danger primary" autoFocus>Remove</button>
      </div>
    </Dialog>
  );
}

/** The dialog's one sentence for a private machine outside the network, ending in its question. */
function offNetworkSentence(name: string, question: string): string {
  return `${name} is outside your network, so a private thread's commands and files would leave it. ${question}`;
}

/** The row's ⋯: rare actions, Remove last and in danger text. */
export function RowMenu({ label, items, open: shown, onOpen }: {
  label: string; items: { label: string; danger?: boolean; /** Shown greyed out; its title says why. */ disabled?: boolean; title?: string; onPick: () => void }[];
  /** Held by the row instead, which can open it too (a long press on To review's rows). */
  open?: boolean; onOpen?: (open: boolean) => void;
}) {
  const [own, setOwn] = useState(false);
  const open = shown ?? own;
  const setOpen = onOpen ?? setOwn;
  const ref = useRef<HTMLSpanElement>(null);
  const close = useCallback(() => setOpen(false), [setOpen]);
  useDismiss(ref, open, close);
  // It opens leftward from the ⋯; a ⋯ that wrapped to a row's start on a phone opens rightward instead, so the menu stays on screen.
  const menu = useRef<HTMLDivElement>(null);
  const [start, setStart] = useState(false);
  useLayoutEffect(() => { if (!open) setStart(false); else if (!start && (menu.current?.getBoundingClientRect().left ?? 0) < 0) setStart(true); }, [open, start]);
  return (
    <span className="row-menu" ref={ref}>
      <button type="button" className="icon sm" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="more" />
      </button>
      {open && (
        <div className={start ? "menu start" : "menu"} role="menu" ref={menu}>
          {items.map((it) => it.disabled
            // aria-disabled, not disabled: it stays focusable and its tooltip shows in every browser.
            ? <button key={it.label} type="button" role="menuitem" aria-disabled="true" title={it.title} onClick={(e) => e.preventDefault()}>{it.label}</button>
            : <button key={it.label} type="button" role="menuitem" className={it.danger ? "danger" : ""} title={it.title} onClick={() => { close(); it.onPick(); }}>{it.label}</button>)}
        </div>
      )}
    </span>
  );
}

/** Editing one machine: its address, folder and pool, and Mode limit as the message box's three-item mode list. Save at the foot. */
function MachineDrawer({ userId, machine, onSaved, onClose }: { userId: string; machine: MachineInfo; onSaved: (m: MachineInfo) => void; onClose: () => void }) {
  // The account is fixed once added, so only the host and port are edited; the account is a fact under Address.
  const { account, rest } = splitAddress(machine);
  const [address, setAddress] = useState(rest);
  const [root, setRoot] = useState(machine.root ?? "");
  const [pool, setPool] = useState(machine.pool);
  const [limit, setLimit] = useState(machine.limit);
  const [run, busy, error] = useAction();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    ref.current?.focus();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [onClose]);
  const change: MachineChange = {
    ...(address.trim() !== rest ? { address: account ? `${account}@${address.trim()}` : address.trim() } : {}),
    ...(machine.kind === "ssh" && (root || null) !== machine.root ? { root: root || null } : {}),
    ...(pool !== machine.pool ? { pool } : {}),
    ...(limit !== machine.limit ? { limit } : {}),
  };
  const changed = Object.keys(change).length > 0;
  const save = () => run(async () => onSaved(await patch<MachineInfo>(u(userId, "machines", machine.name), change)));
  return (
    <aside ref={ref} tabIndex={-1} className="drawer" aria-label={machine.name}>
      <div className="drawer-head">
        <h2>{machine.name}</h2>
        <button type="button" className="icon sm" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
      </div>
      <form className="drawer-body" onSubmit={(e) => { e.preventDefault(); if (changed) void save(); }}>
        <fieldset className="group" disabled={busy}>
          <legend>{machine.kind === "proxmox" ? "Proxmox" : "SSH"}</legend>
          <label className="field"><span>Address</span><input className="mono" value={address} onChange={(e) => setAddress(e.target.value)} /></label>
          {account && (
            <div className="field">
              <label className="field"><span>User</span><input className="mono" value={account} readOnly aria-describedby="machine-user-hint" /></label>
              <p className="muted small" id="machine-user-hint">Fixed once added. Another account needs the machine removed and added again.</p>
            </div>
          )}
          {machine.kind === "ssh" && <label className="field"><span>Folder</span><input className="mono" value={root} placeholder="/" onChange={(e) => setRoot(e.target.value)} /></label>}
          {machine.kind === "proxmox" && <p className="muted small mono">{machine.tokenId}</p>}
          <label className="field"><span>Pool</span>
            <select value={pool} onChange={(e) => setPool(e.target.value as Pool)}>
              {(Object.keys(POOLS) as Pool[]).map((p) => <option key={p} value={p}>{POOLS[p]}</option>)}
            </select>
          </label>
          {pool !== machine.pool && <p className="warn-text" role="note">A new pool takes it from every thread that has it.</p>}
        </fieldset>
        <fieldset className="group" disabled={busy}>
          <legend>Mode limit</legend>
          <div className="mode-list" role="radiogroup" aria-label="Mode limit">
            {LIMITS.map((m) => <ModeItem key={m} mode={m} role="radio" checked={m === limit} onClick={() => setLimit(m)} />)}
          </div>
        </fieldset>
        <ErrorText error={error} />
        <div className="row drawer-foot">
          <button type="submit" className="primary" disabled={busy || !changed}>Save</button>
        </div>
      </form>
    </aside>
  );
}

type Kind = "ssh" | "proxmox";
type Account = "hers" | "mine";
/** Add machine's System: NixOS reads no sshd or sudoers drop-ins, so its setup is a module for the configuration. */
type System = "linux" | "nixos";

/** What logging in as the user's own account gives her, shown before it can be chosen (docs/workspace.md, "Your own account"; for Proxmox, "Your own Proxmox user"). */
export function accountWarnings(pool: Pool, kind: Kind = "ssh"): string[] {
  if (kind === "proxmox") {
    return [
<<<<<<< HEAD
      "A separated token (--privsep 1) has only the roles the setup gives it: reading everywhere and power on the VMs you list. Without separation it would have everything your user has, so Confirm refuses a token that can do more.",
      `Proxmox's log shows what ${agentName()} does as your user's token.`,
=======
      "A separated token (--privsep 1) has only the roles the setup gives it: reading everywhere and power on the VMs listed. Without separation it would have everything its user has, so Confirm refuses a token that can do more.",
      `Proxmox's log records every action under the user's token.`,
>>>>>>> origin/main
      pool === "general"
        ? "In a general thread on a cloud model, what is read there (VM names and states) can reach the cloud provider."
        : "Only private threads can use it, so no cloud model sees what is read there.",
    ];
  }
  return [
<<<<<<< HEAD
    `${agentName()} can read and change everything this account can: its files, SSH keys, browser profiles, and signed-in tools and their tokens.`,
    "Groups count: membership of docker, sudo, wheel or lxd is as good as root, as is uid 0. If sudo shares its timestamp across sessions, a cached password works for her too.",
    "Her commands aren't checked by path, so she could change this account's own SSH keys.",
=======
    `The agent can read and change everything this account can: its files, SSH keys, browser profiles, and signed-in tools and their tokens.`,
    "Groups count: membership of docker, sudo, wheel or lxd is as good as root, as is uid 0. If sudo shares its timestamp across sessions, a cached password works for the agent too.",
    "Commands aren't checked by path, so the agent could change this account's own SSH keys.",
>>>>>>> origin/main
    pool === "general"
      ? "In a general thread on a cloud model, what is read there can reach the cloud provider."
      : "Only private threads can use it, so no cloud model sees what is read there.",
  ];
}
type Step = "address" | "key" | "test" | "fingerprint";
/** The probe's body: the form as typed, or for Replace key the machine as saved with `replace`. */
type ProbeInput = { kind: Kind; name: string; address: string; draft?: string; asUser?: boolean; nixos?: boolean; user?: string; replace?: boolean };

/**
 * The setup commands in a code block, with Copy in its head as the sudo blocks have it; Copy is the Key step's action, so it is primary while that step is current.
 * On NixOS the block is the module for the configuration, headed Configuration, with the rebuild that applies it in a block of its own under it.
 */
function SetupBlock({ text, rebuild, copied, primary, onCopy, preRef }: { text: string; rebuild?: string; copied: boolean; primary?: boolean; onCopy: () => void; preRef: React.RefObject<HTMLPreElement | null> }) {
  return (<>
    <div className="code-block setup-block">
      <div className="code-head">
        <span className="code-lang">{rebuild ? "Configuration" : "Setup"}</span>
        <button type="button" className={`sm code-copy${primary ? " primary" : ""}`} aria-label={copied ? "Copied" : "Copy"} onClick={onCopy}>{copied ? "Copied" : "Copy"}</button>
      </div>
      {rebuild && <p className="muted sudo-hint">A module for the machine's configuration: save it beside the configuration and add it to imports.</p>}
      <pre className="setup" ref={preRef}><code><SetupLines text={text} /></code></pre>
    </div>
    {rebuild && <div className="code-block setup-block">
      <div className="code-head"><span className="code-lang">Rebuild</span><CopyButton text={rebuild} label="Copy" ariaLabel="Copy rebuild" className="code-copy" /></div>
      <p className="muted sudo-hint">From the configuration's folder; with a flake, add <code className="nowrap">--flake .#&lt;machine&gt;</code> to the first line.</p>
      <pre className="setup"><code><SetupLines text={rebuild} /></code></pre>
    </div>}
  </>);
}

/** The setup block's lines, each its own block so a wrapped command hangs under its first line rather than reading as a command of its own. */
function SetupLines({ text }: { text: string }) {
  return <>{text.split("\n").map((line, i) => <span className="line" key={i}>{line}</span>)}</>;
}

/** The Key step's optional sudo rights: each its own command with its own Copy, so pasting the setup never grants them. */
function SudoBlocks({ sudo, account, nixos }: { sudo: NonNullable<MachineProbe["sudo"]>; account: string; nixos: boolean }) {
  return <div className="machine-sudo">
    <ExactSudo account={account} nixos={nixos} />
    <div className="code-block">
      <div className="code-head"><span className="code-lang">Sudo, everything</span><CopyButton text={sudo.everything} label="Copy" ariaLabel="Copy sudo, everything" className="code-copy" /></div>
      <p className="muted sudo-hint">Optional: sudo without a password for any command. Only for fully trusted models.</p>
      <pre><code>{sudo.everything}</code></pre>
    </div>
    {sudo.password && <div className="code-block">
      <div className="code-head"><span className="code-lang">Sudo, with password</span><CopyButton text={sudo.password} label="Copy" ariaLabel="Copy sudo, with password" className="code-copy" /></div>
      <p className="muted sudo-hint">Optional: sudo for any command, with a password set here and typed on each root step's card.</p>
      <pre><code>{sudo.password}</code></pre>
    </div>}
  </div>;
}

/** A typed command's sudoers line, checked as her offered lines are (docs/workspace.md, "Root steps"): the line, a warning, or why it's refused. */
function sudoLine(account: string, command: string, nixos: boolean): { line?: string; warning?: string; problem?: string } {
  try {
    const [checked] = checkSudoers([`${account} ALL=(root) NOPASSWD: ${command.trim()}`], account, nixos);
    return { line: checked!.line, ...(checked!.warning ? { warning: checked!.warning } : {}) };
  } catch (err) {
    const why = (err as Error).message.replace(/^sudoers line \d+: /, "");
    return { problem: sentence(why) };
  }
}

/**
 * Sudo, exact commands: a box per command, Add command for another (up to
 * the card's limit), each checked as it is typed, and one command to paste
 * that adds every line that passed (on NixOS, the `security.sudo.extraRules`
 * lines for the configuration).
 */
function ExactSudo({ account, nixos }: { account: string; nixos: boolean }) {
  const [commands, setCommands] = useState([""]);
  const checked = commands.map((c) => (c.trim() ? sudoLine(account, c, nixos) : {}));
  const lines = checked.flatMap((c) => (c.line ? [c.line] : []));
  const ready = lines.length > 0 && !checked.some((c) => c.problem);
  const head = `${account} ALL=(root) NOPASSWD: `;
  const text = !ready ? "" : nixos ? nixosSudoModule(nixosSudo(account, lines.map((l) => l.slice(head.length)))) : sudoersCommand(lines);
  const set = (i: number, v: string) => setCommands((l) => l.map((c, j) => (j === i ? v : c)));
  return (
    <div className="code-block exact-sudo">
      <div className="code-head">
        <span className="code-lang">Sudo, exact commands</span>
        {ready
          ? <CopyButton text={text} label="Copy" ariaLabel="Copy sudo, exact commands" className="code-copy" />
          : <button type="button" className="sm code-copy" disabled aria-label="Copy sudo, exact commands" title={checked.some((c) => c.problem) ? "Blocked by the refused command." : "No command typed."}>Copy</button>}
      </div>
      <p className="muted sudo-hint">Optional: sudo without a password for these commands only, each with its arguments.</p>
      <div className="sudo-commands">
        {commands.map((c, i) => (
          <div className="sudo-command" key={i}>
            <div className="row">
              <input className="mono" aria-label={`Command ${i + 1}`} value={c} placeholder={nixos ? "/run/current-system/sw/bin/systemctl restart nginx" : "/usr/bin/systemctl restart nginx"} autoComplete="off" spellCheck={false}
                aria-invalid={!!checked[i]!.problem} onChange={(e) => set(i, e.target.value)} />
              {commands.length > 1 && (
                <button type="button" className="icon sm" aria-label={`Remove command ${i + 1}`} title="Remove" onClick={() => setCommands((l) => l.filter((_, j) => j !== i))}><Icon name="close" /></button>
              )}
            </div>
            {checked[i]!.problem && <p className="error small">{checked[i]!.problem}</p>}
            {checked[i]!.warning && <p className="warn-text small">Reaches root anyway: {checked[i]!.warning}.</p>}
          </div>
        ))}
        {commands.length < ROOT_LIMITS.sudoers && (
          <div className="row"><button type="button" className="sm" onClick={() => setCommands((l) => [...l, ""])}>Add command</button></div>
        )}
      </div>
      {ready && <pre><code>{text}</code></pre>}
    </div>
  );
}

/**
 * Add machine, and Replace key (`name` set): one card in the Machines
 * section with a kind segment, the steps as sections with eyebrows, and one
 * primary, the current step's action. Nothing is saved before Confirm.
 */
export function MachinePage({ ctx, name }: { ctx: ShellContext; name?: string }) {
  const userId = ctx.user.id;
  const replacing = name !== undefined;
  const existing = useLoad(() => (replacing ? get<MachineInfo[]>(u(userId, "machines")).then((l) => l.find((m) => m.name === name) ?? null) : Promise.resolve(null)), [userId, name]);
  const [kind, setKind] = useState<Kind>("ssh");
  const [form, setForm] = useState({ name: "", address: "", root: "", pool: "general" as Pool, token: "", account: "hers" as Account, user: "", login: HER_ACCOUNT, typed: "", system: "linux" as System });
  // The probe's answer: her key's setup steps and, after Test, the fingerprint and whether the login worked.
  const [probe, setProbe] = useState<MachineProbe>();
  // Bumped when a field the probe depends on changes, so an answer for what was typed before is dropped.
  const typedAt = useRef(0);
  const [copied, setCopied] = useState(false);
  const [tested, setTested] = useState(false);
  // Replace key, New key pair: a fresh pair is being made for the saved machine, so the page runs the Key and Test steps as when adding it.
  const [fresh, setFresh] = useState(false);
  const [offNetwork, setOffNetwork] = useState(false);
  const [run, busy, error] = useAction();
  const [probing, probingBusy, probeError] = useAction();
  const machine = existing.data ?? undefined;
  useEffect(() => {
    if (!machine) return;
    setKind(machine.kind);
    setForm((f) => ({ ...f, name: machine.name, address: machine.address, root: machine.root ?? "", pool: machine.pool }));
  }, [machine]);

  const setField = (k: keyof typeof form, v: string) => {
    setForm((f) => {
      const next = { ...f, [k]: v };
      // An SSH address typed or pasted whole (account@host) fills User from its account part.
      if (k === "address" && kind === "ssh" && v.includes("@")) Object.assign(next, { login: v.slice(0, v.indexOf("@")), address: v.slice(v.indexOf("@") + 1) });
      // Her own account starts as hers; the user's own starts empty, to be typed.
      if (k === "account") next.login = v === "mine" ? (f.login === HER_ACCOUNT ? "" : f.login) : f.login || HER_ACCOUNT;
      return next;
    });
    if (k === "address" || k === "name" || k === "account" || k === "user" || k === "login" || k === "system") { typedAt.current++; setProbe(undefined); setCopied(false); setTested(false); }
  };
  const mine = form.account === "mine" && !replacing;
  // NixOS: as chosen while adding, as saved on Replace key.
  const nixos = kind === "ssh" && (replacing ? !!machine?.nixos : form.system === "nixos");
  // A token on the user's own Proxmox user needs that user named, so the setup block and the token check can name it.
  const pveUser = kind === "proxmox" && mine ? form.user.trim() : "";
  const ready = form.name.trim() !== "" && form.address.trim() !== "" && (kind === "ssh" ? form.login.trim() !== "" : !mine || pveUser !== "");
  // The server takes an SSH machine's address as account@host[:port].
  const address = kind === "ssh" ? `${form.login.trim()}@${form.address.trim()}` : form.address.trim();
  const probeWith = (input: ProbeInput, then?: () => void) => probing(async () => {
    const at = typedAt.current;
    const answer = await post<MachineProbe>(u(userId, "machines", "probe"), input);
    if (at !== typedAt.current) return;
    setProbe(answer);
    then?.();
  });
  const typed = (draft?: string): ProbeInput => replacing && machine
    ? { kind, name: machine.name, address: machine.address, draft, ...(machine.asUser ? { asUser: true } : {}), ...(nixos ? { nixos: true } : {}) }
    : { kind, name: form.name.trim(), address, draft, ...(mine ? { asUser: true } : {}), ...(nixos ? { nixos: true } : {}), ...(pveUser ? { user: pveUser } : {}) };
  // Leaving the address, or Enter in it, fetches her key for the machine, so the Key step can show its setup steps.
  const reach = () => { if (ready && !probe && !probingBusy) void probeWith(typed()); };
  const test = () => probeWith(typed(probe?.draft), () => setTested(true));
  const newPair = () => { setFresh(true); setProbe(undefined); setCopied(false); setTested(false); void probeWith(typed()); };
  // Where the clipboard is refused (no HTTPS, say), the block is selected so it can be copied by hand; the step is done either way.
  const setupRef = useRef<HTMLPreElement>(null);
  const copy = () => {
    if (!probe) return;
    navigator.clipboard.writeText(probe.setup).catch(() => {
      const range = document.createRange();
      if (setupRef.current) { range.selectNodeContents(setupRef.current); getSelection()?.removeAllRanges(); getSelection()?.addRange(range); }
    }).finally(() => setCopied(true));
  };

  const loginOk = kind === "proxmox" ? !!probe?.fingerprint : !!probe?.login;
  const tokenOk = kind === "ssh" || form.token.trim() !== "" || replacing;
  // Her login on the user's own account needs the machine's name typed, after its warnings.
  const typedOk = !mine || form.typed.trim() === form.name.trim();
  const adding = !replacing || fresh;
  const step: Step = !probe ? "address" : !copied && adding ? "key" : !tested || !loginOk ? "test" : "fingerprint";
  // Replace key goes straight to the fingerprint: the machine is tried as saved (its own key, account and address), and only its host key is confirmed again.
  const again = () => { if (machine) void probeWith({ kind: machine.kind, name: machine.name, address: machine.address, replace: true }); };
  useEffect(() => { if (!probe && !probingBusy) again(); }, [machine]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = (offNetworkConfirmed = false) => run(async () => {
    if (!probe?.fingerprint) return;
    if (replacing) {
      await post(u(userId, "machines", name, "key"), { hostKey: probe.fingerprint, ...(kind === "proxmox" && form.token.trim() ? { token: form.token.trim() } : {}), ...(fresh ? { draft: probe.draft } : {}) });
    } else {
      const input: MachineInput = {
        kind, name: form.name.trim(), address, root: kind === "ssh" && form.root.trim() ? form.root.trim() : undefined, pool: form.pool,
        hostKey: probe.fingerprint, offNetworkConfirmed, ...(kind === "proxmox" ? { token: form.token.trim() } : { draft: probe.draft }), ...(mine ? { asUser: true } : {}), ...(nixos ? { nixos: true } : {}), ...(pveUser ? { user: pveUser } : {}),
      };
      await post<MachineInfo>(u(userId, "machines"), input);
    }
    go({ page: "settings", userId, section: "machines" });
  });
  const confirm = () => {
    if (!replacing && probe?.offNetwork && form.pool === "private") setOffNetwork(true);
    else void save();
  };

  const keyLabel = kind === "proxmox" ? "Token" : "Key";
  // The account the sudoers lines name: as typed while adding, the saved one on Replace key.
  const sudoAccount = (replacing && machine ? splitAddress(machine).account : undefined) ?? form.login.trim();
  const title = replacing ? "Replace key" : "Add machine";
  const back = href({ page: "settings", userId, section: "machines" });
  return (
    <section className="card page-card" aria-labelledby="h-machine-page">
      <div className="section-head">
        <h2 id="h-machine-page">{title}</h2>
        {replacing && machine && <span className="fact mono">{machine.name} · {machine.address}</span>}
        <a href={back}>Machines</a>
      </div>
      <div className="steps">
        <ErrorText error={existing.error} />
        {replacing && existing.data === null && <p className="error">That machine doesn't exist any more.</p>}
        {!replacing && (
          <div className="seg" role="group" aria-label="Kind">
            {(["ssh", "proxmox"] as Kind[]).map((k) => (
              <button key={k} type="button" aria-pressed={kind === k} onClick={() => { if (kind !== k) { typedAt.current++; setKind(k); setProbe(undefined); setCopied(false); setTested(false); } }}>{k === "ssh" ? "SSH" : "Proxmox"}</button>
            ))}
          </div>
        )}
        {!replacing && (
          <form className="step" onSubmit={(e) => { e.preventDefault(); reach(); }} onKeyDown={(e) => { if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") { e.preventDefault(); reach(); } }} aria-labelledby="step-address">
            <h2 className="eyebrow" id="step-address">Name and address</h2>
            <div className="row wrap top">
              <label className="field narrow"><span>Name</span><input value={form.name} autoFocus onBlur={reach} onChange={(e) => setField("name", e.target.value)} /></label>
              <label className="field grow"><span>Address</span>
                <input className="mono" value={form.address} placeholder={kind === "proxmox" ? "https://pve.lan:8006" : mine ? "laptop.lan" : "build-box.lan"} onBlur={reach} onChange={(e) => setField("address", e.target.value)} />
              </label>
              <label className="field narrow"><span>Account</span>
                <select value={form.account} onChange={(e) => setField("account", e.target.value)}>
                  <option value="hers">{agentName()}'s own</option>
                  <option value="mine">Mine</option>
                </select>
              </label>
              {kind === "proxmox" && mine && (
                <label className="field narrow"><span>User</span><input className="mono" value={form.user} placeholder="root@pam" onBlur={reach} onChange={(e) => setField("user", e.target.value)} /></label>
              )}
            </div>
            <div className="row wrap top">
              {kind === "ssh" && (
                <label className="field narrow"><span>User</span><input className="mono" value={form.login} placeholder="you" autoComplete="off" spellCheck={false} onBlur={reach} onChange={(e) => setField("login", e.target.value)} /></label>
              )}
              {kind === "ssh" && <label className="field grow"><span>Folder</span><input className="mono" value={form.root} placeholder="/" onChange={(e) => setField("root", e.target.value)} /></label>}
              <label className="field narrow"><span>Pool</span>
                <select value={form.pool} onChange={(e) => setField("pool", e.target.value)}>
                  {(Object.keys(POOLS) as Pool[]).map((p) => <option key={p} value={p}>{POOLS[p]}</option>)}
                </select>
              </label>
              {kind === "ssh" && (
                <label className="field narrow system-field"><span>System</span>
                  <select value={form.system} onChange={(e) => setField("system", e.target.value)}>
                    <option value="linux">Linux</option>
                    <option value="nixos">NixOS</option>
                  </select>
                </label>
              )}
            </div>
            {mine && (
              <ul className="account-warnings" aria-label={kind === "proxmox" ? "A token on your own user" : "Logging in as your own account"}>
                {accountWarnings(form.pool, kind).map((w) => <li key={w}>{w}</li>)}
              </ul>
            )}
            <div className="row">
              <button type="submit" className={step === "address" ? "primary" : ""} disabled={!ready || probingBusy}>Next</button>
            </div>
            {step === "address" && <ErrorText error={probeError} />}
          </form>
        )}
        {probe && adding && (
          <section className="step" aria-labelledby="step-key">
            <h2 className="eyebrow" id="step-key">{keyLabel}</h2>
            <SetupBlock text={probe.setup} rebuild={probe.rebuild} copied={copied} primary={step === "key"} onCopy={copy} preRef={setupRef} />
            {probe.sudo && <SudoBlocks sudo={probe.sudo} account={sudoAccount} nixos={nixos} />}
            {kind === "proxmox" && (
              <label className="field"><span>Token</span>
                <input className="mono" type="password" value={form.token} placeholder={pveUser ? `${pveUser}!lyrica=…` : "lyrica@pve!agent=…"} autoComplete="off" onChange={(e) => setField("token", e.target.value)} />
              </label>
            )}
          </section>
        )}
        {probe && adding && (
          <section className="step" aria-labelledby="step-test">
            <h2 className="eyebrow" id="step-test">Test</h2>
            <div className="row">
              <button type="button" className={step === "test" ? "primary" : ""} disabled={probingBusy} onClick={() => void test()}>Test</button>
              {tested && loginOk && <span className="state-word"><span className="dot up" aria-hidden="true" />{kind === "proxmox" ? "Reached" : "Logged in"}</span>}
            </div>
            {tested && !loginOk && <ErrorText error={probe.problem ?? "The login didn't work."} />}
            {step !== "address" && <ErrorText error={probeError} />}
          </section>
        )}
        {replacing && kind === "proxmox" && (
          <section className="step" aria-labelledby="step-token">
            <h2 className="eyebrow" id="step-token">Token</h2>
            <label className="field"><span>Replace token</span>
              <input className="mono" type="password" value={form.token} placeholder="Keep the current token" autoComplete="off" onChange={(e) => setField("token", e.target.value)} />
            </label>
          </section>
        )}
        {replacing && !fresh && kind === "ssh" && probe?.fingerprint && !probe.login && (
          <section className="step" aria-labelledby="step-key">
            <h2 className="eyebrow" id="step-key">Key</h2>
<<<<<<< HEAD
            <p className="muted">{agentName()}'s key isn't accepted there any more (a reinstalled machine loses it). {nixos ? "Put this in its configuration and rebuild" : "Run this as root on the machine"}, then test again, or make a new key pair below.</p>
=======
            <p className="muted">The agent's key is no longer accepted there (a reinstalled machine loses it). {nixos ? "Put this in its configuration and rebuild" : "Run this as root on the machine"}, then test again, or make a new key pair below.</p>
>>>>>>> origin/main
            <SetupBlock text={probe.setup} rebuild={probe.rebuild} copied={copied} onCopy={copy} preRef={setupRef} />
            <div className="row">
              <button type="button" disabled={probingBusy} onClick={again}>Test</button>
            </div>
            {probe.sudo && <SudoBlocks sudo={probe.sudo} account={sudoAccount} nixos={nixos} />}
          </section>
        )}
        {((replacing && !fresh) || (tested && loginOk)) && (
          <section className="step" aria-labelledby="step-fingerprint">
            <h2 className="eyebrow" id="step-fingerprint">Fingerprint</h2>
            {probe?.fingerprint ? <p className="fingerprint mono">{probe.fingerprint}</p> : replacing && !fresh && probe?.problem ? <ErrorText error={probe.problem} /> : <p className="muted">Reaching it…</p>}
            {replacing && !fresh && kind === "ssh" && probe?.fingerprint && (probe.login
              ? <span className="state-word"><span className="dot up" aria-hidden="true" />Logged in</span>
              : <ErrorText error={probe.problem ?? "The login didn't work."} />)}
            {replacing && !fresh && probeError && <ErrorText error={probeError} />}
            {mine && (
              <label className="field"><span>Type {form.name.trim()} to let {agentName()} {kind === "proxmox" ? "use your user's token" : "log in as you"}</span>
                <input className="mono" value={form.typed} autoComplete="off" spellCheck={false} onChange={(e) => setForm((f) => ({ ...f, typed: e.target.value }))} />
              </label>
            )}
            <div className="row">
              <button type="button" className={step === "fingerprint" || (replacing && !fresh) ? "primary" : ""} disabled={busy || !probe?.fingerprint || !tokenOk || !typedOk} onClick={confirm}>Confirm</button>
              {replacing && !fresh && kind === "ssh" && <button type="button" disabled={probingBusy} onClick={newPair}>New key pair</button>}
              {replacing && <button type="button" onClick={() => go({ page: "settings", userId, section: "machines" })}>Cancel</button>}
            </div>
            <ErrorText error={error} />
          </section>
        )}
      </div>
      {offNetwork && (
        <ConfirmDialog title="Outside your network" sentence={offNetworkSentence(form.name.trim(), "Add it anyway?")}
          confirm="Add anyway" onCancel={() => setOffNetwork(false)} onConfirm={() => { setOffNetwork(false); void save(true); }} />
      )}
    </section>
  );
}
