import { loopbackServiceUrl } from "@ys/core";
import type { GenerateContext, GenerationRequest, ProviderAdapter } from "../types.ts";

const sampleRate = 24_000;

function pcmAsWave(pcm: Buffer): Uint8Array {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export class VieNeuTtsAdapter implements ProviderAdapter {
  readonly id = "vieneu:tts";
  readonly local = true;
  readonly capabilities = ["tts"] as const;
  readonly limits = { languages: ["en", "vi"], requiresVoiceId: false };
  readonly qualityPrior = 0.75;
  readonly price = { unit: "free" } as const;
  private readonly baseUrl: string;

  constructor(url: string, readonly revision: string, private readonly token?: string) {
    this.baseUrl = loopbackServiceUrl(url);
  }

  async generate(req: GenerationRequest, ctx: GenerateContext) {
    if (!req.text?.trim() || req.text.length > 20_000) throw new Error("VieNeu requires 1–20,000 narration characters.");
    const timeout = AbortSignal.timeout(600_000);
    const headers = { "Content-Type": "application/json", ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}) };
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
    const response = await ctx.fetch(`${this.baseUrl}/v1/audio/speech`, {
      method: "POST", signal, redirect: "error", headers,
      body: JSON.stringify({
        model: "vieneu-v3-turbo", input: req.text, voice: req.voiceId || undefined,
        response_format: "pcm", stream_format: "audio", sample_rate: sampleRate,
      }),
    });
    if (!response.ok) throw new Error(`VieNeu speech returned HTTP ${response.status}. Check the installed server and voice preset.`);
    const mime = response.headers.get("content-type") ?? "";
    if (!/^(audio\/|application\/octet-stream)/i.test(mime)) throw new Error("VieNeu did not return PCM audio.");
    const pcm = Buffer.from(await response.arrayBuffer());
    if (!pcm.length || pcm.length % 2 || pcm.length > sampleRate * 2 * 60 * 30) throw new Error("Invalid VieNeu PCM data.");
    return { files: [{ bytes: pcmAsWave(pcm), mimeType: "audio/wav" }] };
  }
}
