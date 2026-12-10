import fc from "fast-check";
import { expect, it } from "vite-plus/test";
import { viewerGesture, type ViewerFrame, type ViewerGesture } from "./image-viewer";

const length = fc.integer({ min: 1, max: 2000 });
const delta = fc.integer({ min: -1500, max: 1500 });
const frame = fc.record({
  count: fc.integer({ min: 1, max: 6 }),
  image: fc.record({ width: length, height: length }),
  view: fc.record({ width: length, height: length }),
  limit: fc.constant(4),
});
const gesture: fc.Arbitrary<ViewerGesture> = fc.oneof(
  fc.record({ kind: fc.constant("pinch"), scale: fc.double({ min: 0.1, max: 8, noNaN: true }) }),
  fc.record({ kind: fc.constant("swipe"), dx: delta, dy: delta }),
  fc.record({ kind: fc.constant("drag"), dx: delta, dy: delta }),
  fc.record({ kind: fc.constant("double-tap"), x: delta, y: delta }),
  fc.constant({ kind: "tap" as const }),
  fc.record({ kind: fc.constant("step"), delta: fc.constantFrom(1 as const, -1 as const) }),
  fc.constant({ kind: "rotate" as const }),
);

const reach = (image: number, screen: number, scale: number) =>
  Math.max(0, (image * scale - screen) / 2);

it("どの指の操作を続けても、見ている画像は並びの中、拡大率は 1 倍から 4 倍、画像の端は画面の端を越えない", () => {
  fc.assert(
    fc.property(frame, fc.array(gesture, { maxLength: 30 }), (shape: ViewerFrame, gestures) => {
      let view = { index: 0, scale: 1, x: 0, y: 0 };
      for (const next of gestures) {
        view = viewerGesture(view, next, shape);
        expect({
          index: view.index >= 0 && view.index < shape.count,
          scale: view.scale >= 1 && view.scale <= 4,
          x: Math.abs(view.x) <= reach(shape.image.width, shape.view.width, view.scale) + 1e-9,
          y: Math.abs(view.y) <= reach(shape.image.height, shape.view.height, view.scale) + 1e-9,
        }).toEqual({ index: true, scale: true, x: true, y: true });
      }
    }),
  );
});

it("拡大していない画像を、最後の画像でなければ、横に 50px 以上払うと次の画像に替わる", () => {
  fc.assert(
    fc.property(
      frame.filter((shape) => shape.count > 1),
      fc.integer({ min: 50, max: 1500 }),
      (shape, distance) => {
        const view = viewerGesture(
          { index: 0, scale: 1, x: 0, y: 0 },
          { kind: "swipe", dx: -distance, dy: Math.floor(distance / 2) },
          shape,
        );

        expect(view).toEqual({ index: 1, scale: 1, x: 0, y: 0 });
      },
    ),
  );
});
