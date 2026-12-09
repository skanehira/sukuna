import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { diagramMaxWidth } from "./markdown-mermaid";

const length = fc.integer({ min: 1, max: 4000 });

test.prop([length, length, length])(
  "図の幅の上限は、元の幅を超えず、その幅で描いた高さがウィンドウの高さの半分を超えず、どちらかにちょうど届く",
  (width, height, half) => {
    const shown = diagramMaxWidth({ width, height }, half);
    const shownHeight = (shown * height) / width;
    expect({
      notWider: shown <= width,
      notTaller: shownHeight <= half + 1e-9,
      reaches: shown === width || Math.abs(shownHeight - half) < 1e-9,
    }).toEqual({ notWider: true, notTaller: true, reaches: true });
  },
);
