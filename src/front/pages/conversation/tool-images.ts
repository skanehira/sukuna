import { StateField, type EditorState, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import type { ConversationLine } from "../../lib/conversation/lines";
import { bandOf } from "../../buffer/band";
import { revealTailAfterResize } from "../../buffer/Buffer";
import { BAND_LAST, BAND_YOU } from "../../buffer/theme";
import { isBody } from "../../buffer/decorate";
import { bufferField } from "../../buffer/state";

const SENT_IMAGE = "cm-sent-image";
const SENT_IMAGE_LAST = "cm-sent-image-last";
const SENT_IMAGE_LINE = "cm-sent-image-line";

type SentBand = "none" | "middle" | "last";

class ToolResultImage extends WidgetType {
  private readonly image: NonNullable<ConversationLine["image"]>;
  private readonly band: SentBand;

  constructor(image: NonNullable<ConversationLine["image"]>, band: SentBand) {
    super();
    this.image = image;
    this.band = band;
  }

  eq(other: ToolResultImage): boolean {
    return (
      this.image.url === other.image.url &&
      this.image.alt === other.image.alt &&
      this.band === other.band
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const holder = document.createElement("div");
    if (this.band !== "none")
      holder.className = this.band === "last" ? `${SENT_IMAGE} ${SENT_IMAGE_LAST}` : SENT_IMAGE;
    const image = document.createElement("img");
    image.className = "cm-tool-result-image";
    image.alt = this.image.alt;
    image.addEventListener(
      "load",
      () => {
        view.requestMeasure();
        revealTailAfterResize(view);
      },
      { once: true },
    );
    image.addEventListener(
      "error",
      () => {
        const missing = document.createElement("div");
        missing.className = "cm-tool-result-image-missing";
        missing.textContent = "画像が見つかりません";
        image.replaceWith(missing);
        view.requestMeasure();
        revealTailAfterResize(view);
      },
      { once: true },
    );
    image.src = this.image.url;
    holder.append(image);
    return holder;
  }
}

function images(state: EditorState) {
  const lines: ConversationLine[] = state.field(bufferField).lines;
  return Decoration.set(
    lines.flatMap(({ image }, index): Range<Decoration>[] => {
      if (!image) return [];
      const line = state.doc.line(index + 1);
      const sent = bandOf(lines, index) === "you";
      const band: SentBand = !sent ? "none" : isBody(lines[index + 1]) ? "middle" : "last";
      return [
        ...(sent ? [Decoration.line({ class: SENT_IMAGE_LINE }).range(line.from)] : []),
        Decoration.widget({ widget: new ToolResultImage(image, band), block: true, side: 1 }).range(
          line.to,
        ),
      ];
    }),
    true,
  );
}

const toolResultImages = StateField.define({
  create: images,
  update: (current, { state, startState }) =>
    state.field(bufferField).lines === startState.field(bufferField).lines
      ? current
      : images(state),
  provide: (field) => EditorView.decorations.from(field),
});

export const toolImageDisplay = [
  toolResultImages,
  EditorView.theme({
    ".cm-tool-result-image": {
      display: "block",
      maxWidth: "calc(100% - 2rem)",
      maxHeight: "16rem",
      objectFit: "contain",
      margin: "4px 16px 8px",
      border: "1px solid var(--color-line)",
      borderRadius: "6px",
    },
    ".cm-tool-result-image-missing": {
      margin: "4px 16px 8px",
      fontSize: "13px",
      color: "var(--color-muted)",
    },
    [`.${SENT_IMAGE}`]: {
      display: "flow-root",
      marginLeft: "8px",
      marginRight: "16px",
      backgroundColor: "var(--color-raised)",
      boxShadow: "inset 3px 0 0 var(--color-accent)",
    },
    [`.${SENT_IMAGE}.${SENT_IMAGE_LAST}`]: { borderBottomRightRadius: "8px" },
    [`.cm-line.${BAND_YOU}.${BAND_LAST}.${SENT_IMAGE_LINE}`]: { borderBottomRightRadius: "0" },
  }),
];
