import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { blockLayout, type ListLevel } from "./markdown-blocks";

const level: fc.Arbitrary<ListLevel> = fc.record({
  mark: fc.constantFrom("-", "*", "+", "1.", "10.", "3)", "100."),
  ordered: fc.boolean(),
  task: fc.constantFrom(null, "open" as const, "done" as const),
});
const lists = fc.array(level, { minLength: 1, maxLength: 6 });
const quotes = fc.integer({ min: 0, max: 4 });

test.prop([quotes, lists])(
  "印のある行は、引用の線より右に印を置き、印より右から文を始める",
  (depth, levels) => {
    const layout = blockLayout({ quotes: depth, lists: levels, marked: true });

    expect(layout.label).not.toBeNull();
    expect(layout.hang).toBeGreaterThan(0);
    expect(layout.indent - layout.hang).toBeGreaterThanOrEqual(depth - 1e-9);
    expect(layout.bars).toHaveLength(depth);
    layout.bars.forEach((bar) => expect(bar).toBeLessThan(layout.indent - layout.hang));
  },
);

test.prop([quotes, lists])(
  "入れ子の項目は親の文の頭から印を始め、印の無い行は自分の項目の文の頭に揃う",
  (depth, levels) => {
    const own = blockLayout({ quotes: depth, lists: levels, marked: true });
    const parent = blockLayout({ quotes: depth, lists: levels.slice(0, -1), marked: false });
    const continued = blockLayout({ quotes: depth, lists: levels, marked: false });

    expect(own.indent - own.hang).toBeCloseTo(parent.indent, 9);
    expect(continued).toEqual({ label: null, indent: own.indent, hang: 0, bars: own.bars });
  },
);
