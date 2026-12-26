// Embeddings: the HTTP of one batch of texts turned into vectors, in OpenAI's
// shape (`/v1/embeddings`). Texts stay in memory: nothing here writes a file
// or logs them.

import { answerError, bearer } from "./host.ts";

/** The most texts one request carries. */
export const EMBED_BATCH = 32;

/** Maximum characters of the user's message kept in an embedding query (start + end, matching rerank's judgedMessage). */
export const QUERY_EMBED_CHARS = 2000;
const QUERY_START = 1000;

/**
 * How a query is wrapped for a model trained with retrieval instructions
 * (Qwen3-Embedding, Harrier): the stored texts are embedded plain, the query
 * with the task. Long messages keep their start and end so a question after
 * pasted text still reaches the embedder without overflowing its context.
 */
export function queryText(text: string): string {
  let body = text;
  if (body.length > QUERY_EMBED_CHARS) {
    const gap = "\n…\n";
    body = `${body.slice(0, QUERY_START)}${gap}${body.slice(body.length - (QUERY_EMBED_CHARS - QUERY_START - gap.length))}`;
  }
  return `Instruct: Given a message in a conversation, retrieve the memories it is about\nQuery: ${body}`;
}

export interface EmbedTarget {
  fetch: typeof fetch;
  /** The endpoint's base URL, ending in /v1. */
  baseUrl: string;
  apiKey?: string;
  modelId: string;
  /** For messages: the endpoint's name. */
  name: string;
}

/** Sends texts for embedding; one vector per text comes back, in order. */
export async function embedAt(t: EmbedTarget, texts: string[], opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Float32Array[]> {
  if (!texts.length) return [];
  if (texts.length > EMBED_BATCH) throw new Error(`at most ${EMBED_BATCH} texts per request`);
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 120_000);
  // A text cut inside an emoji ends in half of it, which a server refuses as JSON.
  const res = await t.fetch(`${t.baseUrl}/embeddings`, {
    method: "POST", headers: { ...bearer(t.apiKey), "content-type": "application/json" },
    body: JSON.stringify({ model: t.modelId, input: texts.map((x) => x.toWellFormed()), encoding_format: "float" }),
    signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
  });
  if (!res.ok) throw await answerError(res, t.name);
  const body = (await res.json().catch(() => undefined)) as { data?: { index?: number; embedding?: unknown }[] } | undefined;
  if (!Array.isArray(body?.data) || body.data.length !== texts.length) throw new Error(`${t.name} didn't send ${texts.length} embeddings back`);
  const out: Float32Array[] = new Array(texts.length);
  body.data.forEach((d, i) => {
    const at = typeof d.index === "number" ? d.index : i;
    if (!Array.isArray(d.embedding) || !d.embedding.length || !d.embedding.every((x) => typeof x === "number")) throw new Error(`${t.name} sent an embedding that isn't a list of numbers`);
    out[at] = Float32Array.from(d.embedding as number[]);
  });
  // By count, since `some` skips a hole that a repeated index left.
  if (Array.from(out).some((v) => !v)) throw new Error(`${t.name} sent embeddings out of order`);
  return out;
}
