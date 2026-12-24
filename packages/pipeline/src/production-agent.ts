import { createHash } from "node:crypto";
import { AccountedProductionError, prepareProductionAgent, type AgentCall, type AgentResult } from "@ys/agents";
import { productionRoute, usd } from "@ys/core";
import { assertPaidConsent, ProductionSpending, type CostLedger, type SpendScope } from "@ys/media-gateway";
import { getJson, putJson, type AssetStore } from "@ys/storage";

let localTurn: Promise<unknown> = Promise.resolve();

export async function runProductionAgent<T>(
  store: AssetStore, ledger: CostLedger, scope: SpendScope, call: AgentCall<T>,
  sceneId?: string, signal?: AbortSignal,
): Promise<AgentResult<T>> {
  const capability = call.images?.length ? "visual_qc" : "llm";
  const route = productionRoute(scope.profile, scope.stage, capability, sceneId);
  if (!route) throw new Error(`No configured model for ${scope.stage}/${capability}.`);
  if (route.mode === "paid") assertPaidConsent(scope.profile);
  signal?.throwIfAborted();
  const prepared = await prepareProductionAgent(call, route, signal);
  const requestHash = createHash("sha256").update(JSON.stringify([
    scope.episodeId, scope.stage, sceneId, prepared.fingerprint,
  ])).digest("hex");
  const key = `episodes/${scope.episodeId}/agent-results/${requestHash}.json`;

  const execute = async () => {
    const existing = await getJson<{ data: unknown }>(store, key);
    if (existing) return { data: call.schema.parse(existing.data), name: call.name, model: route.model, costUsd: 0, durationMs: 0 };
    signal?.throwIfAborted();
    const spending = new ProductionSpending(store);
    if (route.mode === "paid") await spending.reserve(scope, requestHash, route.model, prepared.estimateMicros);
    try {
      const response = await prepared.execute();
      const actualMicros = usd(response.costUsd);
      await putJson(store, key, { ...response, route, stage: scope.stage, sceneId, fingerprint: prepared.fingerprint });
      await ledger.record({
        at: new Date().toISOString(), episodeId: scope.episodeId, stage: scope.stage, refId: sceneId ?? call.name,
        capability: "llm", providerId: route.model, estimateMicros: prepared.estimateMicros, actualMicros,
        inputTokens: response.inputTokens, outputTokens: response.outputTokens, durationMs: response.durationMs,
        cacheHit: false, requestHash,
      });
      if (route.mode === "paid") await spending.finish(scope, requestHash, "settled", actualMicros, response.jobId);
      return response;
    } catch (error) {
      if (route.mode === "local") throw error;
      if (error instanceof AccountedProductionError) {
        const actualMicros = usd(error.costUsd);
        await spending.finish(scope, requestHash, "settled", actualMicros, error.jobId);
        await ledger.record({
          at: new Date().toISOString(), episodeId: scope.episodeId, stage: scope.stage, refId: sceneId ?? call.name,
          capability: "llm", providerId: route.model, estimateMicros: prepared.estimateMicros, actualMicros,
          inputTokens: error.inputTokens, outputTokens: error.outputTokens, cacheHit: false, requestHash, error: error.message,
        });
        throw error;
      }
      await spending.finish(scope, requestHash, "uncertain");
      throw new Error(`Paid agent job ${requestHash} needs billing reconciliation.`);
    }
  };

  if (route.mode === "paid") return execute();
  const result = localTurn.then(execute);
  localTurn = result.catch(() => undefined);
  return result;
}
