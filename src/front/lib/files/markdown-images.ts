import {
  EditorSelection,
  Facet,
  StateField,
  type EditorState,
  type Range,
  type Text,
  type Transaction,
} from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import {
  IMAGE_FRAME,
  imageFrame,
  imageFrameTheme,
  imageResized,
  missingFrame,
} from "../../buffer/image-item";
import type { Band } from "../../buffer/band";
import { markdown } from "./markdown-syntax";

const IMAGE_ROW = "cm-md-images";
const BAND_CLASS: Record<Band, string> = { ai: "cm-md-images-ai", you: "cm-md-images-you" };
const CELL_IMAGE = "cm-md-cell-image";

export type ImageBase = { conversation: string; file?: string } | { project: string; file: string };
export type MarkdownImage = {
  alt: string;
  url: string | null;
  from: number;
  to: number;
  cell: boolean;
};

const WEB = /^https?:\/\//i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function decodeOnce(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function normalize(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function folder(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

export function imageUrl(location: string, base: ImageBase | null): string | null {
  if (WEB.test(location)) return location;
  if (!location || SCHEME.test(location)) return null;
  const path = decodeOnce(location);
  if (path.startsWith("/") || path.startsWith("~/"))
    return `/api/local-images?path=${encodeURIComponent(path)}`;
  if (!base) return null;
  const relative = normalize(base.file ? `${folder(base.file)}/${path}` : path);
  const scope =
    "project" in base
      ? `projects/${encodeURIComponent(base.project)}`
      : `conversations/${encodeURIComponent(base.conversation)}`;
  return `/api/${scope}/files/image?path=${encodeURIComponent(relative)}`;
}

type SyntaxNode = ReturnType<typeof markdown.parse>["topNode"];

export function inCell(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent)
    if (parent.name === "TableCell") return true;
  return false;
}

export function imageLabel(alt: string): string {
  return `[画像: ${alt.replace(/\s+/g, " ")}]`;
}

export function hasImageSyntax(source: string): boolean {
  return source.includes("![");
}

export function imageOf(
  node: SyntaxNode,
  slice: (from: number, to: number) => string,
  base: ImageBase | null,
): { alt: string; url: string | null } {
  const [opening, closing] = node.getChildren("LinkMark");
  const location = node.getChild("URL");
  return {
    alt: opening && closing ? slice(opening.to, closing.from) : "",
    url: location
      ? imageUrl(slice(location.from, location.to).replace(/^<(.*)>$/, "$1"), base)
      : null,
  };
}

export function findImages(source: string, base: ImageBase | null): MarkdownImage[] {
  if (!hasImageSyntax(source)) return [];
  const images: MarkdownImage[] = [];
  const slice = (from: number, to: number) => source.slice(from, to);
  markdown.parse(source).iterate({
    enter(ref) {
      if (ref.name !== "Image") return undefined;
      images.push({
        ...imageOf(ref.node, slice, base),
        from: ref.from,
        to: ref.to,
        cell: inCell(ref.node),
      });
      return false;
    },
  });
  return images;
}

export const markdownImageBase = Facet.define<ImageBase, ImageBase | null>({
  combine: (values) => values[0] ?? null,
});

type Size = { width: number; height: number };
const sizes = new Map<string, Size>();
const failedInView = new WeakMap<EditorView, Set<string>>();

export function recordSize(url: string, image: HTMLImageElement): void {
  sizes.set(url, { width: image.naturalWidth, height: image.naturalHeight });
}

function failedImages(view: EditorView): Set<string> {
  let failed = failedInView.get(view);
  if (!failed) {
    failed = new Set();
    failedInView.set(view, failed);
  }
  return failed;
}

function resizedIn(view: EditorView): void {
  for (const resized of view.state.facet(imageResized)) resized(view);
}

export function loadedSize(url: string): Size | undefined {
  return sizes.get(url);
}

export type FontSizes = { line: number; root: number };
const CELL_IMAGE_HEIGHT_REM = 16;

export function cellImageWidth(url: string, fonts: FontSizes): number | null {
  const size = sizes.get(url);
  if (!size || size.height === 0) return null;
  const height = Math.min(size.height, CELL_IMAGE_HEIGHT_REM * fonts.root);
  return (size.width * height) / size.height / fonts.line;
}

function cellImageElement(document: Document, url: string, alt: string): HTMLImageElement {
  const image = document.createElement("img");
  image.alt = alt;
  if (WEB.test(url)) image.setAttribute("referrerpolicy", "no-referrer");
  image.src = url;
  return image;
}

function selectLineOf(view: EditorView, element: Element): void {
  const line = view.state.doc.lineAt(view.posAtDOM(element));
  view.focus();
  view.dispatch({ selection: EditorSelection.single(line.from), userEvent: "select.pointer" });
}

export class CellImage extends WidgetType {
  private readonly url: string;
  private readonly alt: string;
  private readonly loaded: (view: EditorView) => void;

  constructor(url: string, alt: string, loaded: (view: EditorView) => void) {
    super();
    this.url = url;
    this.alt = alt;
    this.loaded = loaded;
  }
  eq(other: CellImage): boolean {
    return other.url === this.url && other.alt === this.alt;
  }
  toDOM(view: EditorView): HTMLElement {
    const document = view.dom.ownerDocument;
    const box = document.createElement("span");
    box.className = CELL_IMAGE;
    box.addEventListener("click", () => selectLineOf(view, box));
    const label = document.createElement("span");
    label.className = "cm-file-link";
    label.textContent = imageLabel(this.alt);
    const failed = failedImages(view);
    if (failed.has(this.url)) {
      box.append(label);
      return box;
    }
    const image = cellImageElement(document, this.url, this.alt);
    if (sizes.has(this.url)) {
      box.append(image);
      return box;
    }
    image.style.display = "none";
    image.addEventListener(
      "load",
      () => {
        recordSize(this.url, image);
        label.remove();
        image.style.removeProperty("display");
        this.loaded(view);
        resizedIn(view);
      },
      { once: true },
    );
    image.addEventListener(
      "error",
      () => {
        failed.add(this.url);
        image.remove();
      },
      { once: true },
    );
    box.append(label, image);
    return box;
  }
}

type ShownImage = MarkdownImage & { url: string; line: number };
export type ImageChunk = { from: number; to: number; images: ShownImage[] };
type ImageState = { chunks: ImageChunk[]; decorations: DecorationSet };

function chunkAt(chunks: readonly ImageChunk[], pos: number): ImageChunk | undefined {
  return chunks.find((chunk) => chunk.from <= pos && pos <= chunk.to);
}

class ImageRow extends WidgetType {
  private readonly images: readonly ShownImage[];
  private readonly band: Band | null;

  constructor(images: readonly ShownImage[], band: Band | null) {
    super();
    this.images = images;
    this.band = band;
  }
  eq(other: ImageRow): boolean {
    return (
      other.band === this.band &&
      other.images.length === this.images.length &&
      other.images.every(
        (image, index) =>
          image.url === this.images[index].url && image.alt === this.images[index].alt,
      )
    );
  }
  get estimatedHeight(): number {
    return 76;
  }
  toDOM(view: EditorView): HTMLElement {
    const row = view.dom.ownerDocument.createElement("div");
    row.className = this.band ? `${IMAGE_ROW} ${BAND_CLASS[this.band]}` : IMAGE_ROW;
    const failed = failedImages(view);
    for (const image of this.images) {
      const frame = failed.has(image.url)
        ? missingFrame(view.dom.ownerDocument)
        : imageFrame(view.dom.ownerDocument, image, (loaded) => {
            if (loaded) recordSize(image.url, loaded);
            else failed.add(image.url);
            view.requestMeasure();
            resizedIn(view);
          });
      frame.addEventListener("click", () => {
        const line = view.state.doc.lineAt(view.posAtDOM(row));
        view.focus();
        view.dispatch({
          selection: EditorSelection.single(line.from),
          userEvent: "select.pointer",
        });
      });
      row.append(frame);
    }
    return row;
  }
}

function imageChunk(doc: Text, from: number, to: number, base: ImageBase | null): ImageChunk {
  const images = findImages(doc.sliceString(from, to), base).flatMap((image): ShownImage[] =>
    image.url === null
      ? []
      : [
          {
            ...image,
            url: image.url,
            from: image.from + from,
            to: image.to + from,
            line: doc.lineAt(image.to + from).number,
          },
        ],
  );
  return { from, to, images };
}

export type ImageSpan = {
  from: number;
  to: number;
  band?: Band | null;
  ranges?: { from: number; to: number }[];
};

function imageState(state: EditorState, spans: readonly ImageSpan[]): ImageState {
  const base = state.facet(markdownImageBase);
  const ranges: Range<Decoration>[] = [];
  const chunks: ImageChunk[] = [];
  for (const { from, to, band = null, ranges: parts = [{ from, to }] } of spans) {
    const chunk = {
      from,
      to,
      images: parts.flatMap((part) => imageChunk(state.doc, part.from, part.to, base).images),
    };
    if (chunk.images.length === 0) continue;
    chunks.push(chunk);
    const rows = new Map<number, ShownImage[]>();
    for (const image of chunk.images)
      if (!image.cell) rows.set(image.line, [...(rows.get(image.line) ?? []), image]);
    for (const [line, images] of rows)
      ranges.push(
        Decoration.widget({ widget: new ImageRow(images, band), block: true, side: 1 }).range(
          state.doc.line(line).to,
        ),
      );
  }
  return { chunks, decorations: Decoration.set(ranges, true) };
}

const imageChunksOf = Facet.define<(state: EditorState) => ImageChunk[]>();

export type ImageSpans = (state: EditorState) => ImageSpan[];

export function markdownImageField(spans: ImageSpans, changed: (tr: Transaction) => boolean) {
  const field = StateField.define<ImageState>({
    create: (state) => imageState(state, spans(state)),
    update: (value, tr) =>
      changed(tr) || tr.startState.facet(markdownImageBase) !== tr.state.facet(markdownImageBase)
        ? imageState(tr.state, spans(tr.state))
        : value,
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
  });
  return [field, imageChunksOf.of((state) => state.field(field).chunks)];
}

export type ModalImages = { urls: string[]; index: number };

function modalList(view: EditorView, chunk: ImageChunk): ShownImage[] {
  const failed = failedImages(view);
  return chunk.images.filter(({ url }) => !failed.has(url));
}

function chunksAt(state: EditorState, pos: number): ImageChunk | undefined {
  for (const chunks of state.facet(imageChunksOf)) {
    const chunk = chunkAt(chunks(state), pos);
    if (chunk) return chunk;
  }
  return undefined;
}

export function imagesAtCursor(view: EditorView): ModalImages | null {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const chunk = chunksAt(state, line.from);
  if (!chunk) return null;
  const list = modalList(view, chunk);
  const index = list.findIndex((image) => image.line === line.number);
  return index < 0 ? null : { urls: list.map(({ url }) => url), index };
}

export function isMarkdownImage(target: Element): boolean {
  return target.closest(`.${IMAGE_ROW}, .${CELL_IMAGE}`) !== null;
}

function clickedImage(view: EditorView, target: Element): ShownImage | undefined {
  const cell = target.closest(`.${CELL_IMAGE}`);
  if (cell) {
    const from = view.posAtDOM(cell);
    return chunksAt(view.state, from)?.images.find((image) => image.cell && image.from === from);
  }
  const frame = target.closest(`.${IMAGE_ROW} > .${IMAGE_FRAME}`);
  const row = frame?.parentElement;
  if (!frame || !row) return undefined;
  const line = view.state.doc.lineAt(view.posAtDOM(row));
  return chunksAt(view.state, line.from)?.images.filter(
    (shown) => shown.line === line.number && !shown.cell,
  )[[...row.children].indexOf(frame)];
}

export function imagesAtElement(view: EditorView, target: Element): ModalImages | null {
  const image = clickedImage(view, target);
  const chunk = image && chunksAt(view.state, image.from);
  if (!chunk) return null;
  const list = modalList(view, chunk);
  const index = image ? list.indexOf(image) : -1;
  return index < 0 ? null : { urls: list.map(({ url }) => url), index };
}

export const markdownImageTheme = {
  ...imageFrameTheme,
  [`.${CELL_IMAGE} > img`]: {
    display: "inline-block",
    verticalAlign: "top",
    maxWidth: "100%",
    maxHeight: "16rem",
    objectFit: "contain",
    border: "1px solid var(--color-line)",
    borderRadius: "6px",
  },
  [`.${IMAGE_ROW}`]: {
    containerType: "inline-size",
    whiteSpace: "nowrap",
    overflowX: "auto",
    overflowY: "hidden",
    padding: "4px 0 8px 16px",
    lineHeight: "0",
  },
  [`.${BAND_CLASS.ai}`]: {
    marginLeft: "8px",
    boxShadow: "inset 3px 0 0 color-mix(in srgb, var(--color-ink) 28%, transparent)",
  },
  [`.${BAND_CLASS.you}`]: {
    marginLeft: "8px",
    marginRight: "16px",
    backgroundColor: "var(--color-raised)",
    boxShadow: "inset 3px 0 0 var(--color-accent)",
  },
  [`.${IMAGE_ROW}::-webkit-scrollbar`]: { height: "8px" },
  [`.${IMAGE_ROW}::-webkit-scrollbar-thumb`]: {
    backgroundColor: "var(--color-line)",
    borderRadius: "4px",
  },
};
