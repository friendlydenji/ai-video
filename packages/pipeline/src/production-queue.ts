import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { ProductionId } from "@ys/core";
import type { AssetStore } from "@ys/storage";
import type { EpisodePipeline } from "./pipeline.ts";
import { storyboardFingerprint } from "./production-episodes.ts";

const key = "production/queue.json";
type Status = "queued" | "running" | "waiting" | "paused" | "cancelled" | "failed" | "complete";
type Owner = { host: string; pid: number; token: string };
export interface ProductionJob {
  episodeId: string;
  status: Status;
  at: string;
  owner?: Owner;
  error?: string;
}

const decode = (bytes: Uint8Array | null): ProductionJob[] => bytes ? JSON.parse(new TextDecoder().decode(bytes)) as ProductionJob[] : [];
export const readProductionQueue = async (store: AssetStore) => decode(await store.get(key));

async function edit<T>(store: AssetStore, change: (jobs: ProductionJob[]) => T): Promise<T> {
  if (!store.compareAndSwap) throw new Error("Production queue requires transactional storage.");
  for (let attempt = 0; attempt < 30; attempt++) {
    const previous = await store.get(key), jobs = decode(previous);
    const value = change(jobs);
    if (await store.compareAndSwap(key, previous, new TextEncoder().encode(JSON.stringify(jobs)), "application/json")) return value;
  }
  throw new Error("Production queue is busy. Retry the action.");
}

export async function setProductionJobs(store: AssetStore, ids: string[], action: "queue" | "pause" | "cancel"): Promise<void> {
  const valid = [...new Set(ids.map((id) => ProductionId.parse(id)))];
  await edit(store, (jobs) => {
    for (const episodeId of valid) {
      const job = jobs.find((entry) => entry.episodeId === episodeId);
      if (action === "queue") {
        if (job?.owner) continue;
        if (job) Object.assign(job, { status: "queued", at: new Date().toISOString(), error: undefined });
        else jobs.push({ episodeId, status: "queued", at: new Date().toISOString() });
      } else if (job) {
        job.status = action === "pause" ? "paused" : "cancelled";
        job.at = new Date().toISOString();
      }
    }
  });
}

function ownerAlive(owner: Owner): boolean {
  if (owner.host !== hostname()) return true;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function runProductionQueue(store: AssetStore, pipeline: Pick<EpisodePipeline, "run">, signal?: AbortSignal): Promise<void> {
  const owner: Owner = { host: hostname(), pid: process.pid, token: randomUUID() };
  while (!signal?.aborted) {
    const entry = await edit(store, (jobs) => {
      for (const job of jobs) {
        if (!job.owner || ownerAlive(job.owner)) continue;
        delete job.owner;
        if (job.status === "running") job.status = "queued";
      }
      if (jobs.some((job) => job.owner)) return undefined;
      const job = jobs.find((candidate) => candidate.status === "queued");
      if (!job) return undefined;
      job.owner = owner;
      job.status = "running";
      job.at = new Date().toISOString();
      return job;
    });
    if (!entry) return;
    const cancellation = new AbortController();
    const combined = signal ? AbortSignal.any([signal, cancellation.signal]) : cancellation.signal;
    const watch = setInterval(() => {
      void readProductionQueue(store).then((jobs) => {
        const job = jobs.find((candidate) => candidate.episodeId === entry.episodeId);
        if (job?.status !== "running") cancellation.abort();
      }).catch(() => cancellation.abort());
    }, 750);
    let status: Status;
    let failure: string | undefined;
    try {
      const result = await pipeline.run(entry.episodeId, { signal: combined });
      status = result.waitingFor || (result.done.shots && !result.done.keyframes && storyboardFingerprint(result) !== result.productionStoryboardApproval)
        ? "waiting" : "complete";
    } catch (error) {
      status = signal?.aborted ? "queued" : "failed";
      failure = String((error as Error).message).slice(0, 400);
    } finally {
      clearInterval(watch);
    }
    await edit(store, (jobs) => {
      const job = jobs.find((candidate) => candidate.episodeId === entry.episodeId && candidate.owner?.token === owner.token);
      if (!job) return;
      if (job.status === "running") {
        job.status = status;
        job.error = failure;
      }
      job.at = new Date().toISOString();
      delete job.owner;
    });
  }
}
