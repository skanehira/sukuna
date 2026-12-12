import type { Extension } from "@codemirror/state";
import { gutter, GutterMarker } from "@codemirror/view";
import { strongestSymbol } from "../lib/stock/marks";
import { headingLines, markField, type BufferMarks } from "./marks";
import { bufferField } from "./state";
import { MARK_GUTTER } from "./theme";

class MarkMarker extends GutterMarker {
  private readonly value: string;

  constructor(value: string) {
    super();
    this.value = value;
  }

  eq(other: GutterMarker): boolean {
    return other instanceof MarkMarker && other.value === this.value;
  }

  toDOM(): Node {
    const element = document.createElement("span");
    element.textContent = this.value;
    return element;
  }
}

function markGutter(field?: ReturnType<typeof markField>): Extension {
  return gutter({
    class: MARK_GUTTER,
    renderEmptyElements: true,
    lineMarkerChange: (update) =>
      update.startState.field(bufferField).lines !== update.state.field(bufferField).lines ||
      (field !== undefined && update.startState.field(field) !== update.state.field(field)),
    lineMarker(view, block) {
      const index = view.state.doc.lineAt(block.from).number - 1;
      const mark = strongestSymbol(
        headingLines(view.state, index).map(
          (line) =>
            (field && view.state.field(field).get(line)) ??
            view.state.field(bufferField).lines[line]?.mark,
        ),
      );
      if (mark === undefined || mark === "") return null;
      return new MarkMarker(mark);
    },
  });
}

export function bufferGutters(marks?: BufferMarks): Extension[] {
  const field = marks && markField(marks);
  return field ? [field, markGutter(field)] : [markGutter()];
}
