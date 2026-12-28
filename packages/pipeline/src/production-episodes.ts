import { createHash } from "node:crypto";
import { hasPaidProductionRoutes, ProductionId, ProductionOverrides, ProductionProfile } from "@ys/core";
import type { AssetStore } from "@ys/storage";
import { EpisodeRepo, invalidateFrom, newEpisodeState, reviewAgain } from "./actions.ts";
import { withBankChoice } from "./library.ts";
import { acquireLock } from "./lock.ts";
import { EpisodeProductionOptions, loadProductionChannel, retrieveProductionEvidence } from "./production-library.ts";
import { initializeResearch } from "./research.ts";
import type { EpisodeState } from "./state.ts";

function assertLocalProfile(profile: ProductionProfile): void {
  if (profile.allowPaidDataSharing || hasPaidProductionRoutes(profile.defaults, profile.channelStages,
    profile.overrides.stages, ...Object.values(profile.overrides.scenes))) {
    throw new Error("Local AI creation requires a local-only channel and local provider routes. Open Production to manage paid episodes.");
  }
}

export async function createProductionEpisode(store: AssetStore, channelId: string, raw: unknown): Promise<EpisodeState> {
  const options = EpisodeProductionOptions.parse(raw);
  const channel = await loadProductionChannel(store, channelId);
  const profile = ProductionProfile.parse({
    channelId, defaults: channel.defaults, channelStages: channel.stages, budget: channel.budget, animationTargets: channel.animationTargets,
    overrides: options.overrides, allowPaidDataSharing: options.allowPaidDataSharing,
  });
  if (options.localOnly) assertLocalProfile(profile);
  const state = newEpisodeState(await withBankChoice(store, {
    topic: options.topic, lang: channel.language, targetSec: channel.minutes * 60, tier: "economy",
    motionMode: options.motionMode, stylePack: options.stylePack, aiClipRatio: options.motionMode === "still" ? 0 : 0.05, budgetUsd: 0, autoApprove: false,
    music: false, sfx: false, short: true, qa: true, realism: false, reverseViews: false,
    setDressing: false, captions: true,
    world: options.render3d, styleHint: [channel.style, `Audience: ${channel.audience}`].filter(Boolean).join(". "),
    presenter: options.motionMode === "vector" ? channel.presenter : undefined, voiceId: channel.voiceId, series: channel.name,
    width: 1920, height: 1080, fps: 30, production: profile,
  }));
  state.productionSources = options.sources;
  state.productionShortCount = channel.shorts;
  const evidence = await retrieveProductionEvidence(store, channelId, options.sources, options.topic);
  const normalized = options.topic.toLowerCase().normalize("NFKC").replace(/\s+/g, " ");
  state.id = `prod-${createHash("sha256").update(JSON.stringify([channelId, normalized])).digest("hex").slice(0, 26)}`;
  if (options.stylePack && state.input.stylePack !== options.stylePack) {
    throw new Error("The channel presenter requires its original vector style. Use a matching style or a channel without a presenter.");
  }
  const release = await acquireLock(store, state.id);
  try {
    if (await store.get(`episodes/${state.id}/state.json`)) {
      const existing = await new EpisodeRepo(store).load(state.id);
      if (options.localOnly) assertLocalProfile(ProductionProfile.parse(existing.input.production));
      if (existing.input.motionMode !== options.motionMode || existing.input.stylePack !== state.input.stylePack
        || (existing.productionSources !== undefined && JSON.stringify(existing.productionSources) !== JSON.stringify(options.sources))
        || (existing.productionSources === undefined && options.sources.length > 0)) {
        throw new Error("A draft for this topic already exists with different settings. Enter a different episode topic or use another channel.");
      }
      return existing;
    }
    await initializeResearch(store, state.id, evidence);
    await new EpisodeRepo(store).save(state);
    return state;
  } finally {
    await release();
  }
}

export function storyboardFingerprint(state: EpisodeState): string | undefined {
  if (!state.done.shots || !state.shots?.length) return undefined;
  return createHash("sha256").update(JSON.stringify([state.shots, state.script, state.concept?.selected, state.productionSceneEngines])).digest("hex");
}

export function approveProductionStoryboard(state: EpisodeState): void {
  const fingerprint = storyboardFingerprint(state);
  if (!state.input.production || !fingerprint || !state.approvals?.concept) {
    throw new Error("Finish shot planning and approve the concept before approving the storyboard.");
  }
  state.productionStoryboardApproval = fingerprint;
}

export const ProductionSceneEngine = ["2d", "motion", "3d", "ai-video"] as const;
type SceneEngine = typeof ProductionSceneEngine[number];

export async function editProductionScene(
  store: AssetStore, id: string, sceneId: string, rawOverrides: unknown, engine?: SceneEngine,
): Promise<void> {
  ProductionId.parse(id);
  ProductionId.parse(sceneId);
  const repo = new EpisodeRepo(store);
  const release = await acquireLock(store, id);
  try {
    const state = await repo.load(id);
    if (!state.input.production || !state.script?.scenes.some((scene) => scene.id === sceneId)) throw new Error("Production scene not found.");
    if (engine && state.input.motionMode === "still") throw new Error("Still episodes use camera motion on generated images.");
    const overrides = ProductionOverrides.parse({ scenes: { [sceneId]: rawOverrides } }).scenes[sceneId]!;
    const current = state.input.production.overrides.scenes[sceneId];
    const shotsChanged = JSON.stringify(current?.shots) !== JSON.stringify(overrides.shots);
    const voiceChanged = JSON.stringify(current?.voice) !== JSON.stringify(overrides.voice);
    state.input.production.overrides.scenes[sceneId] = overrides;
    if (engine) (state.productionSceneEngines ??= {})[sceneId] = engine;
    const shots = state.shots?.filter((shot) => shot.sceneId === sceneId) ?? [];
    for (const shot of shots) {
      if (engine) {
        shot.kind = engine === "ai-video" ? "ai_clip" : "still_motion";
        shot.productionEngine = engine;
      }
      delete state.keyframes?.[shot.id];
      delete state.clips?.[shot.id];
      delete state.qa?.[shot.id];
      (state.redraws ??= {})[shot.id] = (state.redraws[shot.id] ?? 0) + 1;
    }
    if (voiceChanged) delete state.voice?.[sceneId];
    delete state.productionStoryboardApproval;
    reviewAgain(state);
    invalidateFrom(state, voiceChanged ? "voice" : shotsChanged ? "shots" : "keyframes");
    await repo.save(state);
  } finally {
    await release();
  }
}
