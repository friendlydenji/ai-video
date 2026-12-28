import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { hasPaidProductionRoutes, ProductionId } from "@ys/core";
import { getJson } from "@ys/storage";
import { ProductionSpending } from "@ys/media-gateway";
import {
  attachProductionAudio, approveProductionDelivery, approveProductionStoryboard, createProductionChannel, createProductionEpisode,
  deliveryFiles, editProductionScene, EpisodeProductionOptions, importProductionSource, listProductionChannels,
  listProductionSources, ProductionSceneEngine, productionAnalytics, readProductionQueue, recordProductionMetrics,
  setProductionJobs, sourceLimit, storyboardFingerprint, writeProductionDelivery,
} from "@ys/pipeline/light";
import { catalog, getJob, ledger, repo, ROOT, startJob, store, workDirOf } from "../../../lib/server";
import { errorResponse, readJson } from "../../../lib/api";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const search = new URL(req.url).searchParams;
  const db = store();
  try {
    const raw = search.get("episode");
    if (raw) {
      const state = await repo().load(ProductionId.parse(raw));
      if (!state.input.production) throw new Error("Production episode not found.");
      const filename = search.get("file");
      if (filename) {
        if (!([...deliveryFiles, "manifest.json"] as readonly string[]).includes(filename) || !state.done.render ||
            !state.render?.exportId || state.productionDeliveryApproval !== state.render.exportId) throw new Error("File unavailable.");
        const dir = join(workDirOf(state.id), "delivery", ProductionId.parse(state.render.exportId));
        await stat(join(dir, "manifest.json"));
        const path = join(dir, filename);
        const metadata = await stat(path);
        return new Response(Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>, {
          headers: { "Content-Type": "application/octet-stream", "Content-Length": String(metadata.size),
            "Content-Disposition": `attachment; filename="${filename}"`, "Cache-Control": "private, no-store" },
        });
      }
      return Response.json({
        motionMode: state.input.motionMode,
        animationTargets: state.input.motionMode === "still" ? undefined : state.input.production.animationTargets,
        animationSeconds: (state.shots ?? []).reduce<Record<string, number>>((seconds, shot) => {
          const engine = shot.productionEngine ?? "2d";
          seconds[engine] = (seconds[engine] ?? 0) + (shot.endMs - shot.startMs) / 1000;
          return seconds;
        }, {}),
        script: state.script?.scenes.map(({ id, narration }) => ({ id, narration })),
        sceneEngines: state.productionSceneEngines, sceneRoutes: state.input.production.overrides.scenes,
        storyboardReady: Boolean(storyboardFingerprint(state)),
        storyboardApproved: Boolean(state.productionStoryboardApproval && state.productionStoryboardApproval === storyboardFingerprint(state)),
        stages: state.done, waitingFor: state.waitingFor, failure: state.lastError?.message,
        renderId: state.render?.exportId, qc: state.render?.audit?.status,
        shorts: state.productionShorts ?? [], deliveryApproved: state.productionDeliveryApproval === state.render?.exportId && !!state.render?.exportId,
        analytics: await productionAnalytics(db, state),
      });
    }
    const channel = search.get("channel");
    const allChannels = await listProductionChannels(db);
    const channels = search.get("localOnly") === "1"
      ? allChannels.filter(({ defaults, stages }) => !hasPaidProductionRoutes(defaults, stages)) : allChannels;
    if (channel && !channels.some(({ id }) => id === channel)) throw new Error("Production channel not found.");
    const states = (await repo().summaries()).episodes.filter((entry) => entry.productionChannelId && (!channel || entry.productionChannelId === channel));
    return Response.json({
      topicJob: channel ? getJob(`topics-${channel}`)?.status : undefined,
      topicPlan: channel ? await getJson(db, `channels/${channel}/topic-plan.json`) : undefined,
      channels, sources: channel ? await listProductionSources(db, channel) : [],
      spending: channel ? await new ProductionSpending(db).list(channel) : [],
      providers: catalog().providers.map(({ id, local, capabilities }) => ({ id, local, capabilities })),
      episodes: states.map(({ id, title, input, done, waitingFor }) => ({ id, title: title ?? input.topic, waitingFor, stages: done })),
      queue: await readProductionQueue(db),
    });
  } catch (error) {
    return errorResponse(req, error);
  }
}

export async function POST(req: Request) {
  try {
    const action = new URL(req.url).searchParams.get("action");
    const db = store();
    if (action === "source" || action === "audio") {
      const length = Number(req.headers.get("content-length"));
      if (!Number.isSafeInteger(length) || length <= 0 || length > sourceLimit + 64 * 1024) throw new Error("Invalid source upload size.");
      const data = await req.formData();
      const kind = data.get("kind");
      const importFile = data.get("file");
      const bytes = importFile instanceof File && importFile.size ? new Uint8Array(await importFile.arrayBuffer())
        : typeof data.get("text") === "string" ? new TextEncoder().encode(data.get("text") as string) : undefined;
      if (action === "audio") {
        const role = data.get("role");
        if (!bytes || !(importFile instanceof File) || (role !== "music" && role !== "sfx") || data.get("approved") !== "on") {
          throw new Error("Select an authorized audio file and its track role.");
        }
        await attachProductionAudio(db, ProductionId.parse(data.get("episode")), {
          bytes, type: importFile.type, role, startSec: Number(data.get("startSec")), volume: Number(data.get("volume")), rights: String(data.get("rights") ?? ""),
        });
        return Response.json({ ok: true });
      }
      const source = await importProductionSource(db, ProductionId.parse(data.get("channel")), {
        title: data.get("title"), kind, rights: data.get("rights"), approved: data.get("approved") === "on",
        ...(kind === "url" ? { url: data.get("url") } : {}),
      }, bytes);
      return Response.json(source);
    }
    const data = await readJson<Record<string, unknown>>(req);
    if (action === "channel") return Response.json(await createProductionChannel(db, data));
    if (action === "topics") {
      const channel = ProductionId.parse(data.channel);
      if (!(await listProductionChannels(db)).some(({ id }) => id === channel)) throw new Error("Production channel not found.");
      startJob(`topics-${channel}`, "job.script", ["production", "topics", channel]);
      return Response.json({ ok: true });
    }
    if (action === "episode") {
      const channel = ProductionId.parse(data.channel);
      if (!Array.isArray(data.episodes) || data.episodes.length < 1 || data.episodes.length > 20) throw new Error("Provide 1–20 episode topics.");
      const drafts = data.episodes.map((entry: unknown) => EpisodeProductionOptions.parse(entry));
      const ids: string[] = [];
      for (const draft of drafts) ids.push((await createProductionEpisode(db, channel, draft)).id);
      return Response.json({ ids });
    }
    if (action === "reconcile") {
      if (typeof data.job !== "string" || !/^[a-f0-9]{64}$/.test(data.job)) throw new Error("Invalid paid job ID.");
      const decision = data.confirmedNotSubmitted === true ? { confirmedNotSubmitted: true as const } : { actualVnd: Number(data.actualVnd) };
      await new ProductionSpending(db).reconcile(ProductionId.parse(data.channel), data.job, decision);
      return Response.json({ ok: true });
    }
    if (action === "queue" || action === "pause" || action === "cancel") {
      if (!Array.isArray(data.ids) || data.ids.length < 1 || data.ids.length > 20) throw new Error("Choose 1–20 production episodes.");
      const ids = data.ids.map((id) => ProductionId.parse(id));
      for (const id of ids) if (!(await repo().load(id)).input.production) throw new Error("Only production episodes belong in this queue.");
      await setProductionJobs(db, ids, action);
      if (action === "queue" && getJob("production-queue")?.status !== "running") {
        startJob("production-queue", "job.script", ["production", "queue"]);
      }
      return Response.json({ ok: true });
    }
    const id = ProductionId.parse(data.episode);
    if (!(await repo().load(id)).input.production) throw new Error("Production episode not found.");
    if (action === "approve-storyboard" || action === "approve-delivery") {
      await repo().update(id, action === "approve-storyboard" ? approveProductionStoryboard : approveProductionDelivery);
    } else if (action === "scene") {
      const engine = ProductionSceneEngine.find((entry) => entry === data.engine);
      if (data.engine !== undefined && !engine) throw new Error("Unknown scene engine.");
      await editProductionScene(db, id, ProductionId.parse(data.scene), data.overrides, engine);
    } else if (action === "export") {
      await writeProductionDelivery(db, ledger(), join(ROOT, ".data", "episodes"), id);
    } else if (action === "metrics") {
      if (typeof data.observedAt !== "string") throw new Error("Supply the observation date.");
      const value = (field: string) => data[field] === undefined ? undefined : typeof data[field] === "number" ? data[field] : Number.NaN;
      await recordProductionMetrics(db, id, { observedAt: data.observedAt, views: value("views"), retentionPercent: value("retentionPercent"),
        ctrPercent: value("ctrPercent"), revenueVnd: value("revenueVnd") });
    } else {
      return Response.json({ error: "Unknown production action." }, { status: 404 });
    }
    return Response.json({ ok: true });
  } catch (error) {
    return errorResponse(req, error);
  }
}
