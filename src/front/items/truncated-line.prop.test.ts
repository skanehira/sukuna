import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { placeFullLine } from "./truncated-line";

const MARGIN = 8;
const placement = fc.integer({ min: 2 * MARGIN, max: 4000 }).chain((screenWidth) =>
  fc.record({
    screenWidth: fc.constant(screenWidth),
    lineLeft: fc.integer({ min: 0, max: screenWidth }),
    fullWidth: fc.integer({ min: 1, max: 6000 }),
  }),
);

test.prop([placement])(
  "全文の表示は、左端が画面の左端から 8px 以上、右端が画面の右端から 8px 内側以内に収まる",
  (input) => {
    const spot = placeFullLine(input);

    expect(spot.left).toBeGreaterThanOrEqual(MARGIN);
    expect(spot.left + spot.width).toBeLessThanOrEqual(input.screenWidth - MARGIN);
  },
);

test.prop([placement])(
  "収まる幅の全文は切らずに、行の左端から出せれば行の左端から、右端が越えるなら右端を画面の右端から 8px 内側にそろえて出す。収まらない全文は左端 8px から画面の幅に収まる所までで切る",
  (input) => {
    const { screenWidth, lineLeft, fullWidth } = input;
    const room = screenWidth - 2 * MARGIN;
    const overRight = lineLeft + fullWidth > screenWidth - MARGIN;

    expect(placeFullLine(input)).toEqual(
      fullWidth > room
        ? { left: MARGIN, width: room }
        : {
            left: overRight ? screenWidth - MARGIN - fullWidth : Math.max(MARGIN, lineLeft),
            width: fullWidth,
          },
    );
  },
);
