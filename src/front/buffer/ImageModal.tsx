import { useState } from "react";
import type { BufferController, ImageModal as ImageModalState } from "./controller";
import { resolveHints, type Hint } from "./hints";

const focusOnMount = (element: HTMLDivElement | null) => element?.focus();
const stepHints: Hint[] = [
  ["image.next", "次の画像"],
  ["image.prev", "前の画像"],
];

function modalHints(controller: BufferController, count: number): string {
  const entries = controller.entries();
  const escCloses = entries.some(
    (entry) =>
      entry.context === "image-modal" &&
      entry.keys === "<Esc>" &&
      entry.to !== null &&
      "action" in entry.to &&
      entry.to.action === "image.close",
  );
  const hints: Hint[] = [
    ...(count > 1 ? stepHints : []),
    [escCloses ? "Esc" : "image.close", "閉じる"],
  ];
  return resolveHints(hints, entries, controller.actions, "image-modal")
    .map(([key, label]) => `${key} ${label}`)
    .join("　");
}

export function ImageModal({
  controller,
  modal,
}: {
  controller: BufferController;
  modal: ImageModalState;
}) {
  const name = `画像 ${modal.index + 1} / ${modal.urls.length}`;
  const url = modal.urls[modal.index];
  return (
    <div
      ref={focusOnMount}
      role="dialog"
      aria-label={name}
      tabIndex={-1}
      className="absolute inset-x-0 top-0 bottom-7 z-20 flex flex-col items-center justify-center gap-2 bg-ink/60 p-8 outline-none"
      onClick={(event) => {
        if (event.target === event.currentTarget) controller.closeImageModal();
      }}
    >
      <div className="flex items-baseline gap-4">
        <p className="text-[13px] font-bold text-ground">{name}</p>
        <p className="text-xs text-ground">{modalHints(controller, modal.urls.length)}</p>
      </div>
      <ModalImage key={url} url={url} alt={name} />
    </div>
  );
}

function ModalImage({ url, alt }: { url: string; alt: string }) {
  const [state, setState] = useState<"loading" | "loaded" | "missing">("loading");
  if (state === "missing") return <p className="text-[13px] text-ground">画像が見つかりません</p>;
  return (
    <>
      {state === "loading" ? <p className="text-[13px] text-ground">読み込み中</p> : null}
      <img
        src={url}
        alt={alt}
        referrerPolicy={/^https?:\/\//i.test(url) ? "no-referrer" : undefined}
        onLoad={() => setState("loaded")}
        onError={() => setState("missing")}
        className={`min-h-0 max-w-full rounded border border-line object-contain ${state === "loading" ? "invisible absolute" : ""}`}
        style={{ maxHeight: "calc(100% - 2rem)" }}
      />
    </>
  );
}
