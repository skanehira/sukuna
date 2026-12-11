import { useRef, useState, useSyncExternalStore, type TouchEvent } from "react";
import { loadedSize, recordSize } from "../lib/files/markdown-images";
import {
  diagramScaleLimit,
  imageScaleLimit,
  touchEnded,
  viewerGesture,
  type Size,
  type TouchPoint,
  type ViewerFrame,
  type ViewerGesture,
  type ViewerView,
} from "./image-viewer";
import type { ViewerImage, ViewerOpening } from "./routes";

const web = /^https?:\/\//i;
const frameRem = 10;
const loadingRem = 6;

function referrer(url: string) {
  return web.test(url) ? { referrerPolicy: "no-referrer" as const } : {};
}

function StripFrame({
  image,
  number,
  many,
  first,
  right,
  onOpen,
  onFailed,
}: {
  image: ViewerImage;
  number: number | null;
  many: boolean;
  first: boolean;
  right: boolean;
  onOpen: () => void;
  onFailed: (url: string) => void;
}) {
  const [size, setSize] = useState(() => loadedSize(image.url) ?? null);
  const [failed, setFailed] = useState(false);
  const width = failed
    ? undefined
    : size && size.height > 0
      ? `${(size.width / size.height) * frameRem}rem`
      : `${loadingRem}rem`;
  return (
    <button
      type="button"
      aria-label={image.alt}
      className={`relative h-40 shrink-0 snap-start overflow-hidden rounded-md border border-line bg-ground ${right && first ? "ml-auto" : ""}`}
      style={{ width, maxWidth: many ? "calc(100% - 24px)" : "100%" }}
      onClick={onOpen}
    >
      {failed ? (
        <span className="grid h-full place-items-center px-3 text-[13px] text-muted">
          画像が見つかりません
        </span>
      ) : (
        <img
          src={image.url}
          alt={image.alt}
          loading="lazy"
          {...referrer(image.url)}
          className="h-full w-full object-contain"
          onLoad={(event) => {
            recordSize(image.url, event.currentTarget);
            setSize(loadedSize(image.url) ?? null);
          }}
          onError={() => {
            setFailed(true);
            onFailed(image.url);
          }}
        />
      )}
      {number === null ? null : (
        <span
          data-image-number
          className="absolute top-1 left-1 rounded bg-raised px-1 font-mono text-[11px] text-ink"
        >
          {number}
        </span>
      )}
    </button>
  );
}

const ignoreFailure = () => {};

export function ImageStrip({
  images,
  numbered,
  right = false,
  onOpen,
  onFailed = ignoreFailure,
}: {
  images: readonly ViewerImage[];
  numbered: boolean;
  right?: boolean;
  onOpen: (index: number) => void;
  onFailed?: (url: string) => void;
}) {
  return (
    <div
      role="group"
      aria-label="画像の並び"
      className="flex snap-x snap-mandatory gap-2 self-stretch overflow-x-auto py-1 select-none"
    >
      {images.map((image, index) => (
        <StripFrame
          key={`${index}:${image.url}`}
          image={image}
          number={numbered ? index + 1 : null}
          many={images.length > 1}
          first={index === 0}
          right={right}
          onOpen={() => onOpen(index)}
          onFailed={onFailed}
        />
      ))}
    </div>
  );
}

const unchanged = () => 0;

export function useViewerScope(closeViewer: () => void): void {
  const [scope] = useState(() => () => closeViewer);
  useSyncExternalStore(scope, unchanged);
}

export type Orientation = {
  snapshot(this: void): string;
  subscribe(this: void, listener: () => void): () => void;
};

type Point = { x: number; y: number };
type Touching =
  | { kind: "one"; start: TouchPoint; last: Point }
  | { kind: "pinch"; distance: number; scale: number };

const pointOf = (touch: { clientX: number; clientY: number }): Point => ({
  x: touch.clientX,
  y: touch.clientY,
});
const spread = (touches: TouchEvent["touches"]) =>
  Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
const noFrame = {
  image: { width: 0, height: 0 },
  view: { width: 0, height: 0 },
  limit: imageScaleLimit,
};

export function ImageViewer({
  opening,
  orientation,
  onClose,
}: {
  opening: ViewerOpening;
  orientation: Orientation;
  onClose: () => void;
}) {
  const { images } = opening;
  const diagram = opening.kind === "diagram";
  const what = diagram ? "図" : "画像";
  const [natural, setNatural] = useState<{ url: string; size: Size } | null>(null);
  const [view, setView] = useState<ViewerView>({ index: opening.index, scale: 1, x: 0, y: 0 });
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const facing = useSyncExternalStore(orientation.subscribe, orientation.snapshot);
  const [seenFacing, setSeenFacing] = useState(facing);
  const area = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const touching = useRef<Touching | null>(null);
  const lastTap = useRef<TouchPoint | null>(null);
  if (facing !== seenFacing) {
    setSeenFacing(facing);
    setView(viewerGesture(view, { kind: "rotate" }, { count: images.length, ...noFrame }));
  }
  const frame = (): ViewerFrame => {
    const fitted = {
      width: picture.current?.offsetWidth ?? 0,
      height: picture.current?.offsetHeight ?? 0,
    };
    const limit = diagram
      ? diagramScaleLimit(
          {
            width: picture.current?.naturalWidth ?? 0,
            height: picture.current?.naturalHeight ?? 0,
          },
          fitted,
        )
      : imageScaleLimit;
    return {
      count: images.length,
      image: fitted,
      view: { width: area.current?.clientWidth ?? 0, height: area.current?.clientHeight ?? 0 },
      limit,
    };
  };
  const apply = (gesture: ViewerGesture) =>
    setView((current) => viewerGesture(current, gesture, frame()));
  const started = (event: TouchEvent) => {
    if (event.touches.length >= 2)
      touching.current = { kind: "pinch", distance: spread(event.touches), scale: view.scale };
    else if (event.touches.length === 1 && !touching.current) {
      const point = pointOf(event.touches[0]);
      touching.current = { kind: "one", start: { ...point, at: event.timeStamp }, last: point };
    }
  };
  const moved = (event: TouchEvent) => {
    const current = touching.current;
    if (current?.kind === "pinch" && event.touches.length >= 2)
      apply({ kind: "pinch", scale: (current.scale * spread(event.touches)) / current.distance });
    else if (current?.kind === "one" && event.touches.length === 1) {
      const point = pointOf(event.touches[0]);
      apply({ kind: "drag", dx: point.x - current.last.x, dy: point.y - current.last.y });
      current.last = point;
    }
  };
  const ended = (event: TouchEvent) => {
    const current = touching.current;
    touching.current = null;
    if (current?.kind !== "one") return;
    const end = { ...pointOf(event.changedTouches[0]), at: event.timeStamp };
    const box = area.current!.getBoundingClientRect();
    const center = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    const gesture = touchEnded(current.start, end, lastTap.current, center);
    lastTap.current = gesture.kind === "tap" ? end : null;
    apply(gesture);
  };
  const image = images[view.index];
  const many = images.length > 1;
  const size = natural?.url === image.url ? natural.size : null;
  const fit =
    diagram && size ? { width: `min(100cqw, ${(size.width / size.height) * 100}cqh)` } : {};
  const stepButton =
    "button-content h-11 w-11 rounded-full border border-surface/40 disabled:opacity-30";
  return (
    <div
      role="dialog"
      aria-label="画像のビューア"
      className="fixed inset-0 z-10 flex flex-col bg-black text-surface select-none"
    >
      <div className="flex h-12 shrink-0 items-center justify-between px-3">
        <h2 className="font-mono text-[14px]">
          {what} {view.index + 1} / {images.length}
        </h2>
        <button
          type="button"
          className="button-content h-11 min-w-11 px-2 text-[15px] font-bold"
          onClick={onClose}
        >
          閉じる
        </button>
      </div>
      <div
        ref={area}
        data-viewer-area
        className={`grid min-h-0 flex-1 touch-none place-items-center overflow-hidden ${diagram ? "[container-type:size]" : ""}`}
        onTouchStart={started}
        onTouchMove={moved}
        onTouchEnd={ended}
        onTouchCancel={() => {
          touching.current = null;
        }}
      >
        {failed.has(image.url) ? (
          <p className="text-[15px]">{diagram ? "図を出せませんでした" : "画像が見つかりません"}</p>
        ) : (
          <img
            key={view.index}
            ref={picture}
            src={image.url}
            alt={image.alt}
            draggable={false}
            {...referrer(image.url)}
            className={
              diagram && size
                ? "h-auto max-w-none rounded bg-ground"
                : "max-h-full max-w-full object-contain"
            }
            style={{
              ...fit,
              transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
            }}
            onLoad={(event) => {
              const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
              if (diagram && width > 0 && height > 0)
                setNatural({ url: image.url, size: { width, height } });
            }}
            onError={() => setFailed((current) => new Set(current).add(image.url))}
          />
        )}
      </div>
      {many ? (
        <div className="flex h-14 shrink-0 items-center justify-between px-3">
          <button
            type="button"
            aria-label={`前の${what}`}
            disabled={view.index === 0}
            className={stepButton}
            onClick={() => apply({ kind: "step", delta: -1 })}
          >
            <span
              aria-hidden="true"
              className="button-icon button-icon-chevron button-icon-chevron-back"
            />
          </button>
          <button
            type="button"
            aria-label={`次の${what}`}
            disabled={view.index === images.length - 1}
            className={stepButton}
            onClick={() => apply({ kind: "step", delta: 1 })}
          >
            <span aria-hidden="true" className="button-icon button-icon-chevron" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

function Thumbnail({
  image,
  number,
  disabled,
  onOpen,
  onRemove,
}: {
  image: ViewerImage;
  number: number;
  disabled: boolean;
  onOpen: () => void;
  onRemove: () => void;
}) {
  const [failed, setFailed] = useState(false);
  return (
    <li className="relative h-16 w-16 shrink-0">
      <button
        type="button"
        aria-label={`添えた画像 ${number}`}
        className="h-16 w-16 overflow-hidden rounded-md border border-line bg-ground"
        onClick={onOpen}
      >
        {failed ? (
          <span
            data-thumbnail-state
            className="grid h-full place-items-center text-[11px] text-muted"
          >
            見つかりません
          </span>
        ) : (
          <img
            src={image.url}
            alt=""
            className="h-full w-full object-cover"
            onError={() => setFailed(true)}
          />
        )}
      </button>
      <span
        data-image-number
        className="pointer-events-none absolute top-0.5 left-0.5 rounded bg-raised px-1 font-mono text-[11px]"
      >
        {number}
      </span>
      <button
        type="button"
        aria-label={`画像 ${number} を外す`}
        disabled={disabled}
        className="absolute top-0 right-0 grid h-11 w-11 place-items-start justify-items-end p-1 disabled:opacity-50"
        onClick={onRemove}
      >
        <span className="button-content h-5 w-5 rounded-full bg-ink text-surface">
          <span aria-hidden="true" className="button-icon button-icon-close" />
        </span>
      </button>
    </li>
  );
}

export function AttachedImages({
  images,
  uploading,
  disabled,
  onOpen,
  onRemove,
}: {
  images: readonly ViewerImage[];
  uploading: number;
  disabled: boolean;
  onOpen: (index: number) => void;
  onRemove: (index: number) => void;
}) {
  if (images.length === 0 && uploading === 0) return null;
  return (
    <ul aria-label="添えた画像" className="flex gap-2 overflow-x-auto px-1 pb-1">
      {images.map((image, index) => (
        <Thumbnail
          key={image.url}
          image={image}
          number={index + 1}
          disabled={disabled}
          onOpen={() => onOpen(index)}
          onRemove={() => onRemove(index)}
        />
      ))}
      {Array.from({ length: uploading }, (_, index) => (
        <li
          key={`uploading-${index}`}
          className="grid h-16 w-16 shrink-0 place-items-center rounded-md border border-line text-[11px] text-muted"
        >
          <span data-thumbnail-state>読み込み中</span>
        </li>
      ))}
    </ul>
  );
}
