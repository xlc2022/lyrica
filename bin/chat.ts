// `lyrica chat`: the agent's threads in the terminal, the `cli` interface. A client
// of lyricad over its socket; it keeps nothing (docs/daemon.md, "Terminal clients").
import type { MessagePage, PermissionRequest, Pool, SendResponse, ThreadEvent, ThreadSummary } from "@lyrica/daemon/api";
import { ApiError, type Client, Interrupted, type Io, printable, signIn, socketPath, take, terminalIo, value } from "./client.ts";

export const CHAT_USAGE = `  lyrica chat [--private] [--login <login>] [<thread id>]   (a thread at the terminal)`;

const HELP = "Type to talk. /exit or Ctrl-D leaves; Ctrl-C stops the reply, and twice leaves.";

/** Entry point for `lyrica chat`. */
export async function chat(args: string[], opts: { socket?: string; runtime?: string }, io: Io = terminalIo()): Promise<void> {
  const pool: Pool = take(args, "--private") ? "private" : "general";
  const login = value(args, "--login");
  const client = await signIn(io, socketPath(opts), login);
  try {
    const thread = await pick(io, client, pool, args[0]);
    if (!thread) return;
    await converse(io, client, pool, thread);
  } finally {
    await client.logout();
  }
}

/** The thread to talk in: the one named, or one picked from the recent terminal threads, or a new one. */
async function pick(io: Io, client: Client, pool: Pool, id?: string): Promise<ThreadSummary | undefined> {
  const threads = (await client.get<ThreadSummary[]>(client.u("/threads?interface=cli"))).filter((t) => t.pool === pool && !t.subagent);
  if (id) {
    const found = threads.find((t) => t.id === id);
    if (!found) throw new Error(`no terminal thread ${id} in ${pool}`);
    return found;
  }
  const recent = threads.slice(0, 9);
  if (recent.length) {
    io.err(`${pool === "private" ? "Private" : "General"} threads:`);
    recent.forEach((t, i) => io.err(`  ${i + 1}. ${printable(t.title ?? "Untitled")}  ${t.updatedAt.slice(0, 16).replace("T", " ")}`));
    io.err("  n. New thread");
    const choice = (await io.ask("Open [n]: ")).trim().toLowerCase();
    const n = Number(choice);
    if (choice && choice !== "n") {
      if (!Number.isInteger(n) || n < 1 || n > recent.length) throw new Error("choose a number from the list, or n");
      return recent[n - 1];
    }
  }
  return client.post<ThreadSummary>(client.u("/threads"), { pool, interface: "cli" });
}

interface Ask { question: string; options: { label: string; consequence?: string }[] }

/** The conversation loop: a line in, the reply streamed out, until /exit. */
async function converse(io: Io, client: Client, pool: Pool, thread: ThreadSummary): Promise<void> {
  const path = client.u(`/threads/${pool}/${encodeURIComponent(thread.id)}`);
  io.err(`${printable(thread.title ?? "New thread")} (${thread.id}). ${HELP}`);
  let turn: { resolve: () => void } | undefined;
  let midLine = false;
  let lastAsk: Ask | undefined;
  const prompts: (() => Promise<void>)[] = [];
  let prompting = Promise.resolve();
  const write = (text: string) => { const t = printable(text); if (t) { io.out(t); midLine = !t.endsWith("\n"); } };
  const line = (text: string) => { if (midLine) { io.out("\n"); midLine = false; } io.err(printable(text)); };
  let thinking = false;

  const onEvent = (e: ThreadEvent) => {
    switch (e.type) {
      case "text": thinking = false; write(e.delta); break;
      case "thinking": if (!thinking) { thinking = true; line("(reasoning…)"); } break;
      case "tool_start":
        line(`· ${e.name}`);
        if (e.name === "threads" && (e.args as { action?: string })?.action === "ask") lastAsk = e.args as Ask;
        break;
      case "tool_end": if (e.isError) line(`· ${e.name} failed: ${e.result.split("\n")[0]}`); break;
      case "recall": if (e.ids.length) line(`· recalled ${e.ids.length} ${e.ids.length === 1 ? "memory" : "memories"}`); break;
      case "permission": {
        const req = e as PermissionRequest;
        prompts.push(() => answerPermission(io, client, path, req));
        prompting = prompting.then(() => prompts.shift()?.());
        break;
      }
      case "error": line(`Error: ${e.message}`); break;
      case "offline": line(`No model could be reached (${e.tried.map((t) => `${t.label}: ${t.reason}`).join("; ")}). Your message waits and goes when one answers.`); turn?.resolve(); break;
      case "context_unknown":
        if (!e.ask || e.ask.dismissed) break;
        line(`Not sent: ${e.ask.model}'s context window is unknown. ${e.ask.canSet ? "Set it in the web interface, in Models → Text models." : "Ask an administrator to set it."}`);
        turn?.resolve();
        break;
      // A plan at its usage limit, or a turn that reached its tool limit: `turn_end` follows.
      case "notice": if (e.status === "limit") line(e.text); break;
      case "turn_end": if (midLine) { io.out("\n"); midLine = false; } thinking = false; turn?.resolve(); break;
      case "reset": if (!turn) break; line("The thread was reset."); turn.resolve(); break;
      default: break;
    }
  };
  const stream = client.events(pool, thread.id, onEvent);
  let ended = false;
  const lost = stream.ended.then(() => { ended = true; throw new Error("The connection to lyricad was lost. Run lyrica chat again to go on."); });
  lost.catch(() => {});  // between turns nothing waits for it
  /** Starts a turn and waits for its end, answering permission cards meanwhile. Ctrl-C stops it; a second one leaves. */
  const runTurn = async (start: () => Promise<unknown>) => {
    if (ended) await lost;
    lastAsk = undefined;
    const done = new Promise<void>((resolve) => { turn = { resolve }; });
    let stopping = false, leave = (_: Error) => {};
    const left = new Promise<never>((_, reject) => { leave = reject; });
    const stop = io.onInterrupt(() => {
      if (stopping) return leave(new Interrupted());
      stopping = true;
      line("Stopping…");
      void client.post(`${path}/stop`).catch(() => {});
    });
    try {
      await Promise.race([(async () => { await start(); await done; await prompting; })(), lost, left]);
    } finally {
      stop();
      turn = undefined;
    }
  };
  try {
    for (;;) {
      const text = await io.ask("> ");
      const trimmed = text.trim();
      if (!trimmed) continue;
      if (trimmed === "/exit" || trimmed === "/quit") break;
      if (trimmed === "/help") { io.err(HELP); continue; }
      if (trimmed === "/sleep") { await sleep(io, client, path); continue; }
      await runTurn(() => client.post(`${path}/messages`, { text }));
      // The agent's question card: a pick starts the next turn, as on the web.
      while (lastAsk) {
        const ask: Ask = lastAsk;
        const option = await pickOption(io, client, path, ask);
        if (!option) break;
        await runTurn(() => client.post(`${path}/questions/${option.n}/answer`, { option: option.index }));
      }
    }
  } catch (err) {
    if (!(err instanceof Interrupted)) throw err;
  } finally {
    stream.close();
  }
}

/** `/sleep` sleeps the pool and starts no turn. Where sleep is manual, lyricad asks first. */
async function sleep(io: Io, client: Client, path: string): Promise<void> {
  const send = async (confirm: boolean) => (await client.post<SendResponse>(`${path}/messages`, { text: "/sleep", ...(confirm ? { confirm } : {}) })).sleep;
  try {
    let answer = await send(false);
    if (answer && "confirm" in answer) {
      const yes = (await io.ask(`${printable(answer.confirm)} [y/N] `)).trim().toLowerCase();
      if (yes !== "y" && yes !== "yes") return;
      answer = await send(true);
    }
    if (answer && "started" in answer) io.err("Sleep started.");
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    io.err(printable(err.message));
  }
}

/** A permission card at the prompt. Anything but y denies it. */
async function answerPermission(io: Io, client: Client, path: string, req: PermissionRequest): Promise<void> {
  const what = req.tool === "bash" ? String((req.args as { command?: string })?.command ?? "") : JSON.stringify(req.args);
  io.err(printable(`Asks to run ${req.tool}${req.machine ? ` on ${req.machine}` : ""}${req.cwd ? ` in ${req.cwd}` : ""}:\n  ${what.slice(0, 2000)}`));
  if (req.warning) io.err(printable(`  ${req.warning}`));
  let answer = "";
  try { answer = (await io.ask("Allow? [y/N] ")).trim().toLowerCase(); } catch (err) { if (!(err instanceof Interrupted)) throw err; }
  try {
    await client.post(`${path}/permissions/${encodeURIComponent(req.requestId)}`, { allow: answer === "y" || answer === "yes" });
  } catch (err) {
    io.err((err as Error).message);
  }
}

/** The agent's question card, if it is still open: a numbered pick, or Enter to answer in words at the next prompt. */
async function pickOption(io: Io, client: Client, path: string, ask: Ask): Promise<{ n: number; index: number } | undefined> {
  const page = await client.get<MessagePage>(`${path}/messages?limit=1`);
  const open = (page.questions ?? []).filter((q) => !q.closed).at(-1);
  if (!open || !ask.options?.length) return undefined;
  io.err(printable(ask.question));
  ask.options.forEach((o, i) => io.err(printable(`  ${i + 1}. ${o.label}${o.consequence ? `: ${o.consequence}` : ""}`)));
  let choice = "";
  try { choice = (await io.ask("Answer [number, or Enter to reply in words]: ")).trim(); } catch (err) { if (!(err instanceof Interrupted)) throw err; }
  const n = Number(choice);
  if (!choice || !Number.isInteger(n) || n < 1 || n > ask.options.length) return undefined;
  return { n: open.n, index: n - 1 };
}
