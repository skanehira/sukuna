import { EditorView } from "@codemirror/view";
import { fireEvent, screen } from "@testing-library/react";
import { parseKeys } from "../buffer/keymap/notation";

const NAMED: Record<string, string> = {
  CR: "Enter",
  Esc: "Escape",
  Space: " ",
  Up: "ArrowUp",
  Down: "ArrowDown",
  Left: "ArrowLeft",
  Right: "ArrowRight",
  BS: "Backspace",
  Tab: "Tab",
  lt: "<",
};

export function keyInit(token: string): KeyboardEventInit {
  if (!token.startsWith("<")) return { key: token };
  const parts = token.slice(1, -1).split("-");
  const base = parts.pop()!;
  return {
    key: NAMED[base] ?? base,
    ctrlKey: parts.includes("C"),
    altKey: parts.includes("A"),
    metaKey: parts.includes("M"),
    shiftKey: parts.includes("S"),
  };
}

export function itemWindow(name?: string): HTMLElement {
  return name === undefined ? screen.getByRole("listbox") : screen.getByRole("listbox", { name });
}

export function itemRows(window: HTMLElement): HTMLElement[] {
  return [...window.querySelectorAll<HTMLElement>('[role="option"][data-line]')];
}

function rowText(row: HTMLElement): string {
  return row.querySelector(".item-text")?.textContent ?? row.textContent ?? "";
}

export function itemTexts(window: HTMLElement): string[] {
  return itemRows(window).map(rowText);
}

export function cursorText(window: HTMLElement): string | null {
  const row = window.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
  return row ? rowText(row) : null;
}

export function visualTexts(window: HTMLElement): string[] {
  return [...window.querySelectorAll<HTMLElement>('[role="option"][data-visual]')].map(rowText);
}

export function press(target: HTMLElement, keys: string): void {
  for (const token of parseKeys(keys) ?? []) fireEvent.keyDown(target, keyInit(token));
}

type DocLine = { from: number; to: number; text: string; number: number };
export type LineView = {
  state: {
    doc: {
      toString(): string;
      lines: number;
      line(number: number): DocLine;
      lineAt(position: number): DocLine;
    };
    selection: { main: { head: number } };
  };
  contentDOM: HTMLElement;
  dom: HTMLElement;
  readonly hasFocus: boolean;
  focus(): void;
  dispatch(spec: { selection: { anchor: number; head?: number } }): void;
  posAtDOM(node: Node): number;
};

function docLines(texts: string[]): DocLine[] {
  let from = 0;
  return (texts.length ? texts : [""]).map((text, index) => {
    const line = { from, to: from + text.length, text, number: index + 1 };
    from = line.to + 1;
    return line;
  });
}

export function itemLineView(window: HTMLElement): LineView {
  const lines = () => docLines(itemTexts(window));
  const lineAt = (position: number) => {
    const all = lines();
    return all.findLast((line) => line.from <= position) ?? all[0];
  };
  return {
    get state() {
      const all = lines();
      const rows = itemRows(window);
      const cursor = rows.findIndex((row) => row.getAttribute("aria-selected") === "true");
      return {
        doc: {
          toString: () => all.map((line) => line.text).join("\n"),
          lines: all.length,
          line: (number: number) => all[number - 1],
          lineAt,
        },
        selection: { main: { head: all[Math.max(0, cursor)]?.from ?? 0 } },
      };
    },
    contentDOM: window,
    dom: window,
    get hasFocus() {
      return document.activeElement === window;
    },
    focus: () => window.focus(),
    posAtDOM: (node) => {
      const row = (node instanceof Element ? node : node.parentElement)?.closest('[role="option"]');
      const index = itemRows(window).findIndex((candidate) => candidate === row);
      return docLines(itemTexts(window))[Math.max(0, index)]?.from ?? 0;
    },
    dispatch: ({ selection }) => {
      const target = lineAt(selection.head ?? selection.anchor);
      fireEvent.mouseDown(itemRows(window)[target.number - 1]);
    },
  };
}

export function lineView(region: Element): EditorView {
  const items = region.matches('[role="listbox"]')
    ? (region as HTMLElement)
    : region.querySelector<HTMLElement>('[role="listbox"]');
  if (items) return itemLineView(items) as unknown as EditorView;
  return EditorView.findFromDOM(region.querySelector<HTMLElement>(".cm-editor")!)!;
}
