import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { codexUsageWindows } from "./codex-mapping";

const window = fc.record({
  usedPercent: fc.integer({ min: 0, max: 100 }),
  resetsAt: fc.option(fc.integer({ min: 0, max: 4_000_000_000 })),
});

test.prop([window, window, fc.boolean()])(
  "Codex の利用枠を応答上の位置にかかわらず窓の長さで分け、戻る時刻をミリ秒にする",
  (fiveHours, sevenDays, reversed) => {
    const short = { ...fiveHours, windowDurationMins: 300 };
    const long = { ...sevenDays, windowDurationMins: 10080 };
    const [primary, secondary] = reversed ? [long, short] : [short, long];
    expect(codexUsageWindows({ primary, secondary })).toEqual({
      available: true,
      fiveHour: {
        percent: fiveHours.usedPercent,
        resetsAt: fiveHours.resetsAt === null ? null : fiveHours.resetsAt * 1000,
      },
      sevenDay: {
        percent: sevenDays.usedPercent,
        resetsAt: sevenDays.resetsAt === null ? null : sevenDays.resetsAt * 1000,
      },
    });
  },
);
