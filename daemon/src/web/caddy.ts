import { request } from "node:http";
import { provider } from "./providers.ts";

// The built-in Caddy: lyricad writes its whole JSON config through the admin
// API on a Unix socket. Caddy saves what it was given (`--resume`), so it keeps
// serving while lyricad is locked.

export const STAGING_CA = "https://acme-staging-v02.api.letsencrypt.org/directory";

export interface CaddySite {
  /** Lyrica's name, e.g. lyrica.example.net. */
  name: string;
  /** Host addresses to serve HTTPS on (Tailscale and/or LAN). */
  addresses: string[];
  /** HTTPS port; 443 outside tests. */
  port: number;
  provider: string;
  credentials: Record<string, string>;
  email?: string;
  staging: boolean;
  /** lyricad's own port on 127.0.0.1. */
  upstream: number;
}

/**
 * The server's ts.net name beside the custom name (Tailnet name on): Caddy serves it
 * on the same listeners with its tailnet certificate, to lyricad's serve port,
 * as `tailscale serve` does in the Tailnet mode. Both names then share 443 on
 * the server's tailnet address, which the harness's tailscaled hands to Caddy on 127.0.0.1.
 */
export interface CaddyTailnet {
  name: string;
  /** lyricad's serve port on 127.0.0.1. */
  upstream: number;
  cert: string;
  key: string;
}

export interface CaddyPaths {
  /** The admin socket, e.g. /run/lyrica-caddy/admin.sock. Caddy keeps it group-only (0660). */
  socket: string;
  /** Where Caddy writes TLS errors, for the status page. */
  tlsLog: string;
}

/** Caddy's config with no site: the admin socket only. Loaded in external mode. */
export function adminOnly(paths: CaddyPaths): Record<string, unknown> {
  return { admin: { listen: `unix/${paths.socket}|0660` } };
}

function issuer(site: CaddySite): Record<string, unknown> {
  const p = provider(site.provider);
  const dns: Record<string, string> = { name: p.id };
  for (const f of p.fields) {
    const value = site.credentials[f.name];
    if (value) dns[f.name] = value;
  }
  const out: Record<string, unknown> = { module: "acme", challenges: { dns: { provider: dns } } };
  if (site.email) out.email = site.email;
  if (site.staging) out.ca = STAGING_CA;
  return out;
}

/**
 * Caddy's whole config for Lyrica's site: HTTPS on the chosen addresses and
 * on 127.0.0.1, DNS-01, and a reverse proxy to lyricad. While the name changes, the old
 * site comes along (`also`), so the old name keeps working until the new one
 * has its certificate.
 */
export function caddyConfig(site: CaddySite, paths: CaddyPaths, also: CaddySite[] = [], tailnet?: CaddyTailnet): Record<string, unknown> {
  const sites = [site, ...also];
  const proxy = (name: string, upstream: number) => ({
    match: [{ host: [name] }],
    handle: [{ handler: "reverse_proxy", upstreams: [{ dial: `127.0.0.1:${upstream}` }], flush_interval: -1 }],
    terminal: true,
  });
  return {
    ...adminOnly(paths),
    logging: {
      logs: {
        // Never to stderr and the journal: a DNS plugin may put its token in an error.
        default: { exclude: ["tls"] },
        // TLS errors (a failed ACME order, a refused DNS token) go to a file only lyricad's group can read, for the status page.
        "lyrica-tls": {
          writer: { output: "file", filename: paths.tlsLog, mode: "0640", roll_size_mb: 1, roll_keep: 1 },
          encoder: { format: "json" },
          level: "ERROR",
          include: ["tls"],
        },
      },
    },
    apps: {
      http: {
        servers: {
          lyrica: {
            // 127.0.0.1 too: the userspace tailscaled hands a connection to the server's own tailnet address,
            // on a port it doesn't serve itself, to the same port here, so a name whose DNS record
            // points at the server's tailnet address reaches Caddy. Never a wildcard: that would be every interface.
            listen: [...new Set(sites.flatMap((s) => [...s.addresses, "127.0.0.1"].map((a) => `${a}:${s.port}`)))],
            // No HTTP/3. Caddy's QUIC finds its packet size on the loopback leg and grows to about
            // 1450 bytes, which the deployment's userspace tailscaled splits into IP fragments to fit
            // the tailnet's 1280. On a relayed path that drops packets, the split ones kept being
            // lost and the browser's one connection to the name stalled, reloads included. Its TCP
            // segments already fit 1280, so HTTP/2 doesn't stall.
            protocols: ["h1", "h2"],
            routes: [...sites.map((s) => proxy(s.name, s.upstream)), ...(tailnet ? [proxy(tailnet.name, tailnet.upstream)] : [])],
            // HTTPS only: no listener on port 80 for redirects. The ts.net name's certificate comes from the harness's tailscaled, never ACME.
            automatic_https: { disable_redirects: true, ...(tailnet ? { skip_certificates: [tailnet.name] } : {}) },
          },
        },
      },
      tls: {
        automation: { policies: sites.map((s) => ({ subjects: [s.name], issuers: [issuer(s)] })) },
        ...(tailnet ? { certificates: { load_pem: [{ certificate: tailnet.cert, key: tailnet.key, tags: ["tailnet"] }] } } : {}),
      },
    },
  };
}

/** Caddy's admin API over its Unix socket. */
export class CaddyAdmin {
  constructor(readonly socket: string, private readonly timeoutMs = 15_000) {}

  /** The running config, or undefined if Caddy doesn't answer. */
  async config(): Promise<unknown> {
    try {
      const r = await this.call("GET", "/config/");
      return r.status === 200 ? JSON.parse(r.body || "null") : undefined;
    } catch {
      return undefined;
    }
  }

  /** Replaces the whole config. Caddy keeps the old one if the new one fails to start. */
  async load(config: unknown): Promise<void> {
    const r = await this.call("POST", "/load", JSON.stringify(config));
    if (r.status !== 200) throw new Error(`Caddy refused the config: ${caddyError(r.body)}`);
  }

  private call(method: string, path: string, body?: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath: this.socket, method, path, timeout: this.timeoutMs,
        headers: { host: "lyricad", ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}) },
      }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
      });
      req.on("timeout", () => req.destroy(new Error("Caddy didn't answer")));
      req.on("error", reject);
      req.end(body);
    });
  }
}

function caddyError(body: string): string {
  try {
    return (JSON.parse(body) as { error?: string }).error ?? body;
  } catch {
    return body.trim() || "no reason given";
  }
}
