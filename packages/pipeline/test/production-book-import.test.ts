import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect } from "vitest";
import { strToU8, zipSync } from "fflate";
import { FsAssetStore, putJson } from "@ys/storage";
import { extractEpub, pdfChapters } from "../src/production-book-import.ts";
import { createProductionChannel, importProductionSource, loadBookChapters } from "../src/production-library.ts";

it("reads EPUB files in spine order and separates headings within a spine item", () => {
  const bytes = zipSync({
    mimetype: strToU8("application/epub+zip"),
    "META-INF/container.xml": strToU8('<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>'),
    "OPS/book.opf": strToU8('<package><manifest><item id="b" href="second" media-type="application/xhtml+xml"/><item id="a" href="first%20part.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>'),
    "OPS/second": strToU8("<html><body><h1>Three</h1><p>Gamma.</p></body></html>"),
    "OPS/extra.xhtml": strToU8("<p>Metadata appendix outside spine</p>"),
    "OPS/first part.xhtml": strToU8("<html><body><h1>One</h1><p>Alpha.</p><h1>Two</h1><p>Beta.</p></body></html>"),
  });
  const chapters = extractEpub(bytes, 10000);
  expect(chapters.map((s) => s.title)).toEqual(["One", "Two", "Three"]);
  expect(chapters[1]).toMatchObject({ locator: "OPS/first part.xhtml", text: expect.stringContaining("Beta.") });
  expect(chapters[1]!.text).not.toContain("Alpha.");
});

it("groups labelled PDF chapters across pages and preserves mid-page boundaries", () => {
  const chapters = pdfChapters([
    { locator: "page 1", text: "Introduction\nChương 1: Học\nPractice" },
    { locator: "page 2", text: "Recall\nChapter II\nReview" },
  ]);
  expect(chapters).toEqual([
    { locator: "page 1", title: "page 1", text: "Introduction" },
    { locator: "page 1–page 2", title: "Chương 1: Học", text: "Chương 1: Học\nPractice\nRecall" },
    { locator: "page 2", title: "Chapter II", text: "Chapter II\nReview" },
  ]);
});

function textPdf(pages: number) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${4 + 2 * i} 0 R`).join(" ")}] /Count ${pages} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  for (let i = 0; i < pages; i++) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    const stream = `BT /F1 16 Tf 50 700 Td (Material on leaf ${i + 1}) Tj ET\n`;
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}endstream`);
  }
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((value, i) => {
    const start = pdf.length;
    pdf += `${i + 1} 0 obj\n${value}\nendobj\n`;
    return start;
  });
  const startxref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  return Buffer.from(pdf + `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${startxref}\n%%EOF\n`);
}

it("imports 301 physical PDF pages and preserves the last page in the chapter input", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ys-long-book-"));
  try {
    const store = new FsAssetStore(dir);
    const channel = await createProductionChannel(store, { name: "Books", language: "en", audience: "Readers" });
    const input = { title: "Reference", kind: "pdf", rights: "authored" };
    const bytes = textPdf(301);
    const revision = createHash("sha256").update(JSON.stringify(input)).update(bytes).digest("hex");
    const id = "previous-book";
    await putJson(store, `channels/${channel.id}/sources/${id}/${revision}.json`, {
      ...input, id, revision, importedAt: new Date().toISOString(),
      sections: [{ locator: "page 300", text: "Material on leaf 300" }],
    });
    await expect(loadBookChapters(store, channel.id, { id, revision })).rejects.toThrow("Re-import");
    const source = await importProductionSource(store, channel.id, { ...input, id, approved: true }, bytes);
    expect(source.revision).not.toBe(revision);
    const chapters = await loadBookChapters(store, channel.id, source);
    expect(chapters.at(-1)?.text).toContain("Material on leaf 301");
    expect(chapters.at(-1)?.locator).toBe("page 297–page 301");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
