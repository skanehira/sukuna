import { describe, expect, it } from "vite-plus/test";
import { columnEdge, followCursor, horizontal, outerColumn, vertical } from "./board-cursor";

describe("ボードのカーソルの移動", () => {
  it.each([
    ["j で同じカラムの次のカードへ", [3], { column: 0, index: 0 }, 1, { column: 0, index: 1 }],
    ["k で同じカラムの前のカードへ", [3], { column: 0, index: 2 }, -1, { column: 0, index: 1 }],
    [
      "回数がカラムの端を越えると最後のカードで止まる",
      [3],
      { column: 0, index: 1 },
      5,
      { column: 0, index: 2 },
    ],
    [
      "回数が先頭を越えると最初のカードで止まる",
      [3],
      { column: 0, index: 1 },
      -5,
      { column: 0, index: 0 },
    ],
  ] as const)("%s", (_, shape, at, delta, expected) => {
    expect(vertical(shape, at, delta)).toEqual(expected);
  });
  it.each([
    ["l で右のカラムの同じ番目へ", [3, 3], { column: 0, index: 1 }, 1, 1, { column: 1, index: 1 }],
    ["h で左のカラムの同じ番目へ", [3, 3], { column: 1, index: 2 }, -1, 1, { column: 0, index: 2 }],
    [
      "同じ番目が無ければそのカラムの最後のカードへ",
      [3, 1],
      { column: 0, index: 2 },
      1,
      1,
      { column: 1, index: 0 },
    ],
    [
      "カードの無いカラムを飛ばす",
      [1, 0, 2],
      { column: 0, index: 0 },
      1,
      1,
      { column: 2, index: 0 },
    ],
    [
      "回数の分だけカードのあるカラムを移る",
      [1, 0, 1, 1],
      { column: 0, index: 0 },
      1,
      2,
      { column: 3, index: 0 },
    ],
    [
      "回数が端を越えると端のカラムで止まる",
      [1, 1, 1],
      { column: 0, index: 0 },
      1,
      9,
      { column: 2, index: 0 },
    ],
    ["右の端のカラムでは止まる", [1, 1, 0], { column: 1, index: 0 }, 1, 1, { column: 1, index: 0 }],
  ] as const)("%s", (_, shape, at, direction, count, expected) => {
    expect(horizontal(shape, at, direction, count)).toEqual(expected);
  });
  it.each([
    [
      "0 でカードのある最初のカラムの同じ番目へ",
      [0, 1, 3, 3],
      { column: 3, index: 2 },
      false,
      { column: 1, index: 0 },
    ],
    [
      "$ でカードのある最後のカラムの同じ番目へ",
      [2, 3, 0],
      { column: 0, index: 1 },
      true,
      { column: 1, index: 1 },
    ],
  ] as const)("%s", (_, shape, at, last, expected) => {
    expect(outerColumn(shape, at, last)).toEqual(expected);
  });
  it.each([
    ["gg で同じカラムの最初のカードへ", { column: 1, index: 2 }, false, { column: 1, index: 0 }],
    ["G で同じカラムの最後のカードへ", { column: 1, index: 0 }, true, { column: 1, index: 3 }],
  ] as const)("%s", (_, at, last, expected) => {
    expect(columnEdge([2, 4], at, last)).toEqual(expected);
  });
});

describe("読み直したあとのカーソルの置き場所", () => {
  it.each([
    [
      "カードが別のカラムへ移ると、そのカードについて行く",
      [["a", "b"], ["c"]],
      { column: 0, index: 1 },
      [["a"], ["b", "c"]],
      { column: 1, index: 0 },
    ],
    [
      "カードが消えると、同じカラムの同じ番目へ置く",
      [["a", "b", "c"]],
      { column: 0, index: 1 },
      [["a", "c"]],
      { column: 0, index: 1 },
    ],
    [
      "番目がカラムの枚数を超えると最後のカードへ置く",
      [["a", "b"]],
      { column: 0, index: 1 },
      [["a"]],
      { column: 0, index: 0 },
    ],
    [
      "カラムが空になると、左のいちばん近い空でないカラムの同じ番目へ置く",
      [["a", "b"], [], ["c"]],
      { column: 2, index: 0 },
      [["a", "b"], [], []],
      { column: 0, index: 0 },
    ],
    [
      "左に空でないカラムが無ければ、右のいちばん近い空でないカラムの同じ番目へ置く",
      [["a"], [], ["b", "c"]],
      { column: 0, index: 0 },
      [[], [], ["b", "c"]],
      { column: 2, index: 0 },
    ],
    ["カードが 1 枚も無くなると、カーソルを置かない", [["a"]], { column: 0, index: 0 }, [[]], null],
  ] as const)("%s", (_, before, at, after, expected) => {
    expect(followCursor(before, after, at)).toEqual(expected);
  });
});
