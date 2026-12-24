import { createReadStream } from "node:fs";
import { copyFile, mkdir, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { ProductionId } from "@ys/core";
import { ProductionSpending, type CostLedger } from "@ys/media-gateway";
import { getJson, putJson, type AssetStore } from "@ys/storage";
import { EpisodeRepo } from "./actions.ts";
import { loadResearch, researchView } from "./research.ts";
import type { EpisodeState } from "./state.ts";

export const deliveryFiles = ["video.mp4", "captions.srt", "thumbnail.jpg", "metadata.json", "credits.json", "costs.json"] as const;

export function approveProductionDelivery(state: EpisodeState): void {
  const render = state.render;
  if (!state.input.production || !state.done.render || !render?.exportId ||
      render.audit?.status !== "complete" || render.audit.exportId !== render.exportId) {
    throw new Error("Complete technical QC on the current render before approving delivery.");
  }
  if (!state.done.review && state.input.qa !== false) {
    throw new Error("Run the advisory visual review before approving delivery.");
  }
  state.productionDeliveryApproval = render.exportId;
}

export async function writeProductionDelivery(store: AssetStore, ledger: CostLedger, workDir: string, id: string): Promise<string> {
  const state = await new EpisodeRepo(store).load(ProductionId.parse(id));
  const { render, timeline, package: metadata } = state;
  if (!state.input.production || !state.done.render || !state.done.package || !render?.exportId || !timeline ||
      state.productionDeliveryApproval !== render.exportId || render.audit?.status !== "complete") {
    throw new Error("Approve the current render and finish packaging before exporting delivery files.");
  }
  const sourceDir = resolve(workDir, id);
  const output = join(sourceDir, "delivery", ProductionId.parse(render.exportId));
  const video = join(sourceDir, `${id}.mp4`);
  const captions = join(sourceDir, `${id}.srt`);
  const thumb = join(sourceDir, `${id}.jpg`);
  if (resolve(render.path) !== video || !render.thumbnail || resolve(render.thumbnail) !== thumb) {
    throw new Error("The approved video or thumbnail does not match the production workspace.");
  }
  await mkdir(output, { recursive: true });
  await Promise.all([copyFile(video, join(output, "video.mp4")), copyFile(captions, join(output, "captions.srt")), copyFile(thumb, join(output, "thumbnail.jpg"))]);
  const evidence = await loadResearch(store, id);
  const credits = evidence.sources.filter((source) => researchView(evidence, state).claims.some((claim) =>
    claim.links.some(({ sourceId }) => sourceId === source.id),
  )).map(({ title, url, locator, provenance }) => ({ title, url, locator, provenance }));
  const episodeId = state.input.parentProductionEpisodeId ?? id;
  const spend = (await new ProductionSpending(store).list(state.input.production.channelId)).filter((job) => job.episodeId === episodeId);
  const costs = (await ledger.list(id)).map(({ providerId, stage, estimateMicros, actualMicros, inputTokens, outputTokens, cacheHit }) =>
    ({ providerId, stage, estimateMicros, actualMicros, inputTokens, outputTokens, cacheHit }));
  const description = {
    title: metadata?.title ?? state.story?.title ?? state.input.topic, description: metadata?.description ?? "",
    tags: metadata?.tags ?? [], language: state.input.lang, durationSec: timeline.durationInFrames / timeline.fps,
    aspectRatio: timeline.width > timeline.height ? "16:9" : "9:16", exportId: render.exportId,
    revision: evidence.revision, derivatives: state.productionShorts ?? [],
  };
  for (const [file, value] of [["metadata.json", description], ["credits.json", { sources: credits, audio: state.productionAudio?.map(({ role, rights }) => ({ role, rights })) ?? [] }], ["costs.json", { currency: "VND", productionGroup: episodeId, spend, calls: costs }]] as const) {
    await writeFile(join(output, file), JSON.stringify(value, null, 2));
  }
  const files = await Promise.all(deliveryFiles.map(async (file) => {
    const path = join(output, file);
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(path)) digest.update(chunk);
    return { file, bytes: (await stat(path)).size, sha256: digest.digest("hex") };
  }));
  await writeFile(join(output, "manifest.json"), JSON.stringify({ exportId: render.exportId, files }, null, 2));
  return output;
}

export interface ProductionMetrics {
  observedAt: string;
  views?: number;
  retentionPercent?: number;
  ctrPercent?: number;
  revenueVnd?: number;
}

export async function recordProductionMetrics(store: AssetStore, id: string, metrics: ProductionMetrics): Promise<void> {
  const state = await new EpisodeRepo(store).load(ProductionId.parse(id));
  if (!state.input.production || !state.render?.exportId || !Number.isFinite(Date.parse(metrics.observedAt))) {
    throw new Error("Metrics require a production export and valid observation date.");
  }
  const record = { observedAt: new Date(metrics.observedAt).toISOString(), views: metrics.views, retentionPercent: metrics.retentionPercent,
    ctrPercent: metrics.ctrPercent, revenueVnd: metrics.revenueVnd };
  if (Object.values(record).slice(1).some((n) => n !== undefined && (typeof n !== "number" || !Number.isFinite(n) || n < 0)) ||
      (record.views !== undefined && !Number.isInteger(record.views)) || (record.retentionPercent ?? 0) > 100 ||
      (record.ctrPercent ?? 0) > 100) throw new Error("Metrics are out of range.");
  const key = `episodes/${id}/metrics/${state.render.exportId}/${Date.parse(record.observedAt)}.json`;
  await putJson(store, key, record);
}

export async function productionAnalytics(store: AssetStore, state: EpisodeState) {
  const profile = state.input.production;
  if (!profile || !state.render?.exportId) return undefined;
  const series = (await store.list(`episodes/${ProductionId.parse(state.id)}/metrics/${ProductionId.parse(state.render.exportId)}/`)).sort();
  const latest = series.at(-1);
  const metrics = latest ? await getJson<ProductionMetrics>(store, latest) : undefined;
  const episodeId = state.input.parentProductionEpisodeId ?? state.id;
  const jobs = (await new ProductionSpending(store).list(profile.channelId)).filter((job) => job.episodeId === episodeId && job.state !== "released");
  const known = jobs.every((job) => job.state === "settled");
  const actualVnd = known ? jobs.reduce((sum, job) => sum + (job.actualVnd ?? 0), 0) : undefined;
  const roi = !state.input.parentProductionEpisodeId && actualVnd && metrics?.revenueVnd !== undefined
    ? (metrics.revenueVnd - actualVnd) / actualVnd : undefined;
  return { metrics, actualVnd, roi };
}
