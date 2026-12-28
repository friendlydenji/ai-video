import { posix } from "node:path";
import { DOMParser } from "@xmldom/xmldom";
import { unzipSync } from "fflate";

export interface BookSection { locator: string; text: string; title?: string }
export interface BookChapter { locator: string; text: string; title: string }

const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const xml = (text: string, html = false) => new DOMParser({
  errorHandler: { warning() {}, error(message) { throw new Error(String(message)); }, fatalError(message) { throw new Error(String(message)); } },
}).parseFromString(text, html ? "text/html" : "application/xml");

function readEntries(bytes: Uint8Array, select: (name: string) => boolean, limit: number) {
  let size = 0;
  let count = 0;
  return unzipSync(bytes, { filter({ name, originalSize }) {
    if (++count > 2000) throw new Error("Too many EPUB members.");
    if (!select(name)) return false;
    if ((size += originalSize) > limit) throw new Error("EPUB text exceeds the extraction limit.");
    return true;
  } });
}

function epubSections(content: Uint8Array, name: string): BookSection[] {
  const doc = xml(decode(content), true);
  const body = doc.getElementsByTagName("body")[0] ?? doc.documentElement;
  const chapterHeading = body.getElementsByTagName("h1").length ? "h1" : "h2";
  const sections: BookSection[] = [];
  let title = name, buffer: string[] = [];
  const save = () => {
    const text = buffer.join("").trim();
    if (text) sections.push({ title, locator: name, text });
    buffer = [];
  };
  const visit = (node: Node) => {
    if (node.nodeType === 3 || node.nodeType === 4) { buffer.push(node.nodeValue ?? ""); return; }
    if (node.nodeType !== 1) return;
    const tag = (node as Element).localName.toLowerCase();
    if (["head", "style", "script", "template", "svg"].includes(tag)) return;
    if (tag === chapterHeading) {
      save();
      title = node.textContent?.trim().slice(0, 240) || name;
    }
    const block = /^(p|div|br|li|section|article|h[1-6]|tr)$/.test(tag);
    if (block) buffer.push("\n");
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
    if (block) buffer.push("\n");
  };
  visit(body);
  save();
  return sections;
}

export function extractEpub(bytes: Uint8Array, limit: number): BookSection[] {
  const entries = readEntries(bytes, (name) => name === "mimetype" || name === "META-INF/container.xml", limit);
  if (!entries.mimetype || decode(entries.mimetype).trim() !== "application/epub+zip") throw new Error("Invalid EPUB container.");
  const container = entries["META-INF/container.xml"];
  if (!container) {
    const files = readEntries(bytes, (name) => /\.x?html?$/i.test(name), limit);
    return Object.entries(files).flatMap(([name, content]) => epubSections(content, name));
  }
  const opf = xml(decode(container)).getElementsByTagNameNS("*", "rootfile")[0]?.getAttribute("full-path");
  if (!opf) throw new Error("Missing EPUB package path.");
  const metadata = readEntries(bytes, (name) => name === opf, limit)[opf];
  if (!metadata) throw new Error("Missing EPUB package document.");
  const doc = xml(decode(metadata));
  const manifest = new Map(Array.from(doc.getElementsByTagNameNS("*", "item"), (entry) => [entry.getAttribute("id"), entry]));
  const spine = Array.from(doc.getElementsByTagNameNS("*", "itemref")).flatMap((entry) => {
    const item = manifest.get(entry.getAttribute("idref"));
    if (!item) throw new Error("Missing EPUB spine item.");
    if (!["application/xhtml+xml", "text/html"].includes(item.getAttribute("media-type") ?? "")) return [];
    return [posix.join(posix.dirname(opf), decodeURIComponent((item.getAttribute("href") ?? "").split("#")[0]!))];
  });
  const names = new Set(spine);
  const files = readEntries(bytes, (name) => names.has(name), limit);
  return [...names].flatMap((name) => {
    if (!files[name]) throw new Error(`Missing EPUB reading-order document: ${name}`);
    return epubSections(files[name], name);
  });
}

export function pdfChapters(sections: BookSection[]): BookChapter[] {
  const chapters: BookChapter[] = [];
  let parts: string[] = [], title = "", first = "", last = "";
  const flush = () => {
    if (!parts.length) return;
    const locator = first === last ? first : `${first}–${last}`;
    chapters.push({ title: title || locator, locator, text: parts.join("\n").trim() });
    parts = [];
  };
  for (const section of sections) {
    // Group unlabelled pages into short reading ranges until an explicit chapter starts.
    if (!title && parts.length && Number(section.locator.slice(5)) - Number(first.slice(5)) >= 8) flush();
    for (const line of section.text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.length <= 180 && /^(?:chapter|chương|part|phần)\s+(?:\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười)(?=$|[\s:.)–—-])/iu.test(trimmed) && trimmed !== title) {
        flush();
        title = trimmed;
      }
      if (!parts.length) first = section.locator;
      last = section.locator;
      parts.push(trimmed);
    }
  }
  flush();
  return chapters;
}
