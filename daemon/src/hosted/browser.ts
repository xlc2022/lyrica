import { randomUUID } from "node:crypto";
import type { BrowserView } from "@lyrica/core";
import type { BrowserInput, BrowserRequest, BrowserFrame } from "../api.ts";
import { HttpError } from "../http.ts";
import type { PermissionQueue } from "./permissions.ts";

const keys = new Set(["Enter", "Backspace", "Delete", "Tab", "Shift+Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Control+a"]);
const coordinate = (n: number) => Number.isFinite(n) && Math.abs(n) <= 16384;

function valid(e: BrowserInput): boolean {
  if (!e || typeof e !== "object") return false;
  switch (e.kind) {
    case "text": return typeof e.text === "string" && e.text.length <= 4096;
    case "key": return keys.has(e.key);
    case "form": return Number.isSafeInteger(e.id) && typeof e.allow === "boolean";
    case "wheel": return coordinate(e.x) && coordinate(e.y) && coordinate(e.dx) && coordinate(e.dy);
    case "move": case "down": case "up": case "click": return coordinate(e.x) && coordinate(e.y);
    default: return false;
  }
}

interface Offer {
  id: string;
  queue: PermissionQueue;
  view: BrowserView;
  viewer?: string;
  last: number;
  busy?: boolean;
  ready?: boolean;
}

/** One live, non-held request per hosted thread. No frames, viewer tokens or input on SSE. */
export class BrowserHandover {
  private current?: Offer;

  waiting(id: string): boolean { return this.current?.id === id; }

  async offer(queue: PermissionQueue, toolCallId: string, origin: string, view: BrowserView, signal: AbortSignal): Promise<boolean> {
    if (this.current || signal.aborted) return false;
    const id = randomUUID();
    this.current = { id, view, queue, last: 0 };
    const cancel = () => queue.answer(id, false);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return (await queue.ask(toolCallId, "browse", {}, { requestId: id, browserSite: origin })).allowed;
    } finally {
      signal.removeEventListener("abort", cancel);
      this.current = undefined;
    }
  }

  async exchange(id: string, body: BrowserRequest): Promise<BrowserFrame | { ok: true }> {
    const o = this.current;
    if (!o || o.id !== id) throw new HttpError(404, "This browser request has ended.");
    if (!body || typeof body.viewer !== "string" || !/^[a-f0-9]{32}$/.test(body.viewer)) throw new HttpError(400, "Invalid viewer.");
    if (o.busy || (o.viewer && o.viewer !== body.viewer && Date.now() - o.last < 15_000))
      throw new HttpError(409, "The browser is open in another view. Close it there and retry in 15 seconds.");
    if (body.action === "resume") {
      if (o.viewer !== body.viewer || !o.ready || !o.queue.answer(id, true)) throw new HttpError(409, "Open the browser and finish any form first.");
      return { ok: true };
    }
    if (body.action !== "view" || !Array.isArray(body.events) || body.events.length > 32 || !body.events.every(valid))
      throw new HttpError(400, "Invalid browser input.");
    const size = body.size;
    if (size !== undefined && (!size || !Number.isInteger(size.width) || !Number.isInteger(size.height)
      || size.width < 320 || size.width > 900 || size.height < 240 || size.height > 1200))
      throw new HttpError(400, "Invalid browser size.");
    if (body.events.length && (o.viewer !== body.viewer || !o.ready && body.events.some((e) => e.kind !== "form")))
      throw new HttpError(409, "Wait for the browser or confirm the form first.");
    if (o.viewer !== body.viewer) o.ready = false;
    o.viewer = body.viewer;
    o.busy = true;
    try {
      const frame = await o.view(body.events, size && { width: size.width, height: size.height });
      if (this.current !== o) throw new Error();
      o.ready = !!frame.image && !frame.post;
      return frame;
    } catch {
      o.queue.answer(id, false);
      throw new HttpError(409, "The shared browser closed.");
    } finally {
      o.busy = false;
      o.last = Date.now();
    }
  }
}
