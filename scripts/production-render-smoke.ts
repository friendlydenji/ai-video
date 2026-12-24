import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Timeline, VectorShot, type WordTiming } from "../packages/core/src/index.ts";
import { createProvidersFromEnv, InMemoryLedger, MediaGateway } from "../packages/media-gateway/src/index.ts";
import { FsAssetStore } from "../packages/storage/src/index.ts";
import { createProductionEpisode } from "../packages/pipeline/src/production-episodes.ts";
import { createProductionChannel, importProductionSource, listProductionChannels, listProductionSources } from "../packages/pipeline/src/production-library.ts";
import { loadResearch } from "../packages/pipeline/src/research.ts";
import { estimateWordTimings, toSrt } from "../packages/pipeline/src/timing.ts";
import { probeDurationMs } from "../packages/pipeline/src/media.ts";
import { auditRenderedVideo } from "../packages/video/src/render-audit.ts";
import { renderEpisode, renderStills } from "../packages/video/src/render.ts";

const out = resolve(process.argv[2] ?? ".tmp/knowledge-content-factory/render-smoke");
const withVoice = process.argv.includes("--vieneu");
const root = join(out, "public");
await mkdir(root, { recursive: true });
const store = new FsAssetStore(root);
const channel = (await listProductionChannels(store)).find(({ name }) => name === "Learning Notes") ?? await createProductionChannel(store, { name: "Learning Notes", audience: "First-time learners", language: "en" });
const sample = [
  { heading: "Recall", narration: "Close your notes and write one sentence from memory before you check the page.", color: "#82e4ce" },
  { heading: "Check", narration: "Open your notes and mark one detail you left out. Make that detail your next question.", color: "#f9ce87" },
  { heading: "Try again", narration: "Write a new example with the same idea. Explain which parts of the idea appear in your example.", color: "#a9bbfc" },
];
const fixtureFlag = process.argv.indexOf("--fixture");
const fixture = fixtureFlag < 0 ? undefined : JSON.parse(await readFile(process.argv[fixtureFlag + 1]!, "utf8")) as {
  long: typeof sample; shorts: typeof sample;
};
if (fixture && (!withVoice || !fixture.long.length || fixture.shorts.length !== 3)) throw new Error("Acceptance fixtures require narration and three independent Shorts.");
const material = fixture ? [...fixture.long, ...fixture.shorts] : sample;

const previous = (await listProductionSources(store, channel.id)).find(({ title }) => title === "An exercise in three steps");
const doc = await importProductionSource(store, channel.id, {
  id: previous?.id,
  title: "An exercise in three steps", kind: "text", rights: "Original smoke-test fixture", approved: true,
}, new TextEncoder().encode(material.map(({ narration }) => narration).join("\n")));
const episode = await createProductionEpisode(store, channel.id, { topic: `Recall, check, and try again — ${doc.revision.slice(0, 8)}`, sources: [{ id: doc.id, revision: doc.revision }] });
const evidence = await loadResearch(store, episode.id);
if (!evidence.sources.some((source) => source.provenance && source.excerpt.includes(material[0]!.narration.slice(0, 65)))) throw new Error("The source failed provenance verification.");
await writeFile(join(out, "evidence.json"), JSON.stringify(evidence.sources, null, 2));

const ledger = new InMemoryLedger();
const gateway = new MediaGateway({ providers: createProvidersFromEnv(process.env).providers, ledger, store });
const fps = fixture ? 8 : 12;
const inputs: { from: number; duration: number; key?: string; words: WordTiming[] }[] = [];
for (const [index, scene] of material.entries()) {
  let frames = fps * 2;
  const from = inputs.reduce((sum, input) => sum + input.duration, 0);
  if (!withVoice) {
    inputs.push({ from, duration: frames, words: [] });
    continue;
  }
  const voice = await gateway.generate({ capability: "tts", quality: "standard", text: scene.narration, language: "en" }, {
    policy: { tier: "economy" }, production: { profile: episode.input.production!, episodeId: episode.id, stage: "voice", sceneId: `s${index + 1}` },
  });
  const key = voice.files[0]!.key;
  const bytes = await store.get(key);
  if (!bytes) throw new Error("VieNeu audio artifact missing.");
  const ms = await probeDurationMs(bytes, "wav");
  frames = Math.ceil(ms / 1000 * fps) + 2;
  inputs.push({ from, duration: frames, key, words: estimateWordTimings(scene.narration, ms) });
  console.log(JSON.stringify({ narration: index + 1, seconds: ms / 1000, provider: voice.providerId }));
}

async function render(label: string, indices: number[], vertical: boolean) {
  let from = 0;
  const captions: WordTiming[] = [];
  const audio = [];
  const visuals = [];
  for (const index of indices) {
    const { heading, color } = material[index]!;
    const { duration, key, words } = inputs[index]!;
    const vector = VectorShot.parse({
      layers: index === 2 ? [] : [{ asset: "guide", x: 960, y: 770, height: 350 }],
      texts: [{ text: heading, x: 960, y: 185, style: "title", color }],
      ...(index === 2 ? { three: [{ preset: "orbital_rings", x: 960, y: 590, size: 500 }] } : {}),
    });
    visuals.push({ shotId: `s${index + 1}-sh1`, assetUrl: "", kind: "motion_graphic", fromFrame: from, durationInFrames: duration, vector, portraitLayout: vertical, world: index === 1 });
    if (key) audio.push({ role: "voice", assetUrl: key, fromFrame: from, durationInFrames: duration, volume: 1 });
    captions.push(...words.map((word) => ({ ...word, startMs: Math.round(word.startMs + 1000 * from / fps), endMs: Math.round(word.endMs + 1000 * from / fps) })));
    from += duration;
  }
  const timeline = Timeline.parse({
    episodeId: label, lang: "en", fps, width: vertical ? 288 : 512, height: vertical ? 512 : 288,
    durationInFrames: from, palette: ["#0d192c", "#234463", "#f0f7fd"], visuals, audio, captions, speech: captions,
    vectorAssets: { guide: { id: "guide", kind: "character", width: 400, height: 600,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600" viewBox="0 0 400 600"><g id="body"><path d="M116 375 Q200 304 284 375 L327 563 H73Z" fill="#396789"/><path d="M110 462 H290 L276 561 H124Z" fill="#8edacb"/></g><g id="head"><circle cx="200" cy="225" r="114" fill="#e8ab83"/><path d="M88 209 Q98 88 200 93 Q302 94 312 209 Q274 183 239 155 Q168 205 88 209Z" fill="#222f49"/><g id="eyes" fill="#222f49"><circle cx="157" cy="229" r="8"/><circle cx="243" cy="229" r="8"/></g><path id="mouth" d="M170 278 Q200 301 230 278" fill="none" stroke="#714235" stroke-width="6" stroke-linecap="round"/></g></svg>' } },
  });
  if (fixture) {
    const sec = from / fps;
    if (vertical ? sec < 30 || sec > 60 : sec < 480 || sec > 900) {
      throw new Error(`${label}: fixture did not meet its duration bounds (${sec.toFixed(1)} seconds)`);
    }
  }
  const outputPath = join(out, `${label}.mp4`);
  let progress = -1;
  await renderEpisode({ timeline, publicDir: root, outputPath, concurrency: 2, onProgress: (fraction) => {
    const step = Math.floor(fraction * 10);
    if (step !== progress) {
      progress = step;
      console.log(JSON.stringify({ render: label, percent: step * 10 }));
    }
  } });
  if (withVoice) await writeFile(join(out, `${label}.srt`), toSrt(captions));
  const audit = await auditRenderedVideo(outputPath, timeline.visuals.map((v) => ({ id: v.shotId, startSec: v.fromFrame / fps,
    endSec: (v.fromFrame + v.durationInFrames) / fps })));
  await writeFile(join(out, `${label}.audit.json`), JSON.stringify(audit, null, 2));
  if (audit.checks.some(({ status }) => status === "failed")) throw new Error(`Technical QC failed for ${label}.`);
  await renderStills({ timeline, publicDir: root, outDir: out, frames: { [`${label}-review`]: Math.min(from - 1, fps) } });
  console.log(JSON.stringify({ outputPath, width: audit.width, height: audit.height, sec: audit.durationSec, voice: withVoice }));
}
const longIndices = fixture ? fixture.long.map((_, i) => i) : [0, 1, 2];
const label = fixture ? "acceptance" : "smoke";
if (fixture) {
  const durations = [longIndices.reduce((sum, i) => sum + inputs[i]!.duration / fps, 0),
    ...fixture.shorts.map((_, i) => inputs[fixture.long.length + i]!.duration / fps)];
  await writeFile(join(out, "durations.json"), JSON.stringify(durations));
  if (durations[0]! < 480 || durations[0]! > 900 || durations.slice(1).some((seconds) => seconds < 30 || seconds > 60)) {
    throw new Error(`Acceptance fixture narration durations outside target: ${durations.join(", ")} seconds`);
  }
}
await render(`landscape-${label}`, longIndices, false);
for (let i = 0; i < 3; i++) await render(`portrait-${label}-${i + 1}`, [fixture ? fixture.long.length + i : i], true);
await writeFile(join(out, "costs.json"), JSON.stringify(ledger.entries, null, 2));
