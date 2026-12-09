import { expect, it } from "vite-plus/test";
import { parseClosingCount, parseUncommittedPaths } from "./closing-summary";

it("Git の NUL 区切りのパスを読み、改名先と空白を含むファイル名を返す", () => {
  const porcelain = "R  新しい 名前.txt\0旧名.txt\0?? src/a\nb.txt\0 M z.txt\0";
  expect(parseUncommittedPaths(porcelain)).toEqual(["src/a\nb.txt", "z.txt", "新しい 名前.txt"]);
  expect(parseUncommittedPaths("")).toEqual([]);
});

it("未 push の件数に使う rev-list の出力を整数として読む", () => {
  expect(parseClosingCount("0\n")).toBe(0);
  expect(parseClosingCount("12\n")).toBe(12);
  for (const value of ["", "1.5", "-1", "12 lines", "9007199254740992"])
    expect(() => parseClosingCount(value)).toThrow("git rev-list");
});
