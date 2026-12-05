import { describe, expect, it } from "vite-plus/test";
import { findTerminal, lastOutputRow, moveTerminal, terminalMatches } from "./terminal-motions";
import { writeTerminal } from "./terminal.test-support";

const output = "foo bar\r\n\r\n  x.y あい\r\n$ ";

describe("ターミナルの Normal モードの移動先", () => {
  it.each([
    { key: "h", from: [0, 4], to: [0, 3] },
    { key: "l", from: [2, 5], to: [2, 6] },
    { key: "l", from: [2, 6], to: [2, 6], note: "行の端では止まる" },
    { key: "j", count: 3, from: [0, 5], to: [3, 0], note: "短い折り返しの行では最後の文字" },
    { key: "k", from: [3, 0], want: 6, to: [2, 6], note: "覚えた桁へ戻る" },
    { key: "k", from: [2, 4], to: [1, 0], note: "空の行" },
    { key: "w", from: [0, 1], to: [0, 4], note: "語の途中から次の語の頭" },
    { key: "w", from: [0, 4], to: [2, 2], note: "空の行を越える" },
    { key: "w", from: [2, 3], to: [2, 4], note: "記号の並びの次の英数字" },
    { key: "w", from: [2, 6], to: [4, 0], note: "折り返された全角の並びは 1 語" },
    { key: "w", count: 2, from: [0, 0], to: [2, 2] },
    { key: "b", from: [2, 2], to: [0, 4] },
    { key: "e", from: [0, 0], to: [0, 2] },
    { key: "0", from: [2, 4], to: [2, 0] },
    { key: "^", from: [2, 4], to: [2, 2] },
    { key: "$", from: [2, 0], to: [2, 6] },
    { key: "gg", from: [4, 2], to: [0, 0] },
    { key: "G", from: [0, 4], to: [4, 0] },
    { key: "G", count: 2, from: [4, 2], to: [1, 0] },
  ])("$key ($note) は $from から $to へ動く", async ({ key, count, from, want, to }) => {
    const written = await writeTerminal(output, { cols: 8 });
    const rows = written.rows();
    const last = lastOutputRow(rows, written.cursor().row);

    const moved = moveTerminal(rows, { row: from[0], col: from[1] }, key, count, last, want);

    expect(moved?.point).toEqual({ row: to[0], col: to[1] });
  });

  it("w は最後の語より先では最後の行の最後の文字に止まる", async () => {
    const written = await writeTerminal("ab cd\r\nef", { cols: 8 });
    const rows = written.rows();

    const moved = moveTerminal(rows, { row: 1, col: 0 }, "w", undefined, 1);

    expect(moved?.point).toEqual({ row: 1, col: 1 });
  });

  it("w は、折り返された行の途中のタブで空けたセルを語の区切りとして止まる", async () => {
    const written = await writeTerminal("a\tbcdefghij", { cols: 12 });
    const rows = written.rows();

    const moved = moveTerminal(rows, { row: 0, col: 0 }, "w", undefined, 1);

    expect(moved?.point).toEqual({ row: 0, col: 8 });
  });

  it("出力のある最後の行は、端末のカーソルより下で文字のある行まで伸びる", async () => {
    const written = await writeTerminal("a\r\nb\r\nc\u001b[2;1H", { cols: 8 });

    expect(lastOutputRow(written.rows(), written.cursor().row)).toBe(2);
  });
});

describe("ターミナルの検索", () => {
  it("下へ探すと次の一致の頭を返し、端を越えると反対の端から続けたことを返す", async () => {
    const written = await writeTerminal("Error one\r\nok\r\nerror two", { cols: 12 });
    const rows = written.rows();

    expect(findTerminal(rows, { row: 0, col: 0 }, "error", 1)).toEqual({
      point: { row: 2, col: 0 },
      wrapped: false,
    });
    expect(findTerminal(rows, { row: 2, col: 0 }, "error", 1)).toEqual({
      point: { row: 0, col: 0 },
      wrapped: true,
    });
    expect(findTerminal(rows, { row: 2, col: 0 }, "Error", 1)).toEqual({
      point: { row: 0, col: 0 },
      wrapped: true,
    });
    expect(findTerminal(rows, { row: 0, col: 0 }, "nothing", -1)).toBeNull();
  });

  it("折り返された行の途中のタブで空けたセルは、空白として一致する", async () => {
    const written = await writeTerminal("a\tbcdefghij", { cols: 12 });

    expect(findTerminal(written.rows(), { row: 0, col: 0 }, " b", 1)).toEqual({
      point: { row: 0, col: 7 },
      wrapped: false,
    });
  });

  it("全角の文字を含む行の一致はセルの桁と幅で返す", async () => {
    const written = await writeTerminal("あいab い", { cols: 12 });

    expect(terminalMatches(written.rows(), 0, 0, "い")).toEqual([
      { row: 0, col: 2, width: 2 },
      { row: 0, col: 7, width: 2 },
    ]);
  });
});
