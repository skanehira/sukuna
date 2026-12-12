import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { historyExcerpt, searchHistory } from "./history";

test.prop([fc.integer({ min: 0, max: 4_000 }), fc.integer({ min: 0, max: 4_000 })])(
  "長い発言の一致位置から読み、次の位置をたどると Unicode 文字が欠けずに末尾まで読める",
  (prefix, suffix) => {
    const text = "😀".repeat(prefix) + "決定" + "𠮷".repeat(suffix);
    const message = { seq: 7, speaker: "AI" as const, text };
    const { matches } = searchHistory([message], "決定");
    const start = Math.max(0, prefix - 80);
    const points = Array.from(text);
    expect(matches).toEqual([
      {
        ...message,
        text: points.slice(start, start + 320).join(""),
        ...(start > 0 && { offset: start }),
        ...(points.length > start + 320 && { nextOffset: start + 320 }),
      },
    ]);
    let page = historyExcerpt(message, matches[0].offset);
    let result = page.text;
    while (page.nextOffset !== undefined) {
      expect(page.nextOffset).toBe((page.offset ?? 0) + 2_000);
      expect(page.nextOffset).toBeLessThan(points.length);
      page = historyExcerpt(message, page.nextOffset);
      result += page.text;
    }
    expect(result).toBe(points.slice(start).join(""));
  },
);
