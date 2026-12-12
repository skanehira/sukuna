import { fc, test } from "@fast-check/vitest";
import { expect, it } from "vite-plus/test";
import {
  foldParts,
  parseFolds,
  setFold,
  stepFold,
  visibleParts,
  type FoldEvent,
} from "./markdown-fold";

it("節の開閉、再表示、削除を状態表のすべての組と照合する", () => {
  const events: FoldEvent[] = [
    "open",
    "close",
    "redraw",
    "leave",
    "history",
    "request",
    "response",
    "failure",
    "update",
    "replace",
    "time",
    "resize",
    "hidden",
    "delete",
    "historyTarget",
  ];
  const rows = [
    [
      true,
      false,
      false,
      null,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      null,
      true,
    ],
    [true, false, true, null, false, true, true, true, true, false, true, true, true, null, true],
  ];
  type State = { open: boolean };
  const visited = new Set<string>();
  const command = (index: number): fc.Command<State, State> => ({
    check: () => true,
    run(model, real) {
      const row = Number(model.open);
      const result = stepFold(real.open, events[index], false);
      expect(result).toBe(rows[row][index]);
      visited.add(row + ":" + index);
      model.open = rows[row][index] ?? false;
      real.open = result ?? false;
    },
    toString: () => events[index],
  });
  const start = (open: boolean) => ({ model: { open }, real: { open } });
  for (const open of [true, false])
    for (const index of events.keys()) fc.modelRun(() => start(open), [command(index)]);
  expect(visited.size).toBe(events.length * 2);
  fc.assert(
    fc.property(fc.commands(events.map((_, index) => fc.constant(command(index)))), (commands) => {
      fc.modelRun(() => start(true), commands);
    }),
  );
});

it("同名の節は独立し、外側を閉じて戻しても内側の選択を保つ", () => {
  const lines = [
    "<details OPEN><summary>同名</summary>",
    "<details>",
    "",
    "   <summary>  同名 </summary>",
    "中",
    "</details>",
    "</details>",
    "<details><summary>同名</summary>",
    "別",
    "</details>",
  ];
  const folds = parseFolds(lines);
  const parts = foldParts(lines.length, folds);
  let states = new Map<string, boolean>();
  const shown = () => visibleParts(parts, states).map((p) => p.heading?.label ?? lines[p.first]);
  expect(shown()).toEqual(["同名", "同名", "同名"]);
  states = setFold(states, folds[1], true);
  states = setFold(states, folds[0], false);
  expect(shown()).toEqual(["同名", "同名"]);
  states = setFold(states, folds[0], true);
  expect(shown()).toEqual(["同名", "同名", "中", "同名"]);
});

it("未完の外側や不正な属性と見出しを残し、完成した内側とコード外の終了行だけを組にする", () => {
  const lines = [
    "<details>",
    "<DETAILS>",
    "<summary>見出し</summary>",
    "~~~html",
    "</details>",
    "~~~",
    "<details onclick=x>",
    "不正",
    "</details>",
    "<details>",
    "<summary>未完",
    "</details>",
    "</details>",
    "続き",
    "    <details>",
    "    </details>",
    "文中 <details>",
    "`<details>`",
    "<details>余分",
    "</details>",
  ];
  expect(
    parseFolds(lines).map(({ start, end, heading, column, label }) => ({
      start,
      end,
      heading,
      column,
      label,
    })),
  ).toEqual([{ start: 1, end: 12, heading: 2, column: 9, label: "見出し" }]);
});

test.prop([
  fc.array(fc.record({ value: fc.stringMatching(/^[a-z]{1,9}$/), open: fc.boolean() }), {
    minLength: 1,
    maxLength: 12,
  }),
  fc.nat(),
])(
  "すべて開くとコード例と文が原文順に並び、任意の節を閉じても外の行位置は変わらない",
  (items, n) => {
    const lines = items.flatMap(({ value, open }) => [
      "   <details" + (open ? " open" : "") + ">   ",
      "```html",
      "<details>",
      "</details>",
      "```",
      value,
      "</details>",
      "次",
    ]);
    const folds = parseFolds(lines);
    expect(folds.map((f) => f.initial)).toEqual(items.map((i) => i.open));
    const parts = foldParts(lines.length, folds);
    const all = new Map(folds.map((f) => [f.key, true]));
    const read = (states: Map<string, boolean>) =>
      visibleParts(parts, states).flatMap((p) =>
        p.heading ? [p.heading.label] : lines.slice(p.first, p.last + 1),
      );
    expect(read(all)).toEqual(
      items.flatMap((i) => ["詳細", "```html", "<details>", "</details>", "```", i.value, "次"]),
    );
    const index = n % items.length;
    expect(visibleParts(parts, setFold(all, folds[index], false)).map((p) => p.first)).toEqual(
      items.flatMap((_, i) => [8 * i, ...(i === index ? [] : [8 * i + 1]), 8 * i + 7]),
    );
  },
);

it("複数行にわたるインラインコードの中の組や、開始タグに続く余分な文字は節にしない", () => {
  const source = [
    "記法は `例",
    "<details>",
    "本文",
    "</details>",
    "まで` です",
    "<details> <summary>空白</summary>",
    "</details>",
    "<details>",
    "<summary></summary>",
    "</details>",
  ];
  expect(parseFolds(source).map((fold) => [fold.start, fold.label])).toEqual([[7, "詳細"]]);
});

test.prop([fc.constantFrom("- ", "1. "), fc.constantFrom("```", "~~~")])(
  "リストのコード例内ではタグを無視し、外の節を認識する",
  (bullet, marker) => {
    const indent = " ".repeat(bullet.length);
    const source = [
      bullet + marker + "html",
      indent + "<details>",
      indent + "</details>",
      indent + marker,
      "",
      "<details>",
      "本文",
      "</details>",
    ];
    expect(parseFolds(source).map((f) => [f.start, f.end])).toEqual([[5, 7]]);
  },
);

test.prop([
  fc.constantFrom("- ", "1. ", "10. "),
  fc.constantFrom("```", "~~~"),
  fc.integer({ min: 0, max: 3 }),
])(
  "リストの続きのコードを追加の字下げで閉じたら、その後の節だけを認識する",
  (bullet, marker, extra) => {
    const indent = " ".repeat(bullet.length);
    const source = [
      bullet + "説明",
      indent + marker,
      indent + "<details>",
      indent + "</details>",
      indent + " ".repeat(extra) + marker,
      "",
      "<details>",
      "本文",
      "</details>",
    ];
    expect(parseFolds(source).map((f) => [f.start, f.end])).toEqual([[6, 8]]);
  },
);

it("強調とリンクの中で改行をまたぐインラインコードのタグは外の節を閉じない", () => {
  const source = [
    "<details>",
    "**`説明",
    "</details>",
    "続き`**",
    "",
    "[`例",
    "</details>",
    "まで`](https://a.test)",
    "</details>",
  ];
  expect(parseFolds(source).map((f) => [f.start, f.end])).toEqual([[0, 8]]);
});
