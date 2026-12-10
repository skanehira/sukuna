import { expect, it } from "vite-plus/test";
import {
  diagramScaleLimit,
  touchEnded,
  viewerGesture,
  type ViewerFrame,
  type ViewerView,
} from "./image-viewer";

const frame: ViewerFrame = {
  count: 3,
  image: { width: 300, height: 200 },
  view: { width: 400, height: 800 },
  limit: 4,
};
const fit: ViewerView = { index: 1, scale: 1, x: 0, y: 0 };
const zoomed: ViewerView = { index: 1, scale: 2, x: 0, y: 0 };

it.each([
  { label: "1 倍より小さく", scale: 0.5, expected: 1 },
  { label: "1 倍から 4 倍のあいだに", scale: 2.5, expected: 2.5 },
  { label: "4 倍より大きく", scale: 4.5, expected: 4 },
])("2 本の指で $label 変えると、拡大率は $expected 倍になる", ({ scale, expected }) => {
  expect(viewerGesture(fit, { kind: "pinch", scale }, frame)).toEqual({ ...fit, scale: expected });
});

it.each([
  { label: "元の大きさの 2 倍で出す拡大率が 4 倍より小さい図は、4 倍", fitted: 600, expected: 4 },
  { label: "1 倍の大きさがまだ測れない図は、4 倍", fitted: 0, expected: 4 },
])("図の拡大率の上限は、$label (元の幅 1000px)", ({ fitted, expected }) => {
  expect(
    diagramScaleLimit({ width: 1000, height: 2500 }, { width: fitted, height: fitted * 2.5 }),
  ).toBe(expected);
});

it("拡大した画像を 2 本の指で 1 倍まで狭めると、ずらした位置も真ん中に戻る", () => {
  expect(
    viewerGesture({ index: 1, scale: 2, x: 50, y: 0 }, { kind: "pinch", scale: 1 }, frame),
  ).toEqual(fit);
});

it("拡大していない画像を 1 本の指で右に払うと、前の画像に替わる", () => {
  expect(viewerGesture(fit, { kind: "swipe", dx: 80, dy: 10 }, frame)).toEqual({
    ...fit,
    index: 0,
  });
});

it.each([
  { label: "最後の画像を左", view: { ...fit, index: 2 }, dx: -80 },
  { label: "最初の画像を右", view: { ...fit, index: 0 }, dx: 80 },
])("$label に払っても、画像は替わらない", ({ view, dx }) => {
  expect(viewerGesture(view, { kind: "swipe", dx, dy: 0 }, frame)).toEqual(view);
});

it("拡大していない画像を 1 本の指で上下に払っても、何も起きない", () => {
  expect(viewerGesture(fit, { kind: "swipe", dx: 60, dy: 120 }, frame)).toEqual(fit);
});

it("払う距離が 50px に届かなければ、画像は替わらない", () => {
  expect(viewerGesture(fit, { kind: "swipe", dx: -49, dy: 0 }, frame)).toEqual(fit);
});

it("払う距離がちょうど 50px なら、画像が替わる", () => {
  expect(viewerGesture(fit, { kind: "swipe", dx: -50, dy: 0 }, frame)).toEqual({
    ...fit,
    index: 2,
  });
});

it("拡大した画像を 1 本の指で払っても画像は替わらず、指を離しても動かした位置のまま", () => {
  const moved = { ...zoomed, x: 40 };

  expect(viewerGesture(moved, { kind: "swipe", dx: -200, dy: 0 }, frame)).toEqual(moved);
});

it("拡大した画像を 1 本の指で動かすと、画像が同じだけ動く", () => {
  expect(viewerGesture(zoomed, { kind: "drag", dx: 30, dy: -10 }, frame)).toEqual({
    ...zoomed,
    x: 30,
    y: 0,
  });
});

it("拡大した画像は、端が画面の端を越えるところで止まる", () => {
  const tall = { ...frame, image: { width: 300, height: 600 } };

  expect(viewerGesture(zoomed, { kind: "drag", dx: 500, dy: -500 }, tall)).toEqual({
    ...zoomed,
    x: 100,
    y: -200,
  });
});

it("拡大していない画像を 2 回続けて押すと、押した位置を中心に 2 倍にする", () => {
  expect(viewerGesture(fit, { kind: "double-tap", x: 40, y: 0 }, frame)).toEqual({
    ...fit,
    scale: 2,
    x: -40,
    y: 0,
  });
});

it("拡大した画像を 2 回続けて押すと、1 倍に戻す", () => {
  expect(viewerGesture({ ...zoomed, x: 30 }, { kind: "double-tap", x: 0, y: 0 }, frame)).toEqual(
    fit,
  );
});

it("1 回押しても、何も起きない", () => {
  expect(viewerGesture(zoomed, { kind: "tap" }, frame)).toEqual(zoomed);
});

it.each([
  { label: "次の画像", delta: 1 as const, index: 2 },
  { label: "前の画像", delta: -1 as const, index: 0 },
])("拡大したまま「$label」を押すと、画像が替わり拡大は 1 倍に戻る", ({ delta, index }) => {
  expect(viewerGesture({ ...zoomed, x: 20 }, { kind: "step", delta }, frame)).toEqual({
    ...fit,
    index,
  });
});

it("画面の向きを変えると、拡大を 1 倍に戻す", () => {
  expect(viewerGesture({ ...zoomed, x: 20 }, { kind: "rotate" }, frame)).toEqual(fit);
});

it.each([
  {
    label: "ほとんど動かさずに離すと 1 回押したことになる",
    start: { x: 100, y: 100, at: 0 },
    end: { x: 105, y: 96, at: 120 },
    lastTap: null,
    gesture: { kind: "tap" },
  },
  {
    label:
      "前に押してから 300 ミリ秒以内に 30px 以内をもう一度押すと、画面の真ん中から見た位置で 2 回続けて押したことになる",
    start: { x: 130, y: 100, at: 300 },
    end: { x: 130, y: 100, at: 380 },
    lastTap: { x: 100, y: 100, at: 0 },
    gesture: { kind: "double-tap", x: -65, y: -300 },
  },
  {
    label: "前に押してから 300 ミリ秒を超えて押すと 1 回押したことになる",
    start: { x: 100, y: 100, at: 301 },
    end: { x: 100, y: 100, at: 381 },
    lastTap: { x: 100, y: 100, at: 0 },
    gesture: { kind: "tap" },
  },
  {
    label: "前に押した位置から 30px を超えて離れたところを押すと 1 回押したことになる",
    start: { x: 131, y: 100, at: 100 },
    end: { x: 131, y: 100, at: 150 },
    lastTap: { x: 100, y: 100, at: 0 },
    gesture: { kind: "tap" },
  },
  {
    label: "指を動かしてから離すと払ったことになる",
    start: { x: 200, y: 100, at: 0 },
    end: { x: 120, y: 110, at: 200 },
    lastTap: null,
    gesture: { kind: "swipe", dx: -80, dy: 10 },
  },
] as const)("1 本の指を $label", ({ start, end, lastTap, gesture }) => {
  expect(touchEnded(start, end, lastTap, { x: 195, y: 400 })).toEqual(gesture);
});
