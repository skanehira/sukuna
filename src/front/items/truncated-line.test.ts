import { describe, expect, it } from "vite-plus/test";
import type { LineKind } from "../buffer/line";
import type { BufferSide } from "../buffer/theme";
import { clipsLine } from "./truncated-line";

describe("「…」で切る行", () => {
  it.each<[BufferSide, LineKind, boolean]>([
    ["tree", "heading", true],
    ["right", "tree", true],
    ["main", "heading", false],
  ])("%s のウィンドウの %s の行を切るかは %s", (side, kind, clips) => {
    expect(clipsLine(side, { kind, text: "行" })).toBe(clips);
  });
});
