import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { nextWatchState, type SourceScan, type WatchState } from "./dev-watch";

function countRestarts(state: WatchState | undefined, scans: (SourceScan | undefined)[]): number {
  let current = state;
  let restarts = 0;
  for (const scan of scans) {
    const next = nextWatchState(current, scan);
    current = next.state;
    if (next.restart) restarts += 1;
  }
  return restarts;
}

const discardedLaps = fc.array(fc.constant(undefined), { maxLength: 3 });

function withDiscardedLaps(scans: SourceScan[], gaps: undefined[][]): (SourceScan | undefined)[] {
  return scans.flatMap((scan, index) => [...(gaps[index] ?? []), scan]);
}

test.prop([
  fc.string(),
  fc.array(fc.record({ scan: fc.string(), laps: fc.integer({ min: 2, max: 4 }) }), {
    minLength: 1,
    maxLength: 4,
  }),
  fc.array(discardedLaps, { maxLength: 16 }),
])(
  "反映済みと違う走査が 2 周以上続くたびに、途中に捨てた周があっても、ちょうど 1 回起動し直す",
  (applied, changes, gaps) => {
    fc.pre(
      changes.every(
        ({ scan }, index) => scan !== (index === 0 ? applied : changes[index - 1]!.scan),
      ),
    );
    const scans = changes.flatMap(({ scan, laps }) => Array.from({ length: laps }, () => scan));

    expect(countRestarts({ previous: applied, applied }, withDiscardedLaps(scans, gaps))).toBe(
      changes.length,
    );
  },
);

test.prop([
  fc.string(),
  fc.array(fc.string(), { maxLength: 8 }),
  fc.array(discardedLaps, { maxLength: 8 }),
])(
  "走査が毎周変わり続けるあいだは、途中に捨てた周があっても起動し直さない",
  (applied, scans, gaps) => {
    fc.pre(scans.every((scan, index) => scan !== (index === 0 ? applied : scans[index - 1])));

    expect(countRestarts({ previous: applied, applied }, withDiscardedLaps(scans, gaps))).toBe(0);
  },
);

test.prop([fc.integer({ min: 0, max: 3 }), fc.string(), fc.integer({ min: 1, max: 4 })])(
  "最初の走査が取れるまで判定せず、取れた走査が続くあいだは起動し直さない",
  (discarded, first, laps) => {
    const scans = [
      ...Array.from({ length: discarded }, () => undefined),
      ...Array.from({ length: laps }, () => first),
    ];

    expect(countRestarts(undefined, scans)).toBe(0);
  },
);
