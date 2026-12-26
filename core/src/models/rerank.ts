// Reranking: a small judge model says, for a message and one stored memory, whether the memory is about the
// message. It is Qwen3-Reranker's way (its model card): a fixed prompt whose next token is "yes" or "no", sent to
// OpenAI's `/v1/completions` for one token with its alternatives, and the score is p(yes) / (p(yes) + p(no)).
// Texts stay in memory: nothing here writes a file or logs them.

import { answerError, bearer } from "./host.ts";
import type { EmbedTarget } from "./embed.ts";

/** The most memories one call judges. */
export const RERANK_BATCH = 16;
/** What reaches the judge of the message and of each memory, in characters: the lengths the bar was measured at (docs/briefs/recall-rerank.md). */
export const RERANK_CHARS = { message: 2000, memory: 1500 } as const;
/** The task the judge is given; the model card's own is for web search, and scores nearly everything in one person's memory as a match. */
export const RERANK_INSTRUCTION = "Given a message in a conversation, judge whether the stored memory is about the same specific subject, so that recalling it would help answer the message";

/** Of a longer message, how much of its start the judge reads; the rest of RERANK_CHARS.message is its end. */
const MESSAGE_START = 1000;

/**
 * The message as the judge reads it: whole up to RERANK_CHARS.message, else its start and its end, so a request after
 * a long pasted text still reaches the judge.
 */
export function judgedMessage(message: string): string {
  const max = RERANK_CHARS.message;
  if (message.length <= max) return message;
  const gap = "\n…\n";
  return `${message.slice(0, MESSAGE_START)}${gap}${message.slice(message.length - (max - MESSAGE_START - gap.length))}`;
}

/** The model card's prompt, whose next token is the verdict. */
export const rerankPrompt = (query: string, document: string): string =>
  '<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n'
  + `<Instruct>: ${RERANK_INSTRUCTION}\n<Query>: ${judgedMessage(query)}\n<Document>: ${document.slice(0, RERANK_CHARS.memory)}`
  + "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n";

/**
 * The first token's alternatives as [token, log probability] pairs, from either shape a server answers in: OpenAI's
 * completions (`logprobs.top_logprobs[0]`, token to number) or chat-style (`logprobs.content[0].top_logprobs`, a list).
 */
function alternatives(body: unknown): [string, number][] {
  const lp = (body as { choices?: { logprobs?: { top_logprobs?: unknown; content?: unknown } }[] } | undefined)?.choices?.[0]?.logprobs;
  const old = Array.isArray(lp?.top_logprobs) ? lp.top_logprobs[0] : undefined;
  if (old && typeof old === "object") return Object.entries(old as Record<string, unknown>).filter((e): e is [string, number] => typeof e[1] === "number");
  const first = Array.isArray(lp?.content) ? (lp.content[0] as { top_logprobs?: unknown } | undefined)?.top_logprobs : undefined;
  if (!Array.isArray(first)) return [];
  return first.flatMap((t: { token?: unknown; logprob?: unknown }) => (typeof t?.token === "string" && typeof t.logprob === "number" ? [[t.token, t.logprob] as [string, number]] : []));
}

/**
 * Minimum combined probability mass on "yes" and "no" for a verdict to count: catches a non-reranker or garbled
 * response where "yes" sits deep in top_logprobs (e.g. 1e-7) with no "no", which would otherwise divide out to 1.0.
 */
const MIN_VERDICT_MASS = 0.01;

/**
 * p(yes) / (p(yes) + p(no)) among a token's alternatives; undefined when neither is among them or together they hold
 * under MIN_VERDICT_MASS of the probability mass. Only the card's own two tokens count, "yes" and "no" as written:
 * the bar was measured on them, and "No" or " yes" would move every score.
 */
export function verdict(body: unknown): number | undefined {
  let yes = 0, no = 0;
  for (const [token, logprob] of alternatives(body)) {
    if (token === "yes") yes = Math.exp(logprob);
    else if (token === "no") no = Math.exp(logprob);
  }
  return yes + no >= MIN_VERDICT_MASS ? yes / (yes + no) : undefined;
}

/**
 * Scores each document against the query, 0 to 1, in order, in one request: OpenAI's `/v1/completions` takes a list of
 * prompts and answers with one choice for each, `index` naming its prompt (llama.cpp's server, which model hosts run,
 * does so since its OpenAI-compatible completions began; vLLM and SGLang do too). The server spreads the prompts over its
 * slots. Throws when the model can't be reached or doesn't answer a verdict for every document.
 */
export async function rerankAt(t: EmbedTarget, query: string, documents: string[], opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<number[]> {
  if (documents.length > RERANK_BATCH) throw new Error(`at most ${RERANK_BATCH} texts per call`);
  if (!documents.length) return [];
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
  const res = await t.fetch(`${t.baseUrl}/completions`, {
    method: "POST", headers: { ...bearer(t.apiKey), "content-type": "application/json" },
    body: JSON.stringify({ model: t.modelId, prompt: documents.map((d) => rerankPrompt(query, d).toWellFormed()), max_tokens: 1, temperature: 0, logprobs: 20 }),
    signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
  });
  if (!res.ok) throw await answerError(res, t.name);
  const choices = ((await res.json().catch(() => undefined)) as { choices?: unknown } | undefined)?.choices;
  if (!Array.isArray(choices) || choices.length !== documents.length) throw new Error(`${t.name} didn't answer one verdict for each memory`);
  const out: number[] = new Array(documents.length);
  choices.forEach((choice: { index?: unknown }, i) => {
    const at = typeof choice?.index === "number" ? choice.index : i;
    const score = verdict({ choices: [choice] });
    if (score === undefined || !Number.isInteger(at) || at < 0 || at >= documents.length || out[at] !== undefined) throw new Error(`${t.name} didn't answer yes or no`);
    out[at] = score;
  });
  return out;
}
