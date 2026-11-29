import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { RIGHT_WIDTH, shownRightWidth } from "./right-width";

const rem = (max: number) => fc.integer({ min: 0, max: max * 16 }).map((px) => px / 16);
const tree = fc.constantFrom(0, 15);

test.prop([tree, rem(200), rem(200)])(
  "下限と上限のあいだの覚えた幅は、そのまま出す幅になる",
  (treeWidth, above, room) => {
    const width = RIGHT_WIDTH.min + above;
    const row = treeWidth + RIGHT_WIDTH.mainMin + width + room;
    expect(shownRightWidth(width, row, treeWidth)).toBe(width);
  },
);

test.prop([tree, rem(200), rem(200)])(
  "範囲の外の覚えた幅は、近い方の端 (16rem か、主のウィンドウに 30rem を残す幅) になる",
  (treeWidth, room, offset) => {
    const upper = RIGHT_WIDTH.min + room;
    const row = treeWidth + RIGHT_WIDTH.mainMin + upper;
    expect([
      shownRightWidth(upper + offset + 1 / 16, row, treeWidth),
      shownRightWidth(RIGHT_WIDTH.min - offset - 1 / 16, row, treeWidth),
    ]).toEqual([upper, RIGHT_WIDTH.min]);
  },
);

test.prop([tree, rem(400), rem(RIGHT_WIDTH.min)])(
  "上限が 16rem より小さい段では、覚えた幅によらず 16rem を出す",
  (treeWidth, width, upper) => {
    fc.pre(upper < RIGHT_WIDTH.min);
    const row = treeWidth + RIGHT_WIDTH.mainMin + upper;
    expect(shownRightWidth(width, row, treeWidth)).toBe(RIGHT_WIDTH.min);
  },
);
