// Administration: how Lyrica is reached, through the built-in Caddy or a proxy elsewhere.
import { useEffect, useState } from "react";
import {
  get, put, u,
  type WebAccess, type WebAccessChange, type WebAccessSnippet, type WebAccessStatus, type WebMode,
} from "./api.ts";
import { agentName } from "./name.ts";
import { ErrorText, Switch, useAction, useLoad } from "./ui.tsx";

const MODES: { mode: WebMode; label: string; hint: () => string }[] = [
<<<<<<< HEAD
  { mode: "off", label: "Only this machine", hint: () => `Nothing listens beyond 127.0.0.1. While ${agentName()} is on a tailnet, its devices still reach that port at her tailnet address, where nobody can log in.` },
  { mode: "direct", label: "Direct", hint: () => `${agentName()}'s own HTTPS on this machine's addresses, with a certificate she made; a browser trusts it once by its fingerprint.` },
  { mode: "tailnet", label: "Tailnet", hint: () => `HTTPS at ${agentName()}'s tailnet name through Tailscale, for every device on the tailnet.` },
  { mode: "builtin", label: "Built-in Caddy", hint: () => `${agentName()} runs Caddy on the addresses you pick, with a certificate for your hostname from a DNS challenge.` },
=======
  { mode: "off", label: "Only this machine", hint: () => `Nothing listens beyond 127.0.0.1. On a tailnet, its devices still reach that port at the server's tailnet address, where nobody can log in.` },
  { mode: "direct", label: "Direct", hint: () => `Built-in HTTPS on this machine's addresses, with a self-made certificate; a browser trusts it once by its fingerprint.` },
  { mode: "tailnet", label: "Tailnet", hint: () => `HTTPS at the server's tailnet name through Tailscale, for every device on the tailnet.` },
  { mode: "builtin", label: "Built-in Caddy", hint: () => `Runs Caddy on the chosen addresses, with a certificate for the hostname from a DNS challenge.` },
>>>>>>> origin/main
  { mode: "external", label: "A proxy elsewhere", hint: () => "Another machine's proxy forwards to an address here." },
];
/** Modes with a hostname of the user's own. */
const NAMED: WebMode[] = ["builtin", "external"];

export function WebAccessSection({ userId }: { userId: string }) {
  const path = u(userId, "admin", "web-access");
  const access = useLoad(() => get<WebAccess>(path), [path]);
  const status = useLoad(() => get<WebAccessStatus>(`${path}/status`), [path]);
  if (!access.data) return <ErrorText error={access.error} />;
  return (
    <>
      <WebAccessForm key={JSON.stringify(access.data)} path={path} access={access.data}
        onSaved={(a) => { access.set(a); status.reload(); }} />
      <Status status={status.data} error={status.error} onRefresh={status.reload}
        staging={access.data.mode === "builtin" && !!access.data.builtin?.staging} />
      {access.data.mode === "external" && <Snippet path={path} />}
    </>
  );
}

function WebAccessForm({ path, access, onSaved }: { path: string; access: WebAccess; onSaved: (a: WebAccess) => void }) {
  const [mode, setMode] = useState(access.mode);
  const [name, setName] = useState(access.name);
  const b = access.builtin;
  const [addresses, setAddresses] = useState<string[]>(b?.addresses ?? []);
  const [provider, setProvider] = useState(b?.provider ?? access.providers[0]?.id ?? "");
  const [credentials, setCredentials] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(b?.credentials ?? {}).flatMap(([k, v]) => (v.value !== undefined ? [[k, v.value]] : []))));
  const [email, setEmail] = useState(b?.email ?? "");
  const [staging, setStaging] = useState(b?.staging ?? false);
  // On while Tailnet is: switching from Tailnet to Built-in keeps her ts.net name unless it's turned off.
  const [tailnet, setTailnet] = useState(access.tailnet !== null);
  const e = access.external;
  const [extAddress, setExtAddress] = useState(e?.address ?? access.addresses[0]?.address ?? "");
  const [port, setPort] = useState(String(e?.port ?? 8443));
  const [proxies, setProxies] = useState((e?.proxies ?? []).join(", "));
  const [proxyPort, setProxyPort] = useState(String(e?.proxyPort ?? 443));
  const [run, busy, error] = useAction();
  const elapsed = useElapsed(busy);
  const chosen = access.providers.find((p) => p.id === provider);
  const saved = (field: string) => b?.provider === provider && b.credentials[field]?.set;

  const save = () => run(async () => {
    const change: WebAccessChange = { mode, ...(NAMED.includes(mode) && { name: name.trim() }) };
    if (mode === "builtin") {
      // Secret fields left empty keep their saved values.
      const creds = Object.fromEntries(Object.entries(credentials).filter(([, v]) => v !== ""));
      change.builtin = { addresses, provider, credentials: creds, ...(email && { email }), staging };
      change.tailnet = tailnet;
    }
    if (mode === "external") {
      change.external = {
        address: extAddress, port: Number(port), proxyPort: Number(proxyPort),
        proxies: proxies.split(/[\s,]+/).filter(Boolean),
      };
    }
    onSaved(await put<WebAccess>(path, change));
  });

  return (
    <form className="stack" onSubmit={(ev) => { ev.preventDefault(); void save(); }}>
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
          <dt>Name</dt><dd>{access.tailnet ? <span className="mono">https://{access.tailnet.dnsName}</span> : <span className="muted">Not on a tailnet yet: join one under Tailnet first.</span>}</dd>
          {access.tailnet && <><dt>Certificate</dt><dd>{access.tailnet.certificates ? "From Tailscale" : "Not issued yet"}</dd></>}
        </dl>
      )}

      {NAMED.includes(mode) && (
        <label className="field"><span>Hostname</span>
          <input value={name} placeholder="lyrica.example.net" autoCapitalize="none" disabled={busy} onChange={(ev) => setName(ev.target.value)} />
          <small className="muted">The address opened in the browser, for example lyrica.example.net. {mode === "external"
            ? "Its DNS record should point at the proxy."
<<<<<<< HEAD
            : `Its DNS record should point at one of the addresses under Serve on, or at ${agentName()}'s tailnet address.`}</small>
=======
            : `Its DNS record should point at one of the addresses under Serve on, or at the server's tailnet address.`}</small>
>>>>>>> origin/main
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
<<<<<<< HEAD
            hint={`Keeps ${access.tailnet ? `https://${access.tailnet.dnsName}` : `${agentName()}'s tailnet name`} working through Tailscale beside this hostname. Needs her to be on a tailnet with MagicDNS and HTTPS certificates.`}
=======
            hint={`Keeps ${access.tailnet ? `https://${access.tailnet.dnsName}` : "the server's tailnet name"} working through Tailscale beside this hostname. Needs a tailnet with MagicDNS and HTTPS certificates.`}
>>>>>>> origin/main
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
      <div className="row"><button className="primary" disabled={busy || (NAMED.includes(mode) && !name.trim())}>Apply</button></div>
    </form>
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
<<<<<<< HEAD
              <dd>{!status.caddy.answers ? "Not answering" : !status.caddy.configured ? "Running without a site: its saved setup couldn't load" : status.caddy.applied ? `Running ${agentName()}'s setup` : "Running a different setup"}</dd>
=======
              <dd>{!status.caddy.answers ? "Not answering" : !status.caddy.configured ? "Running without a site: its saved setup couldn't load" : status.caddy.applied ? "Running this server's setup" : "Running a different setup"}</dd>
>>>>>>> origin/main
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
<<<<<<< HEAD
                : <><span className="mono">{status.dns.addresses.join(", ")}</span>{status.dns.tailnet === "forwarded" ? <span className="muted"> · {agentName()}'s tailnet address</span>
=======
                : <><span className="mono">{status.dns.addresses.join(", ")}</span>{status.dns.tailnet === "forwarded" ? <span className="muted"> · the server's tailnet address</span>
>>>>>>> origin/main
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
