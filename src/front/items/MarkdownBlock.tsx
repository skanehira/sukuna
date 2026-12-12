import { foldOpen, type FoldStates, type MarkdownFold } from "../lib/files/markdown-fold";
import {
  createContext,
  Fragment,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import useSWR from "swr";
import {
  findImages,
  imageLabel,
  imageOf,
  inCell,
  recordSize,
  type ImageBase,
} from "../lib/files/markdown-images";
import { markdown } from "../lib/files/markdown-syntax";
import {
  diagramsInSource,
  fitDiagram,
  mermaidBlocks,
  renderOnce,
  renderWithMermaid,
  type MermaidBlock,
  type MermaidRender,
} from "../lib/files/markdown-mermaid";
import { highlighted } from "./highlighted";

type SyntaxNode = ReturnType<typeof markdown.parse>["topNode"];

const HIDDEN = new Set([
  "HeaderMark",
  "EmphasisMark",
  "CodeMark",
  "CodeInfo",
  "ListMark",
  "QuoteMark",
  "LinkMark",
  "LinkTitle",
  "LinkReference",
  "LinkLabel",
  "StrikethroughMark",
  "TableDelimiter",
]);

const LINK_PARENTS = new Set(["Link", "Image"]);
const WEB = /^https?:\/\//i;

export type MarkdownImages = {
  base: ImageBase | null;
  onSettled: () => void;
  onOpen: (urls: string[], index: number, kind?: "diagram") => void;
  failed: (url: string) => boolean;
  markFailed: (url: string) => void;
  windowHeight?: number;
};
type ImagesContext = MarkdownImages & { source: string; diagrams: readonly MermaidBlock[] };

const noImages: MarkdownImages = {
  base: null,
  onSettled: () => {},
  onOpen: () => {},
  failed: () => false,
  markFailed: () => {},
};
const BlockOffset = createContext(0);
const ImagesOfBlock = createContext<ImagesContext>({ ...noImages, source: "", diagrams: [] });
export const DiagramRenderer = createContext<MermaidRender>(renderWithMermaid);

function openFrom(context: ImagesContext, from: number): void {
  const list = findImages(context.source, context.base).filter(
    (image): image is typeof image & { url: string } =>
      image.url !== null && !context.failed(image.url),
  );
  const index = list.findIndex((image) => image.from === from);
  if (index >= 0)
    context.onOpen(
      list.map(({ url }) => url),
      index,
    );
}

function BlockImage({
  url,
  alt,
  from,
  framed,
}: {
  url: string;
  alt: string;
  from: number;
  framed: boolean;
}) {
  const context = useContext(ImagesOfBlock);
  const offset = useContext(BlockOffset);
  const { onSettled, failed, markFailed } = context;
  const [state, setState] = useState<"loading" | "loaded" | "missing">(() =>
    failed(url) ? "missing" : "loading",
  );
  useLayoutEffect(() => {
    if (state !== "loading") onSettled();
  }, [state, onSettled]);
  const settle = (image: HTMLImageElement | null) => {
    if (image) recordSize(url, image);
    else markFailed(url);
    setState(image ? "loaded" : "missing");
  };
  const image = (
    <img
      src={url}
      alt={alt}
      referrerPolicy={WEB.test(url) ? "no-referrer" : undefined}
      onLoad={(event) => settle(event.currentTarget)}
      onError={() => settle(null)}
      onDoubleClick={(event) => {
        event.stopPropagation();
        openFrom(context, offset + from);
      }}
      className={
        framed
          ? `block max-h-[16rem] max-w-[calc(100cqw-18px)] object-contain ${state === "loading" ? "absolute" : ""}`
          : `${state === "loaded" ? "inline-block" : "hidden"} max-h-[16rem] max-w-full rounded-md border border-line align-top object-contain`
      }
    />
  );
  if (!framed)
    return (
      <>
        {state === "loaded" ? null : <span className="text-accent">{imageLabel(alt)}</span>}
        {state === "missing" ? null : image}
      </>
    );
  return (
    <span
      className={`relative mr-2 inline-block cursor-pointer overflow-hidden rounded-md border border-line align-top leading-none last:mr-4 ${state === "loading" ? "box-border h-16 w-24" : ""}`}
    >
      {state === "missing" ? (
        <span className="box-border inline-flex h-16 min-w-24 items-center px-3 text-[13px] leading-normal text-muted">
          画像が見つかりません
        </span>
      ) : (
        image
      )}
    </span>
  );
}

function ParagraphImages({ node, source }: { node: SyntaxNode; source: string }) {
  const { base } = useContext(ImagesOfBlock);
  const images: { url: string; alt: string; from: number }[] = [];
  const slice = (from: number, to: number) => source.slice(from, to);
  node.toTree().iterate({
    enter(ref) {
      if (ref.name !== "Image") return undefined;
      const { url, alt } = imageOf(
        ref.node,
        (from, to) => slice(from + node.from, to + node.from),
        base,
      );
      if (url !== null) images.push({ url, alt, from: ref.from + node.from });
      return false;
    },
  });
  if (images.length === 0) return null;
  return (
    <div className="overflow-x-auto overflow-y-hidden pt-1 pb-2 pl-4 leading-none whitespace-nowrap [container-type:inline-size]">
      {images.map((image) => (
        <BlockImage key={`${image.from}:${image.url}`} {...image} framed />
      ))}
    </div>
  );
}

function InlineImage({
  node,
  source,
  query,
}: {
  node: SyntaxNode;
  source: string;
  query: string | null;
}) {
  const { base } = useContext(ImagesOfBlock);
  const { url, alt } = imageOf(node, (from, to) => source.slice(from, to), base);
  if (url === null || !inCell(node))
    return <span className="text-accent">{highlighted(imageLabel(alt), query)}</span>;
  return <BlockImage url={url} alt={alt} from={node.from} framed={false} />;
}

const HEADING_CLASS = [
  "text-[15px] font-bold",
  "text-[15px] font-bold",
  "text-[14px] font-bold",
  "text-[14px] font-bold",
  "text-[13px] font-bold",
  "text-[13px] font-bold",
];

function MermaidFigure({ from, code }: { from: number; code: ReactNode }) {
  const render = useContext(DiagramRenderer);
  const context = useContext(ImagesOfBlock);
  const { onSettled, windowHeight = 0 } = context;
  const position = useContext(BlockOffset) + from;
  const block = context.diagrams.find((item) => item.from === position);
  const { data, error } = useSWR(
    block ? ["mermaid", block.code, render] : null,
    ([, source, renderer]) => renderOnce(renderer, source),
    { revalidateOnFocus: false },
  );
  useLayoutEffect(() => {
    if (data !== undefined) onSettled();
  }, [data, windowHeight, onSettled]);
  if (!block) return code;
  if (error)
    return (
      <div className="py-2 text-muted">
        Mermaid の図を描けませんでした: {error instanceof Error ? error.message : String(error)}
      </div>
    );
  if (data === undefined) return <div className="py-2 text-muted">Mermaid の図を描いています</div>;
  return (
    <div
      className="overflow-x-auto py-2 [&_svg]:h-auto [&_svg]:max-w-full"
      ref={(element) => {
        if (!element) return;
        element.innerHTML = data;
        const svg = element.querySelector("svg");
        if (svg) fitDiagram(svg, windowHeight);
      }}
      onDoubleClick={(event) => {
        event.stopPropagation();
        const diagrams = diagramsInSource(
          context.source,
          render,
          (block) => block.from === position,
        );
        if (diagrams) context.onOpen(diagrams.urls, diagrams.index, "diagram");
      }}
    />
  );
}

function rawChildren(node: SyntaxNode, source: string, query: string | null): ReactNode[] {
  const parts: ReactNode[] = [];
  let at = node.from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.from > at) parts.push(source.slice(at, child.from));
    parts.push(element(child, source, query));
    at = child.to;
  }
  if (node.to > at) parts.push(source.slice(at, node.to));
  return parts;
}

function marked(parts: ReactNode[], query: string | null): ReactNode[] {
  return parts.map((part, index) =>
    typeof part === "string" ? (
      <Fragment key={`text:${index}`}>{highlighted(part, query)}</Fragment>
    ) : (
      part
    ),
  );
}

function children(node: SyntaxNode, source: string, query: string | null): ReactNode[] {
  return marked(rawChildren(node, source, query), query);
}

function trimmedChildren(node: SyntaxNode, source: string, query: string | null): ReactNode[] {
  const parts = rawChildren(node, source, query);
  const first = parts.findIndex((part) => part !== null && part !== "");
  if (first >= 0 && typeof parts[first] === "string")
    parts[first] = (parts[first] as string).replace(/^\s+/, "");
  return marked(parts, query);
}

function codeText(node: SyntaxNode, source: string): string {
  return node
    .getChildren("CodeText")
    .map((text) => source.slice(text.from, text.to))
    .join("\n");
}

function tableCells(
  row: SyntaxNode,
  source: string,
  head: boolean,
  query: string | null,
): ReactNode {
  const Cell = head ? "th" : "td";
  return row.getChildren("TableCell").map((cell) => (
    <Cell key={cell.from} className="border border-line px-2 py-0.5 text-left align-top">
      {children(cell, source, query)}
    </Cell>
  ));
}

function listStart(list: SyntaxNode, source: string): number {
  const mark = list.getChild("ListItem")?.getChild("ListMark");
  return mark ? Number.parseInt(source.slice(mark.from, mark.to), 10) : 1;
}

function element(node: SyntaxNode, source: string, query: string | null): ReactNode {
  const key = `${node.name}:${node.from}`;
  const name = node.name;
  if (HIDDEN.has(name)) return null;
  const heading = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
  if (heading) {
    const level = Number(heading[1]);
    const Tag = `h${level}` as "h1";
    return (
      <Tag key={key} className={`${HEADING_CLASS[level - 1]} pt-1`}>
        {trimmedChildren(node, source, query)}
      </Tag>
    );
  }
  switch (name) {
    case "Paragraph":
      return (
        <Fragment key={key}>
          <p className="whitespace-pre-wrap">{children(node, source, query)}</p>
          <ParagraphImages node={node} source={source} />
        </Fragment>
      );
    case "Image":
      return <InlineImage key={key} node={node} source={source} query={query} />;
    case "Emphasis":
      return <em key={key}>{children(node, source, query)}</em>;
    case "StrongEmphasis":
      return <strong key={key}>{children(node, source, query)}</strong>;
    case "Strikethrough":
      return <del key={key}>{children(node, source, query)}</del>;
    case "InlineCode":
      return (
        <code key={key} className="rounded bg-raised px-1 font-mono text-[12px]">
          {children(node, source, query)}
        </code>
      );
    case "FencedCode":
    case "CodeBlock": {
      const info = node.getChild("CodeInfo");
      const language = info ? source.slice(info.from, info.to).trim().split(/\s+/)[0] : "";
      const code = (
        <pre
          key={key}
          className="overflow-x-auto rounded bg-raised px-2 py-1 font-mono text-[12px]"
        >
          <code>{highlighted(codeText(node, source), query)}</code>
        </pre>
      );
      if (name === "FencedCode" && language.toLowerCase() === "mermaid")
        return <MermaidFigure key={key} from={node.from} code={code} />;
      return code;
    }
    case "BulletList":
      return (
        <ul key={key} className="list-disc pl-5">
          {node.getChildren("ListItem").map((item) => element(item, source, query))}
        </ul>
      );
    case "OrderedList":
      return (
        <ol key={key} className="list-decimal pl-5" start={listStart(node, source)}>
          {node.getChildren("ListItem").map((item) => element(item, source, query))}
        </ol>
      );
    case "ListItem":
      return <li key={key}>{trimmedChildren(node, source, query)}</li>;
    case "Blockquote":
      return (
        <blockquote key={key} className="border-l-2 border-line pl-3 text-muted">
          {trimmedChildren(node, source, query)}
        </blockquote>
      );
    case "HorizontalRule":
      return <hr key={key} className="my-2 border-line" />;
    case "Link":
      return (
        <span key={key} className="text-accent underline">
          {children(node, source, query)}
        </span>
      );
    case "URL":
      return LINK_PARENTS.has(node.parent?.name ?? "") ? null : (
        <span key={key} className="text-accent">
          {highlighted(source.slice(node.from, node.to), query)}
        </span>
      );
    case "Escape":
      return source.slice(node.from + 1, node.to);
    case "Table": {
      const head = node.getChild("TableHeader");
      return (
        <table key={key} className="my-1 border-collapse text-[13px]">
          {head ? (
            <thead>
              <tr>{tableCells(head, source, true, query)}</tr>
            </thead>
          ) : null}
          <tbody>
            {node.getChildren("TableRow").map((row) => (
              <tr key={row.from}>{tableCells(row, source, false, query)}</tr>
            ))}
          </tbody>
        </table>
      );
    }
    default:
      return node.firstChild ? (
        <span key={key}>{children(node, source, query)}</span>
      ) : (
        source.slice(node.from, node.to)
      );
  }
}

type FoldOptions = {
  headings?: Map<number, MarkdownFold>;
  states?: FoldStates;
  toggle?: (fold: MarkdownFold) => void;
};

function blocks(
  source: string,
  query: string | null,
  { headings, states, toggle }: FoldOptions,
): ReactNode[] {
  const parts: ReactNode[] = [];
  let first = 0;
  const through = (to: number) => {
    const section = source.slice(first, to);
    if (section.trim()) {
      const body: ReactNode[] = [];
      const tree = markdown.parse(section);
      for (let child = tree.topNode.firstChild; child; child = child.nextSibling)
        body.push(element(child, section, query));
      parts.push(
        <BlockOffset key={first} value={first}>
          {marked(body, query)}
        </BlockOffset>,
      );
    }
    first = to;
  };
  if (headings && states) {
    let at = 0;
    const ends = new Set([...headings.values()].map((fold) => fold.end));
    const lines = source.split("\n");
    for (const [index, line] of lines.entries()) {
      if (ends.has(index)) through(at);
      const fold = headings.get(index);
      if (fold) {
        through(at);
        const open = foldOpen(states, fold);
        parts.push(
          <button
            key={fold.key}
            type="button"
            aria-expanded={open}
            className="flex w-full cursor-pointer items-baseline gap-2 rounded py-1 text-left font-bold [overflow-wrap:anywhere] hover:bg-raised focus-visible:outline-accent"
            onMouseDown={(event) => event.preventDefault()}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              if (event.detail <= 1) toggle?.(fold);
            }}
          >
            <span aria-hidden="true" className="shrink-0 select-none text-accent">
              {open ? "▾" : "▸"}
            </span>
            <strong>{highlighted(fold.label, query)}</strong>
          </button>,
        );
      }
      at += line.length + 1;
    }
  }
  through(source.length);
  return marked(parts, query);
}

const inlineMarkdown = markdown.configure({
  parseBlock: [
    {
      name: "InlineText",
      before: "IndentedCode",
      parse(context, { text }) {
        const from = context.lineStart;
        const parts = context.parser.parseInline(text, from);
        context.addElement(context.elt("Paragraph", from, from + text.length, parts));
        context.nextLine();
        return true;
      },
    },
  ],
});

export function MarkdownInline({ source }: { source: string }) {
  const text = source.replace(/\r\n?|\n/g, " ");
  const line = inlineMarkdown.parse(text).topNode.firstChild;
  return <span>{line ? children(line, text, null) : text}</span>;
}

export function MarkdownBlock({
  source,
  query = null,
  images,
  ...folds
}: FoldOptions & {
  source: string;
  query?: string | null;
  images?: MarkdownImages;
}) {
  const failures = useRef(new Set<string>());
  const [own] = useState<MarkdownImages>(() => ({
    ...noImages,
    failed: (url) => failures.current.has(url),
    markFailed: (url) => {
      failures.current.add(url);
    },
  }));
  const context = useMemo(
    () => ({ ...(images ?? own), source, diagrams: mermaidBlocks(source) }),
    [images, own, source],
  );
  return (
    <ImagesOfBlock value={context}>
      <div className="flex flex-col gap-1 py-0.5">{blocks(source, query, folds)}</div>
    </ImagesOfBlock>
  );
}
