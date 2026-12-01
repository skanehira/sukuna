import { useState } from "react";
import type { BufferController, ImageModal as ImageModalState } from "./controller";

const focusOnMount = (element: HTMLDivElement | null) => element?.focus();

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
      <p className="text-[13px] font-bold text-ground">{name}</p>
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
        onLoad={() => setState("loaded")}
        onError={() => setState("missing")}
        className={`min-h-0 max-w-full rounded border border-line object-contain ${state === "loading" ? "invisible absolute" : ""}`}
        style={{ maxHeight: "calc(100% - 2rem)" }}
      />
    </>
  );
}
