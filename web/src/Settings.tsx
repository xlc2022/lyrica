// The model badge and its picker, and the thread settings drawer.
import { LoraStrengths } from "./LoraStrengths.tsx";
import { isChatModel, matchesModel, ModelLabel, modelName, shortLabel, shortModel } from "./ModelLabel.tsx";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import {
  get, patch, put, u, THREAD_TASKS, type NetworkDefaults,
  type AllowedPaths, type EndpointInfo, type Grant, type ModelRef, type PermissionMode, type MachineInfo, type OfferingInfo, type OfferingSettings, type Presets,
  type TaskModel, type ThinkingLevel, type ThreadSettings, type ThreadSettingsChange, type ThreadSummary, type ThreadTask,
} from "./api.ts";
import { Repositories } from "./Git.tsx";
import { McpServers } from "./Mcp.tsx";
import { mullvadHint } from "./WebSearch.tsx";
import { Icon } from "./icons.tsx";
import { agentName } from "./name.ts";
import { aboveParent, modeOrder, MODES, parentLine } from "./Modes.tsx";
import { LANGUAGES, VoiceDrawer } from "./ModelsFrame.tsx";
import SHARED_UI from "./shared.json";
import type { ShellContext } from "./Shell.tsx";
import { useRunningCommands } from "./RunningCommands.tsx";
import { composing, ConfirmDialog, DrawerClose, DrawerMenu, ErrorText, Switch, useAction, useDismiss, useDrawer, useInView, useLoad } from "./ui.tsx";

export const TASK_LABELS: Record<ThreadTask, string> = SHARED_UI.tasks;
/** The drawer's Models section after Conversation, Thinking and Fallback: its two quiet groups. */
const HELPER_TASKS: readonly ThreadTask[] = ["subagent.cheap", "subagent.strong", "title", "watching"];
const MEDIA_TASKS: readonly ThreadTask[] = ["image.fast", "image.create", "image.edit", "image.translate", "image.upscale", "video", "speech.transcribe", "speech.speak"];
const levelName = (l: string) => l[0]!.toUpperCase() + l.slice(1);
/** What answers after the shown model: a thread's pick is a list of one, so it replaces the preset's whole list. */
const fallbackCount = (n: number) => (n ? <><span className="num">+{n}</span> fallback{n === 1 ? "" : "s"}</> : "no fallback");
/** Whether a model can do a thread task: the image, video and speech tasks need their capability; every other one is text. */
const fits = (task: ThreadTask, m: EndpointInfo["models"][number]) => (task === "image.fast" ? !!m.image && m.useFor !== "quality" : task === "image.create" ? !!m.image && m.useFor !== "fast" : task === "image.edit" ? !!m.edit : task === "image.translate" ? !!m.translates : task === "image.upscale" ? !!m.upscale
  : task === "video" ? !!(m.video || m.animate || m.motion || m.videoEdit) : task === "speech.transcribe" ? !!m.transcribe : task === "speech.speak" ? !!m.speak?.voices.length : isChatModel(m));


const refKey = (m?: { offeringId: string }) => m?.offeringId ?? "";
/** A task model's name: a recipe's or custom name as it is, else its model ID's short name. */
const taskName = (t: TaskModel) => t.name && t.name !== t.modelId ? t.name : shortModel(t.modelId ?? "");
const named = (t: TaskModel) => t.label ? shortLabel(t.label) : t.modelId ? `${shortModel(t.modelId)} · ${t.endpointName}` : "a model that no longer exists";

/** The speaking model a task select shows, the thread's pick or else its preset's or column's, when the thread may use it: for its Settings drawer. */
function speaker(value: TaskModel, allowed: EndpointInfo[]): OfferingInfo | undefined {
  const first = value.list?.[0];
  const id = value.model?.offeringId ?? (first && "offeringId" in first ? first.offeringId : undefined);
  return allowed.flatMap((ep) => ep.models).find((m) => m.id === id && m.speak?.voices.length);
}

/** Always visible in the header: the main conversation's model, cloud or local, and its endpoint. */
export function ModelBadge({ base, settings, onChange, readOnly, opener }: {
  base: string; settings: ThreadSettings; onChange: (s: ThreadSettings) => void; readOnly: boolean;
  /** Bumped to open the picker from elsewhere (the message box's /model). */
  opener?: number;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => { if (opener) setOpen(true); }, [opener]);
  const anchor = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(anchor, open, close);
  useInView(anchor, open);
  const task = "chat";
  const chat = settings.models[task];
  const label = (
    <>
      <span className={`k ${chat.kind ?? ""}`}>{chat.kind ?? "no model"}</span>
      <span className="name">{chat.model ? (chat.modelId ? <ModelLabel model={chat.name ?? chat.modelId} id={chat.name && chat.name !== chat.modelId ? chat.modelId : undefined} endpoint={chat.endpointName ?? ""} /> : named(chat)) : "Choose a model"}</span>
      {chat.problem && <span className="warn" title={chat.problem}> ⚠</span>}
    </>
  );
  if (readOnly) return <span className="badge model" data-kind={chat.kind}>{label}</span>;
  return (
    <span className="picker-anchor" ref={anchor}>
      <button ref={button} type="button" className="badge model" data-kind={chat.kind} aria-haspopup="dialog" aria-expanded={open}
        aria-label={`Model: ${chat.model ? (chat.modelId ? `${taskName(chat)}, ${chat.kind}, ${chat.endpointName}` : named(chat)) : "none"}. Change`}
        onClick={() => setOpen(!open)}>{label}</button>
      {open && <ModelPicker base={base} settings={settings} task={task} onChange={(s) => { onChange(s); setOpen(false); }}
        onEscape={() => { close(); button.current?.focus(); }} />}
    </span>
  );
}

function ModelPicker({ base, settings, task, onChange, onEscape }: {
  base: string; settings: ThreadSettings; task: ThreadTask; onChange: (s: ThreadSettings) => void; onEscape: () => void;
}) {
  const [run, busy, error] = useAction();
  const [q, setQ] = useState("");
  const current = settings.models[task];
  const choose = (model: ModelRef | null) => run(async () => onChange(await patch<ThreadSettings>(`${base}/settings`, { models: { [task]: model } })));
  const eps = settings.allowed.map((ep) => ({ ep, models: ep.models.filter((m) => fits(task, m)) }));
  const count = eps.reduce((n, x) => n + x.models.length, 0);
  const shown = q.trim() ? eps.map((x) => ({ ...x, models: x.models.filter((m) => matchesModel(q, m, x.ep)) })).filter((x) => x.models.length) : eps;
  // Down and Up move between the search box and the models; Enter in the box picks the first match.
  const move = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") { e.stopPropagation(); onEscape(); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const stops = [...e.currentTarget.querySelectorAll<HTMLElement>("input, .picker-item:not(:disabled)")];
    const i = stops.indexOf(document.activeElement as HTMLElement);
    const next = stops[e.key === "ArrowDown" ? Math.min(i + 1, stops.length - 1) : Math.max(i - 1, 0)];
    if (next) { e.preventDefault(); next.focus(); }
  };
  return (
    <div className="picker model-pick" role="dialog" aria-label={`Model for ${TASK_LABELS[task].toLowerCase()}`} onKeyDown={move}>
      {settings.localOnly && <p className="muted small">Only local models: this thread is {settings.parent ? "under a local-only thread" : "local-only"}.</p>}
      {count > 0 && (
        <input type="search" aria-label="Search models" placeholder={SHARED_UI.modelSearch.placeholder.replace("{n}", String(count))} autoFocus value={q} onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !composing(e)) { e.preventDefault(); const first = shown[0]?.models[0]; if (first && !busy) choose({ offeringId: first.id }); } }} />
      )}
      {shown.map(({ ep, models }) => (
        <div key={ep.id} className="picker-group">
          <div className="picker-ep"><span className={`k ${ep.kind}`}>{ep.kind}</span> {ep.name}</div>
          {models.map((m) => {
            const ref_ = { offeringId: m.id };
            const on = current.source === "thread" && refKey(current.model) === refKey(ref_);
            return (
              <button key={m.id} type="button" className="picker-item" aria-pressed={on} disabled={busy} onClick={() => choose(ref_)}>
                <ModelLabel model={m} endpoint={ep.name} />{on && <Icon name="check" />}
              </button>
            );
          })}
          {!ep.models.length && <p className="muted small">No models. Add one in the control panel.</p>}
        </div>
      ))}
      {q.trim() && !shown.length && <p className="muted small">{SHARED_UI.modelSearch.none}</p>}
      {!settings.allowed.length && <p className="muted small">No endpoints yet. Add one in the control panel.</p>}
      <button type="button" className="picker-item" aria-pressed={current.source !== "thread"} disabled={busy} onClick={() => choose(null)}>
        Use the preset's choice
      </button>
      <ErrorText error={error} />
    </div>
  );
}

/** Keep the controls mounted as a group folds, including a voice pick or an unfinished folder edit. */
function SettingsGroup({ label, count, tasks, problem, empty = "None", children }: {
  label: string; count: number; tasks?: boolean; problem?: boolean; empty?: string; children: ReactNode;
}) {
  const status = count ? <><span className="num">{count}</span>{tasks && (count === 1 ? " task" : " tasks")}</> : empty;
  return (
    <details className="settings-group" aria-label={label}>
      <summary>
        {label}
        <span className={problem ? "error" : "cap"}>{problem ? "Model unavailable" : status}</span>
        <Icon name="right" />
      </summary>
      <div className="group">{children}</div>
    </details>
  );
}

const networkLabels = {
  internet: "Internet", uploads: "Uploads", mullvad: "Mullvad", pageReader: "Page reader",
  services: "Local services", hosts: "Allowed hosts",
} as const;

/** A preset owns the task lists. Network overrides and Fallback follow independent defaults. */
function RestoreDefaults({ userId, summary, settings, presets, busy, change }: {
  userId: string; summary: ThreadSummary; settings: ThreadSettings; presets?: Presets;
  busy: boolean; change: (c: ThreadSettingsChange) => void;
}) {
  const picks = THREAD_TASKS.filter((task) => (task !== "watching" || summary.project) && settings.models[task].list?.length);
  const keys = (Object.keys(networkLabels) as (keyof typeof networkLabels)[]).filter((k) => settings[k] != null);
  const network = useLoad(async () => keys.length ? (await get<NetworkDefaults>(u(userId, "network")))[summary.pool] : undefined,
    [userId, summary.pool, !!keys.length]);
  const items = [];
  if (picks.length) {
    items.push({
      label: "Restore preset", detail: `All models · ${settings.profile}`,
      onPick: () => change({ models: Object.fromEntries(picks.map((task) => [task, null])) }),
    });
  }
  const state = (on?: boolean) => on == null ? undefined : on ? "On" : "Off";
  if (settings.ablate?.value != null) items.push({ label: SHARED_UI.ablation.label, detail: state(settings.ablate.default), onPick: () => change({ ablate: null }) });
  if (settings.fallback != null) items.push({ label: "Fallback", detail: state(presets?.fallback), onPick: () => change({ fallback: null }) });
  for (const key of keys) {
    const value = network.data?.[key];
    const detail = Array.isArray(value) ? (value.length > 1 ? `${value.length} hosts` : value[0] ?? "None") : state(value);
    items.push({ label: networkLabels[key], detail, onPick: () => change({ [key]: null }) });
  }
  return <DrawerMenu text label={SHARED_UI.ablation.restore} items={items} disabled={busy} />;
}

export function SettingsDrawer({ ctx, base, summary, settings, machines, onSettings, onSummary, onClose, id = "thread-settings" }: {
  ctx: ShellContext; base: string; summary: ThreadSummary; settings: ThreadSettings;
  /** The user's machines; those of the thread's pool can be granted. */
  machines: MachineInfo[];
  /** The element id the header button's aria-controls names; one per Thread tree, since two can share a page. */
  id?: string;
  onSettings: (s: ThreadSettings) => void; onSummary: (s: ThreadSummary) => void; onClose: () => void;
}) {
  const userId = ctx.user.id;
  const [run, busy, error] = useAction();
  const sub = summary.subagent;
  const pool = summary.pool;
  const [ask, askDialog] = useRunningCommands(summary.id);
  const change = (c: ThreadSettingsChange) => run(() => ask(async (running) => onSettings(await patch<ThreadSettings>(`${base}/settings`, { ...c, running }))));
  const changeThread = (hidden: boolean) => run(async () => onSummary(await patch<ThreadSummary>(base, { hidden })));
  const paths = useLoad(() => get<AllowedPaths>(u(userId, "paths")), [userId]);
  const presets = useLoad(() => get<Presets>(u(userId, "presets")), [userId]);
  // A private or local-only thread may choose only a private preset, so a general choice it can no longer use shows as its column.
  const usablePresets = (presets.data?.presets ?? []).filter((p) => !settings.localOnly || p.scope === "private");
  // The model's own name for a level (GLM-5.3's High and Max, a switch's On), else the level.
  const modelLevel = (l: ThinkingLevel) => levelName(settings.thinkingNames?.[l] ?? l);
  const chosenPreset = settings.preset && usablePresets.some((p) => p.id === settings.preset) ? settings.preset : "";
  // Read aloud's model's voice drawer (Models' own), over this one; Escape closes it first, and focus goes back to its link.
  const speaking = speaker(settings.models["speech.speak"], settings.allowed);
  const [voice, setVoice] = useState<OfferingInfo>();
  const voiceLink = useRef<HTMLButtonElement>(null);
  // The drawer may change the voice: the Voice select reads it again once it closes.
  const [voiceRead, setVoiceRead] = useState(0);
  const closeVoice = useCallback(() => { setVoice(undefined); setVoiceRead((n) => n + 1); voiceLink.current?.focus(); }, []);
  const ref = useDrawer(() => { if (!voice) onClose(); });

  // Turning Local-only off asks first: what was said and looked up while it was on goes to cloud models too.
  const [localOff, setLocalOff] = useState(false);

  const talk = "chat";
  const taskRow = (task: ThreadTask) => {
    const select = <TaskSelect key={task} task={task} value={settings.models[task]} allowed={settings.allowed} onChange={(m) => change({ models: { [task]: m } })} />;
    return task === "speech.speak" && speaking ? (
      <div key={task} className="speak">
        <div className="inline speak-row">
          {select}
          <button ref={voiceLink} type="button" className="link sm" aria-label={`${modelName(speaking)} settings`} onClick={() => setVoice(speaking)}>Settings</button>
        </div>
        <VoicePick userId={userId} model={speaking} allowed={settings.allowed} read={voiceRead}
          onModel={(id) => change({ models: { "speech.speak": { offeringId: id } } })} />
      </div>
    ) : select;
  };

  const modelGroup = (label: string, tasks: readonly ThreadTask[]) => (
    <SettingsGroup label={label} count={tasks.length} tasks problem={tasks.some((task) => !!settings.models[task].problem)}>
      {tasks.map(taskRow)}
    </SettingsGroup>
  );

  return (<>
    <aside id={id} ref={ref} tabIndex={-1} className="drawer thread-settings" aria-label="Thread settings">
      <div className="drawer-head">
        <div>
          <h2>{SHARED_UI.ablation.thread}</h2>
          <p className="cap drawer-context"><span className={pool}>{pool === "private" ? "Private" : "General"}</span> · {summary.title || (summary.project ? "New project" : "New thread")}</p>
        </div>
        {!sub && <RestoreDefaults userId={userId} summary={summary} settings={settings} presets={presets.data} busy={busy} change={change} />}
        <DrawerClose onClose={onClose} />
      </div>
      <div className="drawer-body">
        {sub && <p className="muted">Read-only: a subagent inherits its parent's settings and can only narrow them.</p>}
        <ErrorText error={error} />
        <fieldset className="group" disabled={sub || busy}>
          <legend title={summary.project ? "New threads copy these." : undefined}>Models</legend>
          <label className="field">
            <span>Preset</span>
            <select value={chosenPreset} onChange={(e) => change({ preset: e.target.value || null })}>
              <option value="">{`${pool === "general" ? "General" : "Private"} threads (${settings.profile})`}</option>
              {usablePresets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          {/* One select for the model the thread talks on, as the header's badge. */}
          <TaskSelect task={talk} label="Conversation" value={settings.models[talk]} allowed={settings.allowed} onChange={(m) => change({ models: { [talk]: m } })} />
          <label className="field" title={SHARED_UI.thinking.hint}>
            <span>Thinking</span>
            <select value={settings.thinkingSet ? settings.thinking : ""} onChange={(e) => change({ thinking: (e.target.value || null) as ThinkingLevel | null })}>
              <option value="">{settings.thinkingSet ? "Default" : SHARED_UI.thinking.default.replace("{level}", modelLevel(settings.thinking))}</option>
              {[...new Set([...settings.thinkingLevels, ...(settings.thinkingSet ? [settings.thinking] : [])])].map((l) => <option key={l} value={l}>{modelLevel(l)}</option>)}
            </select>
          </label>
          {settings.ablate && <Switch label={SHARED_UI.ablation.label}
            hint={`${SHARED_UI.ablation.hint}${settings.ablate.value === null ? " " + SHARED_UI.ablation.following : ""}`}
            checked={settings.ablate.value ?? settings.ablate.default} onChange={(ablate) => change({ ablate })} />}
          {settings.loras && <LoraStrengths loras={settings.loras} onChange={(list) => change({ loras: list })} />}
          <NetSwitch label="Fallback" hint="Off: only the first model in each list answers; if it can't, the message waits." value={settings.fallback} effective={settings.fallbackOn}
            onChange={(v) => change({ fallback: v })} />
          {modelGroup("Helpers", HELPER_TASKS.filter((task) => task !== "watching" || summary.project))}
          {modelGroup("Images and speech", MEDIA_TASKS)}
        </fieldset>

        <fieldset className="group" disabled={sub || busy}>
          <legend>Privacy and network</legend>
          <Switch label="Local-only" checked={settings.localOnly} disabled={pool === "private" || !!summary.parent}
            hint={pool === "private" ? "Always on in private threads." : summary.child ? "Set in the thread that started this one." : summary.parent ? "Set in the thread this one was branched from." : "Nothing said here reaches a cloud model, now or later."}
            onChange={(v) => v ? change({ localOnly: true }) : setLocalOff(true)} />
          <NetSwitch label="Internet" hint="For commands and fetches." value={settings.internet} effective={settings.network.internet}
            onChange={(v) => change({ internet: v })} />
          <NetSwitch label="Uploads" hint={`Off: commands, fetches and the browser can only read from the internet, not send files or forms. A web address can still carry a little text.${settings.network.internet ? "" : " Needs Internet."}`} value={settings.uploads ?? null} effective={settings.network.uploads !== false}
            disabled={!settings.network.internet} onChange={(v) => change({ uploads: v })} />
          <NetSwitch label="Mullvad" hint={mullvadHint(settings.network.internet, ctx.me.mullvad)} value={settings.mullvad ?? null} effective={!!settings.network.mullvad}
            disabled={!settings.network.internet || (!ctx.me.mullvad && !settings.network.mullvad)} onChange={(v) => change({ mullvad: v })} />
          <NetSwitch label="Page reader" hint="On: a fetched web page is read by the Cheap subagents model, and only its answer reaches the agent. The browser, commands and MCP tools still see pages whole." value={settings.pageReader ?? null} effective={!!settings.network.pageReader}
            onChange={(v) => change({ pageReader: v })} />
          <NetSwitch label="Local services (localhost)" hint={`Programs running on this server, such as a database. Never the server's own page.`} value={settings.services} effective={settings.network.services}
            onChange={(v) => change({ services: v })} />
          <Hosts hosts={settings.hosts ?? settings.network.hosts} onChange={(hosts) => change({ hosts })} />
        </fieldset>

        <fieldset className="group" disabled={sub || busy}>
          <legend>Access</legend>
          <SettingsGroup label="Folders" count={settings.grants.length}>
            <Folders grants={settings.grants} allowed={paths.data?.[pool] ?? []} onChange={(grants) => change({ grants })} />
          </SettingsGroup>
          <SettingsGroup label="Machines" count={settings.machines.length} empty="Sandbox only">
            <Machines granted={settings.machines} machines={machines.filter((m) => m.pool === pool)} onChange={(names) => change({ machines: names })} />
          </SettingsGroup>
          <SettingsGroup label="Repositories" count={settings.repositories.length}>
            <Repositories userId={userId} pool={pool} granted={settings.repositories} onChange={(repositories) => change({ repositories })} />
          </SettingsGroup>
          <SettingsGroup label="MCP servers" count={settings.mcpServers.length}>
            <McpServers userId={userId} pool={pool} granted={settings.mcpServers} onChange={(mcpServers) => change({ mcpServers })} />
          </SettingsGroup>
        </fieldset>

        <fieldset className="group" disabled={sub || busy}>
          <legend>Behaviour</legend>
          <label className="field"><span>Mode</span>
            <select value={settings.mode} onChange={(e) => change({ mode: e.target.value as PermissionMode })}>
              {modeOrder(settings.bypassAllowed).map((m) => {
                const refused = m !== settings.mode && aboveParent(m, settings.parentMode);
                return <option key={m} value={m} disabled={refused} title={refused ? parentLine(settings.parentMode!) : MODES[m].description}>{MODES[m].label}</option>;
              })}
            </select>
          </label>
          {modeOrder(settings.bypassAllowed).some((m) => m !== settings.mode && aboveParent(m, settings.parentMode)) && <p className="muted mode-why">{parentLine(settings.parentMode!)}</p>}
          <Switch label="Web search" hint={settings.searchProvider ? undefined : "Search needs a SearXNG or Kiwix address in Administration"} checked={settings.webSearch} onChange={(v) => change({ webSearch: v })} />
          <Switch label="Images" checked={settings.images} onChange={(v) => change({ images: v })} />
          <Switch label="Do not log thread in memory" hint="Memory stays readable. Inherited by subagents."
            checked={settings.unlogged} onChange={(v) => change({ unlogged: v })} />
        </fieldset>

        <fieldset className="group" disabled={busy}>
          <legend>Thread</legend>
          <div className="row">
            <button type="button" onClick={() => changeThread(!summary.hidden)}>{summary.hidden ? "Unhide thread" : "Hide thread"}</button>
          </div>
        </fieldset>
      </div>
    </aside>
    {askDialog}
    {localOff && <ConfirmDialog title="Turn off Local-only?" confirm="Turn off" danger
      sentence="Cloud models will be able to read this whole thread, including what the agent looked up from other local-only threads."
      onCancel={() => setLocalOff(false)} onConfirm={() => { setLocalOff(false); void change({ localOnly: false }); }} />}
    {voice && <VoiceDrawer userId={userId} model={voice} onClose={closeVoice} />}
  </>);
}

export function TaskSelect({ task, label, value, allowed, onChange }: {
  task: ThreadTask; label?: string; value: TaskModel; allowed: EndpointInfo[]; onChange: (m: ModelRef | null) => void;
}) {
  // While no model can answer, `model` is absent: the thread's pick is still its list's first.
  const first = value.list?.[0];
  const current = value.source === "thread" ? refKey(value.model ?? (first && "offeringId" in first ? first : undefined)) : "";
  const fromPreset = (value.source === "preset" || value.source === "column") && value.model
    ? `${value.kind ? `${value.kind} · ` : ""}${value.modelId ? `${taskName(value)} · ${value.endpointName}` : named(value)}` : "nothing set";
  // The fallback count and any problem describe the select. Its name stays the same across preset changes.
  const taskLabel = label ?? TASK_LABELS[task];
  const countId = useId();
  const problemId = useId();
  const counted = value.fallbacks !== undefined;
  const description = [counted && countId, value.problem && problemId].filter(Boolean).join(" ");
  return (<>
    <label className="field">
      <span className="with-count">{taskLabel}{counted && (
        <span id={countId} className="fallbacks" aria-hidden="true" title={value.source === "thread" ? "A pick here replaces the preset's whole list." : undefined}>{fallbackCount(value.fallbacks!)}</span>
      )}</span>
      {/* An option can't carry a tooltip, so the select's holds the chosen model's whole ID. */}
      <select value={current} aria-label={taskLabel} aria-describedby={description || undefined} title={(current ? allowed.flatMap((x) => x.models).find((m) => m.id === current)?.modelId : value.modelId) ?? undefined} onChange={(e) => {
        const id = e.target.value;
        onChange(id ? { offeringId: id } : null);
      }}>
        <option value="">Preset ({fromPreset})</option>
        {allowed.filter((ep) => ep.models.some((m) => fits(task, m))).map((ep) => (
          <optgroup key={ep.id} label={`${ep.name} (${ep.kind})`}>
            {ep.models.filter((m) => fits(task, m)).map((m) => <option key={m.id} value={m.id}>{ep.kind} · {shortModel(m)} · {ep.name}</option>)}
          </optgroup>
        ))}
        {/* A thread choice that is no longer allowed still shows, so the select says what's set. */}
        {current && !allowed.some((ep) => ep.models.some((m) => m.id === current)) && (
          <option value={current}>{named(value)} (not available)</option>
        )}
      </select>
      {value.problem && <small id={problemId} className="error">{value.problem}</small>}
    </label>
  </>);
}

/** Whether every voice of a speaking model speaks each of its languages (Qwen3-TTS's do; Kokoro's speak one each). */
const everyLanguage = (m: OfferingInfo) => {
  const voices = m.speak?.voices ?? [];
  const languages = new Set(voices.map((v) => v.language));
  return voices.length > 0 && voices.every((v) => voices.filter((w) => w.id === v.id).length === languages.size);
};
const voiceIds = (m: OfferingInfo) => [...new Set((m.speak?.voices ?? []).map((v) => v.id))];

/** Read aloud's voice, under its model: one Voice select over every voice that speaks all its languages, grouped by
 * model, picking one on another model switching Read aloud to it; or, for a model whose voices speak one language
 * each, a select per language. Saved as the model's own voice setting (yours), as its Settings drawer does. */
function VoicePick({ userId, model, allowed, read, onModel }: {
  userId: string; model: OfferingInfo; allowed: EndpointInfo[]; read: number; onModel: (offeringId: string) => void;
}) {
  const settingsOf = (id: string) => u(userId, "offerings", id, "settings");
  const settings = useLoad(() => get<OfferingSettings>(settingsOf(model.id)), [model.id], [read]);
  const [run, busy, error] = useAction();
  const voices = model.speak?.voices ?? [];
  const languages = [...new Set(voices.map((v) => v.language))];
  const chosen = settings.data?.values.voices ?? {};
  if (everyLanguage(model)) {
    const others = allowed.flatMap((ep) => ep.models).filter((m) => m.id !== model.id && everyLanguage(m));
    // Named as in the Read aloud select: the model, then its endpoint.
    const where = (m: OfferingInfo) => `${shortModel(m)} · ${allowed.find((ep) => ep.models.includes(m))?.name ?? ""}`;
    const current = languages.every((l) => chosen[l] === chosen[languages[0]!]) ? chosen[languages[0]!] ?? "" : "";
    const pick = (value: string) => run(async () => {
      const [id, voice] = [value.slice(0, value.indexOf("|")), value.slice(value.indexOf("|") + 1)];
      const target = id === model.id ? model : others.find((m) => m.id === id)!;
      const values = { voices: Object.fromEntries([...new Set(target.speak!.voices.map((v) => v.language))].map((l) => [l, voice])) };
      const saved = await put<OfferingSettings>(settingsOf(id), { values });
      if (id === model.id) settings.set(saved);
      else onModel(id);
    });
    return (
      <label className="field">
        <span>Voice</span>
        <select value={current ? `${model.id}|${current}` : ""} disabled={!settings.data || busy} onChange={(e) => e.target.value && pick(e.target.value)}>
          {!current && <option value="">Default</option>}
          {[model, ...others].map((m) => (
            <optgroup key={m.id} label={where(m)}>
              {voiceIds(m).map((v) => <option key={v} value={`${m.id}|${v}`}>{v.replaceAll("_", " ")}</option>)}
            </optgroup>
          ))}
        </select>
        <ErrorText error={settings.error || error} />
      </label>
    );
  }
  return (<>
    {languages.map((lang) => (
      <label key={lang} className="field">
        <span>{LANGUAGES[lang] ?? lang}</span>
        <select value={chosen[lang] ?? ""} disabled={!settings.data || busy}
          onChange={(e) => run(async () => settings.set(await put<OfferingSettings>(settingsOf(model.id), { values: { voices: { [lang]: e.target.value } } })))}>
          {!chosen[lang] && <option value="">Default</option>}
          {voices.filter((v) => v.language === lang).map((v) => <option key={v.id} value={v.id}>{v.id}</option>)}
        </select>
      </label>
    ))}
    <ErrorText error={settings.error || error} />
  </>);
}

/** A network switch: the thread's override, or the default for its pool. */
function NetSwitch({ label, hint, value, effective, disabled, onChange }: {
  label: string; hint: string; value: boolean | null; effective: boolean; disabled?: boolean; onChange: (v: boolean) => void;
}) {
  return <Switch label={label} hint={value === null ? `${hint} Following the default.` : hint} checked={value ?? effective} disabled={disabled} onChange={onChange} />;
}

function Hosts({ hosts, onChange }: { hosts: string[]; onChange: (h: string[]) => void }) {
  const [draft, setDraft] = useState("");
  return (
    <div className="field">
      <span>Allowed hosts</span>
      {hosts.length ? (
        <ul className="chips">
          {hosts.map((h) => (
            <li key={h}>{h}<button type="button" className="icon sm" aria-label={`Remove ${h}`} onClick={() => onChange(hosts.filter((x) => x !== h))}><Icon name="close" /></button></li>
          ))}
        </ul>
      ) : <span className="muted small">None</span>}
      <form className="inline" onSubmit={(e) => { e.preventDefault(); if (draft.trim()) { onChange([...hosts, draft.trim()]); setDraft(""); } }}>
        <input aria-label="Add an allowed host" placeholder="192.168.1.40:8006, nas.lan, 10.0.0.0/24" value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button type="submit" disabled={!draft.trim()}>Add</button>
      </form>
    </div>
  );
}

export function Folders({ grants, allowed, onChange }: { grants: Grant[]; allowed: string[]; onChange: (g: Grant[]) => void }) {
  const listId = useId();
  const [draft, setDraft] = useState("");
  const set = (i: number, g: Grant | null) => onChange(grants.flatMap((x, j) => (j === i ? (g ? [g] : []) : [x])));
  // The first allowed folder not yet granted, so the hint never invites a second grant of one.
  const next = allowed.find((p) => !grants.some((g) => g.path === p)) ?? "";
  const add = () => { if (draft) { onChange([...grants, { path: draft, writable: false }]); setDraft(""); } };
  return (
    <>
      {grants.map((g, i) => (
        <div key={g.path} className="folder">
          <span className="path">{g.path}</span>
          <select aria-label={`Access to ${g.path}`} value={g.writable ? "rw" : "ro"} onChange={(e) => set(i, { ...g, writable: e.target.value === "rw" })}>
            <option value="ro">read-only</option>
            <option value="rw">read-write</option>
          </select>
          <button type="button" className="icon sm" aria-label={`Remove ${g.path}`} onClick={() => set(i, null)}><Icon name="close" /></button>
        </div>
      ))}
      {!grants.length && <span className="muted small">No folders granted.</span>}
      {allowed.length > 0 ? (
        // Not a form of its own: on the Project settings page it sits inside the page's form.
        <div className="inline">
          <input aria-label="Add a folder" list={listId} placeholder={next} value={draft} onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !composing(e)) { e.preventDefault(); add(); } }} />
          <datalist id={listId}>{allowed.map((p) => <option key={p} value={p} />)}</datalist>
          <button type="button" disabled={!draft} onClick={add}>Add</button>
        </div>
      ) : <span className="muted small">No folders allowed for this pool by an administrator.</span>}
    </>
  );
}

/**
 * The sandbox, always, then each granted machine with ✕ to take it off; + opens a search of the pool's
 * other machines. A granted one that no longer exists still shows, so it can be taken off. Also on the Project settings page.
 */
export function Machines({ granted, machines, onChange }: { granted: string[]; machines: MachineInfo[]; onChange: (names: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const anchor = useRef<HTMLSpanElement>(null);
  const plus = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => { setOpen(false); setQuery(""); }, []);
  useDismiss(anchor, open, close);
  const others = machines.filter((m) => !granted.includes(m.name));
  const q = query.trim().toLowerCase();
  const found = others.filter((m) => !q || m.name.toLowerCase().includes(q) || m.address.toLowerCase().includes(q));
  const add = (name: string) => { onChange([...granted, name]); close(); plus.current?.focus(); };
  return (
    <>
      <div className="folder"><span className="path">sandbox</span><span className="muted small">always</span><span /></div>
      {granted.map((name) => {
        const m = machines.find((x) => x.name === name);
        return (
          <div key={name} className="folder">
            <span className="path" title={m ? m.address : undefined}>{name}</span>
            <span className="muted small">{m ? `up to ${MODES[m.limit].label}` : "removed"}</span>
            <button type="button" className="icon sm" aria-label={`Remove ${name}`} title={m ? undefined : "Machine no longer exists."}
              onClick={() => onChange(granted.filter((n) => n !== name))}><Icon name="close" /></button>
          </div>
        );
      })}
      {!machines.length && !granted.length && <span className="muted small">No machines in this pool.</span>}
      {others.length > 0 && (
        <span className="picker-anchor machine-add" ref={anchor}>
          <button ref={plus} type="button" className="icon sm" aria-label="Add machine" title="Add machine" aria-haspopup="dialog" aria-expanded={open}
            onClick={() => (open ? close() : setOpen(true))}><Icon name="plus" /></button>
          {open && (
            <div className="picker machine-pick" role="dialog" aria-label="Add machine"
              onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); close(); plus.current?.focus(); } }}>
              <input type="search" aria-label="Search machines" autoFocus value={query} onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !composing(e)) { e.preventDefault(); if (found[0]) add(found[0].name); } }} />
              {found.map((m) => (
                <button key={m.name} type="button" className="picker-item" onClick={() => add(m.name)}>
                  <span className="mono">{m.name}</span> <span className="muted small">{m.address}</span>
                </button>
              ))}
              {!found.length && <p className="muted small">No machine matches.</p>}
            </div>
          )}
        </span>
      )}
    </>
  );
}

