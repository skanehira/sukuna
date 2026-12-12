import { useRef, useState } from "react";
// oxlint-disable-next-line no-restricted-imports -- 外部ライブラリのライフサイクル連携: 編集可能な CodeMirror を生成し、入力欄を閉じたら破棄する
import { useEffect } from "react";
import { EditorState, type Transaction, type TransactionSpec } from "@codemirror/state";
import { EditorView, drawSelection } from "@codemirror/view";
import { defaultKeymap } from "@codemirror/commands";
import { keymap } from "@codemirror/view";
import { getCM, vim, Vim } from "@replit/codemirror-vim";
import {
  promptCloseHint,
  type BufferController,
  type PastedImage,
  type PromptSpec,
} from "./controller";
import { firstKeys, resolveHints } from "./hints";
import { applyVim, vimMode } from "./keymap/apply-vim";
import { pasteClipboard } from "./clipboard";
import { displayKeys, eventKey } from "./keymap/notation";
import {
  CompletionWindow,
  candidateWindowMaxHeight,
  drawCandidateWindow,
} from "./CompletionWindow";
import {
  acceptCompletion,
  completionShown,
  findCompletionWord,
  placeCandidateWindow,
  shownCompletionItems,
  stepSelection,
  type CandidateWindowPlacement,
  type CompletionAnswer,
  type CompletionWord,
} from "./completion-window";
import type { KeymapEntry } from "./keymap/registry";
import { CandidateWindow } from "../ime/CandidateWindow";
import {
  createPromptIme,
  promptImeExtension,
  imeKeyAction,
  type ImePhase,
  type ImeStatus,
  type PromptIme,
} from "../ime/prompt-ime";
import type { CandidateWindowModel } from "../ime/session";
function PastedThumbnail({
  image,
  number,
  selected,
}: {
  image: PastedImage;
  number: number;
  selected: boolean;
}) {
  const [missing, setMissing] = useState(false);
  return (
    <div
      role="option"
      aria-selected={selected}
      aria-label={`画像 ${number}`}
      className={`relative h-20 overflow-hidden rounded border border-line ${selected ? "ring-2 ring-accent" : ""}`}
    >
      {missing ? (
        <div className="flex h-full w-20 items-center justify-center text-xs text-muted">
          見つかりません
        </div>
      ) : (
        <img
          src={image.url}
          alt={`画像 ${number}`}
          className="h-full max-w-40 object-contain"
          onError={() => setMissing(true)}
        />
      )}
      <span className="absolute top-0 left-0 rounded-br bg-raised px-1 font-mono text-[11px]">
        {number}
      </span>
    </div>
  );
}
function completionKeyHints(entries: KeymapEntry[]): string {
  const first = (action: string) => {
    const entry = entries.find(
      ({ context, to }) =>
        context === "prompt-completion" && to !== null && "action" in to && to.action === action,
    );
    return entry ? displayKeys(entry.keys) : null;
  };
  const select = [first("prompt.completion.next"), first("prompt.completion.prev")].filter(
    (keys) => keys !== null,
  );
  return [
    select.length ? `${select.join(" ")} 選ぶ` : null,
    first("prompt.completion.accept") && `${first("prompt.completion.accept")} 入れる`,
    first("prompt.completion.close") && `${first("prompt.completion.close")} 閉じる`,
  ]
    .filter(Boolean)
    .join("　");
}
function imeWindowHints(entries: KeymapEntry[], model: CandidateWindowModel): string {
  const keys = (...actions: string[]) =>
    actions
      .map((action) => firstKeys(entries, "prompt-ime", `prompt.ime.${action}`))
      .filter((key) => key !== null)
      .join(" ");
  const hints: [string, string][] =
    model.kind === "conversion"
      ? [
          [keys("convert", "next"), "次"],
          [keys("prev"), "前"],
          [keys("commit"), "確定"],
        ]
      : [
          [keys("next", "prev"), "選ぶ"],
          [keys("commit"), "確定"],
        ];
  return hints
    .filter(([key]) => key)
    .map(([key, label]) => `${key} ${label}`)
    .join("　");
}
type Placed = {
  placement: CandidateWindowPlacement;
  frameBorder: { top: number; left: number };
};
function windowPlacer() {
  let element: HTMLDivElement | null = null;
  let placed: Placed | null = null;
  const draw = () => {
    if (element && placed) drawCandidateWindow(element, placed.placement, placed.frameBorder);
  };
  return {
    attach: (next: HTMLDivElement | null) => {
      element = next;
      if (!next) placed = null;
      draw();
    },
    write: (next: Placed | null) => {
      placed = next;
      draw();
    },
  };
}
function withoutLineBreaks(transaction: Transaction): TransactionSpec | readonly TransactionSpec[] {
  if (!transaction.docChanged) return transaction;
  const breaks = [...transaction.newDoc.toString().matchAll(/[\r\n]/g)];
  if (!breaks.length) return transaction;
  return [
    transaction,
    { changes: breaks.map(({ index }) => ({ from: index, to: index + 1 })), sequential: true },
  ];
}
function cursorLine(state: EditorState) {
  if (state.doc.lines === 1) return "only";
  const line = state.doc.lineAt(state.selection.main.head).number;
  return line === 1 ? "first" : line === state.doc.lines ? "last" : "middle";
}
function promptAction(
  action: string | undefined,
  spec: PromptSpec,
  mode: string,
  line: ReturnType<typeof cursorLine>,
) {
  if (mode.startsWith("VISUAL")) return;
  if (action === "prompt.submit" && mode !== "NORMAL" && !spec.singleLine) return;
  if (action === "prompt.prev" && line !== "first" && line !== "only") return;
  if (action === "prompt.next" && line !== "last" && line !== "only") return;
  return action;
}
function promptMove(action: string | undefined, spec: PromptSpec | null) {
  if (action === "prompt.prev" && spec?.prev) return "prev";
  if (action === "prompt.next" && spec?.next) return "next";
}
function activeCompletion(action: string | undefined, answer?: CompletionAnswer) {
  if (
    answer &&
    (action === "prompt.completion.close" || (answer.kind === "items" && answer.items.length))
  )
    return action;
}
function promptHints(entries: KeymapEntry[], spec: PromptSpec, insert: boolean, escape: boolean) {
  const submit = firstKeys(entries, "prompt", "prompt.submit");
  const quick = firstKeys(entries, "prompt", "prompt.interrupt");
  return [
    insert && escape && "Esc Normal へ",
    submit && `${submit} ${spec.verb}`,
    quick &&
      ((insert && !spec.singleLine) || spec.interrupt) &&
      `${quick} ${spec.interruptVerb ?? spec.verb}`,
    !insert && `Esc ${promptCloseHint(spec)}`,
  ]
    .filter(Boolean)
    .join("　");
}
function promptImageHints(entries: KeymapEntry[]): [string, string][] {
  const move = ["prompt.image.prev", "prompt.image.next"]
    .map((action) => firstKeys(entries, "prompt-images", action))
    .filter(Boolean)
    .join(" ");
  return [
    ...(move ? [[move, "選ぶ"] as [string, string]] : []),
    ["prompt.image.delete", "外す"],
    ["prompt.image.open", "開く"],
    [firstKeys(entries, "prompt-images", "win.up") ? "win.up" : "prompt.image.leave", "本文へ"],
  ];
}
function hintText(
  controller: BufferController,
  hints: [string, string][],
  context: "prompt" | "prompt-images",
): string {
  return resolveHints(hints, controller.entries(), controller.actions, context)
    .map(([key, label]) => `${key} ${label}`)
    .join("　");
}
export function PromptEditor({
  controller,
  spec,
  active,
  selectedImage = null,
}: {
  controller: BufferController;
  spec: PromptSpec;
  active: boolean;
  selectedImage?: string | null;
}) {
  const host = useRef<HTMLDivElement | null>(null);
  const frame = useRef<HTMLDivElement | null>(null);
  const imageRow = useRef<HTMLDivElement | null>(null);
  const placer = useRef<(element: HTMLDivElement | null) => void>(() => {});
  const picker = useRef<(index: number) => void>(() => {});
  const imePlacer = useRef<(element: HTMLDivElement | null) => void>(() => {});
  const imePicker = useRef<(index: number) => void>(() => {});
  const [imeStatus, setImeStatus] = useState<ImeStatus>("off");
  const [imePhase, setImePhase] = useState<ImePhase>("idle");
  const [imeWindow, setImeWindow] = useState<CandidateWindowModel | null>(null);
  const [mode, setMode] = useState("INSERT");
  const [line, setLine] = useState<ReturnType<typeof cursorLine>>(() =>
    controller.promptText().includes("\n") ? "last" : "only",
  );
  const [completion, setCompletion] = useState<{
    answer: CompletionAnswer;
    selected: number;
  } | null>(null);
  const initial = useRef(spec);
  useEffect(() => {
    if (!host.current) return;
    const spec = initial.current;
    const text = controller.promptText();
    let submitting = false;
    let externalChange = false;
    let destroyed = false;
    let ready = false;
    const sources = spec.completion?.sources ?? [];
    let shown: { word: CompletionWord; answer: CompletionAnswer; selected: number } | null = null;
    let closedFrom: number | null = null;
    let wholeClosed = false;
    let keepingClosed = false;
    let ime: PromptIme | null = null;
    const completionWindowPlace = windowPlacer();
    placer.current = completionWindowPlace.attach;
    const placeNear = (line: { top: number; bottom: number }, anchor: number): Placed | null => {
      const element = frame.current;
      if (!element) return null;
      const box = element.getBoundingClientRect();
      const visible = view.scrollDOM.getBoundingClientRect();
      return {
        placement: placeCandidateWindow({
          line,
          visible: { top: visible.top, bottom: visible.bottom },
          anchor,
          frame: { left: box.left, width: box.width, top: box.top, bottom: box.bottom },
          maxHeight: candidateWindowMaxHeight,
          viewportBottom: window.innerHeight,
        }),
        frameBorder: { top: element.clientTop, left: element.clientLeft },
      };
    };
    const measure = () =>
      view.requestMeasure({
        key: placer,
        read: () => {
          if (!shown) return null;
          const start = view.coordsAtPos(shown.word.from, 1);
          const end = view.coordsAtPos(shown.word.to, -1);
          return start && end
            ? placeNear({ top: start.top, bottom: end.bottom }, start.left)
            : null;
        },
        write: completionWindowPlace.write,
      });
    const showCompletion = (next: typeof shown) => {
      const previous = shown;
      shown = next;
      if (destroyed || (!previous && !next)) return;
      setCompletion(next && { answer: next.answer, selected: next.selected });
    };
    const keptSelection = (word: CompletionWord, answer: CompletionAnswer): number => {
      if (
        shown?.answer.kind !== "items" ||
        answer.kind !== "items" ||
        shown.word.from !== word.from ||
        shown.word.query !== word.query
      )
        return 0;
      const chosen = shownCompletionItems(shown.answer.items).items[shown.selected];
      const kept = shownCompletionItems(answer.items).items.findIndex(
        (item) => item.insert === chosen?.insert,
      );
      return Math.max(kept, 0);
    };
    const refreshCompletion = () => {
      if (!ready || destroyed || !sources.length) return;
      const { main } = view.state.selection;
      const word =
        cm.state.vim?.insertMode &&
        view.hasFocus &&
        !view.composing &&
        main.empty &&
        (ime?.empty() ?? true)
          ? findCompletionWord(view.state.doc.toString(), main.head, sources)
          : null;
      if (word?.from !== closedFrom) closedFrom = null;
      const closed = word?.whole ? wholeClosed : closedFrom !== null;
      const answer = word && !closed ? sources[word.index].query(word.query) : null;
      showCompletion(
        word && answer && completionShown(answer)
          ? { word, answer, selected: keptSelection(word, answer) }
          : null,
      );
      if (shown) measure();
    };
    const acceptItem = (index: number) => {
      if (shown?.answer.kind !== "items") return;
      const item = shownCompletionItems(shown.answer.items).items[index];
      if (!item) return;
      const { word } = shown;
      const doc = view.state.doc.toString();
      const next = acceptCompletion(doc, word, item.insert, item.continues);
      const to = word.whole ? doc.length : word.to;
      keepingClosed = Boolean(word.whole && !item.continues);
      if (keepingClosed) wholeClosed = true;
      view.dispatch({
        changes: {
          from: word.from,
          to,
          insert: next.text.slice(word.from, next.text.length - (doc.length - to)),
        },
        selection: { anchor: next.cursor },
        scrollIntoView: true,
      });
      keepingClosed = false;
    };
    picker.current = acceptItem;
    const completionKey = (token: string): boolean => {
      if (!shown || !cm.state.vim?.insertMode) return false;
      const action = activeCompletion(controller.completionAction(token), shown.answer);
      if (action === "prompt.completion.close") {
        if (shown.word.whole) wholeClosed = true;
        else closedFrom = shown.word.from;
        showCompletion(null);
        return true;
      }
      const count =
        shown.answer.kind === "items" ? shownCompletionItems(shown.answer.items).items.length : 0;
      if (!count) return false;
      if (action === "prompt.completion.next" || action === "prompt.completion.prev") {
        const step = action === "prompt.completion.next" ? 1 : -1;
        showCompletion({ ...shown, selected: stepSelection(shown.selected, count, step) });
        return true;
      }
      if (action === "prompt.completion.accept") {
        acceptItem(shown.selected);
        return true;
      }
      return false;
    };
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: text,
        selection: { anchor: text.length },
        extensions: [
          vim(),
          drawSelection(),
          promptImeExtension,
          keymap.of(defaultKeymap),
          EditorState.lineSeparator.of("\n"),
          spec.singleLine ? EditorState.transactionFilter.of(withoutLineBreaks) : [],
          EditorView.lineWrapping,
          EditorState.changeFilter.of(
            (transaction) =>
              externalChange ||
              !transaction.docChanged ||
              spec.allowChange?.(transaction.newDoc.toString(), transaction.changes) !== false,
          ),
          EditorView.contentAttributes.of(() => ({
            "aria-label": controller.snapshot().prompt?.label ?? spec.label,
          })),
          EditorView.theme({
            "&": { maxHeight: "10rem", fontSize: "15px" },
            ".cm-scroller": { overflow: "auto", fontFamily: "inherit", lineHeight: "24px" },
            ".cm-content": { padding: "8px 12px" },
            "&.cm-focused": { outline: "none" },
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged || update.selectionSet || update.focusChanged)
              setLine(cursorLine(update.state));
            if (update.docChanged) {
              if (!keepingClosed) wholeClosed = false;
              const text = update.state.doc.toString();
              controller.setPromptDraft(text);
              if (!externalChange) spec.change?.(text, update.changes);
            }
            if (update.docChanged || update.selectionSet || update.focusChanged)
              refreshCompletion();
          }),
        ],
      }),
    });
    const cm = getCM(view)!;
    const imeWindowPlace = windowPlacer();
    imePlacer.current = imeWindowPlace.attach;
    const measureIme = () =>
      view.requestMeasure({
        key: imePlacer,
        read: () => {
          const preedit = view.dom.querySelector(".cm-ime-preedit");
          if (!preedit) return null;
          const anchor = view.dom.querySelector(".cm-ime-focus") ?? preedit;
          const { top, bottom } = preedit.getBoundingClientRect();
          return placeNear({ top, bottom }, anchor.getBoundingClientRect().left);
        },
        write: imeWindowPlace.write,
      });
    const engine = controller.options.ime;
    ime = engine
      ? createPromptIme({
          view,
          engine,
          action: (keys) => controller.imeAction(keys),
          insertMode: () => vimMode(view) === "INSERT",
          notify: controller.notify,
          changed: (status, window, phase) => {
            if (destroyed) return;
            if (controller.snapshot().ime !== status) controller.update({ ime: status });
            setImeStatus(status);
            setImePhase(phase);
            setImeWindow(window);
            if (window) measureIme();
            refreshCompletion();
          },
        })
      : null;
    imePicker.current = (index) => ime?.select(index);
    const removeFlush = controller.registerPromptFlush(() => ime?.flush());
    const removeLabel = controller.registerPromptLabel(() =>
      queueMicrotask(() => view.dispatch({})),
    );
    const removeUpdate = controller.registerPromptUpdate((text, cursorToEnd) => {
      if (view.state.doc.toString() === text && !cursorToEnd) return;
      externalChange = true;
      const end = cm.state.vim?.insertMode ? text.length : Math.max(0, text.length - 1);
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        ...(cursorToEnd ? { selection: { anchor: end }, scrollIntoView: true } : {}),
      });
      externalChange = false;
    });
    const syncMode = () => {
      const next = vimMode(view);
      setMode(next);
      controller.update({ mode: next });
      refreshCompletion();
    };
    cm.on("vim-mode-change", syncMode);
    const receive = (event: KeyboardEvent) => {
      if (event.isComposing || controller.snapshot().confirmation) return;
      const token = eventKey(event);
      const state = cm.state.vim;
      const action =
        token && !controller.snapshot().prefix && !state?.expectLiteralNext
          ? promptAction(
              controller.contextAction("prompt", token),
              spec,
              vimMode(view),
              cursorLine(view.state),
            )
          : undefined;
      const move = promptMove(action, controller.snapshot().prompt);
      let consumed = false;
      if (ime?.receive(event, token)) {
        consumed = true;
      } else if (token && completionKey(token)) {
        consumed = true;
      } else if (token === "<Esc>") {
        consumed = true;
        if (state?.insertMode || state?.visualMode) Vim.handleKey(cm, "<Esc>", "user");
        else {
          controller.closePrompt(view.state.doc.toString());
        }
      } else if (token === "<CR>" && state?.insertMode && !spec.singleLine) {
        consumed = true;
        view.dispatch({
          changes: {
            from: view.state.selection.main.from,
            to: view.state.selection.main.to,
            insert: "\n",
          },
          selection: { anchor: view.state.selection.main.from + 1 },
          scrollIntoView: true,
        });
      } else if (action === "prompt.interrupt" || action === "prompt.submit") {
        consumed = true;
        if (!submitting && !event.repeat) {
          submitting = true;
          void controller
            .submitPrompt(view.state.doc.toString(), action === "prompt.interrupt")
            .then(() => {
              submitting = false;
            });
        }
      } else if (move) {
        consumed = true;
        void controller.movePrompt(move, view.state.doc.toString());
      } else if (
        (token === "<Tab>" || token === ":") &&
        !state?.insertMode &&
        (state?.expectLiteralNext ||
          controller.snapshot().prefix ||
          (!state?.visualMode &&
            controller
              .matchKeys("prompt", "prompt", controller.snapshot().prefix + token, true)
              .matches.some(({ to }) => to && "action" in to && to.action.startsWith("win."))))
      ) {
        return;
      } else if (token === "<Tab>" || (spec.tab && event.key === "Tab")) {
        consumed = true;
        spec.tab?.(event.shiftKey);
      } else if (token === "<C-v>" && state?.insertMode && controller.options.clipboard?.mac) {
        consumed = true;
        void pasteClipboard(controller.options.clipboard, {
          paste: spec.paste && ((images) => spec.paste?.(images)),
          insert: (text) => {
            if (destroyed) return;
            const { from, to } = view.state.selection.main;
            view.dispatch({
              changes: { from, to, insert: text },
              selection: { anchor: from + text.length },
              scrollIntoView: true,
            });
          },
          notify: controller.notify,
        });
      } else if (token === ":" && !state?.insertMode && !controller.snapshot().prefix && !action) {
        consumed = true;
        controller.openCommand();
      }
      if (consumed) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const paste = (event: ClipboardEvent) => {
      const images = [...(event.clipboardData?.files ?? [])].filter((file) =>
        file.type.startsWith("image/"),
      );
      if (images.length && spec.paste) {
        event.preventDefault();
        spec.paste(images);
      }
    };
    const replace = () => {
      measure();
      measureIme();
    };
    view.scrollDOM.addEventListener("scroll", replace);
    window.addEventListener("resize", replace);
    const frameResizes = new ResizeObserver(replace);
    if (frame.current) frameResizes.observe(frame.current);
    view.dom.addEventListener("keydown", receive, true);
    view.dom.addEventListener("paste", paste, true);
    view.contentDOM.addEventListener("compositionstart", refreshCompletion);
    view.contentDOM.addEventListener("compositionend", refreshCompletion);
    const unsubscribeCompletion = spec.completion?.subscribe(refreshCompletion);
    const removeKeys = applyVim(view, controller, "prompt", "prompt");
    const focus = () => controller.focus("prompt");
    view.dom.addEventListener("focusin", focus);
    const removeFocus = controller.registerPromptFocus((insert) => {
      view.focus();
      if (insert && !cm.state.vim?.insertMode) Vim.handleKey(cm, "i", "user");
      syncMode();
    });
    const removeImagesFocus = controller.registerPromptImagesFocus(() => imageRow.current?.focus());
    ready = true;
    Vim.handleKey(cm, "a", "user");
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const { active, workspaceMode, workspaceMenu } = controller.snapshot();
    if (
      active === "prompt" &&
      !workspaceMode &&
      !workspaceMenu &&
      spec.focusEditorOnOpen?.() !== false
    )
      controller.focus("prompt");
    return () => {
      destroyed = true;
      unsubscribeCompletion?.();
      view.contentDOM.removeEventListener("compositionstart", refreshCompletion);
      view.contentDOM.removeEventListener("compositionend", refreshCompletion);
      removeFlush();
      ime?.dispose();
      removeLabel();
      removeUpdate();
      removeFocus();
      removeImagesFocus();
      removeKeys();
      cm.off("vim-mode-change", syncMode);
      view.scrollDOM.removeEventListener("scroll", replace);
      window.removeEventListener("resize", replace);
      frameResizes.disconnect();
      view.dom.removeEventListener("keydown", receive, true);
      view.dom.removeEventListener("paste", paste, true);
      view.dom.removeEventListener("focusin", focus);
      view.destroy();
    };
  }, [controller]);
  const insert = mode === "INSERT" || mode === "REPLACE";
  const imeUses = (key: string) =>
    mode === "INSERT" &&
    controller.options.ime &&
    (imeKeyAction(imeStatus, imePhase, controller.imeAction(key)) ||
      (imeStatus !== "off" && (key === "<lt>" || /^[!-~]$/.test(key))));
  const available = (key: string) =>
    !imeUses(key) &&
    !(insert && activeCompletion(controller.completionAction(key), completion?.answer));
  const entries = controller.entries();
  const promptEntries = entries.filter(
    ({ context, keys, to }) =>
      context === "prompt" &&
      to &&
      "action" in to &&
      promptAction(to.action, spec, mode, line) &&
      available(keys),
  );
  const previous = firstKeys(promptEntries, "prompt", "prompt.prev");
  const clipboard = controller.options.clipboard;
  const commandPaste = clipboard?.mac && !clipboard.secure;
  const paste = commandPaste ? "<M-v>" : "<C-v>";
  const availableForInput = (key: string) => {
    if (!available(key)) return false;
    const action = promptAction(controller.contextAction("prompt", key), spec, mode, line);
    return action !== "prompt.interrupt" && action !== "prompt.submit" && !promptMove(action, spec);
  };
  const toggle = controller.options.ime && firstKeys(entries, "prompt-ime", "prompt.ime.toggle");
  const hints = [
    mode.startsWith("VISUAL")
      ? "Esc Normal へ"
      : promptHints(promptEntries, spec, insert, available("<Esc>")),
    ...(insert && spec.completion
      ? spec.completion.sources.map((source) =>
          "char" in source && availableForInput(source.char)
            ? `${source.char} ${source.name}`
            : null,
        )
      : []),
    toggle &&
      mode === "INSERT" &&
      `${toggle} ${imeStatus === "off" ? "日本語入力" : "日本語入力を止める"}`,
    spec.paste &&
      insert &&
      availableForInput(paste) &&
      `${commandPaste ? "Cmd+V" : "Ctrl+v"} 貼り付け`,
    spec.prevHint && previous && `${previous} ${spec.prevHint}`,
  ];
  return (
    <div
      ref={frame}
      className={`relative mx-2 mb-2 shrink-0 rounded-lg border ${active ? "border-accent" : "border-line"} bg-raised shadow-lg`}
      aria-label={spec.label}
    >
      {imeWindow ? (
        <CandidateWindow
          model={imeWindow}
          keys={imeWindowHints(controller.entries(), imeWindow)}
          place={(element) => imePlacer.current(element)}
          pick={(index) => imePicker.current(index)}
        />
      ) : completion ? (
        <CompletionWindow
          answer={completion.answer}
          selected={completion.selected}
          keys={completionKeyHints(entries.filter(({ keys }) => !imeUses(keys)))}
          place={(element) => placer.current(element)}
          pick={(index) => picker.current(index)}
        />
      ) : null}
      <div className="flex items-center gap-3 px-3 pt-2 text-xs">
        <span className="font-bold">{spec.label}</span>
        <span className="text-muted">{spec.target}</span>
      </div>
      {spec.quote?.length ? (
        <div className="px-3 text-xs text-muted">
          {spec.quote.slice(0, 5).map((line, index) => (
            <div key={`${index}:${line}`}>
              <span className="mr-3 font-mono">{index + 1}</span>
              {line}
            </div>
          ))}
          {spec.quote.length > 5 ? <div>…ほか {spec.quote.length - 5} 行</div> : null}
        </div>
      ) : null}
      <div ref={host} />
      {spec.pastedImages?.length ? (
        <div
          ref={imageRow}
          role="listbox"
          aria-label="貼った画像"
          tabIndex={-1}
          className="flex flex-wrap gap-2 px-3 pb-2 outline-none"
          onKeyDown={(event) => controller.receivePromptImageKey(event.nativeEvent)}
        >
          {spec.pastedImages.map((image, index) => (
            <PastedThumbnail
              key={image.id}
              image={image}
              number={index + 1}
              selected={image.id === selectedImage}
            />
          ))}
        </div>
      ) : null}
      {spec.unsent ? (
        <div className="px-3 pb-2 text-[13px] text-wait">未送信: {spec.unsent}</div>
      ) : null}
      <div className="px-3 pb-2 text-xs text-muted">
        {selectedImage !== null
          ? hintText(controller, promptImageHints(controller.entries()), "prompt-images")
          : hints.filter(Boolean).join("　")}
        {spec.images ? (
          <span className="ml-4 text-accent">画像 {spec.images} 件 (送信時に一緒に送る)</span>
        ) : null}
        {spec.pastedImages?.length && selectedImage === null && mode === "NORMAL" ? (
          <span className="ml-4">
            {hintText(controller, [["win.down", "画像を選ぶ"]], "prompt")}
          </span>
        ) : null}
      </div>
    </div>
  );
}
