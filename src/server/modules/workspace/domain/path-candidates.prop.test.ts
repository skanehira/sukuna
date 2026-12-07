import { fc, test } from "@fast-check/vitest";
import { expect, it } from "vite-plus/test";
import { parsePathDirectory, pathCandidates } from "./path-candidates";

const name = fc
  .array(fc.constantFrom("a", "A", "s", "-", "_", ".", " ", "漢"), { minLength: 1, maxLength: 6 })
  .map((characters) => characters.join(""));
const root = fc.constantFrom("/", "~/");
const directory = fc
  .tuple(root, fc.array(name, { maxLength: 3 }))
  .map(([start, parts]) => `${start}${parts.map((part) => `${part}/`).join("")}`);
const formError = {
  code: "invalid_input",
  message: "パスは / または ~/ で始まり、/ で終わる形で指定してください。",
};
const lineError = { code: "invalid_input", message: "パスに改行と NUL は書けません。" };

test.prop([directory])(
  "/ か ~/ で始まり / で終わる探すディレクトリは、そのまま受け付ける",
  (path) => {
    expect(parsePathDirectory(path)._unsafeUnwrap()).toBe(path);
  },
);

test.prop([
  fc
    .string()
    .filter(
      (text) =>
        !/[\0\n\r]/.test(text) &&
        !((text.startsWith("/") || text.startsWith("~/")) && text.endsWith("/")),
    ),
])("/ か ~/ で始まらないか / で終わらない探すディレクトリは、形の誤りとして拒む", (text) => {
  expect(parsePathDirectory(text)._unsafeUnwrapErr()).toEqual(formError);
});

test.prop([root, name, fc.constantFrom("\0", "\n", "\r")])(
  "改行か NUL を含む探すディレクトリは、形を問わずに改行と NUL の誤りとして拒む",
  (start, part, breaking) => {
    expect(parsePathDirectory(`${start}${part}${breaking}/`)._unsafeUnwrapErr()).toEqual(lineError);
  },
);

it("直下のディレクトリが 5,001 件なら、名前の順の先頭 5,000 件を返し、切ったことを返す", () => {
  const names = Array.from({ length: 5001 }, (_, index) => `d${String(index).padStart(5, "0")}`);
  const entries = names.toReversed().map((value) => ({ name: value, repository: false }));
  expect(pathCandidates({ kind: "listed", entries, repository: false })).toEqual({
    entries: names.slice(0, 5000).map((value) => ({ name: value, repository: false })),
    truncated: true,
    status: "listed",
    repository: false,
  });
});
