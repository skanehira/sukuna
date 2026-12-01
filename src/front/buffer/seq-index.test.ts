import { describe, expect, it } from "vite-plus/test";
import type { LineInfo } from "./line";
import { findGroupLine, findSeqLine } from "./seq-index";

function line(text: string, extra: Partial<LineInfo> = {}): LineInfo {
  return { kind: "text", text, ...extra };
}

const lines: LineInfo[] = [
  line("はじめに"),
  line("1 行目の発言", { seq: 3, seqLine: 0 }),
  line("1 行目の発言の続き", { seq: 3, seqLine: 1 }),
  line("ツールの実行", { seq: 4 }),
  line("2 行目の発言", { seq: 3, seqLine: 2 }),
];

describe("findSeqLine", () => {
  it("seq を渡すと、そのイベントの最初の行の行番号を返す", () => {
    expect(findSeqLine(lines, 3)).toBe(1);
    expect(findSeqLine(lines, 4)).toBe(3);
  });

  it("seq と何行目かを渡すと、その行の行番号を返す", () => {
    expect(findSeqLine(lines, 3, 0)).toBe(1);
    expect(findSeqLine(lines, 3, 1)).toBe(2);
    expect(findSeqLine(lines, 3, 2)).toBe(4);
  });

  it("その seq の行が無ければ、見つからないことを返す", () => {
    expect(findSeqLine(lines, 99)).toBeNull();
    expect(findSeqLine(lines, 3, 3)).toBeNull();
  });

  it.each([
    [undefined, 0],
    [0, 1],
    [8, 3],
    [1, null],
  ])("札や畳んだ行がある発言の seqLine=%s を属性で探し、%s を返す", (seqLine, expected) => {
    const quoted: LineInfo[] = [
      { kind: "speaker", text: "AI", seq: 7 },
      line("本文", { seq: 7, seqLine: 0 }),
      { kind: "menu", text: "残りの差分を開く", seq: 7 },
      line("差分の続き", { seq: 7, seqLine: 8 }),
      line("別の発言", { seq: 8, seqLine: 1 }),
    ];

    expect(findSeqLine(quoted, 7, seqLine)).toBe(expected);
  });

  it("まとまりの要約の行は記録の最初の行に数えず、記録の行が無ければ見つからないことを返す", () => {
    const grouped: LineInfo[] = [
      { kind: "tool", text: "▾ ツールの実行を隠す (1 件)", seq: 4, seqs: [4, 5] },
      { kind: "tool", text: "● Bash(ls)", seq: 4, seqLine: 0 },
    ];

    expect(findSeqLine(grouped, 4)).toBe(1);
    expect(findSeqLine(grouped.slice(0, 1), 4)).toBeNull();
  });
});

describe("findGroupLine", () => {
  it("記録の seq を一覧に持つ要約の行を返し、どの一覧にも無ければ見つからないことを返す", () => {
    const grouped: LineInfo[] = [
      line("発言", { seq: 3, seqLine: 0 }),
      { kind: "tool", text: "▸ ツールの実行を表示 (1 件)", seq: 4, seqs: [4, 5] },
    ];

    expect(findGroupLine(grouped, 5)).toBe(1);
    expect(findGroupLine(grouped, 3)).toBeNull();
  });
});
