import { EditorSelection, findClusterBreak, type EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { CodeMirror, getCM, Vim } from "@replit/codemirror-vim";
import {
  changeFolds,
  foldField,
  markdownDisplay,
  messageSource,
  type MarkdownSource,
} from "../lib/files/markdown-decorations";
import { foldOpen, setFold } from "../lib/files/markdown-fold";
import { questionPrefix } from "../lib/conversation/lines";
import { bandOf } from "./band";
import { bufferField, characterAt, tagPosition } from "./state";
import { imageRun } from "./line";
import { menuRun } from "./menu";
import { vimCount } from "./keymap/apply-vim";
import { canPlaceCursor } from "./no-cursor";

function messages(state: EditorState) {
  const { lines, content } = state.field(bufferField);
  const sources: MarkdownSource[] = [];
  const counts = new Map<number | undefined, number>();
  for (let first = 0; first < lines.length;) {
    const line = lines[first];
    if (!line.markdown) {
      first++;
      continue;
    }
    let last = first;
    while (
      lines[last + 1]?.markdown &&
      lines[last + 1].seq === line.seq &&
      lines[last + 1].kind !== "ask"
    )
      last++;
    const ordinal = counts.get(line.seq) ?? 0;
    counts.set(line.seq, ordinal + 1);
    const partial =
      first >= content.committed.length &&
      first < content.committed.length + content.tail.reply.length;
    sources.push({
      first,
      last,
      partial: partial ? (content.replyEpoch ?? 0) : undefined,
      seq: ordinal === 0 && !partial ? line.seq : undefined,
      scope: partial
        ? JSON.stringify(["reply", content.replyEpoch ?? 0])
        : JSON.stringify([line.seq, line.id, ordinal]),
      prefix: questionPrefix(line),
      band: bandOf(lines, first),
    });
    first = last + 1;
  }
  return sources;
}

export const messageMarkdown = [
  messageSource.of({
    lines: messages,
    changed: (tr) => tr.startState.field(bufferField).lines !== tr.state.field(bufferField).lines,
  }),
  markdownDisplay,
  tagPosition,
];

export function toggleHeading(
  view: EditorView,
  index = view.state.doc.lineAt(view.state.selection.main.head).number - 1,
) {
  const { states, headings } = view.state.field(foldField);
  const fold = headings.get(index);
  if (!fold) return false;
  const head = view.state.doc.line(index + 1).from + Math.max(0, fold.column);
  view.dispatch({
    selection: EditorSelection.single(head),
    effects: [
      changeFolds.of(setFold(states, fold, !foldOpen(states, fold))),
      EditorView.scrollIntoView(head),
    ],
  });
  return true;
}

export const foldButton = "[data-md-fold]";

export function foldKeys(view: EditorView, event: KeyboardEvent) {
  if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing || event.defaultPrevented)
    return;
  if (event.target instanceof HTMLElement && event.target.matches(foldButton)) {
    if (event.key === " " || event.key === "Enter") {
      event.stopImmediatePropagation();
      event.preventDefault();
      event.target.click();
    }
    return;
  }
  if (event.target !== view.contentDOM) return;
  const { headings } = view.state.field(foldField);
  const key = event.key;
  const right = key === "l" || key === "ArrowRight";
  const left = key === "h" || key === "ArrowLeft";
  const wordEnd = key === "e" || key === "E";
  const word = /^[wWbBeE]$/.test(key);
  if (!headings.size && !right && !left && !word) return;
  const direction =
    event.key === "j" || event.key === "ArrowDown"
      ? 1
      : event.key === "k" || event.key === "ArrowUp"
        ? -1
        : 0;

  const cm = getCM(view);
  const vim = cm?.state.vim;
  if (!cm || !vim || vim.expectLiteralNext) return;
  const yank = vim.inputState.operator === "yank";
  if (vim.inputState.operator && !(yank && word)) return;
  const count = vimCount(view);
  if (!count && vim.inputState.keyBuffer.length) return;
  const match = view.state.field(tagPosition);
  const original =
    match && match.query === vim.searchState_?.getQuery() ? match.position : undefined;
  const search = (key === "n" || key === "N") && original !== undefined;
  const current = vim.visualMode ? vim.sel.head : cm.getCursor();
  const heading = headings.get(current.line);
  const crossCluster =
    (right || left) &&
    !vim.visualBlock &&
    !vim.visualLine &&
    (count !== "" ||
      Math.abs(findClusterBreak(cm.getLine(current.line), current.ch, right) - current.ch) > 1);
  const lineStart = (key === "0" && !count) || key === "^";
  const horizontal =
    crossCluster ||
    (heading && (right || left || lineStart)) ||
    (key === "$" && (heading || count));
  if (!direction && !search && !word && !horizontal) return;
  event.stopImmediatePropagation();
  event.preventDefault();
  if (direction || horizontal || word) {
    const context = yank ? "operatorPending" : vim.visualMode ? "visual" : "normal";
    const binding = "<SukunaFoldMotion>";
    Vim.mapCommand(
      binding,
      "motion",
      word
        ? "sukunaFoldWords"
        : direction || key === "$"
          ? "sukunaFoldRows"
          : "sukunaFoldHorizontal",
      {
        forward: word ? key === "w" || key === "W" : direction > 0 || right || key === "$",
        wordEnd: wordEnd || key === "$",
        bigWord: key === "W" || key === "E" || key === "B",
        toFirstChar: lineStart,
      },
      { context },
    );
    try {
      Vim.handleKey(cm, binding, "user");
    } finally {
      Vim.unmap(binding, context);
    }
    return;
  }
  if (original === undefined) return;
  cm.getCursor = () => cm.posFromIndex(original);
  try {
    Vim.handleKey(cm, key, "user");
  } finally {
    Reflect.deleteProperty(cm, "getCursor");
  }
}

export function wordColumns(text: string, bigWord: boolean, wordEnd: boolean) {
  if (!text) return wordEnd ? [] : [0];
  const stops: number[] = [];
  let previous = "space";
  let last = 0;
  for (let at = 0; at < text.length; at = findClusterBreak(text, at)) {
    const char = String.fromCodePoint(text.codePointAt(at)!);
    const kind = /\s/.test(char)
      ? "space"
      : bigWord || CodeMirror.isWordChar(char)
        ? "word"
        : "symbol";
    if (kind !== previous) {
      if (wordEnd && previous !== "space") stops.push(last);
      if (!wordEnd && kind !== "space") stops.push(at);
    }
    last = at;
    previous = kind;
  }
  if (wordEnd && previous !== "space") stops.push(last);
  return stops;
}

Vim.defineMotion("sukunaFoldWords", (cm, head, args, _vim, input) => {
  const view: EditorView = cm.cm6;
  const { headings, hidden } = view.state.field(foldField);
  const yank = input.operator === "yank";
  const forward = args.forward || args.wordEnd;
  const direction = forward ? 1 : -1;
  let remaining = args.repeat;
  let edge = head;
  for (let line = head.line; line >= 0 && line < view.state.doc.lines; line += direction) {
    if (hidden.has(line)) continue;
    const fold = headings.get(line);
    const column = Math.max(0, fold?.column ?? 0);
    const text = fold ? (fold.column < 0 ? "#" : fold.label) : cm.getLine(line);
    const stops = wordColumns(text, !!args.bigWord, !!args.wordEnd);
    for (const offset of forward ? stops : stops.reverse()) {
      const ch = column + offset;
      if (line === head.line && direction * (ch - head.ch) <= 0) continue;
      if (--remaining === 0) {
        if (yank && args.wordEnd && fold?.column !== -1)
          return { line, ch: column + findClusterBreak(text, offset) };
        return { line, ch };
      }
    }
    if (yank && forward) {
      edge = { line, ch: column + (fold?.column === -1 ? 0 : text.length) };
      if (!args.wordEnd && remaining === 1 && text.length) return edge;
    } else {
      edge = { line, ch: column + (forward ? characterAt(text, text.length) : 0) };
    }
  }
  if (yank && !forward && edge.line === head.line && edge.ch === head.ch) return;
  return edge;
});

Vim.defineMotion("sukunaFoldHorizontal", (cm, head, args) => {
  const view: EditorView = cm.cm6;
  const fold = view.state.field(foldField).headings.get(head.line);
  if (fold && fold.column < 0) return { line: head.line, ch: 0 };
  const label = fold?.label ?? cm.getLine(head.line);
  const column = fold?.column ?? 0;
  if (args.toFirstChar) return { line: head.line, ch: column };
  const allowBreak = !fold && cm.state.vim?.visualMode;
  let offset =
    allowBreak && head.ch === label.length ? head.ch : characterAt(label, head.ch - column);
  for (let n = 0; n < args.repeat; n++) {
    const next = findClusterBreak(label, offset, args.forward);
    if (next === offset || (next >= label.length && !allowBreak)) break;
    offset = next;
  }
  return { line: head.line, ch: column + offset };
});

Vim.defineMotion("sukunaFoldRows", function moveByLines(cm, head, args, vim) {
  const view: EditorView = cm.cm6;
  const lines = view.state.field(bufferField).lines;
  const { hidden, headings } = view.state.field(foldField);
  const direction = args.forward ? 1 : -1;
  if (args.wordEnd) {
    vim.lastHPos = Infinity;
    vim.lastHSPos = cm.charCoords(head, "div").left;
  } else if (vim.lastMotion !== moveByLines) {
    vim.lastHPos = Math.max(0, head.ch - Math.max(0, headings.get(head.line)?.column ?? 0));
    vim.lastHSPos = cm.charCoords(head, "div").left;
  }
  const position = (line: number) => {
    const fold = headings.get(line);
    const column = Math.max(0, fold?.column ?? 0);
    const text = fold ? (fold.column < 0 ? "" : fold.label) : lines[line].text;
    return { line, ch: column + characterAt(text, vim.lastHPos) };
  };
  let current = args.wordEnd ? position(head.line) : head;
  for (let n = args.wordEnd ? 1 : 0; n < args.repeat; n++) {
    const run = vim.visualMode
      ? null
      : (menuRun(lines, current.line) ?? imageRun(lines, current.line));
    let next = current.line + direction;
    if (run) {
      const moved = cm.findPosV(current, direction, "line", vim.lastHSPos);
      if (
        moved.line >= run.start &&
        moved.line < run.end &&
        moved.line !== current.line &&
        cm.charCoords(moved, "div").top !== cm.charCoords(current, "div").top
      ) {
        current = moved;
        continue;
      }
      next = direction > 0 ? run.end : run.start - 1;
    }
    while (lines[next] && (hidden.has(next) || (!vim.visualMode && !canPlaceCursor(lines[next]))))
      next += direction;
    if (!lines[next]) break;
    const destination = vim.visualMode ? null : (menuRun(lines, next) ?? imageRun(lines, next));
    if (destination) {
      const moved = cm.findPosV(current, direction, "line", vim.lastHSPos);
      current =
        moved.line >= destination.start && moved.line < destination.end
          ? moved
          : { line: destination.start, ch: 0 };
      continue;
    }
    current = position(next);
  }
  return current;
});
