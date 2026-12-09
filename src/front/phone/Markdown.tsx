import { Fragment, useMemo, type ReactNode } from "react";
import { markdown } from "../lib/files/markdown-syntax";

type SyntaxNode = ReturnType<typeof markdown.parse>["topNode"];

const hiddenMarks = new Set([
  "HeaderMark",
  "EmphasisMark",
  "CodeMark",
  "CodeInfo",
  "ListMark",
  "QuoteMark",
  "LinkMark",
  "LinkTitle",
  "LinkLabel",
  "StrikethroughMark",
  "TaskMarker",
]);
const linkParents = new Set(["Link", "Image"]);
const blockClass: Record<string, string> = {
  ATXHeading1: "text-[17px] font-bold",
  ATXHeading2: "text-[16px] font-bold",
  ATXHeading3: "text-[15px] font-bold",
  ATXHeading4: "font-bold",
  ATXHeading5: "font-bold",
  ATXHeading6: "font-bold",
  SetextHeading1: "text-[17px] font-bold",
  SetextHeading2: "text-[16px] font-bold",
  Paragraph: "",
};

function children(node: SyntaxNode): SyntaxNode[] {
  const list: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) list.push(child);
  return list;
}

function inline(node: SyntaxNode, source: string, from = node.from, to = node.to): ReactNode[] {
  const parts: ReactNode[] = [];
  let at = from;
  for (const child of children(node)) {
    if (child.from > at) parts.push(source.slice(at, child.from));
    at = child.to;
    if (hiddenMarks.has(child.name) || (child.name === "URL" && linkParents.has(node.name)))
      continue;
    const content = inline(child, source);
    const key = `${child.from}:${child.name}`;
    if (child.name === "StrongEmphasis") parts.push(<strong key={key}>{content}</strong>);
    else if (child.name === "Emphasis") parts.push(<em key={key}>{content}</em>);
    else if (child.name === "Strikethrough") parts.push(<s key={key}>{content}</s>);
    else if (child.name === "InlineCode")
      parts.push(
        <code key={key} className="rounded bg-raised px-1 font-mono text-[13px]">
          {content}
        </code>,
      );
    else if (child.name === "Link")
      parts.push(
        <span key={key} className="text-accent">
          {content}
        </span>,
      );
    else parts.push(<Fragment key={key}>{content}</Fragment>);
  }
  if (at < to) parts.push(source.slice(at, to));
  return parts;
}

function block(node: SyntaxNode, source: string): ReactNode {
  const key = `${node.from}:${node.name}`;
  if (node.name in blockClass)
    return (
      <p key={key} className={`my-1 break-words ${blockClass[node.name]}`}>
        {inline(node, source)}
      </p>
    );
  if (node.name === "FencedCode" || node.name === "CodeBlock") {
    const text = children(node)
      .filter((child) => child.name === "CodeText")
      .map((child) => source.slice(child.from, child.to))
      .join("");
    return (
      <pre key={key} className="my-1 overflow-x-auto rounded bg-raised p-2 font-mono text-[13px]">
        {text}
      </pre>
    );
  }
  if (node.name === "BulletList" || node.name === "OrderedList") {
    const List = node.name === "BulletList" ? "ul" : "ol";
    return (
      <List key={key} className={`my-1 pl-5 ${List === "ul" ? "list-disc" : "list-decimal"}`}>
        {children(node).map((item) => (
          <li key={`${item.from}:li`}>{children(item).map((child) => block(child, source))}</li>
        ))}
      </List>
    );
  }
  if (node.name === "Blockquote")
    return (
      <blockquote key={key} className="my-1 border-l-2 border-line pl-2 text-muted">
        {children(node).map((child) => block(child, source))}
      </blockquote>
    );
  if (node.name === "HorizontalRule") return <hr key={key} className="my-2 border-line" />;
  if (hiddenMarks.has(node.name)) return null;
  return (
    <p key={key} className="my-1 whitespace-pre-wrap break-words">
      {source.slice(node.from, node.to)}
    </p>
  );
}

export function Markdown({ text }: { text: string }) {
  const tree = useMemo(() => markdown.parse(text), [text]);
  return (
    <div className="text-[15px] leading-relaxed">
      {children(tree.topNode).map((node) => block(node, text))}
    </div>
  );
}
