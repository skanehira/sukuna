import { useRef, useState } from "react";
// oxlint-disable-next-line no-restricted-imports -- 外部ライブラリのライフサイクル連携: 編集可能な CodeMirror を生成し、入力欄を閉じたら破棄する
import { useEffect } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, drawSelection } from "@codemirror/view";
import { defaultKeymap } from "@codemirror/commands";
import { keymap } from "@codemirror/view";
import { getCM, vim, Vim } from "@replit/codemirror-vim";
import {
  completeText,
  completionPanel,
  createCompletionGate,
  type CompletionPanel,
} from "./completion";
import {
  promptCloseHint,
  type BufferController,
  type PastedImage,
  type PromptSpec,
} from "./controller";
import { resolveHints } from "./hints";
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
function firstKeys(entries: KeymapEntry[], context: KeymapEntry["context"], action: string) {
  const entry = entries.find(
    (candidate) =>
      candidate.context === context &&
      candidate.to !== null &&
      "action" in candidate.to &&
      candidate.to.action === action,
  );
  return entry ? displayKeys(entry.keys) : null;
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
const promptImageHints: [string, string][] = [
  ["h l", "選ぶ"],
  ["prompt.image.delete", "外す"],
  ["prompt.image.open", "開く"],
  ["win.up", "本文へ"],
];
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
  const [imeWindow, setImeWindow] = useState<CandidateWindowModel | null>(null);
  const [mode, setMode] = useState("INSERT");
  const [panel, setPanel] = useState<CompletionPanel | null>(null);
  const [completion, setCompletion] = useState<{
    answer: CompletionAnswer;
    selected: number;
  } | null>(null);
  const initial = useRef(spec);
  useEffect(() => {
    if (!host.current) return;
    const spec = initial.current;
    const text = controller.promptText();
    let changingCompletion = false;
    let submitting = false;
    let externalChange = false;
    let destroyed = false;
    let ready = false;
    const sources = spec.completion?.sources ?? [];
    let shown: { word: CompletionWord; answer: CompletionAnswer; selected: number } | null = null;
    let closedFrom: number | null = null;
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
      const answer = word && closedFrom === null ? sources[word.index].query(word.query) : null;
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
      view.dispatch({
        changes: {
          from: word.from,
          to: word.to,
          insert: next.text.slice(word.from, next.text.length - (doc.length - word.to)),
        },
        selection: { anchor: next.cursor },
        scrollIntoView: true,
      });
    };
    picker.current = acceptItem;
    const completionKey = (token: string): boolean => {
      if (!shown || !cm.state.vim?.insertMode) return false;
      const action = controller.completionAction(token);
      if (action === "prompt.completion.close") {
        closedFrom = shown.word.from;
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
    const gate = createCompletionGate();
    const replaceText = (text: string) => {
      changingCompletion = true;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection: { anchor: text.length },
      });
      changingCompletion = false;
    };
    const queryCompletion = (complete: NonNullable<PromptSpec["complete"]>) => {
      const ticket = gate.start();
      if (!ticket) return;
      const text = view.state.doc.toString();
      complete.query(text).then(
        (result) => {
          if (!gate.finish(ticket)) return;
          const next = completeText(text, result);
          if (next !== text) replaceText(next);
          setPanel(completionPanel(result));
        },
        (error: unknown) => {
          if (!gate.finish(ticket)) return;
          controller.notify(
            error instanceof Error ? error.message : "候補を読み込めませんでした",
            "error",
          );
        },
      );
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
            if (update.docChanged) {
              const text = update.state.doc.toString();
              controller.setPromptDraft(text);
              if (!externalChange) spec.change?.(text, update.changes);
              if (!changingCompletion) {
                gate.cancel();
                setPanel(null);
              }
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
          changed: (status, window) => {
            if (destroyed) return;
            if (controller.snapshot().ime !== status) controller.update({ ime: status });
            setImeStatus(status);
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
      } else if (token === "<CR>" || token === "<A-CR>" || token === "<C-CR>") {
        consumed = true;
        const quick = token !== "<CR>";
        if (state?.insertMode && !quick)
          view.dispatch({
            changes: {
              from: view.state.selection.main.from,
              to: view.state.selection.main.to,
              insert: "\n",
            },
            selection: { anchor: view.state.selection.main.from + 1 },
            scrollIntoView: true,
          });
        else if (!state?.visualMode && !submitting) {
          submitting = true;
          void controller.submitPrompt(view.state.doc.toString(), quick).then(() => {
            submitting = false;
          });
        }
      } else if (token === "<Tab>" && spec.complete) {
        consumed = true;
        queryCompletion(spec.complete);
      } else if (token === "<Up>" || token === "<Down>") {
        const current = controller.snapshot().prompt;
        const move = token === "<Up>" ? current?.prev : current?.next;
        const line = view.state.doc.lineAt(view.state.selection.main.head).number;
        if (move && !state?.visualMode && line === (token === "<Up>" ? 1 : view.state.doc.lines)) {
          consumed = true;
          void controller.movePrompt(token === "<Up>" ? "prev" : "next", view.state.doc.toString());
        }
      } else if (token === "<Tab>") {
        consumed = true;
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
      } else if (token === ":" && !state?.insertMode) {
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
    const removeKeys = applyVim(view, controller, "prompt", "prompt", true);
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
    controller.focus("prompt");
    return () => {
      destroyed = true;
      gate.cancel();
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
          keys={completionKeyHints(controller.entries())}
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
      {panel?.kind === "note" ? (
        <div aria-label="候補" className="px-3 pt-2 text-[13px] text-muted">
          {panel.text}
        </div>
      ) : panel ? (
        <div aria-label="候補" className="flex flex-wrap gap-x-3 px-3 pt-2 text-[13px]">
          {panel.shown.map(({ text, label, strong }) => (
            <span key={text} className={`font-mono ${strong ? "text-ink" : "text-muted"}`}>
              {label}
            </span>
          ))}
          {panel.more ? <span className="text-muted">{panel.more}</span> : null}
          <span className="text-muted">{spec.complete?.description}</span>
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
          ? hintText(controller, promptImageHints, "prompt-images")
          : mode === "INSERT" || mode === "REPLACE"
            ? `Esc Normal へ　Ctrl+Enter ${spec.interruptVerb ?? spec.verb}`
            : `Enter ${spec.verb}　${spec.interrupt ? `Ctrl+Enter ${spec.interruptVerb ?? spec.verb}　` : ""}Esc ${promptCloseHint(spec)}`}
        {spec.complete && selectedImage === null ? `　Tab ${spec.complete.verb}` : null}
        {spec.completion && selectedImage === null && (mode === "INSERT" || mode === "REPLACE")
          ? spec.completion.sources.map(({ char, name }) => `　${char} ${name}`).join("")
          : null}
        {controller.options.ime && selectedImage === null && mode === "INSERT"
          ? `　${firstKeys(controller.entries(), "prompt-ime", "prompt.ime.toggle") ?? ""} ${imeStatus === "off" ? "日本語入力" : "日本語入力を止める"}`
          : null}
        {spec.paste && (mode === "INSERT" || mode === "REPLACE")
          ? `　${controller.options.clipboard?.mac && !controller.options.clipboard.secure ? "Cmd+V" : "Ctrl+v"} 貼り付け`
          : null}
        {spec.prevHint && selectedImage === null ? `　↑ ${spec.prevHint}` : null}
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
