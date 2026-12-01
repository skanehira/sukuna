import { includesConflict, proposeKeymapChange } from "../lib/keymap-commands";
import type { ChangeDesc } from "@codemirror/state";
import { createContext } from "react";
import {
  ActionRegistry,
  type ActionContext,
  type KeymapEntry,
  type KeymapPort,
} from "./keymap/registry";
import { defaultKeymap } from "./keymap/defaults";
import { resolveKeymap } from "./keymap/resolve";
import { CommandRegistry, CommandRetry, executeCommand } from "./commands";
import { PositionStore, type Jump, type SavedPosition } from "./position-store";
import { RightWindow, type RightView } from "./right-window";
import { JumpHistory } from "./jump-history";
import type { Hint } from "./hints";
import type { LineInfo, LineKind, OpenTarget } from "./line";
import { menuAt, menuRun, stepMenu } from "./menu";
import { findSeqLine } from "./seq-index";
import type { ClipboardPort } from "./clipboard";
import type { CompletionResult } from "./completion";
import type { CompletionSpec } from "./completion-window";
import { displayKeys, eventKey, parseKeys } from "./keymap/notation";

export function windowId(side: string): string {
  return side === "list" || side === "table" ? "main" : side;
}

export type PastedImage = { id: string; url: string };
export type PromptSpec = {
  label: string;
  target: string;
  verb: string;
  initialText?: string;
  allowEmpty?: boolean;
  scope?: string;
  draftBinding?: { kind: "message" } | { kind: "queue"; itemId: string };
  completion?: CompletionSpec;
  complete?: {
    verb: string;
    description: string;
    query(text: string): Promise<CompletionResult>;
  };
  unsent?: string;
  allowChange?(text: string, edits: ChangeDesc): boolean;
  change?(text: string, edits?: ChangeDesc): void;
  quote?: string[];
  discardOnClose?: boolean;
  images?: number;
  pastedImages?: PastedImage[];
  removeImage?(id: string): void;
  clearImages?(): void | Promise<void>;
  submit(text: string): void | boolean | Promise<void | boolean>;
  close(this: void, text: string): void;
  interrupt?(text: string): void | boolean | Promise<void | boolean>;
  interruptVerb?: string;
  escHint?: string;
  prev?(this: void, text: string): void | Promise<void>;
  prevHint?: string;
  next?(this: void, text: string): void | Promise<void>;
  paste?(images: File[]): void;
};
export function promptCloseHint(spec: Pick<PromptSpec, "discardOnClose" | "escHint">): string {
  return (
    spec.escHint ?? (spec.discardOnClose ? "閉じる (書きかけは捨てる)" : "閉じる (書きかけは残る)")
  );
}
export type WindowHandle = {
  focus(): void;
  lines(): LineInfo[];
  position(): SavedPosition;
  selectionLines?(): [number, number] | undefined;
  place(position: SavedPosition): void;
  moveCursor?(line: number): void;
  view: string;
  name: string;
  posKey: string;
  restorePosition?: boolean;
  historyKey?: string;
  url: string;
  entry?: string;
  opening?: number;
  temporary?: boolean;
  identity?: object;
  ready?(): boolean;
  scrollCursor(): void;
  holdScroll?(): () => void;
  flush?(): void;
  items?: ItemKeyTarget;
};
export type ItemKeyTarget = {
  visual(): boolean;
  builtin(key: string, count: number | undefined): boolean;
  escape(): void;
  exitVisual(): void;
  openField(): boolean;
  editField(): boolean;
  stepField(delta: number): boolean;
  search(query: string, direction: 1 | -1, preview: boolean): boolean;
  endSearch(): void;
};
export type ItemSearch = { query: string; direction: 1 | -1 };
export type StatusTone = "wait" | "doing" | "done" | "muted";
export type RecordTarget = { seq: number; seqLine?: number };
export type RecordOpener = (seq: number, seqLine?: number) => RecordTarget | undefined;
export type Mode =
  | "NORMAL"
  | "INSERT"
  | "REPLACE"
  | "VISUAL"
  | "VISUAL LINE"
  | "VISUAL BLOCK"
  | "COMMAND"
  | "TERMINAL"
  | "IMAGE";
export type BufferSnapshot = {
  version: number;
  active: string;
  mode: Mode;
  prefix: string;
  number: string;
  command: string | null;
  commandPrefix?: ":" | "/" | "?";
  prompt: PromptSpec | null;
  promptId: number;
  promptImage: string | null;
  confirmation: { text: string; context: ActionContext; choicesInText?: boolean } | null;
  notice: { message: string; kind: "error" | "info" } | null;
  field?: "text" | "choice" | null;
  imageModal: ImageModal | null;
};
export type ImageModal = { urls: readonly string[]; index: number };
type ImageReturn = { side: string; position?: SavedPosition; line?: LineInfo };
export type ControllerOptions = {
  positions?: PositionStore;
  keymap?: KeymapPort;
  url?: string;
  entry?: string;
  restoringPosition?: boolean;
  navigate?(url: string, entry?: string, replace?: boolean): void | Promise<void>;
  replaceViewUrl?(url: string, entry?: string): void;
  openTarget?(this: void, target: OpenTarget, context: ActionContext): boolean;
  back?(): boolean;
  switchMainView?(direction: number): boolean;
  prompt?(): PromptSpec | undefined;
  clipboard?: ClipboardPort;
  openMarked?(this: void, context: ActionContext): boolean;
  notify?(message: string, kind: "error" | "info"): void;
};
type ActionInterceptor = {
  views: readonly string[];
  run(context: ActionContext): boolean | Promise<boolean>;
};
type WindowRegistration = { handle: WindowHandle; initialized: boolean };
type PendingJump = { opening: number; jump: Jump; target?: object; interaction: number };

export class BufferController {
  readonly actions = new ActionRegistry();
  readonly commands = new CommandRegistry();
  readonly positions: PositionStore;
  readonly right: RightWindow;
  readonly jumps: JumpHistory;
  readonly options: ControllerOptions;
  rightClosed = false;
  private state: BufferSnapshot;
  private listeners = new Set<() => void>();
  private windows = new Map<string, WindowRegistration>();
  private configured: KeymapEntry[] = [];
  private bindings = defaultKeymap;
  private keymapVersion = 0;
  private keymapWrite = Promise.resolve();
  private confirmed: (() => void | Promise<void>) | undefined;
  private interceptors = new Map<string, Set<ActionInterceptor>>();
  private windowPrompts = new Map<string, () => PromptSpec | undefined>();
  private recordOpeners = new Map<string, RecordOpener>();
  private unfoldedLineSources = new Map<string, () => readonly LineInfo[]>();
  private pending = new Set<string>();
  private status = new Map<string, { text: string; tone?: StatusTone }>();
  private hints = new Map<string, Hint[]>();
  private visualHints = new Map<string, Hint[]>();
  private promptUpdate: ((text: string, cursorToEnd?: boolean) => void) | null = null;
  private promptFocus: ((insert: boolean) => void) | null = null;
  private promptImagesFocus: (() => void) | null = null;
  private promptLabel: (() => void) | null = null;
  private commandRevision = 0;
  private commandRetry: { input: string; run: () => Promise<void> } | null = null;
  private searchSubmit: ((query: string) => void | Promise<void>) | null = null;
  private itemSearch: { side: string; direction: 1 | -1 } | null = null;
  lastSearch: ItemSearch | null = null;
  private origin = "main";
  private promptOrigin = "main";
  private rightUnavailable = false;
  private promptDraft = "";
  private opening = 0;
  private interaction = 0;
  private restoration: PendingJump | null = null;
  private imageReturn: ImageReturn | null = null;
  constructor(options: ControllerOptions = {}) {
    this.options = { ...options };
    this.positions = options.positions ?? new PositionStore();
    this.right = new RightWindow(this.positions.right());
    this.jumps = new JumpHistory(this.positions);
    const active = this.positions.active();
    this.state = {
      version: 0,
      active: active === "right" && !this.right.current ? "main" : active,
      mode: "NORMAL",
      prefix: "",
      number: "",
      command: null,
      prompt: null,
      promptId: 0,
      promptImage: null,
      confirmation: null,
      notice: null,
      imageModal: null,
    };
    const builtins: [string, string, string, () => void][] = [
      ["open", "開く・実行する", "開く・戻る", () => this.open()],
      ["back", "戻る", "開く・戻る", () => this.back()],
      [
        "view.prev",
        "前の表示",
        "開く・戻る",
        () => {
          if (this.state.active === "main" && this.options.switchMainView?.(-1)) return;
          this.previousRight();
        },
      ],
      [
        "jump.back",
        "ジャンプを戻る",
        "開く・戻る",
        () => {
          void this.jumpBack();
        },
      ],
      ["right.close", "右を閉じる", "ウィンドウ", () => this.closeRight()],
      ["cmdline", "コマンド", "そのほか", () => this.openCommand()],
      ["tree.focus", "ツリー", "開く・戻る", () => this.focus("tree")],
      [
        "prompt.open",
        "入力欄を開く",
        "会話",
        () => {
          const line = this.currentLine();
          if (line?.kind === "field") {
            this.window(this.state.active)?.items?.editField();
            return;
          }
          if (line?.editLabel && line.action) return this.run(line.action);
          const prompt = this.windowPrompts.get(this.context().view);
          const spec = prompt ? prompt() : this.options.prompt?.();
          if (spec) this.openPrompt(spec);
        },
      ],
      ["win.left", "左へ", "ウィンドウ", () => this.move(-1)],
      ["win.right", "右へ", "ウィンドウ", () => this.move(1)],
      [
        "win.down",
        "入力欄へ",
        "ウィンドウ",
        () => (this.state.active === "prompt" ? this.enterPromptImages() : this.focus("prompt")),
      ],
      [
        "win.up",
        "会話へ",
        "ウィンドウ",
        () => this.focus(this.state.promptImage === null ? "main" : "prompt"),
      ],
      ["terminal.normal", "Normal モードへ戻る", "そのほか", () => this.update({ mode: "NORMAL" })],
      ["field.increment", "値の欄の数を増やす・次の選択肢", "そのほか", () => this.stepField(1)],
      ["field.decrement", "値の欄の数を減らす・前の選択肢", "そのほか", () => this.stepField(-1)],
    ];
    for (const [name, label, direction] of [
      ["menu.prev", "並びの左のボタンへ", -1],
      ["menu.next", "並びの右のボタンへ", 1],
    ] as const)
      this.actions.register({
        name,
        label,
        group: "そのほか",
        where: "メニューの行",
        lines: ["menu"],
        run: () => this.stepMenu(direction),
      });
    for (const [name, label, group, run] of builtins)
      this.actions.register({
        name,
        label,
        group: group as "開く・戻る" | "ウィンドウ" | "会話" | "そのほか",
        where: name.startsWith("field.") ? "部品のウィンドウの値の欄" : "共通",
        fromPrompt: name.startsWith("win.") || name === "cmdline",
        run,
      });
    const promptActions: [string, string, string, (() => unknown) | undefined][] = [
      ["prompt.submit", "送る", "入力欄 (Normal)", () => this.submitPrompt(this.promptDraft)],
      [
        "prompt.interrupt",
        "すぐ送る",
        "入力欄 (Insert、Normal)",
        () => this.submitPrompt(this.promptDraft, true),
      ],
      [
        "prompt.prev",
        "前の項目を入力欄に出す",
        "入力欄 (Insert、Normal。カーソルが先頭の行にあるとき)",
        () => this.movePrompt("prev"),
      ],
      [
        "prompt.next",
        "次の項目を入力欄に出す",
        "入力欄 (Insert、Normal。カーソルが末尾の行にあるとき)",
        () => this.movePrompt("next"),
      ],
      [
        "prompt.complete",
        "候補を問い合わせて入れる",
        "入力欄 (開いた機能が Tab で問い合わせる候補を渡したとき)",
        undefined,
      ],
      ...(
        [
          ["prompt.completion.next", "次の候補を選ぶ"],
          ["prompt.completion.prev", "前の候補を選ぶ"],
          ["prompt.completion.accept", "選んでいる候補を入れる"],
          ["prompt.completion.close", "補完のウィンドウを閉じる"],
        ] as const
      ).map(([name, label]): [string, string, string, undefined] => [
        name,
        label,
        "入力欄の補完のウィンドウ (候補が 1 件以上並んでいるとき)",
        undefined,
      ]),
    ];
    for (const [name, label, where, run] of promptActions)
      this.actions.register({
        name,
        label,
        group: "会話",
        where,
        run: async () => {
          if (!this.state.prompt || !run) this.notify("入力欄で使うキーです");
          else await run();
        },
      });
    const imageActions: [string, string, () => void][] = [
      ["prompt.image.prev", "左の画像を選ぶ", () => this.selectPromptImage(-1)],
      ["prompt.image.next", "右の画像を選ぶ", () => this.selectPromptImage(1)],
      [
        "prompt.image.delete",
        "選んだ画像を外す",
        () => {
          if (this.state.promptImage !== null)
            this.state.prompt?.removeImage?.(this.state.promptImage);
        },
      ],
      [
        "prompt.image.open",
        "選んだ画像をモーダルに出す",
        () => {
          const images = this.state.prompt?.pastedImages ?? [];
          const index = images.findIndex(({ id }) => id === this.state.promptImage);
          if (index >= 0)
            this.openImageModal(
              images.map(({ url }) => url),
              index,
            );
        },
      ],
      ["prompt.image.leave", "本文の Normal へ戻る", () => this.focus("prompt")],
      ["prompt.image.insert", "本文の Insert へ戻る", () => this.focus("prompt", true)],
    ];
    for (const [name, label, run] of imageActions)
      this.actions.register({
        name,
        label,
        group: "会話",
        where: "入力欄の画像の段",
        fromPrompt: true,
        run: () => {
          if (this.state.promptImage !== null) run();
        },
      });
    const modalActions: [string, string, () => void][] = [
      ["image.next", "次の画像を出す", () => this.stepImage(1)],
      ["image.prev", "前の画像を出す", () => this.stepImage(-1)],
      ["image.close", "画像のモーダルを閉じる", () => this.closeImageModal()],
    ];
    for (const [name, label, run] of modalActions)
      this.actions.register({
        name,
        label,
        group: "会話",
        where: "画像のモーダル",
        fromPrompt: true,
        run: () => {
          if (this.state.imageModal) run();
        },
      });
    this.actions.subscribe(() => {
      this.rebuildKeymap();
      this.update({});
    });
  }
  snapshot = (): BufferSnapshot => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  update(patch: Partial<BufferSnapshot>): void {
    const before = this.state.command === null ? this.state.active : "command";
    const leavesPromptImages =
      patch.active !== undefined && patch.active !== "prompt" && this.state.promptImage !== null;
    this.state = {
      ...this.state,
      ...(leavesPromptImages
        ? { promptImage: null, ...(this.state.mode === "IMAGE" ? { mode: "NORMAL" } : {}) }
        : {}),
      ...patch,
      version: this.state.version + 1,
    };
    const after = this.state.command === null ? this.state.active : "command";
    if (before !== after) this.recordInteraction();
    this.listeners.forEach((listener) => listener());
  }
  recordInteraction = (): void => {
    this.interaction += 1;
  };
  interactionRevision(): number {
    return this.interaction;
  }
  entries(): KeymapEntry[] {
    return this.bindings;
  }
  bindingSnapshot = (): KeymapEntry[] => this.bindings;
  completionAction(keys: string): string | undefined {
    const entry = this.bindings.find(
      (binding) => binding.context === "prompt-completion" && binding.keys === keys,
    );
    return entry?.to && "action" in entry.to ? entry.to.action : undefined;
  }
  matchKeys(
    context: KeymapEntry["context"],
    view: string,
    keys: string,
    prompt = false,
    lineKind?: LineKind,
  ): { matches: KeymapEntry[]; exact: KeymapEntry | undefined } {
    const lines = (entry: KeymapEntry) =>
      entry.to && "action" in entry.to ? this.actions.describe(entry.to.action)?.lines : undefined;
    const matches = this.bindings.filter((entry) => {
      if (entry.context !== context || entry.to === null || !entry.keys.startsWith(keys))
        return false;
      if ("keys" in entry.to) return true;
      const kinds = lines(entry);
      if (kinds && (lineKind === undefined || !kinds.includes(lineKind))) return false;
      return this.canRun(entry.to.action, view, prompt);
    });
    const exact = matches.filter((entry) => entry.keys === keys);
    return { matches, exact: exact.find((entry) => lines(entry)) ?? exact[0] };
  }
  private adoptKeymap(entries: KeymapEntry[]): void {
    if (entries === this.configured) return;
    this.configured = entries;
    this.rebuildKeymap();
    this.update({ prefix: "" });
  }
  private rebuildKeymap(): void {
    this.bindings = resolveKeymap(defaultKeymap, this.configured, (name) =>
      this.actions.describe(name),
    );
  }
  start(): () => void {
    const port = this.options.keymap;
    let active = true;
    let generation = 0;
    const reload = async () => {
      const request = ++generation;
      const version = this.keymapVersion;
      try {
        const config = await port!.load();
        if (active && request === generation && version === this.keymapVersion)
          this.adoptKeymap(config.entries);
      } catch (error) {
        if (active && request === generation && version === this.keymapVersion)
          this.notify(
            error instanceof Error ? error.message : "キーの設定を読み込めませんでした",
            "error",
          );
      }
    };
    const unsubscribe = port?.subscribe(() => {
      void reload();
    });
    if (port) void reload();
    return () => {
      active = false;
      unsubscribe?.();
      this.positions.flush();
    };
  }
  notify = (message: string, kind: "error" | "info" = "info"): void => {
    this.options.notify?.(message, kind);
    this.update({ notice: { message, kind } });
  };
  private window(side: string): WindowHandle | undefined {
    return this.windows.get(side)?.handle;
  }
  registerWindow(side: string, handle: WindowHandle, initialize?: () => void): () => void {
    const registration = { handle, initialized: false };
    this.windows.set(side, registration);
    if (side === "right") this.rightUnavailable = false;
    const stored =
      handle.temporary || handle.restorePosition === false
        ? null
        : this.positions.position(handle.posKey);
    initialize?.();
    if (stored) handle.place(stored);
    registration.initialized = true;
    this.restoreWindow(side);
    if (this.state.active === side) this.focus(side);
    this.update({});
    return () => {
      if (!handle.temporary) {
        this.positions.setPosition(handle.posKey, handle.position());
        this.positions.flush();
      }
      if (this.windows.get(side) === registration) this.windows.delete(side);
    };
  }
  windowChanged(side: string, handle: WindowHandle): void {
    if (this.window(side) === handle) this.restoreWindow(side);
  }
  registerPromptFocus(focus: (insert: boolean) => void): () => void {
    this.promptFocus = focus;
    return () => {
      if (this.promptFocus === focus) this.promptFocus = null;
    };
  }
  registerPromptImagesFocus(focus: () => void): () => void {
    this.promptImagesFocus = focus;
    return () => {
      if (this.promptImagesFocus === focus) this.promptImagesFocus = null;
    };
  }
  focus(side: string, insert = false): void {
    if (side === "prompt") {
      if (!this.state.prompt) return;
      this.leavePromptImages();
      this.promptFocus?.(insert);
    } else {
      const target = this.window(side);
      if (!target) return;
      this.leavePromptImages();
      target.focus();
    }
    this.positions.setActive(side);
    this.update({ active: side });
  }
  private enterPromptImages(): void {
    const images = this.state.prompt?.pastedImages ?? [];
    if (!images.length) return;
    this.update({ promptImage: images[images.length - 1].id, mode: "IMAGE", prefix: "" });
    this.promptImagesFocus?.();
  }
  private leavePromptImages(): void {
    if (this.state.promptImage !== null) this.update({ promptImage: null, mode: "NORMAL" });
  }
  private selectPromptImage(step: number): void {
    const images = this.state.prompt?.pastedImages ?? [];
    const index = images.findIndex(({ id }) => id === this.state.promptImage);
    if (index < 0) return;
    this.update({ promptImage: images[Math.max(0, Math.min(index + step, images.length - 1))].id });
  }
  receivePromptImageKey = (event: KeyboardEvent): void => {
    if (this.state.promptImage === null || this.state.confirmation || event.metaKey) return;
    this.receiveContextKey("prompt-images", event);
  };
  receiveImageModalKey = (event: KeyboardEvent): boolean => {
    if (!this.state.imageModal || event.metaKey) return false;
    this.receiveContextKey("image-modal", event);
    return true;
  };
  private receiveContextKey(context: KeymapEntry["context"], event: KeyboardEvent): void {
    event.preventDefault();
    if (event.isComposing) return;
    const token = eventKey(event);
    if (!token) return;
    const keys = `${this.state.prefix}${token}`;
    const entries = this.bindings.filter(
      (entry) =>
        entry.context === context &&
        entry.to !== null &&
        "action" in entry.to &&
        this.canRun(entry.to.action, "", true),
    );
    const exact = entries.find((entry) => entry.keys === keys);
    if (exact?.to && "action" in exact.to) {
      this.update({ prefix: "" });
      void this.run(exact.to.action);
    } else
      this.update({ prefix: entries.some((entry) => entry.keys.startsWith(keys)) ? keys : "" });
  }
  move(direction: number): void {
    const order = ["tree", "main", "right"].filter((side) => this.windows.has(side));
    const index = Math.max(0, order.indexOf(this.state.active));
    this.focus(order[Math.max(0, Math.min(index + direction, order.length - 1))]);
  }
  windowName(): string {
    return this.state.active === "prompt"
      ? (this.state.prompt?.label ?? "入力欄")
      : (this.window(this.state.active)?.name ?? this.state.active);
  }
  currentLine(side = this.state.active): LineInfo | undefined {
    const window = this.window(side);
    return window?.lines()[window.position().line];
  }
  placeRecord(side: string, seq: number, seqLine: number, column: number): boolean {
    const line = this.openRecordLine(side, seq, seqLine);
    if (line === null) return false;
    this.place(side, line, column);
    return true;
  }
  private openRecordLine(side: string, seq: number, seqLine?: number): number | null {
    const window = this.window(side);
    const target = window && this.recordOpeners.get(window.view)?.(seq, seqLine);
    if (target) window.flush?.();
    return target
      ? findSeqLine(this.windowLines(side), target.seq, target.seqLine)
      : findSeqLine(this.windowLines(side), seq, seqLine);
  }
  windowPosition(side: string): SavedPosition | undefined {
    return this.window(side)?.position();
  }
  currentColumn(side = this.state.active): number {
    return this.window(side)?.position().column ?? 0;
  }
  place(side: string, line: number, column: number): void {
    this.window(side)?.place({ line, column, topLine: line });
  }
  context(side = this.state.active): ActionContext {
    const window = this.window(side);
    const range = window?.selectionLines?.();
    return {
      window: side,
      view: window?.view ?? "",
      line: window?.position().line ?? 0,
      ...(range && window ? { selectedLines: window.lines().slice(range[0], range[1] + 1) } : {}),
    };
  }
  windowLines(side = this.state.active): readonly LineInfo[] {
    return this.window(side)?.lines() ?? [];
  }
  registerWindowPrompt(view: string, prompt: () => PromptSpec | undefined): () => void {
    this.windowPrompts.set(view, prompt);
    return () => {
      if (this.windowPrompts.get(view) === prompt) this.windowPrompts.delete(view);
    };
  }
  registerRecordOpener(view: string, open: RecordOpener): () => void {
    this.recordOpeners.set(view, open);
    return () => {
      if (this.recordOpeners.get(view) === open) this.recordOpeners.delete(view);
    };
  }
  registerUnfoldedLines(view: string, lines: () => readonly LineInfo[]): () => void {
    this.unfoldedLineSources.set(view, lines);
    return () => {
      if (this.unfoldedLineSources.get(view) === lines) this.unfoldedLineSources.delete(view);
    };
  }
  unfoldedLines(view: string): readonly LineInfo[] {
    return this.unfoldedLineSources.get(view)?.() ?? [];
  }
  registerActionInterceptor(name: string, interceptor: ActionInterceptor): () => void {
    const entries = this.interceptors.get(name) ?? new Set<ActionInterceptor>();
    entries.add(interceptor);
    this.interceptors.set(name, entries);
    this.update({});
    return () => {
      entries.delete(interceptor);
      if (!entries.size) this.interceptors.delete(name);
      this.update({});
    };
  }
  canRun(name: string, view: string, prompt = false): boolean {
    const action = this.actions.get(name);
    return (
      (!prompt &&
        [...(this.interceptors.get(name) ?? [])].some((entry) => entry.views.includes(view))) ||
      (action !== undefined &&
        (!prompt || action.fromPrompt === true || name === "cmdline") &&
        (!action.views || action.views.includes(view)))
    );
  }
  async run(name: string, context = this.context()): Promise<void> {
    const action = this.actions.get(name);
    const fromPrompt = this.state.active === "prompt";
    if (!this.canRun(name, context.view, fromPrompt)) return;
    const interceptors = this.interceptors.get(name);
    await this.perform(async () => {
      if (!fromPrompt && interceptors)
        for (const interceptor of interceptors)
          if (interceptor.views.includes(context.view) && (await interceptor.run(context))) return;
      if (!action || (action.views && !action.views.includes(context.view))) return;
      if (action.confirm) this.confirm(action.confirm, context, () => action.run(context));
      else await action.run(context);
    });
  }
  private async perform(run: () => void | Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.notify(error instanceof Error ? error.message : "操作に失敗しました", "error");
    }
  }
  confirm(
    text: string,
    context: ActionContext,
    run: () => void | Promise<void>,
    choicesInText?: boolean,
  ): () => void {
    const confirmation = { text, context, choicesInText };
    this.origin = context.window;
    this.confirmed = run;
    this.update({ confirmation });
    return () => {
      if (this.state.confirmation === confirmation) this.dismissConfirmation();
    };
  }
  private dismissConfirmation(): void {
    if (!this.state.confirmation) return;
    this.confirmed = undefined;
    this.update({ confirmation: null });
  }
  answer(
    event: Pick<KeyboardEvent, "key" | "isComposing" | "ctrlKey" | "altKey" | "metaKey">,
  ): boolean {
    const confirmation = this.state.confirmation;
    const run = this.confirmed;
    if (!confirmation || !run) return false;
    if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) return true;
    this.dismissConfirmation();
    this.restoreInputFocus(confirmation.context.window);
    if (
      event.key === "y" &&
      !event.isComposing &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      this.pending.add(confirmation.context.window);
      this.update({});
      void this.perform(run).finally(() => {
        this.pending.delete(confirmation.context.window);
        this.update({});
      });
    } else this.notify("やめました");
    return true;
  }
  open(options: { keepCursor?: boolean } = {}): void {
    const side = this.state.active;
    const handle = this.window(side);
    if (!handle || this.pending.has(side)) return;
    const lines = handle.lines();
    const number = this.state.number;
    this.update({ number: "" });
    const chosen = number
      ? menuAt(lines, Number(number))
      : { line: lines[handle.position().line], index: handle.position().line };
    if (number && !chosen) {
      this.notify(`${number} 番の操作は、この画面にありません`);
      return;
    }
    if (!chosen?.line) return;
    if (!number && chosen.line.kind === "field") {
      handle.items?.openField();
      return;
    }
    const source = this.context(side);
    if (!number && this.options.openMarked?.(source)) return;
    if (number && !options.keepCursor)
      handle.place({ line: chosen.index, column: 0, topLine: chosen.index });
    const { line } = chosen;
    if (line.open) {
      this.pending.add(side);
      this.update({});
      void Promise.resolve()
        .then(line.open)
        .catch((error: unknown) => {
          this.notify(error instanceof Error ? error.message : "開けませんでした", "error");
        })
        .finally(() => {
          this.pending.delete(side);
          this.update({});
        });
    } else if (line.action) {
      const context = this.context(side);
      if (number)
        context.selectedLines = source.selectedLines ?? lines.slice(source.line, source.line + 1);
      if (this.actions.get(line.action)?.confirm) {
        void this.run(line.action, context);
        return;
      }
      this.pending.add(side);
      this.update({});
      void this.run(line.action, context).finally(() => {
        this.pending.delete(side);
        this.update({});
      });
    } else if (line.target) {
      if (this.options.openTarget?.(line.target, this.context(side))) return;
      this.pushJump(side, handle.position().line);
      void this.navigate(line.target.url);
    }
  }
  private stepMenu(direction: 1 | -1): void {
    const handle = this.window(this.state.active);
    if (!handle) return;
    const line = handle.position().line;
    const next = stepMenu(handle.lines(), line, direction);
    if (next !== line) handle.moveCursor?.(next);
  }
  private stepField(delta: number): void {
    const count = Number(this.state.number) || 1;
    if (this.state.number) this.update({ number: "" });
    this.window(this.state.active)?.items?.stepField(delta * count);
  }
  receiveItemKey(event: KeyboardEvent, side: string, view: string, target: ItemKeyTarget): void {
    const consume = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    if (this.answer(event)) {
      consume();
      return;
    }
    if (event.isComposing || event.defaultPrevented) return;
    const token = eventKey(event);
    if (!token) return;
    const { prefix, number } = this.state;
    if (!prefix && /^\d$/.test(token) && (number !== "" || token !== "0")) {
      consume();
      this.update({ number: number + token });
      return;
    }
    const full = `${prefix}${token}`;
    const visual = target.visual();
    const inVisual = visual
      ? this.matchKeys("visual", view, full)
      : { matches: [], exact: undefined };
    const inNormal = this.matchKeys(
      "normal",
      view,
      full,
      false,
      visual ? undefined : this.currentLine(side)?.kind,
    );
    const exact = inVisual.exact ?? inNormal.exact;
    if (token === "<Esc>" && !exact) {
      consume();
      this.update({ prefix: "", number: "", notice: null });
      target.escape();
      return;
    }
    if (exact?.to) {
      consume();
      this.update({ prefix: "" });
      if ("keys" in exact.to) {
        this.feedItemKeys(parseKeys(exact.to.keys) ?? [], target);
        return;
      }
      const action = exact.to.action;
      if (action === "open") {
        this.open({ keepCursor: visual });
        if (visual) target.exitVisual();
        return;
      }
      if (visual && !(inVisual.exact && this.actions.describe(action)?.range)) target.exitVisual();
      if (!action.startsWith("field.")) this.update({ number: "" });
      void this.run(action, { ...this.context(side), view });
      if (visual && token === "<CR>") target.exitVisual();
      return;
    }
    if (
      inVisual.matches.length + inNormal.matches.length > 0 ||
      full === "<Space>" ||
      full === "<C-w>"
    ) {
      consume();
      this.update({ prefix: full });
      return;
    }
    this.update({ prefix: "" });
    if (prefix.startsWith("<Space>") || prefix.startsWith("<C-w>")) {
      consume();
      return;
    }
    if (this.feedItemKeys([...(prefix ? (parseKeys(prefix) ?? []) : []), token], target)) consume();
  }
  private feedItemKeys(keys: string[], target: ItemKeyTarget): boolean {
    let handled = false;
    for (const key of keys) {
      const count = this.state.number ? Number(this.state.number) : undefined;
      if (target.builtin(key, count)) handled = true;
    }
    return handled;
  }
  openItemSearch(side: string, direction: 1 | -1): void {
    this.openCommand();
    this.itemSearch = { side, direction };
    this.update({ commandPrefix: direction === 1 ? "/" : "?" });
  }
  commandInput(value: string): void {
    const search = this.itemSearch;
    if (search) this.window(search.side)?.items?.search(value, search.direction, true);
  }
  busy(side: string): boolean {
    return this.pending.has(side);
  }
  numberHint(): Hint[] {
    const chosen = menuAt(this.window(this.state.active)?.lines() ?? [], Number(this.state.number));
    return [
      [
        `${this.state.number} Enter`,
        chosen
          ? `「${chosen.line.cols?.[1] ?? chosen.line.text.split(/ {2,}/)[0]}」を実行する`
          : "操作を実行する",
      ],
      ["Esc", "やめる"],
    ];
  }
  setHints(view: string, hints: Hint[]): void {
    this.hints.set(view, hints);
    this.update({});
  }
  setVisualHints(view: string, hints: Hint[]): () => void {
    this.visualHints.set(view, hints);
    this.update({});
    return () => {
      if (this.visualHints.get(view) === hints) this.visualHints.delete(view);
      this.update({});
    };
  }
  currentHints({ belowModal = false } = {}): Hint[] {
    if (this.state.confirmation)
      return [
        ["y", "実行する"],
        ["n", "やめる"],
      ];
    if (this.state.imageModal && !belowModal) return this.imageModalHints(this.state.imageModal);
    if (this.state.mode === "TERMINAL") return [["terminal.normal", "Normal へ"]];
    if (this.state.prompt && this.state.active === "prompt" && this.state.promptImage !== null)
      return promptImageHints;
    if (this.state.prompt && this.state.active === "prompt")
      return this.state.mode === "INSERT" || this.state.mode === "REPLACE"
        ? []
        : [["win.up", "主のウィンドウへ移る (入力欄は開いたまま)"]];
    if (this.state.field === "text")
      return [
        ["Enter", "保存"],
        ["Esc", "やめる"],
      ];
    if (this.state.field === "choice")
      return [
        ["Enter", "選ぶ"],
        ["番号 Enter", "選ぶ"],
        ["Esc", "閉じる"],
      ];
    const active = this.window(this.state.active);
    if (this.state.mode === "VISUAL LINE" && active?.items)
      return [
        ["y", "コピー"],
        ["Esc", "やめる"],
        ...this.bindings.flatMap((entry): Hint[] => {
          const action =
            entry.context === "visual" && entry.to && "action" in entry.to
              ? this.actions.describe(entry.to.action)
              : undefined;
          return action?.range && this.canRun(action.name, active.view)
            ? [[action.name, action.label]]
            : [];
        }),
      ];
    if (this.state.mode.startsWith("VISUAL"))
      return (
        this.visualHints.get(active?.view ?? "") ?? [
          ["stock.question", "選んだ箇所に質問"],
          ["stock.instruct", "選んだ箇所に指示"],
          ["y", "コピー"],
          ["Esc", "やめる"],
        ]
      );
    if (this.state.number) return this.numberHint();
    const handle = this.window(this.state.active);
    const lines = handle?.lines() ?? [];
    const line = lines[handle?.position().line ?? 0];
    if (line?.kind === "menu") {
      const run = menuRun(lines, handle?.position().line ?? 0)!;
      const choose = run.end - run.start > 1 ? this.menuStepHint() : [];
      return line.action?.startsWith("conversation.choice.")
        ? [
            ["open", "この選択肢を選ぶ (もう一度で外す)"],
            ...choose,
            ["番号 Enter", "番号で選ぶ"],
            ["prompt.open", "入力"],
          ]
        : [["open", "実行する"], ...choose];
    }
    const menus = lines.some((line) => line.kind === "menu");
    if (line?.kind === "field") {
      const own = this.fieldHints(line);
      return menus ? [...own, ["番号 Enter", "操作を実行"]] : own;
    }
    const hints: Hint[] = line?.editLabel
      ? [
          ["open", `${line.editLabel}を書く`],
          ["back", "戻る"],
        ]
      : (this.hints.get(handle?.view ?? "") ?? []);
    return menus ? [...hints, ["番号 Enter", "操作を実行"]] : hints;
  }
  private menuStepHint(): Hint[] {
    const prev = this.firstKeys("menu.prev");
    const next = this.firstKeys("menu.next");
    return prev && next ? [[`${displayKeys(prev)} / ${displayKeys(next)}`, "ボタンを選ぶ"]] : [];
  }
  private firstKeys(name: string): string | undefined {
    return this.bindings.find(
      (entry) =>
        entry.context === "normal" && entry.to && "action" in entry.to && entry.to.action === name,
    )?.keys;
  }
  private imageModalHints(modal: ImageModal): Hint[] {
    const close = this.bindings.some(
      (entry) =>
        entry.context === "image-modal" &&
        entry.keys === "<Esc>" &&
        entry.to !== null &&
        "action" in entry.to &&
        entry.to.action === "image.close",
    )
      ? "Esc"
      : "image.close";
    const step: Hint[] = [
      ["image.next", "次の画像"],
      ["image.prev", "前の画像"],
    ];
    return [...(modal.urls.length > 1 ? step : []), [close, "閉じる"]];
  }
  openImageModal(urls: readonly string[], index: number): void {
    if (this.state.confirmation) return;
    const side = this.state.active;
    const handle = side === "prompt" ? undefined : this.window(side);
    const position = handle?.position();
    this.imageReturn = {
      side,
      ...(position ? { position, line: handle!.lines()[position.line] } : {}),
    };
    this.update({ imageModal: { urls: [...urls], index } });
  }
  private stepImage(step: number): void {
    const modal = this.state.imageModal;
    if (!modal) return;
    const index = Math.max(0, Math.min(modal.index + step, modal.urls.length - 1));
    if (index !== modal.index) this.update({ imageModal: { ...modal, index } });
  }
  closeImageModal(): void {
    if (!this.state.imageModal) return;
    const back = this.imageReturn;
    this.imageReturn = null;
    this.update({ imageModal: null });
    if (back?.side === "prompt") {
      if (!this.state.prompt) this.focusMain();
      else if (this.state.promptImage !== null) this.promptImagesFocus?.();
      return;
    }
    const handle = back && this.window(back.side);
    if (!back?.position || !handle) return;
    this.focus(back.side);
    const { line, column, topLine } = back.position;
    const same = (info: LineInfo | undefined) =>
      info !== undefined &&
      info.id === back.line?.id &&
      info.seq === back.line?.seq &&
      info.seqLine === back.line?.seqLine &&
      info.text === back.line?.text;
    const lines = handle.lines();
    const found = same(lines[line]) ? line : lines.findIndex(same);
    handle.place(
      found < 0 ? back.position : { line: found, column, topLine: topLine + found - line },
    );
  }
  private fieldHints(line: LineInfo): Hint[] {
    const field = line.field;
    if (!field?.editable) return [];
    if (field.type === "toggle") return [["open", "切り替える"]];
    if (field.type === "choice" || field.type === "multi") return [["open", "選ぶ"]];
    if (field.type === "text") return [["open", "書く"]];
    const up = this.firstKeys("field.increment");
    const down = this.firstKeys("field.decrement");
    return up && down
      ? [
          ["open", "書く"],
          [`${displayKeys(up)} / ${displayKeys(down)}`, "増やす / 減らす"],
        ]
      : [["open", "書く"]];
  }
  registerStatusItem(name: string, text: string, tone?: StatusTone): () => void {
    this.status.set(name, { text, ...(tone ? { tone } : {}) });
    this.update({});
    return () => {
      this.status.delete(name);
      this.update({});
    };
  }
  statusItems(): string[] {
    return [...new Set([...this.status.values()].map((item) => item.text))];
  }
  statusTone(text: string): StatusTone | undefined {
    return [...this.status.values()].find((item) => item.text === text)?.tone;
  }
  openSearch(submit: (query: string) => void | Promise<void>): void {
    this.openCommand();
    this.searchSubmit = submit;
    this.update({ commandPrefix: "/" });
  }
  openCommand(initial = ""): void {
    this.commandRevision++;
    this.commandRetry = null;
    this.searchSubmit = null;
    this.itemSearch = null;
    this.origin = this.state.active;
    this.update({ command: initial, mode: "COMMAND", prefix: "", commandPrefix: ":" });
  }
  closeCommand(): void {
    this.commandRevision++;
    this.commandRetry = null;
    this.searchSubmit = null;
    const item = this.itemSearch;
    this.itemSearch = null;
    if (item) this.window(item.side)?.items?.endSearch();
    this.update({ command: null, mode: "NORMAL" });
    this.restoreInputFocus(this.origin);
  }
  async command(input: string): Promise<void> {
    const item = this.itemSearch;
    if (item) {
      this.itemSearch = null;
      this.closeCommand();
      const target = this.window(item.side)?.items;
      if (input === "") target?.endSearch();
      else {
        this.lastSearch = { query: input, direction: item.direction };
        target?.search(input, item.direction, false);
      }
      return;
    }
    const search = this.searchSubmit;
    if (search) {
      this.closeCommand();
      try {
        await search(input);
      } catch (error) {
        this.notify(error instanceof Error ? error.message : "検索できませんでした", "error");
      }
      return;
    }
    const retry = this.commandRetry?.input === input ? this.commandRetry.run : null;
    this.positions.addCommand(input);
    this.closeCommand();
    const revision = this.commandRevision;
    const right = this.right.openingRevision();
    const promptId = this.state.promptId;
    try {
      if (retry) {
        await retry();
        return;
      }
      await executeCommand(input, {
        actions: this.actions,
        commands: this.commands,
        notify: this.notify,
        quit: () => (this.right.current ? this.closeRight() : this.back()),
        jump: (line) => this.window(this.state.active)?.place({ line, column: 0, topLine: line }),
        save: (entry) => this.proposeKeymap(entry, this.context(this.origin)),
      });
    } catch (error) {
      if (error instanceof CommandRetry) {
        if (
          this.commandRevision !== revision ||
          this.right.openingRevision() !== right ||
          this.state.promptId !== promptId
        )
          return;
        this.openCommand(input);
        this.commandRetry = { input, run: error.run };
      }
      this.notify(error instanceof Error ? error.message : "コマンドの実行に失敗しました", "error");
    }
  }
  private proposeKeymap(
    entry: KeymapEntry,
    context: ActionContext,
    accepted: KeymapEntry[] = [],
  ): Promise<void> {
    return this.enqueueKeymapWrite(async () => {
      const port = this.options.keymap;
      if (!port) throw new Error("キーの設定はまだ保存できません");
      for (;;) {
        const latest = port.replace ? await port.loadLatest?.() : undefined;
        const current =
          latest?.entries ?? (port.replace ? (await port.load()).entries : this.configured);
        this.adoptKeymap(current);
        const change = proposeKeymapChange(this.bindings, entry, this.actions);
        if (
          change.confirmation &&
          change.conflicts.some((item) => !includesConflict(accepted, item))
        ) {
          this.confirm(
            change.confirmation,
            context,
            () => this.proposeKeymap(entry, context, change.conflicts),
            true,
          );
          return;
        }
        const entries = [...current, ...change.additions];
        if (port.replace) {
          const saved =
            latest?.revision === undefined
              ? await port.replace(entries)
              : await port.replace(entries, latest.revision);
          if (saved === null) continue;
          this.adoptKeymap(saved.entries);
        } else {
          for (const addition of change.additions) await port.save(addition);
          this.adoptKeymap(entries);
        }
        this.keymapVersion++;
        this.notify("キーの割り当てを保存しました");
        return;
      }
    });
  }
  resetKeymap(): Promise<void> {
    return this.enqueueKeymapWrite(async () => {
      const port = this.options.keymap;
      if (!port?.replace) throw new Error("キーの割り当てを既定に戻せませんでした");
      const saved = await port.replace([]);
      if (!saved) throw new Error("キーの割り当てを既定に戻せませんでした");
      this.keymapVersion++;
      this.adoptKeymap(saved.entries);
      this.notify("キーの割り当てを既定に戻しました");
    });
  }
  private enqueueKeymapWrite(save: () => Promise<void>): Promise<void> {
    const write = this.keymapWrite.then(save);
    this.keymapWrite = write.catch(() => {});
    return write;
  }
  registerPromptUpdate(update: (text: string, cursorToEnd?: boolean) => void): () => void {
    this.promptUpdate = update;
    return () => {
      if (this.promptUpdate === update) this.promptUpdate = null;
    };
  }
  replacePromptText(text: string): void {
    this.promptDraft = text;
    this.promptUpdate?.(text);
  }
  showPromptItem(patch: Partial<PromptSpec>, text: string): void {
    if (!this.state.prompt) return;
    if (this.state.promptImage !== null) this.focus("prompt");
    this.update({ prompt: { ...this.state.prompt, ...patch } });
    this.promptDraft = text;
    this.promptUpdate?.(text, true);
  }
  registerPromptLabel(changed: () => void): () => void {
    this.promptLabel = changed;
    return () => {
      if (this.promptLabel === changed) this.promptLabel = null;
    };
  }
  patchPrompt(patch: Partial<PromptSpec>): void {
    const prompt = this.state.prompt;
    if (!prompt) return;
    if (patch.label !== undefined && patch.label !== prompt.label) this.promptLabel?.();
    const selected = this.state.promptImage;
    const images = patch.pastedImages;
    if (selected === null || !images || images.some(({ id }) => id === selected)) {
      this.update({ prompt: { ...prompt, ...patch } });
      return;
    }
    const index = prompt.pastedImages?.findIndex(({ id }) => id === selected) ?? 0;
    const next = images[Math.min(Math.max(index, 0), images.length - 1)];
    this.update({ prompt: { ...prompt, ...patch }, promptImage: next?.id ?? null });
    if (!next) this.focus("prompt");
  }
  promptText(): string {
    return this.promptDraft;
  }
  setPromptDraft(text: string): void {
    this.promptDraft = text;
  }
  openPrompt(spec: PromptSpec): void {
    const origin = this.state.active === "prompt" ? this.promptOrigin : this.state.active;
    this.closePrompt();
    this.promptOrigin = origin;
    this.promptDraft = spec.initialText ?? "";
    this.update({
      prompt: spec,
      promptId: this.state.promptId + 1,
      promptImage: null,
      mode: "INSERT",
      active: "prompt",
    });
    for (const { handle } of this.windows.values()) handle.scrollCursor();
  }
  holdScroll(sides: readonly string[]): () => void {
    const restores = [...this.windows]
      .filter(([side]) => sides.includes(windowId(side)))
      .flatMap(([, { handle }]) => (handle.holdScroll ? [handle.holdScroll()] : []));
    return () => {
      for (const restore of restores) restore();
    };
  }
  closePrompt(text = this.promptDraft): void {
    const spec = this.state.prompt;
    if (!spec) return;
    this.update({ prompt: null, promptImage: null, mode: "NORMAL" });
    spec.close(text);
    this.restoreInputFocus(this.promptOrigin);
  }
  async submitPrompt(text: string, interrupt = false): Promise<boolean> {
    const spec = this.state.prompt;
    const promptId = this.state.promptId;
    if (!spec) return false;
    if (!spec.allowEmpty && text.trim() === "") {
      this.notify("内容が空です。書いてから送ってください", "error");
      return false;
    }
    try {
      const close =
        interrupt && spec.interrupt ? await spec.interrupt(text) : await spec.submit(text);
      if (
        close === false ||
        !this.state.prompt ||
        this.state.promptId !== promptId ||
        this.promptDraft !== text
      )
        return true;
      this.update({ prompt: null, promptImage: null, mode: "NORMAL" });
      this.restoreInputFocus(this.promptOrigin);
      return true;
    } catch (error) {
      this.notify(error instanceof Error ? error.message : "送れませんでした", "error");
      return false;
    }
  }
  async movePrompt(direction: "prev" | "next", text = this.promptDraft): Promise<void> {
    try {
      await this.state.prompt?.[direction]?.(text);
    } catch (error) {
      this.notify(error instanceof Error ? error.message : "移れませんでした", "error");
    }
  }
  openRight(view: RightView): void {
    this.cancelWindowRestoration("right");
    this.rightClosed = false;
    this.right.open(view);
    this.positions.setRight(this.right.state());
    this.update({ active: "right" });
    this.focus("right");
  }
  closeRight(): void {
    const origin = this.right.current?.origin;
    this.cancelWindowRestoration("right");
    this.rightClosed = true;
    this.right.close();
    this.positions.setRight(this.right.state());
    this.update({});
    if (origin && origin !== "main" && this.state.command === null && this.window(origin))
      this.focus(origin);
    else this.focusMain();
  }
  focusMainFromRight(): void {
    this.rightUnavailable = true;
    this.cancelWindowRestoration("right");
    if (this.state.active === "right") this.focusMain();
  }
  private restoreInputFocus(origin: string): void {
    if (origin !== "right" || !this.rightUnavailable) {
      this.focus(origin);
      return;
    }
    const active = this.state.active;
    if (active !== "right" && this.window(active)) this.focus(active);
    else this.focusMain();
  }
  private focusMain(): void {
    if (this.state.command === null && this.window("main")) this.focus("main");
    else {
      this.positions.setActive("main");
      this.update({ active: "main" });
    }
  }
  private previousRight(): void {
    if (this.state.active !== "right") return;
    this.cancelWindowRestoration("right");
    this.right.back();
    this.positions.setRight(this.right.state());
    this.update({});
    if (!this.right.current) {
      this.rightClosed = true;
      this.update({});
      this.focusMain();
    }
  }
  private back(): void {
    if (this.state.active === "right") {
      this.previousRight();
      return;
    }
    if (!this.options.back?.()) this.notify("これより前の画面はありません");
  }
  screenOpening(): number {
    return this.opening;
  }
  changeScreen(
    url: string,
    entry?: string,
    restoringPosition = false,
    jump: Jump | null = null,
  ): void {
    if (url !== this.options.url || entry !== this.options.entry) {
      this.commandRevision++;
      this.commandRetry = null;
      this.closePrompt();
      this.dismissConfirmation();
      if (this.state.imageModal) {
        this.imageReturn = null;
        this.update({ imageModal: null });
      }
    }
    this.opening += 1;
    this.options.url = url;
    this.options.entry = entry;
    this.options.restoringPosition = restoringPosition;
    this.restoration = jump ? this.pendingJump(jump) : null;
  }
  navigate(url: string, entry?: string, restoringPosition = false): void | Promise<void> {
    this.changeScreen(url, entry, restoringPosition);
    return entry === undefined ? this.options.navigate?.(url) : this.options.navigate?.(url, entry);
  }
  replace(url: string, entry?: string): void | Promise<void> {
    this.changeScreen(url, entry);
    return this.options.navigate?.(url, entry, true);
  }
  replaceViewUrl(url: string): void {
    if (this.options.url === url) return;
    this.options.url = url;
    this.options.replaceViewUrl?.(url, this.options.entry);
  }
  pushJump(side: string, line: number, record?: { seq: number }): void {
    const handle = this.window(side);
    if (handle?.temporary) return;
    const info: Pick<LineInfo, "id" | "seq" | "seqLine"> | undefined =
      record ?? handle?.lines()[line];
    this.jumps.push({
      url: this.options.url ?? "/",
      ...(this.options.entry === undefined ? {} : { entry: this.options.entry }),
      window: side,
      line,
      ...(handle?.historyKey === undefined ? {} : { windowKey: handle.historyKey }),
      ...(info?.id ? { id: info.id } : {}),
      ...(info?.seq === undefined ? {} : { seq: info.seq }),
      ...(info?.seqLine === undefined ? {} : { seqLine: info.seqLine }),
    });
  }
  private pendingJump(jump: Jump): PendingJump {
    const handle = jump.window === "main" ? undefined : this.window(jump.window);
    return {
      opening: this.opening,
      jump,
      target: handle?.identity ?? handle,
      interaction: this.interaction,
    };
  }
  private cancelWindowRestoration(side: string): void {
    if (this.restoration?.jump.window === side) this.restoration = null;
  }
  private restoreWindow(side: string): void {
    const pending = this.restoration;
    const registration = this.windows.get(side);
    if (!pending || !registration) return;
    const { handle, initialized } = registration;
    const { jump, opening, target } = pending;
    if (
      opening !== this.opening ||
      !initialized ||
      handle.temporary ||
      handle.ready?.() === false ||
      (handle.opening !== undefined && handle.opening !== opening) ||
      jump.window !== side ||
      (jump.windowKey !== undefined && jump.windowKey !== handle.historyKey) ||
      (target !== undefined
        ? target !== (handle.identity ?? handle)
        : jump.url !== handle.url || jump.entry !== handle.entry)
    )
      return;
    this.restoration = null;
    const byId = jump.id ? handle.lines().findIndex((line) => line.id === jump.id) : -1;
    const bySeq =
      byId >= 0 || jump.seq === undefined
        ? null
        : side === "main"
          ? this.openRecordLine(side, jump.seq, jump.seqLine)
          : findSeqLine(handle.lines(), jump.seq, jump.seqLine);
    const line = byId >= 0 ? byId : (bySeq ?? jump.line);
    if (pending.interaction === this.interaction) this.focus(side);
    handle.place({ line, column: 0, topLine: line });
  }
  async jumpBack(): Promise<void> {
    let opening = this.opening;
    let pending: PendingJump | null = null;
    await this.jumps.back(
      this.options.url ?? "/",
      {
        open: (url, jump) => {
          this.changeScreen(url, jump.entry, true, jump);
          opening = this.opening;
          pending = this.restoration;
          return jump.entry === undefined
            ? this.options.navigate?.(url)
            : this.options.navigate?.(url, jump.entry);
        },
        place: (jump) => {
          if (this.opening !== opening || (pending !== null && this.restoration !== pending))
            return;
          if (pending === null) this.restoration = this.pendingJump(jump);
          this.restoreWindow(jump.window);
        },
      },
      this.options.entry,
    );
  }
}
const promptImageHints: Hint[] = [
  ["h l", "選ぶ"],
  ["prompt.image.delete", "外す"],
  ["prompt.image.open", "開く"],
  ["win.up", "本文へ"],
];
export const BufferControllerContext = createContext<BufferController | null>(null);
export const ScreenOpeningContext = createContext<number | undefined>(undefined);
