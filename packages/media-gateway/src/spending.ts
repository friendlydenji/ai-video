import { hostname } from "node:os";
import { z } from "zod";
import { ProductionId, type Micros, type ProductionProfile } from "@ys/core";
import type { AssetStore } from "@ys/storage";

const Amount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const SpendJob = z.object({
  id: z.string(), episodeId: ProductionId, stage: z.string(), model: z.string(),
  at: z.string(), estimateVnd: Amount, vndPerUsd: z.number().positive(),
  state: z.enum(["in-flight", "uncertain", "estimated", "settled", "released"]),
  owner: z.object({ host: z.string(), pid: z.number().int().positive() }).optional(),
  actualVnd: Amount.optional(), providerJobId: z.string().max(200).optional(),
});
export type SpendJob = z.infer<typeof SpendJob>;
const Book = z.object({ jobs: z.array(SpendJob) });
type Book = z.infer<typeof Book>;
export interface SpendScope {
  profile: ProductionProfile;
  episodeId: string;
  budgetEpisodeId?: string;
  stage: string;
}

export function assertPaidConsent(profile: ProductionProfile): void {
  if (process.env.YS_ALLOW_PAID_GENERATION !== "1" || !profile.allowPaidDataSharing) {
    throw new Error("Paid generation needs server authorization and episode data-sharing approval.");
  }
}

function running(job: SpendJob): boolean {
  if (!job.owner || job.state !== "in-flight") return false;
  if (job.owner.host !== hostname()) return true;
  try {
    process.kill(job.owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export class ProductionSpending {
  constructor(private readonly store: AssetStore, private readonly now = () => new Date()) {}

  private key(channelId: string) {
    return `channels/${ProductionId.parse(channelId)}/spending.json`;
  }

  private decode(bytes: Uint8Array | null): Book {
    return bytes === null ? { jobs: [] } : Book.parse(JSON.parse(new TextDecoder().decode(bytes)));
  }

  private async update<T>(channelId: string, change: (book: Book) => T): Promise<T> {
    const { store } = this;
    const key = this.key(channelId);
    if (!store.compareAndSwap) throw new Error("Paid production requires transactional asset storage.");
    for (let attempt = 0; attempt < 30; attempt++) {
      const previous = await store.get(key);
      const book = this.decode(previous);
      const result = change(book);
      const next = new TextEncoder().encode(JSON.stringify(book));
      if (await store.compareAndSwap(key, previous, next, "application/json")) return result;
    }
    throw new Error("Channel spending ledger is busy. Retry before dispatch.");
  }

  async list(channelId: string): Promise<SpendJob[]> {
    return this.decode(await this.store.get(this.key(channelId))).jobs.map((job) =>
      job.state === "in-flight" && !running(job) ? { ...job, state: "uncertain" } : job);
  }

  async reserve(scope: SpendScope, id: string, model: string, estimate: Micros): Promise<void> {
    const { profile, stage } = scope;
    const episodeId = scope.budgetEpisodeId ?? scope.episodeId;
    assertPaidConsent(profile);
    ProductionId.parse(episodeId);
    const { episodeVnd, monthlyVnd, vndPerUsd } = profile.budget;
    if (!monthlyVnd || !vndPerUsd || !Number.isSafeInteger(estimate) || estimate <= 0) {
      throw new Error("Paid production requires a positive bounded estimate, monthly budget and VND/USD rate.");
    }
    const estimateVnd = Amount.parse(Math.ceil(estimate * vndPerUsd / 1_000_000));
    const at = this.now().toISOString();
    await this.update(profile.channelId, ({ jobs }) => {
      const active = jobs.filter((job) => job.state !== "released");
      if (active.some((job) => job.id === id)) throw new Error("Paid job already recorded. Reuse its artifact or reconcile it before retrying.");
      if (active.some((job) => job.episodeId === episodeId && (job.state === "uncertain" || (job.state === "in-flight" && !running(job))))) {
        throw new Error("A paid submission has an unknown outcome. Reconcile it before starting another paid job.");
      }
      const exposure = (job: SpendJob) => job.actualVnd ?? job.estimateVnd;
      const episode = active.filter((job) => job.episodeId === episodeId).reduce((sum, job) => sum + exposure(job), 0);
      const month = at.slice(0, 7);
      const monthly = active.filter((job) => job.at.startsWith(month) || job.state === "in-flight" || job.state === "uncertain")
        .reduce((sum, job) => sum + exposure(job), 0);
      if (episode + estimateVnd > episodeVnd || monthly + estimateVnd > monthlyVnd) {
        throw new Error("Paid job would exceed the episode or channel budget.");
      }
      jobs.push({ id, episodeId, stage, model, at, estimateVnd, vndPerUsd, state: "in-flight", owner: { host: hostname(), pid: process.pid } });
    });
  }

  async submitted(scope: SpendScope, id: string, providerJobId: string): Promise<void> {
    await this.update(scope.profile.channelId, ({ jobs }) => {
      const job = jobs.findLast((entry) => entry.id === id);
      if (!job || job.state !== "in-flight") throw new Error("Paid reservation is no longer in flight.");
      job.providerJobId = providerJobId.slice(0, 200);
    });
  }

  async finish(scope: SpendScope, id: string, outcome: "uncertain" | "estimated" | "settled", actual?: Micros, providerJobId?: string): Promise<void> {
    await this.update(scope.profile.channelId, ({ jobs }) => {
      const job = jobs.findLast((entry) => entry.id === id);
      if (!job || job.state !== "in-flight") throw new Error("Paid reservation is no longer in flight.");
      job.state = outcome;
      delete job.owner;
      if (providerJobId) job.providerJobId = providerJobId.slice(0, 200);
      if (actual !== undefined) job.actualVnd = Amount.parse(Math.ceil(actual * job.vndPerUsd / 1_000_000));
    });
  }

  async reconcile(channelId: string, id: string, decision: { actualVnd: number } | { confirmedNotSubmitted: true }): Promise<void> {
    await this.update(channelId, ({ jobs }) => {
      const job = jobs.findLast((entry) => entry.id === id);
      if (!job || (job.state !== "uncertain" && job.state !== "estimated" && job.state !== "in-flight")) {
        throw new Error("No unresolved paid job matches this ID.");
      }
      if (running(job)) throw new Error("Wait for the running provider job to finish before reconciliation.");
      delete job.owner;
      if ("actualVnd" in decision) {
        job.actualVnd = Amount.parse(decision.actualVnd);
        job.state = "settled";
      } else {
        if (job.state === "estimated") throw new Error("The provider completed this job.");
        job.state = "released";
      }
    });
  }
}
