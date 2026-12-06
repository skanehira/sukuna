import { Facet } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

export const IMAGE_FRAME = "cm-image-frame";
const IMAGE_LOADING = "cm-image-loading";
const IMAGE_MISSING = "cm-image-missing";

export type FramedImage = { url: string; alt: string };

export const imageResized = Facet.define<(view: EditorView) => void>();

function missingText(document: Document): HTMLElement {
  const missing = document.createElement("span");
  missing.textContent = "画像が見つかりません";
  return missing;
}

export function missingFrame(document: Document): HTMLElement {
  const item = document.createElement("span");
  item.className = `${IMAGE_FRAME} ${IMAGE_MISSING}`;
  item.append(missingText(document));
  return item;
}

export function imageFrame(
  document: Document,
  { url, alt }: FramedImage,
  settled: (image: HTMLImageElement | null) => void,
): HTMLElement {
  const item = document.createElement("span");
  item.className = `${IMAGE_FRAME} ${IMAGE_LOADING}`;
  const image = document.createElement("img");
  image.alt = alt;
  if (/^https?:\/\//i.test(url)) image.setAttribute("referrerpolicy", "no-referrer");
  image.addEventListener(
    "load",
    () => {
      item.classList.remove(IMAGE_LOADING);
      settled(image);
    },
    { once: true },
  );
  image.addEventListener(
    "error",
    () => {
      image.replaceWith(missingText(document));
      item.classList.remove(IMAGE_LOADING);
      item.classList.add(IMAGE_MISSING);
      settled(null);
    },
    { once: true },
  );
  image.src = url;
  item.append(image);
  return item;
}

export const imageFrameTheme = {
  [`.${IMAGE_FRAME}`]: {
    display: "inline-block",
    position: "relative",
    verticalAlign: "top",
    marginRight: "8px",
    border: "1px solid var(--color-line)",
    borderRadius: "6px",
    overflow: "hidden",
    lineHeight: "0",
    cursor: "pointer",
  },
  [`.${IMAGE_FRAME}:last-of-type`]: { marginRight: "16px" },
  [`.${IMAGE_FRAME} > img`]: {
    display: "block",
    maxWidth: "calc(100cqw - 18px)",
    maxHeight: "16rem",
    objectFit: "contain",
  },
  [`.${IMAGE_LOADING}`]: { width: "6rem", height: "4rem", boxSizing: "border-box" },
  [`.${IMAGE_LOADING} > img`]: { position: "absolute" },
  [`.${IMAGE_MISSING}`]: {
    display: "inline-flex",
    alignItems: "center",
    boxSizing: "border-box",
    height: "4rem",
    minWidth: "6rem",
    padding: "0 12px",
    fontSize: "13px",
    lineHeight: "normal",
    color: "var(--color-muted)",
  },
};
