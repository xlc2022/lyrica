// Workspace defaults, machines, Git accounts, MCP servers, the Files panel and a thread's changes.

import { autoNames } from "../auto-name.ts";
import {
  WORKDIR, publicKeyOf, authorizedKeysLine, proxmoxAddress, GIT_KINDS, mcpCommand, mcpCommandLine, mcpEnv, mcpLimit, mcpPlace,
  type GitAccountConfig, type MachineConfig, type McpServerConfig, type Pool, ChangesUnavailable, commitFiles, fileSides,
  fileSidesMany, FILE_BATCH_MAX, type FileRead, repositoryChanges,
} from "@lyrica/core";
import type * as Api from "../api.ts";
import { HttpError, route, sendStream, type Route } from "../http.ts";
import type { Lyricad } from "../lyricad.ts";
import { redactUrl, unredactUrl } from "../redact.ts";
import { fromLyrica, isPdf, VIEW_LIMIT, viewHeaders, viewKind, withConsole } from "../file-view.ts";
import { relinkFiles, type Relinked } from "../relink.ts";
import { byteRange, checkPool, framed, owner, pick, poolOf, threadOf } from "./shared.ts";
import { changeNetwork, sendsOut, threadSettings } from "./thread-helpers.ts";
import type { RouteContext } from "./context.ts";

function checkKind(k: unknown): "ssh" | "proxmox" {
  if (k === undefined || k === "ssh") return "ssh";
  if (k !== "proxmox") throw new HttpError(400, "a machine's kind is ssh or proxmox");
  return k;
}

function networkDefaults(d: Lyricad, userId: string): Api.NetworkDefaults {
  const s = d.services!.workspace.settings(userId);
  return { general: s.defaultNetwork("general"), private: s.defaultNetwork("private") };
}

/** A Git account as the API shows it: never its token. The webhook is offered only where it would work. */
async function gitAccountInfo(d: Lyricad, a: GitAccountConfig): Promise<Api.GitAccountInfo> {
  const info: Api.GitAccountInfo = { name: a.name, kind: a.kind, host: a.host, account: a.account, pool: a.pool, offNetwork: a.offNetwork, ...(a.state ? { state: a.state } : {}) };
  if (a.kind !== "forgejo" && a.kind !== "gitea") return info;
  if (!a.webhookSecret) return info;
  try {
    if (!(await d.services!.workspace.forgeHostPrivate(a))) return info;
    const { dnsName } = await d.tailnet.serveName();
    info.webhook = { url: `https://${dnsName}/hooks/forge/${encodeURIComponent(a.name)}`, secret: a.webhookSecret };
  } catch { /* not on the operator's network, or no tailnet name: no webhook */ }
  return info;
}

/** An MCP server as the API shows it: never its token or its environment. */
function mcpServerInfo(m: McpServerConfig): Api.McpServerInfo {
  return {
    name: m.name, url: m.url ? redactUrl(m.url) : "", command: mcpCommandLine(m.command), host: mcpPlace(m), pool: m.pool,
    hasToken: !!m.token, hasEnv: Object.keys(m.env).length > 0, tools: m.tools, description: m.description, offNetwork: m.offNetwork,
    dailyLimit: m.dailyLimit, minuteLimit: m.minuteLimit, callsToday: m.callsToday, bypass: m.bypass,
    ...(m.state ? { state: m.state } : {}),
  };
}

/** An MCP server to add or check: a URL with an optional token, or a command with its environment (`KEY=value` lines). */
function mcpInput(input: Api.McpServerInput): { name: string; url: string; token?: string; command: string[]; env: Record<string, string>; pool: Pool; dailyLimit: number | null; minuteLimit: number | null; offNetworkConfirmed: boolean } {
  const command = String(input?.command ?? "").trim() ? mcpCommand(String(input.command)) : [];
  const env = mcpEnv(String(input?.env ?? ""));
  const token = input.token === undefined ? undefined : String(input.token);
  return {
    name: String(input.name ?? ""), url: String(input.url ?? ""), ...(token ? { token } : {}), command, env, pool: checkPool(input.pool),
    dailyLimit: mcpLimit(input.dailyLimit, "Calls per day"), minuteLimit: mcpLimit(input.minuteLimit, "Calls per minute"), offNetworkConfirmed: input.offNetworkConfirmed === true,
  };
}

/** A server's address or token changed, or it went: every open session of the user's reopens at its next turn with the servers as they are. */
function reloadMcp(d: Lyricad, userId: string): void {
  d.services!.host.reloadUser(userId);
}

function checkGitKind(kind: unknown): Api.GitKind {
  if (!GIT_KINDS.includes(kind as Api.GitKind)) throw new Error("a Git account is GitHub, Forgejo, Gitea or Other");
  return kind as Api.GitKind;
}

/** A machine as the API shows it: never its key or token. */
function machineInfo(m: MachineConfig): Api.MachineInfo {
  if (m.kind === "proxmox") {
    return {
      name: m.name, kind: "proxmox", address: proxmoxAddress(m.host, m.port), root: null, pool: m.pool, limit: m.limit,
      tokenId: m.username, hostKey: m.hostKey, offNetwork: m.offNetwork, lastUsed: m.lastUsed,
      ...(m.asUser ? { asUser: true } : {}), ...(m.state ? { state: m.state } : {}),
    };
  }
  const host = m.host.includes(":") ? `[${m.host}]` : m.host;
  return {
    name: m.name, kind: m.kind, address: `${m.username}@${host}${m.port === 22 ? "" : `:${m.port}`}`, root: m.root, pool: m.pool, limit: m.limit,
    keyLine: authorizedKeysLine(publicKeyOf(m.privateKey)), hostKey: m.hostKey, offNetwork: m.offNetwork, lastUsed: m.lastUsed,
    ...(m.asUser ? { asUser: true } : {}), ...(m.nixos ? { nixos: true } : {}), ...(m.state ? { state: m.state } : {}),
  };
}

/** Workspace defaults, allowed paths, SSH. */
export function workspaceRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
    route("GET", `${u}/thread-defaults`, (r) => {
      const user = d.userFor(r);
      return threadSettings(d, user, checkPool(r.query.get("pool") ?? "general"), "");
    }),
    route("GET", `${u}/network`, (r) => networkDefaults(d, d.userFor(r).id)),
    route("PATCH", `${u}/network/:pool`, async (r) => {
      const user = d.userFor(r);
      const body = await r.json<Api.NetworkChange>();
      const change = pick(body, ["internet", "services", "hosts", "uploads", "pageReader", "mullvad"]);
      changeNetwork(d, user, poolOf(r), body.running, () => { s().workspace.settings(user.id).setDefaultNetwork(poolOf(r), change); });
      s().workspace.followNetwork(user.id);
      // A local MCP server keeps the network it started with: each session starts its own again.
      s().host.reloadUser(user.id);
      return networkDefaults(d, user.id);
    }),
    route("GET", `${u}/mode`, (r): Api.ModeDefault => {
      const ws = s().workspace.settings(d.userFor(r).id);
      return { mode: ws.defaultMode(), bypass: ws.bypassAllowed() };
    }),
    route("PUT", `${u}/mode`, async (r): Promise<Api.ModeDefault> => {
      const ws = s().workspace.settings(d.userFor(r).id);
      const change = await r.json<Partial<Api.ModeDefault>>();
      if (change?.bypass !== undefined) ws.setBypassAllowed(change.bypass === true);
      if (change?.mode !== undefined) ws.setDefaultMode(change.mode);
      return { mode: ws.defaultMode(), bypass: ws.bypassAllowed() };
    }),
    route("GET", `${u}/command-rules`, (r): Api.CommandRule[] => s().workspace.settings(d.userFor(r).id).userCommandRules()),
    route("PUT", `${u}/command-rules`, async (r): Promise<Api.CommandRule[]> => {
      const ws = s().workspace.settings(d.userFor(r).id);
      try { return ws.setUserCommandRules(await r.json<unknown>()); } catch (err) { throw new HttpError(400, (err as Error).message); }
    }),
    route("GET", `${u}/paths`, (r) => s().workspace.allowedPaths.list(d.userFor(r).id)),
    route("GET", `${u}/machines`, (r) => s().workspace.settings(d.userFor(r).id).machines().map(machineInfo)),
    route("POST", `${u}/machines/probe`, async (r): Promise<Api.MachineProbe> => {
      const user = d.userFor(r);
      const input = await r.json<Api.MachineProbeInput>();
      return s().workspace.probeMachine(user.id, user.login, { kind: checkKind(input.kind), name: String(input.name ?? ""), address: String(input.address ?? ""), draft: input.draft, asUser: input.asUser === true, nixos: input.nixos === true, user: input.user === undefined ? undefined : String(input.user), replace: input.replace === true });
    }),
    route("POST", `${u}/machines`, async (r) => {
      const user = d.userFor(r);
      const input = await r.json<Api.MachineInput>();
      return machineInfo(await s().workspace.addMachine(user.id, {
        kind: checkKind(input.kind), name: String(input.name ?? ""), address: String(input.address ?? ""), root: input.root || null, pool: checkPool(input.pool),
        limit: input.limit, draft: String(input.draft ?? ""), token: input.token === undefined ? undefined : String(input.token),
        hostKey: String(input.hostKey ?? ""), offNetworkConfirmed: input.offNetworkConfirmed === true, asUser: input.asUser === true, nixos: input.nixos === true,
        user: input.user === undefined ? undefined : String(input.user),
      }));
    }),
    route("PATCH", `${u}/machines/:name`, async (r) => {
      const change = pick(await r.json<Api.MachineChange>(), ["address", "root", "pool", "limit"]);
      if (change.pool !== undefined) checkPool(change.pool);
      return machineInfo(await s().workspace.updateMachine(d.userFor(r).id, r.params.name!, change));
    }),
    route("POST", `${u}/machines/:name/key`, async (r) => {
      const { hostKey, token, draft } = await r.json<Api.MachineKey>();
      return machineInfo(await s().workspace.setHostKey(d.userFor(r).id, r.params.name!, String(hostKey ?? ""), token === undefined ? undefined : String(token), draft === undefined ? undefined : String(draft)));
    }),
    route("POST", `${u}/machines/:name/confirm-off-network`, (r) => machineInfo(s().workspace.confirmOffNetwork(d.userFor(r).id, r.params.name!))),
    route("DELETE", `${u}/machines/:name`, (r) => {
      s().workspace.removeMachine(d.userFor(r).id, r.params.name!);
      return { ok: true };
    }),

  ];
}

/** Git accounts (docs/workspace.md, "Git accounts and repositories"). */
export function gitRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
    route("GET", `${u}/git-accounts`, async (r) => Promise.all(s().workspace.settings(d.userFor(r).id).gitAccounts().map((a) => gitAccountInfo(d, a)))),
    route("POST", `${u}/git-accounts`, async (r) => {
      const userId = d.userFor(r).id;
      const input = await r.json<Api.GitAccountInput>();
      return gitAccountInfo(d, await s().workspace.addGitAccount(userId, {
        name: String(input.name ?? ""), kind: checkGitKind(input.kind), host: String(input.host ?? ""), account: String(input.account ?? ""),
        token: String(input.token ?? ""), pool: checkPool(input.pool), offNetworkConfirmed: input.offNetworkConfirmed === true,
      }));
    }),
    route("PATCH", `${u}/git-accounts/:name`, async (r) => {
      const change = pick(await r.json<Api.GitAccountChange>(), ["name", "host", "account", "pool", "offNetworkConfirmed"]);
      if (change.pool !== undefined) checkPool(change.pool);
      for (const k of ["name", "host", "account"] as const) if (change[k] !== undefined) change[k] = String(change[k]);
      return gitAccountInfo(d, await s().workspace.updateGitAccount(d.userFor(r).id, r.params.name!, { ...change, offNetworkConfirmed: change.offNetworkConfirmed === true }));
    }),
    route("POST", `${u}/git-accounts/:name/token`, async (r) =>
      gitAccountInfo(d, await s().workspace.setGitToken(d.userFor(r).id, r.params.name!, String((await r.json<Api.GitToken>()).token ?? "")))),
    route("POST", `${u}/git-accounts/:name/confirm-off-network`, (r) => gitAccountInfo(d, s().workspace.confirmGitOffNetwork(d.userFor(r).id, r.params.name!))),
    route("DELETE", `${u}/git-accounts/:name`, (r) => {
      s().workspace.removeGitAccount(d.userFor(r).id, r.params.name!);
      return { ok: true };
    }),
    route("GET", `${u}/git-accounts/:name/repositories`, async (r): Promise<Api.GitRepository[]> =>
      s().workspace.listRepositories(d.userFor(r).id, r.params.name!, r.query.get("q") ?? "")),

  ];
}

/** MCP servers (docs/workspace.md, "MCP servers"). */
export function mcpRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
    route("GET", `${u}/mcp-servers`, (r) => s().workspace.settings(d.userFor(r).id).mcpServers().map(mcpServerInfo)),
    route("POST", `${u}/mcp-servers`, async (r) => {
      const userId = d.userFor(r).id;
      return mcpServerInfo(await s().workspace.addMcpServer(userId, mcpInput(await r.json<Api.McpServerInput>())));
    }),
    route("PATCH", `${u}/mcp-servers/:name`, async (r) => {
      const user = d.userFor(r);
      const change = pick(await r.json<Api.McpServerChange>(), ["name", "url", "command", "pool", "dailyLimit", "minuteLimit", "bypass", "offNetworkConfirmed"]);
      if (change.pool !== undefined) checkPool(change.pool);
      for (const k of ["name", "url", "command"] as const) if (change[k] !== undefined) change[k] = String(change[k]);
      if (change.url !== undefined) change.url = unredactUrl(change.url, s().workspace.settings(user.id).mcpServer(r.params.name!)?.url ?? "");
      const { command, dailyLimit, minuteLimit, bypass, ...rest } = change;
      const m = await s().workspace.updateMcpServer(user.id, r.params.name!, {
        ...rest, offNetworkConfirmed: change.offNetworkConfirmed === true,
        ...(bypass !== undefined ? { bypass: bypass === true } : {}),
        ...(command !== undefined ? { command: command.trim() ? mcpCommand(command) : [] } : {}),
        ...(dailyLimit !== undefined ? { dailyLimit: mcpLimit(dailyLimit, "Calls per day") } : {}),
        ...(minuteLimit !== undefined ? { minuteLimit: mcpLimit(minuteLimit, "Calls per minute") } : {}),
      });
      reloadMcp(d, user.id);
      return mcpServerInfo(m);
    }),
    route("POST", `${u}/mcp-servers/:name/token`, async (r) => {
      const user = d.userFor(r);
      const m = await s().workspace.setMcpToken(user.id, r.params.name!, String((await r.json<Api.McpToken>()).token ?? ""));
      reloadMcp(d, user.id);
      return mcpServerInfo(m);
    }),
    route("POST", `${u}/mcp-servers/:name/env`, async (r) => {
      const user = d.userFor(r);
      const m = await s().workspace.setMcpEnv(user.id, r.params.name!, mcpEnv(String((await r.json<Api.McpEnv>()).env ?? "")));
      reloadMcp(d, user.id);
      return mcpServerInfo(m);
    }),
    route("POST", `${u}/mcp-servers/:name/confirm-off-network`, (r) => mcpServerInfo(s().workspace.confirmMcpOffNetwork(d.userFor(r).id, r.params.name!))),
    route("DELETE", `${u}/mcp-servers/:name`, (r) => {
      const user = d.userFor(r);
      s().workspace.removeMcpServer(user.id, r.params.name!);
      reloadMcp(d, user.id);
      return { ok: true };
    }),

  ];
}

/** The Files panel: the thread's folder and grants, every call inside the sandbox. */
export function fileRoutes(c: RouteContext): Route[] {
  const { d, s, files, withOrigins, refused, t } = c;
  return [
    route("GET", `${t}/files`, async (r): Promise<Api.FileListing> => {
      const f = files(r);
      const dir = r.query.get("dir") || WORKDIR;
      const listing = await refused(() => f.list(dir, r.query.get("sizes") === "1"));
      return { roots: f.roots(), dir, ...listing, entries: withOrigins(r, listing.entries, listing.more ? undefined : dir) };
    }),
    route("GET", `${t}/files/search`, async (r): Promise<Api.FileSearch> => {
      const found = await refused(() => files(r).search(r.query.get("root") || WORKDIR, r.query.get("q") ?? ""))
        .catch((e: Error) => { if (/^pattern /.test(e.message)) throw new HttpError(400, e.message); throw e; });
      return { ...found, entries: withOrigins(r, found.entries) };
    }),
    route("GET", `${t}/files/images`, async (r): Promise<Api.ImageEntry[]> => withOrigins(r, await refused(() => files(r).images()))),
    route("GET", `${t}/files/videos`, async (r): Promise<Api.ImageEntry[]> => withOrigins(r, await refused(() => files(r).videos()))),
    route("POST", `${t}/files/auto-name`, async (r): Promise<Api.AutoName[]> => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const { paths, all } = await r.json<{ paths?: unknown; all?: unknown }>();
      if (!Array.isArray(paths) || !paths.length || paths.some((p) => typeof p !== "string")) throw new HttpError(400, "paths is a list of image or clip paths");
      return autoNames(s().models, s().workspace, { userId: user.id, pool: poolOf(r), threadId: thread.id, ...(thread.project ? { coordinates: true } : {}) }, paths as string[], { all: all === true });
    }),
    route("GET", `${t}/files/thumb`, async (r) => {
      const thumb = await refused(() => files(r).thumb(r.query.get("path") ?? ""));
      if (!thumb) throw new HttpError(404, "no thumbnail; show the image itself");
      r.res.writeHead(200, {
        "content-type": thumb.type, "content-length": String(thumb.bytes.length), "cache-control": "private, max-age=60",
        "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff",
      });
      r.res.end(thumb.bytes);
      return undefined;
    }),
    route("GET", `${t}/files/content`, async (r) => {
      const path = r.query.get("path") ?? "";
      const range = byteRange(r);
      let read;
      try { read = await refused(() => files(r).read(path, range)); }
      catch (err) { if (err instanceof RangeError) throw new HttpError(416, "the range is outside the file"); throw err; }
      const { stream, size, type } = read;
      const end = range ? Math.min(range.end ?? size - 1, size - 1) : size - 1;
      const name = path.split("/").pop() ?? "file";
      r.res.writeHead(range ? 206 : 200, {
        "content-type": type, "content-length": String(range ? end - range.start + 1 : size), "cache-control": "no-store",
        "accept-ranges": "bytes", ...(range ? { "content-range": `bytes ${range.start}-${end}/${size}` } : {}),
        "content-disposition": `${r.query.get("download") ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name)}`,
        "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff",
      });
      sendStream(stream, r.res);
      return undefined;
    }),
    route("GET", `${t}/files/view`, (r) => framed(async () => {
      if (!fromLyrica(r.req.headers["sec-fetch-site"])) throw new HttpError(403, "a page can't open another page");
      const path = r.query.get("path") ?? "";
      const kind = viewKind(path);
      if (!kind) throw new HttpError(415, "only HTML, SVG and PDF files open as a page");
      if (kind === "pdf") {
        // Streamed, whatever its size, after its first bytes are checked; a range at a time when the viewer asks.
        const sign = await refused(() => files(r).read(path, { start: 0, end: 4 })).catch((err: unknown) => {
          if (err instanceof RangeError) throw new HttpError(415, "this file isn't a PDF");
          throw err;
        });
        const first: Buffer[] = [];
        for await (const chunk of sign.stream) first.push(chunk as Buffer);
        if (!isPdf(Buffer.concat(first))) throw new HttpError(415, "this file isn't a PDF");
        const range = byteRange(r);
        let read;
        try { read = await refused(() => files(r).read(path, range)); }
        catch (err) { if (err instanceof RangeError) throw new HttpError(416, "the range is outside the file"); throw err; }
        const { stream, size } = read;
        const end = range ? Math.min(range.end ?? size - 1, size - 1) : size - 1;
        r.res.writeHead(range ? 206 : 200, {
          ...viewHeaders(kind, range ? end - range.start + 1 : size), "accept-ranges": "bytes",
          ...(range ? { "content-range": `bytes ${range.start}-${end}/${size}` } : {}),
        });
        sendStream(stream, r.res);
        return undefined;
      }
      const { stream, size } = await refused(() => files(r).read(path));
      if (size > VIEW_LIMIT) { stream.destroy(); throw new HttpError(413, "this file is too large to open as a page; download it instead"); }
      const chunks: Buffer[] = [];
      let read = 0;
      for await (const chunk of stream) {
        read += (chunk as Buffer).length;
        if (read > VIEW_LIMIT) { stream.destroy(); throw new HttpError(413, "this file is too large to open as a page; download it instead"); }
        chunks.push(chunk as Buffer);
      }
      let bytes: Buffer = Buffer.concat(chunks);
      // With the thread's internet off an HTML page runs nothing, so it gets no console bridge either.
      const user = d.userFor(r);
      const internet = kind !== "html" || sendsOut(s().workspace.network({ userId: user.id, pool: poolOf(r), threadId: owner(d, user, (o) => threadOf(o, r)).id }));
      if (kind === "html" && internet) bytes = withConsole(bytes);
      r.res.writeHead(200, viewHeaders(kind, bytes.length, internet));
      r.res.end(bytes);
      return undefined;
    })),
    route("POST", `${t}/files/upload`, async (r): Promise<Api.UploadResponse> => {
      const f = files(r);
      const bytes = await r.bytes(d.opts.uploadLimit ?? 50 * 1024 * 1024);
      return { path: await refused(() => f.upload(r.query.get("dir") || WORKDIR, r.query.get("name") ?? "", bytes)) };
    }),
    route("POST", `${t}/files/folder`, async (r): Promise<Api.Ok> => {
      const { path } = await r.json<Api.FileFolderInput>();
      await refused(() => files(r).mkdir(String(path ?? "")));
      return { ok: true };
    }),
    route("POST", `${t}/files/rename`, async (r): Promise<Api.Ok> => {
      const { from, to } = await r.json<Api.FileRenameInput>();
      const moved = await refused(() => files(r).rename(String(from ?? ""), String(to ?? "")));
      // Its links follow it: every thread that names it has the mentions rewritten (docs/workspace.md, "Renaming keeps links").
      const user = d.userFor(r), pool = poolOf(r);
      const here = r.params.threadId!;
      let relinked: Relinked[] = [];
      // The file has moved either way: a failed rewrite leaves the old links, and is logged without any path or text.
      try { relinked = owner(d, user, (o) => relinkFiles(s().workspace, o[pool], { userId: user.id, pool, threadId: threadOf(o, r).id }, moved.from, moved.to)); }
      catch (err) { console.error(`rewriting a renamed file's links failed (${(err as Error)?.name ?? "Error"})`); }
      for (const c of relinked) {
        // The panel notes the rename for its own thread; another thread that names the file is told in its own spelling.
        if (c.threadId !== here) s().workspace.settings(user.id).noteFiles(c.threadId, "renamed", [c.from, c.to]);
        const hosted = s().host.peek(user.id, pool, c.threadId);
        hosted?.reload();
        hosted?.publish({ type: "renamed" });
      }
      return { ok: true };
    }),
    route("POST", `${t}/files/delete`, async (r): Promise<Api.Ok> => {
      const { paths } = await r.json<Api.FilePathsInput>();
      if (!Array.isArray(paths)) throw new HttpError(400, "paths must be a list");
      await refused(() => files(r).remove(paths.map(String)));
      return { ok: true };
    }),
    route("POST", `${t}/files/copy`, async (r): Promise<Api.FileCopyResponse> => {
      const { paths, dir } = await r.json<Api.FileCopyInput>();
      if (!Array.isArray(paths) || !paths.length) throw new HttpError(400, "paths must be a list");
      return { paths: await refused(() => files(r).copy(paths.map(String), String(dir ?? ""))) };
    }),
    route("POST", `${t}/files/zip`, async (r) => {
      const { paths } = await r.json<Api.FilePathsInput>();
      if (!Array.isArray(paths) || !paths.length) throw new HttpError(400, "paths must be a list");
      const zip = await refused(() => files(r).zip(paths.map(String)));
      const name = paths.length === 1 ? (String(paths[0]).split("/").pop() || "files") : "files";
      r.res.writeHead(200, {
        "content-type": "application/zip", "cache-control": "no-store",
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`${name}.zip`)}`,
        "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff",
        // The exact length, so the web's dialog shows how far it has got; the count for its words.
        "content-length": String(zip.bytes), "x-zip-files": String(zip.files),
      });
      sendStream(zip.stream, r.res);
      return undefined;
    }),
  ];
}

/** Changes: the thread's branch against its base (docs/ux.md §6, "The changes a thread made"). */
export function changeRoutes(c: RouteContext): Route[] {
  const { s, changesOf, checkoutIn, unavailable, t } = c;
  return [
    route("GET", `${t}/changes`, async (r): Promise<Api.ThreadChanges> => {
      const { target, thread, checkouts } = changesOf(r);
      const repositories: Api.RepositoryChangesInfo[] = [];
      for (const c of checkouts) {
        // A granted folder that isn't a repository, or a clone that isn't there yet, is left out.
        const pull = c.kind === "clone" ? s().forge.openPull(thread.userId, thread.pool, thread.threadId, c.name) : undefined;
        const changes = await repositoryChanges(target, c, pull && { branch: pull.branch, sha: pull.head, base: pull.baseSha }).catch((err) => { if (err instanceof ChangesUnavailable) return undefined; throw err; });
        if (!changes) continue;
        repositories.push({ ...changes, ...(pull ? { pull } : {}), ...(c.kind === "worktree" ? { worktree: true } : {}) });
      }
      return { repositories };
    }),
    route("GET", `${t}/changes/commit`, async (r): Promise<Api.CommitChanges> => {
      const { target, checkouts } = changesOf(r);
      const repo = checkoutIn(checkouts, r.query.get("repo"));
      return { files: await unavailable(() => commitFiles(target, repo, r.query.get("hash") ?? "")) };
    }),
    route("GET", `${t}/changes/file`, async (r): Promise<Api.FileSides> => {
      const { target, thread, checkouts } = changesOf(r);
      const repo = checkoutIn(checkouts, r.query.get("repo"));
      const checkout = checkouts.find((c) => c.path === repo)!;
      const pull = checkout.kind === "clone" ? s().forge.openPull(thread.userId, thread.pool, thread.threadId, checkout.name) : undefined;
      return unavailable(() => fileSides(target, repo, r.query.get("path") ?? "", r.query.get("old") || undefined, r.query.get("commit") || "all", pull && { branch: pull.branch, sha: pull.head, base: pull.baseSha }));
    }),
    route("GET", `${t}/changes/files`, async (r): Promise<Api.FileSidesList> => {
      const { target, thread, checkouts } = changesOf(r);
      const repo = checkoutIn(checkouts, r.query.get("repo"));
      const checkout = checkouts.find((c) => c.path === repo)!;
      const pull = checkout.kind === "clone" ? s().forge.openPull(thread.userId, thread.pool, thread.threadId, checkout.name) : undefined;
      let files: FileRead[];
      try { files = JSON.parse(r.query.get("files") ?? "[]") as FileRead[]; } catch { throw new HttpError(400, "files must be a JSON list of paths"); }
      if (!Array.isArray(files) || !files.length || files.length > FILE_BATCH_MAX || files.some((f) => !f || typeof f.path !== "string" || (f.oldPath !== undefined && typeof f.oldPath !== "string"))) {
        throw new HttpError(400, `files must be a list of 1 to ${FILE_BATCH_MAX} paths with an optional oldPath`);
      }
      return unavailable(() => fileSidesMany(target, repo, files, r.query.get("commit") || "all", pull && { branch: pull.branch, sha: pull.head, base: pull.baseSha })).then((sides) => ({ sides }));
    }),
  ];
}
