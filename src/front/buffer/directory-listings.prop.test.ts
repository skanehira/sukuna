import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { matchDirectoryEntries } from "./directory-listings";

const lower = (value: string) => value.toLowerCase();
const entryName = fc
  .array(fc.constantFrom("a", "B", "b", ".", "-", "漢"), { minLength: 1, maxLength: 4 })
  .map((characters) => characters.join(""));
const entries = fc
  .uniqueArray(entryName, { maxLength: 10 })
  .chain((list) =>
    fc.tuple(...list.map((name) => fc.boolean().map((directory) => ({ name, directory })))),
  );
const prefix = fc
  .array(fc.constantFrom("a", "B", "."), { maxLength: 2 })
  .map((characters) => characters.join(""));
test.prop([entries, prefix])(
  "ディレクトリの中身は、名前の先頭で始まる名前 (. で始まる名前は名前の先頭が . のときだけ) をすべて、名前の順に返す",
  (list, start) => {
    const expected = list
      .filter(
        ({ name }) =>
          lower(name).startsWith(lower(start)) && (!name.startsWith(".") || start.startsWith(".")),
      )
      .map(({ name }) => name);
    const matched = matchDirectoryEntries(list, start).map(({ name }) => name);
    expect({ matched: matched.toSorted(), ordered: matched }).toEqual({
      matched: expected.toSorted(),
      ordered: matched.toSorted(
        (a, b) =>
          (lower(a) < lower(b) ? -1 : lower(a) > lower(b) ? 1 : 0) || (a < b ? -1 : a > b ? 1 : 0),
      ),
    });
  },
);
