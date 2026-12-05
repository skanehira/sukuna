import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { diffLines, type LineEdit } from "./line-diff";

const lines = fc.array(fc.constantFrom("a", "b", "c", ""), { maxLength: 30 });

function applyEdits(source: readonly string[], edits: readonly LineEdit[]): string[] {
  const result = [...source];
  for (const edit of [...edits].reverse()) {
    result.splice(edit.from, edit.to - edit.from, ...edit.lines);
  }
  return result;
}

function isPair(edit: LineEdit): boolean {
  return edit.to - edit.from === 1 && edit.lines.length === 1;
}

test.prop([lines, lines])(
  "求めた範囲を前の行に当てると、新しい行になる。範囲は前から順に重ならずに並ぶ",
  (before, after) => {
    const edits = diffLines(before, after);

    expect(applyEdits(before, edits)).toEqual(after);
    for (const [index, edit] of edits.entries()) {
      expect(edit.from).toBeLessThanOrEqual(edit.to);
      if (index > 0) expect(edits[index - 1].to).toBeLessThanOrEqual(edit.from);
    }
  },
);

type Edit = "keep" | "delete" | "replace" | "insert";

test.prop([
  fc.array(
    fc.record({
      line: fc.constantFrom("a", "b", "c", ""),
      edit: fc.constantFrom<Edit>("keep", "keep", "keep", "delete", "replace", "insert"),
      added: fc.array(fc.constantFrom("x", "y", ""), { minLength: 1, maxLength: 3 }),
    }),
    { maxLength: 40 },
  ),
])(
  "離れた数か所で行を足し、消し、書き換えると、範囲の行の数の合計は施した行の数を超えない",
  (spots) => {
    const before: string[] = [];
    const after: string[] = [];
    let applied = 0;
    let previous: Edit = "keep";
    for (const spot of spots) {
      const edit: Edit = previous === "keep" ? spot.edit : "keep";
      before.push(spot.line);
      if (edit === "keep") after.push(spot.line);
      if (edit === "insert") after.push(...spot.added, spot.line);
      if (edit === "replace") after.push(spot.added[0]);
      applied += { keep: 0, delete: 1, replace: 2, insert: spot.added.length }[edit];
      previous = edit;
    }

    const changed = diffLines(before, after).reduce(
      (total, edit) => total + (edit.to - edit.from) + edit.lines.length,
      0,
    );

    expect(applyEdits(before, diffLines(before, after))).toEqual(after);
    expect(changed).toBeLessThanOrEqual(applied);
  },
);

test.prop([lines, lines])(
  "続いた範囲は、1 行ずつの書き換えの後に、組にならなかった残りの追加か削除が多くとも 1 つ付く",
  (before, after) => {
    const edits = diffLines(before, after);

    expect(applyEdits(before, edits)).toEqual(after);
    for (const [index, edit] of edits.entries()) {
      const next = edits[index + 1];
      if (isPair(edit)) continue;
      expect(edit.from === edit.to || edit.lines.length === 0).toBe(true);
      expect(edit.from === edit.to && edit.lines.length === 0).toBe(false);
      if (next !== undefined) expect(next.from).toBeGreaterThan(edit.to);
    }
  },
);
