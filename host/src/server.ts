// host-api's two listeners and their routes.
// - TLS on 7443 (published on the LAN address as 7236): paired clients over
//   mutual TLS, pairing, and the dashboard behind its password.
// - Plain HTTP on 7080 (published on 127.0.0.1:7236): the dashboard at the
//   machine, accepted only from the address Docker's port publishing uses.
import { EngineChoice, engineOf } from "./engines.ts";
import { Folders } from "./folders.ts";
import { readFileSync, statfsSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { ApiAccess } from "./api-access.ts";
import { LoginLimit, Sessions, browserCheck, checkPassword, cookie, hashPassword } from "./dashboard-auth.ts";
import { HostError, invalid, notFound, onlyFields, readJson, refused, sendError, sendJson } from "./http.ts";
import { loadIdentity, type Identity } from "./identity.ts";
import type { Logger } from "./log.ts";
import { readMachine } from "./machine.ts";
import { PairingCodes, fingerprint } from "./pairing.ts";
import type { Downloads } from "./downloads.ts";
import type { Images } from "./images.ts";
import type { Runtime } from "./runtime.ts";
import { StateFile } from "./state.ts";
import { TEXT_STARTERS, listStarters, starterFiles, starterFolder, starterGroups } from "./text-starters.ts";
import { Updates } from "./updates.ts";

export interface HostOptions {
  dataDir: string;
  /** This host's name, shown to Lyrica and on the dashboard. */
  name: string;
  version: string;
  /** The commit this host runs, as install.sh recorded it. */
  commit?: string;
  /** The updater's inbox and status folders (README.md, "Updates"). */
  updateDir?: string;
  /** Host names and addresses the dashboard may be reached by over TLS. */
  names: string[];
  /** The host's Tailscale device name: `<name>.<tailnet>.ts.net` is ours too. */
  tailnetName?: string;
  /** Peer addresses the local listener accepts: Docker's gateway for the published loopback port. */
  localPeers: string[];
  /** The port API access's listener is published on, on the LAN (compose.lan.yaml). */
  apiLanPort?: number;
  /** The models folder inside the container, and as the host machine sees it. */
  modelsDir: string;
  modelsHostPath: string;
  /** Every models folder, the main one first (folders.ts); the main folder alone when left out. */
  folders?: Folders;
  log: Logger;
  now?: () => number;
}

// A request with a client certificate is Lyrica: paired, or "unpaired". One
// without is a browser: at the machine, signed in, or nobody yet.
type Access = "client" | "unpaired" | "local" | "password" | null;

const SESSION_COOKIE = "lyrica_host";
const LOCAL_NAMES = new Set(["127.0.0.1", "localhost", "::1"]);
const STATIC: Record<string, [string, string]> = {
  "/": ["dashboard.html", "text/html; charset=utf-8"],
  "/dashboard.js": ["dashboard.js", "text/javascript; charset=utf-8"],
  "/dashboard.css": ["dashboard.css", "text/css; charset=utf-8"],
  "/fonts/ibm-plex-sans-latin-400-normal.woff2": ["fonts/ibm-plex-sans-latin-400-normal.woff2", "font/woff2"],
  "/fonts/ibm-plex-sans-latin-600-normal.woff2": ["fonts/ibm-plex-sans-latin-600-normal.woff2", "font/woff2"],
  "/fonts/ibm-plex-mono-latin-400-normal.woff2": ["fonts/ibm-plex-mono-latin-400-normal.woff2", "font/woff2"],
};
const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const plainAddress = (a: string | undefined) => (a ?? "").replace(/^::ffff:/, "");

export class Host {
  readonly identity: Identity;
  readonly state: StateFile;
  readonly codes: PairingCodes;
  readonly sessions: Sessions;
  readonly tls: https.Server;
  readonly local: http.Server;
  runtime: Runtime | null = null;
  downloads: Downloads | null = null;
  images: Images | null = null;
  readonly updates: Updates;
  readonly engineChoice: EngineChoice;
  readonly apiAccess: ApiAccess;
  private readonly limit: LoginLimit;
  private readonly isOurs: (name: string) => boolean;

  readonly opts: HostOptions;
  /** The models folders: the runtime's once it runs, else the main folder alone. */
  get folders(): Folders {
    return this.runtime?.folders ?? this.opts.folders ?? new Folders([{ name: "Main", dir: this.opts.modelsDir, hostPath: this.opts.modelsHostPath }]);
  }
  private readonly machine = readMachine();

  constructor(opts: HostOptions) {
    this.opts = opts;
    const now = opts.now ?? Date.now;
    this.identity = loadIdentity(opts.dataDir, opts.name);
    this.state = new StateFile(opts.dataDir);
    this.updates = new Updates(opts.updateDir ?? "/update");
    this.engineChoice = new EngineChoice(opts.updateDir ?? "/update");
    this.codes = new PairingCodes(now);
    this.sessions = new Sessions(now);
    this.limit = new LoginLimit(now);
    const names = new Set(opts.names.map((n) => n.toLowerCase()));
    const tailnet = opts.tailnetName ? new RegExp(`^${opts.tailnetName.toLowerCase().replace(/[^a-z0-9-]/g, "")}\\.[a-z0-9-]+\\.ts\\.net$`) : null;
    this.isOurs = (name) => names.has(name) || !!tailnet?.test(name);
    this.tls = https.createServer(
      { key: this.identity.key, cert: this.identity.cert, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" },
      (req, res) => void this.handle(req, res, "tls"),
    );
    this.local = http.createServer((req, res) => void this.handle(req, res, "local"));
    this.apiAccess = new ApiAccess({
      dataDir: opts.dataDir, name: opts.name, names: opts.names, tailnetName: opts.tailnetName, lanPort: opts.apiLanPort ?? 7237,
      state: this.state, runtime: () => this.runtime, log: opts.log, now: opts.now,
    });
  }

  async listen(tlsPort: number, localPort: number, address = "0.0.0.0", apiPort = 7444): Promise<{ tls: number; local: number; api: number }> {
    await new Promise<void>((r) => this.tls.listen(tlsPort, address, r));
    await new Promise<void>((r) => this.local.listen(localPort, address, r));
    // API access's own listener, only while it is on (src/api-access.ts).
    const api = await this.apiAccess.open(apiPort, address);
    this.opts.log("listening", { tls: (this.tls.address() as AddressInfo).port, local: (this.local.address() as AddressInfo).port, fingerprint: this.identity.fingerprint });
    return { tls: (this.tls.address() as AddressInfo).port, local: (this.local.address() as AddressInfo).port, api };
  }

  async close(): Promise<void> {
    await this.apiAccess.close();
    this.downloads?.close();
    await this.runtime?.close();
    this.images?.close();
    this.tls.closeAllConnections();
    this.local.closeAllConnections();
    await Promise.all([new Promise((r) => this.tls.close(r)), new Promise((r) => this.local.close(r))]);
  }

  private clientFingerprint(req: IncomingMessage): string | null {
    const cert = (req.socket as TLSSocket).getPeerX509Certificate?.();
    return cert ? fingerprint(cert) : null;
  }

  private access(req: IncomingMessage, via: "tls" | "local"): Access {
    if (via === "local") return "local";
    const fp = this.clientFingerprint(req);
    if (fp) {
      const client = this.state.client(fp);
      if (!client) return "unpaired";
      this.seen(client.fingerprint, client.lastSeen);
      return "client";
    }
    return this.sessions.valid(cookie(req, SESSION_COOKIE)) ? "password" : null;
  }

  private seenUnsaved = -Infinity;

  /** Notes when a client was last seen, at most every five minutes. */
  private seen(fp: string, lastSeen: string | null): void {
    const now = (this.opts.now ?? Date.now)();
    if (lastSeen && now - Date.parse(lastSeen) < 5 * 60_000) return;
    if (now - this.seenUnsaved < 5 * 60_000) return;
    try {
      this.state.update((s) => {
        const c = s.clients.find((x) => x.fingerprint === fp);
        if (c) c.lastSeen = new Date(now).toISOString();
      });
    } catch (e) {
      // Only the time shown for the client: a full disk refuses no request over it.
      this.seenUnsaved = now;
      this.opts.log("last seen not saved", { error: (e as NodeJS.ErrnoException).code ?? "error" });
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse, via: "tls" | "local"): Promise<void> {
    try {
      if (via === "local" && !this.opts.localPeers.includes(plainAddress(req.socket.remoteAddress))) {
        res.socket?.destroy();
        return;
      }
      const url = new URL(req.url ?? "/", "http://host");
      const access = this.access(req, via);
      if (access !== "client" && access !== "unpaired") {
        const problem = browserCheck(req, via === "local" ? "http" : "https", via === "local" ? (n) => LOCAL_NAMES.has(n) : this.isOurs, !!STATIC[url.pathname]);
        if (problem) throw refused(problem);
      }
      await this.route(req, res, url, via, access);
    } catch (err) {
      if (err instanceof HostError && !res.headersSent) sendError(res, err);
      else {
        this.opts.log("error", { kind: err instanceof Error ? err.name : "unknown" });
        // An answer already begun can only be cut off.
        if (res.headersSent) res.destroy();
        else sendError(res, new HostError(500, "internal", "Something went wrong on the host."));
      }
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse, url: URL, via: "tls" | "local", access: Access): Promise<void> {
    const { pathname } = url;
    const method = req.method ?? "GET";

    if (pathname === "/serving-tips.js" && method === "GET") {
      // The serving settings' tooltips, shared with Lyrica's web interface, as the dashboard's TIPS.
      const tips = readFileSync(new URL("./dashboard/serving-tips.json", import.meta.url), "utf8").trim();
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS });
      res.end(`const TIPS = ${tips};\n`);
      return;
    }

    const page = STATIC[pathname];
    if (page && method === "GET") {
      res.writeHead(200, { "content-type": page[1], "cache-control": "no-store", ...SECURITY_HEADERS });
      res.end(readFileSync(new URL(`./dashboard/${page[0]}`, import.meta.url)));
      return;
    }

    if (pathname === "/pair/v1" && method === "POST") {
      if (via !== "tls") throw notFound();
      return this.pair(req, res);
    }

    if (pathname === "/dashboard/me" && method === "GET") {
      return sendJson(res, 200, { access, passwordSet: !!this.state.get().password, name: this.opts.name, fingerprint: this.identity.fingerprint });
    }
    if (pathname === "/dashboard/login" && method === "POST" && access !== "unpaired") return this.login(req, res, via);
    if (pathname === "/dashboard/logout" && method === "POST") {
      this.sessions.end(cookie(req, SESSION_COOKIE));
      return sendJson(res, 200, {}, { "set-cookie": `${SESSION_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict` });
    }

    if (access === "unpaired") throw new HostError(401, "unpaired", "This Lyrica server isn't paired with this host.");
    if (access === null) throw new HostError(401, "login", "Sign in to the dashboard first.");

    // A paired Lyrica server unpairs itself when it removes this host (PAIRING.md, "After pairing").
    if (pathname === "/pair/v1" && method === "DELETE") {
      if (access !== "client") throw refused("Only a paired Lyrica server can unpair itself. Revoke it under its name instead.");
      const fp = this.clientFingerprint(req)!;
      this.state.update((s) => {
        s.clients = s.clients.filter((c) => c.fingerprint !== fp);
      });
      this.opts.log("unpaired", { client: fp });
      return sendJson(res, 200, {});
    }

    // Dashboard-only: pairing codes, paired clients and the password.
    if (pathname.startsWith("/dashboard/")) {
      if (access === "client") throw refused("Only the host's dashboard can do this.");
      return this.dashboard(req, res, pathname, method, access);
    }

    if (pathname === "/host/v1/status" && method === "GET") return sendJson(res, 200, await this.status());
    if (pathname === "/host/v1/update" && method === "POST") {
      const body = await readJson(req);
      onlyFields(body, ["tag", "commit"]);
      const update = this.updates.request(body.tag, body.commit);
      this.opts.log("update requested", { tag: String(body.tag ?? "main"), commit: String(body.commit ?? "") });
      return sendJson(res, 202, { update });
    }
    if (pathname === "/host/v1/models-folder" && method === "POST") {
      const body = await readJson(req);
      onlyFields(body, ["path", "extra"]);
      const update = this.updates.requestModels(body.path, body.extra);
      this.opts.log("models folder requested", {});
      return sendJson(res, 202, { update });
    }
    if (pathname === "/host/v1/engines" && method === "POST") {
      const body = await readJson(req);
      onlyFields(body, ["engines"]);
      const engines = this.engineChoice.change(body.engines, this.runtime?.scheduler.installed ?? []);
      const update = engines ? this.updates.requestEngines(engines) : this.updates.status();
      // Skip, or the choice as it was, answers the first-run page too.
      if (!this.state.get().enginesAsked) this.state.update((s) => { s.enginesAsked = true; });
      if (engines) this.opts.log("engines requested", { engines: engines.join(",") });
      return sendJson(res, engines ? 202 : 200, { update });
    }
    // /v1 carries prompts: only a paired Lyrica server may use it.
    if (pathname.startsWith("/v1/") && access !== "client") throw refused("Only a paired Lyrica server can use /v1.");
    if (this.runtime && (await this.runtime.route(req, res, pathname, method, access === "client" ? this.clientFingerprint(req) : null))) return;
    if (pathname === "/host/v1/text-starters" && method === "GET") return sendJson(res, 200, { starters: await this.textStarters() });
    const starter = pathname.match(/^\/host\/v1\/text-starters\/([a-z0-9.-]{1,80})\/download$/);
    if (starter && method === "POST" && this.downloads) {
      const s = TEXT_STARTERS.find((x) => x.id === starter[1]);
      if (!s || !(await this.textStarters()).some((x) => x.id === s.id)) throw notFound();
      // Hugging Face's token, when Lyrica sends one, goes only to Hugging Face.
      const t = req.headers["x-hub-token"];
      const token = typeof t === "string" && t ? t : undefined;
      const body = await readJson(req);
      onlyFields(body, ["folder"]);
      const fetcher = this.downloads;
      const folder = starterFolder(s, this.runtime?.models.find((m) => m.id === s.model)?.folder, body.folder, (p) => fetcher.destination(p));
      const downloads: unknown[] = [];
      for (const part of starterGroups(s)) {
        const { repo, revision } = part;
        const files = starterFiles(part, await this.downloads.list("huggingface", repo, revision, token))
          .filter((f) => !fetcher.inFlight.has(`lyrica/huggingface/${repo}/${f}`));
        if (!files.length) continue;
        // Complete a partial assistant on its own drive, even if the weights are elsewhere.
        const dest = s.server === "vllm" && repo !== s.repo
          ? part.files.map((f) => fetcher.destination(`lyrica/huggingface/${repo}/${f}`)).find(Boolean) ?? folder : folder;
        const made = await this.downloads.request({ source: "huggingface", repo, revision, files, ...(dest === undefined ? {} : { folder: dest }) }, token);
        downloads.push(...made.downloads);
      }
      if (!downloads.length && (await this.textStarters()).find((x) => x.id === s.id)?.state === "available") {
        throw new HostError(409, "folder", "The files are downloaded but the host can’t load the set. Check that each repository is complete in one folder and scan again.");
      }
      this.opts.log("starter downloading", { starter: s.id, files: downloads.length });
      return sendJson(res, 202, { downloads });
    }
    if (this.downloads && (await this.downloads.route(req, res, url, method))) return;
    if (this.images && (await this.images.route(req, res, url, method))) return;
    throw notFound();
  }

  /** The engines that can be installed from here now: those this machine runs, where the choice isn't locked. */
  get installable(): ReadonlySet<string> {
    const choice = this.engineList((m) => m).engineChoice;
    return new Set(!choice || choice.locked ? [] : choice.engines.filter((e) => !e.installed && !e.reason).map((e) => e.id));
  }

  /** The text starters this host can serve, or could with an engine it can install, each with its state here (host/API.md, "Text starters"). */
  private async textStarters() {
    const status = await this.status();
    const projectors = new Set(this.runtime?.projectors.map((p) => p.path));
    return listStarters({ ...status, installable: [...this.installable], strataGpus: this.runtime?.scheduler.strataGpus } as Parameters<typeof listStarters>[0], this.runtime?.models ?? [], this.downloads?.inFlight ?? new Set(), projectors);
  }

  async status() {
    let free: number | null = null;
    try {
      const s = statfsSync(this.opts.modelsDir);
      free = s.bavail * s.bsize;
    } catch {}
    // Look up names at display time, even for models loaded before a rename.
    const named = <M extends { id: string }>(m: M): M & { name?: string } => {
      const name = this.images?.recipeName(m.id) ?? this.state.get().displayNames?.[m.id];
      return name ? { ...m, name } : m;
    };
    return {
      name: this.opts.name,
      version: this.opts.version,
      ...(this.opts.commit ? { commit: this.opts.commit } : {}),
      update: this.updates.status(),
      fingerprint: this.identity.fingerprint,
      state: this.runtime?.scheduler.runState ?? (this.state.get().paused ? "paused" : "running"),
      backend: this.runtime?.scheduler.gpuBackend ?? null,
      machine: this.machine,
      servers: this.runtime?.scheduler.servers ?? [],
      cpuServers: this.runtime?.scheduler.cpuServers ?? [],
      engines: this.runtime?.scheduler.engines ?? [],
      ...(this.runtime?.scheduler.installed ? { installed: this.runtime.scheduler.installed } : {}),
      ...this.engineList(named),
      gpus: ((await this.runtime?.scheduler.status()) ?? []).map((g) => ({ ...g, models: g.models.map(named) })),
      ...(this.runtime ? { systemRam: ((r) => ({ ...r, models: r.models.map(named) }))(this.runtime.scheduler.ramStatus()) } : {}),
      problems: [...(this.state.problem ? [this.state.problem] : []), ...(this.runtime?.scheduler.problems ?? []), ...(this.images?.problems ?? [])],
      downloads: { active: this.downloads?.active ?? 0 },
      // The main folder alone, for a lyricad from before modelsFolders; drop it a release later.
      modelsFolder: { path: this.opts.modelsHostPath, free },
      modelsFolders: this.folders.status(),
      ...(this.folders.setBy ? { modelsFoldersSetBy: this.folders.setBy } : {}),
      ...(this.runtime?.duplicates.length ? { duplicates: this.runtime.duplicates } : {}),
      // Only that it is on, and its model: never the key, addresses or certificate.
      apiAccess: this.state.get().apiAccess ? { model: this.state.get().apiAccess!.model } : null,
    };
  }

  /** The engines this machine offers, each with its models, and whether they can be changed from here (host/API.md, "engineChoice"). */
  private engineList(named: <M extends { id: string }>(m: M) => M & { name?: string }) {
    const file = this.engineChoice.read();
    if (!file) return {};
    const installed = this.runtime?.scheduler.installed ?? [];
    const update = this.updates.status();
    const locked = file.locked ?? (update.available ? undefined : update.reason);
    const images = file.engines.some((e) => e.id === "sdcpp") ? "sdcpp" : "comfyui";
    return {
      engineChoice: {
        asked: file.asked || !!this.state.get().enginesAsked,
        ...(locked ? { locked } : {}),
        free: this.engineChoice.free(),
        engines: file.engines.map((e) => ({
          ...e, installed: (installed as string[]).includes(e.id), ...(e.id === "llamacpp" ? { always: true } : {}),
          models: [...(this.runtime?.models ?? []).filter((m) => engineOf(m, images) === e.id).map((m) => named({ id: m.id })), ...(e.id === images ? this.images?.recipeModels() ?? [] : [])],
        })),
      },
    };
  }

  private async pair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const clientFp = this.clientFingerprint(req);
    if (!clientFp) throw new HostError(400, "client_certificate_required", "Pairing needs Lyrica's client certificate.");
    const body = await readJson(req);
    onlyFields(body, ["name", "clientNonce", "proof"]);
    const { name, clientNonce, proof } = body;
    if (typeof name !== "string" || name.trim().length < 1 || name.length > 80) throw invalid("name must be 1 to 80 characters.");
    if (typeof clientNonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(clientNonce)) throw invalid("clientNonce must be 32 bytes, base64url.");
    if (typeof proof !== "string") throw invalid("proof is missing.");

    const result = this.codes.check(this.identity.fingerprint, clientFp, clientNonce, proof);
    if ("failed" in result) {
      this.opts.log("pairing refused", { reason: result.failed });
      throw result.failed === "no_code"
        ? new HostError(403, "no_code", "There's no pairing code. Make one on the host's dashboard.")
        : new HostError(403, "pairing_failed", "The pairing code doesn't match.");
    }
    const cert = (req.socket as TLSSocket).getPeerX509Certificate()!.toString();
    this.state.update((s) => {
      s.clients = s.clients.filter((c) => c.fingerprint !== clientFp);
      s.clients.push({ fingerprint: clientFp, name: name.trim(), cert, pairedAt: new Date().toISOString(), lastSeen: null });
    });
    this.opts.log("paired", { client: clientFp });
    sendJson(res, 200, { host: { name: this.opts.name, fingerprint: this.identity.fingerprint }, proof: result.hostProof });
  }

  private async login(req: IncomingMessage, res: ServerResponse, via: "tls" | "local"): Promise<void> {
    if (via !== "tls") return sendJson(res, 200, {});
    const address = plainAddress(req.socket.remoteAddress);
    // All sign-ins over Tailscale come from the tailscale container's address,
    // so there they share one limit.
    const stored = this.state.get().password;
    if (!stored) throw refused("No password is set. Set one on the dashboard at the machine.");
    if (!this.limit.begin(address)) throw new HostError(429, "too_many", "Too many tries. Wait 15 minutes.");
    let ok = false;
    try {
      const body = await readJson(req);
      onlyFields(body, ["password"]);
      ok = typeof body.password === "string" && (await checkPassword(body.password, stored));
    } finally {
      this.limit.end(address, ok);
    }
    if (!ok) {
      this.opts.log("login refused", {});
      throw new HostError(401, "login", "Wrong password.");
    }
    const token = this.sessions.start();
    sendJson(res, 200, {}, {
      "set-cookie": `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${Sessions.LIFETIME_MS / 1000}; Secure; HttpOnly; SameSite=Strict`,
    });
  }

  private async dashboard(req: IncomingMessage, res: ServerResponse, pathname: string, method: string, access: Access): Promise<void> {
    if (pathname === "/dashboard/pairing" && method === "POST") {
      const made = this.codes.make();
      this.opts.log("pairing code made", { expiresAt: made.expiresAt });
      return sendJson(res, 200, made);
    }
    if (pathname === "/dashboard/clients" && method === "GET") {
      return sendJson(res, 200, {
        clients: this.state.get().clients.map(({ fingerprint, name, pairedAt, lastSeen }) => ({ fingerprint, name, pairedAt, lastSeen })),
        pairing: this.codes.active(),
      });
    }
    const revoke = pathname.match(/^\/dashboard\/clients\/([0-9a-f]{64})$/);
    if (revoke && method === "DELETE") {
      const fp = revoke[1]!;
      if (!this.state.client(fp)) throw notFound("No such client.");
      this.state.update((s) => {
        s.clients = s.clients.filter((c) => c.fingerprint !== fp);
      });
      this.opts.log("revoked", { client: fp });
      return sendJson(res, 200, {});
    }
    // API access (host/API.md, "API access"): only here, never from a paired Lyrica server.
    if (pathname === "/dashboard/api-access" && method === "GET") {
      return sendJson(res, 200, { apiAccess: this.apiAccess.view(), lastError: this.apiAccess.lastError });
    }
    if (pathname === "/dashboard/api-access" && method === "POST") {
      const body = await readJson(req);
      onlyFields(body, ["model", "shareCache"]);
      const key = await this.apiAccess.turnOn(body.model, body.shareCache);
      return sendJson(res, 200, { key, apiAccess: this.apiAccess.view() });
    }
    if (pathname === "/dashboard/api-access" && method === "PUT") {
      const body = await readJson(req);
      onlyFields(body, ["shareCache", "seenCertificate"]);
      if (body.shareCache !== undefined) this.apiAccess.setShare(body.shareCache);
      if (body.seenCertificate === true) this.apiAccess.seenCertificate();
      return sendJson(res, 200, { apiAccess: this.apiAccess.view() });
    }
    if (pathname === "/dashboard/api-access" && method === "DELETE") {
      await this.apiAccess.turnOff();
      this.apiAccess.lastError = null;
      return sendJson(res, 200, { apiAccess: null });
    }
    if (pathname === "/dashboard/api-access/key" && method === "POST") {
      return sendJson(res, 200, { key: this.apiAccess.regenerate() });
    }
    if (pathname === "/dashboard/api-access/certificate" && method === "GET") {
      res.writeHead(200, { "content-type": "application/x-pem-file", "content-disposition": `attachment; filename="${this.opts.name.replace(/[^A-Za-z0-9._-]/g, "-")}-api-access.pem"`, "cache-control": "no-store" });
      res.end(this.apiAccess.certificate().cert);
      return;
    }
    if (pathname === "/dashboard/password" && method === "POST") {
      const body = await readJson(req);
      onlyFields(body, ["password", "current"]);
      const stored = this.state.get().password;
      // Remotely, changing it needs the current one.
      if (access !== "local" && stored && (typeof body.current !== "string" || !(await checkPassword(body.current, stored)))) {
        throw new HostError(401, "login", "Wrong password.");
      }
      if (typeof body.password !== "string" || body.password.length < 10) throw invalid("Use at least 10 characters.");
      const hash = await hashPassword(body.password);
      this.state.update((s) => {
        s.password = hash;
      });
      this.sessions.endAll();
      this.opts.log("password set", {});
      return sendJson(res, 200, {});
    }
    throw notFound();
  }
}
