import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import type { FieldDef } from "../buffer/line";
import { readNumber, stepNumber } from "./field-value";

const fullWidth = (text: string) =>
  text.replace(/\d/g, (digit) => String.fromCharCode("０".charCodeAt(0) + Number(digit)));
const range = fc
  .tuple(fc.integer({ min: -50, max: 50 }), fc.integer({ min: 0, max: 100 }))
  .map(([min, span]) => ({ min, max: min + span }));
const numberField = ({ min, max }: { min: number; max: number }): FieldDef => ({
  name: "n",
  label: "数",
  type: "number",
  value: min,
  min,
  max,
  editable: true,
});
const spaces = fc.constantFrom("", " ", "　", "  ");

test.prop([range.chain((bounds) => fc.tuple(fc.constant(bounds), fc.integer(bounds))), spaces])(
  "範囲の中の整数は、全角で書いて前後に空白を付けても、その数として読める",
  ([bounds, value], space) => {
    const text = `${space}${fullWidth(String(value))}${space}`;
    expect(readNumber(numberField(bounds), text)).toEqual({ ok: true, value });
  },
);

test.prop([range, fc.integer({ min: 1, max: 50 })])(
  "範囲の外の整数は読まず、書ける範囲を知らせる",
  (bounds, distance) => {
    const field = numberField(bounds);
    const message = `数に書ける値: ${bounds.min}〜${bounds.max} の整数`;
    expect([
      readNumber(field, String(bounds.max + distance)),
      readNumber(field, String(bounds.min - distance)),
    ]).toEqual([
      { ok: false, message },
      { ok: false, message },
    ]);
  },
);

test.prop([
  range.chain((bounds) => fc.tuple(fc.constant(bounds), fc.integer(bounds))),
  fc.integer({ min: -30, max: 30 }),
])("増減した数は、範囲の中ならそのまま、外なら近い方の端になる", ([{ min, max }, value], delta) => {
  expect(stepNumber(value, delta, min, max)).toBe(Math.min(max, Math.max(min, value + delta)));
});
