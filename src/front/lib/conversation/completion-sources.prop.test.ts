import { fc, test } from "@fast-check/vitest";
import { expect, it } from "vite-plus/test";
import {
  directoryItem,
  fileItem,
  matchDirectoryEntries,
  matchFiles,
  matchSkills,
  skillItem,
  splitPathTerm,
} from "./completion-sources";

const letter = fc.constantFrom("a", "B", "c", "-", ":", "/", ".");
const word = (maxLength: number) =>
  fc.array(letter, { maxLength }).map((characters) => characters.join(""));
const names = fc.uniqueArray(word(6), { maxLength: 8 });
const lower = (value: string) => value.toLowerCase();
const inOrder = (path: string, term: string) => {
  let at = 0;
  for (const character of lower(path)) if (character === lower(term)[at]) at += 1;
  return at === term.length;
};

test.prop([names, word(3)])(
  "スキルは、絞る語を大文字と小文字を区別せずにひと続きに含む名前だけを、すべて返す",
  (list, term) => {
    const commands = list.map((name) => ({ name, description: "" }));
    expect(
      matchSkills(commands, term)
        .map((command) => command.name)
        .toSorted(),
    ).toEqual(list.filter((name) => lower(name).includes(lower(term))).toSorted());
  },
);

const internal = (name: string) => name.startsWith("__") || name === "workflow-launch-exec";
const mixedNames = fc.uniqueArray(
  fc.oneof(
    word(6),
    word(4).map((name) => `__${name}`),
    fc.constant("workflow-launch-exec"),
    fc.constant("workflow-launch"),
    fc.constant("_review"),
  ),
  { maxLength: 8 },
);
test.prop([mixedNames, fc.oneof(word(3), fc.constantFrom("_", "__", "work", "exec"))])(
  "名前が __ で始まるものと workflow-launch-exec は、絞る語を含んでも返さず、ほかの含む名前はすべて返す",
  (list, term) => {
    const commands = list.map((name) => ({ name, description: "" }));
    expect(
      matchSkills(commands, term)
        .map((command) => command.name)
        .toSorted(),
    ).toEqual(
      list.filter((name) => !internal(name) && lower(name).includes(lower(term))).toSorted(),
    );
  },
);

test.prop([names, word(3)])(
  "名前が絞る語で始まるスキルは、そうでないスキルより前に並ぶ",
  (list, term) => {
    const starts = matchSkills(
      list.map((name) => ({ name, description: "" })),
      term,
    ).map((command) => lower(command.name).startsWith(lower(term)));
    expect(starts).toEqual(starts.toSorted((a, b) => Number(b) - Number(a)));
  },
);

test.prop([names, word(3)])(
  "ファイルは、絞る語の文字を大文字と小文字を区別せずにこの順に含むパスだけを、すべて返す",
  (list, term) => {
    expect(matchFiles(list, term).toSorted()).toEqual(
      list.filter((path) => inOrder(path, term)).toSorted(),
    );
  },
);

const pathCharacter = fc.constantFrom("a", "B", "~", ".", "/", "-", "漢");
const pathTerm = fc.oneof(
  fc.array(pathCharacter, { maxLength: 8 }).map((characters) => characters.join("")),
  fc
    .tuple(
      fc.constantFrom("/", "~/", "./", "../"),
      fc.array(pathCharacter, { maxLength: 8 }).map((characters) => characters.join("")),
    )
    .map(([start, rest]) => `${start}${rest}`),
);
test.prop([pathTerm])(
  "/・~/・./・../ で始まる絞る語だけを、パスのディレクトリの中として探すディレクトリと名前の先頭に分ける",
  (term) => {
    const split = splitPathTerm(term);
    const isPath = ["/", "~/", "./", "../"].some((start) => term.startsWith(start));
    expect(
      split && {
        joined: `${split.directory}${split.prefix}`,
        directoryEnd: split.directory.endsWith("/"),
        prefixSlash: split.prefix.includes("/"),
      },
    ).toEqual(isPath ? { joined: term, directoryEnd: true, prefixSlash: false } : null);
  },
);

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

it.each([
  {
    name: "名前が絞る語で始まるものを先に、それぞれを大文字と小文字を区別しない名前の順に並べる",
    term: "review",
    list: ["codex:review", "Review-pr", "code-review", "review"],
    expected: ["review", "Review-pr", "code-review", "codex:review"],
  },
  {
    name: "絞る語が空なら、全部を名前の順に並べる",
    term: "",
    list: ["dev-spec", "Code-review", "dev-impl"],
    expected: ["Code-review", "dev-impl", "dev-spec"],
  },
])("スキルの並び: $name", ({ term, list, expected }) => {
  expect(
    matchSkills(
      list.map((name) => ({ name, description: "" })),
      term,
    ).map((command) => command.name),
  ).toEqual(expected);
});

it.each([
  {
    name: "ファイルの名前が絞る語で始まるものが、パスが長くても、パスにひと続きに含むものより前に並ぶ",
    term: "confirm",
    list: ["reconfirm.ts", "src/order/confirm.ts"],
    expected: ["src/order/confirm.ts", "reconfirm.ts"],
  },
  {
    name: "ひと続きに含むものが、パスが長くても、文字が順に現れるだけのものより前に並ぶ",
    term: "odc",
    list: ["src/o/d/c.ts", "lib/odc.md/long.ts"],
    expected: ["lib/odc.md/long.ts", "src/o/d/c.ts"],
  },
  {
    name: "大文字と小文字を区別せずに絞り、ファイルの名前が絞る語で始まるものを前に並べる",
    term: "read",
    list: ["r/e/a/d.ts", "docs/README.md"],
    expected: ["docs/README.md", "r/e/a/d.ts"],
  },
  {
    name: "同じ組の中では、パスの短い順、同じ長さならパスの順に並ぶ",
    term: "a",
    list: ["b/abc.ts", "c/ab.ts", "a/ab.ts"],
    expected: ["a/ab.ts", "c/ab.ts", "b/abc.ts"],
  },
  {
    name: "絞る語が空なら、全部をパスの順に並べる",
    term: "",
    list: ["src/b.ts", "a/long/path.ts", "src/a.ts"],
    expected: ["a/long/path.ts", "src/a.ts", "src/b.ts"],
  },
])("ファイルの並び: $name", ({ term, list, expected }) => {
  expect(matchFiles(list, term)).toEqual(expected);
});

it("スキルの候補は /<名前> を入れて説明を添え、ファイルの候補は @<パス> を入れ、空白を含むパスは引用符で囲む", () => {
  expect([
    skillItem({ name: "dev-spec", description: "設計ループ" }),
    fileItem("src/order/confirm.ts"),
    fileItem("docs/設計 メモ.md"),
  ]).toEqual([
    { insert: "/dev-spec", label: "/dev-spec", description: "設計ループ" },
    { insert: "@src/order/confirm.ts", label: "src/order/confirm.ts", description: "" },
    { insert: '@"docs/設計 メモ.md"', label: "docs/設計 メモ.md", description: "" },
  ]);
});

it("ディレクトリの候補は @<パス>/ を入れて語を続け、ファイルの候補は @<パス> を入れ、空白を含むパスは引用符で囲んで語を終える", () => {
  expect([
    directoryItem("~/src/", { name: "shop-web", directory: true }),
    directoryItem("~/src/", { name: "a.ts", directory: false }),
    directoryItem("./", { name: "設計 メモ", directory: true }),
    directoryItem("./", { name: "設計 メモ.md", directory: false }),
  ]).toEqual([
    { insert: "@~/src/shop-web/", label: "~/src/shop-web/", description: "", continues: true },
    { insert: "@~/src/a.ts", label: "~/src/a.ts", description: "" },
    { insert: '@"./設計 メモ/"', label: "./設計 メモ/", description: "" },
    { insert: '@"./設計 メモ.md"', label: "./設計 メモ.md", description: "" },
  ]);
});
