// A model host's engines (host/README.md, "Engines"): the drawer that installs and uninstalls them, opened from
// "N engines" on the host card, and the first choice, shown after a host is paired whose installer left it open.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { post, u, type HostEngine, type HostStatus } from "./api.ts";
import { Size } from "./Downloads.tsx";
import { size } from "./downloads.ts";
import { hostUpdating } from "./hostUpdate.ts";
import { shortModel } from "./ModelLabel.tsx";
import { plural, type MCtx } from "./ModelsFrame.tsx";
import { Dialog, DrawerClose, ErrorText, useAction } from "./ui.tsx";

const Num = ({ gb }: { gb: number }) => <><span className="num">{gb}</span> GB</>;
/** "ComfyUI, vLLM and Kokoro" */
const names = (list: string[]) => list.map((x, i) => (i ? (i === list.length - 1 ? " and " : ", ") : "") + x).join("");
const sentence = (s: string) => s[0]!.toUpperCase() + s.slice(1);

/** Asks the host for these engines besides llama.cpp, and shows its answer on the page. */
async function setEngines(ctx: MCtx, endpointId: string, engines: string[]): Promise<void> {
  const next = await post<HostStatus>(u(ctx.user.id, "hosts", endpointId, "engines"), { engines });
  const p = ctx.models.page;
  if (p) ctx.models.set({ ...p, hosts: p.hosts.map((h) => (h.endpointId === endpointId ? { endpointId, status: next } : h)) });
}

/** Why a change of engines failed, from the updater's step, as the host's dashboard says it (host/src/dashboard/dashboard.js). */
function engineFailure(step: string | undefined, adding: HostEngine[]): string {
  if (step === "not enough disk") return `${adding.some((e) => e.disk === null) ? "Docker's drive is too full" : `Docker's drive needs ${adding.reduce((n, e) => n + e.disk!, 0)} GB free`}, so nothing changed`;
  if (step === "download") return "the download or the build stopped, so nothing changed";
  if (step === "drain") return "jobs were still running after 10 minutes, so nothing changed";
  if (step === "probation") return "the host didn't start with the new engines, so it went back to the ones before";
  if (step === "stopped") return "the host's updater was stopped before it finished. Run install.sh on the host if it doesn't come back";
  return `the host's updater stopped at "${step}", so nothing changed`;
}

/** The host card's line while its engines change, and after that failed. */
export function EngineNote({ status }: { status: HostStatus }) {
  const asked = status.update?.engines, all = status.engineChoice?.engines;
  if (!asked || !all) return null;
  const adding = all.filter((e) => asked.includes(e.id) && !e.installed), removing = all.filter((e) => e.installed && !e.always && !asked.includes(e.id));
  if (status.update.state === "failed") {
    return <p className="warn-text" role="note">{adding.length ? `${names(adding.map((e) => e.name))} not installed` : "Engines not changed"}: {engineFailure(status.update.error, adding)}.</p>;
  }
  if (!hostUpdating(status) || !(adding.length || removing.length)) return null;
  return (
    <p className="muted host-note" role="note">
      {adding.length ? `Installing ${names(adding.map((e) => e.name))}` : `Uninstalling ${names(removing.map((e) => e.name))}`}{status.update.state === "downloading" ? ": downloading" : ""}.
    </p>
  );
}

/** Engines: every engine this host offers, installed ones first, each with Install… or Uninstall…, asked about first. */
export function EnginesDrawer({ ctx, endpointId, name, status, onClose }: { ctx: MCtx; endpointId: string; name: string; status: HostStatus; onClose: () => void }) {
  const choice = status.engineChoice!;
  const [asking, setAsking] = useState<HostEngine>();
  const [run, busy, error] = useAction();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const opener = document.activeElement;
    ref.current?.querySelector("button")?.focus();
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true }); };
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && !asking && onClose();
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [onClose, asking]);
  const here = choice.engines.filter((e) => e.installed), others = choice.engines.filter((e) => !e.installed);
  const updating = hostUpdating(status);
  const chosen = here.filter((e) => !e.always).map((e) => e.id);
  const change = (e: HostEngine) => run(() => setEngines(ctx, endpointId, e.installed ? chosen.filter((id) => id !== e.id) : [...chosen, e.id]));
  const row = (e: HostEngine) => {
    const changing = updating && !e.always && !!status.update.engines && status.update.engines.includes(e.id) !== e.installed;
    return (
      <li key={e.id} data-engine={e.id}>
        <span className="engine-name">{e.name}</span>
        <span className="engine-facts">
          {e.reason && !e.installed ? sentence(e.reason) : <>{e.runs}
            {e.disk !== null ? <> · <span><Num gb={e.disk} /></span></> : e.download !== null && <> · <span><Num gb={e.download} /> to download</span></>}
            {e.installed && <> · <span>{plural(e.models.length, "model", "models")}</span></>}</>}
        </span>
        <span className="engine-action">
          {e.always ? <span className="muted">Always installed</span>
            : changing ? <span className="status-word"><span className="dot info" aria-hidden="true" />{e.installed ? "Uninstalling" : status.update.state === "downloading" ? "Downloading" : "Installing"}</span>
            : e.installed || !e.reason ? <button type="button" className="sm" aria-label={`${e.installed ? "Uninstall" : "Install"} ${e.name}`} disabled={busy || updating || !!choice.locked} onClick={() => setAsking(e)}>{e.installed ? "Uninstall…" : "Install…"}</button>
            : null}
        </span>
      </li>
    );
  };
  return (
    <aside ref={ref} className="drawer" aria-label={`Engines on ${name}`}>
      <div className="drawer-head">
        <div>
          <h2>Engines on {name}</h2>
          <p className="cap"><Num gb={here.reduce((n, e) => n + (e.disk ?? 0), 0)} /> used{choice.free !== null && <> · <span title="On the drive Docker keeps its images on."><Size text={size(choice.free)} /> free</span></>}</p>
        </div>
        <DrawerClose onClose={onClose} />
      </div>
      <div className="drawer-body">
        {choice.locked && <p className="muted host-note">{choice.locked}</p>}
        {status.update?.state === "failed" && <EngineNote status={status} />}
        <ErrorText error={error} />
        <section><h3 className="eyebrow">Installed</h3><ul className="engines">{here.map(row)}</ul></section>
        {others.length > 0 && <section><h3 className="eyebrow">Not installed</h3><ul className="engines">{others.map(row)}</ul></section>}
      </div>
      {asking && <EngineDialog engine={asking} host={name} onCancel={() => setAsking(undefined)} onConfirm={() => { setAsking(undefined); void change(asking); }} />}
    </aside>
  );
}

/** Asks before an engine is installed or uninstalled; `also` is what else the confirmation downloads. */
export function EngineDialog({ engine: e, host, also, onCancel, onConfirm }: { engine: HostEngine; host: string; also?: { name: string; bytes: number }; onCancel: () => void; onConfirm: () => void }) {
  return (
    <Dialog labelledBy="engine-title" onCancel={onCancel} onSubmit={onConfirm}>
      <h2 id="engine-title">{e.installed ? `Uninstall ${e.name} from ${host}?` : also ? `Install the ${e.name} engine and ${also.name} on ${host}?` : `Install ${e.name} on ${host}?`}</h2>
      <p>{e.installed ? uninstalls(e) : installs(e, also)}</p>
      <div className="dlg-actions">
        <button type="button" autoFocus={e.installed} onClick={onCancel}>Cancel</button>
        <button type="submit" className={e.installed ? "danger primary" : "primary"} autoFocus={!e.installed}>{e.installed ? "Uninstall" : "Install"}</button>
      </div>
    </Dialog>
  );
}

function installs(e: HostEngine, also?: { name: string; bytes: number }): ReactNode {
  return <>This will download <Num gb={e.download ?? 0} />{also && <> for the engine{also.bytes > 0 && <> and <Size text={size(also.bytes)} /> for {also.name}</>}</>}{e.disk !== null && <>{also ? ". The engine will use " : " and use "}<Num gb={e.disk} /> of disk</>}. The host will keep serving during the download, then pause once running jobs finish and restart.</>;
}

/** The engine a model on the host needs and doesn't have, if this machine could run it. */
export const lackingEngine = (status: HostStatus | undefined, modelId: string) =>
  status?.engineChoice?.engines.find((e) => !e.installed && e.models.some((m) => m.id === modelId));

/** The host is installing the engine now. */
export const engineComing = (status: HostStatus, e: HostEngine) => hostUpdating(status) && !!status.update.engines?.includes(e.id);

/** Adds an engine to those the host has. */
export const addEngine = (ctx: MCtx, endpointId: string, status: HostStatus, e: HostEngine) =>
  setEngines(ctx, endpointId, [...status.engineChoice!.engines.filter((x) => x.installed && !x.always).map((x) => x.id), e.id]);

/** Beside a model that can't run for want of its engine: "needs vLLM", and Install vLLM… for who manages the host. */
export function NeedsEngine({ ctx, endpointId, host, status, engine: e, manages }: { ctx: MCtx; endpointId: string; host: string; status: HostStatus; engine: HostEngine; manages: boolean }) {
  const [asking, setAsking] = useState(false);
  const [run, busy, error] = useAction();
  const why = status.engineChoice!.locked ?? (hostUpdating(status) ? "The host is updating." : undefined);
  if (engineComing(status, e)) return <span className="pill">installing {e.name}</span>;
  return (
    <>
      <span className="pill warn">needs {e.name}</span>
      {manages && !e.reason && <button type="button" className="link sm" disabled={busy || !!why} onClick={() => setAsking(true)}>Install {e.name}…</button>}
      {manages && !e.reason && why && <span className="cap">{why}</span>}
      <ErrorText error={error} />
      {asking && <EngineDialog engine={e} host={host} onCancel={() => setAsking(false)} onConfirm={() => { setAsking(false); void run(() => addEngine(ctx, endpointId, status, e)); }} />}
    </>
  );
}

function uninstalls(e: HostEngine): ReactNode {
  const list = e.models.slice(0, 3).map((m) => m.name ?? shortModel(m.id)).concat(e.models.length > 3 ? [`${e.models.length - 3} more`] : []);
  return (
    <>This will free about <Num gb={e.disk ?? e.download ?? 0} />.
      {list.length > 0 && <> <b>{names(list)}</b> will stop working until {e.name} is installed again. The files will stay on the host.</>} The host will pause once running jobs finish, then restart.</>
  );
}

/** The first choice of engines, as install.sh asks it in the terminal; ComfyUI (or stable-diffusion.cpp in its place) starts ticked. */
export function EnginePicker({ ctx, endpointId, status }: { ctx: MCtx; endpointId: string; status: HostStatus }) {
  const { engines, free } = status.engineChoice!;
  const list = engines.filter((e) => !e.reason);
  const [picked, setPicked] = useState(() => new Set(list.filter((e) => e.id === "comfyui" || e.id === "sdcpp").map((e) => e.id)));
  const [run, busy, error] = useAction();
  const on = list.filter((e) => e.always || picked.has(e.id)), added = on.filter((e) => !e.installed);
  const toggle = (id: string) => setPicked((was) => { const next = new Set(was); if (!next.delete(id)) next.add(id); return next; });
  const total = (key: "download" | "disk", of: HostEngine[]) => of.reduce((n, e) => n + (e[key] ?? 0), 0);
  return (
    <>
      <ul className="engines picking">
        {list.map((e) => (
          <li key={e.id}>
            <label>
              <input type="checkbox" checked={e.always || picked.has(e.id)} disabled={e.always || busy} onChange={() => toggle(e.id)} />
              <span className="engine-name">{e.name}</span>
              <span className="engine-facts">{e.runs}{e.always && " · always installed"}</span>
              <span className="engine-action">{e.disk !== null && <Num gb={e.disk} />}</span>
            </label>
          </li>
        ))}
      </ul>
      <p className="meta"><span className="num">{total("download", added).toFixed(1)}</span> GB to download · <Num gb={total("disk", on)} />{on.some((e) => e.disk === null) && " or more"} on disk{free !== null && <> · <Size text={size(free)} /> free</>}</p>
      <ErrorText error={error} />
      <div className="row">
        <button type="button" disabled={busy} onClick={() => void run(() => setEngines(ctx, endpointId, []))}>Skip</button>
        <button type="button" className="primary" disabled={busy} onClick={() => void run(() => setEngines(ctx, endpointId, [...picked]))}>Install</button>
      </div>
    </>
  );
}
