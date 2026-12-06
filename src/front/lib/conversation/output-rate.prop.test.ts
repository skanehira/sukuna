import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { addOutputSample, outputRate, type OutputSample } from "./output-rate";

test.prop([
  fc.integer({ min: 0, max: 1_000_000 }),
  fc.integer({ min: 0, max: 100_000 }),
  fc.integer({ min: 0, max: 10_000 }),
  fc.integer({ min: 1, max: 30 }),
])("1 秒ごとに一定の数 r ずつ増える見本からは、速さ r が出る", (start, base, rate, seconds) => {
  const samples = Array.from({ length: seconds + 1 }, (_, i) => ({
    at: start + i * 1000,
    tokens: base + rate * i,
  }));

  expect(outputRate(samples, start + seconds * 1000)).toBe(rate);
});

const sampleSteps = fc.array(
  fc.record({
    gap: fc.integer({ min: 0, max: 4000 }),
    tokens: fc.integer({ min: 0, max: 50_000 }),
  }),
  { minLength: 1, maxLength: 20 },
);

test.prop([sampleSteps, fc.integer({ min: 0, max: 10_000 })])(
  "途中の見本を捨てても、その後のどの時刻でも速さは変わらない",
  (steps, later) => {
    let at = 0;
    const all: OutputSample[] = [];
    let kept: OutputSample[] = [];
    for (const step of steps) {
      at += step.gap;
      all.push({ at, tokens: step.tokens });
      kept = addOutputSample(kept, { at, tokens: step.tokens });
    }

    expect(outputRate(kept, at + later)).toBe(outputRate(all, at + later));
  },
);
