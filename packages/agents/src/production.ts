import { createHash } from "node:crypto";
import { loopbackServiceUrl, type ProductionRoute } from "@ys/core";
import { z } from "zod";
import { toOutputSchema, type AgentCall, type AgentResult } from "./runner.ts";

const Rates = z.record(z.string(), z.object({
  inputUsdPerMillion: z.number().positive(),
  outputUsdPerMillion: z.number().positive(),
  maxInputTokens: z.number().int().min(256).max(200_000),
  maxOutputTokens: z.number().int().min(256).max(64_000),
  vision: z.boolean(),
}).strict());

export type ProductionAgentResult<T> = AgentResult<T> & { inputTokens: number; outputTokens: number; jobId?: string };
export class AccountedProductionError extends Error {
  constructor(readonly jobId: string, readonly inputTokens: number, readonly outputTokens: number, readonly costUsd: number) {
    super("The paid provider responded, but its output was incomplete or failed validation.");
  }
}

export interface PreparedAgent<T> {
  fingerprint: string;
  estimateMicros: number;
  execute(): Promise<ProductionAgentResult<T>>;
}

const ollamaChat = z.object({
  message: z.object({ content: z.string() }),
  prompt_eval_count: z.number().int().nonnegative().optional(),
  eval_count: z.number().int().nonnegative().optional(),
  done: z.literal(true),
  done_reason: z.string().optional(),
});

const claudeResponse = z.object({
  id: z.string(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  stop_reason: z.string().nullable(),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() }),
});

export async function prepareProductionAgent<T>(
  call: AgentCall<T>, route: ProductionRoute, cancellation?: AbortSignal,
  env: Readonly<Record<string, string | undefined>> = process.env, fetcher = fetch,
): Promise<PreparedAgent<T>> {
  const images = (call.images ?? []).map((image) => ({ mime: image.mimeType, data: Buffer.from(image.data).toString("base64") }));
  if (images.some(({ mime }) => !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime))) {
    throw new Error("Visual QC requires a supported raster image.");
  }
  const signal = AbortSignal.any([AbortSignal.timeout(600_000), ...(cancellation ? [cancellation] : [])]);
  const schema = toOutputSchema(call.schema);
  const fingerprint = (revision: string, options: unknown) => createHash("sha256")
    .update(JSON.stringify([route, revision, options, call.name, call.system, call.prompt, schema, images])).digest("hex");
  const json = async (url: string, body?: unknown, headers: Record<string, string> = {}): Promise<unknown> => {
    const response = await fetcher(url, {
      method: body === undefined ? "GET" : "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      if (route.mode === "local") {
        const raw = await response.text().catch(() => "");
        let detail = raw;
        try { detail = String(JSON.parse(raw).error ?? raw); } catch { /* Retain plain-text server errors. */ }
        const endpoint = new URL(url).pathname;
        throw new Error(`Ollama ${route.model} ${endpoint} returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 1000)}` : "."}`);
      }
      throw new Error(`AI service returned HTTP ${response.status}.`);
    }
    return response.json();
  };
  const result = (raw: string, inputTokens: number, outputTokens: number, startedAt: number, costUsd = 0, jobId?: string): ProductionAgentResult<T> => {
    try {
      return {
        data: call.schema.parse(JSON.parse(raw)), name: call.name, model: route.model, costUsd,
        durationMs: Date.now() - startedAt, inputTokens, outputTokens, jobId,
      };
    } catch {
      throw new Error(`The response from ${route.model} failed the ${call.name} output schema.`);
    }
  };

  if (route.mode === "local") {
    if (!route.model.startsWith("ollama:") || /(?:[-:/])cloud(?:[-:/]|$)/i.test(route.model)) {
      throw new Error("Local structured generation requires an installed, non-cloud Ollama model.");
    }
    const base = loopbackServiceUrl(env.YS_OLLAMA_URL ?? "http://127.0.0.1:11434");
    const model = route.model.slice("ollama:".length);
    const tags = z.object({ models: z.array(z.object({
      name: z.string(), digest: z.string().min(1), remote_host: z.string().optional(), remote_model: z.string().optional(),
    })) }).parse(await json(`${base}/api/tags`));
    const installed = tags.models.find(({ name }) => name === model);
    if (!installed || installed.remote_host || installed.remote_model) throw new Error(`Install the local Ollama model ${model} before running this stage.`);
    const details = z.object({ capabilities: z.array(z.string()), remote_host: z.string().optional(), remote_model: z.string().optional() })
      .parse(await json(`${base}/api/show`, { model }));
    if (details.remote_host || details.remote_model || !details.capabilities.includes("completion") ||
        (images.length > 0 && !details.capabilities.includes("vision"))) {
      throw new Error(`Ollama model ${model} lacks the requested local capability.`);
    }
    const compact = ["style-picker", "book-passage", "book-synthesis"].includes(call.name);
    const defaultContext = compact ? 8192 : 16384;
    const configuredContext = !env.YS_OLLAMA_CONTEXT_LENGTH?.trim() ? defaultContext
      : Number(env.YS_OLLAMA_CONTEXT_LENGTH);
    if (!Number.isInteger(configuredContext) || configuredContext < 4096 || configuredContext > 131072) {
      throw new Error("YS_OLLAMA_CONTEXT_LENGTH must be an integer from 4096 to 131072.");
    }
    const contextLength = compact ? Math.min(configuredContext, defaultContext) : configuredContext;
    const options = { temperature: 0, num_ctx: contextLength, num_predict: Math.min(compact ? 1024 : 8192, Math.floor(contextLength / 2)) };
    const think = compact && details.capabilities.includes("thinking") ? false : undefined;
    return {
      fingerprint: fingerprint(installed.digest, { options, think }), estimateMicros: 0,
      async execute() {
        const at = Date.now();
        const raw = ollamaChat.parse(await json(`${base}/api/chat`, {
          model, format: schema, stream: false, options, think,
          messages: [
            { role: "system", content: call.system },
            { role: "user", content: call.prompt, ...(images.length ? { images: images.map(({ data }) => data) } : {}) },
          ],
        }));
        if (raw.done_reason === "length") throw new Error(`Ollama ${model} reached the output limit (${options.num_predict} tokens). Increase YS_OLLAMA_CONTEXT_LENGTH if memory permits.`);
        return result(raw.message.content, raw.prompt_eval_count ?? 0, raw.eval_count ?? 0, at);
      },
    };
  }

  if (!route.model.startsWith("anthropic:") || !env.ANTHROPIC_API_KEY) {
    throw new Error("Paid structured generation requires a configured Anthropic Messages model and API key.");
  }
  const model = route.model.slice("anthropic:".length);
  const rates = Rates.parse(JSON.parse(env.YS_ANTHROPIC_PRODUCTION_RATES ?? "{}"));
  const rate = Object.hasOwn(rates, model) ? rates[model] : undefined;
  if (!rate || (images.length && !rate.vision)) throw new Error(`No applicable production price and capability settings for ${model}.`);
  const headers = { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" };
  const content = [
    ...images.map(({ mime, data }) => ({ type: "image", source: { type: "base64", media_type: mime, data } })),
    { type: "text", text: `${call.prompt}\n\nReturn only valid JSON matching this schema:\n${JSON.stringify(schema)}` },
  ];
  const payload = { model, system: call.system, messages: [{ role: "user", content }] };
  return {
    fingerprint: fingerprint(model, rate),
    estimateMicros: Math.ceil(rate.maxInputTokens * rate.inputUsdPerMillion + rate.maxOutputTokens * rate.outputUsdPerMillion),
    async execute() {
      const at = Date.now();
      const { input_tokens } = z.object({ input_tokens: z.number().int().nonnegative() })
        .parse(await json("https://api.anthropic.com/v1/messages/count_tokens", payload, headers));
      if (input_tokens > rate.maxInputTokens) throw new Error("Agent input exceeds the configured token bound.");
      const raw = claudeResponse.parse(await json("https://api.anthropic.com/v1/messages", {
        ...payload, max_tokens: rate.maxOutputTokens,
      }, headers));
      const { input_tokens: input, output_tokens: output } = raw.usage;
      const costUsd = (input * rate.inputUsdPerMillion + output * rate.outputUsdPerMillion) / 1_000_000;
      try {
        if (raw.stop_reason !== "end_turn") throw new Error("Incomplete paid response.");
        return result(raw.content.filter(({ type }) => type === "text").map(({ text }) => text).join(""), input, output, at, costUsd, raw.id);
      } catch {
        throw new AccountedProductionError(raw.id, input, output, costUsd);
      }
    },
  };
}
