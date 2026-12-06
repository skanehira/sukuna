import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { projectCandidates } from "./start-modal";

const word = fc.string({ unit: fc.constantFrom("a", "A", "b", "B", "-"), maxLength: 4 });
const names = fc.uniqueArray(word, { maxLength: 12 });
const contains = (name: string, text: string) => name.toLowerCase().includes(text.toLowerCase());
const rank = (name: string, text: string) => {
  const lower = name.toLowerCase();
  const query = text.toLowerCase();
  return lower === query ? 0 : lower.startsWith(query) ? 1 : 2;
};

test.prop([names, word])(
  "候補はどれも、欄の文字を大文字と小文字を区別せずに名前に含む",
  (all, text) => {
    expect(projectCandidates(all, text).every((name) => contains(name, text))).toBe(true);
  },
);

test.prop([names, word])("欄の文字を含む名前は、どれも候補に入る", (all, text) => {
  const candidates = projectCandidates(all, text);
  expect(
    all.filter((name) => contains(name, text)).every((name) => candidates.includes(name)),
  ).toBe(true);
});

test.prop([names, word])(
  "一致、前方一致、それ以外の順に並び、同じ組の中は渡した並びの順を保つ",
  (all, text) => {
    const candidates = projectCandidates(all, text);
    const keys = candidates.map((name) => [rank(name, text), all.indexOf(name)]);
    const sorted = [...keys].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    expect(keys).toEqual(sorted);
  },
);
