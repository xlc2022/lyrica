import { expect, vi } from "vitest";
import { Models, Users, type CallContext } from "../src/index.ts";
import { freshKeyring, profile } from "./helpers.ts";
/** An MP4's first box, enough for the router's check. */
export const mp4 = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
export const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAEElEQVR4AQEFAPr/AP////8J+wP9o9FJCgAAAABJRU5ErkJggg==", "base64");
export async function fakeImages() {
  const keyring = await freshKeyring(), users = new Users(keyring);
  const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
  await users.authenticate("ada", "pw");
  const models = new Models(keyring, users);
  const hostFetches = new Map<string, typeof fetch>();
  vi.spyOn(models, "fetchFor").mockImplementation(ep => hostFetches.get(ep.id));
  /** `loras`: the LoRA files its Art and Clip recipes take for one call. `upscalesClips`: Art upscales clips too, as SeedVR2 does. */
  /** `koharu`: it runs Headless Koharu too, a translation pipeline whose reads and letters are kept to be checked. */
  const host = async (name: string, useFor?: "fast" | "quality" | "both", mask?: boolean, references?: number, loras?: string[], upscalesClips = true, koharu = false) => {
    const takes = loras ? { takesLoras: loras } : {};
    const images: { action: string; body: Record<string, unknown> }[] = [];
    const videos: Record<string, unknown>[] = [];
    const upscaled: Record<string, unknown>[] = [];
    let down: string | false = false;
    let output: Buffer = png;
    // The recipe's own LoRAs, which a job applies before the request's and its answer names.
    let own: { file: string; strength: number }[] = [];
    const applied = (body: { loras?: { file: string; strength: number }[] }) => { const l = [...own, ...body.loras ?? []]; return l.length ? { loras: l } : {}; };
    const ep = models.addEndpoint(ada, { name, kind: "local", baseUrl: `https://${name}.example/v1` }, { shared: true });
    // A paired host's persisted endpoint shape; TLS itself is covered by host tests.
    keyring.self().prepare("UPDATE endpoints SET api = 'host', addresses = ?, pin = ? WHERE id = ?").run(JSON.stringify([`${name}.example`]), "fake-pin", ep.id);
    const reads: string[] = [], readsAs: string[] = [], overflowing = new Set<number>(), shrunk = new Set<number>(), letters: { scan: string; language: string; lines: { line: number; to: string }[] }[] = [], scans = new Set<string>();
    const server = { images, videos, upscaled, useFor, reads, readsAs, letters, overflow(line: number) { overflowing.add(line); }, shrink(line: number) { shrunk.add(line); }, forgetScans() { scans.clear(); }, imagesOff(code: string | false = "unavailable") { down = code; }, replyImage(bytes: Buffer) { output = bytes; }, recipeLoras(l: typeof own) { own = l; } };
    hostFetches.set(ep.id, (async (url: string, opts: RequestInit = {}) => {
      const path = new URL(url).pathname;
      if (path === "/host/v1/status") return Response.json({ state: "running" });
      if (path === "/host/v1/models") return Response.json({ models: koharu ? [{ id: "koharu", kind: "translate", server: "koharu", size: 1 }] : [] });
      if (path === "/host/v1/koharu/read") {
        const body = JSON.parse(String(opts.body)) as { image: string; as: string };
        reads.push(body.image);
        readsAs.push(body.as);
        const scan = `0000000${scans.size}-0000-4000-8000-000000000000`;
        scans.add(scan);
        // A picture's lines come back with their crops for the caller to read; a comic's, read.
        if (body.as === "picture") return Response.json({ scan, width: 64, height: 64, lines: [
          { line: 1, box: [2, 3, 20, 10], vertical: false, kind: "text", crop: png.toString("base64") },
          { line: 2, box: [2, 20, 30, 10], vertical: false, kind: "text", crop: png.toString("base64") },
        ] });
        return Response.json({ scan, width: 64, height: 64, lines: [
          { line: 1, box: [2, 3, 20, 40], vertical: true, kind: "text", text: "こんにちは", language: "ja" },
          { line: 2, box: [30, 3, 10, 10], vertical: false, kind: "sfx", text: "ドン", language: "ja" },
        ] });
      }
      if (path === "/host/v1/koharu/letter") {
        const body = JSON.parse(String(opts.body)) as { scan: string; language: string; lines: { line: number; to: string }[] };
        if (!scans.has(body.scan)) return Response.json({ error: { code: "not_found", message: "that scan is gone; read the picture again" } }, { status: 404 });
        letters.push(body);
        // Each line's size and fit as the host lettered it: a line set at fit none runs past its room.
        const lettered = body.lines.map((l: { line: number; size?: number; fit?: string }) => ({ line: l.line, size: l.size ?? 20, fit: l.fit ?? (overflowing.has(l.line) ? "none" : "shrink"), overflows: (l.fit ?? (overflowing.has(l.line) ? "none" : "shrink")) === "none" && l.size === undefined, small: shrunk.has(l.line) }));
        return new Response(output, { headers: { "content-type": "image/png", "koharu-lettered": JSON.stringify(lettered) } });
      }
      if (path === "/host/v1/recipes") return Response.json({ recipes: [
        { id: "art", name: "Art", state: "confirmed", ready: true, useFor: server.useFor, does: ["create", "edit", "upscale", ...upscalesClips ? ["upscale_video"] : []], ...(mask === undefined ? {} : { mask }), ...(references === undefined ? {} : { references }), ...takes },
        { id: "proposal", name: "Proposal", state: "proposed", ready: true, does: ["create"] },
        { id: "clip", name: "Clip", state: "confirmed", ready: true, does: ["video", "animate"], video: { fps: 24, audio: false, maxSeconds: 8, longestSeconds: 8 }, ...takes },
        { id: "moves", name: "Moves", state: "confirmed", ready: true, does: ["motion"], video: { fps: 16, audio: false } },
        { id: "restyle", name: "Restyle", state: "confirmed", ready: true, does: ["edit_video"], video: { fps: 24, audio: true, maxSeconds: 15, longestSeconds: 15 } },
        { id: "long", name: "Long", state: "confirmed", ready: true, does: ["video", "animate", "extend"], video: { fps: 24, audio: true, maxSeconds: 15, longestSeconds: 60 } },
      ] });
      if (down) return Response.json({ error: { code: down, message: "Images unavailable." } }, { status: 503 });
      const action = path.split("/").at(-1)!;
      // A job comes as a form; its files are read into its fields as base64, so a test compares them as strings.
      expect(opts.body).toBeInstanceOf(FormData);
      const body = JSON.parse(String((opts.body as FormData).get("json")));
      for (const name of new Set((opts.body as FormData).keys())) {
        if (name === "json") continue;
        const b64 = await Promise.all((opts.body as FormData).getAll(name).map(async f => Buffer.from(await (f as Blob).arrayBuffer()).toString("base64")));
        body[name] = name === "references" ? b64 : b64[0];
      }
      /** A clip's answer, as the host gives it: a form. */
      const clip = (video: Record<string, unknown>, rest: Record<string, unknown>) => {
        const out = new FormData();
        out.set("json", JSON.stringify({ video, ...rest }));
        out.append("video", new Blob([mp4]), "video");
        out.append("poster", new Blob([png]), "poster");
        return new Response(out);
      };
      if (path === "/host/v1/videos/create") {
        if (!["clip", "moves", "long", "restyle"].includes(body.recipe)) return Response.json({ error: { code: "invalid", message: "That recipe doesn't make videos." } }, { status: 400 });
        expect(Object.keys(body).every(k => ["recipe", "prompt", "image", "drive", "extend", "tail", "source", "width", "height", "aspectRatio", "duration", "steps", "cfg", "seed", "sampler", "scheduler", "shift", "guidance", "negativePrompt", "loras"].includes(k))).toBe(true);
        videos.push(body);
        return clip({ width: 1280, height: 704, frames: 121, fps: 24, duration: 5.04, audio: false, seed: 7 }, { ...applied(body), seconds: 300, sampling: { seconds: 240.5, steps: 20 } });
      }
      if (path === "/host/v1/videos/upscale") {
        expect(Object.keys(body).every(k => ["recipe", "video", "scale", "maxSize", "colorMatch", "seed"].includes(k))).toBe(true);
        upscaled.push(body);
        return clip({ width: 2560, height: 1408, frames: 121, fps: 24, duration: 5.04, audio: true, seed: 7 }, { seconds: 600 });
      }
      if (body.recipe !== "art") return Response.json({ error: { code: "not_found" } }, { status: 404 });
      const allowed = ["recipe", "prompt", "count", "references", "loras", "steps", "cfg", "seed", "sampler", "scheduler", "shift", "guidance", "negativePrompt", ...(action === "create" ? ["width", "height", "aspectRatio"] : action === "edit" ? ["image", "mask", "replace"] : ["image", "scale", "maxSize", "colorMatch"])];
      expect(Object.keys(body).every(k => allowed.includes(k))).toBe(true);
      images.push({ action, body });
      const count = body.count ?? 1;
      const answer = { images: Array.from({ length: count }, () => ({ width: 1, height: 1, seed: 42 })), seconds: 0.1,
        ...(action === "upscale" ? {} : { ...applied(body), sampling: { seconds: 6.25 * count, steps: 8 * count } }),
        // Art's workflow takes no guidance, so a job that sets it hears so.
        ...(body.guidance === undefined ? {} : { unused: ["guidance"] }) };
      const out = new FormData();
      out.set("json", JSON.stringify(answer));
      for (let i = 0; i < count; i++) out.append("images", new Blob([output]), "images");
      return new Response(out);
    }) as typeof fetch);
    const found = await models.discover(ada, ep.id), offerings = found.filter(o => o.recipe);
    // Art, Clip, Long, Moves and Restyle: a proposal never resolves.
    const pipeline = found.find(o => o.translates);
    expect(!!pipeline).toBe(koharu);
    expect(offerings.map(o => o.recipe)).toEqual(["Art", "Clip", "Long", "Moves", "Restyle"]);
    expect(offerings[1]).toMatchObject({ video: true, animate: true, longestSeconds: 8 });
    expect(offerings[1]).not.toHaveProperty("sound");
    expect(offerings[1]).not.toHaveProperty("extend");
    expect(offerings[2]).toMatchObject({ video: true, extend: true, longestSeconds: 60, sound: true });
    expect(offerings[3]).toMatchObject({ motion: true });
    expect(offerings[3]).not.toHaveProperty("video");
    expect(offerings[4]).toMatchObject({ videoEdit: true, sound: true, longestSeconds: 15 });
    expect(offerings[4]).not.toHaveProperty("video");
    const ref = { offeringId: offerings[0]!.id }, clip = { offeringId: offerings[1]!.id }, long = { offeringId: offerings[2]!.id }, moves = { offeringId: offerings[3]!.id }, restyle = { offeringId: offerings[4]!.id };
    models.reportUp(ada.id, ep.id);
    return { server, ep, ref, clip, moves, long, restyle, ...(pipeline ? { koharu: { offeringId: pipeline.id } } : {}) };
  };
  const workstation = await host("workstation"), spare = await host("3090");
  const cloud = models.addEndpoint(ada, { name: "openai", kind: "cloud", baseUrl: "https://images.example/v1", apiKey: "fake-key" });
  const ref = { offeringId: models.addModel(ada, cloud.id, { modelId: "gpt-image-1", image: true, edit: true }).id };
  models.reportUp(ada.id, cloud.id);
  const heard: { path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, opts: RequestInit) => {
    expect(opts.headers).toMatchObject({ authorization: "Bearer fake-key" });
    heard.push({ path: new URL(url).pathname, body: opts.body instanceof FormData ? opts.body : JSON.parse(String(opts.body)) });
    const body = heard.at(-1)!.body;
    const count = body instanceof FormData ? Number(body.get("n") ?? 1) : (body as { n?: number }).n ?? 1;
    return Response.json({ data: Array.from({ length: count }, () => ({ b64_json: png.toString("base64") })) });
  }));
  for (const task of ["image.create", "image.edit", "image.upscale"] as const) models.setColumnTask(ada.id, "private", task, [workstation.ref, spare.ref]);
  for (const task of ["image.create", "image.edit"] as const) models.setColumnTask(ada.id, "general", task, [ref]);
  const ctx = (opts: Partial<CallContext> = {}): CallContext => ({ userId: ada.id, pool: "general", localOnly: false, ...opts });
  return { keyring, users, models, ada, workstation, spare, ref, heard, ctx, host };
}
