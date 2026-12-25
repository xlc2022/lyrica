// The Models area (docs/ux.md §6, "Models, hosts, downloads, clean-up"): Overview, Tasks, Text models (TextModels.tsx),
// Image models (ImageModels.tsx), Hosts and endpoints (with the Add model host page), Downloads (Downloads.tsx), Clean
// up and Recent calls, with its sections listed at the left (the frame and what the tabs share are in ModelsFrame.tsx).
// The shell polls GET …/models/cleanup for the sidebar's count; GET …/models/page, which probes every
// endpoint, is shared by Shell and polled every 30 s (10 s while a host updates); opening Models and Hosts tab changes reload it.
import { labelParts, ModelLabel, shortLabel, modelName, shortModel } from "./ModelLabel.tsx";
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  del, get, HttpError, patch, post, put, u,
  type CallInfo, type ClaudePlanStatus, type CleanupItem, type Column, type ColumnState, type ColumnTaskChange, type EndpointChange, type EndpointInfo, type Entry, type HostModelsFolder, type HostStatus, type ModelsNotice, type ModelsPage,
  type ModelRef, type OfferingInfo, type PlanSignInStarted, type PresetInfo, type Presets, type PresetScope, type RemovedEndpoint, type Task, type ThreadSummary,
} from "./api.ts";
import { HistoryList } from "./History.tsx";
import { Icon } from "./icons.tsx";
import { Downloads, DownloadText, Size } from "./Downloads.tsx";
import { size } from "./downloads.ts";
import { EngineNote, EnginePicker, EnginesDrawer } from "./Engines.tsx";
import { foldersOf, totalFree } from "./folders.ts";
import { fetchingEngines, hostUpdating } from "./hostUpdate.ts";
import { DownloadImage, ImageModels, ImageReview } from "./ImageModels.tsx";
import { EditWorkflow } from "./Workflows.tsx";
import { duration, RowMenu } from "./Machines.tsx";
import {
  canEdit, Frame, GB, gb, hostOf, Kind, plural, TASK_WORD, useWords, VoiceDrawer,
  Price, Retires, type Host, type MCtx, type ModelsState,
} from "./ModelsFrame.tsx";
import { go, href, type ModelsPageUnder, type ModelsTab, type Route } from "./route.ts";
import type { ShellContext } from "./Shell.tsx";
import { agentName } from "./name.ts";
import SHARED_UI from "./shared.json";
import { TextModels } from "./TextModels.tsx";
import { clock, ConfirmDialog, Dialog, DrawerClose, DrawerForm, ErrorText, hidden, moved, shortTime, Switch, useAction, useDismiss, useLoad, useReorder } from "./ui.tsx";

/** The sidebar's Clean up count, from GET …/models/cleanup: a plain read, so the shell can poll it without probing any endpoint. */
export function useCleanupCount(userId: string): { count: number; reload: () => void } {
  const c = useLoad(() => get<CleanupItem[]>(u(userId, "models", "cleanup")), [userId]);
  return { count: c.data?.length ?? 0, reload: c.reload };
}

/**
 * GET …/models/page for the shell (Shell): it probes every endpoint, so the shell reads it once and polls it with
 * everything else in its tick, which keeps the sidebar's status panel live on every page. A reload also refreshes
 * the Clean up count; the Models area reloads on opening and on each tab.
 */
export function useModelsPage(userId: string, reloadCleanup: () => void, showGeneral: boolean, showPrivate: boolean): ModelsState {
  const p = useLoad(() => get<ModelsPage>(u(userId, "models", "page")), [userId, showGeneral, showPrivate]);
  const reload = useCallback(() => { p.reload(); reloadCleanup(); }, [p.reload, reloadCleanup]);
  return { page: p.data, error: p.error, reload, set: p.set };
}

type Endpoint = ModelsPage["endpoints"][number];
type Gpu = HostStatus["gpus"][number];

const gbTotal = (bytes: number) => String(Math.round(bytes / GB));
/** A loaded model as the host cards name it: an image recipe by its name, a file by its short ID. */
const loadedName = (m: { id: string; name?: string }) => m.name ?? shortModel(m.id);
/** A label (`[shared.]<endpoint>/<model>`) as "<model> · <endpoint>". */
function modelAndEndpoint(label: string, endpointName?: string, short = false): string {
  const { endpoint, model } = labelParts(label);
  const where = endpointName ?? endpoint;
  const name = short ? shortModel(model) : model;
  return where ? `${name} · ${where}` : name;
}

/** A text model: not one that draws, films, embeds, hears or speaks, and not gone. */
export const isTextModel = (m: EndpointInfo["models"][number]) => m.status !== "gone" && !m.image && !m.edit && !m.video && !m.animate && !m.motion && !m.videoEdit && !m.embedding && !m.rerank && !m.transcribe && !m.speak && !m.translates;

/** The text models, counted once per model ID. */
function textModels(eps: EndpointInfo[]): number {
  const ids = new Set<string>();
  for (const ep of eps) for (const m of ep.models) if (isTextModel(m) && !m.disabled) ids.add(m.modelId.toLowerCase());
  return ids.size;
}

/** An endpoint's one state: a dot's class and its word, with a duration in mono where there is one. The sidebar's status panel shares these words (SideStatus.tsx). */
export function stateOf(ep: Endpoint, host?: Host): { dot: string; word: string; since?: string; tip?: string } {
  const since = ep.downSince ? duration(Date.now() - Date.parse(ep.downSince)) : undefined;
  if (ep.api === "host" && host && "status" in host) {
    const s = host.status.state;
    if (hostUpdating(host.status) && !fetchingEngines(host.status)) {
      const u = host.status.update!;
      return u.models ? { dot: "info", word: "Changing folders" } : u.engines ? { dot: "info", word: "Changing engines" } : { dot: "info", word: UPDATE_STEPS[u.state] ?? "Updating", ...(u.tag ? { tip: `Updating to ${releaseName(u.tag)}` } : {}) };
    }
    if (s === "running") return ep.listError ? listNotRead(ep.listError) : { dot: "up", word: SHARED_UI.hostStates.running };
    if (s === "restarting") return { dot: "info", word: SHARED_UI.hostStates.restarting };
    return { dot: "away", word: s === "pausing" ? SHARED_UI.hostStates.pausing : SHARED_UI.hostStates.paused };
  }
  if (ep.pausedAt) return { dot: "away", word: "Paused" };
  if (unpaired(host)) return { dot: "down", word: SHARED_UI.hostStates.unpaired };
  if (ep.notInstalled) return { dot: "away", word: "Not installed", tip: "Claude needs Claude Code installed on this server." };
  if (ep.signedOut) return { dot: "down", word: "Signed out" };
  if (limited(ep)) return { dot: "away", word: "Limit reached until", since: clock(ep.limitedUntil!) };
  if (ep.state === "up") return ep.listError ? listNotRead(ep.listError) : { dot: "up", word: ep.api === "host" ? SHARED_UI.hostStates.running : "Up" };
  return { dot: "down", word: SHARED_UI.hostStates.unreachable, since };
}

/** Up, but its model list wasn't read again after a change, so the list may be stale: the error is the tooltip. */
const listNotRead = (error: string) => ({ dot: "away", word: "List not read", tip: `Model list not read after the last change: ${error}` });

/** A plan whose usage limit holds now. */
const limited = (ep: Endpoint) => !!ep.limitedUntil && Date.parse(ep.limitedUntil) > Date.now();

export function StateWord({ ep, host }: { ep: Endpoint; host?: Host }) {
  const s = stateOf(ep, host);
  return (
    <span className="status-word" data-state={s.word} title={host && "error" in host ? host.error : s.tip}>
      <span className={`dot ${s.dot}`} aria-hidden="true" />{s.word}{s.since && <> <span className="num">{s.since}</span></>}{ep.notInstalled && s.word === "Not installed" && <span className="sr-only">. {s.tip}</span>}
    </span>
  );
}

/** A host update's step as its state word (host/update.sh's states); "requested" waits for the updater to pick it up. */
const UPDATE_STEPS: Partial<Record<string, string>> = { requested: "Updating", fetching: "Fetching", draining: "Draining", building: "Building", "rolling-back": "Rolling back" };
/** Why a host's update failed, from the updater's step (host/API.md, "POST /host/v1/update"). */
function updateFailure(step: string | undefined): string {
  if (step === "fetch") return "it couldn't fetch the release; check that its deploy key is added";
  if (step === "drain") return "jobs were still running after 10 minutes, so nothing changed";
  if (step === "pause") return "its updater couldn't reach it to pause it, so nothing changed";
  if (step === "probation") return "the new version didn't start, so it went back to the one before";
  if (step === "stopped") return "its updater was stopped before it finished; run install.sh on the host if it doesn't come back";
  if (step?.startsWith("no ")) return "the host's updater isn't set up; run install.sh on the host again";
  if (step === "not the tag's commit") return "the release's tag no longer points at the commit Lyrica runs, so nothing changed";
  if (step?.startsWith("not ")) return "the host refused the release, so nothing changed";
  return step ? `the host's updater stopped at "${step}", so nothing changed` : "something went wrong on the host, so nothing changed";
}
/** Why changing a host's models folders failed, from the updater's step. */
function folderFailure(step: string | undefined): string {
  if (step === "not a folder") return "a folder isn't on the host";
  if (step === "a system folder") return "a folder is one of the system's folders";
  if (step === "holds a system folder") return "a folder holds one of the system's folders";
  if (step === "holds the host's own files") return "a folder holds the host's own files";
  if (step === "someone else can change it") return "another user can write to a folder or one above it";
  if (step === "its lyrica subfolder isn't a folder") return "a folder's lyrica subfolder is a link or a file";
  if (step === "an unsafe character") return "a folder's path holds $, #, a quote or a backslash";
  if (step === "not a folder name") return "a folder's name isn't 1 to 32 of a-z, 0-9, - and _";
  if (step === "more than 8 folders") return "more than 8 extra folders";
  if (step === "one folder inside another") return "one folder is inside another";
  if (step === "set by the host's NixOS configuration") return "the host's NixOS configuration sets its extra folders";
  if (step === "probation") return "the host didn't start on the new folders, so it went back to the ones before";
  if (step === "not on main") return "the host runs a version the updater can't install, so nothing changed";
  return updateFailure(step);
}
/** How a host's models folder changes when Lyrica can't change it: the tooltip on its facts. */
function folderHow(s: HostStatus): string | undefined {
  if (s.modelsFoldersSetBy === "nixos") return NIX_FOLDERS;
  if (s.update?.available) return undefined;
  return "Set on the host with host/install.sh --models <folder> --models-extra <name>=<folder>.";
}
/** Why the models folders can't be edited here, shown under them. */
function folderLocked(s: HostStatus): string {
  return hostUpdating(s) && s.modelsFoldersSetBy !== "nixos" ? "Editable once the running update finishes." : folderHow(s) ?? "";
}
const NIX_FOLDERS = "Set by services.lyrica-host.modelsDir and extraModelsDirs on the host.";
/** A folder's line in the host card's tooltip: its name, path and free space. */
const folderLine = (f: HostModelsFolder) => `${f.name}  ${f.path}  ${f.unmounted ? "not mounted" : `${size(f.free ?? 0)} free`}`;

/** The host card's models folder facts: the main folder, any others as +n (each listed in the tooltip), and the free space over them all. */
function FolderFacts({ status }: { status: HostStatus }) {
  const folders = foldersOf(status);
  const tip = folders.length > 1 ? folders.map(folderLine).join("\n") : folderHow(status);
  return (
    <>
      <span className="sep">·</span><span title={tip}>{folders.length > 1 ? "models folders" : "models folder"}</span><code>{folders[0]!.path}</code>
      {folders.length > 1 && <span title={tip}>+<span className="num">{folders.length - 1}</span></span>}
      {tip && <span className="sr-only">. {tip}</span>}
      <span className="sep">·</span><span><Size text={size(totalFree(status))} /> free</span>
    </>
  );
}
/** A release by its name: its update tag, or "the latest merge" for a commit with none (the updater labels it "main"). */
const releaseName = (tag: string | undefined) => (tag?.startsWith("update/") ? tag : "the latest merge");
/**
 * Update… in a host's ⋯: what Lyrica runs, a tagged release or the latest merge, when the host can go to it (lyricad runs
 * one from its updater, the host has an updater that takes it, isn't updating and runs another commit), otherwise why
 * not, as the disabled item's tooltip.
 */
function updateOffer(p: ModelsPage | undefined, s: HostStatus | undefined): { release: { tag?: string; commit: string } } | { why: string } {
  if (!s) return { why: "The host isn't answering." };
  if (hostUpdating(s)) return { why: "An update is running." };
  if (!s.update?.available) return { why: s.update?.reason ?? "No updater on this host. Run install.sh on the host again." };
  if (!p?.release) return { why: `This server isn't running a release from its updater. Update it first, in Administration → Updates.` };
  if (s.commit === p.release.commit) return { why: `This host already runs ${releaseName(p.release.tag)}.` };
  return { release: p.release };
}

const loadedNothing = (h?: Host) => !!h && "status" in h && h.status.gpus.every((g) => !g.models.length);
const paused = (h?: Host) => !!h && "status" in h && (!hostUpdating(h.status) || fetchingEngines(h.status)) && (h.status.state === "paused" || h.status.state === "pausing");
/** The host has revoked this server: pairing again is the fix. */
const unpaired = (h?: Host) => !!h && "error" in h && !!h.unpaired;

/** The Models area, at one of its tabs. `route` carries history page, search and project filters. */
export function ModelsArea({ ctx: shell, tab = "overview", add, project, pool, route }: { ctx: ShellContext; tab?: ModelsTab; add?: ModelsPageUnder; project?: string; pool?: "general" | "private"; route?: Extract<Route, { page: "models" }> }) {
  const ctx: MCtx = shell;
  const { reload } = ctx.models;
  // Fresh status on opening Models and on each tab: the shared page may be up to 30 s old.
  useEffect(() => { reload(); }, [tab, reload]);
  if (tab === "hosts" && add === "host") return <AddHost ctx={ctx} again={route?.host} />;
  if (tab === "tasks") return <Tasks ctx={ctx} />;
  if (tab === "text") return <TextModels ctx={ctx} />;
  if (tab === "images" && add === "review") return <ImageReview ctx={ctx} />;
  if (tab === "images" && add === "image") return <DownloadImage ctx={ctx} />;
  if (tab === "images" && add === "workflow") return <EditWorkflow ctx={ctx} hostId={route?.host} recipeId={route?.recipe} />;
  if (tab === "images") return <ImageModels ctx={ctx} />;
  if (tab === "hosts") return <Hosts ctx={ctx} />;
  if (tab === "downloads" && add === "text") return <DownloadText ctx={ctx} />;
  if (tab === "downloads") return <Downloads ctx={ctx} history={add === "history"} route={route} />;
  if (tab === "cleanup") return <Cleanup ctx={ctx} />;
  if (tab === "calls") return <Calls ctx={ctx} route={route ?? { page: "models", userId: shell.user.id, tab: "calls", project, pool }} />;
  return <Overview ctx={ctx} />;
}

/* ---- Overview ---- */

function Overview({ ctx }: { ctx: MCtx }) {
  const userId = ctx.user.id;
  const p = ctx.models.page;
  const eps = p?.endpoints ?? [];
  const facts = p && <>{plural(eps.filter((e) => e.kind === "local").length, "local", "local")} and {plural(eps.filter((e) => e.kind === "cloud").length, "cloud endpoint", "cloud endpoints")} · {plural(textModels(eps), "text model", "text models")}</>;
  return (
    <Frame ctx={ctx} tab="overview" title="Models" facts={facts}>
      <ErrorText error={ctx.models.error} />
      {p && <>
        <Banner ctx={ctx} p={p} />
        <Tiles ctx={ctx} p={p} />
        <section className="section" aria-labelledby="h-models-hosts">
          <div className="section-head"><h2 id="h-models-hosts">Hosts and endpoints</h2><a href={href({ page: "models", userId, tab: "hosts" })}>All details</a></div>
          {eps.length ? (
            <ul className="list">
              {eps.map((ep) => ep.api === "host" ? <HostRow key={ep.id} ctx={ctx} ep={ep} host={hostOf(p, ep.id)} /> : (
                <li key={ep.id} className="hostrow" data-endpoint={ep.id}>
                  <span className={`dot ${stateOf(ep).dot}`} aria-hidden="true" />
                  <div className="main-col">
                    <span className="name">{ep.name} <Kind kind={ep.kind} /></span>
                    <span className="meta">{ep.state === "up" && !ep.pausedAt ? plural(ep.models.length, "model", "models") : <StateWord ep={ep} />}</span>
                  </div>
                </li>
              ))}
            </ul>
          ) : <p className="empty">No endpoints yet.</p>}
        </section>
        <section className="section" aria-labelledby="h-models-calls">
          <div className="section-head"><h2 id="h-models-calls" className="eyebrow">History</h2><a href={href({ page: "models", userId, tab: "calls" })}>Show all</a></div>
          <CallsTable ctx={ctx} calls={p.calls} />
        </section>
      </>}
    </Frame>
  );
}

/** One line when a host is paused or an endpoint is stale, with what fixes it. */
function Banner({ ctx, p }: { ctx: MCtx; p: ModelsPage }) {
  const [run, busy, error] = useAction();
  const host = p.endpoints.find((ep) => ep.pausedAt || (ep.api === "host" && paused(hostOf(p, ep.id))));
  if (host) {
    return (
      <div className="banner" role="status">
        <span className="dot away" aria-hidden="true" />
        <span><b>{host.name} is paused.</b> Its tasks use a fallback until it is resumed.</span>
        {canEdit(ctx, host) && <button type="button" className="sm" disabled={busy} onClick={() => void run(() => host.api === "host" ? control(ctx, host.id, "resume") : pauseEndpoint(ctx, host.id, false))}>Resume</button>}
        <ErrorText error={error} />
      </div>
    );
  }
  const stale = p.endpoints.find((ep) => ep.stale);
  if (!stale) return null;
  const since = stale.downSince ? duration(Date.now() - Date.parse(stale.downSince)) : undefined;
  return (
    <div className="banner" role="status">
      <span className="dot down" aria-hidden="true" />
      <span><b>{stale.name} has been unreachable{since && <> for <span className="num">{since}</span></>}.</b> Clean up can remove it.</span>
      <button type="button" className="sm" onClick={() => go({ page: "models", userId: ctx.user.id, tab: "cleanup" })}>Clean up</button>
    </div>
  );
}

/** Pauses or resumes a host, and puts its new status into the page. */
async function control(ctx: MCtx, endpointId: string, action: "pause" | "resume") {
  const status = await post<HostStatus>(u(ctx.user.id, "hosts", endpointId, action));
  const p = ctx.models.page;
  if (p) ctx.models.set({ ...p, hosts: p.hosts.map((h) => (h.endpointId === endpointId ? { endpointId, status } : h)) });
}

/** Pauses or resumes a plain endpoint or plan: fallbacks skip it while it's paused. */
async function pauseEndpoint(ctx: MCtx, endpointId: string, pause: boolean) {
  await patch(u(ctx.user.id, "endpoints", endpointId), { paused: pause });
  ctx.models.reload();
}

/** A column's effective table: the followed preset's, or its own Custom one. */
const columnEntries = (col: ColumnState): Partial<Record<Task, Entry>> => col.preset?.entries ?? col.entries;
/** A column's scope: its preset's, or the column's kind when Custom. */
const columnScope = (col: ColumnState): PresetScope => col.preset?.scope ?? col.column;

/** A column's chat list's first model, following Same as. */
type FirstChat = { model: OfferingInfo; endpoint: string; kind: "local" | "cloud" } | undefined;
function firstChat(p: ModelsPage, col: ColumnState): FirstChat {
  const entries = columnEntries(col);
  let entry = entries.chat;
  for (let i = 0; entry && !Array.isArray(entry) && i < 5; i++) entry = entries[entry.same];
  const ref = Array.isArray(entry) ? entry[0] : undefined;
  if (!ref) return undefined;
  for (const ep of p.endpoints) {
    const m = ep.models.find((o) => o.id === ref.offeringId);
    if (m) return { model: m, endpoint: ep.name, kind: ep.kind };
  }
  return undefined;
}

export function BackendCard({ ctx }: { ctx: ShellContext }) {
  const models = ctx.models;
  const p = models.page;
  const userId = ctx.user.id;
  const general = p && firstChat(p, p.presets.columns.general);
  const local = p && firstChat(p, p.presets.columns.private);
  const line = (c: FirstChat, col: ColumnState) => {
    return <>{c ? <><span className={`badge kind ${c.kind}`}>{c.kind}</span> <ModelLabel model={c.model} endpoint={c.endpoint} /></> : "No model"} · {col.preset?.name ?? "Custom"}</>;
  };
  return (
    <section className="card" aria-labelledby="h-home-backend">
      <div className="section-head"><h2 id="h-home-backend">Backend</h2><a href={href({ page: "models", userId })}>Models</a></div>
      <ErrorText error={models.error} />
      {p && <dl className="facts">
        <dt>General threads</dt><dd>{line(general, p.presets.columns.general)}</dd>
        <dt>Private threads</dt><dd>{line(local, p.presets.columns.private)}</dd>
        <dt>Hosts</dt><dd>{p.hosts.length ? p.hosts.map((h) => {
          const ep = p.endpoints.find((e) => e.id === h.endpointId);
          return ep && <div key={h.endpointId} className="backend-host"><span>{ep.name}</span> <StateWord ep={ep} host={h} /></div>;
        }) : "None"}</dd>
      </dl>}
    </section>
  );
}

function Tiles({ ctx, p }: { ctx: MCtx; p: ModelsPage }) {
  const userId = ctx.user.id;
  const up = p.endpoints.filter((e) => e.state === "up" && !e.pausedAt);
  const down = p.endpoints.filter((e) => e.state !== "up" || e.pausedAt);
  const first = down[0];
  const reach = !first ? { dot: "up", word: "All reachable" }
    : first.pausedAt || paused(hostOf(p, first.id)) ? { dot: "away", word: `${first.name} paused` }
    : unpaired(hostOf(p, first.id)) ? { dot: "down", word: `${first.name} unpaired` } : { dot: "down", word: `${first.name} unreachable` };
  const generalCol = p.presets.columns.general, privateCol = p.presets.columns.private;
  const general = firstChat(p, generalCol);
  const local = firstChat(p, privateCol);
  const line = (c: FirstChat) => !c ? "No model"
    : <ModelLabel model={c.model} endpoint={c.endpoint} />;
  const cleanup = p.cleanup;
  return (
    <div className="tiles">
      <a className="tile" href={href({ page: "models", userId, tab: "hosts" })} data-tile="endpoints">
        <span className="cap">Endpoints</span>
        <span className="big num">{up.length}<small>of {p.endpoints.length} up</small></span>
        <span className="cap"><span className={`dot ${reach.dot}`} aria-hidden="true" /> {reach.word}{down.length > 1 && <> +<span className="num">{down.length - 1}</span></>}</span>
      </a>
      <a className="tile" href={href({ page: "models", userId, tab: "tasks" })} data-tile="backend">
        <span className="cap">Backend</span>
        <span className="line" title="General threads">{line(general)}</span>
        <span className="cap">general threads · {generalCol.preset?.name ?? "Custom"}</span>
        <span className="line" title="Private threads">{line(local)}</span>
        <span className="cap">private threads · {privateCol.preset?.name ?? "Custom"}</span>
      </a>
      <a className="tile" href={href({ page: "models", userId, tab: "cleanup" })} data-tile="cleanup" title={cleanup ? "To decide" : "Nothing to clean up"}>
        <span className="cap">Clean up</span>
        <span className="big num">{cleanup}<small>{cleanup === 1 ? "item" : "items"}</small></span>
      </a>
    </div>
  );
}

/**
 * Each GPU's models as bar segments: pinned, vLLM's share on a vLLM GPU, or loaded on demand. A model's share is what
 * it took when it loaded (or an estimate), and one that holds memory only during a job (an image recipe) can claim more
 * than the GPU now uses: the segments shrink to what it reports, so the bar never shows more than the numbers beside it.
 */
function segments(g: Gpu) {
  const segs = g.models.filter((m) => m.vram).map((m) => ({ id: m.id, kind: m.pinned ? "pinned" : g.role === "vllm" ? "vllm" : "loaded", bytes: m.vram! }));
  const claimed = segs.reduce((n, s) => n + s.bytes, 0);
  const scale = claimed > g.vram.used ? g.vram.used / claimed : 1;
  return segs.map((s) => ({ ...s, bytes: s.bytes * scale }));
}

function Bar({ gpus }: { gpus: Gpu[] }) {
  const total = gpus.reduce((n, g) => n + g.vram.total, 0);
  const used = gpus.reduce((n, g) => n + g.vram.used, 0);
  return (
    <div className="bar" role="img" aria-label={`${gb(used)} of ${gbTotal(total)} GB in use`}>
      {total > 0 && gpus.flatMap((g) => segments(g).map((s) => <span key={`${g.index}/${s.id}`} className={`seg-${s.kind}`} style={{ width: `${(s.bytes / total) * 100}%` }} />))}
    </div>
  );
}

/** Pause or Resume, as the host's state says. Disabled when the host reports nothing loaded. */
function PauseButton({ ctx, ep, host }: { ctx: MCtx; ep: Endpoint; host?: Host }) {
  const [run, busy, error] = useAction();
  if (!host || !("status" in host)) return null;
  const isPaused = paused(host);
  const empty = !isPaused && loadedNothing(host);
  return (
    <>
      <button type="button" className="sm" disabled={busy || empty || host.status.state === "restarting" || (hostUpdating(host.status) && !fetchingEngines(host.status))} title={empty ? "Nothing is loaded" : undefined}
        onClick={() => void run(() => control(ctx, ep.id, isPaused ? "resume" : "pause"))}>{isPaused ? "Resume" : "Pause"}</button>
      {error && <ErrorText error={error} />}
    </>
  );
}

/** Pause or Resume for a plain endpoint or plan. */
function EndpointPauseButton({ ctx, ep }: { ctx: MCtx; ep: Endpoint }) {
  const [run, busy, error] = useAction();
  return (
    <>
      <button type="button" className="sm" disabled={busy} onClick={() => void run(() => pauseEndpoint(ctx, ep.id, !ep.pausedAt))}>{ep.pausedAt ? "Resume" : "Pause"}</button>
      {error && <ErrorText error={error} />}
    </>
  );
}

/** Dashboard: the host's own page, in a new tab, so it looks like a link. The tab opens at once, so the browser doesn't block it. */
function DashboardButton({ ctx, ep }: { ctx: MCtx; ep: Endpoint }) {
  const [run, busy, error] = useAction();
  const open = () => {
    const w = window.open("about:blank", "_blank");
    void run(async () => {
      try {
        const { url } = await get<{ url: string }>(u(ctx.user.id, "hosts", ep.id, "dashboard"));
        if (w) { w.opener = null; w.location.href = url; }
      } catch (e) { w?.close(); throw e; }
    });
  };
  return <>{<button type="button" className="link sm" disabled={busy} onClick={open}>Dashboard</button>}{error && <ErrorText error={error} />}</>;
}

/** A host in the Overview: its state, what's loaded, the VRAM it uses, Pause or Resume and Dashboard. */
function HostRow({ ctx, ep, host }: { ctx: MCtx; ep: Endpoint; host?: Host }) {
  const gpus = host && "status" in host ? host.status.gpus : [];
  const loaded = gpus.flatMap((g) => g.models.map(loadedName));
  const total = gpus.reduce((n, g) => n + g.vram.total, 0), used = gpus.reduce((n, g) => n + g.vram.used, 0);
  const s = stateOf(ep, host);
  return (
    <li className="hostrow" data-endpoint={ep.id}>
      <span className={`dot ${s.dot}`} aria-hidden="true" />
      <div className="main-col">
        <span className="name">{ep.name}</span>
        <span className="meta">{s.word !== "Online" ? <StateWord ep={ep} host={host} /> : loaded.length ? [...new Set(loaded)].join(", ") : "nothing loaded"}</span>
      </div>
      <div className="main-col usage">
        {gpus.length > 0 && <><Bar gpus={gpus} /><span className="cap num">{gb(used)} / {gbTotal(total)} GB</span></>}
      </div>
      <div className="actions">
        {canEdit(ctx, ep) && <PauseButton ctx={ctx} ep={ep} host={host} />}
        {canEdit(ctx, ep) && <DashboardButton ctx={ctx} ep={ep} />}
      </div>
    </li>
  );
}

/* ---- Tasks ---- */

/** A preset's or column's table: task to entry. */
type Table = Partial<Record<Task, Entry>>;

/** The table's rows, under their eyebrows, each with a hint that is its name's tooltip (docs/ux.md §4). */
/** Fast images and Quality images list only the models tagged for their tier or Both; a model tagged for the other is passed by (core/models unfit). */
type Tier = "fast" | "quality";
const tierOf = (t: Task): Tier | undefined => (t === "image.fast" ? "fast" : t === "image.create" ? "quality" : undefined);
/** Whether a model makes images of a tier: untagged and Both make either. */
const forTier = (m: { useFor?: "fast" | "quality" | "both" }, tier: Tier) => (m.useFor ?? "both") !== (tier === "fast" ? "quality" : "fast");
/** A function, so the hints say the agent's name as it is now. */
const TASK_ROWS = (): { group: string; tasks: { task: Task; hint: string }[] }[] => [
  { group: "Conversation", tasks: [
    { task: "chat", hint: "The main conversation" },
    { task: "subagent.cheap", hint: "Searching, reading, checking" },
    { task: "subagent.strong", hint: "Writing and judgment" },
    { task: "compaction", hint: "Summarising long threads" },
    { task: "title", hint: "Naming new threads" },
    { task: "watching", hint: "A project chat's look at its threads" },
  ] },
  { group: "Memory", tasks: [{ task: "embedding", hint: "Recall and search" }, { task: "rerank", hint: "What recall shows" }] },
  { group: "Sleep", tasks: [
    { task: "sleep.tidy", hint: "The day into memory" },
    { task: "sleep.dream", hint: `${agentName()}'s own time` },
    { task: "sleep.wake", hint: "Writing WAKE" },
  ] },
  { group: "Images", tasks: [{ task: "vision", hint: `Seeing an image ${agentName()}'s model can't` }, { task: "image.fast", hint: `New images, unless ${agentName()} asks for quality` }, { task: "image.create", hint: `New images ${agentName()} asks quality for` }, { task: "image.edit", hint: "Changing an image" }, { task: "image.translate", hint: "Text in an image, in another language" }, { task: "image.upscale", hint: "Sharper, larger images" }, { task: "video", hint: "Short clips, on a model host" }] },
  { group: "Speech", tasks: [{ task: "speech.transcribe", hint: "Speech to text" }, { task: "speech.speak", hint: "Text to speech" }] },
];
const TASK_ORDER = TASK_ROWS().flatMap((g) => g.tasks.map((t) => t.task));

/** What a task needs (core/models): Same as stays within one, and pickers offer only models that have it. */
const capability = (t: Task) => (t === "embedding" ? "embedding" : t === "rerank" ? "rerank" : t === "vision" ? "vision" : t === "image.create" || t === "image.fast" ? "image" : t === "image.edit" ? "edit" : t === "image.translate" ? "translate" : t === "image.upscale" ? "upscale"
  : t === "video" ? "video" : t === "speech.transcribe" ? "transcribe" : t === "speech.speak" ? "speak" : "text");
const suits = (task: Task, m: OfferingInfo) => {
  if (m.status === "gone") return false;
  switch (capability(task)) {
    case "embedding": return !!m.embedding;
    case "rerank": return !!m.rerank;
    case "vision": return !!m.vision && !m.embedding && !m.rerank && !m.image && !m.edit && !m.transcribe && !m.speak && !m.translates && !m.recipe && !companion(m.modelId);
    case "image": return !!m.image;
    case "edit": return !!m.edit;
    // A translation pipeline on a model host (Headless Koharu): a picture's text stays on the operator's machines.
    case "translate": return !!m.translates;
    case "upscale": return !!m.upscale;
    case "video": return !!(m.video || m.animate || m.motion || m.videoEdit);
    case "transcribe": return !!m.transcribe;
    case "speak": return !!m.speak?.voices.length;
    default: return !m.embedding && !m.rerank && !m.image && !m.edit && !m.upscale && !m.video && !m.animate && !m.motion && !m.videoEdit && !m.transcribe && !m.speak && !m.translates && !m.recipe && !companion(m.modelId);
  }
};
/** A vision projector or draft a host listed before it knew them as companions (host/API.md): never a model to pick. */
const companion = (id: string) => /(^|\/)((mtp|dflash)\/|(mtp|dflash)[-_.][^/]*$|[^/]*mmproj[^/]*$)/i.test(id);

/** A task's entry as lyricad reads it: a text task with none follows Conversation. */
function entryOf(table: Table, task: Task): Entry | undefined {
  return table[task] ?? (task !== "chat" && capability(task) === "text" ? { same: "chat" } : undefined);
}
/** The list that decides a task, after Same as. */
function listOf(table: Table, task: Task, depth = 0): ModelRef[] {
  const e = entryOf(table, task);
  if (Array.isArray(e)) return e;
  return e && depth < 2 ? listOf(table, e.same, depth + 1) : [];
}

type Copy = { m: OfferingInfo; ep: Endpoint };
function copies(p: ModelsPage): Map<string, Copy> {
  const out = new Map<string, Copy>();
  for (const ep of p.endpoints) for (const m of ep.models) if (!m.disabled) out.set(m.id, { m, ep });
  return out;
}
const answers = (p: ModelsPage, c: Copy) => c.ep.state === "up" && !c.ep.stale && c.m.status !== "gone" && !c.ep.pausedAt && !paused(hostOf(p, c.ep.id));

/** A list entry's model, if it still exists. */
function copiesOf(ref: ModelRef, all: Map<string, Copy>): Copy[] {
  const c = all.get(ref.offeringId);
  return c ? [c] : [];
}
const refUp = (p: ModelsPage, ms: Copy[]) => ms.some((c) => answers(p, c));
/** Whether a list entry makes images of a tier: a model tagged for the other tier only is skipped (core/models unfit). */
const takesTier = (ms: Copy[], tier: Tier) => ms.some((c) => forTier(c.m, tier));
/** A task's list as it runs: a create list without the other tier's models, and Fast images with none of its own going down Quality images' (core/models listFor). */
function tierList(table: ReturnType<typeof columnEntries>, task: Task, all: Map<string, Copy>): ModelRef[] {
  const tier = tierOf(task);
  if (!tier) return listOf(table, task);
  const own = entryOf(table, task);
  const list = own ? listOf(table, task) : task === "image.fast" ? listOf(table, "image.create") : [];
  return list.filter((r) => takesTier(copiesOf(r, all), tier));
}
const refKind = (ms: Copy[]) => ms[0]?.ep.kind;
const refKey = (r: ModelRef) => r.offeringId;

function RefLabel({ refx, all }: { refx: ModelRef; all: Map<string, Copy> }) {
  const c = all.get(refx.offeringId);
  return c ? <><ModelLabel model={c.m} endpoint={c.ep.name} />{c.m.status === "gone" && <span className="pill bad">gone</span>}</> : <>A model that no longer exists</>;
}

/** "A", "A and B", "A, B and C". */
const andList = (words: string[]) => (words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0] ?? "");
/** Context windows as "128k". */
const contextWord = (n: number) => (n >= 1024 ? `${Math.round(n / 1024)}k` : String(n));

function Tasks({ ctx }: { ctx: MCtx }) {
  const userId = ctx.user.id;
  const p = ctx.models.page;
  const [editing, setEditing] = useState<{ column: Column; task: Task }>();
  const [presetDrawer, setPresetDrawer] = useState<{ column: Column; mode: "new" | "saveAs" | "edit"; preset?: PresetInfo }>();
  const close = useCallback(() => setEditing(undefined), []);
  const closePreset = useCallback(() => setPresetDrawer(undefined), []);
  const [run, , error] = useAction();
  const all = p ? copies(p) : new Map<string, Copy>();
  const apply = (next: Presets) => { const cur = ctx.models.page; if (cur) ctx.models.set({ ...cur, presets: next }); };
  const cell = (column: Column, task: Task) => {
    const col = p!.presets.columns[column];
    const table = columnEntries(col);
    const mixed = columnScope(col) === "general";
    const entry = entryOf(table, task);
    const own = tierList(table, task, all);
    // Dictation with no General list uses the Private column's, local-only (core/models dictationContext).
    const privateDictation = task === "speech.transcribe" && column === "general" && !own.length;
    const list = privateDictation ? tierList(columnEntries(p!.presets.columns.private), task, all) : own;
    const first = list[0];
    const rest = list.length - 1;
    const ups = list.map((r) => refUp(p!, copiesOf(r, all)));
    // Reranking is optional: with no model, recall works as it did, so its empty cell is not set, not down.
    const unset = !first && task === "rerank";
    const dot = unset ? "" : !first ? "down" : ups[0] ? "up" : ups.some(Boolean) ? "away" : "down";
    const kind = first && mixed ? refKind(copiesOf(first, all)) : undefined;
    const on = editing?.column === column && editing.task === task;
    return (
      <td>
        <button type="button" className="cell" data-col={column === "private" ? "Private threads" : "General threads"} aria-pressed={on}
          onClick={() => setEditing(on ? undefined : { column, task })}>
          <span className="m">{!unset && <span className={`dot ${dot}`} aria-hidden="true" />}<span className={unset ? "muted" : undefined}>{first ? <RefLabel refx={first} all={all} /> : "No model"}</span>{kind && <Kind kind={kind} />}</span>
          <span className="sub">
            {privateDictation ? "= Private" : entry && !Array.isArray(entry) ? `= ${TASK_WORD[entry.same]}`
              : rest > 0 ? <>+<span className="num">{rest}</span> {rest > 1 ? "fallbacks" : "fallback"}</>
              : list.length === 1 ? <span className="warn-text">no fallback</span> : null}
          </span>
        </button>
      </td>
    );
  };
  const head = (column: Column) => (
    <ColumnHead ctx={ctx} column={column} col={p!.presets.columns[column]} onApply={apply}
      onNew={() => setPresetDrawer({ column, mode: "new" })} onSaveAs={() => setPresetDrawer({ column, mode: "saveAs" })}
      onEdit={(preset) => setPresetDrawer({ column, mode: "edit", preset })} />
  );
  return (
    <Frame ctx={ctx} tab="tasks" title="Tasks" actions={p && (<div className="row defaults">
      <Switch label="Fallback" hint="The default for new threads. Off: only the first model in each list answers; if it can't, the message waits."
        checked={p.presets.fallback} onChange={(fallback) => run(async () => apply(await patch<Presets>(u(userId, "presets"), { fallback })))} />
      <Switch label="Free models only" hint="Every list skips a model known to cost money, including Claude Console. Unknown billing isn't skipped."
        checked={p.presets.freeOnly} onChange={(freeOnly) => run(async () => apply(await patch<Presets>(u(userId, "presets"), { freeOnly })))} />
    </div>)}>
      <ErrorText error={ctx.models.error || error} />
      {p && (
        <div className="tablewrap tasks">
          <table className="ttable">
            <thead>
              <tr>
                <th>Task</th>
                <th>{head("private")}</th>
                <th>{head("general")}</th>
              </tr>
            </thead>
            <tbody>
              {TASK_ROWS().map((g) => (
                <Fragment key={g.group}>
                  <tr className="tgroup"><td colSpan={3}><span className="eyebrow">{g.group}</span></td></tr>
                  {g.tasks.map(({ task, hint }) => (
                    <tr key={task} data-task={task}>
                      <td className="task"><b title={hint}>{TASK_WORD[task]}</b></td>
                      {cell("private", task)}
                      {cell("general", task)}
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && p && (
        <>
          <TaskDrawer key={`${editing.column}:${editing.task}`} ctx={ctx} p={p} all={all} column={editing.column} task={editing.task} onClose={close} />
          <div className="scrim drawer-scrim" aria-hidden="true" onClick={close} />
        </>
      )}
      {presetDrawer && p && (
        <>
          <PresetDrawer key={`${presetDrawer.mode}:${presetDrawer.column}:${presetDrawer.preset?.id ?? ""}`} ctx={ctx} p={p} all={all}
            column={presetDrawer.column} mode={presetDrawer.mode} preset={presetDrawer.preset} onClose={closePreset} />
          <div className="scrim drawer-scrim" aria-hidden="true" onClick={closePreset} />
        </>
      )}
    </Frame>
  );
}

/** A column head: its name, then the Preset menu that shows and switches its preset. */
function ColumnHead({ ctx, column, col, onNew, onSaveAs, onEdit, onApply }: {
  ctx: MCtx; column: Column; col: ColumnState;
  onNew: () => void; onSaveAs: () => void; onEdit: (p: PresetInfo) => void; onApply: (next: Presets) => void;
}) {
  return (
    <>
      <b title={column === "private" ? "local models only" : "local and cloud, falls back across"}>{column === "private" ? "Private threads" : "General threads"}</b>
      <PresetMenu ctx={ctx} column={column} col={col} onNew={onNew} onSaveAs={onSaveAs} onEdit={onEdit} onApply={onApply} />
    </>
  );
}

/** The column's Preset menu: search, the presets it can use, Save to/Save as while Custom, New preset last (docs/ux.md §6). */
function PresetMenu({ ctx, column, col, onNew, onSaveAs, onEdit, onApply }: {
  ctx: MCtx; column: Column; col: ColumnState;
  onNew: () => void; onSaveAs: () => void; onEdit: (p: PresetInfo) => void; onApply: (next: Presets) => void;
}) {
  const userId = ctx.user.id;
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<{ x: number; y: number }>();
  const [q, setQ] = useState("");
  const [run, busy, error] = useAction();
  const headRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const presets = ctx.models.page?.presets.presets ?? [];
  const current = col.preset?.id;
  const custom = !col.preset;
  const close = useCallback(() => { setOpen(false); setQ(""); buttonRef.current?.focus(); }, []);
  useDismiss(headRef, open, close);
  useEffect(() => {
    if (!open) return;
    const el = menuRef.current;
    if (el) {
      if (innerWidth < 760) {
        el.style.left = "16px";
        el.style.right = "16px";
      } else {
        el.style.left = `${Math.max(8, Math.min(at!.x, innerWidth - el.offsetWidth - 8))}px`;
        el.style.right = "";
      }
      el.style.top = `${Math.max(8, Math.min(at!.y, innerHeight - el.offsetHeight - 8))}px`;
    }
    searchRef.current?.focus();
  }, [open, at]);
  const toggle = () => {
    if (open) { close(); return; }
    const r = buttonRef.current!.getBoundingClientRect();
    setAt({ x: r.left, y: r.bottom + 4 });
    setOpen(true);
  };
  const needle = q.trim().toLowerCase();
  const matches = (x: PresetInfo) => !needle || x.name.toLowerCase().includes(needle);
  const generalList = column === "general" ? presets.filter((x) => x.scope === "general" && matches(x)) : [];
  const privateList = presets.filter((x) => x.scope === "private" && matches(x));
  const shown = column === "general" ? [...generalList, ...privateList] : privateList;
  const pick = (id: string) => run(async () => { onApply(await put<Presets>(u(userId, "columns", column), { preset: id })); close(); });
  const saveTo = () => run(async () => {
    if (!col.fromPreset) return;
    onApply(await post<Presets>(u(userId, "columns", column, "save"), { preset: col.fromPreset.id }));
    close();
  });
  const row = (x: PresetInfo) => (
    <div key={x.id} className="preset-row">
      <button type="button" className="preset-item" data-item data-preset={x.id} data-user={x.builtin ? undefined : "true"}
        aria-pressed={current === x.id} onClick={() => void pick(x.id)}>
        <span className="tick">{current === x.id ? <Icon name="check" /> : null}</span>
        <span className="preset-name">{x.name}</span>
      </button>
      {!x.builtin && (
        <button type="button" className="icon sm" aria-label={`Edit ${x.name}`} title={`Edit ${x.name} (E)`} onClick={() => { onEdit(x); close(); }}>
          <Icon name="edit" />
        </button>
      )}
    </div>
  );
  const onKey = (e: React.KeyboardEvent) => {
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      const items = [...(menuRef.current?.querySelectorAll<HTMLElement>("[data-item]") ?? [])];
      if (!items.length) return;
      const atItem = items.indexOf(document.activeElement as HTMLElement);
      const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
        : atItem < 0 ? (e.key === "ArrowDown" ? 0 : items.length - 1)
        : e.key === "ArrowDown" ? (atItem + 1) % items.length : (atItem - 1 + items.length) % items.length;
      e.preventDefault();
      items[next]!.focus();
      return;
    }
    if (e.key === "e" || e.key === "E") {
      const el = document.activeElement as HTMLElement | null;
      if (el?.dataset.user === "true") {
        const x = presets.find((p) => p.id === el.dataset.preset);
        if (x) { e.preventDefault(); onEdit(x); close(); }
      }
    }
  };
  return (
    <span className="preset-head" ref={headRef}>
      <button type="button" ref={buttonRef} className="preset-button" aria-haspopup="dialog" aria-expanded={open} title={col.preset?.name ?? "Custom"} onClick={toggle}>
        <span className="preset-name">{col.preset?.name ?? "Custom"}</span>
        <Icon name="down" className="preset-chev" />
      </button>
      {open && at && (
        <div ref={menuRef} className="preset-menu" role="dialog" aria-label="Preset" onKeyDown={onKey} style={{ left: at.x, top: at.y }}>
          <input ref={searchRef} type="search" aria-label="Search presets" placeholder="Search presets" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="preset-list">
            {column === "general" && generalList.length > 0 && <div className="eyebrow">General</div>}
            {generalList.map(row)}
            {column === "general" && privateList.length > 0 && <div className="eyebrow">Private</div>}
            {privateList.map(row)}
            {shown.length === 0 && <p className="muted preset-none">Nothing matches</p>}
          </div>
          {custom && col.fromPreset && <button type="button" data-item className="preset-action" disabled={busy} onClick={() => void saveTo()}>Save to {col.fromPreset.name}</button>}
          {custom && <button type="button" data-item className="preset-action" onClick={() => { close(); onSaveAs(); }}>Save as preset…</button>}
          <button type="button" data-item className="preset-action" onClick={() => { close(); onNew(); }}>New preset…</button>
          <ErrorText error={error} />
        </div>
      )}
    </span>
  );
}

/** Edit a task: its own list or Same as another task, saved at once; Add… opens the picker inside the drawer. */
function TaskDrawer({ ctx, p, all, column, task, onClose }: {
  ctx: MCtx; p: ModelsPage; all: Map<string, Copy>; column: Column; task: Task; onClose: () => void;
}) {
  const userId = ctx.user.id;
  const [run, busy, error] = useAction();
  const [picking, setPicking] = useState(false);
  const [q, setQ] = useState("");
  const [target, setTarget] = useState<Task>();
  const ref = useRef<HTMLElement>(null);
  const pickingRef = useRef(picking);
  pickingRef.current = picking;
  useEffect(() => {
    ref.current?.focus();
    // Escape closes the picker first, then the drawer.
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { if (pickingRef.current) setPicking(false); else onClose(); } };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [onClose]);
  const col = p.presets.columns[column];
  const table = columnEntries(col);
  const mixed = columnScope(col) === "general";
  const entry = entryOf(table, task);
  const own = !entry || Array.isArray(entry);
  const tier = tierOf(task);
  const list = tierList(table, task, all);
  const name = TASK_WORD[task];
  const followers = TASK_ORDER.filter((t) => { const e = table[t]; return !!e && !Array.isArray(e) && e.same === task; });
  // Same as: a task of the same kind that doesn't itself follow another. Conversation can't follow a task that follows Conversation.
  // Fast images and Quality images keep lists of their own: each holds only its tier's models.
  const options = tierOf(task) ? [] : TASK_ORDER.filter((t) => t !== task && capability(t) === capability(task) && (
    (!own && entry.same === t) || (table[t] ? Array.isArray(table[t]) : task !== "chat" && capability(t) === "text")));
  const sel = !own ? entry.same : target && options.includes(target) ? target : options[0];
  const save = (change: ColumnTaskChange) => run(async () => {
    const next = await put<Presets>(u(userId, "columns", column, task), change);
    const cur = ctx.models.page;
    if (cur) ctx.models.set({ ...cur, presets: next });
  });
  // A create list saves what it shows, so a model tagged for the other tier, or Fast images' start from Quality images' list, becomes its own list.
  const saveList = (next: ModelRef[]) => save({ models: next });
  const move = (i: number, by: number) => { const next = [...list]; [next[i], next[i + by]] = [next[i + by]!, next[i]!]; void saveList(next); };
  const reorder = useReorder(list.length, list.map(refKey).join(" "), busy, (from, to) => void saveList(moved(list, from, to)));
  const remove = (r: ModelRef) => void saveList(list.filter((x) => refKey(x) !== refKey(r)));
  const add = (r: ModelRef) => { setPicking(false); setQ(""); void saveList([...list, r]); };
  const about = `${column === "private" ? "Private threads" : "General threads"} column · ${col.preset?.name ?? "Custom"}`;
  // Why Same as is off: other tasks follow this one. A fact about the list, so it stays in view (a tooltip doesn't show on a phone).
  const followed = followers.length ? `${andList(followers.map((t) => TASK_WORD[t]))} ${followers.length > 1 ? "use" : "uses"} this list.` : undefined;
  let prevKind: string | undefined;
  return (
    <aside ref={ref} tabIndex={-1} className="drawer task-drawer" aria-label={`Edit ${name}`}>
      <div className="drawer-head">
        <h2 title={about}>{name}</h2>
        <DrawerClose onClose={onClose} />
      </div>
      <div className="drawer-body">
        {options.length > 0 && (
          <div className="follow-block">
            <div className="follow" role="radiogroup" aria-label={`Models for ${name}`}>
              <label><input type="radio" name="follow" checked={own} disabled={busy} onChange={() => void saveList(listOf(table, task))} /> Its own list</label>
              <label><input type="radio" name="follow" checked={!own} disabled={busy || !!followed} aria-describedby={followed ? "follow-why" : undefined} onChange={() => sel && void save({ same: sel })} /> Same as</label>
              <select aria-label="Task to share with" value={sel} disabled={own || busy}
                onChange={(e) => { const t = e.target.value as Task; setTarget(t); if (!own) void save({ same: t }); }}>
                {options.map((t) => <option key={t} value={t}>{TASK_WORD[t]}</option>)}
              </select>
            </div>
            {followed && <p className="cap" id="follow-why">{followed}</p>}
          </div>
        )}
        <ErrorText error={error} />
        {own && (
          <>
            {list.length > 0 && (
              <ol ref={reorder.list} className="olist" data-reordering={reorder.active ? "" : undefined} aria-label={`${name} list`}>
                {list.map((r, i) => {
                  const ms = copiesOf(r, all);
                  const kind = refKind(ms);
                  const cross = mixed && prevKind && kind && kind !== prevKind;
                  prevKind = kind ?? prevKind;
                  return (
                    <Fragment key={refKey(r)}>
                      {cross && <li className="crossline">Falls back to {kind} from here</li>}
                      <li className="oentry" data-ref={refKey(r)} {...reorder.row(i)}>
                        <span className="onum num">{i + 1}</span>
                        <div className="obody">
                          <div className="oname">
                            <span className={`dot ${refUp(p, ms) ? "up" : "away"}`} aria-hidden="true" />
                            {mixed && kind && <Kind kind={kind} />}
                            <span><RefLabel refx={r} all={all} /></span>
                          </div>
                        </div>
                        <div className="octl">
                          <button type="button" className="icon sm" aria-label="Move up" disabled={busy || i === 0} onClick={() => move(i, -1)}><Icon name="up" /></button>
                          <button type="button" className="icon sm" aria-label="Move down" disabled={busy || i === list.length - 1} onClick={() => move(i, 1)}><Icon name="arrow-down" /></button>
                          <button type="button" className="icon sm" aria-label="Remove" disabled={busy || (task === "chat" && list.length === 1)} onClick={() => remove(r)}><Icon name="close" /></button>
                        </div>
                      </li>
                    </Fragment>
                  );
                })}
              </ol>
            )}
            {picking
              ? <Picker p={p} column={column} task={task} tier={tier} name={name} list={list} q={q} setQ={setQ} busy={busy} onAdd={add} onCancel={() => { setPicking(false); setQ(""); }} />
              : <div className="actions"><button type="button" disabled={busy} onClick={() => setPicking(true)}>Add…</button></div>}
          </>
        )}
      </div>
    </aside>
  );
}

/** Add…: suitable models of the column's kinds, by endpoint, with a search. */
function Picker({ p, column, task, tier, name, list, q, setQ, busy, onAdd, onCancel }: {
  p: ModelsPage; column: Column; task: Task; tier?: Tier; name: string; list: ModelRef[]; q: string; setQ: (q: string) => void;
  busy: boolean; onAdd: (r: ModelRef) => void; onCancel: () => void;
}) {
  const kindOk = (k: "local" | "cloud") => column === "general" || k === "local";
  const taken = new Set(list.map(refKey));
  const fit = (m: OfferingInfo) => suits(task, m) && (!tier || forTier(m, tier));
  const needle = q.trim().toLowerCase();
  const eps = p.endpoints.filter((ep) => kindOk(ep.kind)).map((ep) => ({
    ep,
    models: ep.models.filter((m) => !m.disabled && fit(m) && !taken.has(m.id) && (!needle || `${modelName(m)} ${m.modelId} ${ep.name}`.toLowerCase().includes(needle))),
  })).filter((x) => x.models.length);
  const count = eps.reduce((n, x) => n + x.models.length, 0);
  return (
    <section className="pick" aria-label={`Add to ${name}`}>
      <div className="section-head"><h3>Add to {name}</h3><button type="button" className="sm" onClick={onCancel}>Cancel</button></div>
      <input type="search" aria-label="Search models" autoFocus placeholder={`Search ${count} models`} value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="list picklist">
        {eps.length ? eps.map(({ ep, models }) => (
          <Fragment key={ep.id}>
            <div className="group-head eyebrow">{ep.name} · {ep.kind}</div>
            {models.map((m) => (
              <div key={m.id} className="pick-row" data-offering={m.id}>
                <div className="main-col">
                  <span className="name"><ModelLabel model={m} endpoint={ep.name} /></span>
                  <span className="meta muted">
                    {[
                      m.contextWindow ? <><span className="num">{contextWord(m.contextWindow)}</span> context</> : null,
                      m.tools ? "tools" : null, m.vision ? "vision" : null, m.reasoning?.length ? "thinking" : null,
                      m.price ? <Price m={m} /> : null, m.retiresAt ? <Retires m={m} /> : null,
                      m.speak?.voices.length ? <><span className="num">{m.speak.voices.length}</span> {m.speak.voices.length === 1 ? "voice" : "voices"}</> : null,
                    ].filter(Boolean).map((x, i) => <Fragment key={i}>{i > 0 && " · "}{x}</Fragment>)}
                  </span>
                </div>
                <button type="button" className="sm" disabled={busy} onClick={() => onAdd({ offeringId: m.id })}>Add</button>
              </div>
            ))}
          </Fragment>
        )) : <p className="empty">No models match.</p>}
      </div>
    </section>
  );
}

/** New preset, Save as preset, or a preset's Edit: Name, then (creating) the column's table it will copy, then Save; Edit adds Delete preset…. */
function PresetDrawer({ ctx, p, all, column, mode, preset, onClose }: {
  ctx: MCtx; p: ModelsPage; all: Map<string, Copy>; column: Column; mode: "new" | "saveAs" | "edit"; preset?: PresetInfo; onClose: () => void;
}) {
  const userId = ctx.user.id;
  const [name, setName] = useState(preset?.name ?? "");
  const [deleting, setDeleting] = useState(false);
  const [run, busy, error] = useAction();
  const ref = useRef<HTMLElement>(null);
  const col = p.presets.columns[column];
  const table = columnEntries(col);
  const trimmed = name.trim();
  const taken = p.presets.presets.some((x) => x.id !== preset?.id && x.name.toLowerCase() === trimmed.toLowerCase());
  const reserved = trimmed.toLowerCase() === "custom";
  const invalid = trimmed.length < 1 || trimmed.length > 40 || taken || reserved;
  useEffect(() => {
    ref.current?.querySelector("input")?.focus();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [onClose]);
  const apply = (next: Presets) => { const cur = ctx.models.page; if (cur) ctx.models.set({ ...cur, presets: next }); };
  const save = () => run(async () => {
    apply(mode === "edit"
      ? await patch<Presets>(u(userId, "presets", preset!.id), { name: trimmed })
      : mode === "new"
        ? await post<Presets>(u(userId, "presets"), { name: trimmed, column })
        : await post<Presets>(u(userId, "columns", column, "save"), { name: trimmed }));
    onClose();
  });
  const remove = () => run(async () => {
    apply(await del<Presets>(u(userId, "presets", preset!.id)));
    onClose();
  });
  const title = mode === "edit" ? preset!.name : mode === "new" ? "New preset" : "Save as preset";
  const scope = mode === "edit" ? preset!.scope : column;
  const fact = scope === "private" ? "Private preset · local models only" : "General preset · local and cloud";
  return (
    <aside ref={ref} tabIndex={-1} className="drawer" aria-label={title}>
      <div className="drawer-head">
        <div>
          <h2>{title}</h2>
          <p className="cap">{fact}</p>
        </div>
        <DrawerClose onClose={onClose} />
      </div>
      <DrawerForm onSubmit={() => { if (!invalid) void save(); }} actions={<>
        {mode === "edit" && <button type="button" className="danger" disabled={busy} onClick={() => setDeleting(true)}>Delete preset…</button>}
        <button type="submit" className="primary" disabled={busy || invalid}>Save</button>
      </>}>
        <label className="field"><span>Name</span>
          <input value={name} maxLength={40} disabled={busy} onChange={(e) => setName(e.target.value)} />
        </label>
        {taken && <p className="error" role="alert">A preset called {trimmed} already exists.</p>}
        {reserved && <p className="error" role="alert">A preset can't be called Custom.</p>}
        {mode !== "edit" && <PresetSummary entries={table} all={all} />}
        <ErrorText error={error} />
      </DrawerForm>
      {deleting && (
        <ConfirmDialog title={`Delete ${preset!.name}?`}
          sentence="Each column that followed it becomes Custom with the same lists, and each thread that chose it uses its column again."
          confirm="Delete" danger onCancel={() => setDeleting(false)} onConfirm={() => { setDeleting(false); void remove(); }} />
      )}
    </aside>
  );
}

/** A read-only summary of the column's table a new preset will copy: task, first model, "+N fallbacks". */
function PresetSummary({ entries, all }: { entries: Table; all: Map<string, Copy> }) {
  const rows = TASK_ORDER.flatMap((task) => {
    const list = listOf(entries, task);
    if (!list.length) return [];
    return [{ task, node: <RefLabel refx={list[0]!} all={all} />, extra: list.length > 1 ? `+${list.length - 1} ${list.length > 2 ? "fallbacks" : "fallback"}` : "" }];
  });
  return (
    <ul className="preset-summary" aria-label="This column's table">
      {rows.map((r) => (
        <li key={r.task}><b>{TASK_WORD[r.task]}</b><span className="muted">{r.node}{r.extra && <> · <span className="num">{r.extra}</span></>}</span></li>
      ))}
    </ul>
  );
}

/* ---- Hosts and endpoints ---- */

function Hosts({ ctx }: { ctx: MCtx }) {
  const p = ctx.models.page;
  const eps = p?.endpoints ?? [];
  const hosts = eps.filter((e) => e.api === "host"), plain = eps.filter((e) => e.api !== "host");
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Endpoint>();
  const [editingHost, setEditingHost] = useState<Endpoint>();
  const [engines, setEngines] = useState<Endpoint>();
  const [signIn, setSignIn] = useState(false);
  const [voice, setVoice] = useState<OfferingInfo>();
  const close = useCallback(() => { setAdding(false); setEditing(undefined); setEditingHost(undefined); setEngines(undefined); setSignIn(false); }, []);
  const closeVoice = useCallback(() => setVoice(undefined), []);
  const [run, , error] = useAction();
  // The drawer stays open while the host restarts and doesn't answer: what it last said.
  const answered = engines && p && hostOf(p, engines.id);
  const last = useRef<HostStatus>(undefined);
  if (!engines) last.current = undefined; else if (answered && "status" in answered) last.current = answered.status;
  const enginesOn = last.current;
  const facts = p && <>{plural(hosts.length, "paired host", "paired hosts")} · {plural(plain.length, "plain endpoint", "plain endpoints")}</>;
  const actions = <>
    {p && <Switch label="Read model lists daily" hint={`Reads the model list of ${ctx.user.admin ? "every endpoint, shared ones included" : "each own endpoint"} once a day, so new models appear and dropped ones go to Clean up. No model is called.`}
      checked={p.presets.readDaily} onChange={(readDaily) => run(async () => { const next = await patch<Presets>(u(ctx.user.id, "presets"), { readDaily }); const cur = ctx.models.page; if (cur) ctx.models.set({ ...cur, presets: next }); })} />}
    <button type="button" onClick={() => setAdding(true)}>Add endpoint</button>
    <button type="button" className="primary" onClick={() => go({ page: "models", userId: ctx.user.id, tab: "hosts", add: "host" })}>Add model host</button>
  </>;
  return (
    <Frame ctx={ctx} tab="hosts" title="Hosts and endpoints" facts={facts} actions={actions}>
      <ErrorText error={ctx.models.error || error} />
      {p && hosts.length > 0 && (
        <section className="section" aria-labelledby="h-model-hosts">
          <div className="section-head">
            <h2 id="h-model-hosts">Model hosts</h2>
            <span className="cap legend"><span><i className="seg-pinned" />Pinned</span><span><i className="seg-loaded" />Loaded on demand</span><span><i className="seg-vllm" />vLLM share</span>{hosts.some((ep) => ramOf(hostOf(p, ep.id))) && <span><i className="seg-ram" />In system RAM</span>}</span>
          </div>
          {hosts.map((ep) => <HostCard key={ep.id} ctx={ctx} ep={ep} host={hostOf(p, ep.id)} others={eps} onVoice={setVoice} onEdit={() => setEditingHost(ep)} onEngines={() => setEngines(ep)} />)}
        </section>
      )}
      {p && (
        <section className="section" aria-labelledby="h-plain-endpoints">
          <div className="section-head"><h2 id="h-plain-endpoints">Plain endpoints</h2></div>
          {plain.length ? (
            <ul className="list">
              {plain.map((ep) => <EndpointRow key={ep.id} ctx={ctx} ep={ep} others={eps} onEdit={(again) => { setEditing(ep); setSignIn(!!again); }} onVoice={setVoice} />)}
            </ul>
          ) : <p className="empty">No endpoints yet.</p>}
        </section>
      )}
      {editingHost && p && (
        <>
          <HostDrawer key={editingHost.id} ctx={ctx} ep={editingHost} host={hostOf(p, editingHost.id)} onClose={close} />
          <div className="scrim drawer-scrim" aria-hidden="true" onClick={close} />
        </>
      )}
      {engines && enginesOn?.engineChoice && (
        <>
          <EnginesDrawer key={engines.id} ctx={ctx} endpointId={engines.id} name={engines.name} status={enginesOn} onClose={close} />
          <div className="scrim drawer-scrim" aria-hidden="true" onClick={close} />
        </>
      )}
      {(adding || editing) && (
        <>
          <EndpointDrawer key={editing?.id ?? "new"} ctx={ctx} ep={editing} signIn={signIn} onClose={close} />
          <div className="scrim drawer-scrim" aria-hidden="true" onClick={close} />
        </>
      )}
      {voice && <VoiceDrawer userId={ctx.user.id} model={voice} onClose={closeVoice} />}
      {voice && <div className="scrim drawer-scrim" aria-hidden="true" onClick={closeVoice} />}
    </Frame>
  );
}

/**
 * An endpoint's models, under an All checkbox for the ones shown, each by its ID (a recipe by its name) after its Enabled checkbox; a speaking model has its Settings, and a
 * missing or gone one Remove. A model switched off is muted here and seen nowhere else.
 */
function ModelList({ ctx, ep, onVoice }: { ctx: MCtx; ep: EndpointInfo; onVoice: (m: OfferingInfo) => void }) {
  const [run, busy, error] = useAction();
  const [removing, setRemoving] = useState<OfferingInfo>();
  const [q, setQ] = useState("");
  if (!ep.models.length) return <p className="muted small wide">No models yet.</p>;
  const enable = (m: OfferingInfo, on: boolean) => void run(async () => { await patch(u(ctx.user.id, "endpoints", ep.id, "models"), { disabled: !on, offeringIds: [m.id] }); ctx.models.reload(); });
  const needle = q.trim().toLowerCase();
  const shown = needle ? ep.models.filter((m) => `${modelName(m)} ${m.modelId}`.toLowerCase().includes(needle)) : ep.models;
  const on = shown.filter((m) => !m.disabled).length;
  // All acts on the models shown, so a search narrows it to the matches; without one it switches the whole endpoint.
  const all = (to: boolean) => void run(async () => {
    const offeringIds = needle ? shown.filter((m) => !m.disabled !== to).map((m) => m.id) : undefined;
    await patch(u(ctx.user.id, "endpoints", ep.id, "models"), { disabled: !to, offeringIds });
    ctx.models.reload();
  });
  return (
    <>
      {ep.models.length > SEARCHABLE_MODELS && <input className="wide" type="search" aria-label={`Search ${ep.name} models`} placeholder={`Search ${ep.models.length} models`} value={q} onChange={(e) => setQ(e.target.value)} />}
      {canEdit(ctx, ep) && shown.length > 1 && (
        <div className="model-all wide">
          <label>
            <input type="checkbox" aria-label={needle ? `All matches: ${ep.name}` : `All: ${ep.name}`} checked={on === shown.length} disabled={busy}
              ref={(el) => { if (el) el.indeterminate = on > 0 && on < shown.length; }} onChange={() => all(on < shown.length)} />
            {needle ? "All matches" : "All"}
          </label>
          <span className="muted"><span className="mono">{on}</span> of <span className="mono">{shown.length}</span> enabled</span>
        </div>
      )}
      <ul className="model-list wide" aria-label={`${ep.name} models`}>
        {!shown.length && <li className="muted">No models match.</li>}
        {shown.map((m) => (
          <li key={m.id} data-offering={m.id} className={m.disabled ? "off" : undefined}>
            {canEdit(ctx, ep)
              ? <input type="checkbox" aria-label={`Enabled: ${modelName(m)}`} checked={!m.disabled} disabled={busy} onChange={(e) => enable(m, e.target.checked)} />
              : m.disabled && <span className="pill">off</span>}
            <ModelLabel model={m} endpoint={ep.name} />
            {m.status !== "listed" && <span className="pill warn">{m.status}</span>}
            {m.transcribe && ep.api !== "host" && <span className="pill info" title="Usable for Dictation.">dictation</span>}
            {m.speak?.voices.length ? <button type="button" className="link sm" aria-label={`${modelName(m)} settings`} onClick={() => onVoice(m)}>Settings</button> : null}
            {m.status !== "listed" && canEdit(ctx, ep) && <button type="button" className="link sm" aria-label={`Remove ${modelName(m)}`} disabled={busy} onClick={() => setRemoving(m)}>Remove</button>}
          </li>
        ))}
      </ul>
      <ErrorText error={error} />
      {removing && (
        <ConfirmDialog title={`Remove ${modelName(removing)}?`} sentence="Every list that names it drops it."
          confirm="Remove" danger onCancel={() => setRemoving(undefined)}
          onConfirm={() => { const m = removing; setRemoving(undefined); void run(async () => { await del(u(ctx.user.id, "offerings", m.id)); ctx.models.reload(); }); }} />
      )}
    </>
  );
}

/** An endpoint's model list gets a search box above this many models. */
const SEARCHABLE_MODELS = 12;

/** The ⋯ menu's actions on any endpoint, and the fields and dialogs they open. */
const PLAN_NAMES = { chatgpt: "ChatGPT", codex: "Codex", grok: "Grok", claude: "Claude" } as const;
type PlanKind = keyof typeof PLAN_NAMES;
const planOf = (api: string): PlanKind | undefined => api in PLAN_NAMES ? api as PlanKind : undefined;
/** Where OpenAI sends the browser after approving, which the person pastes back. */
const REDIRECTS: Partial<Record<PlanKind, string>> = { chatgpt: "http://127.0.0.1:1455/auth/callback", codex: "http://localhost:1455/auth/callback" };

function useEndpointActions(ctx: MCtx, ep: Endpoint, others: Endpoint[], onSignIn?: () => void) {
  const userId = ctx.user.id;
  const path = u(userId, "endpoints", ep.id);
  const [run, busy, error] = useAction();
  const [model, setModel] = useState<string>();
  const [dictates, setDictates] = useState(false);
  const [into, setInto] = useState<string>();
  const [asking, setAsking] = useState<"reset" | "merge" | "remove" | "missing" | "signOut">();
  const done = () => ctx.models.reload();
  // Merging folds an endpoint into another of the same kind and place.
  // Models the endpoint no longer lists, missing or gone, which Remove missing models drops in one go.
  const missing = ep.models.filter((m) => m.status !== "listed");
  const targets = others.filter((o) => o.id !== ep.id && o.kind === ep.kind && o.shared === ep.shared && o.api === ep.api);
  const items = [
    // A limit the plan didn't really reach holds every thread on it until the reset: clearing it lets them carry on now.
    ...(planOf(ep.api) && limited(ep) ? [{ label: "Clear limit", onPick: () => void run(async () => { await post(`${path}/clear-limit`); done(); }) }] : []),
    // A signed-in plan signs out here; signed out, Sign in again takes its place.
    ...(planOf(ep.api) && !ep.signedOut ? [{ label: "Sign out", onPick: () => setAsking("signOut") }] : []),
    ...(planOf(ep.api) && ep.signedOut && onSignIn ? [{ label: "Sign in again", onPick: onSignIn }] : []),
    { label: "Read its models", onPick: () => void run(async () => { await post(`${path}/discover`); done(); }) },
    { label: "Add a model by hand", onPick: () => { setModel(""); setDictates(false); } },
    ...(missing.length ? [{ label: "Remove missing models…", onPick: () => setAsking("missing") }] : []),
    { label: "Reset IDs…", onPick: () => setAsking("reset") },
    ...(targets.length ? [{ label: ep.api === "host" ? "Merge duplicate host…" : "Merge duplicate…", onPick: () => setInto(targets[0]!.id) }] : []),
    { label: "Remove", danger: true, onPick: () => setAsking("remove") },
  ];
  const target = targets.find((t) => t.id === into);
  const forms = <>
    {model !== undefined && (
      <form className="inline wide" onSubmit={(e) => { e.preventDefault(); void run(async () => { await post(`${path}/models`, { modelId: model.trim(), ...(dictates ? { transcribe: true } : {}) }); setModel(undefined); done(); }); }}>
        <label className="field grow"><span>Model ID</span><input className="mono" autoFocus value={model} onChange={(e) => setModel(e.target.value)} /></label>
        {/* A host reports its own dictation models and a plan has none; a plain endpoint's are known by name or ticked here. */}
        {ep.api !== "host" && !planOf(ep.api) && (
          <label className="check" title="Turns speech into text at /v1/audio/transcriptions."><input type="checkbox" checked={dictates} onChange={(e) => setDictates(e.target.checked)} /> Dictation</label>
        )}
        <button className="sm" disabled={busy || !model.trim()}>Add</button>
        <button type="button" className="sm" onClick={() => setModel(undefined)}>Cancel</button>
      </form>
    )}
    {into !== undefined && (
      <form className="inline wide" onSubmit={(e) => { e.preventDefault(); setAsking("merge"); }}>
        <label className="field grow"><span>Merge into</span>
          <select value={into} onChange={(e) => setInto(e.target.value)}>{targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
        </label>
        <button className="sm" disabled={busy || !target}>Merge</button>
        <button type="button" className="sm" onClick={() => setInto(undefined)}>Cancel</button>
      </form>
    )}
    {asking === "signOut" && (
      <div className="confirm" role="group" aria-label={`Sign out of ${ep.name}`}>
        <p>Sign out of {ep.name}? Its models stop answering until the next sign-in.</p>
        <div className="row">
          <button type="button" className="sm danger" disabled={busy} onClick={() => void run(async () => { await post(`${path}/sign-out`); setAsking(undefined); done(); })}>Sign out</button>
          <button type="button" className="sm" autoFocus onClick={() => setAsking(undefined)}>Cancel</button>
        </div>
      </div>
    )}
    <ErrorText error={error} />
    {asking === "reset" && (
      <ConfirmDialog title={`Reset IDs of ${ep.name}?`} sentence="Its models get new IDs. Own lists follow at once; other users' at their next unlock."
        confirm="Reset IDs" onCancel={() => setAsking(undefined)}
        onConfirm={() => { setAsking(undefined); void run(async () => { await post(`${path}/reset-ids`); done(); }); }} />
    )}
    {asking === "merge" && target && (
      <ConfirmDialog title={`Merge ${ep.name} into ${target.name}?`} sentence={`${ep.name} goes, and lists that name its models name ${target.name}'s instead.`}
        confirm="Merge" onCancel={() => setAsking(undefined)}
        onConfirm={() => { setAsking(undefined); const to = target.id; void run(async () => { await post(`${path}/merge`, { into: to }); setInto(undefined); done(); }); }} />
    )}
    {asking === "missing" && (
      <ConfirmDialog title={missing.length === 1 ? `Remove ${modelName(missing[0]!)}?` : `Remove ${missing.length} missing models?`}
        sentence={`${ep.name} no longer lists ${missing.length === 1 ? "it" : "them"}. Every list that names ${missing.length === 1 ? "it" : "them"} drops ${missing.length === 1 ? "it" : "them"}.`}
        confirm="Remove" danger onCancel={() => setAsking(undefined)}
        onConfirm={() => { setAsking(undefined); const ids = missing.map((m) => m.id); void run(async () => { try { for (const id of ids) await del(u(userId, "offerings", id)); } finally { done(); } }); }} />
    )}
    {asking === "remove" && (
      <ConfirmDialog title={`Remove ${ep.name}?`} sentence={ep.api === "host"
        ? "Its models leave every list that names them, and this server unpairs from the host unless another user still uses it."
        : ep.api === "claude" ? "Its models leave every list that names them, and Claude Code on this server is signed out."
        : planOf(ep.api) ? `Its models leave every list that names them. The connection stays in the ${planOf(ep.api) === "codex" ? "ChatGPT" : PLAN_NAMES[planOf(ep.api)!]} account until disconnected there.`
        : "Its models leave every list that names them, so threads that used them fall back to the next model."}
        confirm="Remove" danger onCancel={() => setAsking(undefined)}
        onConfirm={() => { setAsking(undefined); void run(async () => {
          const removed = await del<RemovedEndpoint>(path);
          // The card goes with the endpoint, so the shell says it.
          if (removed.stillPaired) ctx.toast(`Removed ${ep.name}, but this server is still paired. Revoke it on the host's dashboard.`, { stay: true });
          done();
        }); }} />
    )}
  </>;
  return { items, forms };
}

/**
 * A paired model host: its name, state and "update available"; Pause or Resume (Pair again… once it has revoked this
 * server), Edit and ⋯; one facts line (address, version, models folder, free space, who can use it, its models,
 * Dashboard); a failed update or move; each GPU.
 */
function HostCard({ ctx, ep, host, others, onVoice, onEdit, onEngines }: { ctx: MCtx; ep: Endpoint; host?: Host; others: Endpoint[]; onVoice: (m: OfferingInfo) => void; onEdit: () => void; onEngines: () => void }) {
  const userId = ctx.user.id;
  const editable = canEdit(ctx, ep);
  const [open, setOpen] = useState(false);
  const [run, , error] = useAction();
  const actions = useEndpointActions(ctx, ep, others);
  const status = host && "status" in host ? host.status : undefined;
  const revoked = unpaired(host);
  const id = `h-host-${ep.id}`;
  const pairAgain = () => go({ page: "models", userId, tab: "hosts", add: "host", host: ep.id });
  const can = updateOffer(ctx.models.page, status);
  const offer = "release" in can ? can.release : undefined;
  const [confirming, setConfirming] = useState(false);
  const update = () => run(async () => {
    const next = await post<HostStatus>(u(userId, "hosts", ep.id, "update"));
    const p = ctx.models.page;
    if (p) ctx.models.set({ ...p, hosts: p.hosts.map((h) => (h.endpointId === ep.id ? { endpointId: ep.id, status: next } : h)) });
  });
  const updateItem = { label: "Update…", onPick: () => setConfirming(true), ...("why" in can ? { disabled: true, title: can.why } : {}) };
  const menu = revoked ? actions.items : [updateItem, actions.items[0]!, { label: SHARED_UI.pairing.pairAgain, onPick: pairAgain }, ...actions.items.slice(1)];
  const failed = status?.update?.state === "failed" ? status.update : undefined;
  const addresses = ep.addresses ?? [];
  const why = status?.update && !status.update.available ? status.update.reason : undefined;
  return (
    <article className="card host" data-endpoint={ep.id} aria-labelledby={id}>
      <div className="host-top">
        <h3 id={id} title={`ID ${ep.id}`}>{ep.name}</h3><StateWord ep={ep} host={host} />
        {editable && offer && <span className="pill info" title={`Server on ${releaseName(offer.tag)}; host on ${status!.version}`}>update available</span>}
        <span className="spacer" />
        {editable && (
          <div className="actions">
            {revoked
              ? <button type="button" className="sm" onClick={pairAgain}>{SHARED_UI.pairing.pairAgain}</button>
              : <PauseButton ctx={ctx} ep={ep} host={host} />}
            <button type="button" className="sm" onClick={onEdit}>Edit</button>
            <RowMenu label={`Actions for ${ep.name}`} items={menu} />
          </div>
        )}
      </div>
      <div className="host-facts">
        {addresses.length > 0 && <><code title={addresses.join("\n")}>{addresses[0]}</code>
          {addresses.length > 1 && <span title={addresses.slice(1).join("\n")}>+<span className="num">{addresses.length - 1}</span></span>}</>}
        {status && <><span className="sep">·</span><span title={why}>version</span><code>{status.version}</code>{why && <span className="sr-only">. {why}</span>}</>}
        {editable && status && <FolderFacts status={status} />}
        {status?.apiAccess && <><span className="sep">·</span><span title="Other programs use this model through the host's own API access, with a key. Set on the host's dashboard.">API access</span><code title={status.apiAccess.model}>{ep.models.find((m) => m.modelId === status.apiAccess!.model)?.displayName ?? shortModel(status.apiAccess.model)}</code></>}
        <span className="sep">·</span><span>{ep.shared ? "shared" : "only you"}</span>
        <span className="sep">·</span><button type="button" className="link sm" aria-expanded={open} onClick={() => setOpen(!open)}>{plural(ep.models.length, "model", "models")}</button>
        {editable && status?.engineChoice && <><span className="sep">·</span><button type="button" className="link sm" aria-haspopup="dialog" onClick={onEngines}>{plural(status.engineChoice.engines.filter((e) => e.installed).length, "engine", "engines")}</button></>}
        {editable && <><span className="sep">·</span><DashboardButton ctx={ctx} ep={ep} /></>}
      </div>
      <ErrorText error={error} />
      {editable && status && foldersOf(status).filter((f) => f.unmounted).map((f) => (
        <p key={f.name} className="warn-text" role="note">Models folder <code>{f.name}</code> not mounted at <code>{f.path}</code>. Mount the drive, then restart the host.</p>
      ))}
      {editable && status && <EngineNote status={status} />}
      {failed && !failed.engines && (failed.models
        ? <p className="warn-text" role="note">Folder change failed: {folderFailure(failed.error)}.</p>
        : <p className="warn-text" role="note">The update to {failed.tag?.startsWith("update/") ? <code>{failed.tag}</code> : "the latest merge"} failed: {updateFailure(failed.error)}.</p>)}
      {actions.forms}
      {confirming && offer && (offer.tag
        ? <ConfirmDialog title={`Update ${ep.name}?`}
          sentence={`It goes to ${offer.tag}, the release this server runs. It pauses once running jobs finish (up to 10 minutes), installs the release and restarts. If it doesn't come back within 5 minutes, it goes back to ${status!.version}.`}
          confirm="Update" onCancel={() => setConfirming(false)} onConfirm={() => { setConfirming(false); void update(); }} />
        : <ConfirmDialog title={`Update ${ep.name} to the latest merge?`} commit={offer.commit.slice(0, 12)}
          sentence={`Not tagged as a release yet, so less tested. It pauses once running jobs finish (up to 10 minutes), installs it and restarts. If it doesn't come back within 5 minutes, it goes back to ${status!.version}.`}
          confirm="Update" onCancel={() => setConfirming(false)} onConfirm={() => { setConfirming(false); void update(); }} />
      )}
      {status?.gpus.map((g) => <GpuBlock key={g.index} g={g} />)}
      {status && <CpuBlock status={status} />}
      {status && <RamBlock status={status} onEdit={editable ? onEdit : undefined} />}
      {open && <ModelList ctx={ctx} ep={ep} onVoice={onVoice} />}
    </article>
  );
}

const RAM_TIP = "Memory a llama.cpp model may keep in system RAM when it doesn't fit the GPUs. It runs slower. Empty is off. vLLM and image models don't use it.";

/** One row of the models folder list in a host's Edit: the main folder's has no name of its own. */
type FolderRow = { key: number; name: string; path: string; was?: HostModelsFolder };
/** An extra folder's name, as the host takes it (host/src/folders.ts). */
const FOLDER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** What is wrong with a folder list, or nothing. */
function folderProblem(rows: FolderRow[]): string | undefined {
  const seen = new Set<string>(["main"]);
  if (rows.some((r) => !r.path.trim().startsWith("/"))) return "Each path starts with /.";
  for (const r of rows.slice(1)) {
    const name = r.name.trim();
    if (!FOLDER_NAME.test(name)) return name ? `${name} isn't a folder name: 1 to 32 of a-z, 0-9, - and _.` : "Each extra folder needs a name.";
    if (seen.has(name)) return name === "main" ? "main is the main folder's name." : `Two folders are named ${name}.`;
    seen.add(name);
  }
  return undefined;
}

/** The confirm dialog's sentence for a folder change: what is added, removed, renamed or moved, with names in mono. */
function folderChanges(rows: FolderRow[], before: HostModelsFolder[]): ReactNode {
  const parts: ReactNode[] = [];
  const mono = (t: string) => <code key={t}>{t}</code>;
  const list = (items: string[]) => items.map((t, i) => <Fragment key={t}>{i > 0 && (i === items.length - 1 ? " and " : ", ")}{mono(t)}</Fragment>);
  const [main, ...extra] = rows;
  if (main!.path.trim() !== before[0]!.path) parts.push(<>move the main folder to {mono(main!.path.trim())}</>);
  const added = extra.filter((r) => !r.was).map((r) => r.name.trim());
  const kept = extra.filter((r) => r.was);
  const removed = before.slice(1).filter((f) => !kept.some((r) => r.was === f)).map((f) => f.name);
  if (added.length) parts.push(<>add {list(added)}</>);
  if (removed.length) parts.push(<>remove {list(removed)}</>);
  for (const r of kept) {
    if (r.name.trim() !== r.was!.name) parts.push(<>rename {mono(r.was!.name)} to {mono(r.name.trim())}</>);
    if (r.path.trim() !== r.was!.path) parts.push(<>point {mono(r.name.trim())} at {mono(r.path.trim())}</>);
  }
  const leave = removed.length > 0 || main!.path.trim() !== before[0]!.path || kept.some((r) => r.path.trim() !== r.was!.path);
  return (
    <>This will {parts.map((p, i) => <Fragment key={i}>{i > 0 && (i === parts.length - 1 ? " and " : ", ")}{p}</Fragment>)}.
      {leave && " Models stored only in removed folders disappear from lists."} The host will pause once running jobs finish, then restart. No files will move.</>
  );
}

/** Edit on a host card: its name, addresses, models folders and system RAM allowance, with one Save. A folder change is asked about first, since the host restarts on it. */
function HostDrawer({ ctx, ep, host, onClose }: { ctx: MCtx; ep: Endpoint; host?: Host; onClose: () => void }) {
  const userId = ctx.user.id;
  const status = host && "status" in host ? host.status : undefined;
  const [name, setName] = useState(ep.name);
  const [addresses, setAddresses] = useState((ep.addresses ?? []).join("\n"));
  // The folders as the host first gave them, which may be after the drawer opened (it was off): what a change is measured against.
  const [before, setBefore] = useState<HostModelsFolder[]>();
  const [rows, setRows] = useState<FolderRow[]>([]);
  const [nextKey, setNextKey] = useState(0);
  if (status && !before) {
    const now = foldersOf(status);
    setBefore(now);
    setRows(now.map((f, key) => ({ key, name: f.name, path: f.path, was: f })));
    setNextKey(now.length);
  }
  // A host from before several folders takes only a new main folder.
  const several = !!status?.modelsFolders;
  const ram = status?.systemRam;
  // Undefined until typed in, so Save sends an allowance only when it was changed here.
  const [typedRam, setAllowance] = useState<string>();
  const allowance = typedRam ?? (ram?.allowance ? String(Math.round(ram.allowance / GB)) : "");
  const [asking, setAsking] = useState(false);
  const [run, busy, error] = useAction();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const opener = document.activeElement;
    ref.current?.querySelector("input")?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && !asking && onClose();
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [onClose, asking]);
  const list = addresses.split(/[\s,]+/).filter(Boolean);
  const renamed = name.trim() !== ep.name;
  const readdressed = list.join(" ") !== (ep.addresses ?? []).join(" ");
  const changesFolder = !!status?.update?.available && !hostUpdating(status) && status.modelsFoldersSetBy !== "nixos";
  const listed = (r: FolderRow[]) => r.map((x, i) => `${i ? x.name.trim() : ""}=${x.path.trim()}`).join(":");
  const moved = !!before && changesFolder && listed(rows) !== listed(before.map((f, key) => ({ key, name: f.name, path: f.path })));
  const problem = moved ? folderProblem(rows) : undefined;
  const setRow = (key: number, change: Partial<FolderRow>) => setRows(rows.map((r) => (r.key === key ? { ...r, ...change } : r)));
  const most = ram ? Math.floor(ram.most / GB) : 0;
  const wanted = allowance.trim() ? Math.min(most, Math.max(0, Math.round(Number(allowance)))) * GB : 0;
  const reallowed = typedRam !== undefined && !!ram && Number.isFinite(wanted) && wanted !== ram.allowance;
  const ready = !!name.trim() && list.length > 0 && !problem && (renamed || readdressed || moved || reallowed);
  const save = () => run(async () => {
    if (renamed) await patch(u(userId, "endpoints", ep.id), { name: name.trim() } satisfies EndpointChange);
    if (readdressed) await put(u(userId, "hosts", ep.id, "addresses"), { addresses: list });
    if (reallowed) {
      const systemRam = await post<NonNullable<HostStatus["systemRam"]>>(u(userId, "hosts", ep.id, "manage"), { method: "PUT", path: "/host/v1/memory", body: { systemRam: wanted } });
      const p = ctx.models.page;
      if (p) ctx.models.set({ ...p, hosts: p.hosts.map((h) => (h.endpointId === ep.id && "status" in h ? { endpointId: ep.id, status: { ...h.status, systemRam } } : h)) });
    }
    if (moved) {
      const [main, ...extra] = rows;
      const next = await post<HostStatus>(u(userId, "hosts", ep.id, "models-folder"), several ? { path: main!.path.trim(), extra: extra.map((r) => ({ name: r.name.trim(), path: r.path.trim() })) } : { path: main!.path.trim() });
      const p = ctx.models.page;
      if (p) ctx.models.set({ ...p, hosts: p.hosts.map((h) => (h.endpointId === ep.id ? { endpointId: ep.id, status: next } : h)) });
    }
    if (renamed || readdressed) ctx.models.reload();
    onClose();
  });
  return (
    <aside ref={ref} tabIndex={-1} className="drawer" aria-label={`Edit ${ep.name}`}>
      <div className="drawer-head">
        <div>
          <h2>{ep.name}</h2>
          <p className="cap">ID <span className="mono">{ep.id}</span>{ep.fingerprint && <> · <span className="mono">{ep.fingerprint}</span></>}</p>
        </div>
        <DrawerClose onClose={onClose} />
      </div>
      <DrawerForm onSubmit={() => { if (!ready) return; if (moved) setAsking(true); else void save(); }}
        actions={<button type="submit" className="primary" disabled={busy || !ready}>Save</button>}>
        <fieldset className="group" disabled={busy}>
          <label className="field"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label className="field"><span>Addresses</span><textarea className="mono" rows={3} autoCapitalize="none" spellCheck={false} value={addresses} onChange={(e) => setAddresses(e.target.value)} /></label>
          {status && !several && (
            <label className="field"><span title={folderHow(status)}>Models folder</span>
              <input className="mono" autoCapitalize="none" spellCheck={false} disabled={!changesFolder} value={rows[0]?.path ?? ""} onChange={(e) => setRow(0, { path: e.target.value })} />
              {!changesFolder && <span className="muted">{folderLocked(status)}</span>}
            </label>
          )}
          {status && several && (
            <div className="field" role="group" aria-labelledby={`${ep.id}-folders`}>
              <span id={`${ep.id}-folders`} title={folderHow(status)}>Models folders</span>
              <div className="folders">
                {rows.map((r, i) => (
                  <div key={r.key} className="folder-row">
                    {i === 0
                      ? <span className="folder-main">Main</span>
                      : <input className="mono" aria-label={`Name of ${r.name || "new folder"}`} placeholder="Name" autoCapitalize="none" spellCheck={false} disabled={!changesFolder} value={r.name} onChange={(e) => setRow(r.key, { name: e.target.value })} />}
                    <span className="folder-free">{r.was?.unmounted ? <span className="warn-text">not mounted</span> : r.was && r.was.free !== null ? <><Size text={size(r.was.free)} /> free</> : null}</span>
                    {i > 0 && changesFolder
                      ? <button type="button" className="icon" aria-label={`Remove ${r.name || "new folder"}`} title="Remove" onClick={() => setRows(rows.filter((x) => x.key !== r.key))}><Icon name="close" /></button>
                      : <span />}
                    <input className="mono folder-path" aria-label={`Path of ${i === 0 ? "Main" : r.name || "new folder"}`} placeholder="/mnt/drive/models" autoCapitalize="none" spellCheck={false} disabled={!changesFolder} value={r.path} onChange={(e) => setRow(r.key, { path: e.target.value })} />
                  </div>
                ))}
                {!changesFolder
                  ? <p className="muted">{folderLocked(status)}</p>
                  : rows.length < 9 && rows.length < 9 && <div><button type="button" className="link add" onClick={() => { setRows([...rows, { key: nextKey, name: "", path: "" }]); setNextKey(nextKey + 1); }}>Add folder</button></div>}
                {problem && <p className="warn-text" role="note">{problem}</p>}
              </div>
            </div>
          )}
          {ram && (
            <label className="field">
              <span title={RAM_TIP}>System RAM</span>
              <span className="with-unit">
                <input type="number" min={0} max={most} step={1} placeholder="Off" value={allowance} onChange={(e) => setAllowance(e.target.value)}
                  onBlur={() => typedRam?.trim() && setAllowance(String(Math.min(most, Math.max(0, Math.round(Number(allowance) || 0)))))} />
                <span className="unit">of <span className="num">{most}</span> GB</span>
              </span>
              <span className="sr-only">{RAM_TIP}</span>
            </label>
          )}
        </fieldset>
        <ErrorText error={error} />
      </DrawerForm>
      {asking && (
        <Dialog labelledBy="folders-title" onCancel={() => setAsking(false)} onSubmit={() => { setAsking(false); void save(); }}>
          <h2 id="folders-title">Change the models folders of {ep.name}?</h2>
          <p>{folderChanges(rows, before!)}</p>
          <div className="dlg-actions">
            <button type="button" onClick={() => setAsking(false)}>Cancel</button>
            <button type="submit" className="primary" autoFocus>Change</button>
          </div>
        </Dialog>
      )}
    </aside>
  );
}

const ramOf = (host?: Host) => (host && "status" in host && host.status.systemRam?.allowance ? host.status.systemRam : undefined);

/** The host's CPU, its physical cores and threads, and the machine's memory, in one line under the GPUs. */
export function CpuBlock({ status }: { status: HostStatus }) {
  const m = status.machine;
  if (!m) return null;
  return (
    <div className="gpu" data-cpu>
      <div className="gpu-line">
        <span>CPU{m.cpu && <> · {m.cpu}</>}</span>
        <span className="muted"><span className="num">{m.cores}</span> cores · <span className="num">{m.threads}</span> threads · <span className="num">{gbTotal(m.memory)}</span> GB RAM</span>
      </div>
    </div>
  );
}

/** The host's system RAM allowance, while it has one: what spilled models keep there, built as a GPU block. */
export function RamBlock({ status, onEdit }: { status: HostStatus; onEdit?: () => void }) {
  const r = status.systemRam;
  if (!r?.allowance) return null;
  return (
    <div className="gpu" data-ram>
      <div className="gpu-line"><span>System RAM</span><span className="num muted">{gb(r.used)} / {gbTotal(r.allowance)} GB</span></div>
      <div className="bar" role="img" aria-label={`${gb(r.used)} of ${gbTotal(r.allowance)} GB of system RAM in use`}>
        {r.models.map((m) => <span key={m.id} className="seg-ram" style={{ width: `${Math.min(100, (m.ram / r.allowance) * 100)}%` }} />)}
      </div>
      <span className="meta">
        {r.models.length ? r.models.map((m, i) => <Fragment key={m.id}>{i > 0 && " · "}<span title={m.id}>{loadedName(m)}</span> <span className="cap">(<span className="num">{gb(m.ram)}</span> GB)</span></Fragment>) : "nothing spilled"}
      </span>
      <span className="gpu-foot cap">llama.cpp{onEdit && <> · <button type="button" className="link sm" onClick={onEdit}>Edit</button></>}</span>
    </div>
  );
}

export function GpuBlock({ g }: { g: Gpu }) {
  const queued = (["chat", "image", "background"] as const).filter((k) => g.queue[k] > 0);
  return (
    <div className="gpu" data-gpu={g.index}>
      <div className="gpu-line"><span>GPU <span className="num">{g.index}</span> · {g.name}{g.pciId && <> · <span className="num">{g.pciId}</span></>}</span><span className="num muted">{gb(g.vram.used)} / {gbTotal(g.vram.total)} GB</span></div>
      <Bar gpus={[g]} />
      <span className="meta">
        {g.models.length ? g.models.map((m, i) => (
          <Fragment key={m.id}>{i > 0 && " · "}<span title={m.id}>{loadedName(m)}</span> <span className="cap">({m.calibrating ? "calibrating DSpark" : m.pinned ? "pinned" : m.state === "loading" ? <>loading{m.loading?.of ? <>, <span className="num">{Math.min(100, Math.floor((100 * m.loading.read) / m.loading.of))}%</span></> : null}</> : g.role === "vllm" ? "vLLM" : "loaded"})</span></Fragment>
        )) : "nothing loaded"}
      </span>
      {queued.length > 0 && <span className="cap">Waiting: {queued.map((k, i) => <Fragment key={k}>{i > 0 && " · "}<span className="num">{g.queue[k]}</span> {k}</Fragment>)}</span>}
    </div>
  );
}

/** An endpoint's URL and ID, its state, its models, Edit and ⋯. */
function EndpointRow({ ctx, ep, others, onEdit, onVoice }: { ctx: MCtx; ep: Endpoint; others: Endpoint[]; onEdit: (signIn?: boolean) => void; onVoice: (m: OfferingInfo) => void }) {
  const [open, setOpen] = useState(false);
  const actions = useEndpointActions(ctx, ep, others, () => onEdit(true));
  const editable = canEdit(ctx, ep);
  const plan = planOf(ep.api);
  return (
    <li className="ep-row" data-endpoint={ep.id}>
      <div className="main-col">
        <span className={ep.kind === "cloud" ? "name endpoint-name" : "name"}>
          {ep.name} <Kind kind={ep.kind} />
          {plan ? <span className="pill">{PLAN_NAMES[plan]} plan</span> : ep.api === "claude-console" ? <span className="pill">Claude Console</span> : ep.kind === "cloud" && ep.hasApiKey ? <span className="pill">API key</span> : null}
          {!!ep.cloudCapabilities?.length && <span className="endpoint-capabilities">{ep.cloudCapabilities.map(cap => cap === "Image"
            // Its image models are set on Image models.
            ? <a className="pill" key={cap} href={href({ page: "models", userId: ctx.user.id, tab: "images" })}>{cap}</a>
            : <span className="pill" key={cap}>{cap}</span>)}</span>}
          {ep.unencrypted && <span className="pill warn">unencrypted</span>}{ep.stale && <span className="pill bad">stale</span>}</span>
        <span className="meta muted">{plan ? <>{PLAN_NAMES[plan]} plan · only you{ep.planAccount && <> · <span className="mono">{ep.planAccount}</span></>}</> : <><code className="url">{ep.baseUrl}</code> · {ep.shared ? "shared" : "only you"}{ep.hasApiKey && <> · <span className="mono">key ••••{ep.keyLast4}</span></>}</>} · ID <span className="mono">{ep.id}</span></span>
        {ep.warning && <span className="warn-text">{ep.warning}</span>}
      </div>
      <div className="actions">
        <StateWord ep={ep} />
        <button type="button" className="link sm" aria-expanded={open} onClick={() => setOpen(!open)}>{plural(ep.models.length, "model", "models")}</button>
        {editable && <EndpointPauseButton ctx={ctx} ep={ep} />}
        {editable && <button type="button" className="sm" onClick={() => onEdit()}>Edit</button>}
        {editable && <RowMenu label={`Actions for ${ep.name}`} items={actions.items} />}
      </div>
      {actions.forms}
      {open && <ModelList ctx={ctx} ep={ep} onVoice={onVoice} />}
    </li>
  );
}

/** Plain HTTP to somewhere other than this machine or the tailnet, as the server marks `unencrypted`. */
function plainHttp(url: string): boolean {
  let host: string;
  // The server adds http:// to a local endpoint's address that has no scheme.
  try { const x = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url.trim()) ? url.trim() : `http://${url.trim()}`); if (x.protocol !== "http:") return false; host = x.hostname.replace(/^\[|\]$/g, ""); } catch { return false; }
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host) || host.endsWith(".ts.net")) return false;
  const m = /^100\.(\d+)\./.exec(host);
  if (m && Number(m[1]) >= 64 && Number(m[1]) <= 127) return false;
  return !/^fd7a:115c:a1e0:/i.test(host);
}

type EndpointKind = "custom" | "openrouter" | "claude-console" | PlanKind;

/** Add endpoint, or Edit one: in the drawer, with one Save at its foot. */
function EndpointDrawer({ ctx, ep, signIn, onClose }: { ctx: MCtx; ep?: EndpointInfo; signIn?: boolean; onClose: () => void }) {
  const userId = ctx.user.id;
  const [name, setName] = useState(ep?.name ?? "");
  // A plan is a kind of its own here: always cloud, signed in rather than given a URL and key.
  const defaultName = useRef("");
  const suggestName = (suggested: string) => {
    if (!ep && (!name.trim() || name === defaultName.current)) { setName(suggested); defaultName.current = suggested; }
  };
  const [kind, setKind] = useState<EndpointKind>(ep?.api === "claude-console" ? ep.api : planOf(ep?.api ?? "") ?? "custom");
  const console = kind === "claude-console";
  const selectKind = (next: EndpointKind) => {
    if (console !== (next === "claude-console")) { setApiKey(""); setShared(false); }
    setKind(next);
    suggestName(next === "claude-console" ? "Claude-Console" : next === "chatgpt" || next === "codex" || next === "claude" ? PLAN_NAMES[next] : "");
  };
  // Local and Cloud are exclusive checkboxes of a custom endpoint: ticking one clears the other.
  const [place, setPlace] = useState<"local" | "cloud" | undefined>(ep?.kind);
  const [baseUrl, setBaseUrl] = useState(ep?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [removeKey, setRemoveKey] = useState(false);
  const [shared, setShared] = useState(false);
  const [plainPrompt, setPlainPrompt] = useState(!!ep?.plainPrompt);
  // Sign-ins put Finish in the drawer's action row.
  const [foot, setFoot] = useState<HTMLDivElement | null>(null);
  const [run, busy, error] = useAction();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    ref.current?.querySelector("input")?.focus();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [onClose]);
  const change: EndpointChange = ep ? {
    ...(name.trim() !== ep.name ? { name: name.trim() } : {}),
    ...(!console && baseUrl.trim() !== ep.baseUrl ? { baseUrl: baseUrl.trim() } : {}),
    ...(removeKey ? { apiKey: null } : apiKey ? { apiKey } : {}),
    ...(plainPrompt !== !!ep.plainPrompt ? { plainPrompt } : {}),
  } : {};
  const openrouter = !ep && kind === "openrouter";
  const plan = planOf(kind);
  const ready = !!name.trim() && (ep ? Object.keys(change).length > 0 && (plan || console || !!baseUrl.trim())
    : console ? !!apiKey.trim() : kind === "custom" && !!baseUrl.trim() && !!place);
  const save = () => run(async () => {
    if (ep) await patch(u(userId, "endpoints", ep.id), change);
    else if (console) await post(u(userId, "endpoints"), { name: name.trim(), api: "claude-console", apiKey, ...(shared ? { shared } : {}) });
    else if (!plan) await post(u(userId, "endpoints"), { name: name.trim(), kind: place, baseUrl: baseUrl.trim(), ...(apiKey ? { apiKey } : {}), ...(shared ? { shared } : {}) });
    ctx.models.reload();
    onClose();
  });
  const title = ep ? ep.name : "Add endpoint";
  return (
    <aside ref={ref} tabIndex={-1} className="drawer" aria-label={ep ? `Edit ${ep.name}` : "Add endpoint"}>
      <div className="drawer-head">
        <div>
          <h2>{title}</h2>
          {ep && plan && <span className="cap">{PLAN_NAMES[plan]} plan · only you{ep.planAccount && <> · <span className="mono">{ep.planAccount}</span></>}</span>}
        </div>
        <DrawerClose onClose={onClose} />
      </div>
      <DrawerForm onSubmit={() => { if (ready) void save(); }} footRef={setFoot}
        actions={!openrouter && !(plan && !ep) && <button type="submit" className={signIn ? undefined : "primary"} disabled={busy || !ready}>Save</button>}>
        <fieldset className="group" disabled={busy}>
          <label className="field"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>
          {!ep && (
            <label className="field"><span>Kind</span>
              <select value={kind} onChange={(e) => selectKind(e.target.value as EndpointKind)}>
                <option value="custom">Custom</option><option value="chatgpt">ChatGPT plan</option><option value="codex" title="Your ChatGPT plan, through the Codex CLI's own sign-in">Codex plan</option><option value="grok">Grok plan</option><option value="claude">Claude plan</option><option value="claude-console">Claude Console</option><option value="openrouter">OpenRouter</option>
              </select>
            </label>
          )}
          {plan && (!ep || signIn) && <PlanSignIn key={plan} ctx={ctx} plan={plan} name={name.trim()} ep={ep} foot={foot} onDone={onClose} />}
          {ep?.api === "claude" && !signIn && <Switch label="Plain prompt" hint={PLAIN_PROMPT_TIP} checked={plainPrompt} onChange={setPlainPrompt} />}
          {openrouter && <OpenRouterSignIn ctx={ctx} name={name.trim()} shared={shared} onShared={setShared} foot={foot} onDone={onClose} />}
          {!plan && !openrouter && <>
          {!console && <label className="field"><span>OpenAI-compatible URL</span><input className="mono" inputMode="url" autoCapitalize="none" placeholder="http://192.168.1.50:1234/v1" value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); try { suggestName(new URL(e.target.value).hostname === "api.openai.com" ? "OpenAI" : ""); } catch { /* An incomplete URL has no suggested name. */ } }} /></label>}
          {!console && place === "local" && plainHttp(baseUrl) && <p className="warn-text" role="note">Plain HTTP: the API key and every message cross the network unencrypted.</p>}
          <label className="field" title={console ? "A workspace API key from Claude Console. Calls use that workspace's billing, not Claude plan sign-in." : undefined}><span>API key</span>
            <input type="password" autoComplete="off" disabled={removeKey} placeholder={ep?.hasApiKey ? "leave blank to keep" : undefined} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
          </label>
          {ep?.hasApiKey && <label className="check"><input type="checkbox" checked={removeKey} onChange={(e) => setRemoveKey(e.target.checked)} /> Remove key</label>}
          {!ep && !console && <>
            <label className="check" title="On your own network: this machine, the LAN or the tailnet."><input type="checkbox" checked={place === "local"} onChange={(e) => setPlace(e.target.checked ? "local" : undefined)} /> Local</label>
            <label className="check"><input type="checkbox" checked={place === "cloud"} onChange={(e) => setPlace(e.target.checked ? "cloud" : undefined)} /> Cloud</label>
          </>}
          {!ep && ctx.user.admin && <Switch label="Shared" hint="Usable by every user on this server" checked={shared} onChange={setShared} />}
          </>}
        </fieldset>
        <ErrorText error={error} />
      </DrawerForm>
    </aside>
  );
}

const PLAIN_PROMPT_TIP = "On: Claude gets Claude Code's own system prompt alone, so no persona, pinned messages or automatic recall. Tools still work, recall included.";
const CLAUDE_CODE_TIP = "The code Anthropic's page shows after approval. Passed to Claude Code on this server, which keeps the sign-in.";
/** lyricad puts this before Claude Code's own line when it refuses a code. */
const REFUSED = "Claude Code refused the sign-in: ";
/** How long lyricad keeps a sign-in open. */
const SIGN_IN_MS = 10 * 60_000;

/**
 * A plan's sign-in, for a new plan (`name`) or one signed out (`ep`), opening the provider's page in a
 * new tab. ChatGPT and Codex: after approving, the browser lands on an address on this server's loopback it
 * can't open, which the person pastes back as Redirect URL. Grok: the page asks for the Code shown
 * here. Claude: Claude Code on the server starts it, and the person pastes the Code Anthropic's page shows;
 * a refused code or a sign-in left 10 minutes starts again. Finish saves the plan once the provider
 * confirms. Leaving cancels the sign-in.
 */
function PlanSignIn({ ctx, plan, name, ep, foot, onDone }: { ctx: MCtx; plan: PlanKind; name: string; ep?: EndpointInfo; foot: HTMLElement | null; onDone: () => void }) {
  const userId = ctx.user.id;
  const claude = plan === "claude";
  const [started, setStarted] = useState<PlanSignInStarted>();
  const [redirect, setRedirect] = useState("");
  const [code, setCode] = useState("");
  // Claude Code's own line about a code it refused; the code stays to compare, and the sign-in starts again.
  const [refused, setRefused] = useState("");
  const [ended, setEnded] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [run, busy, error] = useAction();
  const live = useRef<string | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { clearTimeout(timer.current); if (live.current) void del(u(userId, "plans", "sign-in", live.current)).catch(() => {}); }, [userId]);
  // Without Claude Code on the server nobody can sign in, so Not installed stands in for the button.
  const status = useLoad(() => claude && !ep?.notInstalled ? get<ClaudePlanStatus>(u(userId, "plans", "claude")) : Promise.resolve(undefined), [userId, claude, ep?.notInstalled]);
  const missing = claude && (!!ep?.notInstalled || status.data?.installed === false);
  // Finish goes with a sign-in that ends, so the keyboard's place moves to the button that starts the next.
  const again = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const end = () => { clearTimeout(timer.current); live.current = undefined; setStarted(undefined); refocus.current = claude; };
  useEffect(() => { if (!busy && refocus.current) { refocus.current = false; again.current?.focus(); } });
  const start = () => run(async () => {
    setRefused(""); setEnded(false);
    if (refused) setCode("");
    const tab = open("about:blank", "_blank");
    let s: PlanSignInStarted;
    try { s = await post<PlanSignInStarted>(u(userId, "plans", "sign-in"), ep ? { endpointId: ep.id } : { plan, name }); } catch (e) { tab?.close(); end(); throw e; }
    clearTimeout(timer.current);
    live.current = s.id;
    setStarted(s);
    if (claude) timer.current = setTimeout(() => { end(); setCode(""); setEnded(true); }, SIGN_IN_MS);
    if (tab) { tab.opener = null; tab.location.href = s.url; } else open(s.url, "_blank", "noopener");
  });
  const finish = () => run(async () => {
    const id = started!.id;
    live.current = undefined;
    setWaiting(true);
    try {
      await post(u(userId, "plans", "sign-in", id), claude ? { code: code.trim() } : REDIRECTS[plan] ? { redirectUrl: redirect.trim() } : {});
    } catch (e) {
      // A failed Finish ends the sign-in on the server, whatever the reason.
      end();
      setRedirect("");
      if (claude && e instanceof HttpError && e.status === 404) { setCode(""); setEnded(true); return; }
      if (claude && e instanceof HttpError && e.status === 400) { setRefused(e.message.startsWith(REFUSED) ? e.message.slice(REFUSED.length) : e.message); return; }
      setCode("");
      throw e;
    } finally {
      setWaiting(false);
    }
    clearTimeout(timer.current);
    ctx.models.reload();
    onDone();
  });
  if (missing) return (
    <span className="status-word" title="Claude Code isn't installed on this server, so nobody can sign in to a Claude plan here.">
      <span className="dot away" aria-hidden="true" />Not installed<span className="sr-only">. Claude Code isn't installed on this server, so nobody can sign in to a Claude plan here.</span>
    </span>
  );
  return <>
    <button ref={again} type="button" className={started ? undefined : "primary"} disabled={busy || (!ep && !name)} onClick={() => void start()}>Sign in with {PLAN_NAMES[plan]}</button>
    {claude && <>
      {ended ? <ErrorText error="Sign-in ended. Start again." /> : <ErrorText error={error} />}
      {started && <p className="field sign-in-page"><span>Sign-in page</span><a href={started.url} target="_blank" rel="noopener noreferrer">{started.url}</a></p>}
      {(started || refused) && <>
        <label className="field"><span title={CLAUDE_CODE_TIP}>Code</span>
          <input className="mono" autoCapitalize="none" autoComplete="off" spellCheck={false} aria-describedby={refused ? "plan-code-tip plan-code-error" : "plan-code-tip"} aria-invalid={refused ? true : undefined} disabled={!!refused} value={code} onChange={(e) => setCode(e.target.value)} />
        </label>
        <span className="sr-only" id="plan-code-tip">{CLAUDE_CODE_TIP}</span>
        {refused && <p className="error" role="alert" id="plan-code-error">{refused}</p>}
      </>}
      {waiting && <span className="status-word" role="status"><span className="dot info" aria-hidden="true" />Waiting for Claude Code</span>}
    </>}
    {!claude && started?.code && <p className="field"><span>Code</span><code className="mono">{started.code}</code></p>}
    {started && REDIRECTS[plan] && <>
      <label className="field"><span>Redirect URL</span>
        <input className="mono" inputMode="url" autoCapitalize="none" autoComplete="off" title={`The address the browser lands on after approval, starting ${REDIRECTS[plan]}`} placeholder={`${REDIRECTS[plan]}?…`} value={redirect} onChange={(e) => setRedirect(e.target.value)} />
      </label>
    </>}
    {started && foot && createPortal(
      <button type="button" className="primary" disabled={busy || (claude && !code.trim()) || (!!REDIRECTS[plan] && !redirect.trim())}
        onClick={() => void finish()}>Finish</button>, foot)}
    {!claude && <ErrorText error={error} />}
  </>;
}

/** OpenRouter's sign-in for a new endpoint: its page opens in a new tab and shows a Code to paste here; Finish saves the endpoint. */
function OpenRouterSignIn({ ctx, name, shared, onShared, foot, onDone }: {
  ctx: MCtx; name: string; shared: boolean; onShared: (v: boolean) => void; foot: HTMLElement | null; onDone: () => void;
}) {
  const userId = ctx.user.id;
  const [started, setStarted] = useState<PlanSignInStarted>();
  const [code, setCode] = useState("");
  const [run, busy, error] = useAction();
  const live = useRef<string | undefined>(undefined);
  useEffect(() => () => { if (live.current) void del(u(userId, "openrouter", "sign-in", live.current)).catch(() => {}); }, [userId]);
  const start = () => run(async () => {
    const tab = open("about:blank", "_blank");
    try {
      const s = await post<PlanSignInStarted>(u(userId, "openrouter", "sign-in"), { name, ...(shared ? { shared } : {}) });
      live.current = s.id;
      setStarted(s);
      if (tab) { tab.opener = null; tab.location.href = s.url; } else open(s.url, "_blank", "noopener");
    } catch (e) {
      tab?.close();
      throw e;
    }
  });
  const finish = () => run(async () => {
    const id = started!.id;
    live.current = undefined;
    try {
      await post(u(userId, "openrouter", "sign-in", id), { code: code.trim() });
    } catch (e) {
      setStarted(undefined);
      setCode("");
      throw e;
    }
    ctx.models.reload();
    onDone();
  });
  return <>
    {ctx.user.admin && <Switch label="Shared" hint="Usable by every user on this server" checked={shared} disabled={!!started} onChange={onShared} />}
    <button type="button" className={started ? undefined : "primary"} disabled={busy || !name} onClick={() => void start()}>Sign in with OpenRouter</button>
    {started && <>
      <label className="field"><span>Code</span><input className="mono" autoCapitalize="none" autoComplete="off" value={code} onChange={(e) => setCode(e.target.value)} /></label>
      {foot && createPortal(<button type="button" className="primary" disabled={busy || !code.trim()} onClick={() => void finish()}>Finish</button>, foot)}
    </>}
    <ErrorText error={error} />
  </>;
}

/**
 * Add model host: name, addresses and the code its dashboard shows; then the fingerprint it paired with.
 * Pair again… opens it for one host (`again`): only the code, since the name and addresses stay.
 */
function AddHost({ ctx, again }: { ctx: MCtx; again?: string }) {
  const userId = ctx.user.id;
  const known = again ? ctx.models.page?.endpoints.find((e) => e.id === again && e.api === "host") : undefined;
  const [name, setName] = useState("");
  const [addresses, setAddresses] = useState("");
  const [code, setCode] = useState("");
  const [shared, setShared] = useState(false);
  const [paired, setPaired] = useState<EndpointInfo>();
  const [run, busy, error] = useAction();
  const list = addresses.split(/[\s,]+/).filter(Boolean);
  const pair = () => run(async () => {
    setPaired(known
      ? await post<EndpointInfo>(u(userId, "hosts", known.id, "pair"), { code: code.trim() })
      : await post<EndpointInfo>(u(userId, "hosts"), { name: name.trim(), addresses: list, code: code.trim(), ...(shared ? { shared } : {}) }));
    ctx.models.reload();
  });
  // A host whose installer left its engines to be chosen here.
  const found = paired && ctx.models.page && hostOf(ctx.models.page, paired.id);
  const unasked = found && "status" in found && found.status.engineChoice && !found.status.engineChoice.asked && !found.status.engineChoice.locked && !hostUpdating(found.status) ? found.status : undefined;
  const choosing = found && "status" in found && found.status.update?.engines && hostUpdating(found.status) ? found.status : undefined;
  const back = href({ page: "models", userId, tab: "hosts" });
  const ready = !!code.trim() && (known ? true : !!name.trim() && list.length > 0);
  if (again && !known) return <Frame ctx={ctx} tab="hosts" title="Pair again">{ctx.models.page ? <p className="empty">Host not paired with this server. <a href={back}>Hosts and endpoints</a></p> : null}</Frame>;
  return (
    <Frame ctx={ctx} tab="hosts" title={known ? `Pair ${known.name} again` : "Add model host"} facts={known && (known.addresses ?? []).map((a, i) => <Fragment key={a}>{i > 0 && " · "}<span className="mono">{a}</span></Fragment>)}>
      <div className="steps add-host">
        <form className="step" onSubmit={(e) => { e.preventDefault(); void pair(); }}>
          <h2 className="eyebrow">{known ? "Pair" : "Host"}</h2>
          <fieldset className="stack" disabled={busy || !!paired}>
            {!known && <>
              <label className="field"><span>Name</span><input value={name} autoFocus onChange={(e) => setName(e.target.value)} /></label>
              <label className="field"><span>{SHARED_UI.pairing.addresses}</span><textarea className="mono" rows={3} autoCapitalize="none" placeholder={"192.168.1.40\nblackwell.tailnet.ts.net"} value={addresses} onChange={(e) => setAddresses(e.target.value)} /></label>
            </>}
            <label className="field"><span>{SHARED_UI.pairing.code}</span><input className="mono" autoComplete="off" autoCapitalize="none" autoFocus={!!known} value={code} onChange={(e) => setCode(e.target.value)} /></label>
            {!known && ctx.user.admin && <Switch label="Shared" hint="Usable by every user on this server" checked={shared} onChange={setShared} />}
          </fieldset>
          <ErrorText error={error} />
          <div className="row">
            <button className={paired ? "" : "primary"} disabled={busy || !!paired || !ready}>{SHARED_UI.pairing.pair}</button>
            {!paired && <button type="button" onClick={() => go({ page: "models", userId, tab: "hosts" })}>Cancel</button>}
          </div>
        </form>
        {paired && (
          <section className="step" aria-labelledby="h-fingerprint">
            <h2 id="h-fingerprint" className="eyebrow">{SHARED_UI.pairing.fingerprint}</h2>
            <p className="fingerprint mono" data-fingerprint>{paired.fingerprint}</p>
            <p className="meta">{plural(paired.models.length, "model", "models")}</p>
            <a href={back}>Hosts and endpoints</a>
          </section>
        )}
        {paired && (unasked || choosing) && (
          <section className="step" aria-labelledby="h-engines">
            <h2 id="h-engines" className="eyebrow">Engines</h2>
            {unasked ? <EnginePicker ctx={ctx} endpointId={paired.id} status={unasked} /> : <EngineNote status={choosing!} />}
          </section>
        )}
      </div>
    </Frame>
  );
}

/* ---- Clean up ---- */

function Cleanup({ ctx }: { ctx: MCtx }) {
  const userId = ctx.user.id;
  const items = useLoad(() => get<CleanupItem[]>(u(userId, "models", "cleanup")), [userId]);
  const notice = useLoad(() => get<ModelsNotice>(u(userId, "models", "notice")), [userId]);
  const [run, busy, error] = useAction();
  const [removing, setRemoving] = useState<CleanupItem>();
  const words = useWords(ctx);
  const list = items.data ?? [];
  const done = () => { items.reload(); ctx.models.reload(); };
  const removePath = (it: CleanupItem) => it.endpoint ? u(userId, "endpoints", it.endpoint.id) : u(userId, "offerings", it.offering!.id);
  const facts = items.data && plural(list.length, "thing to decide", "things to decide");
  return (
    <Frame ctx={ctx} tab="cleanup" title="Clean up" facts={facts}>
      <ErrorText error={items.error || notice.error || error} />
      {notice.data && notice.data.lines.length > 0 && (
        <div className="note models-notice" role="status">
          <ul className="plain">{notice.data.lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
          <button type="button" className="sm" onClick={() => void run(async () => { await del(u(userId, "models", "notice")); notice.set({ lines: [] }); })}>Dismiss</button>
        </div>
      )}
      {items.data && (
        <ul className="list cleanup">
          {list.length ? list.map((it) => {
            const pill = it.endpoint ? "stale" : it.offering!.status === "listed" ? "gone" : it.offering!.status;
            const shared = it.endpoint?.shared ?? it.offering?.label.startsWith("shared.") ?? false;
            const since = it.endpoint?.downSince ?? it.offering?.missingSince;
            const detail = it.endpoint ? "Unreachable" : "Missing";
            const used = it.usedIn.map(words.use);
            if (it.otherUsers > 0) used.push(`${it.otherUsers} other ${it.otherUsers === 1 ? "person's" : "people's"} lists`);
            return (
              <li key={it.endpoint?.id ?? it.offering?.id} className="ep-row" data-cleanup={pill}>
                <div className="main-col">
                  <span className="name">{it.offering ? <span title={it.label}>{shortLabel(it.label)}</span> : it.label}<span className={`pill ${pill === "stale" ? "bad" : "warn"}`} title={pill === "stale" ? "Unreachable for 14 days or more" : pill === "gone" ? "Missing for 30 days or more" : undefined}>{pill}</span></span>
                  <span className="meta muted">
                    {detail}{since && <> for <span className="num">{duration(Date.now() - Date.parse(since))}</span></>}. {used.length ? `Used in ${used.join(", ")}.` : "Nothing uses it."}
                  </span>
                </div>
                {(!shared || ctx.user.admin) && (
                  <div className="actions">
                    {it.offering && it.suggestion && (
                      <button type="button" className="sm" disabled={busy} title="Leaves a redirect, so other people's settings follow at once."
                        onClick={() => void run(async () => { await post(u(userId, "offerings", it.offering!.id, "replace"), { with: it.suggestion!.offeringId }); done(); })}>
                        Replace with {shortLabel(it.suggestion.label)}
                      </button>
                    )}
                    <button type="button" className="sm danger" disabled={busy} onClick={() => setRemoving(it)}>Remove</button>
                  </div>
                )}
              </li>
            );
          }) : <li className="empty">Nothing to clean up.</li>}
        </ul>
      )}
      {removing && (
        <ConfirmDialog title={`Remove ${removing.label}?`}
          sentence={removing.usedIn.length || removing.otherUsers ? "Every list that names it drops it." : "Nothing uses it, so nothing else changes."}
          confirm="Remove" danger onCancel={() => setRemoving(undefined)}
          onConfirm={() => { const it = removing; setRemoving(undefined); void run(async () => { await del(removePath(it)); done(); }); }} />
      )}
    </Frame>
  );
}

/* ---- Recent calls ---- */

function Calls({ ctx, route }: { ctx: MCtx; route?: Extract<Route, { page: "models" }> }) {
  const { project, pool } = route ?? {};
  const allThreads = useLoad(() => get<ThreadSummary[]>(u(ctx.user.id, "threads") + "?all=1"), [ctx.user.id, ctx.threads]);
  const projects = (allThreads.data ?? ctx.threads).filter(t => t.project && !hidden(ctx.me.display, t.pool) && (ctx.me.display.showHidden || !t.hidden)).sort((a, b) => (a.title || "").localeCompare(b.title || ""));
  const selected = projects.find(t => t.id === project && t.pool === pool);
  const filter = selected ? `?project=${encodeURIComponent(selected.id)}&pool=${selected.pool}` : "";
  return (
    <Frame ctx={ctx} tab="calls" title="Call history" actions={
      <label className="project-filter">Project <select aria-label="Project" value={selected ? `${selected.pool}/${selected.id}` : ""} onChange={e => {
        const t = projects.find(t => `${t.pool}/${t.id}` === e.target.value);
        go({ page: "models", userId: ctx.user.id, tab: "calls", ...(t ? { project: t.id, pool: t.pool } : {}) });
      }}><option value="">All projects</option>{(["general", "private"] as const).map(p => {
        const list = projects.filter(t => t.pool === p);
        return list.length ? <optgroup key={p} label={p === "general" ? "General" : "Private"}>{list.map(t => <option key={t.id} value={`${p}/${t.id}`}>{t.title || "New project"}</option>)}</optgroup> : null;
      })}</select></label>
    }>
      <HistoryList<CallInfo> key={`${ctx.user.id}/${ctx.me.display.showGeneral}/${ctx.me.display.showPrivate}/${filter}`} route={route} path={u(ctx.user.id, "models", "calls", "history") + filter} render={(page) => <CallsTable ctx={ctx} calls={page.entries} />} />
    </Frame>
  );
}

/** Which model answered each call, and when a fallback did. Never any of the conversation's text. */
function CallsTable({ ctx, calls, limit }: { ctx: MCtx; calls: CallInfo[]; limit?: number }) {
  const words = useWords(ctx);
  const rows = calls.filter((c) => !hidden(ctx.me.display, c.pool)).slice(0, limit);
  if (!rows.length) return <p className="empty">No calls yet.</p>;
  return (
    <div className="tablewrap">
      <table className="stack-table calls">
        <thead><tr><th>Time</th><th>Thread</th><th>Task</th><th>Answered by</th><th>Note</th></tr></thead>
        <tbody>
          {rows.map((c, i) => {
            const t = words.thread(c.pool, c.threadId);
            return (
              <tr key={`${c.at}/${i}`} data-task={c.task}>
                <td className="num" data-h="Time">{shortTime(c.at)}</td>
                <td data-h="Thread">
                  {c.pool === "private" && <><span className="kind private">private</span> </>}
                  {t ? <a href={href({ page: "thread", userId: ctx.user.id, pool: c.pool, threadId: c.threadId })}>{t.title || "New thread"}</a> : "a forgotten thread"}
                </td>
                <td data-h="Task">{TASK_WORD[c.task] ?? c.task}</td>
                <td data-h="Answered by" title={modelAndEndpoint(c.label, c.endpointName)}>{modelAndEndpoint(c.label, c.endpointName, !c.displayName)}</td>
                <td data-h="Note" className="warn-text">{c.fallback ?? c.note}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
