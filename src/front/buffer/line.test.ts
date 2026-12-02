import { expect, it } from "vite-plus/test";
import { imageRun, type LineInfo } from "./line";

it("（US-014）続く画像の行のうち seq が同じものだけを 1 つの並びにし、seq が変わる行で次の並びを始める", () => {
  const image = (seq: number): LineInfo => ({ kind: "image", text: "画像", seq });
  const lines = [image(1), image(1), image(2), { kind: "text", text: "本文", seq: 2 } as const];

  expect(lines.map((_, index) => imageRun(lines, index))).toEqual([
    { start: 0, end: 2 },
    { start: 0, end: 2 },
    { start: 2, end: 3 },
    null,
  ]);
});
