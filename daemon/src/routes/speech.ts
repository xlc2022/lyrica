// Dictation and Read aloud.

import type * as Api from "../api.ts";
import { HttpError, route, type Request, type Route } from "../http.ts";
import { toMessages } from "../messages.ts";
import { IncrementalSpeech, messageText, readAloud, readClip, speechState, storedSource, transcribeClip, titlesIn, type SpeechSource, type TitleOf } from "../speech.ts";
import { checkPool, owner, poolOf, threadOf } from "./shared.ts";
import { entryN } from "./thread-helpers.ts";
import type { RouteContext } from "./context.ts";

/** A signal that stops when the client goes away before the answer is sent. */
function stopOnClose(r: Request): AbortSignal {
  const stop = new AbortController();
  r.res.on("close", () => { if (!r.res.writableEnded) stop.abort(); });
  return stop.signal;
}

/** Speech: Dictation and Read aloud. */
export function speechRoutes(c: RouteContext): Route[] {
  const { d, s, u, t } = c;
  return [
    route("GET", `${u}/speech`, (r): Api.Speech => {
      const user = d.userFor(r);
      return speechState(s().models, s().models.callContext(user.id, checkPool(r.query.get("pool") ?? "general"), ""));
    }),
    route("POST", `${u}/transcribe`, async (r): Promise<Api.Transcription> => {
      const user = d.userFor(r);
      const pool = checkPool(r.query.get("pool") ?? "general");
      // Before a thread exists: the user's defaults for a new thread in this pool.
      const ctx = s().models.callContext(user.id, pool, "");
      return transcribeClip(s().models, ctx, pool, "", await readClip(r), r.query.get("language"), stopOnClose(r));
    }),
    route("POST", `${t}/transcribe`, async (r): Promise<Api.Transcription> => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const ctx = s().models.callContext(user.id, pool, thread.id);
      return transcribeClip(s().models, ctx, pool, thread.id, await readClip(r), r.query.get("language"), stopOnClose(r));
    }),
    route("GET", `${t}/messages/:n/speech`, async (r) => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      let source: SpeechSource;
      const thread = owner(d, user, (o) => threadOf(o, r));
      const live = r.params.n === "live" ? s().host.peek(user.id, pool, thread.id)?.following() : undefined;
      if (live) {
        // Cache resolved mention titles for this reading so the pool DB opens once per distinct mention, not per token delta.
        const titles = new Map<string, string | undefined>();
        const titleOf: TitleOf = (id, mentioned) => {
          const key = `${mentioned ?? pool}/${id}`;
          if (!titles.has(key)) titles.set(key, owner(d, user, (o) => titlesIn(o, pool)(id, mentioned)));
          return titles.get(key);
        };
        const inc = new IncrementalSpeech(titleOf);
        // Made speakable incrementally as it grows; the text and the notes stay in memory only.
        source = {
          text: () => "",
          tones: live.tones,
          paragraphs: () => inc.read(live.text(), live.tones(), live.done()),
          done: live.done,
          more: live.more,
        };
      } else {
        // Live with nothing being written (the agent finished as it was pressed) reads the agent's last message.
        const n = r.params.n === "live" ? undefined : entryN(r);
        const { text, notes } = owner(d, user, (o) => {
          const message = n === undefined
            ? toMessages(thread.id, pool, o[pool].entryPage(thread.id, { limit: 20 }).entries).findLast((m) => m.role === "assistant")
            : toMessages(thread.id, pool, o[pool].entryPage(thread.id, { before: n + 1, limit: 1 }).entries.filter((e) => e.n === n))[0];
          if (!message) throw new HttpError(404, n === undefined ? `${d.name()} hasn't written a message here` : "no such message");
          if (message.role !== "assistant") throw new HttpError(400, `only ${d.name()}'s messages are read aloud`);
          // The agent's tone notes, kept apart from the message: Read aloud is the only reader (docs/memory.md, "Tone notes are not memory").
          const notes = o[pool].tones(thread.id, message.n);
          return { text: messageText(message.parts, titlesIn(o, pool), notes), notes };
        });
        source = storedSource(text, notes);
      }
      const allowed = () => !!d.sessions.users(r.cookie)?.has(user.id) && d.keyring.hasUserKey(user.id);
      await readAloud({ models: s().models, ctx: s().models.callContext(user.id, pool, thread.id), pool, threadId: thread.id, source, res: r.res, allowed });
      return undefined;
    }),
    route("GET", `${t}/events`, (r) => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const hosted = s().host.get(user.id, poolOf(r), thread.id);
      const { res } = r;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store",
        "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff",
      });
      res.write("retry: 3000\n\n");
      // Logout and Lock end live streams: the session is checked with every event and every few seconds.
      const allowed = () => !!d.sessions.users(r.cookie)?.has(user.id) && d.keyring.hasUserKey(user.id);
      const stop = hosted.subscribe((id, event) => {
        if (!allowed()) return void res.end();
        res.write(`id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        if (event.type === "reset" && hosted.closed) res.end(); // Lock or shutdown: the stream is over
      }, r.req.headers["last-event-id"] as string | undefined);
      let ticks = 0;
      const check = setInterval(() => {
        if (!allowed()) return void res.end();
        if (++ticks % 10 === 0) res.write(": keep-alive\n\n");
      }, 2_500);
      res.on("close", () => { clearInterval(check); stop(); });
      return undefined;
    }),

  ];
}
