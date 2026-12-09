// Principles 2 and 3: Console keys belong to Anthropic's API only. Pi handles Messages and tools.
import type { DiscoveredModel } from "./http.ts";

export const CLAUDE_CONSOLE_URL = "https://api.anthropic.com/v1";
const VERSION = "2026-10-21";

export function checkClaudeConsoleKey(value: unknown): string {
  const key = typeof value === "string" ? value.trim() : "";
  if (!key || /[^!-~]/.test(key) || key.startsWith("sk-ant-oat")) {
    throw new Error("Enter a workspace API key from Claude Console, not a Claude plan sign-in token.");
  }
  return key;
}

/** The stored key as this release may send: a key saved by anything else (a settings import, an older write) fails closed. */
function usable(key: string | undefined): string {
  if (!key) throw new Error("Set a workspace API key for this endpoint in Models.");
  return checkClaudeConsoleKey(key);
}

function refusal(status: number): string {
  switch (status) {
    case 401: return "Claude Console rejected the API key. Replace it with a valid workspace API key in Models.";
    case 402: return "Claude Console refused billing. Check payment and credits in Claude Console.";
    case 403: return "This API key lacks access. Check its workspace and model permissions in Claude Console.";
    case 404: return "Claude Console could not find the requested resource. Read its models again and check model access in Claude Console.";
    case 429: return "Claude Console rate limit reached. Check the workspace's limits or try again later.";
    default: return `Claude Console answered ${status}. Check the workspace in Claude Console or try again later.`;
  }
}

/** Never follow a redirect or take credentials from Pi, a URL, or the environment. */
async function send(path: "/models" | "/messages", key: string | undefined, init: RequestInit, query = ""): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.delete("authorization");
  headers.set("x-api-key", usable(key));
  headers.set("anthropic-version", VERSION);
  headers.set("content-type", "application/json");
  const response = await fetch(`${CLAUDE_CONSOLE_URL}${path}${query}`, { ...init, headers, redirect: "manual" });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error("Claude Console redirected the request. Lyrica did not forward the API key.");
  }
  return response;
}

/** A refusal that says what to do, with the response's own retry guidance kept for Pi. */
function refused(status: number, headers: Headers, body: unknown): Response {
  const code = (body as { error?: { code?: unknown; details?: { error_code?: unknown } } })?.error;
  const spend = code?.details?.error_code === "enforced_spend_limit_reached" || code?.code === "enforced_spend_limit_reached";
  const message = spend
    ? "This workspace reached its monthly spend limit in Claude Console. API use resumes on the first of next month unless a higher limit is set."
    : refusal(status);
  const kept = ["retry-after", "retry-after-ms", "x-should-retry"].flatMap((name) => (headers.get(name) ? [[name, headers.get(name)!]] : []));
  return Response.json({ type: "error", error: { message } }, { status, headers: kept.length ? Object.fromEntries(kept) : undefined });
}

/** A fetch for Pi's Anthropic SDK. The real key is added only at this boundary. */
export function claudeMessagesFetch(key: () => string | undefined): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href !== `${CLAUDE_CONSOLE_URL}/messages` && url.href !== `${CLAUDE_CONSOLE_URL}/messages?beta=true`) {
      throw new Error("A Claude Console key can only be sent to Anthropic's Messages API.");
    }
    const response = await send("/messages", key(), init ?? {}, url.search);
    if (![401, 402, 403, 404, 429].includes(response.status)) return response;
    // Anthropic's own guidance on whether and when to try again travels with the refusal, so Pi does not retry a spend limit.
    const body = await response.json().catch(() => null);
    return refused(response.status, response.headers, body);
  };
}

type Support = { supported?: boolean };
interface ModelInfo {
  id?: unknown;
  lifecycle?: string;
  retires_at?: string | null;
  max_input_tokens?: number | null;
  max_tokens?: number | null;
  capabilities?: {
    image_input?: Support;
    effort?: Partial<Record<"low" | "medium" | "high", Support>>;
    thinking?: Support & { types?: { adaptive?: Support; enabled?: Support; disabled?: Support } };
  } | null;
}

interface ModelPage { data: ModelInfo[]; has_more?: boolean; last_id?: string }

async function modelPage(key: string | undefined, signal: AbortSignal, after?: string): Promise<ModelPage> {
  const query = new URLSearchParams({ limit: "1000" });
  if (after) query.set("after_id", after);
  let response: Response;
  try {
    response = await send("/models", key, { signal }, `?${query}`);
  } catch (err) {
    if (err instanceof TypeError || signal.aborted) throw new Error("Could not reach Claude Console to read its models. Check the server's network and try again.");
    throw err;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(refusal(response.status));
  }
  const body = (await response.json().catch(() => null)) as ModelPage | null;
  if (!Array.isArray(body?.data)) throw new Error("Claude Console did not return a model list. Try reading its models again.");
  return body;
}

export async function probeClaudeConsole(key: string | undefined, timeoutMs = 5000): Promise<"up"> {
  await modelPage(key, AbortSignal.timeout(timeoutMs));
  return "up";
}

export async function discoverClaudeConsole(key: string | undefined, timeoutMs = 10_000): Promise<DiscoveredModel[]> {
  const signal = AbortSignal.timeout(timeoutMs);
  const models: DiscoveredModel[] = [];
  const cursors = new Set<string>();
  let after: string | undefined;
  const positive = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;
  for (;;) {
    const page = await modelPage(key, signal, after);
    for (const m of page.data) {
      if (typeof m?.id !== "string" || !m.id || m.lifecycle === "retired") continue;
      const thinking = m.capabilities?.thinking;
      const adaptive = thinking?.types?.adaptive?.supported === true;
      const levels = (["low", "medium", "high"] as const).filter((level) => m.capabilities?.effort?.[level]?.supported === true);
      const reasoning = adaptive ? levels : thinking?.types?.enabled?.supported === true ? ["low", "medium", "high"] as const : [];
      models.push({ modelId: m.id, tools: true, vision: m.capabilities?.image_input?.supported === true,
        contextWindow: positive(m.max_input_tokens), maxOutput: positive(m.max_tokens),
        ...(reasoning.length ? { reasoning: [...reasoning] } : {}),
        ...(adaptive ? { anthropicAdaptive: true } : {}), ...(thinking?.types?.disabled?.supported === false ? { alwaysThinks: true } : {}),
        ...(typeof m.retires_at === "string" && Number.isFinite(Date.parse(m.retires_at)) ? { retiresAt: m.retires_at } : {}),
      });
    }
    if (!page.has_more) return models;
    if (typeof page.last_id !== "string" || !page.last_id || cursors.has(page.last_id)) throw new Error("Claude Console returned an incomplete model list. Try reading its models again.");
    after = page.last_id;
    cursors.add(after);
  }
}
