// For Playwright: a real lyricad on a temporary runtime, locked, with user ada
// (password "pw", administrator), plus a fake OpenAI-compatible model server.
// Usage: tsx web/e2e/serve.ts <lyricad port> <model port>
//
// The fake model answers from the last user message: "run: <command>" calls
// bash with that command (then says "The command finished."), "start: <title>"
// starts a child thread with that title (then says "Started it."), "suggest: <a>, <b>"
// proposes threads with those titles, "propose: <title> | <words>" proposes one with
// a request quoted from the person's message and "badpropose: <title>" proposes one with a request the person never said,
// <words> as the person's request it carries (then "Suggested."), "steps: done <a>;
// doing <b>; todo <c>" sets the thread's checklist (then says "Checklist set."), "plan: <plan>"
// calls propose_plan with that plan (then says "On it."), "skill: <name> | <description> | <steps>"
// calls save_skill (then says "Saved it."), "recall: <n>" calls
// recall n times in a row before the echo (spaced out with "slowly"), "reply: <markdown>"
// answers with that markdown as written (the echo's "You said: " would put a
// fence mid-line, where it is not a fence), a look at a project's
// threads (the `watching` call) tells the first thread it wasn't about "Heads up:
// the plan changed.", /searxng is a SearXNG answering JSON, /kiwix a kiwix-serve with one book, one article (A/Lute) and one picture (I/Lute.png), anything else gets a few streamed sentences that echo it. /local/v1 serves "local-model"
// and /cloud/v1 "cloud-model"; /long/v1 serves one model with a long id, for a header line that has to shrink, and /bare/v1 "bare-model" with no context window. /speech/v1 is a speech server: "whisper"
// transcribes any clip as "hello from the fake" and "kokoro" speaks a second
// of PCM; POST /speech/down and /speech/up make the whole server fail (503)
// or answer again. An MCP server ("house", get_status and turn_on) listens on
// the model port + 20, and "mcp: <tool>" searches for that tool and calls it.
// "ask: <question>" asks on a card; "ask twice:" replaces it in one turn; with "slowly" in it, the agent's words after the card stream slowly.
// "need: <text>" says the thread waits on the person (a bare `needsYou` status, no card).
// "start ask: <title>" starts a project thread whose task asks on a card;
// "start need: <title>" one whose task posts that status.
// "report: <title>" sends the parent a long made-up report (a table and thirty lines) as an update (then says "Reported.");
// "start report: <title>" starts a project thread whose task does that.
// "tell <title>: <text>" messages that child thread (then says "Sent it.").
// "forward <title>: <words>" passes those words of the person on to that child thread, with a note.
// "read <title>" reads that child thread (then says "Read it.").
// "root: <why>" puts a run_as_root card on machine "box" (then says "It's on a card.", or with "slowly" in it, words that stream slowly), in a thread granted "box" (POST /machine-fixture adds it); its script comes
// from the fixture below and its run is recorded, not really run over SSH.
// "compact: <summary>" compacts the thread with that summary (then says "Compacting.").
// "fetch: <url>, <url>" reads each with web_fetch in turn (then says "Read them."); /page/<slug> is an article.
// "background: <name> | <command>" starts the command as a background job with that name (then says "The command finished.").
// "think slowly: <text>" streams twelve sentences of reasoning, slowly, before the echo.
// "think wide: <text>" reasons in long lines (a path, an unbroken array, a sentence past any width) before the echo.
// "write slowly: <path>" writes twelve lines to that file, its call's arguments streamed in small pieces.
// "prefill slowly: <text>" first reads its prompt in steps and reasons with llama.cpp's counts; "wait slowly: <text>" waits, then reasons with none.
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { Keyring, PersonaStore, PRONOUN_PRESETS, SystemdCredentials, Users } from "@lyrica/core";
import { Lyricad } from "@lyrica/daemon";
import { testMcpServer } from "../../core/test/mcp-server.ts";
import { SLEEP_FIXTURE } from "./helpers.ts";

export const PASSPHRASE = "correct horse";

/** The offline copy's one picture: a 240×160 gradient PNG. */
const LUTE_PNG = (() => {
  const w = 240, h = 160;
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(type, 4);
    const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
    return Buffer.concat([head, data, tail]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = Buffer.concat(Array.from({ length: h }, (_, y) => Buffer.from([0, ...Array.from({ length: w }, (_, x) => [200 - (y >> 1), 150, 90 + Math.floor(x / 3)]).flat()])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
})();
/** The one model /long/v1 serves. */
const LONG_MODEL = "a-very-long-model-name-70b-instruct-q4_k_m-20261012";
const ARGON2 = { memoryCost: 1024, timeCost: 1, parallelism: 1 };
const KDF_ITER = 1;
const [port = 17341, modelPort = 17351] = process.argv.slice(2, 4).map(Number);
/** `setup`: no self.db, so lyricad starts setting up; its one-time code is copied to setupCodeFile(port) for setup.spec.ts. */
const settingUp = process.argv[4] === "setup";
/** A long made-up report from a thread to its parent: a first line, a table and thirty lines, for the update's Show more. */
const reportOf = (title: string) => [
  `Report on ${title}, part 1 of 2.`,
  ["| Bed | Finding |", "| --- | --- |", ...Array.from({ length: 6 }, (_, i) => `| ${i + 1} | Soil sample ${i + 1} is fine. |`)].join("\n"),
  ...Array.from({ length: 30 }, (_, i) => `- Finding ${i + 1} of the report on ${title}.`),
  `End of the report on ${title}.`,
].join("\n\n");

const setupCodeFile = (port: number) => join(tmpdir(), `lyrica-e2e-setup-code-${port}`);

interface Chat { model: string; messages: { role: string; content?: unknown }[]; tools?: { function?: { name?: string } }[] }

/** Tools only a sleep phase's session has (extension/src/sleep.ts sleepTools): Tidy's, the dream's and Wake's. */
const SLEEP_TOOLS = new Set(["merge_lines", "write_journal", "write_wake"]);

function fakeModel() {
  let speechDown = false;
  return createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      // Synthetic routine labels, in encrypted stores; never a production route or real task text.
      if (req.method === "POST" && req.url === "/routines-fixture") {
        // `project`: the thread is one of a project chat's threads, whose header then holds its routines too.
        const { userId, project } = JSON.parse(body) as { userId: string; project?: boolean };
        const view = daemon.services!.memory.openThreadView(userId, "general");
        try {
          const chat = project ? view.own.createThread({ interface: "web", title: "Garden", project: true }) : undefined;
          const thread = view.own.createThread({ interface: "web", title: "Garden checks", ...(chat ? { parent: chat.id, child: true } : {}) });
          const schedule = { kind: "daily" as const, time: "08:00" };
          const id = view.own.addRoutine(thread.id, schedule, "Execution-only fixture instructions.", false, undefined, undefined,
            { title: "Watering review", description: "Reviews the watering plan for the garden." });
          const paused = view.own.addRoutine(thread.id, schedule, "Another execution-only fixture.", true, undefined, undefined,
            { title: "Greenhouse planting and watering review for the next growing season", description: "Reviews the greenhouse planting plan, checks the watering rota and gathers the questions for the next growing season. Summarises the tasks that need attention without changing the plan or ordering supplies." });
          view.own.pauseRoutine(thread.id, paused, true);
          const legacy = view.own.addRoutine(thread.id, schedule, "Legacy execution-only fixture.", true);
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ threadId: thread.id, projectId: chat?.id, id, paused, legacy }));
        } finally { view.close(); }
        return;
      }
      // Test-only SSH machine "box" (never reached: a run card's script and run are fixtures above), so a thread
      // can be granted it and be offered run_as_root, which needs a machine (principle 8).
      if (req.method === "POST" && req.url === "/machine-fixture") {
        const { userId } = JSON.parse(body) as { userId: string };
        const ws = daemon.services!.workspace.settings(userId);
        if (!ws.machine("box")) ws.addMachine({ name: "box", host: "127.0.0.1", port: 22, username: "lyrica", root: null, pool: "general", limit: "ask", privateKey: "fake", offNetwork: false }, `SHA256:${"A".repeat(43)}`);
        res.writeHead(204); return res.end();
      }
      // Test-only model metadata, in encrypted stores; never a production route.
      if (req.method === "POST" && req.url === "/model-facts-fixture") {
        const { userId } = JSON.parse(body) as { userId: string };
        const models = daemon.services!.models, user = daemon.services!.users.get(userId)!;
        const endpoint = models.addEndpoint(user, { name: "StatusFixture", kind: "local", baseUrl: `http://127.0.0.1:${modelPort}/local/v1` });
        // A call recorded `ago` ms before now: the store stamps a record with the clock, so the clock is held there for it.
        const RealDate = Date;
        const back = (ago: number, record: () => void) => {
          const at = RealDate.now() - ago;
          globalThis.Date = class extends RealDate { constructor(...a: []) { super(...(a.length ? a : [at] as unknown as [])); } static override now() { return at; } } as DateConstructor;
          try { record(); } finally { globalThis.Date = RealDate; }
        };
        const call = (offeringId: string, threadId: string, task: "chat" | "title" | "watching" | "sleep.tidy", ago: number, outputTokens?: number, genMs = 1000, fallback = false) => back(ago, () => {
          const resolution = models.resolve("chat", { userId, pool: "general", localOnly: false, overrides: { chat: [{ offeringId }] } });
          models.recordCall(userId, { pool: "general", threadId, task, resolution: { ...resolution, skipped: fallback ? [{ label: "fixture-primary", reason: "endpoint down" }] : [] } });
          if (outputTokens !== undefined) models.recordPace(userId, threadId, { promptTokens: 1200, outputTokens, window: 4096, ttftMs: 400, genMs, processed: 1200 }, task, "general");
        });
        const [measured, unmeasured] = ["fixture-measured", "fixture-without-speed-with-a-long-model-name-for-phone-wrapping"].map((modelId) => models.addModel(user, endpoint.id, { modelId, tools: true }).id);
        // Three measured chat turns now (20 tok/s at the median, one fallback) and one call nothing measured.
        for (const [n, outputTokens] of [10, 30, 20].entries()) call(measured!, `status-fixture-0-${n}`, "chat", 0, outputTokens, 1000, n === 1);
        call(unmeasured!, "status-fixture-1-0", "title", 0);
        // A cloud model through the day, so the hours, speeds and tasks have something to draw.
        const cloud = models.addEndpoint(user, { name: "CloudFixture", kind: "cloud", baseUrl: `http://127.0.0.1:${modelPort}/cloud/v1` });
        const cloudModel = models.addModel(user, cloud.id, { modelId: "vendor/fixture-cloud", tools: true }).id;
        const HOUR = 3_600_000, tasks = ["chat", "chat", "title", "watching", "chat", "sleep.tidy"] as const;
        for (let i = 0; i < 30; i++) call(cloudModel, `status-fixture-c-${i}`, tasks[i % tasks.length]!, (2 + ((i * 7) % 22)) * HOUR + (i % 5) * 600_000, 200 + ((i * 97) % 900), 4000 + ((i * 1300) % 9000));
        // And through the weeks before, outside the last 24 hours, for the 7- and 30-day windows.
        for (let i = 0; i < 24; i++) call(cloudModel, `status-fixture-w-${i}`, tasks[i % tasks.length]!, (26 + ((i * 29) % 670)) * HOUR, 150 + ((i * 131) % 800), 4000 + ((i * 1700) % 9000));
        // An image model whose host measured its sampling: three images, 17.3 s at the median, 8 steps at 1 MP.
        const image = models.addModel(user, endpoint.id, { modelId: "fixture-image", tools: false }).id;
        for (const [n, ms] of [15_000, 17_300, 21_000].entries()) back(n * HOUR, () => {
          const resolution = models.resolve("chat", { userId, pool: "general", localOnly: false, overrides: { chat: [{ offeringId: image }] } });
          const id = models.recordCall(userId, { pool: "general", threadId: `status-fixture-i-${n}`, task: "image.create", resolution, images: 1 });
          models.recordSampling(userId, id, { ms, steps: 8, images: 1, pixels: 1024 * 1024 });
        });
        res.writeHead(204); return res.end();
      }
      // Test-only history fixture, in encrypted stores; never a production route.
      if (req.method === "POST" && req.url === "/history-fixture") {
        const { userId } = JSON.parse(body) as { userId: string };
        const view = daemon.services!.memory.openThreadView(userId, "general");
        try {
          // The title names the user, stored as a mention token, so the page must read it as the name.
          const thread = view.own.createThread({ interface: "web", title: "Lineage fixture" });
          const said = Array.from({ length: 8 }, (_, i) => view.own.appendEntry(thread.id, { piId: `s${i}`, role: "user", text: `Fixture source ${i + 1}`, data: { type: "message", id: `s${i}`, parentId: i ? `s${i - 1}` : null, message: { role: "user", content: `Fixture source ${i + 1}` } } }));
          const page = view.own.createPage({ slug: "lineage-fixture", title: "Fixture lineage for {user}", summary: "" }, "sleep");
          const lines = said.map((source, i) => view.own.addLine(page, `Fixture line ${i + 1}`, { author: "sleep", sources: [source] }));
          // A second write, so a line has an earlier version for its History preview to show.
          view.own.addLine(page, "Fixture line 1 · second draft", { author: "sleep", sources: [said[0]!], replaces: lines[0]! });
          for (let i = 1; i <= 8; i++) view.own.addLine(view.own.createPage({ slug: `lineage-use-${i}`, title: `Fixture use ${i}`, summary: "" }, "sleep"), "Uses [p:lineage-fixture].", { author: "sleep" });
          for (let i = 1; i <= 24; i++) {
            view.own.recordSleepRun("scheduled", i === 1 ? "endpoint-down" : "no-activity", `2026-09-${String(i).padStart(2, "0")}T04:00:00.000Z`);
            view.own.putWake(`Fixture dream ${i}`, "sleep");
            view.own.addJournal(`Fixture journal ${i}`, "sleep");
          }
        } finally { view.close(); }
        res.writeHead(204); return res.end();
      }
      // Test-only sleep items, so a Notifications row can be shown cut and open; never a production route.
      // The run is one that was skipped, so the Sleep page's history reads as it did before.
      // Test-only: synthetic lines and pages in General, reached through the last weeks, for Status's Memory use card.
      if (req.method === "POST" && req.url === "/memory-use-fixture") {
        const { userId } = JSON.parse(body) as { userId: string };
        const view = daemon.services!.memory.openThreadView(userId, "general");
        try {
          const thread = view.own.createThread({ interface: "web", title: "Memory use fixture" });
          const texts = ["Fixture note: Ada feeds the rye starter at eight and eight", "Fixture note: Sam prefers the window seat on long trains",
            "Fixture note: the north beds get afternoon sun from June", "Fixture note: Ada's bike needs a new chain before the autumn ride",
            "Fixture note: tea, not coffee, after four in the afternoon, because it keeps Ada awake"];
          const baking = view.own.createPage({ slug: "baking-fixture", title: "Fixture baking", summary: "baking" }, "lyrica");
          const garden = view.own.createPage({ slug: "garden-use-fixture", title: "Fixture garden plan", summary: "garden" }, "lyrica");
          const notes = texts.map((text, i) => view.own.addLine(i % 2 ? garden : baking, text, { author: "lyrica", thread: thread.id }));
          const ids = [...notes, "p:baking-fixture"];
          const DAY = 86_400_000, now = Date.now();
          for (let d = 0; d < 28; d++) {
            for (const [i, id] of ids.entries()) {
              const times = (d * 3 + i * 5) % (7 - i);
              const at = new Date(now - d * DAY - (i + 1) * 3_600_000).toISOString();
              for (let k = 0; k < times; k++) view.own.countRecalls([id!], k % 4 === 3 ? "opened" : k % 3 === 2 ? "searched" : "recalled", at);
            }
          }
        } finally { view.close(); }
        res.writeHead(204); return res.end();
      }
      if (req.method === "POST" && req.url === "/sleep-item-fixture") {
        const { userId } = JSON.parse(body) as { userId: string };
        const view = daemon.services!.memory.openThreadView(userId, "general");
        try {
          const run = view.own.recordSleepRun("scheduled", "no-activity", new Date(Date.now() - 3_600_000).toISOString());
          for (const [kind, text] of [
            ["question", SLEEP_FIXTURE.long],
            ["thought", SLEEP_FIXTURE.medium],
            ["thought", SLEEP_FIXTURE.short],
          ] as const) view.own.addItem(run, { kind, text });
        } finally { view.close(); }
        res.writeHead(204); return res.end();
      }
      // Test-only: a finished night in General that wrote a page, a dream, WAKE and a question, so Undo this night can be shown.
      if (req.method === "POST" && req.url === "/sleep-night-fixture") {
        const { userId } = JSON.parse(body) as { userId: string };
        const view = daemon.services!.memory.openThreadView(userId, "general");
        try {
          const run = view.own.startSleepRun("scheduled", new Date().toISOString(), new Date(Date.now() - 60_000).toISOString());
          const garden = view.own.createPage({ slug: "garden-fixture", title: "Fixture garden", summary: "the garden" }, "sleep", run);
          view.own.addLine(garden, "Fixture line: the beds by the north wall get afternoon sun", { author: "sleep", run });
          view.own.addJournal("Fixture dream of a garden at dusk.", "sleep");
          view.own.putWake("Fixture morning: the garden plan is in motion.", "sleep", run);
          view.own.addItem(run, { kind: "question", text: "Fixture question: tomatoes or beans by the north wall?" });
          view.own.updateSleepRun(run, { status: "complete", finished: true });
        } finally { view.close(); }
        res.writeHead(204); return res.end();
      }
      if (req.url === "/speech/down" || req.url === "/speech/up") { speechDown = req.url === "/speech/down"; res.writeHead(204); return res.end(); }
      if (req.url?.startsWith("/speech/v1/")) {
        const rest = req.url.slice("/speech/v1".length);
        // Down means the whole server: its model list too, so a probe can't revive it.
        if (speechDown) { res.writeHead(503, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "the speech server is down" } })); }
        if (req.method === "GET" && rest === "/models") {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ object: "list", data: [{ id: "whisper", object: "model" }, { id: "kokoro", object: "model" }] }));
        }
        if (req.method === "POST" && rest === "/audio/transcriptions") {
          // Slow enough to be seen transcribing.
          await new Promise((r) => setTimeout(r, 1200));
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ text: " hello from the fake " }));
        }
        if (req.method === "POST" && rest === "/audio/speech") {
          // A second of 24 kHz s16le: a quiet tone, in a few pieces.
          res.writeHead(200, { "content-type": "audio/pcm" });
          const pcm = Buffer.alloc(48_000);
          for (let i = 0; i < 24_000; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 24_000 * 440 * 2 * Math.PI) * 3000), i * 2);
          for (let at = 0; at < pcm.length; at += 9600) {
            res.write(pcm.subarray(at, at + 9600));
            await new Promise((r) => setTimeout(r, 40));
          }
          return res.end();
        }
        res.writeHead(404); return res.end();
      }
      // An article for web_fetch: its title from the slug, a byline, and enough text for Readability to keep.
      const slug = /^\/page\/([\w-]+)$/.exec(req.url ?? "")?.[1];
      if (slug) {
        const title = slug.split("-").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(`<!doctype html><html><head><title>${title}</title></head><body><nav>Home</nav><article><h1>${title}</h1><p class="byline">By Sam</p>${`<p>${title} is a page the fake serves, long enough for the reader to keep as an article.</p>`.repeat(8)}</article></body></html>`);
      }
      if (req.url === "/kiwix/raw/wikipedia_en_all_nopic_2026-06/content/I/Lute.png") {
        res.writeHead(200, { "content-type": "image/png" });
        return res.end(LUTE_PNG);
      }
      // Its one article, which web_fetch reads for https://en.wikipedia.org/wiki/Lute, showing the picture.
      if (req.url === "/kiwix/raw/wikipedia_en_all_nopic_2026-06/content/A/Lute") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(`<!doctype html><html><head><title>Lute</title></head><body><div id="mw-content-text"><h1>Lute</h1><figure><img src="../I/Lute.png" alt="A Renaissance lute"></figure>${"<p>A lute is any plucked string instrument with a neck and a deep round back enclosing a hollow cavity.</p>".repeat(6)}<p>See also <a href="Oud">Oud</a>.</p></div></body></html>`);
      }
      // A kiwix-serve at /kiwix, with one book in its catalog.
      if (req.url === "/kiwix/catalog/v2/entries") {
        res.writeHead(200, { "content-type": "application/atom+xml" });
        return res.end(`<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Wikipedia</title><updated>2026-06-01T00:00:00Z</updated><language>eng</language><name>wikipedia_en_all_nopic</name><link type="text/html" href="/content/wikipedia_en_all_nopic_2026-06" /></entry></feed>`);
      }
      // A SearXNG at /searxng, answering JSON.
      if (req.url?.startsWith("/searxng/search?")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ results: [{ title: "SearXNG", url: "https://docs.searxng.org", content: "A metasearch engine." }] }));
      }
      const [, kind, rest] = /^\/(local|cloud|long|bare)\/v1(\/.*)$/.exec(req.url ?? "") ?? [];
      if (req.method === "GET" && rest === "/models") {
        res.writeHead(200, { "content-type": "application/json" });
        // Served at 1M, so threads share it four at a time as on a big server (docs/models.md, Local servers).
        // "bare-model" says no context window, so a turn on it asks for one.
        return res.end(JSON.stringify({ object: "list", data: [{ id: kind === "long" ? LONG_MODEL : `${kind}-model`, object: "model", ...(kind === "bare" ? {} : { meta: { n_ctx: 1_048_576 } }) }] }));
      }
      if (req.method !== "POST" || rest !== "/chat/completions") { res.writeHead(404); return res.end(); }
      const chat = JSON.parse(body) as Chat;
      // A run card's script comes from a fixture machine, and its run is recorded, not really run over SSH (set here,
      // where the daemon is unlocked and its services exist).
      daemon.services!.workspace.rootScript = async () => ({ bytes: Buffer.from("#!/bin/bash\necho on\n"), account: "lyrica" });
      daemon.services!.workspace.runFromCard = () => ({ id: "j-fixture", place: "box", command: "", cwd: "", startedAt: "", state: "running" });
      // The agent's extension adds context (the time) as separate user messages; skip those.
      const text = (m: Chat["messages"][number]) => typeof m.content === "string" ? m.content
        : Array.isArray(m.content) ? m.content.map((p: { text?: string }) => p.text ?? "").join("") : "";
      // A child's notice can join a running turn right after a tool result (an earlier child finishing while
      // "start: Beta" runs). The fake finishes what it was doing, rather than answer the notice instead.
      let end = chat.messages.length;
      while (end > 0 && chat.messages[end - 1]!.role === "user" && text(chat.messages[end - 1]!).startsWith("Child thread [t:")) end--;
      if (end < chat.messages.length && chat.messages[end - 1]?.role === "tool") chat.messages = chat.messages.slice(0, end);
      const last = chat.messages.at(-1);
      const said = [...chat.messages].reverse().filter((m) => m.role === "user").map(text).find((t) => !t.startsWith("<")) ?? "";
      const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 0, model: chat.model };
      const send = (delta: unknown, finish: string | null = null) => res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      // "background: <name> | <command>" starts that command as a named background job.
      const job = /^background: ([^|]+)\|\s*(.+)/.exec(said);
      const command = job ? job[2] : /run: (.+)/.exec(said)?.[1];
      // "recall: <n>": n recall calls in a row (a run of tool calls), then the usual echo.
      const recalls = Number(/^recall: (\d+)/.exec(said)?.[1] ?? 0);
      if (recalls) {
        const since = chat.messages.length - 1 - chat.messages.map((m) => m.role).lastIndexOf("user");
        const done = since ? chat.messages.slice(-since).filter((m) => m.role === "tool").length : 0;
        if (done < recalls) {
          // "slowly" spaces the calls out, so a test can scroll the run's box while the agent works.
          if (/slowly/.test(said)) await new Promise((r) => setTimeout(r, 250));
          send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}_${done}`, type: "function", function: { name: "recall", arguments: JSON.stringify({ query: `thing ${done + 1}` }) } }] });
          send({}, "tool_calls");
          res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
          return res.end("data: [DONE]\n\n");
        }
      }
      // "fetch: <url>, <url>": web_fetch each in turn, then "Read them."
      const fetches = /^fetch: (.+)/.exec(said)?.[1]?.split(",").map((u) => u.trim()) ?? [];
      if (fetches.length) {
        const since = chat.messages.length - 1 - chat.messages.map((m) => m.role).lastIndexOf("user");
        const done = since ? chat.messages.slice(-since).filter((m) => m.role === "tool").length : 0;
        if (done < fetches.length) send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}_${done}`, type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: fetches[done] }) } }] });
        else send({ role: "assistant", content: "Read them." });
        send({}, done < fetches.length ? "tool_calls" : "stop");
        res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
        return res.end("data: [DONE]\n\n");
      }
      const ask = /(?:^|\n\n)ask(?: twice)?: (.+)/.exec(said)?.[1];
      // "need: <text>": a project thread tells its chat it waits on the person, with no card behind it.
      const need = /(?:^|\n\n)need: (.+)/.exec(said)?.[1];
      const report = /(?:^|\n\n)report: (.+)/.exec(said)?.[1];
      const plan = /plan: (.+)/.exec(said)?.[1];
      const skill = /^skill: (.+?)\|(.+?)\|([\s\S]+)/.exec(said);
      const child = /^start(?: long| ask| need| report)?: (.+)/.exec(said)?.[1];
      // "start long: <title>" gives the child a task of many lines, for the collapsed message's Show more.
      const task = said.startsWith("start ask:") ? `ask: Which scope for ${child}?` : said.startsWith("start need:") ? `need: Blocked on the router choice for ${child}.` : said.startsWith("start report:") ? `report: ${child}` : said.startsWith("start long:") ? Array.from({ length: 30 }, (_, i) => `Step ${i + 1} of the plan for ${child}.`).join("\n\n") : `Work on ${child}.`;
      const draft = /^draft: (.+)/.exec(said);
      const fold = /^fold: (.+)/.exec(said)?.[1];
      const suggest = /^suggest: (.+)/.exec(said)?.[1];
      // "propose: <title> | <words>": a suggested thread carrying the person's request, quoted from their message.
      const propose = /^propose: (.+?) \| (.+)/.exec(said);
      // "badpropose: <title>": a suggestion whose request quotes words the person never said, so the call is refused.
      const badpropose = /^badpropose: (.+)$/.exec(said);
      const tell = /^tell (.+?): (.+)/.exec(said);
      const forward = /^forward (.+?): (.+)/.exec(said);
      const read = /^read (.+)/.exec(said)?.[1];
      const rootCard = /^root: (.+)/.exec(said)?.[1];
      const compact = /^compact: ([\s\S]+)/.exec(said)?.[1];
      const steps = /^steps: (.+)/.exec(said)?.[1]?.split(";").flatMap((x) => {
        const m = /^\s*(done|doing|todo) (.+?)\s*$/.exec(x);
        return m ? [{ state: m[1], text: m[2] }] : [];
      });
      // "mcp: <tool>": tool_search for it, then the house server's tool, then the usual echo.
      const mcpTool = /^mcp: (\w+)/.exec(said)?.[1];
      const sinceUser = chat.messages.length - 1 - chat.messages.map((m) => m.role).lastIndexOf("user");
      if (mcpTool && sinceUser < 4) {
        const step = sinceUser ? chat.messages.slice(-sinceUser).filter((m) => m.role === "tool").length : 0;
        const call = step === 0 ? { name: "tool_search", arguments: JSON.stringify({ query: mcpTool.replace(/_/g, " ") }) } : { name: `mcp__house__${mcpTool}`, arguments: JSON.stringify({ entity: "light.kitchen" }) };
        send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: call }] });
        send({}, "tool_calls");
        res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
        return res.end("data: [DONE]\n\n");
      }
      // A look at the project's threads: tell the first of its threads that the look wasn't about.
      if (said.includes("watching the threads of one of your projects")) {
        const about = new Set([...said.matchAll(/^In \[t:([^\]\s]+)\]/gm)].map((m) => m[1]));
        const other = [...said.matchAll(/^- \[t:([^\]\s]+)\]/gm)].map((m) => m[1]).find((id) => !about.has(id));
        send({ role: "assistant", content: JSON.stringify({ tell: other ? [{ thread: other, text: "Heads up: the plan changed." }] : [] }) });
        send({}, "stop");
      } else if (rootCard && last?.role !== "tool") {
        send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: "run_as_root", arguments: JSON.stringify({ machine: "box", path: "/home/ada/setup.sh", why: rootCard }) } }] });
        send({}, "tool_calls");
      } else if ((ask || need || report || child || suggest || propose || badpropose || steps || fold || draft || tell || forward || read || compact) && (last?.role !== "tool" || (said.startsWith("ask twice:") && chat.messages.slice(-sinceUser).filter(m => m.role === "tool").length < 2))) {
        const args = compact ? { action: "compact", summary: compact } : ask ? { action: "ask", question: ask, context: "Choose the scope for the garden.", options: [{ label: "Small", consequence: "Plant a small bed first." }, { label: "Large", consequence: "Plant the whole garden." }], recommended: 0 } : need ? { action: "message", to: "parent", text: need, needsYou: true } : report ? { action: "message", to: "parent", text: reportOf(report) } : draft ? { action: "draft", instructions: draft[1]!.trim() } : fold ? { action: "fold", ids: fold.split(",").map(t => t.trim()) } : child ? { action: "start", title: child, task } : tell ? { action: "message", id: tell[1], text: tell[2] } : forward ? { action: "message", id: forward[1], request: forward[2], text: "They changed their mind since the brief." } : read ? { action: "read", id: read } : steps ? { action: "steps", steps }
          : propose ? { action: "suggest", threads: [{ title: propose[1]!.trim(), task: `Work on ${propose[1]!.trim()}.`, request: propose[2]!.trim() }] }
          : badpropose ? { action: "suggest", threads: [{ title: badpropose[1]!.trim(), task: `Work on ${badpropose[1]!.trim()}.`, request: "the pills are off" }] }
          : { action: "suggest", threads: suggest!.split(",").map((t) => t.trim()).map((title) => ({ title, task: `Work on ${title}.` })) };
        send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: "threads", arguments: JSON.stringify(args) } }] });
        send({}, "tool_calls");
      } else if (ask || need || report || child || suggest || propose || badpropose || steps || fold || draft || tell || forward || read || compact || rootCard) {
        // The agent's words after a Fold in card come two seconds late, so the card's dialog is open when the reply ends.
        if (fold) await new Promise((r) => setTimeout(r, 2000));
        // "ask: … slowly" writes the agent's words after the card in pieces, so the card can be answered while the agent still writes.
        const words = (ask || rootCard) && /slowly/.test(said) ? "The card says what this is about, so pick whenever you like. I'll carry on with the small bed meanwhile.".match(/.{1,12}/gs)! : [];
        for (const piece of words) {
          send({ role: "assistant", content: piece });
          await new Promise((r) => setTimeout(r, 300));
        }
        if (!words.length) send({ role: "assistant", content: child ? "Started it." : tell || forward ? "Sent it." : read ? "Read it." : compact ? "Compacting." : steps ? "Checklist set." : need ? "I'll wait for her." : report ? "Reported." : rootCard ? "It's on a card." : "Suggested." });
        send({}, "stop");
      } else if (/^write slowly: \S+/.test(said) && last?.role !== "tool") {
        // A long call written a piece at a time, as a model writes a file: the name first, then its arguments.
        const path = /^write slowly: (\S+)/.exec(said)![1]!;
        const json = JSON.stringify({ path, content: Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of the notes.`).join("\n") });
        send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: "write", arguments: "" } }] });
        for (const piece of json.match(/.{1,12}/gs) ?? []) {
          send({ tool_calls: [{ index: 0, function: { arguments: piece } }] });
          await new Promise((r) => setTimeout(r, 120));
        }
        send({}, "tool_calls");
      } else if ((command || plan || skill) && last?.role !== "tool") {
        const call = command ? { name: "bash", arguments: JSON.stringify(job ? { command, background: true, name: job[1]!.trim() } : { command }) } : skill ? { name: "save_skill", arguments: JSON.stringify({ name: skill[1]!.trim(), description: skill[2]!.trim(), body: skill[3]!.trim() }) } : { name: "propose_plan", arguments: JSON.stringify({ plan }) };
        send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: call }] });
        send({}, "tool_calls");
      } else {
        const verbatim = /^reply:\s*([\s\S]+)/.exec(said)?.[1];
        const text = command ? "The command finished." : plan ? "On it." : skill ? "Saved it." : verbatim ?? `You said: ${said.slice(0, 200)}. This reply comes from the fake ${chat.model}, in a few pieces.`;
        // A message that says "slowly" streams slowly enough to be read aloud while it is written. Only a short
        // one: sleep's long instructions quote the conversations, and a sleep run paced so took ~8 s of a 10 s wait.
        // Any other reply sends its pieces with no wait between them: a test that watches a reply while it is
        // written asks for that with "slowly". The 30 ms a piece every reply used to wait cost the chat and messages
        // specs about a sixth of their time. A sleep session is never paced: nobody watches it stream.
        const sleeping = chat.tools?.some((t) => SLEEP_TOOLS.has(t.function?.name ?? "")) ?? false;
        const pace = !sleeping && said.length < 1000 && /slowly/.test(said) ? 300 : 0;
        // "prefill slowly:" plays llama.cpp: the prompt's read in twelve steps (a 46,001-token cache, 2,212 new), then reasoning
        // with its per-token timings ("recall: <n> then prefill slowly" does so after its calls). "wait slowly:" says nothing for three seconds, then reasons with no counts, as a cloud model.
        const chunk = (o: object) => res.write(`data: ${JSON.stringify({ ...base, choices: [], ...o })}\n\n`);
        if (said.startsWith("prefill slowly:") || /^recall: \d+ then prefill slowly/.test(said)) {
          for (let n = 1; n <= 12; n++) {
            chunk({ prompt_progress: { total: 48_213, cache: 46_001, processed: 46_001 + Math.round((2_212 * n) / 12), time_ms: n * 100 } });
            await new Promise((r) => setTimeout(r, pace));
          }
          for (let n = 1; n <= 12; n++) {
            res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: `Step ${n} of my reasoning. ` }, finish_reason: null }], timings: { prompt_n: 2_212, cache_n: 46_001, prompt_per_second: 1_840.2, predicted_n: n * 34, predicted_per_second: 38.4 } })}\n\n`);
            await new Promise((r) => setTimeout(r, pace));
          }
        }
        if (said.startsWith("wait slowly:")) {
          await new Promise((r) => setTimeout(r, 10 * pace));
          for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
            send({ role: "assistant", reasoning_content: `Step ${n} of my reasoning. ` });
            await new Promise((r) => setTimeout(r, pace));
          }
        }
        // "think slowly:" reasons first, a sentence at a time, so a test can leave the thread and come back mid-reasoning.
        if (said.startsWith("think slowly:")) {
          for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
            send({ role: "assistant", reasoning_content: `Step ${n} of my reasoning. ` });
            await new Promise((r) => setTimeout(r, pace));
          }
        }
        // "think wide:" reasons in lines no box is wide enough for: a list of ids in quotes and a path have no break in them.
        if (said.startsWith("think wide:")) {
          const ids = Array.from({ length: 24 }, (_, i) => `"download_${24 - i}"`).join(",");
          send({ role: "assistant", reasoning_content: `Look at ./daemon/test/history.test.ts:120 and /workspace/repos/lyrica/web/src/Downloads.tsx first, then the expected array is:\n[${ids}]\nThat's 24 items, ${"and a long sentence that keeps going ".repeat(8)}to the end.` });
        }
        for (const piece of text.match(/.{1,12}/gs) ?? []) {
          send({ role: "assistant", content: piece });
          await new Promise((r) => setTimeout(r, pace));
        }
        send({}, "stop");
      }
      res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
}

const home = mkdtempSync(join(tmpdir(), "lyrica-e2e-"));
if (!settingUp) {
  const keyring = new Keyring(home, ARGON2, KDF_ITER);
  await keyring.initSelf(PASSPHRASE);
  new PersonaStore(keyring.self()).importSeed(fileURLToPath(new URL("../../persona", import.meta.url)));
  await new Users(keyring).createUser("ada", "pw", { displayName: "Ada", pronouns: PRONOUN_PRESETS.she }, { admin: true });
  // Nightly sleep half a day away, so no run reaches it: at the default 04:00 a run that crossed it slept every user and filled their History.
  keyring.self().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('sleep.time', ?)").run(new Date(Date.now() + 12 * 3600_000).toISOString().slice(11, 16));
  keyring.self().close();
}

const model = fakeModel();
await new Promise<void>((r) => model.listen(modelPort, "127.0.0.1", r));
// An MCP server, "house", on the model port + 20: get_status reads, turn_on doesn't.
const house = await testMcpServer({ port: modelPort + 20, instructions: "Home Assistant: lights and sensors." });
const daemon = new Lyricad({
  home, port, argon2: ARGON2, kdfIter: KDF_ITER, selfTest: false, socket: false, permissionMs: 60_000, watchMs: 1500, threadTmp: "home", cgroups: "none",
  // Two of these run side by side: the tailnet loopback port picks a free one, not 7342.
  // Setting up: Direct would listen on this machine's addresses, so it gets none; Tailscale isn't there.
  web: settingUp ? { servePort: 0, addresses: () => [], directPort: 0 } : { servePort: 0 },
  ...(settingUp ? { tailnet: { binary: join(home, "no-tailscale"), socket: join(home, "no-tailscaled.sock") } } : {}),
  credentials: new SystemdCredentials(join(home, "credentials")),
  log: () => {},
});
await daemon.start();
if (settingUp) copyFileSync(join(home, "setup-code"), setupCodeFile(port));
console.log(`lyricad for e2e on http://127.0.0.1:${port}, model on ${modelPort}`);

const stop = async () => { await daemon.stop(); model.close(); await house.close(); rmSync(home, { recursive: true, force: true }); process.exit(0); };
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
