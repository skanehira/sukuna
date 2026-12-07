export type CompletionTrigger = { char: "/" | "@"; anywhere: boolean } | { whole: true };
export type CompletionWord = {
  index: number;
  from: number;
  to: number;
  query: string;
  whole?: true;
};

const alphanumeric = /[A-Za-z0-9]/;
const breaking = /\s/;
const blank = /[^\S\n]/;

function startsWord(text: string, at: number, trigger: CompletionTrigger): boolean {
  if ("whole" in trigger || text[at] !== trigger.char) return false;
  return at === 0 || (trigger.anywhere && !alphanumeric.test(text[at - 1]));
}

export function findCompletionWord(
  text: string,
  cursor: number,
  triggers: readonly CompletionTrigger[],
): CompletionWord | null {
  const whole = triggers.findIndex((trigger) => "whole" in trigger);
  if (whole >= 0)
    return text.includes("\n")
      ? null
      : { index: whole, from: 0, to: cursor, query: text.slice(0, cursor), whole: true };
  for (let at = cursor - 1; at >= 0 && !breaking.test(text[at]); at -= 1) {
    const index = triggers.findIndex((trigger) => startsWord(text, at, trigger));
    if (index >= 0) return { index, from: at, to: cursor, query: text.slice(at + 1, cursor) };
  }
  return null;
}

export function acceptCompletion(
  text: string,
  word: { from: number; to: number; whole?: true },
  insert: string,
  continues = false,
): { text: string; cursor: number } {
  if (word.whole) return { text: insert, cursor: insert.length };
  const after = text.slice(word.to);
  if (continues)
    return {
      text: `${text.slice(0, word.from)}${insert}${after}`,
      cursor: word.from + insert.length,
    };
  const space = blank.test(after.charAt(0)) ? "" : " ";
  return {
    text: `${text.slice(0, word.from)}${insert}${space}${after}`,
    cursor: word.from + insert.length + 1,
  };
}

export function stepSelection(selected: number, count: number, step: 1 | -1): number {
  return (selected + step + count) % count;
}

export type CompletionItem = {
  insert: string;
  label: string;
  description: string;
  continues?: boolean;
};
export type CompletionAnswer =
  | { kind: "items"; items: CompletionItem[]; note?: string }
  | { kind: "message"; text: string };
export type CompletionSource = CompletionTrigger & {
  name: string;
  query(term: string): CompletionAnswer;
};
export type CompletionSpec = {
  sources: CompletionSource[];
  subscribe(changed: () => void): () => void;
};

const shownLimit = 100;
export function shownCompletionItems(items: CompletionItem[]): {
  items: CompletionItem[];
  count: string;
} {
  return {
    items: items.slice(0, shownLimit),
    count:
      items.length > shownLimit
        ? `先頭 ${shownLimit} 件 (全 ${items.length} 件)`
        : `${items.length} 件`,
  };
}
export function completionShown(answer: CompletionAnswer): boolean {
  return answer.kind === "message" || answer.items.length > 0;
}

type Span = { top: number; bottom: number };
export type CandidateWindowPlacement = { left: number; width: number } & (
  | { side: "below"; top: number }
  | { side: "above"; bottom: number }
);
export function placeCandidateWindow({
  line,
  visible,
  anchor,
  frame,
  maxHeight,
  viewportBottom,
}: {
  line: Span;
  visible: Span;
  anchor: number;
  frame: { left: number; width: number } & Span;
  maxHeight: number;
  viewportBottom: number;
}): CandidateWindowPlacement {
  const clamp = (at: number) => Math.min(Math.max(at, visible.top), visible.bottom);
  const top = clamp(line.top);
  const bottom = clamp(line.bottom);
  const width = Math.min(640, frame.width);
  const left = Math.max(0, Math.min(anchor - frame.left, frame.width - width));
  return bottom + maxHeight <= viewportBottom
    ? { side: "below", top: bottom - frame.top, left, width }
    : { side: "above", bottom: frame.bottom - top, left, width };
}
