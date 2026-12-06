const FENCE = /^ {0,3}(`{3,}|~{3,})/;

function withoutFoldingTags(line: string): string | null {
  const tag = /^\s*<\/?details(?:\s[^>]*)?>/i.exec(line);
  const rest = tag ? line.slice(tag[0].length).trim() : line;
  const summary = /^\s*<summary(?:\s[^>]*)?>(.*?)<\/summary>\s*$/i.exec(rest)?.[1].trim();
  if (summary !== undefined) return summary ? `**${summary}**` : null;
  return tag && !rest ? null : rest;
}

export function markdownParagraphs(text: string): string[][] {
  const blocks: string[][] = [];
  let open = false;
  let fence: string | undefined;
  const push = (line: string) => {
    if (!open) blocks.push([]);
    open = true;
    blocks[blocks.length - 1].push(line);
  };
  for (const line of text.split(/\r?\n/)) {
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      if (
        marker?.[0] === fence[0] &&
        marker.length >= fence.length &&
        !line.trim().slice(marker.length)
      )
        fence = undefined;
      push(line);
    } else if (marker) {
      fence = marker;
      push(line);
    } else if (!line.trim()) open = false;
    else {
      const shown = withoutFoldingTags(line);
      if (shown !== null) push(shown);
    }
  }
  return blocks;
}
