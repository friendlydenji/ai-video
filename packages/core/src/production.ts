import { z } from "zod";
import { Capability } from "./schemas.ts";

export const ProductionId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
const ModelId = z.string().trim().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/);
export const ProductionCapability = z.union([Capability, z.literal("visual_qc")]);
export type ProductionCapability = z.infer<typeof ProductionCapability>;
export const ProductionRoute = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("local"), model: ModelId }).strict(),
  z.object({ mode: z.literal("paid"), model: ModelId }).strict(),
]);
export type ProductionRoute = z.infer<typeof ProductionRoute>;

const Routes = z.partialRecord(ProductionCapability, ProductionRoute);
const StageRoutes = z.record(ProductionId, Routes);
export const ProductionOverrides = z.object({
  stages: StageRoutes.default({}),
  scenes: z.record(ProductionId, StageRoutes).default({}),
}).strict();

export const ProductionBudget = z.object({
  episodeVnd: z.number().int().positive().max(10 ** 10).default(350_000),
  monthlyVnd: z.number().int().positive().max(10 ** 12).optional(),
  vndPerUsd: z.number().positive().max(10 ** 7).optional(),
}).strict();

const Share = z.number().int().min(0).max(100);
export const EconomyAnimationMix = { "2d": 60, motion: 30, "3d": 5, "ai-video": 5 } as const;
export const ProductionAnimationMix = z.object({ "2d": Share, motion: Share, "3d": Share, "ai-video": Share })
  .refine((mix) => Object.values(mix).reduce((sum, part) => sum + part, 0) === 100, "Animation targets must total 100%.");

export const ProductionProfile = z.object({
  channelId: ProductionId,
  defaults: Routes.default({}),
  channelStages: StageRoutes.default({}),
  overrides: ProductionOverrides.default({ stages: {}, scenes: {} }),
  budget: ProductionBudget.default({ episodeVnd: 350_000 }),
  animationTargets: ProductionAnimationMix.default(EconomyAnimationMix),
  allowPaidDataSharing: z.boolean().default(false),
}).strict();
export type ProductionProfile = z.infer<typeof ProductionProfile>;

const local = (model: string): ProductionRoute => ({ mode: "local", model });
const localDefaults: Partial<Record<ProductionCapability, ProductionRoute>> = {
  llm: local("ollama:qwen3:8b"),
  visual_qc: local("ollama:qwen2.5vl:7b"),
  t2i: local("comfy:flux2-dev-t2i"),
  i2i_multiref: local("comfy:flux2-dev-ref"),
  i2v: local("comfy:wan22-i2v"),
  tts: local("vieneu:tts"),
  stt: local("local:whisper"),
};

export function hasPaidProductionRoutes(defaults: z.infer<typeof Routes>, ...stages: z.infer<typeof StageRoutes>[]): boolean {
  return [defaults, ...stages.flatMap((routes) => Object.values(routes))]
    .some((routes) => Object.values(routes).some((route) => route?.mode === "paid"));
}

export function productionRoute(profile: ProductionProfile, stage: string, capability: ProductionCapability, scene?: string): ProductionRoute | undefined {
  const atScene = scene === undefined ? undefined : profile.overrides.scenes[scene]?.[stage]?.[capability];
  return atScene ?? profile.overrides.stages[stage]?.[capability]
    ?? profile.channelStages[stage]?.[capability] ?? profile.defaults[capability] ?? localDefaults[capability];
}

export function loopbackServiceUrl(value: string): string {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "[::1]"].includes(url.hostname)
    || url.username || url.password || url.search || url.hash) {
    throw new Error("Local inference requires a numeric loopback HTTP endpoint without credentials.");
  }
  return url.href.replace(/\/$/, "");
}
