import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import type { LineInfo } from "../buffer/line";
import { canPlaceCursor } from "../buffer/no-cursor";
import { searchLine, stepLines } from "./motions";

const line = fc.oneof(
  fc.constant<LineInfo>({ kind: "text", text: "本文" }),
  fc.constant<LineInfo>({ kind: "colhead", text: "列" }),
  fc.constant<LineInfo>({ kind: "text", text: "  " }),
  fc.constant<LineInfo>({ kind: "heading", text: "見出し" }),
  fc.constant<LineInfo>({ kind: "menu", text: "操作" }),
  fc.constant<LineInfo>({ kind: "menu", text: "操作", group: "a" }),
);
const lines = fc
  .array(line, { minLength: 1, maxLength: 30 })
  .filter((all) => all.some(canPlaceCursor));
const placeable = (all: LineInfo[]) =>
  all.flatMap((value, index) => (canPlaceCursor(value) ? [index] : []));

test.prop([
  lines.chain((all) => fc.tuple(fc.constant(all), fc.constantFrom(...placeable(all)))),
  fc.integer({ min: -40, max: 40 }),
])(
  "回数だけ進むと、ボタンの並びを 1 行と数えて置ける行を回数だけ進み、端を越えると端の置ける行に止まる",
  ([all, cursor], count) => {
    const follows = (index: number) =>
      all[index].kind === "menu" &&
      all[index - 1]?.kind === "menu" &&
      all[index - 1].group === all[index].group;
    const order = placeable(all).filter((index) => !follows(index));
    let first = cursor;
    while (follows(first)) first -= 1;
    const at = order.indexOf(first);
    const expected = order[Math.min(order.length - 1, Math.max(0, at + count))];
    expect(stepLines(all, cursor, count)).toBe(expected);
  },
);

const word = fc.constantFrom("alpha", "Beta", "gamma", "BETA", "beta");
test.prop([
  fc.array(word, { minLength: 1, maxLength: 12 }),
  fc.nat(),
  fc.constantFrom("beta", "Beta"),
])(
  "検索は始めた行の次から探して端で反対の端へ回り、語に大文字があるときだけ大文字と小文字を区別する",
  (texts, start, query) => {
    const from = start % texts.length;
    const matches = (text: string) =>
      query === query.toLowerCase() ? text.toLowerCase().includes(query) : text.includes(query);
    const order = texts.map((_, offset) => (from + 1 + offset) % texts.length);
    const found = order.find((index) => matches(texts[index]));
    expect(searchLine(texts, from, query, 1)).toEqual(
      found === undefined ? null : { index: found, wrapped: found <= from },
    );
  },
);
