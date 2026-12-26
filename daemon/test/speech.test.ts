import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import { fakeSpeech, wav } from "../../core/test/fake-speech.ts";
import type { CallInfo, EndpointInfo, MessagePage, Presets, Speech, ThreadSettings, ThreadSummary, Transcription } from "../src/api.ts";
import { Memory, Users } from "@lyrica/core";
import { freshKeyring, profile } from "../../core/test/helpers.ts";
import { IncrementalSpeech, languageOf, markTones, messageText, paragraphSentences, piece, pieceText, sentences, speakable, titlesIn, toneInstruct, unmarkTones } from "../src/speech.ts";
import { browser, daemon, enc, localModel, login, runtime } from "./helpers.ts";

const VOICES = [{ id: "af_heart", language: "en" }, { id: "zf_xiaobei", language: "zh" }];

/** Lyricad unlocked, Ada logged in, a local chat model, a local speech endpoint for both speech tasks, and a thread in `pool`. */
async function setup(pool: "general" | "private" = "private", speechOpts: { gapMs?: number } = {}) {
  const rt = await runtime();
  const dm = await daemon(rt);
  await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(dm.base, "ada", "pw");
  const model = await fakeOpenAI({ label: "local", models: [{ id: "qwen3.8-27b" }] });
  await localModel(ada, rt.ada.id, model.baseUrl);
  const speech = await fakeSpeech(speechOpts);
  const u = `/api/u/${rt.ada.id}`;
  const ep = (await ada.post<EndpointInfo>(`${u}/endpoints`, { name: "speech", kind: "local", baseUrl: speech.baseUrl })).body;
  const id = (m: string) => ep.models.find((x) => x.modelId === m)!.id;
  const ok = async (r: Promise<{ status: number; body: unknown }>) => { const x = await r; if (x.status !== 200) throw new Error(JSON.stringify(x.body)); };
  await ok(ada.patch(`${u}/offerings/${id("whisper-large-v3-turbo")}`, { transcribe: true }));
  await ok(ada.patch(`${u}/offerings/${id("kokoro")}`, { speak: { voices: VOICES } }));
  for (const p of ["private", "general"]) {
    await ok(ada.put(`${u}/columns/${p}/speech.transcribe`, { model: { offeringId: id("whisper-large-v3-turbo") } }));
    await ok(ada.put(`${u}/columns/${p}/speech.speak`, { model: { offeringId: id("kokoro") } }));
  }
  const thread = (await ada.post<ThreadSummary>(`${u}/threads`, { pool, title: "speech" })).body;
  const path = `${u}/threads/${pool}/${enc(thread.id)}`;
  const stream = ada.events(`${path}/events`);
  await stream.ready;
  const turn = async (reply: string, text = "say something") => {
    const ends = stream.events.filter((e) => e.event.type === "turn_end").length;
    model.reply({ text: reply });
    await ada.post(`${path}/messages`, { text });
    await stream.until((e) => e.type === "turn_end" && stream.events.filter((x) => x.event.type === "turn_end").length > ends, 0, 20_000);
  };
  const nOf = async (role: "user" | "assistant") => (await ada.get<MessagePage>(`${path}/messages`)).body.messages.filter((m) => m.role === role).at(-1)!.n;
  const audio = (p: string, signal?: AbortSignal) => fetch(dm.base + p, { headers: { cookie: ada.cookie! }, ...(signal ? { signal } : {}) });
  return { rt, ...dm, ada, u, model, speech, ep, id, thread, path, stream, turn, audio, nOf };
}

const REPLY = [
  "# Plan",
  "Here is **the** plan. It has [two steps](https://example.com/x).",
  "",
  "```ts",
  "const secret = 'CODE-MARK';",
  "```",
  "",
  "| a | b |",
  "|---|---|",
  "| TABLE-MARK | 2 |",
  "",
  "- First, run `npm test`!",
  "然后我们去吃饭。好吗？",
].join("\n");

describe("making text speakable", () => {
  it("drops code, tables, links and marks, and splits English and Mandarin sentences", () => {
    const text = speakable(REPLY);
    expect(text).not.toMatch(/CODE-MARK|TABLE-MARK|example\.com|\*|#|`/);
    expect(sentences(text)).toEqual(["Plan", "Here is the plan.", "It has two steps.", "First, run npm test!", "然后我们去吃饭。", "好吗？"]);
    expect(languageOf("好吗？")).toBe("zh");
    expect(languageOf("It has two steps.")).toBe("en");
    // A message still being written: the half sentence waits, and an open code block hides what follows.
    expect(sentences("One. Two and", false)).toEqual(["One."]);
    expect(speakable("Look:\n```\nconst x = 1;")).toBe("Look:");
    expect(sentences(`${"word ".repeat(150)}end.`).every((s) => s.length <= 400)).toBe(true);
    expect(speakable("See <b>this</b>.")).toBe("See this.");
    expect(sentences("One!! Three… Four.")).toEqual(["One!!", "Three…", "Four."]);
  });

  it("reads the first sentence alone, then a paragraph's sentences in one language together, up to a length", () => {
    const list = paragraphSentences("Hi. One here. Two here.\nNew paragraph. 然后我们去吃饭。好吗？\n" + "Long sentence here. ".repeat(20));
    const pieces: string[] = [];
    for (let at = 0; at < list.length;) { const n = piece(list, at); pieces.push(pieceText(list, at, n)); at += n; }
    expect(pieces.slice(0, 4)).toEqual(["Hi.", "One here. Two here.", "New paragraph.", "然后我们去吃饭。好吗？"]);
    expect(pieces.slice(4).every((p) => p.length <= 300)).toBe(true);
    expect(pieces.slice(4).join(" ")).toBe("Long sentence here. ".repeat(20).trim());
    expect(pieces).toHaveLength(6);
  });

  it("never changes a sentence it has given as the reply grows, ends as a full parse does, and resolves each mention once", () => {
    const sample = [
      "# Plan",
      "Look at [t:g1] and **bold** text. Next sentence!",
      "",
      "```ts",
      "const hidden = '[t:g1] ignored';",
      "```",
      "",
      "| col1 | col2 |",
      "|---|---|",
      "| skip | me |",
      "",
      "---",
      "- Item one from [t:g1].",
      "1. Install the app. Version 2.5 or newer.",
      "2. Open config.json first.",
      "然后我们去吃饭。好吗？",
      "Final trailing words",
    ].join("\n");
    const notes = [
      { at: 0, note: "calmly" },
      { at: sample.indexOf("- Item"), note: "warmly" },
    ];
    let lookups = 0;
    const titles = new Map<string, string>();
    const titleOf = (id: string) => {
      if (!titles.has(id)) { lookups++; titles.set(id, id === "g1" ? "Spring garden" : "Other"); }
      return titles.get(id);
    };
    const inc = new IncrementalSpeech(titleOf);
    const full = unmarkTones(messageText([{ type: "text", text: sample }], (id) => (id === "g1" ? "Spring garden" : "Other"), notes), notes);
    const expected = { list: paragraphSentences(full.text), tones: full.tones };
    for (let pos = 1; pos <= sample.length; pos++) {
      const got = inc.read(sample.slice(0, pos), notes.filter((n) => n.at < pos), pos === sample.length);
      expect(got.list).toEqual(expected.list.slice(0, got.list.length));
      expect(got.list.map((s) => got.tones[s.paragraph])).toEqual(got.list.map((s) => expected.tones[s.paragraph]));
      if (pos === sample.length) expect(got.list).toHaveLength(expected.list.length);
    }
    expect(lookups).toBe(1);
  });

  it("gives a sentence as soon as its end is sure: more text, the line's end or a tool call", () => {
    const read = (text: string, paused = false) => new IncrementalSpeech().read(text, [], false, paused).list.map((s) => s.text);
    expect(read("Let me check.")).toEqual([]);
    expect(read("Let me check. I")).toEqual(["Let me check."]);
    expect(read("Let me check.\n```\nconst x")).toEqual(["Let me check."]);
    expect(read("Let me check.", true)).toEqual(["Let me check."]);
    expect(read("好吗？")).toEqual(["好吗？"]);
  });
});

describe("thread mentions read aloud", () => {
  it("read as the thread's current title, and a general message never names a private thread", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const o = new Memory(keyring, users).openOwnerView(ada.id);
    const g = o.general.createThread({ interface: "web", title: "Garden" });
    const p = o.private.createThread({ interface: "web", title: "Doctor" });
    const said = (text: string) => [{ type: "text" as const, text }];
    o.general.setTitle(g.id, "Spring garden");
    expect(messageText(said(`See [t:${g.id}] and [e:${g.id}#2].`), titlesIn(o, "general"))).toBe("See Spring garden and Spring garden.");
    expect(messageText(said(`See [private/t:${p.id}] and [t:${p.id}].`), titlesIn(o, "general"))).toBe("See a forgotten thread and a forgotten thread.");
    expect(messageText(said(`See [t:${p.id}] and [general/t:${g.id}].`), titlesIn(o, "private"))).toBe("See Doctor and Spring garden.");
    o.close();
  });
});

describe("dictation", () => {
  it("transcribes a clip in a thread and on the welcome page, records the seconds and model only, and writes no file", async () => {
    const s = await setup();
    // A temp dir of its own, so other test files' temp files don't count.
    const tmp = mkdtempSync(join(tmpdir(), "lyrica-speech-"));
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      const r = await s.ada.post<Transcription>(`${s.path}/transcribe?language=zh`, wav(3), { "content-type": "audio/wav" });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ text: "hello from the fake", seconds: 3, model: "speech/whisper-large-v3-turbo" });
      expect(s.speech.heard.at(-1)).toMatchObject({ url: "/v1/audio/transcriptions", language: "zh", bytes: 96_044 });
      const threads = (await s.ada.get(`${s.u}/threads`)).body;
      const welcome = await s.ada.post<Transcription>(`${s.u}/transcribe?pool=private`, wav(1), { "content-type": "audio/wav" });
      expect(welcome.status).toBe(200);
      expect(welcome.body.text).toBe("hello from the fake");
      expect((await s.ada.get(`${s.u}/threads`)).body).toEqual(threads);
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
      rmSync(tmp, { recursive: true, force: true });
    }

    const calls = (await s.ada.get<CallInfo[]>(`${s.u}/models/calls`)).body.filter((c) => c.task === "speech.transcribe");
    expect(calls.map((c) => c.audioSeconds).sort()).toEqual([1, 3]); // two calls in the same millisecond may come either way
    expect(JSON.stringify(calls)).not.toMatch(/hello from the fake/);
    expect(s.logs.join("\n")).not.toMatch(/hello from the fake/);

    // Not a WAV clip, or too long.
    expect((await s.ada.post(`${s.path}/transcribe`, Buffer.from("plain words"), { "content-type": "audio/wav" })).status).toBe(400);
    expect((await s.ada.post(`${s.path}/transcribe`, Buffer.from("x"), { "content-type": "audio/webm" })).status).toBe(415);
    expect((await s.ada.post(`${s.path}/transcribe`, wav(601), { "content-type": "audio/wav" })).status).toBe(413);
  });

  it("sends a thread's voice to a cloud model once Dictation picks it, in the column or the thread", async () => {
    const s = await setup("general");
    const cloud = await fakeSpeech();
    const ep = (await s.ada.post<EndpointInfo>(`${s.u}/endpoints`, { name: "openai", kind: "cloud", baseUrl: cloud.baseUrl, apiKey: "sk" })).body;
    const stt = ep.models.find((m) => m.modelId === "whisper-large-v3-turbo")!.id;
    // Its name marks it for Dictation.
    expect(ep.models.find((m) => m.id === stt)?.transcribe).toBe(true);

    // With no General list, the Private column's model hears the clip.
    let settings = (await s.ada.get<ThreadSettings>(`${s.path}/settings`)).body;
    expect(settings.models["speech.transcribe"]).toMatchObject({ source: "column", kind: "local" });
    // An optional task nobody set says so in its select, with no problem beside it.
    expect(settings.models["image.upscale"]).toEqual({ source: "none" });
    expect(settings.speech.transcribe).toMatchObject({ available: true, kind: "local" });
    expect((await s.ada.post(`${s.path}/transcribe`, wav(1), { "content-type": "audio/wav" })).status).toBe(200);
    expect(cloud.heard).toEqual([]);
    expect((await s.ada.get<Speech>(`${s.u}/speech?pool=general`)).body).toMatchObject({ transcribe: { available: true, kind: "local" } });

    // Read aloud while agent writes is a user setting, off by default, that ThreadSettings.speech carries.
    expect(settings.speech.readAloudLive).toBe(false);
    expect((await s.ada.patch<Presets>(`${s.u}/presets`, { readAloudLive: true })).body.readAloudLive).toBe(true);
    expect((await s.ada.get<ThreadSettings>(`${s.path}/settings`)).body.speech.readAloudLive).toBe(true);
    expect((await s.ada.patch(`${s.u}/presets`, { readAloudLive: "yes" })).status).toBe(400);
    // Picked in the General column: the cloud model hears it, with no pick in the thread.
    await s.ada.put(`${s.u}/columns/general/speech.transcribe`, { model: { offeringId: stt } });
    settings = (await s.ada.get<ThreadSettings>(`${s.path}/settings`)).body;
    expect(settings.models["speech.transcribe"]).toMatchObject({ source: "column", kind: "cloud" });
    expect(settings.speech.transcribe).toMatchObject({ available: true, kind: "cloud" });
    expect((await s.ada.post(`${s.path}/transcribe`, wav(1), { "content-type": "audio/wav" })).status).toBe(200);
    expect(cloud.heard).toHaveLength(1);
    // Picked in the thread's Dictation select: the same.
    settings = (await s.ada.patch<ThreadSettings>(`${s.path}/settings`, { models: { "speech.transcribe": { offeringId: stt } } })).body;
    expect(settings.speech.transcribe).toMatchObject({ available: true, kind: "cloud" });

    // A local-only thread can't keep a cloud pick.
    expect((await s.ada.patch(`${s.path}/settings`, { localOnly: true })).status).toBe(400);
  });

  it("says plainly when every speech model is down, and the daemon carries on", async () => {
    const s = await setup();
    await s.speech.stop();
    const r = await s.ada.post<{ error: string; code: string }>(`${s.path}/transcribe`, wav(1), { "content-type": "audio/wav" });
    expect(r.status).toBe(502);
    expect(r.body.error).toMatch(/^no model for Dictation can be reached now/);
    expect(r.body).toMatchObject({ code: "offline", task: "speech.transcribe", tried: [{ label: "speech/whisper-large-v3-turbo" }] });
    const settings = (await s.ada.get<ThreadSettings>(`${s.path}/settings`)).body;
    expect(settings.speech.transcribe).toEqual({ available: false, reason: "down", problem: "Dictation can't be reached now" });
    expect(settings.speech.speak).toMatchObject({ available: false, reason: "down" });
    // Read aloud too, as JSON before any audio.
    await s.turn("Hello there.");
    const read = await s.audio(`${s.path}/messages/${await s.nOf("assistant")}/speech`);
    expect(read.status).toBe(502);
    expect(((await read.json()) as { error: string }).error).toMatch(/^no model for Read aloud can be reached now/);
    // The daemon is fine: chat still works.
    await s.turn("Still here.");
    const page = (await s.ada.get<MessagePage>(`${s.path}/messages`)).body;
    expect(page.messages.at(-1)!.parts).toEqual([{ type: "text", text: "Still here." }]);
  });
});

describe("read aloud", () => {
  it("reads the agent's stored message a paragraph at a time in each language's voice, skipping code, and records seconds only", async () => {
    const s = await setup();
    await s.turn(REPLY);
    const n = await s.nOf("assistant");
    const res = await s.audio(`${s.path}/messages/${n}/speech`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/pcm;rate=24000;encoding=s16le;channels=1");
    expect((await res.arrayBuffer()).byteLength).toBe(4 * 9600);
    expect(s.speech.heard.map((h) => [h.input, h.voice])).toEqual([
      ["Plan", "af_heart"], ["Here is the plan. It has two steps.", "af_heart"], ["First, run npm test!", "af_heart"],
      ["然后我们去吃饭。好吗？", "zf_xiaobei"],
    ]);
    const calls = (await s.ada.get<CallInfo[]>(`${s.u}/models/calls`)).body.filter((c) => c.task === "speech.speak");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.audioSeconds).toBe(0.8);
    expect(JSON.stringify(calls)).not.toMatch(/plan|吃饭/);
    // The agent's context meter still reads the chat call.
    expect((await s.ada.get<ThreadSettings>(`${s.path}/settings`)).body.answered?.task).toBe("chat");

    // Only the agent's messages, and only ones that exist.
    expect((await s.audio(`${s.path}/messages/${await s.nOf("user")}/speech`)).status).toBe(400);
    expect((await s.audio(`${s.path}/messages/99/speech`)).status).toBe(404);
    // Live with nothing being written reads the agent's last message: pressed just as it finished.
    const late = await s.audio(`${s.path}/messages/live/speech`);
    expect(late.status).toBe(200);
    expect((await late.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it("ends at the next piece for a cloud voice once the thread goes local-only", async () => {
    const { ada, speech, u, ep, path, turn, audio, nOf } = await setup("general", { gapMs: 20 });
    await turn(Array.from({ length: 12 }, (_, i) => `Paragraph ${i} of the reply.`).join("\n\n"));
    const cloud = (await ada.post<EndpointInfo>(`${u}/endpoints`, { name: "voices", kind: "cloud", baseUrl: ep.baseUrl })).body;
    const voice = cloud.models.find((x) => x.modelId === "kokoro")!.id;
    await ada.patch(`${u}/offerings/${voice}`, { speak: { voices: VOICES } });
    expect((await ada.put(`${u}/columns/general/speech.speak`, { model: { offeringId: voice } })).status).toBe(200);
    const res = await audio(`${path}/messages/${await nOf("assistant")}/speech`);
    expect(res.status).toBe(200);
    expect((await ada.patch(`${path}/settings`, { localOnly: true })).status).toBe(200);
    const sent = speech.heard.length;
    await res.arrayBuffer();
    // The piece asked ahead may have gone; nothing after it.
    expect(speech.heard.length).toBeLessThanOrEqual(sent);
    expect(sent).toBeLessThan(12);
  });

  it("stops the upstream call when the client goes away", async () => {
    const s = await setup("private", { gapMs: 1500 });
    await s.turn("One sentence here.\n\nAnd another one.\n\nAnd a third.");
    const stop = new AbortController();
    const res = await s.audio(`${s.path}/messages/${await s.nOf("assistant")}/speech`, stop.signal);
    const reader = res.body!.getReader();
    expect((await reader.read()).value!.length).toBeGreaterThan(0);
    stop.abort();
    await new Promise((r) => setTimeout(r, 300));
    // The piece playing, and the one asked ahead, were both cut off; no third was asked for.
    expect(s.speech.heard.length).toBeLessThanOrEqual(2);
    expect(s.speech.cut).toBe(s.speech.heard.length);
    await new Promise((r) => setTimeout(r, 1500));
    expect(s.speech.heard.length).toBeLessThanOrEqual(2);
  });

  it("follows the agent's message while it is still being written, to its end", async () => {
    const s = await setup();
    // A reply that streams slowly: the first word, a pause, then the rest.
    s.model.reply({ text: "First part. Second part follows here.", slowMs: 600 });
    await s.ada.post(`${s.path}/messages`, { text: "talk to me" });
    await s.stream.until((e) => e.type === "text");
    const res = await s.audio(`${s.path}/messages/live/speech`);
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect(s.speech.heard.map((h) => h.input)).toEqual(["First part.", "Second part follows here."]);
  });
});

describe("tone notes", () => {
  const system = (s: { model: { requests: { messages: { role: string; content?: unknown }[] }[] } }) => JSON.stringify(s.model.requests.at(-1)!.messages.filter((m) => m.role === "system"));

  it("asks for none, and keeps none, while the Read aloud model takes no tone, yet never shows a tag", async () => {
    const s = await setup();
    // As after Read aloud was switched off mid-turn: the agent still writes a tag.
    await s.turn("Plain <tone>warm</tone>words stay.");
    expect(system(s)).not.toContain("<tone>");
    const page = (await s.ada.get<MessagePage>(`${s.path}/messages`)).body;
    expect(page.messages.at(-1)!.parts).toEqual([{ type: "text", text: "Plain words stay." }]);
    await (await s.audio(`${s.path}/messages/${page.messages.at(-1)!.n}/speech`)).arrayBuffer();
    expect(s.speech.heard.every((h) => h.instruct === undefined)).toBe(true);
  });

  it("are asked for, lifted out as the agent writes, shown to no one, and read aloud with each paragraph", async () => {
    const s = await setup();
    await s.ada.patch(`${s.u}/offerings/${s.id("kokoro")}`, { speak: { voices: VOICES, instruct: true } });
    const ends = s.stream.events.filter((e) => e.event.type === "turn_end").length;
    // Tags split across chunks, one on a line of its own, one before a paragraph's words.
    s.model.reply({ deltas: [
      { content: "<to" }, { content: "ne>gently am" }, { content: "used</tone>\nHa, that is funny. It really is.\n\n<tone>qu" },
      { content: "iet and tender</t" }, { content: "one> I missed you.\n\nSee you soon." },
    ] });
    await s.ada.post(`${s.path}/messages`, { text: "say something" });
    await s.stream.until((e) => e.type === "turn_end" && s.stream.events.filter((x) => x.event.type === "turn_end").length > ends, 0, 20_000);
    expect(system(s)).toContain("<tone>gently amused</tone>");

    // Never in the agent's text: not live, not stored, not in what any reader of the thread gets.
    const page = (await s.ada.get<MessagePage>(`${s.path}/messages`)).body;
    expect(page.messages.at(-1)!.parts).toEqual([{ type: "text", text: "Ha, that is funny. It really is.\n\nI missed you.\n\nSee you soon." }]);
    expect(JSON.stringify(s.stream.events)).not.toMatch(/amused|tender|<tone|<to/);
    expect(JSON.stringify(page)).not.toMatch(/amused|tender/);
    // The agent's next turn context doesn't carry them either.
    await s.turn("Again.");
    expect(JSON.stringify(s.model.requests.at(-1)!.messages.filter((m) => m.role !== "system"))).not.toMatch(/amused|tender/);

    // Read aloud speaks each paragraph in its note, and one without a note in the last one before it.
    const n = (await s.ada.get<MessagePage>(`${s.path}/messages`)).body.messages.filter((m) => m.role === "assistant").at(-2)!.n;
    await (await s.audio(`${s.path}/messages/${n}/speech`)).arrayBuffer();
    expect(s.speech.heard.filter((h) => h.input).map((h) => [h.input, h.instruct])).toEqual([
      ["Ha, that is funny.", toneInstruct("gently amused")], ["It really is.", toneInstruct("gently amused")],
      ["I missed you.", toneInstruct("quiet and tender")], ["See you soon.", toneInstruct("quiet and tender")],
    ]);
  });

  it("are read by Read aloud alone", () => {
    // Every reader of a thread (the agent's context, sleep, recall, search, export, the web UI) reads entries, which never hold a
    // note; the notes' own table is read in one place.
    const readers = execFileSync("git", ["grep", "-l", "-E", "\\.tones\\(", "--", "core/src", "daemon/src", "extension/src", "web/src"], { cwd: join(import.meta.dirname, "..", ".."), encoding: "utf8" });
    expect(readers.trim().split("\n")).toEqual(["daemon/src/routes/speech.ts", "daemon/src/speech.ts"]);
  });

  it("puts a note's mark at the end of its line, so headings and lists still read, and takes it out again", () => {
    const text = "Intro line.\n\n- Item one\n\n# Head";
    const notes = [{ at: 0, note: "warm" }, { at: text.indexOf("- Item"), note: "bright" }, { at: text.indexOf("# Head"), note: "low" }];
    const read = unmarkTones(speakable(markTones([text], notes).join("")), notes);
    expect(read.text).toBe("Intro line.\nItem one\nHead");
    expect(read.tones).toEqual(["warm", "bright", "low"]);
    // A mark-like character of the agent's own is never taken for a note.
    expect(unmarkTones(speakable(markTones(["A\ue000b."], []).join("")), []).text).toBe("A b.");
  });
});

// Read aloud runs on lyricad's thread over the agent's reply, which may quote a page;
// each crafted 64 KB line here took seconds before its patterns were made linear.

const fill = (unit: string, end = "") => unit.repeat(Math.ceil(65536 / unit.length)) + end;
const quick = (run: () => unknown) => {
  const started = performance.now();
  run();
  expect(performance.now() - started).toBeLessThan(300);
};

describe("speech over crafted text", () => {
  it.each([
    ["a table rule with long spacing", "---|---" + fill("\t", ":---")],
    ["brackets left open", fill("[")],
    ["link targets left open", fill("[a](")],
    ["angle brackets left open", fill("<")],
  ])("makes %s speakable quickly", (_name, text) => quick(() => speakable(text)));

  it("splits a long run of marks quickly", () => quick(() => sentences(fill("!", "x"))));

});
