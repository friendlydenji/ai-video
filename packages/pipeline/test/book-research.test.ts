import { expect, it } from "vitest";
import { summarizeChapter } from "../src/book-research.ts";

it("reads every passage in original order before recursively combining summaries", async () => {
  const text = "begin " + "middle ".repeat(2200) + "unique ending";
  const passages: string[] = [];
  let combinations = 0;
  const summary = await summarizeChapter(text, async (mode, input) => {
    if (mode === "read") {
      passages.push(input);
      return `p${passages.length}`;
    }
    combinations++;
    return input.replaceAll("\n", " ");
  });
  expect(passages.join("")).toBe(text);
  expect(passages.every(passage => passage.length <= 4800)).toBe(true);
  expect(combinations).toBeGreaterThan(1);
  expect(summary).toContain("p1");
  expect(summary).toContain(`p${passages.length}`);
});
