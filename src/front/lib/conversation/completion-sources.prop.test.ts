import { fc, test } from "@fast-check/vitest";
import { expect, it } from "vite-plus/test";
import { fileItem, matchFiles, matchSkills, skillItem } from "./completion-sources";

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
