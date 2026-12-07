import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { compareClosedCards, compareInboxRows, compareUrgentCards, type OrderedRow } from "./order";
const rowFields = {
  id: fc.ulid(),
  priority: fc.constantFrom<OrderedRow["priority"]>(null, "high", "medium", "low"),
};
test.prop([
  fc.ulid(),
  fc.ulid(),
  fc.constantFrom<[OrderedRow["priority"], OrderedRow["priority"]]>(
    ["high", "medium"],
    ["high", null],
    ["high", "low"],
    ["medium", "low"],
    [null, "low"],
  ),
])("（US-002）優先度の高いカードを、作った時刻に関係なく先に並べる", (a, b, [higher, lower]) => {
  const first = { id: a, priority: higher };
  const second = { id: b, priority: lower };
  expect([second, first].sort(compareInboxRows)).toEqual([first, second]);
});
const urgent = fc.record({
  ...rowFields,
  section: fc.constantFrom<"decision" | "instruction">("decision", "instruction"),
});
test.prop([urgent, urgent])(
  "要対応のカードは優先度と作った時刻に関係なく判断待ちを指示待ちより先に並べる",
  (a, b) => {
    const decision = { ...a, section: "decision" as const };
    const instruction = { ...b, section: "instruction" as const };
    expect([instruction, decision].sort(compareUrgentCards)).toEqual([decision, instruction]);
  },
);
test.prop([urgent, urgent])("要対応の同じ記号のカードは優先度・識別子の順に並べる", (a, b) => {
  const same = { ...b, section: a.section };
  expect(Math.sign(compareUrgentCards(a, same))).toBe(Math.sign(compareInboxRows(a, same)));
});
const closed = fc.record({ id: fc.ulid(), closedAt: fc.integer({ min: 0, max: 999999 }) });
test.prop([closed, closed, fc.integer({ min: 1, max: 10000 })])(
  "完了のカードは閉じた時刻の新しい順に並べる",
  (a, b, delta) => {
    const older = { ...b, closedAt: a.closedAt };
    const newer = { ...a, closedAt: a.closedAt + delta };
    expect([older, newer].sort(compareClosedCards)).toEqual([newer, older]);
  },
);
test.prop([closed, fc.uniqueArray(fc.ulid(), { minLength: 2, maxLength: 30 })])(
  "閉じた時刻が同じ完了のカードは識別子の大きい順になる",
  (c, ids) => {
    expect(ids.map((id) => ({ ...c, id })).sort(compareClosedCards)).toEqual(
      [...ids]
        .sort()
        .reverse()
        .map((id) => ({ ...c, id })),
    );
  },
);
