import { Fragment, useMemo, useState } from "react";
import { findImages, imageLabel, imageOf, type ImageBase } from "../lib/files/markdown-images";
import { markdownSpans, plainDoc, type InlineFormat } from "../lib/files/markdown-ranges";
import { markdown } from "../lib/files/markdown-syntax";
import { ImageStrip } from "./images";
import { quoteLineAttribute } from "./quote";
import type { ViewerImage } from "./routes";

type Interval = { from: number; to: number };
type Atom = Interval & { label: string };
type Segment =
  | { kind: "text"; from: number; text: string; formats: InlineFormat[] }
  | ({ kind: "atom" } & Atom);
type LineStyle = { heading: number; code: boolean; rule: boolean; quote: boolean };
export type MarkdownLine = { text: string; segments: Segment[]; style: LineStyle };

const formatClass: Record<InlineFormat, string> = {
  strong: "font-bold",
  emphasis: "italic",
  "inline-code": "rounded bg-raised px-0.5 font-mono text-[13px]",
  strike: "line-through",
  link: "text-accent",
};
const headingClass = [
  "",
  "text-[17px] font-bold",
  "text-[16px] font-bold",
  "text-[15px] font-bold",
];

function structuralAtoms(tree: ReturnType<typeof markdown.parse>, text: string): Atom[] {
  const atoms: Atom[] = [];
  const spacesAfter = (to: number, limit: number) => {
    let end = to;
    while (end - to < limit && (text[end] === " " || text[end] === "\t")) end += 1;
    return end;
  };
  tree.iterate({
    enter(ref) {
      const mark = text.slice(ref.from, ref.to);
      if (ref.name === "ListMark") {
        const ordered = ref.node.parent?.parent?.name === "OrderedList";
        atoms.push({
          from: ref.from,
          to: spacesAfter(ref.to, Infinity),
          label: ordered ? mark : "•",
        });
      } else if (ref.name === "TaskMarker") {
        atoms.push({
          from: ref.from,
          to: spacesAfter(ref.to, Infinity),
          label: /x/i.test(mark) ? "☑" : "☐",
        });
      } else if (ref.name === "QuoteMark") {
        atoms.push({ from: ref.from, to: spacesAfter(ref.to, 1), label: "" });
      } else if (ref.name === "TableDelimiter") {
        atoms.push({ from: ref.from, to: ref.to, label: mark.includes("-") ? "" : "│" });
      }
    },
  });
  return atoms;
}

export function markdownLines(text: string): MarkdownLine[] {
  const tree = markdown.parse(text);
  const doc = plainDoc(text);
  const spans = markdownSpans(doc, 0, 0, text.length, tree);
  const slice = (from: number, to: number) => text.slice(from, to);
  const hidden: Interval[] = [];
  const atoms: Atom[] = structuralAtoms(tree, text);
  const marks: (Interval & { format: InlineFormat })[] = [];
  const styles = new Map<number, Partial<LineStyle>>();
  const style = (number: number, patch: Partial<LineStyle>) =>
    styles.set(number, { ...styles.get(number), ...patch });
  for (const span of spans) {
    if (span.kind === "hide") {
      if (span.image)
        atoms.push({
          from: span.from,
          to: span.to,
          label: imageLabel(imageOf(span.image, slice, null).alt),
        });
      else hidden.push(span);
    } else if (span.kind === "mark") marks.push(span);
    else if (span.kind === "line")
      style(
        span.number,
        span.format === "heading"
          ? { heading: span.level ?? 1 }
          : span.format === "code"
            ? { code: true }
            : { rule: true },
      );
  }
  for (const atom of atoms) {
    if (atom.label === "" && text.slice(atom.from, atom.to).startsWith(">"))
      style(doc.lineAt(atom.from).number, { quote: true });
  }
  return text.split("\n").map((lineText, index) => {
    const line = doc.line(index + 1);
    const local = <T extends Interval>(items: T[]) =>
      items
        .filter((item) => item.from < line.to && item.to > line.from)
        .map((item) => ({
          ...item,
          from: Math.max(item.from, line.from) - line.from,
          to: Math.min(item.to, line.to) - line.from,
        }));
    const lineAtoms = local(atoms);
    const lineHidden = local(hidden);
    const lineMarks = local(marks);
    const cuts = new Set([0, lineText.length]);
    for (const item of [...lineAtoms, ...lineHidden, ...lineMarks]) {
      cuts.add(item.from);
      cuts.add(item.to);
    }
    const points = [...cuts].sort((a, b) => a - b);
    const segments: Segment[] = [];
    const placed = new Set<Atom>();
    for (let index = 0; index + 1 < points.length; index++) {
      const from = points[index];
      const to = points[index + 1];
      const atom = lineAtoms.find((item) => item.from <= from && to <= item.to);
      if (atom) {
        if (!placed.has(atom)) {
          placed.add(atom);
          segments.push({ kind: "atom", ...atom });
        }
        continue;
      }
      if (lineHidden.some((item) => item.from <= from && to <= item.to)) continue;
      const formats = lineMarks
        .filter((item) => item.from <= from && to <= item.to)
        .map((item) => item.format);
      const last = segments.at(-1);
      if (
        last?.kind === "text" &&
        last.from + last.text.length === from &&
        last.formats.join() === formats.join()
      )
        last.text += lineText.slice(from, to);
      else segments.push({ kind: "text", from, text: lineText.slice(from, to), formats });
    }
    const found = styles.get(index + 1) ?? {};
    return {
      text: lineText,
      segments,
      style: {
        heading: found.heading ?? 0,
        code: found.code ?? false,
        rule: found.rule ?? false,
        quote: found.quote ?? false,
      },
    };
  });
}

function lineClass({ heading, code, rule, quote }: LineStyle): string {
  if (code) return "whitespace-pre overflow-x-auto bg-raised px-2 font-mono text-[13px]";
  if (rule) return "my-2 h-px bg-line";
  return [
    "min-h-[1em] whitespace-pre-wrap break-words",
    heading ? (headingClass[heading] ?? "font-bold") : "",
    quote ? "border-l-2 border-line pl-2 text-muted" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export function MarkdownLineView({
  line,
  quoteLine,
  mark,
}: {
  line: MarkdownLine;
  quoteLine?: number;
  mark?: string;
}) {
  return (
    <div
      className={`relative ${lineClass(line.style)}`}
      {...(quoteLine === undefined ? {} : { [quoteLineAttribute]: quoteLine })}
    >
      {mark ? <span className="absolute -left-4 select-none text-accent">{mark}</span> : null}
      {line.segments.map((segment) =>
        segment.kind === "atom" ? (
          <span
            key={segment.from}
            data-col={segment.from}
            data-col-end={segment.to}
            className="select-none text-muted"
          >
            {segment.label ? `${segment.label} ` : ""}
          </span>
        ) : (
          <span
            key={segment.from}
            data-col={segment.from}
            className={segment.formats.map((format) => formatClass[format]).join(" ")}
          >
            {segment.text}
          </span>
        ),
      )}
    </div>
  );
}

type LineImage = ViewerImage & { line: number };

function markdownImages(text: string, base: ImageBase | null): LineImage[] {
  const doc = plainDoc(text);
  return findImages(text, base).flatMap(({ url, alt, to }) =>
    url === null ? [] : [{ url, alt, line: doc.lineAt(to).number - 1 }],
  );
}

export type OpenImages = (images: readonly ViewerImage[], index: number) => void;

export function Markdown({
  text,
  imageConversation,
  onOpenImages,
  quoteLine,
  markOf,
}: {
  text: string;
  imageConversation: string | null;
  onOpenImages: OpenImages;
  quoteLine?: (line: number) => number | undefined;
  markOf?: (line: number) => string | undefined;
}) {
  const lines = useMemo(() => markdownLines(text), [text]);
  const images = useMemo(
    () =>
      markdownImages(text, imageConversation === null ? null : { conversation: imageConversation }),
    [text, imageConversation],
  );
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const open = (image: LineImage) => {
    const shown = images.filter(({ url }) => !failed.has(url));
    const index = shown.indexOf(image);
    if (index >= 0)
      onOpenImages(
        shown.map(({ url, alt }) => ({ url, alt })),
        index,
      );
  };
  return (
    <div className="text-[15px] leading-relaxed">
      {lines.map((line, index) => {
        const row = images.filter((image) => image.line === index);
        return (
          <Fragment key={index}>
            <MarkdownLineView line={line} quoteLine={quoteLine?.(index)} mark={markOf?.(index)} />
            {row.length ? (
              <ImageStrip
                images={row}
                numbered={false}
                onOpen={(at) => open(row[at])}
                onFailed={(url) => setFailed((current) => new Set(current).add(url))}
              />
            ) : null}
          </Fragment>
        );
      })}
    </div>
  );
}
