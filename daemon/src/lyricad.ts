import { UserEvents } from "./user-events.ts";
import { BUILD } from "./build.ts";

export { BUILD };
import { Push } from "./push.ts";
import { createHmac, randomBytes, timingSafeEqual, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Server as NetServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  adoptLocalKiwix, adoptLocalSearxng, bootstrap, Cgroups, botChecks, kiwixAddress, isMounted, isTmpfs, codexImage, DEFAULT_NAME, HostRefused, isRestricted, WebTally, Keyring, Memory, Models, Offline, PersonaProposals, PersonaStore, PRONOUN_PRESETS, searxngAddress, selfName, setSelfName,
  NotRemoved, SystemdCredentials, ThreadPrefs, ThreadShares, Users, WrongPassword, Workspace, finishWipe, jobNotice, STOPPED_BY_AGENT, homeWiped, homeWipePending, useTailnetProxy, wipePending, wipePools, forgetVectors,
  localDate, localTime, serverZone, wall, zonedTime, zoneOf,
  type Argon2Params, type CredentialStore, type Pool, type ThreadsLimits, type User,
} from "@lyrica/core";
import { egress, Mullvad, mullvadConfig, searxngThroughMullvad, type Dialer, type WireGuardConf } from "@lyrica/core";
import { Delegation, onClaudePlanNotice, planCatalog, Sleep, useClaudePlanHome, type Limits, type SleepLimits } from "@lyrica/extension";
import { ChildThreads } from "./children.ts";
import { Embedder } from "./embedder.ts";
import { Routines } from "./routines.ts";
import { Wakeups } from "./wakeups.ts";
import { ForgeWatcher } from "./forge-watch.ts";
import { Projects } from "./projects.ts";
import { Watcher } from "./watch.ts";
import type { BusyItem, Health, SetupRequest, State, UserCard } from "./api.ts";
import { RateLimiter, Sessions } from "./auth.ts";
import { SameFile } from "./same-file.ts";
import { inTime, ThreadHost } from "./hosted.ts";
import { ClipJobs } from "./clips.ts";

/** Model host refusals the web UI acts on, so their code goes with the message. */
const HOST_CODES = ["need_repo", "above_recommended"];
/** Changes no list in the shell shows, so they don't tell the user's other tabs: a draft saves after each pause in typing. */
const UNLISTED = new Set(["/api/u/:userId/threads/:pool/:threadId/draft"]);
/** What an idle thread is woken with when one of its background commands ends: the notice above it says which. */
const JOB_WAKE_MS = 5000;
/** How long Lock waits for the user's work to stop before their key goes anyway. */
const LOCK_WAIT_MS = 5000;
const POOLS = ["general", "private"] as const satisfies readonly Pool[];
/**
 * How long after its time a pool's scheduled sleep can still start. lyricad ticks every 20 seconds; this covers a
 * tick held up by a stalled event loop, and a sleep time the clocks skip on the night summer time starts.
 */
export const SLEEP_DUE_MS = 15 * 60_000;

/** One user's pool, due its scheduled sleep. */
export interface Sleeper { userId: string; pool: Pool }
const JOB_WAKE = "A background command ended: its notice is above (and any others that ended with it). Carry on with what it was for, or say what it found.";
/** What an idle thread is woken with when a clip the agent started is made, or fails. */
const CLIP_WAKE = "A clip you started in the background is done: its notice is above, and the chat shows the clip. Tell them it's ready, or why it failed.";
import {
  checkOrigin, CommandsRunning, fromLoopback, HttpError, listenSocket, makeRequest, match, plainAddress, readBody, REQUEST_TIMEOUT_MS, secureServer, SECURITY_HEADERS, sendJson, serveStatic, statusOf, Updating, wrongDoor,
  type Listener, type Request, type Route, type TrustForwarded,
} from "./http.ts";
import { TailnetControl } from "./tailnet.ts";
import { listenUpdateSocket, type Drainable, type UpdatePaths } from "./updates.ts";
import { DIRECT_PORT, directAddresses, directFor, ExternalListener, FRONT_FILE, FRONT_NAMES_FILE, fronts, hostAddresses, readFront, readFrontNames, WebAccess, type Bind, type Front } from "./web/access.ts";
import { apiRoutes } from "./routes.ts";
import { sweepLine, sweepUser, wipeHome, type SweepCounts } from "./sweep.ts";

/** The tmpfs under LYRICA_HOME that lyricad's unit mounts for threads' lasting /tmp (TemporaryFileSystem=). */
export const THREAD_TMP = "thread-tmp";

/** SearXNG's way out while lyricad is locked: nothing goes out, through Mullvad or direct. */
const REFUSE: Dialer = () => Promise.reject(new Error("Lyrica is locked"));

export interface LyricadOptions {
  /** Tests and e2e only: "home" keeps threads' /tmp in the encrypted home instead of the unit's tmpfs (THREAD_TMP). */
  threadTmp?: "home";
  /** Tests and e2e only: "none" runs sandboxes in lyricad's own cgroup, with no memory.high (Cgroups). */
  cgroups?: "none";
  /** LYRICA_HOME: self.db, users/, and the Unix socket. */
  home: string;
  /** TCP port on 127.0.0.1. 0 picks a free one. */
  port: number;
  /** Web access: the built-in Caddy's admin socket and TLS log, its HTTPS port, and (for tests) this machine's addresses. */
  web?: {
    caddySocket?: string;
    tlsLog?: string;
    httpsPort?: number;
    addresses?: () => import("./api.ts").HostAddress[];
    /** Where a name points, as this machine's resolver answers it (for tests). */
    resolve?: (name: string) => Promise<string[]>;
    /** How long a new name may take to get its certificate (default 90 s). */
    certWaitMs?: number;
    /** Stands in for `tailscale serve` in the Tailnet self-check (tests). */
    fetchState?: (url: string) => Promise<{ ok: boolean; status: number }>;
    /** How often the machine's addresses are checked for the extra listener (tests). */
    addressCheckMs?: number;
    /** How often the server's tailnet certificate is read again for Caddy (tests). */
    renewMs?: number;
    /** How soon it asks again after that certificate didn't come (tests). */
    retryMs?: number;
    /** An extra CA trusted when checking that certificate (tests). */
    trustCa?: string;
    /** Direct's port on this machine's addresses (default 7340, lyricad's own). */
    directPort?: number;
    /** The loopback port only `tailscale serve` targets (default 7342, or a free one when `port` is 0). */
    servePort?: number;
  };
  /**
   * The harness's tailscaled: the `tailscale` binary (default: on PATH), its socket, and
   * its loopback proxy (`host:port`, `--outbound-http-proxy-listen`), through
   * which calls to tailnet hosts go. No proxy: tailnet hosts are dialled directly.
   */
  tailnet?: { binary?: string; socket?: string; proxy?: string };
  /**
   * Mullvad (core/src/workspace/mullvad.ts): wireproxy's path, and the loopback port of SearXNG's way out, which
   * `lyrica serve` opens (EGRESS_PORT); without it, none is opened.
   */
  mullvad?: { binary?: string; egressPort?: number };
  /** The persona seed for setup. Defaults to `persona/` in the repository. */
  seed?: string;
  /** The Unix socket for local clients; false for none. Defaults to `<home>/lyricad.sock`. */
  socket?: string | false;
  /**
   * A second socket for `lyrica chat` and `lyrica mem` run by accounts in the
   * `lyrica-clients` group (LYRICA_CLIENT_SOCKET). It is mode 0660 and takes
   * its group from its folder, which is setgid `lyrica-clients`; they still log in.
   */
  clientSocket?: string;
  /** The built web UI. Defaults to `web/dist` in the repository. */
  webDir?: string;
  /** Where saved credentials live. Defaults to systemd credentials under `<home>/credentials`. */
  credentials?: CredentialStore;
  argon2?: Argon2Params;
  /** Tests only: SQLCipher's rounds for the self.db passphrase (Keyring). Default SQLCipher's 256,000. */
  kdfIter?: number;
  /** Run Workspace's network self-test when unlocking. Default true. */
  selfTest?: boolean;
  /** Tests only: how long after a networked sandbox didn't start it is tried again (default 10 s, then twice as long each time, to 10 minutes). */
  networkRetryMs?: number;
  bwrap?: string;
  pasta?: string;
  /** Idle sessions are disposed after this long. Default 15 minutes. */
  idleMs?: number;
  /** Unanswered permission requests are denied after this long. Default 5 minutes. */
  permissionMs?: number;
  /** A message waiting because no model could be reached: how often to ask again. Default 30 seconds. */
  offlineRetryMs?: number;
  /** Subagent limits (depth, concurrency, runs per request, timeout). Delegation's defaults otherwise. */
  delegation?: Partial<Limits>;
  /** Child thread limits (per request, working at once). */
  threads?: Partial<ThreadsLimits>;
  /** How long after the first trigger a project chat looks at its threads (default 30 s). */
  watchMs?: number;
  /** How long a child's report waits before waking its parent, batching reports close together (default 60 s). */
  childWakeMs?: number;
  /** How long after a background job ends its thread wakes, so jobs ending close together wake it once (default 5 s). */
  jobWakeMs?: number;
  /** How long Lock waits for the user's work to stop, and then for their threads to close, before their key goes anyway (LOCK_WAIT_MS). */
  lockWaitMs?: number;
  /** Sleep's per-phase limits and retries. Sleep's defaults otherwise. */
  sleep?: Partial<SleepLimits>;
  /** Largest upload, in bytes. Default 50 MB. */
  uploadLimit?: number;
  rateLimit?: ConstructorParameters<typeof RateLimiter>[0];
  /** Where log lines go. They carry method, route, status and timing, never text. */
  log?: (line: string) => void;
  /**
   * Updates: the socket root's updater uses (default `<home>/update.sock`;
   * false for none), the updater's state folder (default
   * /var/lib/lyrica-update) and where requests go (default `<home>/updates`).
   */
  update?: { socket?: string | false; state?: string; requests?: string };
}

/** What exists once self.db is unlocked. */
export interface Services {
  wakeups: Wakeups;
  routines: Routines;
  /** CI wakes: polls each thread's open pull requests and hands the notes to the wake-up path. */
  forge: ForgeWatcher;
  /** Clips the agent's image tool makes in the background. */
  clips: ClipJobs;
  users: Users;
  memory: Memory;
  models: Models;
  workspace: Workspace;
  persona: PersonaStore;
  /** Persona proposals: drafts in each user's user.db until they send them on. */
  proposals: PersonaProposals;
  delegation: Delegation;
  /** Child threads Lyrica starts, and a project's threads. */
  children: ChildThreads;
  /** Thread pins and project settings, per user. */
  projects: Projects;
  /** A project chat's looks at what was said in its threads. */
  watcher: Watcher;
  /** Each pool's tidy → dream → wake, one run at a time. */
  sleep: Sleep;
  host: ThreadHost;
  web: WebAccess;
  /** The harness's own tailscaled. */
  tailnet: TailnetControl;
  /** The user's own groups and unread marks on threads, in user.db. */
  prefs: ThreadPrefs;
  /** Threads shared with a user, waiting in self.db for them to add or decline. */
  shares: ThreadShares;
  /** Vectors for recall by meaning, a batch per pool per tick. */
  embedder: Embedder;
}

const DEFAULT_WEB = fileURLToPath(new URL("../../web/dist", import.meta.url));
const DEFAULT_SEED = fileURLToPath(new URL("../../persona", import.meta.url));
/** The setup code's 32 symbols: digits and capitals without 0, O, 1 and I. */
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const SERVE_PORT = 7342;


/**
 * A listener behind a proxy (Caddy, or the harness's tailscaled serve), which keeps idle connections to it: Caddy keeps them
 * two minutes, and Node closes them after five seconds. Whenever lyricad's one thread was busy past those five seconds, the closing timers
 * fired before the requests that had arrived on those connections were read, so each was reset and Caddy answered
 * 502. Held open past the proxy's two minutes, such a request is answered as soon as the thread is free.
 */
function proxied(server: Server): Server {
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = PROXY_KEEP_ALIVE_MS;
  return server;
}
/** Past Caddy's reverse_proxy keepalive, two minutes by default. */
const PROXY_KEEP_ALIVE_MS = 125_000;

/**
 * lyricad: one process that unlocks, logs users in, hosts their threads as
 * in-process Pi sessions, and serves the HTTP and SSE API on 127.0.0.1 and a
 * Unix socket. It starts locked unless the self.db passphrase was saved.
 */
export class Lyricad implements Drainable {
  readonly userEvents = new UserEvents();
  readonly push = new Push(this);
  readonly keyring: Keyring;
  readonly sessions: Sessions;
  readonly limiter: RateLimiter;
  readonly log: (line: string) => void;
  services: Services | undefined;
  private readonly servers: (Server | NetServer)[] = [];
  private readonly routes: Route[];
  private readonly mounted = new Set<string>();
  /** Users whose leftover yeses were cleared since their key came (`open`). */
  private readonly cleared = new Set<string>();
  /** lyricad is stopping: a sleep still queued is skipped, and caught up after the restart. */
  private stopping = false;
  /** Users whose home is being mounted now (`keyAvailable`), so two logins share one mount and a lock waits for it. */
  private readonly opening = new Map<string, Promise<void>>();
  /** Locks under way, by user: a login waits for one to end (`login`). */
  private readonly locks = new Map<string, Promise<void>>();
  /** The external proxy's listener, from its settings file: it opens at start, before unlock. */
  readonly external: ExternalListener;
  /** Which plain listener has its proxy in front, as last saved to its file: for `behind` before unlock. */
  private frontSaved: Front;
  /** The front's names, as last saved to their file: what Host and X-Forwarded-Host may say behind the proxy before unlock. */
  private frontNamesSaved: string[];
  readonly tailnet: TailnetControl;
  /** The one Mullvad tunnel, set up from Administration and used by threads with Mullvad on. */
  readonly mullvad: Mullvad;
  /** Whether SearXNG goes through Mullvad, as last read from self.db; while locked SearXNG's way out is shut. */
  private searxngMullvad = false;
  port = 0;
  /** The loopback port only `tailscale serve` targets: requests on it came through the server's tailnet address. */
  servePort = 0;
  /** While setting up: the one-time code the setup page asks for. */
  private setupCode: string | undefined;
  /** Names plain-HTTP requests were addressed to, each logged once. */
  private readonly wrongDoors = new Set<string>();
  /** The agent's name, as last read or set: answered while locked, from a copy beside self.db. */
  private nameSeen: string | undefined;
  private readonly nightly: NodeJS.Timeout;
  /** When the last tick was, so a sleep time that passed while the machine was suspended still counts. */
  private tickedAt: number | undefined;
  /** The instant the night's chores were last due, so they run once a night. */
  private sleptOn = "";
  /** The instant each user's pool's scheduled sleep was last due, by `userId/pool`. */
  private readonly userSleptOn = new Map<string, string>();
  /** When sleep's old phase threads were last forgotten: once an hour. */
  private prunedAt = 0;
  /** The night's chores came due during an update's drain: they run at undrain. */
  private sleepDue = false;
  /** Users' pools (`userId/pool`) whose scheduled sleep came due during a drain: they sleep at undrain. */
  private readonly sleepersDue = new Set<string>();
  private drainingNow = false;
  /** A memory wipe is running: new turns are refused and scheduled work waits, as while draining. */
  private wipingNow = false;
  /** Why unlocking failed, other than a wrong passphrase (a database this release can't read or migrate): a failed health check. */
  private unlockError: string | undefined;
  readonly updatePaths: UpdatePaths;

  constructor(readonly opts: LyricadOptions) {
    this.keyring = new Keyring(opts.home, opts.argon2, opts.kdfIter);
    this.keyring.credentials = opts.credentials ?? new SystemdCredentials(join(opts.home, "credentials"), undefined, undefined, (line) => this.log(line));
    this.limiter = new RateLimiter(opts.rateLimit);
    // An expired session's users are logged out like any others: keys go for those who chose that.
    this.sessions = new Sessions(Date.now, (ids) => void this.loggedOut(ids));
    setInterval(() => void this.loggedOut(this.sessions.sweep()), 10 * 60_000).unref();
    this.nightly = setInterval(() => this.tick(), 20_000);
    this.nightly.unref();
    this.log = opts.log ?? ((line) => process.stderr.write(`${line}\n`));
    this.routes = apiRoutes(this);
    this.external = new ExternalListener(join(opts.home, "web-external.json"), (o) => this.listenExternal(o));
    // A fresh install has no proxy in front of either listener until setup says so.
    this.frontSaved = readFront(this.frontFile) ?? "none";
    this.frontNamesSaved = readFrontNames(join(opts.home, FRONT_NAMES_FILE)) ?? [];
    this.updatePaths = { state: opts.update?.state ?? "/var/lib/lyrica-update", requests: opts.update?.requests ?? join(opts.home, "updates") };
    this.tailnet = new TailnetControl({ binary: opts.tailnet?.binary, socket: opts.tailnet?.socket, runtime: opts.home });
    this.mullvad = new Mullvad({ binary: opts.mullvad?.binary, log: this.log });
    if (opts.tailnet?.proxy) {
      useTailnetProxy(opts.tailnet.proxy, () => this.tailnet.magicDnsSuffix);
      // The suffix is read now and every few minutes, and whenever the tailnet's status is. After a reboot tailscaled
      // may not answer for a moment or still be connecting: read again soon then, so names in the tailnet work once it is.
      let soon = 20;
      const read = async () => {
        const answered = await this.tailnet.status().then((s) => s.state !== "notInstalled", () => false);
        const wait = answered ? this.tailnet.connecting : soon-- > 0;
        setTimeout(() => void read(), wait ? 3000 : 5 * 60_000).unref();
      };
      void read();
    }
    setInterval(() => void this.services?.web.followTailnet().catch(() => {}), 5 * 60_000).unref();
  }

  get locked(): boolean { return !this.services; }

  /**
   * Loopback ports a sandbox never reaches, even with Local services on: lyricad's own,
   * and its tailscaled proxy, which would carry the agent's commands to any peer on
   * the tailnet past the network switches.
   */
  get sandboxExcluded(): number[] {
    const proxy = this.opts.tailnet?.proxy;
    return [this.port, this.servePort, ...(proxy ? [Number(new URL(`http://${proxy}`).port) || 80] : []), ...this.opts.mullvad?.egressPort ? [this.opts.mullvad.egressPort] : []];
  }

  /** Setting up: there is no self.db yet. */
  get settingUp(): boolean { return !this.services && !this.keyring.selfExists(); }

  private get codePath(): string { return join(this.opts.home, "setup-code"); }
  private get namePath(): string { return join(this.opts.home, "name"); }

  /** Listens, then unseals a saved passphrase and unlocks if it is available. */
  async start(): Promise<void> {
    const tcp = proxied(createServer((req, res) => void this.handle(req, res, this.behind("builtin"), undefined, true)));
    await new Promise<void>((resolve, reject) => { tcp.once("error", reject); tcp.listen(this.opts.port, "127.0.0.1", resolve); });
    this.port = (tcp.address() as AddressInfo).port;
    this.servers.push(tcp);
    const socket = this.socketPath;
    if (socket) {
      // Owner-only from the start: no window where others could connect.
      this.servers.push(await listenSocket(createServer({ requestTimeout: REQUEST_TIMEOUT_MS }, (req, res) => void this.handle(req, res)), socket, 0o600));
    }
    if (this.opts.clientSocket) this.servers.push(await listenSocket(createServer({ requestTimeout: REQUEST_TIMEOUT_MS }, (req, res) => void this.handle(req, res)), this.opts.clientSocket, 0o660));
    const updateSocket = this.opts.update?.socket === false ? undefined : this.opts.update?.socket ?? join(this.opts.home, "update.sock");
    if (updateSocket) this.servers.push(await listenUpdateSocket(updateSocket, this, this.log));
    // Only the harness's tailscaled `serve` targets this one, so a request on it came through the server's tailnet address.
    const serve = proxied(createServer((req, res) => void this.handle(req, res, this.behind("tailnet"), "tailnet", true)));
    await new Promise<void>((resolve, reject) => { serve.once("error", reject); serve.listen(this.opts.web?.servePort ?? (this.opts.port === 0 ? 0 : SERVE_PORT), "127.0.0.1", resolve); });
    this.servePort = (serve.address() as AddressInfo).port;
    this.servers.push(serve);
    // SearXNG's way out: refused while locked, through Mullvad while its switch is on, direct otherwise.
    const egressPort = this.opts.mullvad?.egressPort;
    if (egressPort) {
      await egress(() => (!this.services ? REFUSE : this.searxngMullvad ? this.mullvad.dial : undefined), egressPort).then((s) => { this.egress = s; this.servers.push(s); },
        (err: Error) => this.log(`SearXNG's way out (127.0.0.1:${egressPort}) didn't open: ${firstLine(err)}`));
    }
    this.log(`lyricad listening on 127.0.0.1:${this.port}${socket ? ` and ${socket}` : ""}, and on 127.0.0.1:${this.servePort} for the tailnet`);
    mkdirSync(this.opts.home, { recursive: true, mode: 0o700 });
    if (this.settingUp) await this.beginSetup();
    // While locked it answers only state, unlock and the web UI's files here too, so the proxy can show the unlock page.
    await this.keepExternal();
    this.addressCheck = setInterval(() => void this.keepExternal(), this.opts.web?.addressCheckMs ?? 10_000).unref();
    if (this.settingUp) {
      this.log("lyricad is setting up");
      return;
    }
    // The listeners are open by now, so someone may have typed the passphrase already.
    await this.unlocking?.catch(() => {});
    if (this.services) return;
    const saved = () => this.keyring.unlockSaved().catch((err: Error) => { this.unlockFailed(err); this.log(`the saved passphrase didn't unlock self.db: ${firstLine(err)}`); return false; });
    if (!(await this.unlockOnce(saved))) this.log("lyricad is locked");
  }

  /**
   * Setting up: a new one-time code, logged once and written to
   * `<home>/setup-code` (0600), and Direct, if no web access was set.
   */
  private async beginSetup(): Promise<void> {
    const bytes = randomBytes(5);
    let bits = 0n;
    for (const b of bytes) bits = (bits << 8n) | BigInt(b);
    let code = "";
    for (let i = 0; i < 8; i++) code = CODE_ALPHABET[Number(bits & 31n)]! + code, bits >>= 5n;
    this.setupCode = `${code.slice(0, 4)}-${code.slice(4)}`;
    rmSync(this.codePath, { force: true });
    writeFileSync(this.codePath, `${this.setupCode}\n`, { mode: 0o600 });
    chmodSync(this.codePath, 0o600);
    if (!existsSync(join(this.opts.home, "web-external.json"))) {
      const addresses = directAddresses((this.opts.web?.addresses ?? hostAddresses)());
      this.external.adopt(await directFor(addresses, this.opts.web?.directPort ?? DIRECT_PORT));
    }
    const dir = this.external.direct();
    const where = [`http://127.0.0.1:${this.port}`, ...(dir?.addresses ?? []).map((a) => `https://${a}:${dir!.port}`)].join(", ");
    this.log(`Set up Lyrica at ${where} with the code in ${this.codePath}`);
  }

  /**
   * Opens the extra listener, and keeps it on the addresses this machine has now. One that Direct's certificate
   * doesn't name brings a new certificate (its fingerprint changes too, and is logged).
   */
  private async keepExternal(): Promise<void> {
    const before = this.external.listeningOn().join(", ");
    let trouble = "";
    try {
      const now = directAddresses((this.opts.web?.addresses ?? hostAddresses)());
      if (this.external.direct() && !now.length) trouble = "this machine has no LAN or Tailscale address yet";
      if (await this.external.keep(now)) this.log(`Direct: this machine's addresses changed; the new certificate's fingerprint is ${new X509Certificate(this.external.direct()!.tls.cert).fingerprint256}`);
    } catch (err) {
      trouble = firstLine(err as Error);
    }
    const after = this.external.listeningOn().join(", ");
    if (after && after !== before) this.log(`the extra listener is open on ${after}`);
    // Checked every few seconds: each trouble is said once.
    if (trouble && trouble !== this.externalTrouble) this.log(`the extra listener didn't open everywhere: ${trouble}`);
    this.externalTrouble = trouble;
  }
  private externalTrouble = "";
  private addressCheck: NodeJS.Timeout | undefined;
  private networkRetry: NodeJS.Timeout | undefined;

  /**
   * A networked sandbox didn't start, as when lyricad starts before the network is up: tested again until one does,
   * and network stays off meanwhile. One that could escape is never tried again.
   */
  private testNetworkAgain(workspace: Workspace, ms: number): void {
    if (workspace.networkUnsafe) return;
    this.networkRetry = setTimeout(() => void workspace.selfTest().then((refused) => {
      if (this.services?.workspace !== workspace) return;
      if (refused) {
        if (workspace.networkUnsafe) this.log(`network stays off for every thread: ${refused}`);
        return this.testNetworkAgain(workspace, Math.min(ms * 2, 600_000));
      }
      this.log("network is on again: a networked sandbox starts now");
      for (const u of this.services.users.all()) if (this.keyring.hasUserKey(u.id)) workspace.followNetwork(u.id);
    }), ms).unref();
  }

  /** Whether the code is the setup code. Case, spaces and dashes don't matter. */
  private codeMatches(given: unknown): boolean {
    const norm = (c: string) => c.toUpperCase().replace(/[\s-]/g, "");
    if (!this.setupCode) return false;
    const a = Buffer.from(norm(String(given ?? "")));
    const b = Buffer.from(norm(this.setupCode));
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * POST /api/setup: checks the code (a wrong one throws WrongPassword, for
   * the unlock limiter), runs bootstrap(), saves the passphrase if asked,
   * and unlocks. Returns the first administrator, whose key is in memory, and
   * whether the passphrase was to be saved and couldn't be.
   */
  async setup(req: SetupRequest): Promise<{ admin: User; passphraseNotSaved: boolean }> {
    if (!this.settingUp) throw new HttpError(409, "Lyrica is set up already");
    if (this.unlocking) throw new HttpError(409, "setup is already running");
    if (!this.codeMatches(req.code)) throw new WrongPassword();
    const passphrase = String(req.passphrase ?? "");
    const a = req.admin ?? ({} as SetupRequest["admin"]);
    if (req.saveCredentials) {
      const why = this.keyring.credentials ? this.keyring.credentials.unavailable() : "saving credentials isn't set up here";
      if (why) throw new Error(`can't save credentials: ${why}`);
    }
    let admin!: User;
    let passphraseNotSaved = false;
    this.unlocking = (async () => {
      admin = await bootstrap(this.keyring, {
        passphrase, name: req.name ?? DEFAULT_NAME, seed: this.opts.seed ?? DEFAULT_SEED,
        admin: { login: String(a.login ?? ""), password: String(a.password ?? ""), profile: { displayName: String(a.displayName ?? ""), pronouns: a.pronouns ?? PRONOUN_PRESETS.they } },
      });
      if (req.saveCredentials) await this.keyring.saveSelfPassphrase(passphrase).catch((err: Error) => { passphraseNotSaved = true; this.log(`the passphrase wasn't saved: ${firstLine(err)}`); });
      this.rememberName(selfName(this.keyring.self()));
      this.setupCode = undefined;
      rmSync(this.codePath, { force: true });
      await this.unlocked();
    })();
    try {
      await this.unlocking;
    } finally {
      this.unlocking = undefined;
    }
    this.log("lyricad is set up");
    return { admin, passphraseNotSaved };
  }

  /**
   * install.sh and the NixOS module leave `searxng-address` and
   * `kiwix-address` beside self.db when they run SearXNG or kiwix-serve
   * here (docs/guides/searxng.md, docs/guides/wikipedia.md): each becomes
   * Administration's address while none is set.
   */
  private adoptSearxng(): void {
    const adopt = (file: string, what: string, take: (address: string) => boolean) => {
      let address: string;
      try { address = readFileSync(join(this.opts.home, file), "utf8").trim(); } catch { return; }
      try {
        if (take(address)) this.log(`web search uses the ${what} the install runs here`);
      } catch (err) {
        this.log(`${file} isn't a ${what} address: ${firstLine(err as Error)}`);
      }
    };
    adopt("searxng-address", "SearXNG", (a) => adoptLocalSearxng(this.keyring.self(), a));
    adopt("kiwix-address", "kiwix-serve", (a) => adoptLocalKiwix(this.keyring.self(), a));
  }

  /** Starts, restarts or stops the Mullvad tunnel for a configuration (Administration → Web search), and SearXNG's switch. */
  async setMullvad(conf: WireGuardConf | null, searxng: boolean): Promise<void> {
    const through = !!conf && searxng;
    if (through !== this.searxngMullvad) {
      this.searxngMullvad = through;
      // SearXNG reuses its connections, and each keeps the way out it opened with.
      this.egress?.closeAllConnections();
    }
    const same = JSON.stringify(conf) === JSON.stringify(this.mullvadConf ?? null);
    if (same && (this.mullvad.configured || !conf)) return;
    this.mullvadConf = conf ?? undefined;
    await this.mullvad.configure(conf);
  }
  private mullvadConf: WireGuardConf | undefined;
  private egress: { closeAllConnections(): void } | undefined;

  /** The agent's name: from self.db once unlocked, else the copy beside it. */
  name(): string {
    if (this.services) return selfName(this.keyring.self());
    if (this.nameSeen === undefined) {
      try { this.nameSeen = readFileSync(this.namePath, "utf8").trim() || DEFAULT_NAME; } catch { this.nameSeen = DEFAULT_NAME; }
    }
    return this.nameSeen;
  }

  /** Sets the agent's name (administrators). Nothing already written is rewritten. */
  setName(name: string): string {
    const n = setSelfName(this.keyring.self(), name);
    this.rememberName(n);
    return n;
  }

  /** The agent's name isn't memory: a copy beside self.db lets the unlock page say it. */
  private rememberName(name: string): void {
    this.nameSeen = name;
    writeFileSync(this.namePath, `${name}\n`, { mode: 0o600 });
  }

  get socketPath(): string | undefined {
    return this.opts.socket === false ? undefined : this.opts.socket ?? join(this.opts.home, "lyricad.sock");
  }

  private unlocking: Promise<void> | undefined;

  /** Unlocks self.db with a typed passphrase. */
  async unlock(passphrase: string): Promise<void> {
    await this.unlockOnce(async () => {
      try {
        await this.keyring.unlockSelf(passphrase);
      } catch (err) {
        this.unlockFailed(err as Error);
        throw err;
      }
      return true;
    });
  }

  /**
   * Opens self.db with `open` and builds everything that needs it; false when there was nothing to open it with. One
   * unlock at a time, typed or saved: the self-test can take a while, and a second open would close the first.
   */
  private async unlockOnce(open: () => Promise<boolean>): Promise<boolean> {
    if (this.services || this.unlocking) throw new HttpError(409, "already unlocked or unlocking");
    this.unlocking = (async () => {
      if (!(await open())) return;
      this.unlockError = undefined;
      await this.unlocked();
    })();
    try {
      await this.unlocking;
    } finally {
      this.unlocking = undefined;
    }
    return !!this.services;
  }

  /** A database this release can't read or migrate fails the health check; a wrong passphrase doesn't. */
  private unlockFailed(err: Error): void {
    if (err.name === "SchemaTooNew" || err.name === "SchemaTooOld" || err.name === "MigrationFailed") this.unlockError = `${err.name}: ${err.message}`;
  }

  /** Builds everything that needs self.db, runs the network self-test, and takes saved user keys. */
  private async unlocked(): Promise<void> {
    const { keyring } = this;
    this.adoptSearxng();
    await this.setMullvad(mullvadConfig(keyring.self()), searxngThroughMullvad(keyring.self()));
    const users = new Users(keyring);
    const w = this.opts.web ?? {};
    const web: WebAccess = new WebAccess({
      self: () => keyring.self(), tailnet: this.tailnet, servePort: this.servePort, directPort: w.directPort,
      caddy: { socket: w.caddySocket ?? "/run/lyrica-caddy/admin.sock", tlsLog: w.tlsLog ?? "/run/lyrica-caddy/tls.log" },
      httpsPort: w.httpsPort ?? 443, upstream: this.port, reserved: [this.port, this.servePort], addresses: w.addresses, resolve: w.resolve,
      external: this.external, frontFile: this.frontFile, certWaitMs: w.certWaitMs, fetchState: w.fetchState, renewMs: w.renewMs, retryMs: w.retryMs, trustCa: w.trustCa, log: this.log,
    });
    ({ front: this.frontSaved, names: this.frontNamesSaved } = web.rememberFront());
    // A pending wake for background jobs that ended, by `user/pool/thread`: those ending close together wake it once.
    const jobWakes = new Map<string, NodeJS.Timeout>();
    /**
     * Wakes the thread once, a few seconds after the first of the endings `kind` names, with all their notices.
     * A turn running then is waited out, and the thread wakes after it only if it is still open and the agent's last
     * reply came before a notice: one that landed mid-turn was read there. A resolved thread keeps its notices
     * as cards and is neither reopened nor woken (late test results after a merge would only cost a turn).
     */
    const wakeSoon = (t: { userId: string; pool: Pool; threadId: string }, kind: string, text: string) => {
      const k = `${t.userId}/${t.pool}/${t.threadId}/${kind}`;
      if (jobWakes.has(k)) return;
      const ms = this.opts.jobWakeMs ?? JOB_WAKE_MS;
      const check = () => {
        jobWakes.delete(k);
        try {
          if (this.services?.host !== host || children.resolved(t.userId, t.pool, t.threadId)) return;
          // An update or a wipe that gives way leaves the wake to come.
          if (host.draining || host.busy(t.userId, t.pool, t.threadId)) { jobWakes.set(k, setTimeout(check, ms).unref()); return; }
          if (!unread(t) || !children.mayWake(t.userId, t.pool, t.threadId)) return;
        } catch { return; /* locked */ }
        void host.get(t.userId, t.pool, t.threadId).wakeChild(text).catch(() => {});
      };
      jobWakes.set(k, setTimeout(check, ms).unref());
    };
    /** Whether a notice came after the agent's last reply in the thread. */
    const unread = (t: { userId: string; pool: Pool; threadId: string }): boolean => {
      const view = memory.openThreadView(t.userId, t.pool);
      try { return view.own.lastEntry(t.threadId, ["assistant", "custom_message"])?.role === "custom_message"; } finally { view.close(); }
    };
    /** A delivered notice: into the stored thread, and to its open streams. `quiet`: never a turn of its own; wakeSoon decides. */
    const notify = (t: { userId: string; pool: Pool; threadId: string }, content: string, details: Record<string, unknown>) => {
      const withId = { ...details, quiet: true, id: randomBytes(8).toString("hex") };
      delegation.deliver({ user: { id: t.userId }, pool: t.pool, threadId: t.threadId } as Parameters<Delegation["deliver"]>[0], content, withId);
      host.delivered(t.userId, t.pool, t.threadId, content, withId);
    };
    // Clips the agent makes in the background: the thread gets the clip, or why there is none, and wakes to say so.
    const clips = new ClipJobs({
      // The call goes with it, so the clip keeps its prompt's marker (docs/ux.md, "A clip the agent made").
      done: (t, made, toolCallId) => { notify(t, made.text, { status: "clip", video: made.video, call: { toolCallId, args: made.args } }); wakeSoon(t, "clip", CLIP_WAKE); },
      failed: (t, message, stopped) => {
        notify(t, stopped ? `The clip was stopped: ${message}.` : `The clip failed: ${message.replace(/[.\s]*$/, "")}.`, { status: "clip-failed" });
        if (!stopped) wakeSoon(t, "clip", CLIP_WAKE);
      },
      // Its placeholder in the thread's open views (docs/ux.md, "A clip the agent made").
      making: (t, m) => host.peek(t.userId, t.pool, t.threadId)?.publish({ type: "making", ...m }),
      made: (t, toolCallId) => { host.peek(t.userId, t.pool, t.threadId)?.publish({ type: "made", toolCallId }); this.userEvents.changed(t.userId); },
      log: this.log,
    });
    // Threads' lasting /tmp: the unit's tmpfs (TemporaryFileSystem=). Without it their commands are refused, never moved to disk.
    const threadTmp = this.opts.threadTmp ?? join(this.opts.home, THREAD_TMP);
    if (threadTmp !== "home" && !isTmpfs(threadTmp)) this.log(`threads' commands are refused: ${threadTmp} is not a tmpfs; re-run daemon/deploy/install.sh (Debian) or rebuild NixOS (docs/daemon.md, "Deployment")`);
    // Each thread's commands in a cgroup of their own under a memory.high (Delegate= in the unit). Without one they are refused.
    let cgroups: Cgroups | { refused: string } | undefined;
    if (this.opts.cgroups !== "none") {
      try { cgroups = Cgroups.open(); } catch (err) {
        cgroups = { refused: (err as Error).message };
        this.log(`threads' commands are refused: ${cgroups.refused}`);
      }
    }
    // Where the front door is, read at every sandbox start, so a change in web access applies to the next command.
    const workspace = new Workspace(keyring, users, {
      threadTmp,
      ...cgroups ? { cgroups } : {},
      excludePorts: this.sandboxExcluded, frontDoor: () => web.frontDoor(), log: this.log, bwrap: this.opts.bwrap, pasta: this.opts.pasta,
      mullvad: () => (this.mullvad.configured ? { dial: this.mullvad.dial, port: this.mullvad.port } : undefined),
      // Whether a thread's calls stay local, for what its family's folders may read. Asked at each run, once the models below exist.
      restricted: (u, p, thread) => isRestricted(models.callContext(u, p, thread)),
      // A family member's folder is mounted only when its thread is in the reader's pool and not the other one (folders are named by ID alone).
      onlyIn: (u, p) => {
        const o = memory.openOwnerView(u);
        try {
          const ids = (pool: Pool) => new Set(o[pool].listThreads({ includeHidden: true }).map((t) => t.id));
          const mine = ids(p), other = ids(p === "general" ? "private" : "general");
          return (id) => mine.has(id) && !other.has(id);
        } finally {
          o.close();
        }
      },
      // A run's relay opened a pull request: the CI-watch poller records it (DESIGN.md, "CI wakes").
      onPullCreate: (t, pr) => forge.record(t.userId, t.pool, t.threadId, pr.repo, pr.number),
      onGitRename: (userId, from, to) => forge.renamed(userId, from, to),
      // Command output (docs/workspace.md, "Command output"): kept in the thread's pool, and streamed to its open views as it comes.
      outputs: (t, fn) => { const v = memory.openThreadView(t.userId, t.pool); try { return fn(v.own.outputs); } finally { v.close(); } },
      onOutput: (t, e) => host.peek(t.userId, t.pool, t.threadId)?.output(e),
      // Its project chat's card says what an idle thread waits on, its jobs among them.
      onJobs: (t) => { host.peek(t.userId, t.pool, t.threadId)?.unbuffered({ type: "jobs" }); const parent = children.parentOf(t.userId, t.pool, t.threadId); if (parent) host.changed(t.userId, t.pool, parent, t.threadId); },
      // A background command ended: its thread gets a notice, as a background subagent's result, and an idle thread wakes once.
      onJobEnd: (t, job, output) => {
        // A job the agent stopped itself: its jobs stop already said so, and a notice would only cost a turn each.
        if (job.state === "stopped" && job.reason === STOPPED_BY_AGENT) return;
        const content = jobNotice(job, output);
        const details = { status: "job", quiet: true, id: randomBytes(8).toString("hex") };
        try {
          delegation.deliver({ user: { id: t.userId }, pool: t.pool, threadId: t.threadId } as Parameters<Delegation["deliver"]>[0], content, details);
          host.delivered(t.userId, t.pool, t.threadId, content, details);
          // A job lyricad stopped (Lock, shutdown, a forgotten thread) only leaves its notice: waking then would spend a turn on nothing.
          if (job.state === "stopped") return;
          // Jobs that end close together wake the thread once, a few seconds after the first, with all their notices.
          wakeSoon(t, "job", JOB_WAKE);
        } catch (err) {
          this.log(`a background command's notice wasn't delivered: ${(err as Error).name}`);
        }
      },
    });
    if (this.opts.selfTest !== false) {
      const refused = await workspace.selfTest();
      if (refused) {
        this.log(`network is off for every thread: ${refused}`);
        this.testNetworkAgain(workspace, this.opts.networkRetryMs ?? 10_000);
      }
    }
    const memory = new Memory(keyring, users);
    const models = new Models(keyring, users);
    models.setPlanCatalog(planCatalog);
    // The Claude plan runs Claude Code in each user's own folders in their home (docs/models.md, "Claude on the user's plan"):
    // the Agent SDK's copy, or the operator's (LYRICA_CLAUDE_CODE, which NixOS needs). Its notices name no message text.
    useClaudePlanHome((userId) => workspace.claudePlanDirs(userId), process.env.LYRICA_CLAUDE_CODE || undefined);
    onClaudePlanNotice((line) => this.log(`Claude plan: ${line}`));
    models.setCodexImages((userId, request, signal, check) => codexImage({ ...workspace.codexBox(userId), log: this.log }, request, signal, check));
    const persona = new PersonaStore(keyring.self());
    const cwd = join(this.opts.home, "run");
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    // A subagent's approvals are asked in its thread and its parent's, through the host built next.
    let host!: ThreadHost;
    let forge!: ForgeWatcher;
    // How often sites turn the agent's web tools away, by status and bot check only; logged once a day.
    const webTally = new WebTally(() => keyring.self(), this.log);
    const tally = webTally.count.bind(webTally);
    const delegation = new Delegation({ users, memory, models, workspace, cwd, limits: this.opts.delegation, approve: (r, signal) => host.approveSubagent(r, signal), name: () => selfName(keyring.self()), searxng: () => searxngAddress(keyring.self()), kiwix: () => kiwixAddress(keyring.self()), botChecks: () => botChecks(keyring.self()), tally });
    const projects = new Projects(users);
    // A hidden project stops as a paused one does.
    const stopped = (u: string, p: Pool, project: string) => projects.paused(u, p, project) || hiddenThread(memory, u, p, project);
    const watcher = new Watcher({ memory, models, host: () => host, delayMs: this.opts.watchMs, log: this.log, name: () => selfName(keyring.self()),
      wanted: (u, p, project) => { const s = projects.settings(u, p, project); return s.watch && s.checkIn && !stopped(u, p, project); },
      restricted: (u, p, thread) => isRestricted(models.callContext(u, p, thread)),
      threads: (u, p, project) => ({
        open: children.projectThreads(u, p, project).filter((t) => t.state !== "resolved").map((t) => t.id), lines: children.projectLines(u, p, project),
      }),
      tell: async (u, p, project, thread, text) => { await children.tellFromProject(u, p, project, thread, text); },
      store: (u, p, project, content, details) => children.storeLook(u, p, project, content, details),
    });
    // A project's thread whose turn ended with an error, or that waits for an approval, is a trigger for a look.
    const projectOf = (u: string, p: Pool, thread: string) => {
      try { const v = memory.openThreadView(u, p); try { return v.own.projectOf(thread); } finally { v.close(); } } catch { return undefined; }
    };
    /** Threads whose turn's last word so far is an error, by `user/pool/thread`, with that error in plain words: a retry that answers clears it. */
    const erred = new Map<string, string>();
    /** Threads whose last turn was stopped, by `user/pool/thread`. */
    const aborted = new Set<string>();
    const children = new ChildThreads({
      users, memory, models, workspace, delegation, host: () => host, limits: this.opts.threads, wakeMs: this.opts.childWakeMs, log: (line) => this.log(line),
      paused: stopped,
      project: (u, p, project) => projects.settings(u, p, project),
      held: (u, p, t) => sameFile.held(u, p, t),
      messaged: (u, p, from, to) => sameFile.messaged(u, p, from, to),
      draft: (u, p, project, change) => { projects.set(u, p, project, { draftInstructions: change.instructions }); },
      instructions: (u, p, project, change) => {
        // Ask first only turns on here: the user alone turns it off, in Project settings.
        if (change.askFirst) projects.set(u, p, project, { askFirst: true });
        const askFirst = projects.settings(u, p, project).askFirst;
        if (change.text === undefined) return { askFirst };
        if (askFirst) {
          projects.set(u, p, project, { draftInstructions: change.text });
          return { askFirst, drafted: true };
        }
        const view = memory.openThreadView(u, p);
        try { view.own.setProjectInstructions(project, change.text, "lyrica"); } finally { view.close(); }
        projects.set(u, p, project, { draftInstructions: null });
        return { askFirst, saved: true };
      },
      updated: (u, p, project, thread) => watcher.updated(u, p, project, thread),
      wakeups: (): Wakeups => wakeups,
      watch: (u, p, t, repo, n) => forge.watch(u, p, t, repo, n),
      watchable: (u, t) => forge.watchable(u, t),
      // What will wake an idle thread (docs/delegation.md, "Told when a child ends"): the agent's running commands, CI not yet reported, wake-ups.
      waits: (u, p, t, since, own) => [
        ...workspace.jobs.list({ userId: u, pool: p, threadId: t }).filter((j) => j.state === "running" && !j.kind).map((j) => `background command ${j.id}${j.name ? ` (${j.name})` : ""}`),
        ...forge.pending(u, p, t, since, own).map((w) => `CI on ${w.repo}#${w.number}`),
        ...(wakeups.list(u, p, t).length ? ["a wake-up"] : []),
      ],
    });
    const wakeups: Wakeups = new Wakeups({ memory, host: () => host, children, log: this.log });
    forge = new ForgeWatcher({
      memory, workspace, wakeups, log: this.log,
      // Open views of the thread reload its changes badge; its project chat reloads its card.
      changed: (u, p, t) => { host.peek(u, p, t)?.publish({ type: "pull" }); const parent = children.parentOf(u, p, t); if (parent) host.changed(u, p, parent, t); },
    });
    // Two threads on one file: the second is held once and the first is told, steered into its turn or kept for its next.
    const sameFile = new SameFile({
      exists: (u, p, t) => { const v = memory.openThreadView(u, p); try { return !!v.own.getThread(t); } finally { v.close(); } },
      busy: (u, p, t) => host.busy(u, p, t),
      tell: (u, p, to, from, text) => {
        if (!host.busy(u, p, to)) return host.get(u, p, to).appendParent(text, from);
        host.get(u, p, to).send(text, { fromThread: from }).catch((err) => this.log(`couldn't tell a thread about a shared file: ${firstLine(err as Error)}`));
      },
      changed: (u, p, threads) => {
        for (const t of threads) { const parent = children.parentOf(u, p, t); if (parent) host.changed(u, p, parent, t); }
      },
    });
    host = new ThreadHost({
      users, memory, models, workspace, persona, delegation, cwd, log: this.log, sameFile, searxng: () => searxngAddress(keyring.self()), kiwix: () => kiwixAddress(keyring.self()), botChecks: () => botChecks(keyring.self()), tally,
      idleMs: this.opts.idleMs ?? 15 * 60_000, permissionMs: this.opts.permissionMs ?? 5 * 60_000, offlineRetryMs: this.opts.offlineRetryMs,
      codePulls: (u, p, t) => forge.codePulls(u, p, t),
      // The thread list hears when a clip starts and ends, so its row pulses meanwhile (docs/ux.md §6).
      clips: (u, p, t, make, toolCallId) => { clips.start({ userId: u, pool: p, threadId: t }, make, toolCallId); this.userEvents.changed(u); },
      clipsMaking: (u, p, t) => clips.making(u, p, t),
      resume: (u, p, t, at, note) => wakeups.resume(u, p, t, at, note),
      paused: (u, p, t) => { const project = projectOf(u, p, t); return !!project && project !== t && stopped(u, p, project); },
      threads: children, onTurn: (u, p, t, working, byPerson) => {
        children.turn(u, p, t, working);
        if (!working) routines.ended(u, p, t);
        const k = `${u}/${p}/${t}`;
        if (working) { erred.delete(k); aborted.delete(k); if (byPerson) { watcher.wrote(u, p, t); children.personWrote(u, p, t); } return watcher.turnStarted(u, p, t); }
        // Only a turn the person wrote in resets the run of looks; a child's wake or a marked message isn't one.
        if (byPerson ?? true) watcher.turnEnded(u, p, t);
        const error = erred.get(k);
        const failed = erred.delete(k);
        children.ended(u, p, t, failed ? "error" : aborted.delete(k) ? "stopped" : host.get(u, p, t).toolLimited ? "limited" : "done", error);
        if (!failed) return;
        const project = projectOf(u, p, t);
        if (project) watcher.failed(u, p, project, t, error);
      },
      onEvent: (u, p, t, e) => {
        if (["turn_start", "turn_end", "title", "settings", "permission", "permission_end", "child"].includes(e.type)) this.userEvents.changed(u);
        if (e.type === "permission" || e.type === "settings") queueMicrotask(() => this.push.tick());
        const k = `${u}/${p}/${t}`;
        if (e.type === "error" && host.busy(u, p, t) && !host.peek(u, p, t)?.compacting) erred.set(k, e.message);
        else if (e.type === "message_start" || e.type === "turn_start") { erred.delete(k); aborted.delete(k); }
        else if (e.type === "turn_end" && e.aborted) aborted.add(k);
        else if (e.type === "permission" || e.type === "permission_end") {
          const project = projectOf(u, p, t);
          if (project && project !== t) {
            host.changed(u, p, project, t);
            if (e.type === "permission") watcher.waiting(u, p, project, t);
          }
        }
      },
      projectThreads: (u, p, project) => children.projectLines(u, p, project),
      waitsForReports: (u, p, project) => !projects.settings(u, p, project).checkIn,
    });
    const proposals = new PersonaProposals(keyring.self(), users, persona);
    const sleep = new Sleep({ users, memory, models, persona, proposals, hasKey: (id) => keyring.hasUserKey(id) && !this.locks.has(id) && !this.stopping, cwd, limits: this.opts.sleep, log: this.log });
    sleep.events.on("event", (e) => this.userEvents.changed(e.userId));
    const prefs = new ThreadPrefs((id) => users.userDb(id));
    host.draining = this.drainingNow;
    const shares = new ThreadShares(keyring.self());
    const routines = new Routines({ memory, host: () => host, children, zone: (id) => zoneOf(users.get(id)?.profile ?? {}), log: this.log });
    const embedder = new Embedder({ users, memory, models, hasKey: (id) => keyring.hasUserKey(id), log: this.log });
    this.services = { routines, wakeups, forge, clips, users, memory, models, workspace, persona, proposals, delegation, children, projects, watcher, sleep, host, web, tailnet: this.tailnet, prefs, shares, embedder };
    this.rememberName(selfName(keyring.self()));
    await web.resume();
    await this.finishDeletes();
    for (const u of users.all()) {
      if (await keyring.loadSavedKey(u.id)) {
        await this.keyAvailable(u.id);
        this.log(`unlocked a user with saved credentials`);
      }
    }
    this.log("lyricad is unlocked");
  }

  /**
   * Checks a login and unlocks the user's key. While the user is being locked it waits for the lock to end and unlocks
   * again: the lock drops the key this one put back, and unmounts the home.
   */
  async login(login: string, password: string): Promise<User> {
    const { users } = this.services!;
    let user = await users.authenticate(login, password);
    for (let lock; (lock = this.locks.get(user.id));) {
      await lock.catch(() => {});
      user = await users.authenticate(login, password);
    }
    return user;
  }

  /**
   * The user's key is in memory: mount their home workspace and load their scheduled turns, once however many logins
   * ask. False when a Lock came meanwhile and took the key: the login checks the password again.
   */
  async keyAvailable(userId: string): Promise<boolean> {
    if (!this.mounted.has(userId)) {
      let opening = this.opening.get(userId);
      if (!opening) this.opening.set(userId, opening = this.open(userId).finally(() => { this.opening.delete(userId); }));
      await opening;
    }
    return !this.locks.has(userId) && this.keyring.hasUserKey(userId);
  }

  /** The work of keyAvailable. A failed mount leaves tools failing with the reason. */
  private async open(userId: string): Promise<void> {
    // A yes covers one call of a turn that has started. Before any turn of theirs runs, one still stored is a crash's.
    if (!this.cleared.has(userId)) {
      try {
        this.services!.workspace.settings(userId).clearGrants();
        this.cleared.add(userId);
      } catch (err) {
        this.log(`clearing unused approvals failed: ${(err as Error).name}`);
      }
    }
    const pushUser = this.services!.users.get(userId);
    if (pushUser) void this.push.check(pushUser, true).catch(() => this.log("push check failed"));
    // Local endpoints read again once per run, in the background, so stored model details catch up with discovery.
    if (pushUser) void this.services!.models.rereadLocal(pushUser).catch(() => {});
    try {
      await this.services!.workspace.mountHome(userId);
      this.mounted.add(userId);
    } catch (err) {
      this.log(`the home workspace didn't mount: ${(err as Error).message.split("\n")[0]}`);
    }
    // A wipe made while this user was locked finishes before anything reads their threads.
    try {
      await this.finishWipe(userId);
    } catch (err) {
      this.log(`finishing a memory wipe failed: ${(err as Error).name}`);
    }
    // A Lock since then has stopped the scheduled turns already, and unmounts the home once this ends.
    if (this.locks.has(userId)) return;
    // Scheduled turns wait in the encrypted pools and fire on the tick while unlocked.
    try {
      this.services!.wakeups.load(userId);
      this.services!.routines.load(userId);
      this.services!.forge.load(userId);
    } catch (err) {
      this.log(`loading scheduled turns failed: ${(err as Error).name}`);
    }
    // Child threads a restart left working are idle now, and their parents are told.
    try {
      this.services!.children.recover(userId);
    } catch (err) {
      this.log(`recovering child threads failed: ${(err as Error).message.split("\n")[0]}`);
    }
    // A night slept through without this key sleeps now.
    void this.services!.sleep.catchUp(userId, (pool) => this.lastSleepAt(userId, pool)).catch((err: Error) => this.log(`catching up on sleep failed: ${err.name}`));
  }

  /** The pool's last sleep time already passed in the user's zone, as an ISO time. */
  lastSleepAt(userId: string, pool: Pool, now = new Date()): string {
    return lastTimeOf(this.poolSleepTime(userId, pool), zoneOf(this.services!.users.get(userId)?.profile ?? {}), now);
  }

  /**
   * After users leave a browser session: anyone who turned "stay unlocked" off
   * and is in no other session is locked, as with Lock.
   */
  async loggedOut(userIds: string[]): Promise<void> {
    if (!this.services) return;
    for (const id of userIds) {
      if (!this.keyring.hasUserKey(id) || this.sessions.holders(id) > 0) continue;
      if (!this.services!.users.stayUnlocked(id)) await this.lockUser(id);
    }
  }

  /** Lock: stops the user's threads, unmounts their home, drops their key and every session of theirs. */
  lockUser(userId: string): Promise<void> {
    // First, at once: no request or stream gets past userFor from here on.
    this.sessions.dropUser(userId);
    let lock = this.locks.get(userId);
    if (!lock) this.locks.set(userId, lock = this.lockNow(userId).finally(() => { this.locks.delete(userId); }));
    return lock;
  }

  private async lockNow(userId: string): Promise<void> {
    // The key goes when all of it has stopped, or after a few seconds whatever still runs.
    const limited = async (step: (late: Promise<void>) => Promise<void>) => {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<void>((r) => { timer = setTimeout(r, this.opts.lockWaitMs ?? LOCK_WAIT_MS); });
      try { await step(late); } finally { clearTimeout(timer); }
    };
    // Whatever fails (a write to a full disk), the key goes and the home is unmounted.
    const failed = (err: Error) => this.log(`stopping a user's work for Lock failed: ${err.name}`);
    await limited((late) => this.stopWork(userId, late)).catch(failed);
    // Before the key goes: a thread stores the messages still waiting in it as it closes. It has a limit of its own,
    // so a subagent or a sleep run that ignored its stop doesn't cost the threads their messages.
    await limited((late) => this.services!.host.close(userId, late)).catch(failed);
    // Again, once the turns are stopped: one may have started a command or a clip while the subagents were stopping.
    try { this.stopRunning(userId); } catch (err) { failed(err as Error); }
    this.keyring.lockUser(userId);
    this.cleared.delete(userId);
    // Recall's vectors held in memory belong to the user too: they go with the key.
    forgetVectors(this.services!.users.userDir(userId) + "/");
    // A mount still under way has to finish first, or it would leave the files readable without the key.
    await this.opening.get(userId)?.catch(() => {});
    await this.services!.workspace.unmountHome(userId).catch((err: Error) => this.log(`unmounting a home workspace failed: ${firstLine(err)}`));
    this.mounted.delete(userId);
  }

  /** Stops everything running for the user: scheduled turns, subagents, child threads, sleep. Their key stays. Waits no longer than `late`. */
  private async stopWork(userId: string, late?: Promise<void>): Promise<void> {
    const s = this.services!;
    // One that fails doesn't keep the rest from stopping.
    let error: unknown;
    const failed = (err: unknown) => { error ??= err; };
    const attempt = (step: () => void) => { try { step(); } catch (err) { failed(err); } };
    attempt(() => s.wakeups.drop(userId));
    attempt(() => s.routines.drop(userId));
    attempt(() => s.forge.drop(userId));
    attempt(() => this.stopRunning(userId));
    // Subagent runs record how they ended in user.db, and a sleep run in the pool, so they stop before the key goes.
    await inTime(s.delegation.stopAll(userId), late).catch(failed);
    await s.children.lock(userId, late).catch(failed);
    attempt(() => s.watcher.close(userId));
    await inTime(s.sleep.stop(userId), late).catch(failed);
    if (error) throw error;
  }

  /** The background commands and clips running for the user stop, and their machine passwords are forgotten. */
  private stopRunning(userId: string): void {
    const { workspace, clips } = this.services!;
    workspace.jobs.stopUser(userId, `${this.name()} locked`);
    workspace.forgetPasswords(userId);
    clips.stop(`${this.name()} locked`, userId);
  }

  /**
   * Wipe memory (DESIGN.md, "Wiping memory"): every user's threads and
   * memories in both pools, and their thread files; with `only`, that user's
   * alone, and only their running work is waited for. Running work stops first;
   * a locked user's user.db and home are cleaned at their next unlock. Users
   * stay signed in. `filesLeft` when an unlocked user's thread files couldn't all go:
   * their next unlock and the nightly sweep try again. Logs a count only. While anything is running (a turn, a
   * subagent, a sleep run) it is sent a stop and nothing is wiped: the
   * result lists what was running, and the wipe is asked for again.
   */
  async wipeMemory(only?: string, keepSkills = false): Promise<{ wiped: boolean; busy: BusyItem[]; filesLeft?: boolean }> {
    const s = this.services!;
    if (this.wipingNow) throw new HttpError(409, "a wipe is already running");
    // From here no new turn starts (refuseWhileDraining, host.draining) and ticks and sleep wait, until the wipe is done or gives way.
    this.wipingNow = true;
    s.host.draining = true;
    try {
      const busy = this.busy().filter((b) => !only || b.userId === only);
      if (busy.length) {
        for (const b of busy) {
          if (b.kind === "turn" && b.pool && b.threadId) await s.host.get(b.userId, b.pool, b.threadId).stop();
          else if (b.kind === "subagent") await s.delegation.stopAll(b.userId);
          else if (b.kind === "sleep") await s.sleep.stop(b.userId);
        }
        return { wiped: false, busy };
      }
      const unlocked = s.users.all().map((u) => u.id).filter((id) => (!only || id === only) && this.keyring.hasUserKey(id));
      for (const id of unlocked) {
        await this.stopWork(id);
        await s.host.close(id);
      }
      const n = wipePools(this.keyring, s.users, only, keepSkills);
      for (const id of unlocked) {
        try {
          await this.finishWipe(id, true);
        } catch (err) {
          this.log(`finishing a memory wipe failed: ${err instanceof NotRemoved ? err.message : (err as Error).name}`);
        }
        // Whatever the files did: without these, nothing they schedule from now on would run until they unlock again.
        try {
          s.wakeups.load(id);
          s.routines.load(id);
          s.forge.load(id);
        } catch (err) {
          this.log(`loading scheduled turns failed: ${(err as Error).name}`);
        }
        this.userEvents.changed(id);
      }
      this.log(`wiped memory for ${n} users`);
      const left = unlocked.some((id) => homeWipePending(this.keyring.self(), id));
      return { wiped: true, busy: [], ...left ? { filesLeft: true } : {} };
    } finally {
      this.wipingNow = false;
      s.host.draining = this.drainingNow;
      if (!this.drainingNow) this.undrained();
    }
  }

  /**
   * Deleting a user (DESIGN.md, "Deleting a user"), after the rules and the
   * administrator's password are checked. While any of their work runs (a
   * turn, a subagent, a sleep run) it is sent a stop and nothing is deleted:
   * the result lists it, and the delete is asked for again. Then they are
   * locked (signed out everywhere, work stopped, key dropped, home
   * unmounted), their saved key is forgotten, their rows in self.db go, and
   * then their folder. Logs nothing about them.
   */
  async deleteUser(actor: User, target: User): Promise<{ deleted: boolean; busy: BusyItem[] }> {
    const s = this.services!;
    if (this.wipingNow) throw new HttpError(409, "Lyrica is wiping memory");
    s.users.checkDelete(actor, target);
    const busy = this.busy().filter((b) => b.userId === target.id);
    if (busy.length) {
      for (const b of busy) {
        if (b.kind === "turn" && b.pool && b.threadId) await s.host.get(b.userId, b.pool, b.threadId).stop();
        else if (b.kind === "subagent") await s.delegation.stopAll(b.userId);
        else if (b.kind === "sleep") await s.sleep.stop(b.userId);
      }
      return { deleted: false, busy };
    }
    if (this.keyring.hasUserKey(target.id)) await this.lockUser(target.id);
    else this.sessions.dropUser(target.id);
    s.users.deleteUser(actor, target);
    // A lock keeps what waits for the user's return; nobody returns from a delete.
    s.sleep.forget(target.id);
    for (const pool of POOLS) {
      this.userSleptOn.delete(`${target.id}/${pool}`);
      this.sleepersDue.delete(`${target.id}/${pool}`);
    }
    await this.keyring.dropSavedKey(target.id).catch((err: Error) => this.log(`forgetting a deleted user's saved key failed: ${firstLine(err)}`));
    await this.finishDeletes();
    this.log("deleted a user");
    return { deleted: true, busy: [] };
  }

  /** Removes the folders of deleted users still on disk: right after a delete, and at each unlock after one was interrupted. */
  private async finishDeletes(): Promise<void> {
    const s = this.services!;
    for (const id of s.users.pendingDeletes()) {
      try {
        if (existsSync(s.users.userDir(id)) && isMounted(s.workspace.homeDir(id))) await s.workspace.unmountHome(id);
        await s.users.removeUserFiles(id);
      } catch (err) {
        this.log(`removing a deleted user's folder failed: ${firstLine(err as Error)}`);
      }
    }
  }

  /**
   * The key-needing half of a wipe, when this user waits for one: their
   * user.db rows, then their thread folders once the home is mounted. Right
   * after the wipe (`now`) every folder goes; at a later unlock, as the
   * nightly sweep does, only the folders of threads that don't exist, so
   * threads made since keep theirs.
   */
  private async finishWipe(userId: string, now = false): Promise<void> {
    const s = this.services!;
    const self = this.keyring.self();
    // Skills a wipe set aside to keep go into the fresh pools first. A failure leaves the set-aside files for the
    // next unlock and never stops the rest of the wipe.
    try {
      s.memory.carrySkills(userId);
    } catch (err) {
      this.log(`keeping skills through a wipe failed: ${(err as Error).name}`);
    }
    if (wipePending(self, userId)) {
      finishWipe(self, userId, s.users.userDb(userId));
    }
    if (!homeWipePending(self, userId) || !isMounted(s.workspace.homeDir(userId))) return;
    if (now) {
      await wipeHome(s, userId);
      homeWiped(self, userId);
    } else {
      // As the nightly sweep, without holding up the unlock; a failure leaves the wipe pending for the next one.
      void this.sweepUser(userId).then((c) => { if (!c.failed) homeWiped(self, userId); }, (err: Error) => this.log(`finishing a wipe's folders failed: ${err.name}`));
    }
  }

  /** The nightly sleep time, `HH:MM` (self.db `settings`): each user sleeps at it in their own time zone, the night's chores at it in the server's. */
  sleepTime(): string {
    const row = this.keyring.self().prepare("SELECT value FROM settings WHERE key = 'sleep.time'").get() as { value: string } | undefined;
    return row?.value ?? "04:00";
  }

  /** When a user's pool sleeps: its own time, set on the Sleep page, or the server's sleep time. */
  poolSleepTime(userId: string, pool: Pool): string {
    return this.services?.sleep.time(userId, pool) ?? this.sleepTime();
  }

  private tick(now = new Date()): void {
    const before = this.tickedAt;
    this.tickedAt = now.getTime();
    if (!this.services) return;
    this.push.tick();
    if (!this.draining && !this.wipingNow) {
      this.services.children.drainWakes();
      this.services.wakeups.tick(now);
      this.services.sleep.resumeWaiting();
      this.services.children.watchIdle(now);
      this.services.children.watchWaits(now.getTime());
      this.services.routines.tick(now);
      this.services.forge.tick(now);
      void this.services.embedder.tick(now.getTime());
      if (now.getTime() - this.prunedAt >= 3600_000) {
        this.prunedAt = now.getTime();
        // Model lists, once a day each: a model an endpoint drops is marked missing, as by Refresh.
        void this.services.models.rereadDaily(now.getTime()).catch(() => {});
        try {
          const n = this.services.sleep.prune(now);
          if (n) this.log(`sleep: ${n} old phase threads forgotten`);
        } catch (err) { this.log(`forgetting old sleep threads failed: ${(err as Error).name}`); }
      }
    }
    const waiting = this.draining || this.wipingNow;
    // Due once its time has passed, within SLEEP_DUE_MS: a tick late by a stalled event loop, or a time that the clocks
    // skip that night (a change to summer time), still sleeps. However long ago, when it passed since the last tick:
    // the machine was asleep or paused over it.
    const isDue = (at: string) => now.getTime() - Date.parse(at) < SLEEP_DUE_MS || (before !== undefined && Date.parse(at) > before);
    const night = lastTimeOf(this.sleepTime(), serverZone(), now);
    if (isDue(night) && this.sleptOn !== night) {
      this.sleptOn = night;
      if (waiting) this.sleepDue = true;
      else this.night(now);
    }
    const sleepers: Sleeper[] = [];
    for (const u of this.services.users.all()) {
      for (const pool of POOLS) {
        // Marked by the instant it was due: a locked user's pool with its own time sleeps (skipped, no key) at the
        // server's time, and still sleeps at its own once the key is back the same day.
        const key = `${u.id}/${pool}`, due = this.lastSleepAt(u.id, pool, now);
        if (!isDue(due) || this.userSleptOn.get(key) === due) continue;
        this.userSleptOn.set(key, due);
        sleepers.push({ userId: u.id, pool });
      }
    }
    if (!sleepers.length) return;
    if (waiting) for (const x of sleepers) this.sleepersDue.add(`${x.userId}/${x.pool}`);
    else void this.sleepNight(sleepers);
  }

  /** The night's chores, at the sleep time in the server's zone: model cleanup, the sweep, idle project threads. */
  private night(now: Date): void {
    if (!this.services) return;
    try { this.services.models.prune(); } catch (err) { this.log(`model cleanup failed: ${(err as Error).name}`); }
    void this.sweep(now);
    for (const u of this.services.users.all()) {
      if (!this.keyring.hasUserKey(u.id)) continue;
      try { this.services.children.autoResolve(u.id, now); } catch (err) { this.log(`resolving idle project threads failed: ${(err as Error).name}`); }
    }
  }

  private readonly sweeping = new Map<string, Promise<SweepCounts>>();

  /** One user's sweep (sweepUser): the night's, a wipe's or Sweep orphan data's. One asked for while another runs gets that one's counts. */
  sweepUser(userId: string, now = new Date()): Promise<SweepCounts> {
    let running = this.sweeping.get(userId);
    if (!running) {
      running = sweepUser(this.services!, userId, now, (line) => this.log(line)).finally(() => this.sweeping.delete(userId));
      this.sweeping.set(userId, running);
    }
    return running;
  }

  /** Clears what removed turns and forgotten threads left in each mounted home workspace. Logs counts only. */
  async sweep(now = new Date()): Promise<void> {
    const s = this.services;
    if (!s) return;
    const total: SweepCounts = { snapshots: 0, records: 0, folders: 0, worktrees: 0, packages: 0, caches: 0, stores: 0, failed: 0 };
    for (const id of [...this.mounted]) {
      try {
        const c = await this.sweepUser(id, now);
        for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += c[k];
      } catch (err) {
        this.log(`sweep failed: ${(err as Error).name}`);
      }
    }
    this.log(`sweep: ${sweepLine(total)}`);
  }

  /**
   * The scheduled sleep: these users' pools (a bare user ID: both pools;
   * every user's when left out). Each user's pools sleep one after the other,
   * and users side by side: one user's long night never holds up another's
   * (Sleep queues each user's runs; a model host queues work for its GPUs).
   * A user without a key is skipped (no-key); a pool in manual mode isn't
   * run, nor one already asked for or sleeping; a pool with nothing new is
   * skipped (no-activity).
   */
  async sleepNight(who?: (string | Sleeper)[]): Promise<void> {
    const s = this.services;
    if (!s) return;
    const known = new Set(s.users.all().map((u) => u.id));
    const due = (who ?? [...known]).flatMap((x): Sleeper[] => (typeof x === "string" ? POOLS.map((pool) => ({ userId: x, pool })) : [x]))
      .filter((x) => known.has(x.userId));
    const byUser = new Map<string, Sleeper[]>();
    for (const x of due) byUser.set(x.userId, [...(byUser.get(x.userId) ?? []), x]);
    await Promise.all([...byUser.values()].map((mine) => this.sleepUser(mine)));
  }

  private async sleepUser(due: Sleeper[]): Promise<void> {
    const s = this.services!;
    for (const [i, x] of due.entries()) {
      // A drain or a wipe that began while earlier pools slept: the rest wait for undrained().
      if (this.draining || this.wipingNow) {
        for (const later of due.slice(i)) this.sleepersDue.add(`${later.userId}/${later.pool}`);
        return;
      }
      if (this.keyring.hasUserKey(x.userId) && s.sleep.mode(x.userId, x.pool) === "manual") continue;
      // Already asked for (Sleep now, a catch-up at unlock): a second run would only record a no-activity skip.
      if (s.sleep.busy(x.userId, x.pool)) continue;
      await s.sleep.run(x.userId, x.pool, "scheduled").catch((err: Error) => this.log(`sleep failed: ${err.name}`));
    }
  }

  // --- Updates (updates.ts) ---

  get draining(): boolean { return this.drainingNow; }
  set draining(on: boolean) {
    this.drainingNow = on;
    if (this.services) this.services.host.draining = on || this.wipingNow;
  }

  /** New turns from outside are refused while an update drains or a memory wipe runs. */
  refuseWhileDraining(): void {
    if (this.drainingNow) throw new Updating();
    if (this.wipingNow) throw new HttpError(409, "Lyrica is wiping memory");
  }

  /** Back from a drain that gave up: the chores and sleeps that came due meanwhile run now. */
  undrained(): void {
    if (!this.services) return;
    if (this.sleepDue) {
      this.sleepDue = false;
      this.night(new Date());
    }
    if (this.sleepersDue.size) {
      const due = [...this.sleepersDue].map((key): Sleeper => {
        const at = key.lastIndexOf("/");
        return { userId: key.slice(0, at), pool: key.slice(at + 1) as Pool };
      });
      this.sleepersDue.clear();
      void this.sleepNight(due);
    }
  }

  /** What a drain waits for: turns, subagent runs and sleep runs. IDs only. */
  busy(): BusyItem[] {
    const s = this.services;
    if (!s) return [];
    return [
      ...s.host.working().map((t) => ({ kind: "turn" as const, ...t })),
      ...s.delegation.working().map((t) => ({ kind: "subagent" as const, ...t })),
      ...s.sleep.working().map((userId) => ({ kind: "sleep" as const, userId })),
    ];
  }

  /**
   * The checks probation waits for once unlocked: every open database
   * migrates and opens, the workspace self-test, the model router for each
   * user whose key is here, and the web UI's files. Check names and error
   * names only.
   */
  async health(): Promise<Health> {
    const commit = BUILD.build ?? "dev";
    const s = this.services;
    if (!s) return { commit, locked: true, checks: this.unlockError ? [{ name: "databases", ok: false, error: this.unlockError }] : [] };
    const checks: Health["checks"] = [];
    const check = (name: string, fn: () => void) => {
      try { fn(); checks.push({ name, ok: true }); } catch (err) { checks.push({ name, ok: false, error: `${(err as Error).name}: ${(err as Error).message.split("\n")[0]}` }); }
    };
    const keyed = s.users.all().filter((u) => this.keyring.hasUserKey(u.id));
    check("databases", () => {
      this.keyring.self().prepare("SELECT count(*) FROM users").get();
      for (const u of keyed) {
        s.users.userDb(u.id).prepare("SELECT count(*) FROM sqlite_master").get();
        s.memory.openOwnerView(u.id).close();
      }
    });
    check("workspace", () => { if (s.workspace.networkRefused) throw new Error(s.workspace.networkRefused); });
    check("models", () => {
      for (const u of keyed) {
        s.models.callContext(u.id, "general", "update-health");
        s.models.presets(u.id);
      }
    });
    check("web", () => { readFileSync(join(this.opts.webDir ?? DEFAULT_WEB, "index.html")); });
    return { commit, locked: false, checks };
  }

  state(cookie: string | undefined): State {
    if (this.settingUp) {
      const why = this.keyring.credentials ? this.keyring.credentials.unavailable() : "saving credentials isn't set up here";
      return { locked: true, setup: true, name: this.name(), users: [], credentials: why ? { available: false, reason: why } : { available: true } };
    }
    if (!this.services) return { locked: true, name: this.name(), users: [] };
    const ids = this.sessions.users(cookie) ?? new Set<string>();
    const users = [...ids].map((id) => this.services!.users.get(id)).filter((u): u is User => !!u && this.keyring.hasUserKey(u.id));
    return { locked: false, name: this.name(), users: users.map(card), ...BUILD };
  }

  /**
   * On SIGTERM: stop sessions, close databases, stop listening. Must end well
   * within the unit's TimeoutStopSec (30 s), or systemd kills lyricad before
   * running turns are kept. No scheduled work starts once it has begun, and a
   * step that takes over two seconds is logged by name, so a slow stop says
   * what held it.
   */
  async stop(): Promise<void> {
    const began = performance.now();
    this.stopping = true;
    clearInterval(this.nightly);
    clearInterval(this.addressCheck);
    clearTimeout(this.networkRetry);
    const step = async (name: string, run: () => unknown): Promise<void> => {
      const t = performance.now();
      await run();
      const ms = performance.now() - t;
      if (ms > 2000) this.log(`stopping: ${name} took ${(ms / 1000).toFixed(1)} s`);
    };
    await step("listeners", () => Promise.all(this.servers.map((s) => new Promise((r) => { s.close(r); (s as { closeAllConnections?: () => void }).closeAllConnections?.(); }))));
    this.mullvad.stop();
    this.servers.length = 0;
    const s = this.services;
    this.external.close();
    if (s) {
      await step("subagents", () => s.delegation.stopAll());
      for (const u of s.users.all()) s.workspace.jobs.stopUser(u.id, `${this.name()} stopped`);
      s.clips.stop(`${this.name()} stopped`);
      s.watcher.close();
      await step("sleep", async () => { for (const u of s.users.all()) await s.sleep.stop(u.id); });
      await step("threads", () => s.host.close());
      await step("homes", async () => { await Promise.all(this.opening.values()); await Promise.all([...this.mounted].map((id) => s.workspace.unmountHome(id).catch(() => {}))); });
      for (const u of s.users.all()) this.keyring.lockUser(u.id);
      s.web.close();
      // Only what is saved: a change still being checked when lyricad stops isn't kept.
      ({ front: this.frontSaved, names: this.frontNamesSaved } = s.web.saved());
    }
    this.userEvents.close();
    this.mounted.clear();
    this.services = undefined;
    try { this.keyring.self().close(); } catch { /* already locked */ }
    const socket = this.socketPath;
    if (socket && existsSync(socket)) rmSync(socket, { force: true });
    this.log(`lyricad stopped in ${((performance.now() - began) / 1000).toFixed(1)} s`);
  }

  /**
   * The extra listener. For an external proxy: only the listed proxies may
   * connect, and only their X-Forwarded-For is believed; HTTPS with lyricad's
   * own certificate, or plain HTTP on a Tailscale address. Direct: anyone may
   * connect, over HTTPS, and the client's own address is its address.
   */
  private listenExternal(o: Bind): Promise<Listener> {
    const trust: TrustForwarded = o.direct ? () => false : (remote) => this.external.proxies().includes(plainAddress(remote));
    const handler = (req: IncomingMessage, res: ServerResponse) => void this.handle(req, res, trust);
    const server: Listener = o.tls ? secureServer(o.tls, handler) : createServer({ requestTimeout: REQUEST_TIMEOUT_MS }, handler);
    if (!o.direct) server.on("connection", (socket) => { if (!trust(socket.remoteAddress ?? "")) socket.destroy(); });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(o.port, o.address, () => { server.off("error", reject); resolve(server); });
    });
  }

  /**
   * `plain`: one of the two plain-HTTP loopback listeners. A request there
   * addressed to a name that isn't this machine came through a forwarder to
   * loopback (the userspace tailscaled hands every port on the server's tailnet
   * address to the same port here), where the Secure login cookie can never
   * be set: it is sent to the HTTPS front door, or told why it can't log in.
   */
  private async handle(req: IncomingMessage, res: ServerResponse, trust: TrustForwarded = fromLoopback, via?: "tailnet", plain = false): Promise<void> {
    const started = performance.now();
    const method = req.method ?? "GET";
    let routeName = "(static)";
    res.once("close", () => this.log(`${method} ${routeName} ${res.statusCode} ${(performance.now() - started).toFixed(0)}ms`));
    try {
      // A target like "//" names no host, so it is no URL.
      if (!URL.canParse(req.url ?? "/", "http://lyricad")) throw new HttpError(400, "bad request");
      const url = new URL(req.url ?? "/", "http://lyricad");
      const path = url.pathname;
      const trusted = trust(req.socket.remoteAddress ?? "");
      const name = plain ? wrongDoor(req, trusted, this.services?.web.frontNames() ?? this.frontNamesSaved) : undefined;
      if (name !== undefined) {
        routeName = "(wrong door)";
        this.wrongDoor(name, path, url.search, method, res);
        return;
      }
      // The Forgejo/Gitea webhook answers only on the tailnet listener: a signed nudge to poll at once.
      if (method === "POST" && path.startsWith("/hooks/forge/")) {
        routeName = "/hooks/forge/:account";
        if (via !== "tailnet") throw new HttpError(404, "not found");
        sendJson(res, 200, await this.forgeHook(req, path));
        return;
      }
      if (!path.startsWith("/api/")) {
        if ((method === "GET" || method === "HEAD") && serveStatic(this.opts.webDir ?? DEFAULT_WEB, path, res, method === "HEAD")) return;
        throw new HttpError(404, "not found");
      }
      const found = match(this.routes, method, path);
      if (found === "method") throw new HttpError(405, "method not allowed");
      if (!found) throw new HttpError(404, "not found");
      routeName = found.route.pattern;
      // Setting up, only state and setup answer; locked, only state, unlock and setup (which says it's done).
      if (this.settingUp && routeName !== "/api/state" && routeName !== "/api/setup") throw new HttpError(503, "Lyrica isn't set up yet");
      const open = routeName === "/api/state" || routeName === "/api/unlock" || routeName === "/api/setup";
      if (!open && !this.services) throw new HttpError(503, "lyricad is locked");
      if (method !== "GET" && method !== "HEAD") checkOrigin(req, trusted, via === "tailnet" ? this.tailnetNames() : []);
      const r: Request = makeRequest(req, res, routeName, found.params, url, trust, via);
      const body = await found.route.handler(r);
      if (method !== "GET" && method !== "HEAD" && found.params.userId && res.statusCode >= 200 && res.statusCode < 300 && !UNLISTED.has(routeName)) this.userEvents.changed(found.params.userId);
      if (res.headersSent) return; // a stream, or a handler that answered itself
      sendJson(res, 200, body);
    } catch (err) {
      const status = err instanceof URIError ? 400 : statusOf(err);
      const message = status === 500 ? "internal error" : (err as Error).message;
      // By name only, as hosted sessions log: a message can quote what the handler was given.
      if (status === 500) this.log(`error in ${method} ${routeName}: ${(err as Error).name}${"code" in (err as object) ? ` ${String((err as { code: unknown }).code)}` : ""}`);
      // Offline says which models were tried, so the interface can show it the same way for chat, images and speech.
      const offline = err instanceof Offline ? { code: err.code, task: err.task, tried: err.tried } : {};
      const updating = err instanceof Updating ? { updating: true } : {};
      const running = err instanceof CommandsRunning ? { running: err.running } : {};
      // A model host's refusal keeps its code: need_repo opens the Repository field, above_recommended asks Save anyway.
      const refused = err instanceof HostRefused && HOST_CODES.includes(err.code) ? { code: err.code } : {};
      if (!res.headersSent) sendJson(res, status, { error: message, ...refused, ...offline, ...updating, ...running }, err instanceof HttpError ? err.headers : {});
      else res.end();
    }
  }

  private get frontFile(): string { return join(this.opts.home, FRONT_FILE); }

  /**
   * Whose forwarded headers a plain listener believes: loopback's, but only
   * while that listener's proxy is in front of it (the built-in Caddy on the
   * main port, `tailscale serve` on the serve port). The userspace tailscaled
   * hands every tailnet peer to loopback too, and those must not pick their
   * own address, host or scheme. The front comes from self.db once unlocked,
   * and before that from the file WebAccess keeps beside it; an install from
   * before that file believes loopback as it did, until its first unlock.
   */
  private behind(proxy: "builtin" | "tailnet"): TrustForwarded {
    return (remote) => fromLoopback(remote) && fronts(this.services?.web.front() ?? this.frontSaved, proxy);
  }

  /** The server's tailnet DNS name and address while `tailscale serve` is on, which a page it serves may name as its origin. */
  private tailnetNames(): string[] {
    const t = this.services?.web.tailnetHosts();
    return t ? [t.dnsName, ...(t.address ? [t.address] : [])] : [];
  }

  /**
   * A plain-HTTP request addressed to `name`: a page load is redirected to
   * the HTTPS front door when one is known (Direct at that very address, or
   * the Tailnet mode's name), else answered with one sentence; an API call
   * gets the sentence as its error, so an open login page shows it.
   */
  private wrongDoor(name: string, path: string, search: string, method: string, res: ServerResponse): void {
    const dir = this.external.direct();
    const t = this.services?.web.tailnetHosts();
    const to = dir?.addresses.includes(name) ? `https://${name}:${dir.port}` : t ? `https://${t.dnsName}` : undefined;
    const sentence = to
      ? `This address is plain HTTP, so you can't log in here. Use ${to}/ instead.`
      : "This address is plain HTTP, so you can't log in here. Turn on Tailnet or Direct in Administration › Web access, then use its https address.";
    // Once per name, and at most 64 names: anyone who reaches the port picks the name.
    if (!this.wrongDoors.has(name) && this.wrongDoors.size < 64) {
      this.wrongDoors.add(name);
      this.log(`a plain-HTTP request ${name ? `addressed to ${name}` : "with no Host header"}: ${to ? `sent to ${to}` : "no HTTPS front door to send it to"}`);
    }
    if (path.startsWith("/api/") || path.startsWith("/hooks/")) {
      sendJson(res, 403, { error: sentence });
      return;
    }
    if (to && (method === "GET" || method === "HEAD")) {
      res.writeHead(302, { ...SECURITY_HEADERS, location: `${to}${path}${search}`, "cache-control": "no-store" });
      res.end();
      return;
    }
    const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" })[c]!);
    const title = esc(this.nameSeen ?? DEFAULT_NAME);
    res.writeHead(403, { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>`
      // The app's --bg and --fg in both schemes (web/src/app.css), so a dark phone doesn't flash white.
      + "<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,sans-serif;color:#1d2626;background:#f7f8f8}"
      + "@media (prefers-color-scheme: dark){body{color:#e3eaea;background:#141818}}main{max-width:28rem;padding:1.5rem}h1{font-size:1.25rem;margin:0 0 .75rem}p{margin:0}</style></head>"
      + `<body><main><h1>${title}</h1><p>${esc(sentence)}</p></main></body></html>`);
  }

  /**
   * The Forgejo/Gitea tailnet webhook (DESIGN.md, "CI wakes"): a
   * signed nudge that makes the poller ask at once. One secret per Git
   * account; the signature says which account sent it. Nothing from the body
   * is kept or logged. During an update's drain it only answers, so no turn
   * starts.
   */
  private async forgeHook(req: IncomingMessage, path: string): Promise<{ ok: boolean }> {
    const accountName = decodeURIComponent(path.slice("/hooks/forge/".length));
    if (!accountName || accountName.includes("/")) throw new HttpError(404, "not found");
    const s = this.services;
    if (!s) throw new HttpError(503, "lyricad is locked");
    const body = await readBody(req, 256 * 1024);
    const got = req.headers["x-forgejo-signature"] ?? req.headers["x-gitea-signature"];
    if (typeof got !== "string") throw new HttpError(401, "unsigned");
    const matches: { userId: string; account: string }[] = [];
    for (const u of s.users.all()) {
      if (!this.keyring.hasUserKey(u.id)) continue;
      const a = s.workspace.settings(u.id).gitAccount(accountName);
      if (!a || (a.kind !== "forgejo" && a.kind !== "gitea") || !a.webhookSecret) continue;
      const want = createHmac("sha256", a.webhookSecret).update(body).digest("hex");
      const x = Buffer.from(want);
      const y = Buffer.from(got);
      if (x.length === y.length && timingSafeEqual(x, y)) matches.push({ userId: u.id, account: a.name });
    }
    if (!matches.length) throw new HttpError(401, "bad signature");
    let repo: string | undefined;
    try {
      const parsed = JSON.parse(body.toString("utf8")) as { repository?: { full_name?: unknown } };
      if (typeof parsed.repository?.full_name === "string") repo = parsed.repository.full_name;
    } catch { /* not JSON: no nudge */ }
    if (!repo) throw new HttpError(400, "no repository");
    if (this.draining) return { ok: true };
    for (const m of matches) await s.forge.webhook(m.userId, m.account, repo);
    return { ok: true };
  }

  /** The user named in the path, if this browser session is logged in as them and their key is in memory. */
  userFor(r: Request): User {
    const ids = this.sessions.users(r.cookie);
    if (!ids) throw new HttpError(401, "not logged in");
    const id = r.params.userId!;
    const user = this.services!.users.get(id);
    if (!user || !ids.has(id) || !this.keyring.hasUserKey(id)) throw new HttpError(401, "not logged in as this user");
    return user;
  }

  adminFor(r: Request): User {
    const user = this.userFor(r);
    if (!user.admin) throw new HttpError(403, "only an administrator can do this");
    return user;
  }
}

export function card(u: User): UserCard {
  const p = u.profile;
  return {
    id: u.id, login: u.login, displayName: p.displayName, pronouns: p.pronouns, admin: u.admin,
    ...(p.accent ? { accent: p.accent } : {}), ...(p.monogram ? { monogram: p.monogram } : {}),
  };
}

function hiddenThread(memory: Memory, userId: string, pool: Pool, threadId: string): boolean {
  const view = memory.openThreadView(userId, pool);
  try { return !!view.own.getThread(threadId)?.hidden; } finally { view.close(); }
}

/** An error's first line, for the journal: an outside tool's full output stays out of it. */
/** The last time wall time `time` (HH:MM) came in `zone`, as an ISO time. */
function lastTimeOf(time: string, zone: string, now: Date): string {
  const [hh, mm] = time.split(":").map(Number) as [number, number];
  const at = (day: Date) => { const w = wall(day, zone); return zonedTime(w.year, w.month, w.day, hh, mm, zone); };
  const today = at(now);
  return new Date(today <= now.getTime() ? today : at(new Date(now.getTime() - 86_400_000))).toISOString();
}

const firstLine = (err: Error): string => err.message.split("\n")[0]!.slice(0, 300);
