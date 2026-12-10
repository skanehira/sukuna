export type Size = { width: number; height: number };
export type ViewerView = { index: number; scale: number; x: number; y: number };
export type ViewerFrame = { count: number; image: Size; view: Size; limit: number };
export type ViewerGesture =
  | { kind: "pinch"; scale: number }
  | { kind: "swipe"; dx: number; dy: number }
  | { kind: "drag"; dx: number; dy: number }
  | { kind: "double-tap"; x: number; y: number }
  | { kind: "tap" }
  | { kind: "step"; delta: 1 | -1 }
  | { kind: "rotate" };
export type TouchPoint = { x: number; y: number; at: number };

const minScale = 1;
export const imageScaleLimit = 4;
const doubleTapScale = 2;
const swipeDistance = 50;
const tapSlop = 10;
const doubleTapMs = 300;
const doubleTapDistance = 30;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

export function diagramScaleLimit(natural: Size, fitted: Size): number {
  if (fitted.width <= 0) return imageScaleLimit;
  return Math.max(imageScaleLimit, (2 * natural.width) / fitted.width);
}

function placed(view: ViewerView, frame: ViewerFrame): ViewerView {
  const limit = (image: number, screen: number) => Math.max(0, (image * view.scale - screen) / 2);
  const x = limit(frame.image.width, frame.view.width);
  const y = limit(frame.image.height, frame.view.height);
  return { ...view, x: clamp(view.x, -x, x) || 0, y: clamp(view.y, -y, y) || 0 };
}

function shown(index: number): ViewerView {
  return { index, scale: minScale, x: 0, y: 0 };
}

function stepped(view: ViewerView, delta: number, frame: ViewerFrame): ViewerView {
  const index = view.index + delta;
  return index < 0 || index >= frame.count ? view : shown(index);
}

export function viewerGesture(
  view: ViewerView,
  gesture: ViewerGesture,
  frame: ViewerFrame,
): ViewerView {
  const zoomed = view.scale > minScale;
  switch (gesture.kind) {
    case "pinch": {
      const scale = clamp(gesture.scale, minScale, frame.limit);
      const ratio = scale / view.scale;
      return placed({ ...view, scale, x: view.x * ratio, y: view.y * ratio }, frame);
    }
    case "swipe":
      if (zoomed || Math.abs(gesture.dx) <= Math.abs(gesture.dy)) return view;
      if (Math.abs(gesture.dx) < swipeDistance) return view;
      return stepped(view, gesture.dx < 0 ? 1 : -1, frame);
    case "drag":
      if (!zoomed) return view;
      return placed({ ...view, x: view.x + gesture.dx, y: view.y + gesture.dy }, frame);
    case "double-tap": {
      if (zoomed) return shown(view.index);
      const at = (point: number, offset: number) =>
        point - (doubleTapScale * (point - offset)) / view.scale;
      return placed(
        {
          ...view,
          scale: doubleTapScale,
          x: at(gesture.x, view.x),
          y: at(gesture.y, view.y),
        },
        frame,
      );
    }
    case "tap":
      return view;
    case "step":
      return stepped(view, gesture.delta, frame);
    case "rotate":
      return shown(view.index);
  }
}

export function touchEnded(
  start: TouchPoint,
  end: TouchPoint,
  lastTap: TouchPoint | null,
  center: { x: number; y: number },
): ViewerGesture {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (Math.hypot(dx, dy) >= tapSlop) return { kind: "swipe", dx, dy };
  const repeated =
    lastTap !== null &&
    start.at - lastTap.at <= doubleTapMs &&
    Math.hypot(start.x - lastTap.x, start.y - lastTap.y) <= doubleTapDistance;
  return repeated
    ? { kind: "double-tap", x: end.x - center.x, y: end.y - center.y }
    : { kind: "tap" };
}
