import { expect, it } from "vite-plus/test";
import { writeTerminal } from "../../buffer/terminal.test-support";
import { terminalText } from "./terminal-lines";

it.each(["abcあd", "abc あd", "abあZ", "abc d"])(
  "4 列で折り返した「%s」の行を選ぶと、折り返しの境目の空白を残し、全角の詰め物を除いてつなぐ",
  async (text) => {
    const written = await writeTerminal(text, { cols: 4 });

    expect(
      terminalText(written.rows(), {
        mode: "line",
        from: { row: 1, col: 0 },
        to: { row: 1, col: 0 },
      }),
    ).toBe(text);
  },
);

it.each([
  { note: "タブで空けたセル", text: "a\tbcdefghij", expected: "a       bcdefghij" },
  {
    note: "全角の文字で続く行の、途中のタブで空けたセル",
    text: "a\tbcdeあ",
    expected: "a       bcdeあ",
  },
  {
    note: "半角の文字で続く行の、最後の消したセル",
    text: "abcdefghijklmn\u001b[A\u001b[12G\u001b[K",
    expected: "abcdefghijk mn",
  },
])(
  "12 列で$noteを含む折り返された行を選ぶと、そのセルを空白にしてつなぐ",
  async ({ text, expected }) => {
    const written = await writeTerminal(text, { cols: 12 });

    expect(
      terminalText(written.rows(), {
        mode: "line",
        from: { row: 0, col: 0 },
        to: { row: 0, col: 0 },
      }),
    ).toBe(expected);
  },
);

it("行を選ぶと、つないだ行ごとに末尾の空白だけを削る", async () => {
  const written = await writeTerminal("  ab  \r\ncd   \r\n", { cols: 8 });

  expect(
    terminalText(written.rows(), {
      mode: "line",
      from: { row: 1, col: 3 },
      to: { row: 0, col: 4 },
    }),
  ).toBe("  ab\ncd");
});

it("文字を選ぶと、始まりの文字から終わりの文字までを、折り返された行をまたいで作る", async () => {
  const written = await writeTerminal("one two\r\nthree four\r\nfive", { cols: 6 });
  const rows = written.rows();

  expect(
    terminalText(rows, { mode: "char", from: { row: 4, col: 0 }, to: { row: 0, col: 4 } }),
  ).toBe("two\nthree four\nf");
});
