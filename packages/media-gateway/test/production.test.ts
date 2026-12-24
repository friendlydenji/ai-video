import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProductionProfile, productionRoute } from "@ys/core";
import { FsAssetStore } from "@ys/storage";
import { InMemoryLedger, MediaGateway, ProductionSpending, type ProviderAdapter, type SpendScope } from "../src/index.ts";

const dirs: string[] = [];
const storage = async () => {
  const path = await mkdtemp(join(tmpdir(), "ys-production-test-"));
  dirs.push(path);
  return new FsAssetStore(path);
};
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const budget = { episodeVnd: 100, monthlyVnd: 100, vndPerUsd: 25_000 };
const local = { mode: "local", model: "local:image" };
const paid = { mode: "paid", model: "paid:image" };
const request = { capability: "t2i", quality: "standard", prompt: "seed one" } as const;

describe("production provider routes", () => {
  it("inherits channel, episode, and scene routes without switching modes on failure", async () => {
    const profile = ProductionProfile.parse({
      channelId: "channel", budget, allowPaidDataSharing: true,
      defaults: { t2i: local }, channelStages: { concept: { t2i: paid } },
      overrides: { stages: { keyframes: { t2i: paid } }, scenes: { s1: { keyframes: { t2i: local } } } },
    });
    expect(productionRoute(profile, "concept", "t2i")).toEqual(paid);
    expect(productionRoute(profile, "keyframes", "t2i", "s1")).toEqual(local);
    expect(productionRoute(profile, "keyframes", "t2i", "s2")).toEqual(paid);
    expect(productionRoute(profile, "other", "t2i")).toEqual(local);
    const localGenerate = vi.fn().mockRejectedValue(new Error("local model missing"));
    const paidGenerate = vi.fn().mockResolvedValue({ files: [{ bytes: new Uint8Array([1]), mimeType: "image/png" }] });
    const adapter = (id: string, free: boolean, generate: ProviderAdapter["generate"]): ProviderAdapter => ({
      id, local: free, capabilities: ["t2i"], limits: {}, qualityPrior: 0, generate,
      price: free ? { unit: "free" } : { unit: "per_output", usd: 0.001 },
    });
    const gateway = new MediaGateway({ store: await storage(), ledger: new InMemoryLedger(),
      providers: [adapter(local.model, true, localGenerate), adapter(paid.model, false, paidGenerate)] });
    const run = { policy: { tier: "economy" as const }, production: { profile, episodeId: "episode", stage: "keyframes" } };
    await expect(gateway.generate(request, { ...run, production: { ...run.production, sceneId: "s1" } })).rejects.toThrow("local model missing");
    vi.stubEnv("YS_ALLOW_PAID_GENERATION", "0");
    await expect(gateway.generate(request, run)).rejects.toThrow("authorization");
    expect(paidGenerate).not.toHaveBeenCalled();
    vi.stubEnv("YS_ALLOW_PAID_GENERATION", "1");
    expect((await gateway.generate(request, run)).providerId).toBe(paid.model);
    expect((await gateway.generate(request, run)).cacheHit).toBe(true);
    expect(paidGenerate).toHaveBeenCalledTimes(1);
  });
});

describe("production spending", () => {
  it("reserves across ledger instances and stops spending after an overrun", async () => {
    vi.stubEnv("YS_ALLOW_PAID_GENERATION", "1");
    const store = await storage();
    const first = new ProductionSpending(store), second = new ProductionSpending(store);
    const scope: SpendScope = { profile: ProductionProfile.parse({ channelId: "channel", allowPaidDataSharing: true, budget }), stage: "script", episodeId: "episode" };
    const reservations = await Promise.allSettled([first.reserve(scope, "a", "m", 3000), second.reserve(scope, "b", "n", 3000)]);
    expect(reservations.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const [entry] = await second.list("channel");
    expect(entry?.estimateVnd).toBe(75);
    await first.finish(scope, entry!.id, "settled", 5000);
    await expect(second.reserve({ ...scope, episodeId: "different" }, "c", "m", 10)).rejects.toThrow("budget");
    expect((await second.list("channel"))[0]?.actualVnd).toBe(125);
  });

  it("requires a bounded reservation and explicit reconciliation of uncertain work", async () => {
    vi.stubEnv("YS_ALLOW_PAID_GENERATION", "1");
    const store = await storage(), spending = new ProductionSpending(store);
    const scope: SpendScope = { profile: ProductionProfile.parse({ channelId: "channel", allowPaidDataSharing: true, budget }), stage: "voice", episodeId: "episode" };
    await expect(spending.reserve(scope, "a", "m", 0)).rejects.toThrow("bounded estimate");
    await spending.reserve(scope, "a", "m", 1000);
    await expect(spending.reconcile("channel", "a", { confirmedNotSubmitted: true })).rejects.toThrow("running");
    await spending.submitted(scope, "a", "provider-1");
    await spending.finish(scope, "a", "uncertain");
    const restarted = new ProductionSpending(store);
    await expect(restarted.reserve(scope, "b", "m", 1000)).rejects.toThrow("unknown outcome");
    expect((await restarted.list("channel"))[0]?.providerJobId).toBe("provider-1");
    await restarted.reconcile("channel", "a", { actualVnd: 20 });
    await expect(restarted.reserve(scope, "a", "m", 1000)).rejects.toThrow("already recorded");
    await restarted.reserve(scope, "b", "m", 1000);
  });
});
