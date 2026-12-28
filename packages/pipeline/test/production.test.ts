import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { zipSync } from "fflate";
import { CINEMATIC_PHOTO, productionRoute, stylePackOf } from "@ys/core";
import { FsAssetStore, putJson } from "@ys/storage";
import { EpisodeRepo } from "../src/actions.ts";
import { approveProductionStoryboard, createProductionEpisode, editProductionScene, storyboardFingerprint } from "../src/production-episodes.ts";
import { createProductionChannel, importProductionSource, retrieveProductionEvidence, validatePublicSourceUrl } from "../src/production-library.ts";
import { readProductionQueue, runProductionQueue, setProductionJobs } from "../src/production-queue.ts";
import { loadResearch } from "../src/research.ts";
import type { PlannedShotState } from "../src/state.ts";

const folders: string[] = [];
const setup = async () => {
  const folder = await mkdtemp(join(tmpdir(), "ys-production-"));
  folders.push(folder);
  const store = new FsAssetStore(folder);
  const channel = await createProductionChannel(store, { name: "Learn", audience: "Beginners", language: "en" });
  return { store, channel, repo: new EpisodeRepo(store) };
};
afterEach(async () => {
  await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const text = (value: string) => new TextEncoder().encode(value);

it("retrieves exact evidence with immutable revision, rights, and source offsets", async () => {
  const { store, channel } = await setup();
  const fixture = zipSync({
    mimetype: text("application/epub+zip"),
    "text/chapter.xhtml": text("<html><body><p>Practice retrieving information before checking notes.</p><script>malicious content</script></body></html>"),
  });
  const source = await importProductionSource(store, channel.id, {
    title: "Original learning notes", kind: "epub", rights: "Original fixture text", approved: true,
  }, fixture);
  const notes = { id: source.id, revision: source.revision };
  const evidence = await retrieveProductionEvidence(store, channel.id, [notes], "retrieving notes");
  expect(evidence[0]).toMatchObject({
    excerpt: "Practice retrieving information before checking notes.",
    provenance: { sourceId: source.id, revision: source.revision, rights: "Original fixture text" },
  });
  const second = await importProductionSource(store, channel.id, {
    id: source.id, title: "Original learning notes", kind: "markdown", rights: "Original fixture text", approved: true,
  }, text("An independent revision."));
  expect(second.revision).not.toBe(source.revision);
  const episode = await createProductionEpisode(store, channel.id, { topic: "Practice retrieval", sources: [notes] });
  expect((await loadResearch(store, episode.id)).sources).toEqual(evidence);
  expect(episode.input.production?.budget.episodeVnd).toBe(350000);
  expect(episode.input.autoApprove).toBe(false);
});

it("keeps explicitly local creation free of paid routes, including existing drafts", async () => {
  const { store, channel } = await setup();
  const local = await createProductionEpisode(store, channel.id, { topic: "Local draft", localOnly: true });
  expect(local.input.production?.allowPaidDataSharing).toBe(false);
  expect(local.input.budgetUsd).toBe(0);
  expect((await createProductionEpisode(store, channel.id, { topic: "Local draft", localOnly: true })).id).toBe(local.id);

  const route = { mode: "paid", model: "anthropic:example" };
  const paidChannel = await createProductionChannel(store, { name: "Paid", audience: "Beginners", language: "en", defaults: { llm: route } });
  await expect(createProductionEpisode(store, paidChannel.id, { topic: "New local draft", localOnly: true })).rejects.toThrow("Local AI creation");
  await expect(createProductionEpisode(store, channel.id, { topic: "Overrides", localOnly: true, overrides: { stages: { script: { llm: route } } } })).rejects.toThrow("Local AI creation");
  await expect(createProductionEpisode(store, channel.id, { topic: "Consent", localOnly: true, allowPaidDataSharing: true })).rejects.toThrow("Local AI creation");
  await createProductionEpisode(store, channel.id, { topic: "Paid existing", localOnly: false, overrides: { stages: { script: { llm: route } } } });
  await expect(createProductionEpisode(store, channel.id, { topic: "Paid existing", localOnly: true })).rejects.toThrow("Local AI creation");
});

it("rejects offline and credentialed source URL destinations before requesting data", () => {
  for (const value of ["http://example.org", "https://127.0.0.1/a", "https://[::1]/", "https://169.254.169.254", "https://user:pass@example.org", "https://example.org:8080"]) {
    expect(() => validatePublicSourceUrl(value)).toThrow("public HTTPS");
  }
  expect(validatePublicSourceUrl("https://example.org/a#note").href).toBe("https://example.org/a");
});

it("changes one scene without invalidating unrelated assets", async () => {
  const { store, channel, repo } = await setup();
  const state = await createProductionEpisode(store, channel.id, { topic: "Two exercises" });
  const shot: PlannedShotState = { id: "s1-sh1", sceneId: "s1", kind: "still_motion", startMs: 0, endMs: 2000,
    camera: "static", description: "", motionPrompt: "", imagePrompt: "" };
  state.script = { scenes: ["s1", "s2"].map((id) => ({ id, beatId: "b1", narration: "Original example.", visualIntent: "", emotion: "", location: "" })) };
  state.shots = [shot, { ...shot, id: "s2-sh1", sceneId: "s2", startMs: 2000, endMs: 4000 }];
  const preserved = { key: "asset/unrelated.png", mimeType: "image/png" };
  state.keyframes = { "s1-sh1": { ...preserved, key: "asset/old.png" }, "s2-sh1": preserved };
  state.done = { shots: "now", keyframes: "now", render: "now" };
  state.approvals = { concept: "now", preview: "now" };
  approveProductionStoryboard(state);
  expect(state.productionStoryboardApproval).toBe(storyboardFingerprint(state));
  await repo.save(state);
  await editProductionScene(store, state.id, "s1", {}, "ai-video");
  const edited = await repo.load(state.id);
  expect(edited.keyframes).toEqual({ "s2-sh1": preserved });
  expect(edited.shots?.[0]?.kind).toBe("ai_clip");
  expect(edited.productionStoryboardApproval).toBeUndefined();
  expect(edited.done.render).toBeUndefined();
});

it("recovers queued work after a dead process and pauses before additional stages", async () => {
  const { store, channel } = await setup();
  const a = await createProductionEpisode(store, channel.id, { topic: "First" });
  const b = await createProductionEpisode(store, channel.id, { topic: "Second" });
  await putJson(store, "production/queue.json", [
    { episodeId: a.id, status: "running", owner: { host: (await import("node:os")).hostname(), pid: 2 ** 30, token: "old" }, at: a.createdAt },
  ]);
  await setProductionJobs(store, [b.id], "queue");
  const work: string[] = [];
  await runProductionQueue(store, { run: async (id) => {
    work.push(id);
    if (id === a.id) await setProductionJobs(store, [b.id], "pause");
    return { ...a, id, waitingFor: "script" };
  } });
  expect(work).toEqual([a.id]);
  expect((await readProductionQueue(store)).map(({ status }) => status)).toEqual(["waiting", "paused"]);
});

it("routes photographic book episodes to local image models unless a paid image route is chosen", async () => {
  const { store, channel } = await setup();
  const photo = { topic: "Building habits", stylePack: CINEMATIC_PHOTO, motionMode: "still" };
  const episode = await createProductionEpisode(store, channel.id, photo);
  expect(episode.input).toMatchObject({ stylePack: CINEMATIC_PHOTO, motionMode: "still", aiClipRatio: 0 });
  expect(stylePackOf(CINEMATIC_PHOTO)?.negativeRules.join(" ")).not.toMatch(/photorealis/i);
  expect(productionRoute(episode.input.production!, "concept", "t2i")).toEqual({ mode: "local", model: "comfy:flux2-dev-t2i" });
  expect(productionRoute(episode.input.production!, "keyframes", "i2i_multiref")?.mode).toBe("local");
  const route = { mode: "paid", model: "gemini:image" };
  const paid = await createProductionEpisode(store, channel.id, { ...photo, topic: "Another topic", localOnly: false, allowPaidDataSharing: true,
    overrides: { stages: { keyframes: { i2i_multiref: route } } } });
  expect(productionRoute(paid.input.production!, "keyframes", "i2i_multiref")).toEqual(route);
  await expect(createProductionEpisode(store, channel.id, { ...photo, motionMode: "vector" })).rejects.toThrow("still images");
  await expect(createProductionEpisode(store, channel.id, { ...photo, render3d: true })).rejects.toThrow("3D rendering");
  await expect(createProductionEpisode(store, channel.id, { topic: photo.topic })).rejects.toThrow("different settings");
});
