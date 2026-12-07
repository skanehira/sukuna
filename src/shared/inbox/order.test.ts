import { expect, it } from "vite-plus/test";
import { formatElapsed } from "./elapsed";
it.each([
  [0, "0秒前"],
  [59999, "59秒前"],
  [60000, "1分前"],
  [3599999, "59分前"],
  [3600000, "1時間前"],
  [86399999, "23時間前"],
  [86400000, "1日前"],
  [172800000, "2日前"],
] as const)("経過 %i ms を %s と書く", (elapsed, expected) => {
  expect(formatElapsed(100, { now: () => 100 + elapsed })).toBe(expected);
});
