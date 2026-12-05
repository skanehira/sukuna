import { fc, test } from "@fast-check/vitest";
import { expect, it } from "vite-plus/test";
import { orderDirectoryEntries, parseDirectoryPath } from "./directory-entries";

const nameCharacter = fc.constantFrom("a", "A", "b", "B", "_", "-", ".", "漢");
const name = fc
  .array(nameCharacter, { minLength: 1, maxLength: 4 })
  .map((characters) => characters.join(""));
const start = fc.constantFrom("/", "~/", "./", "../");
const formError = {
  code: "invalid_input",
  message: "パスは /、~/、./、../ のどれかで始まり、/ で終わる形で指定してください。",
};
const lineError = { code: "invalid_input", message: "パスに改行と NUL は書けません。" };
const byName = (a: string, b: string) => {
  const [left, right] = [a.toLowerCase(), b.toLowerCase()];
  if (left !== right) return left < right ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

const bases = { "/": "root", "~/": "home", "./": "cwd", "../": "cwd" } as const;
test.prop([start, fc.array(name, { maxLength: 3 })])(
  "/・~/・./・../ で始まり / で終わるパスは、書き出しから解く場所 (/、ホーム、作業ディレクトリ) を決めて受け付ける",
  (prefix, parts) => {
    const path = `${prefix}${parts.map((part) => `${part}/`).join("")}`;
    expect(parseDirectoryPath(path)._unsafeUnwrap()).toEqual({ path, base: bases[prefix] });
  },
);

test.prop([
  fc
    .string()
    .filter(
      (text) =>
        !/[\0\n\r]/.test(text) &&
        !(["/", "~/", "./", "../"].some((prefix) => text.startsWith(prefix)) && text.endsWith("/")),
    ),
])("/・~/・./・../ で始まらないか / で終わらないパスは、形の誤りとして拒む", (text) => {
  expect(parseDirectoryPath(text)._unsafeUnwrapErr()).toEqual(formError);
});

test.prop([start, name, fc.constantFrom("\0", "\n", "\r")])(
  "改行か NUL を含むパスは、形を問わずに改行と NUL の誤りとして拒む",
  (prefix, part, breaking) => {
    expect(parseDirectoryPath(`${prefix}${part}${breaking}/`)._unsafeUnwrapErr()).toEqual(
      lineError,
    );
  },
);

test.prop([fc.uniqueArray(name, { maxLength: 12 }), fc.boolean()])(
  "直下の項目を、大文字と小文字を区別しない名前の順 (同じなら文字コードの順) にすべて並べる",
  (names, directory) => {
    const entries = names.map((value) => ({ name: value, directory }));
    expect(orderDirectoryEntries(entries)).toEqual({
      entries: names.toSorted(byName).map((value) => ({ name: value, directory })),
      truncated: false,
    });
  },
);

it.each([
  { count: 5000, kept: 5000, truncated: false },
  { count: 5001, kept: 5000, truncated: true },
])("項目が $count 件なら、名前の順の先頭 $kept 件を返す", ({ count, kept, truncated }) => {
  const names = Array.from({ length: count }, (_, index) => `n${String(index).padStart(5, "0")}`);
  const entries = names.toReversed().map((value) => ({ name: value, directory: false }));
  expect(orderDirectoryEntries(entries)).toEqual({
    entries: names.slice(0, kept).map((value) => ({ name: value, directory: false })),
    truncated,
  });
});
