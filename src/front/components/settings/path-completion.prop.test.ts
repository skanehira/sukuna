import { fc, test } from "@fast-check/vitest";
import { expect, it } from "vite-plus/test";
import type { PathCandidates } from "../../../shared/api/project";
import { pathItems } from "./path-completion";

const lower = (value: string) => value.toLowerCase();
const name = fc
  .array(fc.constantFrom("a", "A", "b", "S", ".", "-", " ", "漢"), { minLength: 1, maxLength: 4 })
  .map((characters) => characters.join(""));
const prefix = fc
  .array(fc.constantFrom("a", "B", "s", "."), { maxLength: 2 })
  .map((characters) => characters.join(""));
const directory = fc
  .tuple(fc.constantFrom("/", "~/"), fc.array(name, { maxLength: 2 }))
  .map(([start, parts]) => `${start}${parts.map((part) => `${part}/`).join("")}`);
const pathWord = fc.oneof(
  fc.tuple(directory, prefix).map(([at, start]) => ({ word: `${at}${start}`, at, start })),
  fc.constantFrom("", "~").map((word) => ({ word, at: "~/", start: "" })),
);
const listing = fc.uniqueArray(name, { maxLength: 8 }).chain((names) =>
  fc
    .tuple(...names.map((value) => fc.boolean().map((repository) => ({ name: value, repository }))))
    .map((entries): PathCandidates => ({
      entries,
      truncated: false,
      status: "listed",
      repository: false,
    })),
);

test.prop([pathWord, listing])(
  "候補の入れる文はどれも、探すディレクトリで始まり、名前の先頭で始まる名前と / で終わる",
  ({ word, at, start }, list) => {
    const inserts = pathItems(word, list).map((item) => item.insert);
    expect(
      inserts.every((insert) => {
        const rest = insert.slice(at.length);
        return (
          insert.startsWith(at) &&
          rest.endsWith("/") &&
          !rest.slice(0, -1).includes("/") &&
          lower(rest).startsWith(lower(start))
        );
      }),
    ).toBe(true);
  },
);

test.prop([pathWord, listing])(
  "一覧の名前のうち名前の先頭で始まるもの (. で始まる名前は名前の先頭が . のときだけ) は、どれも候補に入る",
  ({ word, at, start }, list) => {
    const inserts = pathItems(word, list).map((item) => item.insert);
    const expected = list.entries
      .filter(
        (entry) =>
          lower(entry.name).startsWith(lower(start)) &&
          (!entry.name.startsWith(".") || start.startsWith(".")),
      )
      .map((entry) => `${at}${entry.name}/`);
    expect(expected.filter((insert) => !inserts.includes(insert))).toEqual([]);
  },
);

const shop: PathCandidates = {
  entries: [
    { name: "shop-api", repository: true },
    { name: "shop-notes", repository: false },
  ],
  truncated: false,
  status: "listed",
  repository: false,
};
it("Git のリポジトリの候補は「Git リポジトリ」と説明して語を終え、ほかのディレクトリは説明を付けずに語を続ける", () => {
  expect(pathItems("~/src/sh", shop)).toEqual([
    { insert: "~/src/shop-api/", label: "~/src/shop-api/", description: "Git リポジトリ" },
    {
      insert: "~/src/shop-notes/",
      label: "~/src/shop-notes/",
      description: "",
      continues: true,
    },
  ]);
});

it.each([
  { name: "/ と ~/ のどちらでも始まらない語", word: "src/sh", listing: shop },
  { name: "~ に名前が続く語", word: "~me/sh", listing: shop },
  {
    name: "探すディレクトリ自身が Git のリポジトリの語",
    word: "~/src/shop-api/",
    listing: { ...shop, repository: true },
  },
])("$name では候補を出さない", ({ word, listing }) => {
  expect(pathItems(word, listing)).toEqual([]);
});
