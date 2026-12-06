import { Fragment, type ReactNode } from "react";
import useSWR from "swr";
import { markdown } from "../lib/files/markdown-syntax";
import { renderMermaid } from "../lib/files/markdown-mermaid";
import { imageLabel } from "../lib/files/markdown-table";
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

const HEADING_CLASS = [
  "text-[15px] font-bold",
  "text-[15px] font-bold",
  "text-[14px] font-bold",
  "text-[14px] font-bold",
  "text-[13px] font-bold",
  "text-[13px] font-bold",
];

function MermaidFigure({ code }: { code: string }) {
  const { data, error } = useSWR(["mermaid", code], ([, source]) => renderMermaid(source), {
    revalidateOnFocus: false,
  });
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
        if (element) element.innerHTML = data;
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
        <p key={key} className="whitespace-pre-wrap">
          {children(node, source, query)}
        </p>
      );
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
      const code = codeText(node, source);
      if (name === "FencedCode" && language.toLowerCase() === "mermaid")
        return <MermaidFigure key={key} code={code} />;
      return (
        <pre
          key={key}
          className="overflow-x-auto rounded bg-raised px-2 py-1 font-mono text-[12px]"
        >
          <code>{highlighted(code, query)}</code>
        </pre>
      );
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
    case "Image": {
      const [opening, closing] = node.getChildren("LinkMark");
      const alt = opening && closing ? source.slice(opening.to, closing.from) : "";
      return imageLabel(alt);
    }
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

function blocks(source: string, query: string | null): ReactNode[] {
  const tree = markdown.parse(source);
  const top = tree.topNode;
  const parts: ReactNode[] = [];
  for (let child = top.firstChild; child; child = child.nextSibling)
    parts.push(element(child, source, query));
  return marked(parts, query);
}

export function MarkdownBlock({ source, query = null }: { source: string; query?: string | null }) {
  return <div className="flex flex-col gap-1 py-0.5">{blocks(source, query)}</div>;
}
