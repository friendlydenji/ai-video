import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { ProductionId } from "@ys/core";
import type { AssetStore } from "@ys/storage";
import { EpisodeRepo, invalidateFrom, reviewAgain } from "./actions.ts";
import { acquireLock } from "./lock.ts";

export async function attachProductionAudio(store: AssetStore, id: string, input: {
  bytes: Uint8Array; type: string; role: "music" | "sfx"; startSec: number; volume: number; rights: string;
}): Promise<void> {
  ProductionId.parse(id);
  const { bytes, type, role, startSec, volume, rights } = input;
  if (!["music", "sfx"].includes(role) || !Number.isFinite(startSec) || startSec < 0 || startSec > 900 ||
      !Number.isFinite(volume) || volume < 0 || volume > 1 || !rights.trim() || rights.length > 300 ||
      !bytes.length || bytes.length > 12 * 1024 * 1024 || !["audio/mpeg", "audio/wav", "audio/x-wav"].includes(type)) {
    throw new Error("Provide a rights-cleared WAV or MP3, its start time and volume.");
  }
  const extension = type === "audio/mpeg" ? "mp3" : "wav";
  const dir = await mkdtemp(join(tmpdir(), "ys-input-audio-"));
  let durationMs: number;
  try {
    const file = join(dir, `audio.${extension}`);
    await writeFile(file, bytes);
    const { stdout } = await promisify(execFile)("ffprobe", [
      "-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", file,
    ], { timeout: 10_000, maxBuffer: 32_768, windowsHide: true });
    const info = JSON.parse(stdout) as { format?: { duration?: string }; streams?: { codec_type?: string }[] };
    if (info.streams?.length !== 1 || info.streams[0]?.codec_type !== "audio") throw new Error("Upload a single audio track.");
    durationMs = Math.round(Number(info.format?.duration) * 1000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 900_000) throw new Error("Unsupported audio duration.");
  const key = `assets/production-audio/${id}/${createHash("sha256").update(bytes).digest("hex")}.${extension}`;
  const repo = new EpisodeRepo(store);
  const release = await acquireLock(store, id);
  try {
    const state = await repo.load(id);
    if (!state.input.production) throw new Error("Production episode not found.");
    const tracks = (state.productionAudio ??= []);
    if (tracks.length >= 16) throw new Error("The episode already has 16 imported audio tracks.");
    await store.put(key, bytes, type);
    tracks.push({ key, role, startSec, durationMs, volume, rights });
    reviewAgain(state);
    invalidateFrom(state, "timeline");
    await repo.save(state);
  } finally {
    await release();
  }
}
