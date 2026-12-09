import { fc, test } from "@fast-check/vitest";
import { expect, it } from "vite-plus/test";
import { diagramLayout } from "./ImageModal";

const length = fc.integer({ min: 1, max: 3000 });

test.prop([length, length, length, length])(
  "出す範囲に元の大きさで収まる図は、縦横比を保ち、範囲の幅か高さにちょうど届くまで拡大する",
  (width, height, extraWidth, extraHeight) => {
    const area = { width: width + extraWidth - 1, height: height + extraHeight - 1 };
    const shown = diagramLayout({ width, height }, area);
    expect({
      scroll: shown.scroll,
      inside: shown.width <= area.width + 1e-9 && shown.height <= area.height + 1e-9,
      reaches:
        Math.abs(shown.width - area.width) < 1e-9 || Math.abs(shown.height - area.height) < 1e-9,
      ratio: Math.abs(shown.width * height - shown.height * width) < 1e-6,
    }).toEqual({ scroll: false, inside: true, reaches: true, ratio: true });
  },
);

test.prop([length, length, length, fc.boolean()])(
  "出す範囲に元の大きさで収まらない図は、元の大きさのままスクロールさせる",
  (width, height, over, wide) => {
    const area = wide
      ? { width: width - 1, height: height + over }
      : { width: width + over, height: height - 1 };
    expect(diagramLayout({ width, height }, area)).toEqual({ scroll: true, width, height });
  },
);

it("範囲とちょうど同じ大きさの図は、拡大もスクロールもしない", () => {
  expect(diagramLayout({ width: 400, height: 300 }, { width: 400, height: 300 })).toEqual({
    scroll: false,
    width: 400,
    height: 300,
  });
});
