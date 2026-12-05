import "../../test/fast-check";
import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { moveTerminal, type TerminalCell, type TerminalRow } from "./terminal-motions";

const cols = 6;
const char = fc.constantFrom("a", "_", "9", ".", "-", " ", "あ", "語");
const row = fc
  .tuple(fc.array(char, { maxLength: 6 }), fc.boolean())
  .map(([chars, wrapped]): TerminalRow => {
    const cells: TerminalCell[] = [];
    for (const value of chars) {
      const wide = /[^\x20-\x7e]/.test(value);
      if (cells.length + (wide ? 2 : 1) > cols) break;
      cells.push({ char: value, width: wide ? 2 : 1 });
      if (wide) cells.push({ char: "", width: 0 });
    }
    while (cells.length < cols) cells.push({ char: "", width: 1 });
    return { wrapped, cells };
  });
const rows = fc
  .array(row, { minLength: 1, maxLength: 8 })
  .map((all) => all.map((value, index) => (index === 0 ? { ...value, wrapped: false } : value)));
const keys = ["h", "l", "j", "k", "w", "b", "e", "0", "^", "$", "gg", "G", "<C-d>", "<C-u>"];

const content = (value: TerminalRow) => {
  let end = 0;
  value.cells.forEach((cell, col) => {
    if (cell.width > 0 && cell.char.trim() !== "") end = col;
  });
  return end;
};
const scenario = rows.chain((all) =>
  fc.record({
    all: fc.constant(all),
    row: fc.nat({ max: all.length - 1 }),
    col: fc.nat({ max: cols - 1 }),
    count: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
  }),
);

test.prop([scenario, fc.constantFrom(...keys)])(
  "どの移動の後も、カーソルは行の中の文字のある桁にあり、全角の文字の 2 つ目のセルに止まらない",
  ({ all, row, col, count }, key) => {
    const moved = moveTerminal(all, { row, col }, key, count, all.length - 1, undefined, 4);
    const point = moved!.point;
    const target = all[point.row];
    expect(point.row >= 0 && point.row < all.length).toBe(true);
    expect(point.col >= 0 && point.col <= content(target)).toBe(true);
    expect(target.cells[point.col].width).not.toBe(0);
  },
);

test.prop([scenario, fc.constantFrom("0", "^", "$", "h", "l")])(
  "0・^・$・h・l は行を変えない",
  ({ all, row, col, count }, key) => {
    expect(moveTerminal(all, { row, col }, key, count, all.length - 1)?.point.row).toBe(row);
  },
);

test.prop([scenario])("w の移動先は、語の頭か、最後の行の最後の文字である", ({ all, row, col }) => {
  const last = all.length - 1;
  const { point } = moveTerminal(all, { row, col }, "w", undefined, last)!;
  const kind = (cell: TerminalCell | undefined) =>
    !cell || cell.char.trim() === ""
      ? "blank"
      : cell.width === 2
        ? "wide"
        : /^[\p{L}\p{N}_]$/u.test(cell.char)
          ? "word"
          : "punct";
  const here = all[point.row].cells[point.col];
  const previousCol = all[point.row].cells
    .slice(0, point.col)
    .findLastIndex((cell) => cell.width > 0);
  const padding = (cells: readonly TerminalCell[], index: number) =>
    index === cells.length - 1 && cells[index].char === "" && all[point.row].cells[0]?.width === 2;
  const previous =
    previousCol >= 0
      ? all[point.row].cells[previousCol]
      : all[point.row].wrapped
        ? all[point.row - 1].cells.findLast(
            (cell, index, cells) => cell.width > 0 && !padding(cells, index),
          )
        : undefined;
  const head = kind(here) !== "blank" && kind(previous) !== kind(here);
  const end = point.row === last && point.col === content(all[last]);
  expect(head || end).toBe(true);
});
