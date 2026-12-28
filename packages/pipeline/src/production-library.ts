import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList } from "node:net";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { extractEpub, pdfChapters, type BookChapter } from "./production-book-import.ts";
import { ProductionBudget, ProductionId, ProductionOverrides, ProductionProfile, type ResearchSource } from "@ys/core";
import { CINEMATIC_PHOTO, stylePackOf } from "@ys/core/styles";
import { getJson, putJson, type AssetStore } from "@ys/storage";

export const sourceLimit = 12 * 1024 * 1024;
const extractedLimit = 2 * 1024 * 1024;
const Channel = z.object({
  id: ProductionId,
  name: z.string().trim().min(1).max(120),
  audience: z.string().trim().min(1).max(300),
  language: z.enum(["en", "vi"]),
  style: z.string().trim().max(300).default(""),
  presenter: z.string().trim().max(160).optional(),
  voiceId: z.string().trim().max(160).optional(),
  minutes: z.number().int().min(8).max(15).default(10),
  shorts: z.number().int().min(3).max(5).default(3),
  budget: ProductionBudget.default({ episodeVnd: 350_000 }),
  animationTargets: ProductionProfile.shape.animationTargets,
  defaults: ProductionProfile.shape.defaults,
  stages: ProductionProfile.shape.channelStages,
}).strict();
export const ChannelInput = Channel.omit({ id: true });
export const EpisodeProductionOptions = z.object({
  topic: z.string().trim().min(1).max(300),
  sources: z.array(z.object({ id: ProductionId, revision: z.string().regex(/^[a-f0-9]{64}$/) })).max(12).default([]),
  overrides: ProductionOverrides.optional(),
  allowPaidDataSharing: z.boolean().default(false),
  localOnly: z.boolean().default(true),
  render3d: z.boolean().default(false),
  motionMode: z.enum(["vector", "still"]).default("vector"),
  stylePack: z.string().refine((id) => Boolean(stylePackOf(id)), "Unknown style pack.").optional(),
}).strict().refine((o) => o.stylePack !== CINEMATIC_PHOTO || o.motionMode === "still",
  "Choose still images for cinematic photography.").refine((o) => !o.render3d || o.motionMode === "vector",
  "3D rendering requires vector mode.");
export type ProductionChannel = z.infer<typeof Channel>;

export async function createProductionChannel(store: AssetStore, input: unknown): Promise<ProductionChannel> {
  const channel = Channel.parse({ ...ChannelInput.parse(input), id: randomUUID() });
  await putJson(store, `channels/${channel.id}/settings.json`, channel);
  return channel;
}

export async function loadProductionChannel(store: AssetStore, id: string): Promise<ProductionChannel> {
  const record = await getJson(store, `channels/${ProductionId.parse(id)}/settings.json`);
  if (!record) throw new Error("Production channel not found.");
  return Channel.parse(record);
}

export async function listProductionChannels(store: AssetStore): Promise<ProductionChannel[]> {
  const keys = (await store.list("channels/")).filter((key) => /^channels\/[^/]+\/settings\.json$/.test(key));
  return Promise.all(keys.map((key) => loadProductionChannel(store, key.split("/")[1]!)));
}

const SourceKind = z.enum(["pdf", "epub", "text", "markdown", "url", "topic"]);
export const SourceImport = z.object({
  id: ProductionId.optional(),
  title: z.string().trim().min(1).max(240),
  kind: SourceKind,
  rights: z.string().trim().min(1).max(300),
  approved: z.literal(true),
  url: z.string().max(2048).optional(),
}).strict();
const Section = z.object({ locator: z.string(), text: z.string(), title: z.string().optional() });
const Source = SourceImport.omit({ id: true, approved: true }).extend({
  id: ProductionId, revision: z.string().regex(/^[a-f0-9]{64}$/), importedAt: z.string(), extractionVersion: z.literal(2).optional(), sections: z.array(Section),
});
type Source = z.infer<typeof Source>;

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blocked.addSubnet(net, prefix);

export function validatePublicSourceUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.port || url.username || url.password ||
      !url.hostname.includes(".") || url.hostname.endsWith(".") || blocked.check(url.hostname)) {
    throw new Error("Source URLs must use public HTTPS without credentials or a custom port.");
  }
  url.hash = "";
  return url;
}

async function downloadSource(url: URL): Promise<{ bytes: Buffer; html: boolean }> {
  const ip = await lookup(url.hostname, { family: 4, all: true });
  if (!ip.length || ip.some(({ address }) => blocked.check(address))) throw new Error("Source hostname resolved outside public IPv4.");
  return new Promise((resolve, reject) => {
    const req = request(url, {
      family: 4, agent: false, signal: AbortSignal.timeout(20_000),
      lookup: (_host, _flags, callback) => callback(null, ip[0]!.address, 4),
      headers: { Accept: "text/html,text/plain,text/markdown", "Accept-Encoding": "identity" },
    }, (res) => {
      const type = res.headers["content-type"]?.split(";")[0]?.trim();
      if (res.statusCode !== 200 || !["text/html", "text/plain", "text/markdown"].includes(type ?? "")) {
        res.destroy();
        reject(new Error("Source must serve public HTML or plain text directly with HTTP 200."));
        return;
      }
      const parts: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > extractedLimit) res.destroy(new Error("Remote source exceeds the text size limit."));
        else parts.push(chunk);
      });
      res.on("end", () => resolve({ bytes: Buffer.concat(parts), html: type === "text/html" }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const textOfMarkup = (text: string) => text
  .replace(/<!--[^]*?-->/g, "")
  .replace(/<(script|style|head|template|svg)\b[^>]*>[^]*?<\/\1\s*>/gi, "")
  .replace(/<\/?(?:p|div|li|section|article|h[1-6]|br)\b[^>]*>/gi, "\n")
  .replace(/<[^>]*>/g, "")
  .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " })[name]!);

async function extractSource(kind: Source["kind"], bytes: Uint8Array, webpage: boolean): Promise<z.infer<typeof Section>[]> {
  if (kind === "pdf") {
    if (Buffer.from(bytes.subarray(0, 5)).toString() !== "%PDF-") throw new Error("Invalid PDF header.");
    const dir = await mkdtemp(join(tmpdir(), "ys-source-"));
    try {
      const path = join(dir, "input.pdf");
      await writeFile(path, bytes, { mode: 0o600 });
      const { stdout } = await promisify(execFile)("pdftotext", ["-enc", "UTF-8", path, "-"], {
        timeout: 20_000, maxBuffer: extractedLimit, windowsHide: true,
      });
      return stdout.split("\f").map((text, index) => ({ text, locator: `page ${index + 1}` }));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  if (kind === "epub") return extractEpub(bytes, extractedLimit);
  return [{ text: webpage ? textOfMarkup(decode(bytes)) : decode(bytes), locator: kind === "url" ? "web text" : "text" }];
}

const sourcePath = (channel: string, id: string, revision: string) => `channels/${ProductionId.parse(channel)}/sources/${ProductionId.parse(id)}/${revision}.json`;
export async function importProductionSource(store: AssetStore, channel: string, data: unknown, upload?: Uint8Array): Promise<Omit<Source, "sections">> {
  await loadProductionChannel(store, channel);
  const { id = randomUUID(), approved: _approved, ...input } = SourceImport.parse(data);
  if (input.kind !== "url" && input.url) throw new Error("Only URL imports accept a web address.");
  const url = input.kind === "url" ? validatePublicSourceUrl(input.url ?? "") : undefined;
  const remote = url && await downloadSource(url);
  const bytes = remote ? remote.bytes : upload;
  if (!bytes || bytes.length === 0 || bytes.length > sourceLimit) throw new Error("Upload a nonempty source within the 12 MiB limit.");
  const sections = (await extractSource(input.kind, bytes, remote ? remote.html : false))
    .filter(({ text }) => text.trim());
  if (!sections.length || sections.some(({ text }) => text.includes("\0")) ||
      sections.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0) > extractedLimit) throw new Error("No valid text within the extraction limit.");
  const book = input.kind === "epub" || input.kind === "pdf";
  const revision = createHash("sha256").update(book ? "book-extraction-v2:" : "").update(JSON.stringify(input)).update(bytes).digest("hex");
  const metadata = { ...input, ...(book ? { extractionVersion: 2 as const } : {}), url: url?.href, id, revision, importedAt: new Date().toISOString() };
  const path = sourcePath(channel, id, revision);
  const previous = await getJson<Source>(store, path);
  if (previous) {
    const { sections: _sections, ...result } = Source.parse(previous);
    return result;
  }
  await putJson(store, path, { ...metadata, sections });
  return metadata;
}

export async function loadBookChapters(
  store: AssetStore, channel: string, reference: { id: string; revision: string },
): Promise<BookChapter[]> {
  const revision = Source.shape.revision.parse(reference.revision);
  const doc = Source.parse(await getJson(store, sourcePath(channel, reference.id, revision)));
  if (doc.kind === "pdf") {
    if (!doc.extractionVersion && doc.sections.some((s) => s.locator === "page 300")) {
      throw new Error("Re-import this PDF and select its new revision to read beyond the old 300-page limit.");
    }
    return pdfChapters(doc.sections);
  }
  if (doc.kind !== "epub") return [];
  return doc.sections.map((s) => ({ ...s, title: s.title ?? s.locator }));
}

export async function listProductionSources(store: AssetStore, channel: string) {
  const prefix = `channels/${ProductionId.parse(channel)}/sources/`;
  const keys = (await store.list(prefix)).filter((key) => /^[\w-]+\/[a-f0-9]{64}\.json$/.test(key.slice(prefix.length)));
  return Promise.all(keys.map(async (key) => {
    const { sections: _sections, ...metadata } = Source.parse(await getJson(store, key));
    return metadata;
  }));
}

const tokens = (text: string) => new Set(text.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]{3,}/gu) ?? []);
export async function retrieveProductionEvidence(
  store: AssetStore, channel: string, references: z.infer<typeof EpisodeProductionOptions>["sources"], topic: string,
): Promise<ResearchSource[]> {
  const terms = tokens(topic);
  const cards: { score: number; source: ResearchSource }[] = [];
  for (const { id, revision } of references) {
    const doc = Source.parse(await getJson(store, sourcePath(channel, id, revision)));
    if (doc.kind === "topic") continue;
    for (const [sectionIndex, { locator, text }] of doc.sections.entries()) {
      for (let start = 0; start < text.length;) {
        const proposed = Math.min(text.length, start + 1100);
        const nearby = text.lastIndexOf(" ", proposed);
        const end = proposed < text.length && nearby > start + 750 ? nearby + 1 : proposed;
        const chunk = text.slice(start, end);
        const excerpt = chunk.trim();
        if (excerpt) {
          const offset = start + chunk.indexOf(excerpt);
          const sourceId = `evidence-${createHash("sha256").update(JSON.stringify([id, revision, sectionIndex, offset])).digest("hex").slice(0, 24)}`;
          const excerptTerms = tokens(excerpt);
          const score = [...terms].filter((term) => excerptTerms.has(term)).length;
          const source = {
            id: sourceId, title: doc.title, url: doc.url ?? "", publisher: "", date: "", excerpt,
            locator: `${locator}, chars ${offset}–${offset + excerpt.length}`.slice(0, 300), recordedAt: doc.importedAt,
            origin: "editor" as const, provenance: { sourceId: id, revision, rights: doc.rights, section: sectionIndex, start: offset, end: offset + excerpt.length },
          };
          cards.push({ score, source });
        }
        start = end;
      }
    }
  }
  return cards.sort((a, b) => b.score - a.score).slice(0, 80).map(({ source }) => source);
}
