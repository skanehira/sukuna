import { foldParts, codeRows, parseFolds } from "../lib/files/markdown-fold";

export function markdownParagraphs(text: string): string[][] {
  const blocks: string[][] = [];
  let open = false;
  const lines = text.split(/\r?\n/);
  const code = codeRows(lines);
  for (const [index, line] of lines.entries()) {
    if (!code.has(index) && !line.trim()) {
      open = false;
      continue;
    }
    if (!open) blocks.push([]);
    open = true;
    blocks[blocks.length - 1].push(line);
  }
  return blocks;
}

export function paragraphParts(text: string, scope: string) {
  const lines = text.split(/\r?\n/);
  return foldParts(lines.length, parseFolds(lines, scope)).flatMap(
    ({ first, last, parents, heading }) => {
      const paragraphs = heading
        ? [[`**${heading.label}**`]]
        : markdownParagraphs(lines.slice(first, last + 1).join("\n"));
      return paragraphs.map((paragraph) => ({
        lines: paragraph,
        meta: {
          ...(parents.length ? { foldParents: parents } : {}),
          ...(heading ? { fold: heading, foldSource: lines } : {}),
        },
      }));
    },
  );
}
