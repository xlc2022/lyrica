// Administration: how Lyrica is reached, through the built-in Caddy or a proxy elsewhere.
import { useEffect, useState } from "react";
import {
  get, put, u,
  type Tailnet, type WebAccess, type WebAccessChange, type WebAccessSnippet, type WebAccessStatus, type WebMode,
} from "./api.ts";
import { agentName } from "./name.ts";
import { ConfirmDialog, ErrorText, Switch, useAction, useLoad } from "./ui.tsx";

const MODES: { mode: WebMode; label: string; hint: () => string }[] = [
  { mode: "off", label: "Only this machine", hint: () => `Nothing listens beyond 127.0.0.1. On a tailnet, its devices still reach that port at the server's tailnet address, where nobody can log in.` },
  { mode: "direct", label: "Direct", hint: () => `Built-in HTTPS on this machine's addresses, with a self-made certificate; a browser trusts it once by its fingerprint.` },
  { mode: "tailnet", label: "Tailnet", hint: () => `HTTPS at the server's tailnet name through Tailscale, for every device on the tailnet.` },
  { mode: "builtin", label: "Built-in Caddy", hint: () => `Runs Caddy on the chosen addresses, with a certificate for the hostname from a DNS challenge.` },
  { mode: "external", label: "A proxy elsewhere", hint: () => "Another machine's proxy forwards to an address here." },
];
/** Modes with a hostname of the user's own. */
const NAMED: WebMode[] = ["builtin", "external"];

export function WebAccessSection({ userId }: { userId: string }) {
  const path = u(userId, "admin", "web-access");
  const access = useLoad(() => get<WebAccess>(path), [path]);
  const status = useLoad(() => get<WebAccessStatus>(`${path}/status`), [path]);
  // The server's ts.net name while Tailnet is off, for the confirm before switching to it.
  const tailnet = useLoad(() => get<Tailnet>(u(userId, "admin", "tailnet")), [userId]);
  if (!access.data) return <ErrorText error={access.error} />;
  return (
    <>
      <WebAccessForm key={JSON.stringify(access.data)} path={path} access={access.data} status={status.data}
        tsName={access.data.tailnet?.dnsName ?? tailnet.data?.dnsName}
        onSaved={(a) => { access.set(a); status.reload(); }} />
      <Status status={status.data} error={status.error} onRefresh={status.reload}
        staging={access.data.mode === "builtin" && !!access.data.builtin?.staging} />
      {access.data.mode === "external" && <Snippet path={path} />}
    </>
  );
}

/** One https address, an IPv6 one in brackets, as a browser writes its origin. */
const origin = (host: string, port?: number) => `https://${host.includes(":") ? `[${host}]` : host}${port && port !== 443 ? `:${port}` : ""}`;

/** The addresses that answer now: Direct's as status reads them (it stays on beside a Tailnet whose name couldn't be checked). */
function answering(access: WebAccess, status?: WebAccessStatus): string[] {
  const dir = status?.direct ? status.direct.listening.map((a) => origin(a, status.direct!.port))
    : access.mode === "direct" && access.direct ? access.direct.addresses.map((a) => origin(a, access.direct!.port)) : [];
  return [...dir, ...(access.tailnet ? [origin(access.tailnet.dnsName)] : []), ...(NAMED.includes(access.mode) && access.name ? [origin(access.name)] : [])];
}

/** The addresses a change would serve. */
function serving(access: WebAccess, change: WebAccessChange, tsName?: string): string[] {
  const ts = tsName ? [origin(tsName)] : [];
  switch (change.mode) {
    case "direct": return access.direct ? access.direct.addresses.map((a) => origin(a, access.direct!.port)) : [];
    case "tailnet": return ts;
    case "builtin": return [origin(change.name ?? ""), ...(change.tailnet ? ts : [])];
    case "external": return [origin(change.name ?? "")];
    default: return [];
  }
}

const list = (xs: string[]) => xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/** The confirm before a change stops an address that answers now, or none when nothing is lost. */
function lossWarning(access: WebAccess, status: WebAccessStatus | undefined, change: WebAccessChange, here: string, tsName?: string) {
  const next = serving(access, change, tsName);
  const lost = answering(access, status).filter((a) => !next.includes(a));
  if (!lost.length) return null;
  const switching = change.mode !== access.mode;
  const label = MODES.find((m) => m.mode === change.mode)!.label;
  const directLost = !!(status?.direct?.listening.length || access.mode === "direct") && change.mode !== "direct";
  // Tailnet turns Direct off only once the tailnet name answers from this machine.
  const once = directLost && change.mode === "tailnet" ? ` once ${origin(tsName ?? "")} answers` : "";
  const was = directLost ? "Direct" : switching && access.mode !== "external" ? MODES.find((m) => m.mode === access.mode)!.label : "";
  return {
    title: switching ? `Switch to ${label}?` : "Apply the change?",
    confirm: switching ? "Switch" : "Apply",
    sentence: [
      was && `This will turn off ${was}${once}.`,
      `${list(lost)} will ${once ? "then " : ""}stop answering.`,
      lost.includes(here) && "This page will lose its connection.",
    ].filter(Boolean).join(" "),
  };
}

function WebAccessForm({ path, access, status, tsName, onSaved }: { path: string; access: WebAccess; status?: WebAccessStatus; tsName?: string; onSaved: (a: WebAccess) => void }) {
  const [mode, setMode] = useState(access.mode);
  const [name, setName] = useState(access.name);
  const b = access.builtin;
  // Only addresses the machine still has: a saved one it lost isn't shown, and the server refuses it.
  const here = access.addresses.map((a) => a.address);
  const [addresses, setAddresses] = useState<string[]>(() => (b?.addresses ?? []).filter((a) => here.includes(a)));
  const [provider, setProvider] = useState(b?.provider ?? access.providers[0]?.id ?? "");
  const [credentials, setCredentials] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(b?.credentials ?? {}).flatMap(([k, v]) => (v.value !== undefined ? [[k, v.value]] : []))));
  const [email, setEmail] = useState(b?.email ?? "");
  const [staging, setStaging] = useState(b?.staging ?? false);
  // On while Tailnet is: switching from Tailnet to Built-in keeps the server's ts.net name unless it's turned off.
  const [tailnet, setTailnet] = useState(access.tailnet !== null);
  const e = access.external;
  const [extAddress, setExtAddress] = useState(e && here.includes(e.address) ? e.address : here[0] ?? "");
  const [port, setPort] = useState(String(e?.port ?? 8443));
  const [proxies, setProxies] = useState((e?.proxies ?? []).join(", "));
  const [proxyPort, setProxyPort] = useState(String(e?.proxyPort ?? 443));
  const [run, busy, error] = useAction();
  const elapsed = useElapsed(busy);
  const chosen = access.providers.find((p) => p.id === provider);
  const saved = (field: string) => b?.provider === provider && b.credentials[field]?.set;

  const [warning, setWarning] = useState<{ title: string; confirm: string; sentence: string; change: WebAccessChange } | null>(null);

  const changeOf = (): WebAccessChange => {
    const change: WebAccessChange = { mode, ...(NAMED.includes(mode) && { name: name.trim() }) };
    if (mode === "builtin") {
      // Secret fields left empty keep their saved values; another field left empty is cleared.
      const creds = Object.fromEntries(Object.entries(credentials).filter(([k, v]) => v !== "" || !chosen?.fields.find((f) => f.name === k)?.secret));
      change.builtin = { addresses, provider, credentials: creds, ...(email && { email }), staging };
      change.tailnet = tailnet;
    }
    if (mode === "external") {
      change.external = {
        address: extAddress, port: Number(port), proxyPort: Number(proxyPort),
        proxies: proxies.split(/[\s,]+/).filter(Boolean),
      };
    }
    return change;
  };
  const save = (change: WebAccessChange) => run(async () => { onSaved(await put<WebAccess>(path, change)); });
  const apply = () => {
    const change = changeOf();
    const w = lossWarning(access, status, change, location.origin, tsName);
    if (w) setWarning({ ...w, change });
    else void save(change);
  };

  return (
    <>
    <form className="stack" onSubmit={(ev) => { ev.preventDefault(); apply(); }}>
      <fieldset className="group" disabled={busy}>
        <legend>How {agentName()} is reached</legend>
        {MODES.map((m) => (
          <label key={m.mode} className="switch">
            <input type="radio" name="web-mode" checked={mode === m.mode} onChange={() => setMode(m.mode)} />
            <span>{m.label}</span>
            <small>{m.hint()}</small>
          </label>
        ))}
      </fieldset>

      {mode === "direct" && (
        <dl className="facts" aria-label="Direct">
          <dt>Addresses</dt><dd>{access.direct ? access.direct.addresses.map((a) => <div key={a} className="mono">https://{a.includes(":") ? `[${a}]` : a}:{access.direct!.port}</div>) : <span className="muted">This machine has no LAN or Tailscale address.</span>}</dd>
          {access.direct && <><dt>Fingerprint</dt><dd className="mono small">{access.direct.fingerprint}</dd></>}
        </dl>
      )}
      {mode === "tailnet" && (
        <dl className="facts" aria-label="Tailnet">
          <dt>Name</dt><dd>{tsName ? <span className="mono">https://{tsName}</span> : <span className="muted">Not on a tailnet yet: join one under Tailnet first.</span>}</dd>
          {access.tailnet && <><dt>Certificate</dt><dd>{access.tailnet.certificates ? "From Tailscale" : "Not issued yet"}</dd></>}
        </dl>
      )}

      {NAMED.includes(mode) && (
        <label className="field"><span>Hostname</span>
          <input value={name} placeholder="lyrica.example.net" autoCapitalize="none" disabled={busy} onChange={(ev) => setName(ev.target.value)} />
          <small className="muted">The address opened in the browser, for example lyrica.example.net. {mode === "external"
            ? "Its DNS record should point at the proxy."
            : `Its DNS record should point at one of the addresses under Serve on, or at the server's tailnet address.`}</small>
        </label>
      )}

      {mode === "builtin" && (
        <fieldset className="group" disabled={busy}>
          <legend>Built-in Caddy</legend>
          <div className="field"><span>Serve on</span>
            {access.addresses.map((a) => (
              <label key={a.address} className="check">
                <input type="checkbox" checked={addresses.includes(a.address)}
                  onChange={(ev) => setAddresses(ev.target.checked ? [...addresses, a.address] : addresses.filter((x) => x !== a.address))} />
                <code>{a.address}</code> <span className="muted">{a.kind === "tailscale" ? "Tailscale" : "LAN"} · {a.interface}</span>
              </label>
            ))}
            {!access.addresses.length && <span className="muted small">This machine has no Tailscale or LAN address.</span>}
          </div>
          <Switch label="Tailnet name"
            hint={`Keeps ${access.tailnet ? `https://${access.tailnet.dnsName}` : "the server's tailnet name"} working through Tailscale beside this hostname. Needs a tailnet with MagicDNS and HTTPS certificates.`}
            checked={tailnet} onChange={setTailnet} />
          <label className="field"><span>DNS provider</span>
            <select value={provider} onChange={(ev) => { setProvider(ev.target.value); setCredentials({}); }}>
              {access.providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          {chosen?.fields.map((f) => (
            <label key={f.name} className="field"><span>{f.label}{f.optional && " (optional)"}</span>
              <input type={f.secret ? "password" : "text"} autoComplete="off" value={credentials[f.name] ?? ""}
                placeholder={f.secret && saved(f.name) ? "Saved; leave empty to keep it" : ""}
                onChange={(ev) => setCredentials({ ...credentials, [f.name]: ev.target.value })} />
            </label>
          ))}
          {chosen?.hint && <p className="muted small">{chosen.hint}</p>}
          <label className="field"><span>Email for certificate warnings (optional)</span>
            <input type="email" value={email} onChange={(ev) => setEmail(ev.target.value)} />
            <small className="muted">Let's Encrypt may write to this address if a certificate can't be renewed. It isn't used for anything else.</small>
          </label>
          <details className="advanced" open={staging || undefined}>
            <summary>Advanced</summary>
            <Switch label="Test with untrusted certificates"
              hint="Uses Let's Encrypt's test service, for trying out DNS settings: much higher rate limits, but browsers won't trust its certificates."
              checked={staging} onChange={setStaging} />
          </details>
        </fieldset>
      )}

      {mode === "external" && (
        <fieldset className="group" disabled={busy}>
          <legend>Proxy elsewhere</legend>
          <label className="field"><span>Listen for the proxy on</span>
            <select value={extAddress} onChange={(ev) => setExtAddress(ev.target.value)}>
              {access.addresses.map((a) => <option key={a.address} value={a.address}>{a.address} ({a.kind === "tailscale" ? "Tailscale: plain HTTP" : "LAN: HTTPS"})</option>)}
            </select>
          </label>
          <div className="row wrap">
            <label className="field narrow"><span>Port</span><input inputMode="numeric" value={port} onChange={(ev) => setPort(ev.target.value)} /></label>
            <label className="field narrow"><span>Proxy's HTTPS port</span><input inputMode="numeric" value={proxyPort} onChange={(ev) => setProxyPort(ev.target.value)} /></label>
          </div>
          <label className="field"><span>Proxy addresses</span>
            <input value={proxies} placeholder="192.168.1.10" onChange={(ev) => setProxies(ev.target.value)} />
            <small className="muted">Only these may connect, and only their X-Forwarded-For is trusted.</small>
          </label>
          {e?.https && e.fingerprint && (
            <div className="field"><span>Certificate for the proxy to pin</span>
              <code className="url">{e.fingerprint}</code>
              {e.pem && <textarea readOnly rows={4} value={e.pem} onFocus={(ev) => ev.target.select()} />}
            </div>
          )}
        </fieldset>
      )}

      <ErrorText error={error} />
      {busy && <p className="muted" role="status">Applying… {elapsed} s. A new hostname can take up to 90 s while its certificate is checked; the old setup keeps running until then.</p>}
      <div className="row"><button className="primary" disabled={busy || (NAMED.includes(mode) && !name.trim()) || (mode === "tailnet" && !tsName)}>Apply</button></div>
    </form>
    {warning && (
      <ConfirmDialog title={warning.title} sentence={warning.sentence} confirm={warning.confirm}
        onCancel={() => setWarning(null)} onConfirm={() => { setWarning(null); void save(warning.change); }} />
    )}
    </>
  );
}

function useElapsed(running: boolean) {
  const [s, setS] = useState(0);
  useEffect(() => {
    if (!running) return;
    setS(0);
    const t = setInterval(() => setS((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [running]);
  return s;
}

function Status({ status, error, onRefresh, staging }: { status?: WebAccessStatus; error: string; onRefresh: () => void; staging: boolean }) {
  return (
    <section className="stack sub-card" aria-label="Web access status">
      <div className="row between"><h3>Status</h3><button type="button" onClick={onRefresh}>Check again</button></div>
      <ErrorText error={error} />
      {staging && <p className="warn-text" role="status">Testing with untrusted certificates: browsers will warn about this hostname until it is turned off under Advanced.</p>}
      {status && (
        <dl className="facts">
          {status.name && NAMED.includes(status.mode) && <><dt>Hostname</dt><dd>{status.name}</dd></>}
          {status.caddy && (
            <>
              <dt>Caddy</dt>
              <dd>{!status.caddy.answers ? "Not answering" : !status.caddy.configured ? "Running without a site: its saved setup couldn't load" : status.caddy.applied ? "Running this server's setup" : "Running a different setup"}</dd>
            </>
          )}
          {status.certificate && (
            <>
              <dt>Certificate</dt>
              <dd>{"error" in status.certificate ? <span className="error">{status.certificate.error}</span>
                : `${status.certificate.subject}, from ${status.certificate.issuer}, until ${status.certificate.notAfter.slice(0, 10)}`} <span className="muted">(read at {status.certificate.address})</span></dd>
            </>
          )}
          {status.dns && (
            <>
              <dt>DNS record</dt>
              <dd>{"error" in status.dns ? <span className="error">{status.dns.error}</span>
                : <><span className="mono">{status.dns.addresses.join(", ")}</span>{status.dns.tailnet === "forwarded" ? <span className="muted"> · the server's tailnet address</span>
                  : status.dns.served ? "" : <span className="warn-text"> · isn't one of the addresses under Serve on</span>}</>}</dd>
            </>
          )}
          {status.lastAcmeError && (
            <>
              <dt>Last certificate error</dt>
              <dd className="error">{status.lastAcmeError.message} <span className="muted">({status.lastAcmeError.at.slice(0, 16).replace("T", " ")})</span></dd>
            </>
          )}
          {status.direct && (
            <>
              <dt>Direct</dt>
              <dd>{status.direct.listening.length ? status.direct.listening.map((a) => <div key={a} className="mono">https://{a.includes(":") ? `[${a}]` : a}:{status.direct!.port}</div>) : <span className="muted">Not listening</span>}</dd>
              <dt>Fingerprint</dt><dd className="mono small">{status.direct.fingerprint}</dd>
            </>
          )}
          {status.tailnet && (
            <>
              <dt>Tailnet</dt>
              <dd><span className="mono">https://{status.tailnet.dnsName}</span>{" "}{status.tailnet.answers ? <span className="status-word"><span className="dot up" />Answers</span> : <span className="error">{status.tailnet.error ?? "Doesn't answer yet"}</span>}</dd>
            </>
          )}
          {status.external && (
            <>
              <dt>For the proxy</dt>
              <dd>{status.external.listening ? "Listening" : "Not listening"} on {status.external.address}:{status.external.port}</dd>
            </>
          )}
          {status.mode === "off" && <><dt>Reachable</dt><dd>Only on this machine</dd></>}
        </dl>
      )}
    </section>
  );
}

function Snippet({ path }: { path: string }) {
  const snippet = useLoad(() => get<WebAccessSnippet>(`${path}/snippet`), [path]);
  return (
    <section className="stack sub-card" aria-label="Proxy configuration">
      <h3>For the proxy's Caddyfile</h3>
      <ErrorText error={snippet.error} />
      {snippet.data && <textarea readOnly rows={10} className="code" value={snippet.data.caddyfile} onFocus={(ev) => ev.target.select()} />}
    </section>
  );
}
