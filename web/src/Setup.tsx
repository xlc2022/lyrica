// Set up Lyrica (docs/ux.md §6 "Setup"): the page in the unlock page's place while there is no self.db.
// Steps as sections with eyebrows; the current step's button is the one primary, a done step's secondary; each
// step's button applies at once. From Create on, lyricad is unlocked and this administrator is signed in; the page
// stays until Done.
import { useEffect, useState } from "react";
import {
  get, HttpError, post, put, u,
  type EndpointInfo, type LoginResponse, type Pronouns, type State, type Tailnet, type TailnetJoin, type WebAccess,
} from "./api.ts";
import { Gate } from "./App.tsx";
import { agentName, setAgentName } from "./name.ts";
import { PronounFields, PRESETS } from "./Panel.tsx";
import { tailnetReason, TailnetState } from "./Tailnet.tsx";
import { isChatModel, modelName, shortModel } from "./ModelLabel.tsx";
import { ErrorText, Switch } from "./ui.tsx";

/** Like useAction, keeping the error itself, so its status can say what happened in the page's words. */
function useTry(): [(fn: () => Promise<unknown>) => Promise<void>, boolean, Error | undefined] {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error>();
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(undefined);
    try { await fn(); } catch (e) { setError(e as Error); } finally { setBusy(false); }
  };
  return [run, busy, error];
}

type StepKey = "code" | "name" | "admin" | "tailnet" | "models" | "done";
const ORDER: StepKey[] = ["code", "name", "admin", "tailnet", "models", "done"];

/** What a wrong answer from lyricad means here, in the page's words (docs/ux.md §4: what happened, why, what to do). */
function explain(e: Error, step: StepKey): string {
  const status = e instanceof HttpError ? e.status : 0;
  if (step === "admin" && status === 403) return "Wrong code. lyrica admin setup-code on the server shows it.";
  if (step === "admin" && status === 429) return "Too many wrong codes. Wait before trying again: the wait grows with each wrong code, up to 15 minutes.";
  if (step === "tailnet" && status === 409 && /cut this connection/.test(e.message)) return `This page is reached over the tailnet, so joining another would cut it off. Possible from the server's LAN address.`;
  if (step === "tailnet") return tailnetReason(e.message);
  return e.message;
}

export function Setup({ userId, onCreated, onDone }: { userId?: string; onCreated: (r: LoginResponse) => void; onDone: () => void }) {
  const [step, setStep] = useState<StepKey>(userId ? "tailnet" : "code");
  const at = ORDER.indexOf(step);
  const done = (k: StepKey) => ORDER.indexOf(k) < at;
  const [state, setState] = useState<State>();
  useEffect(() => { get<State>("/api/state").then(setState, () => {}); }, []);
  const creds = state?.credentials ?? { available: true };

  const [code, setCode] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [repeat, setRepeat] = useState("");
  const [unlocked, setUnlocked] = useState(creds.available);
  useEffect(() => { if (!creds.available) setUnlocked(false); }, [creds.available]);
  const [name, setName] = useState(agentName());
  const [admin, setAdmin] = useState({ login: "", password: "", displayName: "", pronouns: PRESETS["she/her"]! as Pronouns });
  const [mismatch, setMismatch] = useState("");
  const [noChatModel, setNoChatModel] = useState(false);
  const [notSaved, setNotSaved] = useState(false);
  const [run, busy, error] = useTry();

  const create = () => run(async () => {
    // Both fields stay editable after the first step's Continue compared them.
    if (passphrase !== repeat) throw new Error("The two passphrases differ.");
    const r = await post<LoginResponse>("/api/setup", { code: code.trim(), passphrase, saveCredentials: unlocked, name: name.trim() || "Lyrica", admin: { ...admin, login: admin.login.trim(), displayName: admin.displayName.trim() || admin.login.trim() } });
    setAgentName(name);
    setNotSaved(!!r.passphraseNotSaved);
    onCreated(r);
    setStep("tailnet");
  });

  return (
    <Gate title={`Set up ${agentName()}`} wide>
      <div className="steps setup-steps">
        <form className="step" aria-labelledby="s-code" onSubmit={(e) => { e.preventDefault(); if (passphrase !== repeat) return setMismatch("The two passphrases differ."); setMismatch(""); if (!done("code") && step === "code") setStep("name"); }}>
          <h2 className="eyebrow" id="s-code">Code and passphrase</h2>
          <label className="field"><span>Code</span><input className="mono" value={code} autoFocus autoComplete="off" autoCapitalize="characters" disabled={!!userId} onChange={(e) => setCode(e.target.value)} /></label>
          <div className="row wrap">
            <label className="field grow"><span>Passphrase</span><input type="password" autoComplete="new-password" value={passphrase} disabled={!!userId} onChange={(e) => setPassphrase(e.target.value)} /></label>
            <label className="field grow"><span>Repeat</span><input type="password" autoComplete="new-password" value={repeat} disabled={!!userId} onChange={(e) => setRepeat(e.target.value)} /></label>
          </div>
          <Switch label="Start unlocked" checked={unlocked} disabled={!creds.available || !!userId} onChange={setUnlocked}
            hint={creds.available ? `Saved with systemd-creds, so the server starts unlocked after a restart.` : `This machine can't save credentials${creds.reason ? `: ${creds.reason}` : ""}.`} />
          <ErrorText error={mismatch} />
          {!userId && <div className="row"><button className={step === "code" ? "primary" : ""} disabled={!code.trim() || !passphrase || !repeat}>Continue</button></div>}
        </form>

        {at >= 1 && (
          <form className="step" aria-labelledby="s-name" onSubmit={(e) => { e.preventDefault(); if (step === "name") setStep("admin"); }}>
            <h2 className="eyebrow" id="s-name">{agentName()}</h2>
            <label className="field"><span>Name</span><input value={name} disabled={!!userId} onChange={(e) => setName(e.target.value)} maxLength={40} /></label>
            {!userId && <div className="row"><button className={step === "name" ? "primary" : ""} disabled={!name.trim()}>Continue</button></div>}
          </form>
        )}

        {at >= 2 && (
          <form className="step" aria-labelledby="s-admin" onSubmit={(e) => { e.preventDefault(); if (!userId) void create(); }}>
            <h2 className="eyebrow" id="s-admin">Administrator</h2>
            <div className="row wrap">
              <label className="field grow"><span>Login name</span><input className="mono" value={admin.login} autoComplete="username" autoCapitalize="none" disabled={!!userId} onChange={(e) => setAdmin({ ...admin, login: e.target.value })} /></label>
              <label className="field grow"><span>Password</span><input type="password" autoComplete="new-password" value={admin.password} disabled={!!userId} onChange={(e) => setAdmin({ ...admin, password: e.target.value })} /></label>
            </div>
            <label className="field"><span>Name</span><input value={admin.displayName} autoComplete="name" disabled={!!userId} onChange={(e) => setAdmin({ ...admin, displayName: e.target.value })} /></label>
            {!userId && <PronounFields value={admin.pronouns} onChange={(pronouns) => setAdmin({ ...admin, pronouns })} />}
            {step === "admin" && error && <ErrorText error={explain(error, "admin")} />}
            {!userId && <div className="row"><button className={step === "admin" ? "primary" : ""} disabled={busy || !admin.login.trim() || !admin.password}>Create</button></div>}
            {userId && <span className="state-word"><span className="dot up" aria-hidden="true" />Created</span>}
          </form>
        )}

        {at >= 3 && userId && <TailnetStep userId={userId} current={step === "tailnet"} name={name} onNext={() => setStep("models")} />}
        {at >= 4 && userId && <ModelsStep userId={userId} current={step === "models"} onNext={(none) => { setNoChatModel(none); setStep("done"); }} />}
        {at >= 5 && userId && <DoneStep userId={userId} login={admin.login.trim()} unlocked={unlocked} notSaved={notSaved} noChatModel={noChatModel} onDone={onDone} />}
      </div>
    </Gate>
  );
}

/** Tailnet: join with an auth key, see the state, and turn Web access over the tailnet on (the default once connected). */
function TailnetStep({ userId, current, name, onNext }: { userId: string; current: boolean; name: string; onNext: () => void }) {
  const path = u(userId, "admin", "tailnet");
  const [tn, setTn] = useState<Tailnet>();
  const [loadError, setLoadError] = useState("");
  useEffect(() => { get<Tailnet>(path).then(setTn, (e: Error) => setLoadError(explain(e, "tailnet"))); }, [path]);
  const [join, setJoin] = useState<TailnetJoin>({ authKey: "", hostname: name.trim().toLowerCase().replace(/\s+/g, "-") || "lyrica", controlServer: "" });
  const [web, setWeb] = useState(true);
  const [run, busy, error] = useTry();
  const connected = tn?.state === "connected";
  const connect = () => run(async () => {
    setTn(await put<Tailnet>(path, { authKey: join.authKey.trim(), ...(join.hostname?.trim() ? { hostname: join.hostname.trim() } : {}), ...(join.controlServer?.trim() ? { controlServer: join.controlServer.trim() } : {}) }));
  });
  const next = () => run(async () => {
    if (connected && web) await put<WebAccess>(u(userId, "admin", "web-access"), { mode: "tailnet" });
    onNext();
  });
  const notInstalled = tn?.state === "notInstalled";
  return (
    <form className="step" aria-labelledby="s-tailnet" onSubmit={(e) => { e.preventDefault(); if (current) void (connected ? next() : connect()); }}>
      <h2 className="eyebrow" id="s-tailnet">Tailnet</h2>
      {!connected && !notInstalled && (
        <>
          <label className="field"><span>Auth key</span><input className="mono" type="password" autoComplete="off" value={join.authKey} disabled={!current} onChange={(e) => setJoin({ ...join, authKey: e.target.value })} /></label>
          <label className="field"><span>Hostname</span><input className="mono" value={join.hostname} disabled={!current} onChange={(e) => setJoin({ ...join, hostname: e.target.value })} /></label>
          <details className="advanced"><summary>Advanced</summary>
            <label className="field"><span>Control server</span><input className="mono" placeholder="https://headscale.example.net" value={join.controlServer} disabled={!current} onChange={(e) => setJoin({ ...join, controlServer: e.target.value })} /></label>
          </details>
        </>
      )}
      {tn && <TailnetState tn={tn} />}
      {connected && <Switch label="Web access" checked={web} disabled={!current} onChange={setWeb} hint={`HTTPS at https://${tn.dnsName ?? join.hostname} through Tailscale, for every device on the tailnet.`} />}
      <ErrorText error={loadError || (current && error ? explain(error, "tailnet") : "")} />
      {current && (
        <div className="row">
          {connected
            ? <button className="primary" disabled={busy}>Continue</button>
            : <button className="primary" disabled={busy || notInstalled || !join.authKey.trim()}>Connect</button>}
          {!connected && <button type="button" className="link" disabled={busy} onClick={onNext}>Skip</button>}
        </div>
      )}
      {!current && <span className="state-word muted">{connected ? (web ? "Web access on" : "Web access off") : "Skipped"}</span>}
    </form>
  );
}

/** What setup adds: a paired model host, or an OpenAI-compatible endpoint on the LAN or tailnet, or one in the cloud. */
type AddKind = "host" | "local" | "cloud";
const KIND_TIP: Record<AddKind, string> = {
  host: "A Lyrica model host, paired with the code its dashboard shows.",
  local: "An OpenAI-compatible server on the LAN or tailnet: llama.cpp, LM Studio, Ollama, vLLM. Private threads can use it.",
  cloud: "An OpenAI-compatible provider on the internet: OpenAI, OpenRouter. General threads only.",
};
/** One thing the step added, the name of the chat model it set (if available) and the threads that model answers now. */
interface Added { ep: EndpointInfo; model?: string; pools: Pool[] }
type Pool = "general" | "private";

/**
 * Which threads an added model answers (docs/ux.md §6, Setting up Lyrica): a cloud one takes General threads; a local
 * one takes only the threads no earlier line answers, so the first local model keeps General and Private until a
 * cloud one takes General.
 */
function placeModel(added: readonly Added[], kind: "local" | "cloud"): Pool[] {
  if (kind === "cloud") return ["general"];
  return (["general", "private"] as const).filter((p) => !added.some((a) => a.pools.includes(p)));
}

/** Models: pair a model host or add an OpenAI-compatible endpoint, shared, each setting the Conversation model of the threads it serves. */
function ModelsStep({ userId, current, onNext }: { userId: string; current: boolean; onNext: (noChatModel: boolean) => void }) {
  const [kind, setKind] = useState<AddKind>("host");
  const [form, setForm] = useState({ name: "", addresses: "", code: "", baseUrl: "", apiKey: "" });
  const [added, setAdded] = useState<Added[]>([]);
  const [adding, setAdding] = useState(true);
  const [run, busy, error] = useTry();
  const addresses = form.addresses.split(/[\s,]+/).filter(Boolean);
  const ready = !!form.name.trim() && (kind === "host" ? addresses.length > 0 && !!form.code.trim() : !!form.baseUrl.trim());
  // Add has already saved the endpoint. Keep that row even when discovery or a task assignment needs a retry.
  const assign = async (ep: EndpointInfo) => {
    const first = ep.models.find((m) => m.status === "listed" && isChatModel(m));
    const pools = [...(added.find((a) => a.ep.id === ep.id)?.pools ?? [])];
    let model: string | undefined;
    try {
      if (first) {
        for (const pool of placeModel(added, ep.kind)) {
          await put(u(userId, "columns", pool, "chat"), { model: { offeringId: first.id } });
          pools.push(pool);
        }
        model = ep.api === "host" ? shortModel(first) : modelName(first);
      }
    } finally {
      const saved = { ep, model, pools };
      const rows = added.some((a) => a.ep.id === ep.id) ? added : [...added, saved];
      setAdded(rows.map((a) => a.ep.id === ep.id ? saved : { ...a, pools: a.pools.filter((p) => !pools.includes(p)) }));
    }
  };
  const add = () => run(async () => {
    const ep = kind === "host"
      ? await post<EndpointInfo>(u(userId, "hosts"), { name: form.name.trim(), addresses, code: form.code.trim(), shared: true })
      : await post<EndpointInfo>(u(userId, "endpoints"), { name: form.name.trim(), kind, baseUrl: form.baseUrl.trim(), apiKey: form.apiKey || undefined, shared: true });
    setForm({ name: "", addresses: "", code: "", baseUrl: "", apiKey: "" });
    setAdding(false);
    await assign(ep);
  });
  const noChatModel = added.length > 0 && !added.some((a) => a.pools.length > 0);
  const field = (key: keyof typeof form) => ({ value: form[key], disabled: !current || busy, onChange: (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value }) });
  return (
    <form className="step" aria-labelledby="s-models" onSubmit={(e) => { e.preventDefault(); if (current && !busy) void (adding ? add() : onNext(noChatModel)); }}>
      <h2 className="eyebrow" id="s-models">Models</h2>
      {added.length > 0 && (
        <ul className="plain setup-added">
          {added.map((a) => (
            <li key={a.ep.id}>
              <span className="line">
                <span className={`dot ${a.model ? "up" : "away"}`} aria-hidden="true" /><b>{a.ep.name}</b>
                <span className={`kind ${a.ep.kind} small`}>{a.ep.kind}</span>
                {a.model && <span className="muted small">· {a.pools.length === 2 ? "General and Private" : a.pools[0] === "general" ? "General" : a.pools[0] === "private" ? "Private" : "Not in use"}</span>}
              </span>
              {a.model
                ? <span className="sub mono small">{a.model}</span>
                : <span className="sub small">
                    <span className="warn-text">{a.ep.api === "host" ? "No chat model. Download one in Models → Downloads." : "No conversation model selected."}</span>
                    {current && !adding && <> <button type="button" className="link" disabled={busy}
                      onClick={() => void run(async () => assign(await post<EndpointInfo>(u(userId, "endpoints", a.ep.id, "discover"))))}>Read its models</button></>}
                  </span>}
              {a.ep.fingerprint && <span className="sub fp small"><span className="muted">fingerprint</span> <span className="mono">{a.ep.fingerprint}</span></span>}
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <>
          <div className="seg" role="group" aria-label="Kind">
            {(["host", "local", "cloud"] as const).map((k) => (
              <button key={k} type="button" title={KIND_TIP[k]} aria-description={KIND_TIP[k]} aria-pressed={kind === k} disabled={!current || busy} onClick={() => setKind(k)}>
                {k === "host" ? "Model host" : k === "local" ? "Local endpoint" : "Cloud endpoint"}
              </button>
            ))}
          </div>
          <label className="field"><span>Name</span><input {...field("name")} /></label>
          {kind === "host" ? (
            <>
              <label className="field"><span>Addresses</span><textarea className="mono" rows={3} autoCapitalize="none" placeholder={"192.168.1.40\nblackwell.tailnet.ts.net"} {...field("addresses")} /></label>
              <label className="field"><span>Pairing code</span><input className="mono" autoComplete="off" autoCapitalize="none" {...field("code")} /></label>
            </>
          ) : (
            <>
              <label className="field"><span>OpenAI-compatible URL</span><input className="mono" inputMode="url" autoCapitalize="none" placeholder={kind === "cloud" ? "https://api.openai.com/v1" : "http://192.168.1.50:1234/v1"} {...field("baseUrl")} /></label>
              <label className="field"><span>API key</span><input type="password" autoComplete="off" placeholder={kind === "local" ? "None for most local endpoints" : undefined} {...field("apiKey")} /></label>
            </>
          )}
        </>
      )}
      {current && <ErrorText error={error?.message} />}
      {current && (adding ? (
        <div className="row model-actions">
          {added.length
            ? <button type="button" className="link" disabled={busy} onClick={() => setAdding(false)}>Cancel</button>
            : <button type="button" className="link" disabled={busy} onClick={() => onNext(false)}>Skip</button>}
          <button className="primary" disabled={busy || !ready}>{kind === "host" ? "Pair" : "Add"}</button>
        </div>
      ) : (
        <div className="row model-actions">
          <button type="button" className="link" disabled={busy} onClick={() => setAdding(true)}>Add another</button>
          <button className="primary" disabled={busy}>Continue</button>
        </div>
      ))}
      {!current && !added.length && <span className="state-word muted">Skipped</span>}
    </form>
  );
}

/** Done: the facts that matter now, and Start a chat. */
function DoneStep({ userId, login, unlocked, notSaved, noChatModel, onDone }: { userId: string; login: string; unlocked: boolean; notSaved: boolean; noChatModel: boolean; onDone: () => void }) {
  const [access, setAccess] = useState<WebAccess>();
  const [tn, setTn] = useState<Tailnet>();
  useEffect(() => {
    get<WebAccess>(u(userId, "admin", "web-access")).then(setAccess, () => {});
    get<Tailnet>(u(userId, "admin", "tailnet")).then(setTn, () => {});
  }, [userId]);
  const addresses = [
    ...(access?.tailnet ? [`https://${access.tailnet.dnsName}`] : []),
    ...(access?.direct ? access.direct.addresses.map((a) => `https://${a.includes(":") ? `[${a}]` : a}:${access.direct!.port}`) : []),
  ];
  return (
    <section className="step" aria-labelledby="s-done">
      <h2 className="eyebrow" id="s-done">Done</h2>
      <dl className="facts">
        <dt>Address{addresses.length === 1 ? "" : "es"}</dt><dd className="mono">{addresses.length ? addresses.map((a) => <div key={a}>{a}</div>) : window.location.origin}</dd>
        {access?.direct && access.direct.addresses.length > 0 && <><dt>Fingerprint</dt><dd className="mono small">{access.direct.fingerprint}</dd></>}
        <dt>Administrator</dt><dd className="mono">{login}</dd>
        {tn?.state === "connected" && <><dt>Tailnet</dt><dd className="mono">{tn.tailnet}{tn.dnsName ? ` · ${tn.dnsName}` : ""}</dd></>}
      </dl>
      {noChatModel && <p className="warn-text">Choose a conversation model in Models → Tasks before starting a chat.</p>}
      {notSaved && <p className="warn-text">The passphrase couldn't be saved.</p>}
      {(!unlocked || notSaved) && <p>The server starts locked after each restart, until the passphrase is entered.</p>}
      <div className="row"><button type="button" className="primary" onClick={onDone}>Start a chat</button></div>
    </section>
  );
}
