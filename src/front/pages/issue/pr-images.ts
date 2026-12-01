import { StateField, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import type { PrLine } from "./pr-lines";
import { bufferField } from "../../buffer/state";

type ImageLoads = { loaded: (url: string) => void; failed: (url: string) => void };

class EvidenceImage extends WidgetType {
  private readonly image: NonNullable<PrLine["image"]>;
  private readonly loads: ImageLoads;

  constructor(image: NonNullable<PrLine["image"]>, loads: ImageLoads) {
    super();
    this.image = image;
    this.loads = loads;
  }

  eq(other: EvidenceImage): boolean {
    return this.image.url === other.image.url && this.image.alt === other.image.alt;
  }

  toDOM(view: EditorView): HTMLElement {
    const holder = document.createElement("div");
    const image = document.createElement("img");
    image.className = "cm-pr-evidence-image";
    image.alt = this.image.alt;
    image.referrerPolicy = "no-referrer";
    image.addEventListener(
      "load",
      () => {
        this.loads.loaded(this.image.url);
        view.requestMeasure();
      },
      { once: true },
    );
    image.addEventListener(
      "error",
      () => {
        this.loads.failed(this.image.url);
        image.remove();
        view.requestMeasure();
      },
      { once: true },
    );
    image.src = this.image.url;
    holder.append(image);
    return holder;
  }
}

function images(state: EditorState, loads: ImageLoads) {
  return Decoration.set(
    state.field(bufferField).lines.flatMap(({ image }: PrLine, index) =>
      image
        ? [
            Decoration.widget({
              widget: new EvidenceImage(image, loads),
              block: true,
              side: 1,
            }).range(state.doc.line(index + 1).to),
          ]
        : [],
    ),
  );
}

export const prImageDisplay = (loads: ImageLoads) => [
  StateField.define({
    create: (state) => images(state, loads),
    update: (current, { state, startState }) =>
      state.field(bufferField).lines === startState.field(bufferField).lines
        ? current
        : images(state, loads),
    provide: (field) => EditorView.decorations.from(field),
  }),
  EditorView.theme({
    ".cm-pr-evidence-image": {
      display: "block",
      maxWidth: "calc(100% - 2rem)",
      maxHeight: "24rem",
      objectFit: "contain",
      margin: "4px 16px 8px",
      border: "1px solid var(--color-line)",
      borderRadius: "6px",
    },
  }),
];
