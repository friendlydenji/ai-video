import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { prepareProductionAgent } from "../src/production.ts";

const call = { name: "knowledge", model: "legacy", system: "Only use the supplied evidence.",
  prompt: "An editor checked the source.", schema: z.object({ evidence: z.string() }) };

describe("structured production adapters", () => {
  it("sends source bytes only to the selected installed loopback model", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ models: [{ name: "qwen3:8b", digest: "installed-revision" }] }))
      .mockResolvedValueOnce(Response.json({ capabilities: ["completion"] }))
      .mockResolvedValueOnce(Response.json({ done: true, message: { content: '{"evidence":"checked"}' }, prompt_eval_count: 15, eval_count: 7 }));
    const prepared = await prepareProductionAgent(call, { mode: "local", model: "ollama:qwen3:8b" }, undefined, {}, request);
    expect(prepared.estimateMicros).toBe(0);
    expect(await prepared.execute()).toMatchObject({ data: { evidence: "checked" }, inputTokens: 15, outputTokens: 7, costUsd: 0 });
    expect(request.mock.calls.map(([url]) => url)).toEqual(["http://127.0.0.1:11434/api/tags", "http://127.0.0.1:11434/api/show", "http://127.0.0.1:11434/api/chat"]);
    expect(request.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);
    await expect(prepareProductionAgent(call, { mode: "local", model: "ollama:qwen3:8b" }, undefined, { YS_OLLAMA_URL: "https://external.example" }, request)).rejects.toThrow("loopback");
  });

  it("verifies paid input size before generation and settles actual token usage", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ input_tokens: 200 }))
      .mockResolvedValueOnce(Response.json({ id: "msg", stop_reason: "end_turn", content: [{ type: "text", text: '{"evidence":"checked"}' }],
        usage: { input_tokens: 200, output_tokens: 20 } }));
    const prepared = await prepareProductionAgent(call, { mode: "paid", model: "anthropic:configured" }, undefined, {
      ANTHROPIC_API_KEY: "fixture",
      YS_ANTHROPIC_PRODUCTION_RATES: '{"configured":{"inputUsdPerMillion":2,"outputUsdPerMillion":10,"maxInputTokens":1000,"maxOutputTokens":500,"vision":true}}',
    }, request);
    expect(prepared.estimateMicros).toBe(7000);
    expect(await prepared.execute()).toMatchObject({ jobId: "msg", costUsd: 0.0006 });
    expect(request.mock.calls[0]?.[0]).toBe("https://api.anthropic.com/v1/messages/count_tokens");
    expect(request.mock.calls[1]?.[0]).toBe("https://api.anthropic.com/v1/messages");
  });
});
