import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { CloudModelForbidden, NoModel } from "../src/index.ts";
import { RERANK_INSTRUCTION, verdict } from "../src/models/rerank.ts";
import { withModels } from "./helpers.ts";

const servers: ReturnType<typeof createServer>[] = [];
afterAll(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });

/** A completions server that answers one token's alternatives: "yes" likely when the prompt's document holds `about`. */
async function fakeReranker(about: string) {
  const heard: { model: string; prompt: string; max_tokens: number; logprobs: number }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/v1/models") return res.end(JSON.stringify({ object: "list", data: [{ id: "Qwen3-Reranker-0.6B-Q8_0.gguf" }] }));
      if (req.method !== "POST" || req.url !== "/v1/completions") { res.writeHead(404); return res.end("{}"); }
      const asked = JSON.parse(body) as (typeof heard)[number];
      heard.push(asked);
      const yes = asked.prompt.split("<Document>: ")[1]!.includes(about);
      // llama.cpp's shape, with the look-alike tokens it lists beside the two that count.
      const top = [{ token: yes ? "yes" : "no", logprob: Math.log(0.9) }, { token: yes ? "no" : "yes", logprob: Math.log(0.01) }, { token: "No", logprob: Math.log(0.05) }, { token: " yes", logprob: Math.log(0.02) }];
      res.end(JSON.stringify({ choices: [{ text: top[0]!.token, logprobs: { content: [{ token: top[0]!.token, logprob: top[0]!.logprob, top_logprobs: top }] } }] }));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, heard };
}

async function setup() {
  const m = await withModels();
  const add = async (name: string, kind: "cloud" | "local") => {
    const server = await fakeReranker("basil");
    const ep = m.models.addEndpoint(m.ada, { name, kind, baseUrl: server.baseUrl });
    const found = await m.models.discover(m.ada, ep.id);
    return { server, ref: { offeringId: m.models.setCapabilities(m.ada, found[0]!.id, { rerank: true }).id } };
  };
  return { ...m, api: await add("api-rerank", "cloud"), gpu: await add("gpu-rerank", "local") };
}

describe("reranking", () => {
  it("asks the model about each memory with the card's prompt and scores p(yes) over yes and no alone", async () => {
    const s = await setup();
    s.models.setColumnTask(s.ada.id, "general", "rerank", [s.gpu.ref]);
    const out = await s.models.rerank(s.ctx(), "My basil looks sick", ["Ada grows basil on the balcony", "The rent is due on the first", "Something is eating the basil"]);
    expect(out.model).toBe("Qwen3-Reranker-0.6B-Q8_0.gguf");
    expect(out.scores.map((x) => +x.toFixed(3))).toEqual([0.989, 0.011, 0.989]);
    expect(s.gpu.server.heard).toHaveLength(3);
    const asked = s.gpu.server.heard.find((h) => h.prompt.includes("rent"))!;
    expect(asked).toMatchObject({ model: "Qwen3-Reranker-0.6B-Q8_0.gguf", max_tokens: 1, logprobs: 20 });
    expect(asked.prompt).toContain(`<Instruct>: ${RERANK_INSTRUCTION}\n<Query>: My basil looks sick\n<Document>: The rent is due on the first<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n`);
  });

  it("reads either shape a server lists a token's alternatives in, and has no score without yes or no", () => {
    expect(verdict({ choices: [{ logprobs: { top_logprobs: [{ yes: Math.log(0.6), no: Math.log(0.2), Yes: Math.log(0.2) }] } }] })).toBeCloseTo(0.75);
    expect(verdict({ choices: [{ logprobs: { content: [{ top_logprobs: [{ token: "no", logprob: -0.1 }] }] } }] })).toBe(0);
    expect(verdict({ choices: [{ logprobs: { content: [{ top_logprobs: [{ token: "maybe", logprob: -0.1 }] }] } }] })).toBeUndefined();
    expect(verdict({ choices: [{ text: "yes" }] })).toBeUndefined();
  });

  it("is off until a model is listed, and never sends a private or local-only thread's memory to a cloud model", async () => {
    const s = await setup();
    await expect(s.models.rerank(s.ctx(), "basil", ["a note"])).rejects.toThrow(NoModel);
    expect(() => s.models.setColumnTask(s.ada.id, "private", "rerank", [s.api.ref])).toThrow(CloudModelForbidden);
    expect(s.models.rerankModel(s.ctx())).toBeUndefined();
    s.models.setColumnTask(s.ada.id, "general", "rerank", [s.api.ref]);
    // What Status names per pool: the General list's model, and none for Private, which has no local one.
    expect(s.models.rerankModel(s.ctx())).toBe("Qwen3-Reranker-0.6B-Q8_0.gguf");
    expect(s.models.rerankModel(s.ctx({ pool: "private", localOnly: true }))).toBeUndefined();
    for (const ctx of [s.ctx({ pool: "private", localOnly: true }), s.ctx({ localOnly: true })]) {
      await expect(s.models.rerank({ ...ctx, overrides: { rerank: [s.api.ref] } }, "a quiet diagnosis", ["a quiet note"])).rejects.toThrow(CloudModelForbidden);
      await expect(s.models.rerank(ctx, "a quiet diagnosis", ["a quiet note"])).rejects.toThrow();
    }
    expect(s.api.server.heard).toEqual([]);
  });
});
