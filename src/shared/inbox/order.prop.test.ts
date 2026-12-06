import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { compareClosedCards, compareInboxRows, compareUrgentCards, type OrderedRow } from "./order";
const rowFields = {
  id: fc.ulid(),
  unread: fc.boolean(),
  priority: fc.constantFrom<OrderedRow["priority"]>(null, "high", "medium", "low"),
  lastActivityAt: fc.integer({ min: 0, max: 999999 }),
};
const row = fc.record(rowFields);
test.prop([row, row])("優先度や更新日時に関係なく未読の行を先に並べる", (a, b) => {
  const unread = { ...a, unread: true };
  const read = { ...b, unread: false };
  expect([read, unread].sort(compareInboxRows)).toEqual([unread, read]);
});
test.prop([row, row, fc.constantFrom<OrderedRow["priority"]>("medium", "low", null)])(
  "未読が同じなら高優先度のissueを先に並べる",
  (a, b, priority) => {
    const high: OrderedRow = { ...a, priority: "high" };
    const other = { ...b, unread: a.unread, priority };
    expect([other, high].sort(compareInboxRows)).toEqual([high, other]);
  },
);
test.prop([row, fc.integer({ min: 1, max: 10000 })])(
  "他の順位が同じなら新しい更新を先に並べる",
  (r, delta) => {
    const newer = { ...r, lastActivityAt: r.lastActivityAt + delta };
    expect([r, newer].sort(compareInboxRows)).toEqual([newer, r]);
  },
);
test.prop([row, fc.uniqueArray(fc.ulid(), { minLength: 2, maxLength: 30 })])(
  "未読・優先度・更新が同じなら識別子の大きい順になる",
  (r, ids) => {
    expect(ids.map((id) => ({ ...r, id })).sort(compareInboxRows)).toEqual(
      [...ids]
        .sort()
        .reverse()
        .map((id) => ({ ...r, id })),
    );
  },
);
const urgent = fc.record({
  ...rowFields,
  section: fc.constantFrom<"decision" | "instruction">("decision", "instruction"),
});
test.prop([urgent, urgent])(
  "要対応のカードは未読・優先度・更新に関係なく判断待ちを指示待ちより先に並べる",
  (a, b) => {
    const decision = { ...a, section: "decision" as const };
    const instruction = { ...b, section: "instruction" as const };
    expect([instruction, decision].sort(compareUrgentCards)).toEqual([decision, instruction]);
  },
);
test.prop([urgent, urgent])(
  "要対応の同じ記号のカードは未読・優先度・更新・識別子の順に並べる",
  (a, b) => {
    const same = { ...b, section: a.section };
    expect(Math.sign(compareUrgentCards(a, same))).toBe(Math.sign(compareInboxRows(a, same)));
  },
);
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
