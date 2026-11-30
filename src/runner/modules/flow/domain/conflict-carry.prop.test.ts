import { fc, test } from "@fast-check/vitest";
import { replacesOnlyConflictRanges } from "./conflict-carry";

const labels = { ours: "ours", theirs: "theirs" };

const marker = /^(?:<<<<<<<|=======|>>>>>>>)/;
const line = fc
  .string({ unit: fc.constantFrom("a", "b", "c", "<", ">", "=", " "), minLength: 1, maxLength: 8 })
  .filter((text) => !marker.test(text));
const freshLine = line.map((text) => `x${text}`);

type Shape = { outside: string[][]; ranges: { ours: string[]; theirs: string[] }[] };

const shape = fc
  .tuple(fc.integer({ min: 1, max: 4 }), fc.uniqueArray(line, { minLength: 1, maxLength: 4 }))
  .chain(([count, outsideValues]) =>
    fc.record({
      outside: fc.array(fc.array(fc.constantFrom(...outsideValues), { maxLength: 3 }), {
        minLength: count + 1,
        maxLength: count + 1,
      }),
      ranges: fc.array(
        fc.record({
          ours: fc.array(line, { maxLength: 3 }),
          theirs: fc.array(line, { maxLength: 3 }),
        }),
        { minLength: count, maxLength: count },
      ),
      fresh: fc.uniqueArray(freshLine, { minLength: 6, maxLength: 6 }),
    }),
  )
  .map(({ outside, ranges, fresh }) => ({
    shape: { outside, ranges } satisfies Shape,
    fresh,
  }));

function merged({ outside, ranges }: Shape) {
  return outside.flatMap((segment, index) => {
    const range = ranges[index];
    return range
      ? [...segment, "<<<<<<< ours", ...range.ours, "=======", ...range.theirs, ">>>>>>> theirs"]
      : segment;
  });
}

const text = (lines: string[]) => lines.map((row) => `${row}\n`).join("");

function resolved({ outside, ranges }: Shape, replacements: string[][]) {
  return outside.flatMap((segment, index) =>
    index < ranges.length ? [...segment, ...replacements[index]!] : segment,
  );
}

const resolution = shape.chain(({ shape, fresh }) =>
  fc.record({
    shape: fc.constant(shape),
    fresh: fc.constant(fresh),
    replacements: fc.array(fc.subarray(fresh.slice(1)), {
      minLength: shape.ranges.length,
      maxLength: shape.ranges.length,
    }),
  }),
);

const outsidePositions = (shape: Shape) =>
  shape.outside.flatMap((segment, index) => segment.map((_, row) => ({ index, row })));

test.prop([resolution])(
  "印で囲まれた範囲だけを置き換えた版は引き継げる",
  ({ shape, replacements }) =>
    replacesOnlyConflictRanges(text(merged(shape)), text(resolved(shape, replacements)), labels),
);

test.prop([resolution, fc.nat(), fc.boolean()], { numRuns: 1000 })(
  "範囲の外の行を 1 行消すか書き換えた版は引き継げない",
  ({ shape, fresh, replacements }, pick, rewrite) => {
    const positions = outsidePositions(shape);
    fc.pre(positions.length > 0);
    const { index, row } = positions[pick % positions.length]!;
    const outside = shape.outside.map((segment, at) =>
      at === index
        ? segment.flatMap((value, place) =>
            place === row ? (rewrite ? [fresh[0]!] : []) : [value],
          )
        : segment,
    );
    return !replacesOnlyConflictRanges(
      text(merged(shape)),
      text(resolved({ ...shape, outside }, replacements)),
      labels,
    );
  },
);

test.prop([resolution, fc.nat()])(
  "範囲に接しない位置に行を 1 行足した版は引き継げない",
  ({ shape, fresh, replacements }, pick) => {
    const gaps = shape.outside.flatMap((segment, index) =>
      Array.from({ length: segment.length + 1 }, (_, at) => ({ index, at })).filter(
        ({ index: segmentIndex, at }) => {
          const touchesRangeBefore = at === 0 && segmentIndex > 0;
          const touchesRangeAfter = at === segment.length && segmentIndex < shape.ranges.length;
          return !touchesRangeBefore && !touchesRangeAfter;
        },
      ),
    );
    fc.pre(gaps.length > 0);
    const { index, at } = gaps[pick % gaps.length]!;
    const outside = shape.outside.map((segment, place) =>
      place === index ? [...segment.slice(0, at), fresh[0]!, ...segment.slice(at)] : segment,
    );
    return !replacesOnlyConflictRanges(
      text(merged(shape)),
      text(resolved({ ...shape, outside }, replacements)),
      labels,
    );
  },
);
