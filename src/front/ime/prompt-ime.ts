import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import type { ImeEngine } from "./engine";
import { ImeSession, type CandidateWindowModel, type PreeditPart } from "./session";

export type ImeStatus = "off" | "on" | "ascii";
export type ImePhase = "idle" | "reading" | "conversion" | "completion" | "selected";
export function imeKeyAction(status: ImeStatus, phase: ImePhase, action: string | undefined) {
  if (action === "prompt.ime.toggle") return action;
  if (status === "off" || !action) return;
  if (action === "prompt.ime.ascii") return action;
  if (phase === "idle") return;
  switch (action) {
    case "prompt.ime.next":
    case "prompt.ime.prev":
      return phase !== "reading" ? action : undefined;
    case "prompt.ime.completion.cancel":
      return phase === "selected" ? action : undefined;
    case "prompt.ime.segment.next":
    case "prompt.ime.segment.prev":
    case "prompt.ime.expand":
    case "prompt.ime.shrink":
      return phase === "conversion" ? action : undefined;
    default:
      return action;
  }
}

type Preedit = { at: number; parts: PreeditPart[] } | null;

const setPreedit = StateEffect.define<Preedit>();

class PreeditWidget extends WidgetType {
  private readonly parts: PreeditPart[];
  constructor(parts: PreeditPart[]) {
    super();
    this.parts = parts;
  }
  eq(other: PreeditWidget): boolean {
    return (
      other.parts.length === this.parts.length &&
      other.parts.every(
        (part, index) =>
          part.text === this.parts[index].text && part.focus === this.parts[index].focus,
      )
    );
  }
  toDOM(): HTMLElement {
    const preedit = document.createElement("span");
    preedit.className = "cm-ime-preedit";
    for (const part of this.parts) {
      const segment = document.createElement("span");
      segment.textContent = part.text;
      if (part.focus) segment.className = "cm-ime-focus bg-sel text-accent";
      preedit.append(segment);
    }
    return preedit;
  }
}

const preeditField = StateField.define<{ preedit: Preedit; decorations: DecorationSet }>({
  create: () => ({ preedit: null, decorations: Decoration.none }),
  update(value, transaction) {
    let preedit = value.preedit && {
      ...value.preedit,
      at: transaction.changes.mapPos(value.preedit.at),
    };
    for (const effect of transaction.effects) if (effect.is(setPreedit)) preedit = effect.value;
    if (preedit === value.preedit) return value;
    return {
      preedit,
      decorations: preedit
        ? Decoration.set([
            Decoration.widget({ widget: new PreeditWidget(preedit.parts), side: -1 }).range(
              preedit.at,
            ),
          ])
        : Decoration.none,
    };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

export const promptImeExtension: Extension = [
  preeditField,
  EditorView.theme({ ".cm-ime-preedit": { textDecoration: "underline" } }),
];

export type PromptImeHost = {
  view: EditorView;
  engine: ImeEngine;
  action(keys: string): string | undefined;
  insertMode(): boolean;
  notify(message: string, kind: "error" | "info"): void;
  changed(status: ImeStatus, window: CandidateWindowModel | null, phase: ImePhase): void;
};

export type PromptIme = {
  receive(event: KeyboardEvent, token: string | null): boolean;
  flush(): void;
  select(index: number): void;
  empty(): boolean;
  dispose(): void;
};

function printable(event: KeyboardEvent): boolean {
  return (
    event.key.length === 1 &&
    event.key >= "!" &&
    event.key <= "~" &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.metaKey
  );
}

export function createPromptIme(host: PromptImeHost): PromptIme {
  const { view, engine } = host;
  const session = new ImeSession(() => engine.port());
  const status = (): ImeStatus => (engine.enabled() ? (session.ascii() ? "ascii" : "on") : "off");
  const phase = (): ImePhase => {
    if (session.empty()) return "idle";
    if (session.converting()) return "conversion";
    if (session.completionSelected()) return "selected";
    return session.completionShown() ? "completion" : "reading";
  };
  const render = () => {
    const parts = session.preedit().filter(({ text }) => text !== "");
    const at = view.state.selection.main.head;
    view.dispatch({ effects: setPreedit.of(parts.length ? { at, parts } : null) });
    host.changed(status(), session.window(), phase());
  };
  const insert = (text: string) => {
    if (!text) return;
    const { from, to } = view.state.selection.main;
    view.dispatch({
      changes: { from, to, insert: text },
      selection: { anchor: from + text.length },
      scrollIntoView: true,
    });
  };
  const flush = () => {
    if (session.empty()) return;
    insert(session.commitAll());
    render();
  };
  const actions: Record<string, () => boolean> = {
    "prompt.ime.convert": () => {
      if (session.convert() === "loading")
        host.notify("日本語入力の辞書を読み込んでいます", "info");
      return true;
    },
    "prompt.ime.commit": () => {
      insert(session.commit() ?? "");
      return true;
    },
    "prompt.ime.cancel": () => {
      session.cancel();
      return true;
    },
    "prompt.ime.next": () => {
      session.nextCandidate();
      return true;
    },
    "prompt.ime.prev": () => {
      session.prevCandidate();
      return true;
    },
    "prompt.ime.completion.cancel": () => {
      session.cancelCompletion();
      return true;
    },
    "prompt.ime.segment.next": () => (session.nextSegment(), true),
    "prompt.ime.segment.prev": () => (session.prevSegment(), true),
    "prompt.ime.expand": () => (session.expand(), true),
    "prompt.ime.shrink": () => (session.shrink(), true),
    "prompt.ime.katakana": () => {
      insert(session.katakana());
      return true;
    },
    "prompt.ime.alphabet": () => {
      insert(session.alphabet());
      return true;
    },
    "prompt.ime.backspace": () => {
      session.backspace();
      return true;
    },
    "prompt.ime.clear": () => {
      session.clear();
      return true;
    },
  };
  const toggle = () => {
    if (engine.enabled()) flush();
    engine.toggle();
  };
  const unsubscribe = engine.subscribe(() => {
    if (engine.enabled()) session.refresh();
    else flush();
    render();
  });
  const onMouseDown = () => flush();
  const onBlur = () => flush();
  view.contentDOM.addEventListener("mousedown", onMouseDown, true);
  view.contentDOM.addEventListener("compositionstart", onBlur, true);
  view.dom.addEventListener("paste", onBlur, true);
  view.dom.addEventListener("focusout", onBlur);
  render();
  return {
    receive(event, token) {
      if (!host.insertMode() || token === null) return false;
      const action = imeKeyAction(status(), phase(), host.action(token));
      if (action === "prompt.ime.toggle") {
        toggle();
        return true;
      }
      if (!engine.enabled()) return false;
      if (action === "prompt.ime.ascii") {
        insert(session.toggleAscii());
        render();
        return true;
      }
      if (action && actions[action]?.()) {
        render();
        return true;
      }
      if (printable(event)) {
        insert(session.type(event.key));
        render();
        return true;
      }
      flush();
      return false;
    },
    flush,
    select(index) {
      session.select(index);
      render();
    },
    empty: () => session.empty(),
    dispose() {
      unsubscribe();
      view.contentDOM.removeEventListener("mousedown", onMouseDown, true);
      view.contentDOM.removeEventListener("compositionstart", onBlur, true);
      view.dom.removeEventListener("paste", onBlur, true);
      view.dom.removeEventListener("focusout", onBlur);
      session.dispose();
    },
  };
}
