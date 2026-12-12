import { describeDynamicAction } from "../lib/keymap-actions";
import {
  changedTarget,
  planChange,
  type KeymapChange,
  type KeymapPlan,
} from "../components/settings/keymap-fields";
import type { ChangeDesc } from "@codemirror/state";
import { createContext, type ReactNode } from "react";
import {
  ActionRegistry,
  type ActionContext,
  type KeymapConfig,
  type KeymapEntry,
  type SelectedQuote,
  type KeymapPort,
} from "./keymap/registry";
import { defaultLeader, normalizeKeys } from "../../shared/settings/key-notation";
import { defaultKeymap } from "./keymap/defaults";
import { resolveKeymap } from "./keymap/resolve";
import { CommandRegistry, CommandRetry, executeCommand } from "./commands";
import { PositionStore, type Jump, type SavedPosition } from "./position-store";
import { RightWindow, type RightView } from "./right-window";
import { JumpHistory } from "./jump-history";
import { imageRun, type LineInfo, type LineKind, type OpenTarget } from "./line";
import { menuAt, stepMenu } from "./menu";
import { findSeqLine } from "./seq-index";
import type { ClipboardPort } from "./clipboard";
import type { CompletionSpec } from "./completion-window";
import { eventKey, parseKeys } from "./keymap/notation";
import type { ImeEngine } from "../ime/engine";
import { clearsMessage, type MessageOwner } from "../shell/messages";
import type { LocalNotification } from "../lib/notifications";

type KeymapSaveResult =
  | Exclude<KeymapPlan, { kind: "save" | "confirm" }>
  | (Extract<KeymapPlan, { kind: "confirm" }> & { base: KeymapConfig })
  | { kind: "saved" }
  | { kind: "cancel" }
  | { kind: "stale"; message: string };

export const NOTIFICATIONS_SIDE = "notifications";
export function windowId(side: string): string {
  return side === "list" || side === "table" ? "main" : side;
}

export type PastedImage = { id: string; url: string };
export type PromptSpec = {
  label: string;
  registration?: (editor: ReactNode) => ReactNode;
  focusEditorOnOpen?: () => boolean;
  tab?(backwards: boolean): void;
  target: string;
  verb: string;
  initialText?: string;
  allowEmpty?: boolean;
  scope?: string;
  draftBinding?: { kind: "message" } | { kind: "queue"; itemId: string };
  completion?: CompletionSpec;
  singleLine?: boolean;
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
export type PlaceOptions = { select?: boolean; returnToId?: string; restore?: boolean };
export type WindowHandle = {
  focus(): void;
  cancelVimSearch?(): void;
  lines(): LineInfo[];
  markdownImages?(): { urls: string[]; index: number } | null;
  markdownDiagrams?(): { urls: string[]; index: number } | null;
  position(): SavedPosition;
  selectionLines?(): [number, number] | undefined;
  selectedQuote?(): SelectedQuote | undefined;
  place(position: SavedPosition, options?: PlaceOptions): void;
  toggleFold?(): boolean;
  markLines?(line: number): number[];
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
  contains?(target: EventTarget | null): boolean;
  scrollCursor(): void;
  holdScroll?(): () => void;
  flush?(): void;
  items?: ItemKeyTarget;
};
export type ItemKeyTarget = {
  acceptsKey?(this: void, token: string): boolean;
  clearPending?(): void;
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
  prefixChoices: readonly KeymapEntry[];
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
  modal: FeatureModal | null;
  modalInsert: boolean;
  ime: "off" | "on" | "ascii";
  treeOpen: boolean;
  workspaceMenu?: boolean;
  workspaceMode?: "NORMAL" | "INSERT";
};
export type ImageModal = { urls: readonly string[]; index: number; kind?: "diagram" };
export type FeatureModal = {
  content: ReactNode;
  receiveKey(this: void, event: KeyboardEvent): void;
};
export type ReturnPoint = { side: string; position?: SavedPosition; line?: LineInfo };
export type FieldDraft = {
  name: string;
  text: string;
  start: number;
  end: number;
  background?: boolean;
};
export type ControllerOptions = {
  resumeField?: FieldDraft & { interaction: number };
  workspace?: { name: string; picker: ReactNode; register: () => void };
  positions?: PositionStore;
  rightViews?: ReadonlySet<string>;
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
  notifyScoped?(message: string, kind: "error" | "info", owner: MessageOwner): void;
  ime?: ImeEngine;
  notifyTab?(local: LocalNotification, content: TabNotification): void;
  now?(): number;
};
export type HeldKey = Pick<KeyboardEventInit, "key" | "code" | "ctrlKey" | "shiftKey" | "altKey">;
export type KeyHold = { end(deliver: boolean): void; take(): HeldKey[]; waiting(): boolean };
type KeyOrigin = { point: ReturnPoint; ready: () => void };
export type KeyDelivery = {
  deliver(key: HeldKey): void;
  focusInField(): boolean;
  afterRender(run: () => void): void;
};
type KeyFocus = "nowhere" | "rebuilt-without-lines" | "elsewhere";
function holdsKey(switching: boolean, held: boolean, focus: KeyFocus): boolean {
  return held || (switching && focus !== "elsewhere");
}
const HOLD_LIMIT_MS = 1000;
const DIAGRAM_STEP = 64;
const TYPING_MODES: readonly Mode[] = ["INSERT", "COMMAND", "TERMINAL"];
const hasLines = (handle: WindowHandle) => handle.ready?.() !== false;
const heldKey = (event: KeyboardEvent): HeldKey => ({
  key: event.key,
  code: event.code,
  ctrlKey: event.ctrlKey,
  shiftKey: event.shiftKey,
  altKey: event.altKey,
});
const passesThrough = (event: KeyboardEvent) =>
  event.metaKey || event.isComposing || ["Shift", "Control", "Alt"].includes(event.key);
export type TabNotification = {
  title: string;
  body: string;
  level: "info" | "error";
  url: string | null;
};
type ActionInterceptor = {
  menuTarget?: string;
  views: readonly string[];
  run(context: ActionContext): boolean | Promise<boolean>;
};
type WindowRegistration = { handle: WindowHandle; initialized: boolean };
type PendingJump = { opening: number; jump: Jump; target?: object; interaction: number };
type Switching = { started: number; windows: ReadonlyMap<string, WindowRegistration> };
type KeyWait = { delivered: number };

const composing = "入力欄の日本語入力 (読みの入力中、変換中)";
const converting = "入力欄の日本語入力 (変換中)";
const imeActions: [string, string, string][] = [
  ["prompt.ime.toggle", "日本語入力のオンとオフを切り替える", "入力欄 (Insert)"],
  ["prompt.ime.ascii", "ASCII モードに入る・出る", "入力欄の日本語入力 (日本語入力がオン)"],
  ["prompt.ime.convert", "変換を始める。変換中は次の候補を選ぶ", composing],
  ["prompt.ime.commit", "確定する", composing],
  ["prompt.ime.cancel", "変換中は読みに戻す。読みの入力中は未確定の文字を捨てる", composing],
  ...(
    [
      ["prompt.ime.next", "次の候補を選ぶ"],
      ["prompt.ime.prev", "前の候補を選ぶ"],
    ] as const
  ).map(([name, label]): [string, string, string] => [
    name,
    label,
    "入力欄の日本語入力 (変換中、自動の候補が出ている読みの入力中)",
  ]),
  [
    "prompt.ime.completion.cancel",
    "未確定の文字を捨て、Insert モードに残る",
    "入力欄の日本語入力 (自動の候補を選んでいる読みの入力中)",
  ],
  ["prompt.ime.segment.next", "注目する文節を右へ移す", converting],
  ["prompt.ime.segment.prev", "注目する文節を左へ移す", converting],
  ["prompt.ime.expand", "注目する文節を伸ばす", converting],
  ["prompt.ime.shrink", "注目する文節を縮める", converting],
  ["prompt.ime.katakana", "カタカナで確定する", composing],
  ["prompt.ime.alphabet", "打ったローマ字を英字のまま確定する", composing],
  ["prompt.ime.backspace", "読みの末尾を 1 文字消す", composing],
  ["prompt.ime.clear", "未確定の文字をすべて捨てる", composing],
];

export class BufferController {
  readonly actions = new ActionRegistry(describeDynamicAction);
  readonly commands = new CommandRegistry();
  readonly positions: PositionStore;
  readonly right: RightWindow;
  readonly jumps: JumpHistory;
  readonly options: ControllerOptions;
  rightClosed = false;
  private state: BufferSnapshot;
  private listeners = new Set<() => void>();
  private windows = new Map<string, WindowRegistration>();
  private configured: KeymapConfig = { version: 1, entries: [] };
  private bindings = resolveKeymap(defaultKeymap, []);
  private visualActions = this.visualActionNames();
  private visualActionNames() {
    return new Set(
      [...defaultKeymap, ...this.configured.entries].flatMap(({ context, to }) =>
        context === "visual" && to && "action" in to ? [to.action] : [],
      ),
    );
  }
  private inputWindow?: WindowHandle;
  private inputResets = new Set<() => void>();
  onInputReset(listener: () => void): () => void {
    this.inputResets.add(listener);
    return () => {
      this.inputResets.delete(listener);
    };
  }
  private resetInput(): void {
    this.numberedLines = undefined;
    this.state = { ...this.state, prefix: "", prefixChoices: [], number: "" };
    this.windows.forEach(({ handle }) => handle.items?.clearPending?.());
    this.inputResets.forEach((reset) => reset());
  }
  private keymapListeners = new Set<() => void>();
  onKeymapChange(listener: () => void): () => void {
    this.keymapListeners.add(listener);
    return () => {
      this.keymapListeners.delete(listener);
    };
  }
  get leader(): string {
    return normalizeKeys(this.configured.leader ?? defaultLeader);
  }
  private keymapVersion = 0;
  private keymapLoaded = false;
  private keymapWrite = Promise.resolve();
  private waitingCommands = new Set<(before: KeymapConfig, after: KeymapConfig) => void>();
  private confirmed: (() => void | Promise<void>) | undefined;
  private interceptors = new Map<string, Set<ActionInterceptor>>();
  private windowPrompts = new Map<string, () => PromptSpec | undefined>();
  private recordOpeners = new Map<string, RecordOpener>();
  private unfoldedLineSources = new Map<string, () => readonly LineInfo[]>();
  private pending = new Map<string, number>();
  private promptUpdate: ((text: string, cursorToEnd?: boolean) => void) | null = null;
  private promptFocus: ((insert: boolean) => void) | null = null;
  private promptImagesFocus: (() => void) | null = null;
  private promptLabel: (() => void) | null = null;
  private promptFlush: (() => void) | null = null;
  private commandRevision = 0;
  private keymapInputRevision = 0;
  private keymapConfirmation?: () => void;
  private commandRetry: { input: string; run: () => Promise<void> } | null = null;
  private itemSearch: { side: string; direction: 1 | -1; owner?: ItemKeyTarget } | null = null;
  lastSearch: ItemSearch | null = null;
  private origin = "main";
  private promptOrigin = "main";
  private rightUnavailable = false;
  private promptDraft = "";
  private opening = 0;
  private readonly leaving = new Set<() => void>();
  private interaction = 0;
  private restoration: PendingJump | null = null;
  private imageReturn: ReturnPoint | null = null;
  private diagramScroller: HTMLElement | null = null;
  private modalReturn: ReturnPoint | null = null;
  private treeResize: ((change: () => void) => void) | null = null;
  private switching: Switching | null = null;
  private held: HeldKey[] = [];
  private heldOrigin: KeyOrigin | null = null;
  private deliveringKeys = false;
  private waiting: KeyWait | null = null;
  private readonly keyHolds = new Set<{ escape?: () => void }>();
  private operations: Promise<void>[] = [];
  private keyDelivery: KeyDelivery | null = null;
  constructor(options: ControllerOptions = {}) {
    this.options = { ...options };
    this.positions = options.positions ?? new PositionStore();
    this.right = new RightWindow(this.positions.right(), options.rightViews);
    this.jumps = new JumpHistory(this.positions);
    const active = this.positions.active();
    const treeOpen = this.positions.treeOpen();
    this.state = {
      version: 0,
      active:
        (active === "right" && !this.right.current) ||
        active === NOTIFICATIONS_SIDE ||
        (active === "tree" && !treeOpen)
          ? "main"
          : active,
      mode: "NORMAL",
      prefix: "",
      prefixChoices: [],
      number: "",
      command: null,
      prompt: null,
      promptId: 0,
      promptImage: null,
      confirmation: null,
      notice: null,
      imageModal: null,
      modal: null,
      modalInsert: false,
      ime: "off",
      treeOpen,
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
          if (this.state.active === "right") this.previousRight();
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
      ["tree.toggle", "ツリーを開く・閉じる", "ウィンドウ", () => this.toggleTree()],
      ["cmdline", "コマンド", "そのほか", () => this.openCommand()],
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
    for (const [name, label, direction] of [
      ["image.row.prev", "画像の並びの左の画像を選ぶ", -1],
      ["image.row.next", "画像の並びの右の画像を選ぶ", 1],
    ] as const)
      this.actions.register({
        name,
        label,
        group: "会話",
        where: "画像の行",
        lines: ["image"],
        run: () => this.stepImageRow(direction),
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
      [
        "prompt.submit",
        "送る",
        "入力欄 (Normal。開いた機能が改行を入れない欄にしたときは Insert も)",
        () => this.submitPrompt(this.promptDraft),
      ],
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
      ...imeActions.map(([name, label, where]): [string, string, string, undefined] => [
        name,
        label,
        where,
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
          if (!this.state.prompt || !run) this.notify("入力欄で使うキーです", "error");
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
      ["image.next", "次の画像か図を出す", () => this.stepImage(1)],
      ["image.prev", "前の画像か図を出す", () => this.stepImage(-1)],
      ["image.down", "スクロールできる図を下へ動かす", () => this.scrollDiagram(0, DIAGRAM_STEP)],
      ["image.up", "スクロールできる図を上へ動かす", () => this.scrollDiagram(0, -DIAGRAM_STEP)],
      ["image.left", "スクロールできる図を左へ動かす", () => this.scrollDiagram(-DIAGRAM_STEP, 0)],
      ["image.right", "スクロールできる図を右へ動かす", () => this.scrollDiagram(DIAGRAM_STEP, 0)],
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
    const previous = this.state;
    const before = previous.command === null ? previous.active : "command";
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
    if (!previous.number && this.state.number)
      this.numberedLines = this.busy(after) ? [] : this.window(after)?.lines();
    if (!this.state.number) this.numberedLines = undefined;
    if (before !== after) this.recordInteraction();
    const handle = this.windowCanTakeFocus() ? this.window(after) : undefined;
    const prior = this.inputWindow;
    if (handle || before !== after) this.inputWindow = handle;
    const replaced =
      handle &&
      prior &&
      ((handle.identity ?? handle) !== (prior.identity ?? prior) || handle.view !== prior.view);
    if (
      before !== after ||
      (previous.field ?? null) !== (this.state.field ?? null) ||
      previous.promptImage !== this.state.promptImage ||
      previous.imageModal !== this.state.imageModal ||
      previous.modal !== this.state.modal ||
      (previous.active === "prompt" && previous.prompt !== null && !this.state.prompt)
    ) {
      this.changeKeymapInput();
      this.resetInput();
    } else if (replaced || previous.confirmation !== this.state.confirmation) {
      if (replaced && !this.keymapConfirmation) this.changeKeymapInput();
      this.resetInput();
    } else if (previous.mode !== this.state.mode || previous.promptId !== this.state.promptId) {
      this.changeKeymapInput();
    }
    this.listeners.forEach((listener) => listener());
    this.queueDelivery();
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
  get savedEntries(): readonly KeymapEntry[] {
    return this.configured.entries;
  }
  bindingSnapshot = (): KeymapEntry[] => this.bindings;
  completionAction(keys: string): string | undefined {
    return this.contextAction("prompt-completion", keys);
  }
  imeAction(keys: string): string | undefined {
    return this.contextAction("prompt-ime", keys);
  }
  contextAction(context: KeymapEntry["context"], keys: string): string | undefined {
    const entry = this.bindings.find(
      (binding) => binding.context === context && binding.keys === keys,
    );
    return entry?.to && "action" in entry.to ? entry.to.action : undefined;
  }
  private menuTarget(name: string, view: string): string | undefined {
    const interceptor = [...(this.interceptors.get(name) ?? [])].find((item) =>
      item.views.includes(view),
    );
    if (interceptor) return interceptor.menuTarget;
    const action = this.actions.get(name);
    if (!action?.views || action.views.includes(view)) return action?.menuTarget;
  }
  private numberedLines?: LineInfo[];
  private prefixTargets = new Set<string>();
  private prefixView = "";
  private currentMenu(line: LineInfo | undefined, view: string): boolean {
    const target = line?.menuTarget;
    if (target && (!line.action || target !== this.menuTarget(line.action, view))) return false;
    return (
      !this.numberedLines ||
      menuAt(this.numberedLines, Number(this.state.number))?.line.menuTarget === target
    );
  }
  private bindingTarget(view: string, entry: KeymapEntry): string | undefined {
    const { to } = entry;
    let target: string | undefined;
    if (to && "action" in to) {
      if (to.action === "open") {
        if (this.busy(this.state.active)) return;
        const handle = this.window(this.state.active);
        const line =
          handle && this.state.number
            ? menuAt(handle.lines(), Number(this.state.number))?.line
            : this.currentLine();
        if (!this.currentMenu(line, view)) return;
        target = line?.menuTarget;
      } else {
        target = this.menuTarget(to.action, view);
        if (
          target &&
          (this.busy(this.state.active) ||
            !this.windowLines().some((line) => line.menuTarget === target))
        )
          return;
      }
    }
    return JSON.stringify([view, entry.context, entry.keys, to, target]);
  }
  private matchesTarget(view: string, item: KeymapEntry): boolean {
    const target = this.bindingTarget(view, item);
    return target !== undefined && (!this.state.prefix || this.prefixTargets.has(target));
  }
  prefixChoices(): KeymapEntry[] {
    return this.state.prefixChoices.filter((item) => {
      const { context, to } = item;
      return (
        (context === "normal" || context === "visual") &&
        to &&
        ("keys" in to || this.canRun(to.action, this.prefixView)) &&
        this.matchesTarget(this.prefixView, item)
      );
    });
  }
  waitForKey(view: string, prefix: string, prefixChoices: KeymapEntry[]): void {
    this.prefixView = view;
    this.prefixTargets = new Set(
      prefixChoices.flatMap((item) => this.bindingTarget(view, item) ?? []),
    );
    this.update({ prefix, prefixChoices });
  }
  matchInputKeys(
    context: KeymapEntry["context"],
    view: string,
    keys: string,
    prompt = false,
    lineKind?: LineKind,
  ) {
    const current = this.matchKeys(context, view, keys, prompt, lineKind);
    const matches = current.matches.filter((item) => this.matchesTarget(view, item));
    const stale =
      !matches.length &&
      (current.matches.length > 0 ||
        (!!this.state.prefix &&
          this.state.prefixChoices.some(
            (item) => item.context === context && item.keys.startsWith(keys),
          )));
    return { matches, exact: this.preferredBinding(matches, keys), stale };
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
    return { matches, exact: this.preferredBinding(matches, keys) };
  }
  preferredBinding(matches: readonly KeymapEntry[], keys: string): KeymapEntry | undefined {
    const visual = matches.some(
      (entry) => entry.context === "visual" && entry.keys.startsWith(keys),
    );
    const exact = matches.filter(
      (entry) => entry.keys === keys && (!visual || entry.context === "visual"),
    );
    return (
      exact.find(({ to }) => to && "action" in to && this.actions.describe(to.action)?.lines) ??
      exact[0]
    );
  }
  private adoptKeymap(config: KeymapConfig): void {
    this.keymapLoaded = true;
    const { entries, leader = defaultLeader } = config;
    const previous = this.configured;
    this.configured = { version: 1, leader, entries };
    if (
      leader === (previous.leader ?? defaultLeader) &&
      JSON.stringify(entries) === JSON.stringify(previous.entries)
    )
      return;
    this.resetInput();
    this.rebuildKeymap();
    this.keymapListeners.forEach((listener) => listener());
    this.update({});
  }
  private rebuildKeymap(): void {
    this.visualActions = this.visualActionNames();
    this.bindings = this.resolveConfigured(this.configured.entries, "skip").filter(
      (entry) =>
        !["terminal", "image-modal", "prompt-images"].includes(entry.context) ||
        !parseKeys(entry.keys)?.some((token) => /^<(?:[CA]-)*M-/.test(token)),
    );
    for (const entry of defaultKeymap) {
      if (
        entry.keys === "<Esc>" &&
        (entry.context === "image-modal" || entry.context === "prompt-images") &&
        !this.contextAction(entry.context, entry.keys)
      )
        this.bindings.push(entry);
    }
  }
  private resolveConfigured(
    configured: KeymapEntry[],
    unknownActions: "append" | "skip",
  ): KeymapEntry[] {
    return resolveKeymap(
      defaultKeymap,
      configured,
      (name) => this.actions.describe(name),
      unknownActions,
      this.leader,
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
          this.adoptKeymap(config);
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
  notify = (message: string, kind: "error" | "info" = "info", owner?: MessageOwner): void => {
    if (owner && this.options.notifyScoped) this.options.notifyScoped(message, kind, owner);
    else this.options.notify?.(message, kind);
    this.update({ notice: { message, kind } });
  };
  private undoSequence = 0;
  private undoClaim = 0;
  reserveUndo(): number {
    return ++this.undoSequence;
  }
  claimUndo(order = this.reserveUndo()): number {
    this.undoClaim = Math.max(this.undoClaim, order);
    return order;
  }
  latestUndo(claim: number): boolean {
    return claim === this.undoClaim;
  }
  dismissNotice(message: string): void {
    if (this.state.notice?.message === message) this.update({ notice: null });
  }
  clearMessage(event: Pick<KeyboardEvent, "key" | "isComposing">): void {
    if (this.state.notice && !this.state.imageModal && !this.state.modal && clearsMessage(event))
      this.update({ notice: null });
  }
  private window(side: string): WindowHandle | undefined {
    return this.windows.get(side)?.handle;
  }
  private windowCanTakeFocus(): boolean {
    const { active, command, modal, imageModal } = this.state;
    return (
      !this.state.workspaceMenu &&
      !this.state.workspaceMode &&
      active !== "prompt" &&
      command === null &&
      !modal &&
      !imageModal
    );
  }
  restoreWindowFocus(): void {
    if (this.windowCanTakeFocus()) this.focus(this.state.active);
  }
  flushSettings(): void {
    const main = this.window("main");
    if (main?.view === "settings") main.flush?.();
  }
  resumableField(): FieldDraft | undefined {
    const draft = this.options.resumeField;
    if (!draft) return;
    if (
      draft.interaction === this.interaction &&
      this.state.active === "main" &&
      this.windowCanTakeFocus()
    )
      return draft;
    return { ...draft, background: true };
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
    if (stored) handle.place(stored, { restore: true });
    registration.initialized = true;
    this.restoreWindow(side);
    if (this.state.active === side && this.windowCanTakeFocus()) this.focus(side);
    this.update({});
    return () => {
      if (!handle.temporary) {
        this.positions.setPosition(handle.posKey, handle.position());
        this.positions.flush();
      }
      if (this.windows.get(side) === registration) this.windows.delete(side);
    };
  }
  discardStaleKeys(side: string): void {
    this.update({ prefix: "", number: "" });
    this.window(side)?.flush?.();
  }
  windowChanged(side: string, handle: WindowHandle): void {
    if (this.window(side) !== handle) return;
    this.restoreWindow(side);
    this.queueDelivery();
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
  cancelVimSearch(view: string): void {
    const active = this.window(this.state.active);
    if (active?.view === view) active.cancelVimSearch?.();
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
  receiveModalKey = (event: KeyboardEvent): boolean => {
    const { modal, notice } = this.state;
    if (!modal || event.metaKey) return false;
    modal.receiveKey(event);
    const closed = this.state.modal !== modal;
    const replaced = this.state.notice !== notice;
    if (notice && !closed && !replaced && clearsMessage(event)) this.update({ notice: null });
    return true;
  };
  bindingKey(event: KeyboardEvent): string | null {
    const token = eventKey(event);
    if (token === "" && this.state.prefix) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.resetInput();
      this.update({});
    }
    return token || null;
  }
  private receiveContextKey(context: KeymapEntry["context"], event: KeyboardEvent): void {
    event.preventDefault();
    if (event.isComposing) return;
    const token = this.bindingKey(event);
    if (!token) return;
    const keys = token === "<Esc>" ? token : `${this.state.prefix}${token}`;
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
      return;
    }
    const choices = entries.filter((entry) => entry.keys.startsWith(keys));
    this.update({ prefix: choices.length ? keys : "", prefixChoices: choices });
  }
  move(direction: number): void {
    const order = ["tree", "main", "right"].filter((side) => this.windows.has(side));
    const index = Math.max(0, order.indexOf(this.state.active));
    this.focus(order[Math.max(0, Math.min(index + direction, order.length - 1))]);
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
    const selectedLines =
      range && window ? window.lines().slice(range[0], range[1] + 1) : undefined;
    const quote = window?.selectedQuote?.();
    return {
      window: side,
      view: window?.view ?? "",
      line: window?.position().line ?? 0,
      ...(quote === undefined ? {} : { quote }),
      ...(range && selectedLines
        ? {
            selectedLines,
            ...(window?.items
              ? {
                  selection: {
                    mode: "line" as const,
                    ranges: selectedLines.map((line, index) => ({
                      line: range[0] + index,
                      from: 0,
                      to: line.text.length,
                    })),
                  },
                }
              : {}),
          }
        : {}),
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
  run(name: string, context = this.context()): Promise<void> {
    const invoke = () => this.runAction(name, context);
    return this.track(
      this.menuTarget(name, context.view) === undefined
        ? invoke()
        : this.runMenu(context.window, invoke),
    );
  }
  runMenu(side: string, run: () => Promise<void>): Promise<void> {
    return this.busy(side) ? Promise.resolve() : this.withPending(side, run);
  }
  private async withPending(side: string, run: () => Promise<void>): Promise<void> {
    this.pending.set(side, (this.pending.get(side) ?? 0) + 1);
    this.update({});
    try {
      await run();
    } finally {
      const remaining = this.pending.get(side)! - 1;
      if (remaining) this.pending.set(side, remaining);
      else this.pending.delete(side);
      this.update({});
    }
  }
  private track(operation: Promise<void>): Promise<void> {
    if (this.deliveringKeys) this.operations.push(operation);
    return operation;
  }
  private async runAction(name: string, context: ActionContext): Promise<void> {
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
    if (
      this.state.workspaceMenu ||
      this.state.workspaceMode ||
      (this.state.active === "prompt" && this.state.prompt?.registration)
    )
      return () => {};
    this.changeKeymapInput();
    const confirmation = { text, context, choicesInText };
    this.origin = context.window;
    this.confirmed = run;
    this.update({ confirmation });
    return () => {
      if (this.state.confirmation === confirmation) this.dismissConfirmation();
    };
  }
  dismissConfirmation(): void {
    if (!this.state.confirmation) return;
    this.confirmed = undefined;
    this.keymapConfirmation = undefined;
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
      void this.withPending(confirmation.context.window, () => this.perform(run));
    }
    return true;
  }
  focusFromPointer(side: string): void {
    this.resetInput();
    this.focus(side);
  }
  openFromPointer(side: string, line: number): void {
    const handle = this.window(side);
    if (!handle || this.busy(side) || this.state.confirmation) return;
    this.focusFromPointer(side);
    if (handle.position().line !== line) handle.moveCursor?.(line);
    this.open();
  }
  open(options: { keepCursor?: boolean } = {}): void {
    const side = this.state.active;
    const handle = this.window(side);
    if (!handle || this.busy(side)) return;
    const lines = handle.lines();
    const number = this.state.number;
    const chosen = number
      ? menuAt(lines, Number(number))
      : { line: lines[handle.position().line], index: handle.position().line };
    const current = this.currentMenu(chosen?.line, handle.view);
    this.update({ number: "" });
    if (!current) return;
    if (number && !chosen) {
      this.notify(`${number} 番の操作は、この画面にありません`, "error");
      return;
    }
    if (!chosen?.line) return;
    if (!number && chosen.line.kind === "field") {
      handle.items?.openField();
      return;
    }
    const source = this.context(side);
    if (
      !number &&
      this.options.openMarked?.({ ...source, markLines: handle.markLines?.(source.line) })
    )
      return;
    if (!number && handle.toggleFold?.()) return;
    if (number && !options.keepCursor)
      handle.place({ line: chosen.index, column: 0, topLine: chosen.index });
    const { line } = chosen;
    if (line.open) {
      const open = line.open;
      void this.track(
        this.runMenu(side, () =>
          Promise.resolve()
            .then(open)
            .catch((error: unknown) => {
              this.notify(error instanceof Error ? error.message : "開けませんでした", "error");
            }),
        ),
      );
    } else if (line.action) {
      const name = line.action;
      const context = this.context(side);
      if (number)
        context.selectedLines = source.selectedLines ?? lines.slice(source.line, source.line + 1);
      if (this.actions.get(name)?.confirm) void this.run(name, context);
      else void this.track(this.runMenu(side, () => this.runAction(name, context)));
    } else if (line.target) {
      if (this.options.openTarget?.(line.target, this.context(side))) return;
      this.pushJump(side, handle.position().line);
      void this.navigate(line.target.url);
    } else if (!number && line.kind !== "menu") {
      const images = handle.markdownImages?.();
      if (images) {
        this.openImageModal(images.urls, images.index);
        return;
      }
      const diagrams = handle.markdownDiagrams?.();
      if (diagrams) this.openImageModal(diagrams.urls, diagrams.index, "diagram");
    }
  }
  private stepMenu(direction: 1 | -1): void {
    const handle = this.window(this.state.active);
    if (!handle) return;
    const line = handle.position().line;
    const next = stepMenu(handle.lines(), line, direction);
    if (next !== line) handle.moveCursor?.(next);
  }
  private stepImageRow(direction: 1 | -1): void {
    const handle = this.window(this.state.active);
    if (!handle) return;
    const line = handle.position().line;
    const run = imageRun(handle.lines(), line);
    if (!run) return;
    const next = Math.max(run.start, Math.min(run.end - 1, line + direction));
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
    const token = this.bindingKey(event);
    if (!token) return;
    const { prefix, number } = this.state;
    if (!prefix && /^\d$/.test(token) && (number !== "" || token !== "0")) {
      consume();
      this.update({ number: number + token });
      return;
    }
    const full = `${prefix}${token}`;
    const visual = target.visual();
    const inVisual: ReturnType<typeof this.matchInputKeys> = visual
      ? this.matchInputKeys("visual", view, full)
      : { matches: [], exact: undefined, stale: false };
    const inNormal = this.matchInputKeys(
      "normal",
      view,
      full,
      false,
      visual ? undefined : this.currentLine(side)?.kind,
    );
    const normal = inNormal.matches.filter(({ to, keys }) => {
      if (target.acceptsKey && !parseKeys(keys)?.every(target.acceptsKey)) return false;
      if (!visual || !to || !("action" in to)) return true;
      if (this.visualActions.has(to.action)) return false;
      if (to.action !== "open" || number) return true;
      const line = this.currentLine(side);
      return !line?.action || !!line.open || !this.visualActions.has(line.action);
    });
    const exact = this.preferredBinding([...inVisual.matches, ...normal], full);
    if (token === "<Esc>" && (prefix || !exact)) {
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
      const ranged = visual && inVisual.exact !== undefined && this.actions.describe(action)?.range;
      const selected = { ...this.context(side), view };
      const quoting = action === "stock.question" || action === "stock.instruct";
      const count = this.state.number ? { count: Number(this.state.number) } : {};
      if (visual && (!ranged || quoting)) target.exitVisual();
      if (!action.startsWith("field.")) this.update({ number: "" });
      void this.run(
        action,
        ranged || quoting ? selected : { ...this.context(side), view, ...count },
      );
      if (visual && action === "github-import.selected") target.exitVisual();
      return;
    }
    if (inVisual.matches.length + normal.length > 0 || full === this.leader || full === "<C-w>") {
      consume();
      this.waitForKey(view, full, [
        ...new Set(
          this.bindings.flatMap((entry) => {
            if (
              normal.includes(entry) &&
              !inVisual.matches.some((other) => other.keys.startsWith(entry.keys))
            )
              return [entry];
            const selected = inVisual.matches.find(
              (other) =>
                other.keys === entry.keys &&
                other.to &&
                "action" in other.to &&
                entry.to &&
                "action" in entry.to &&
                entry.to.action === other.to.action,
            );
            if (selected) return [selected];
            return inVisual.matches.includes(entry) ? [entry] : [];
          }),
        ),
      ]);
      return;
    }
    if (inNormal.stale || inVisual.stale) {
      consume();
      this.discardStaleKeys(side);
      return;
    }
    this.update({ prefix: "" });
    if (
      prefix.startsWith(this.leader) ||
      prefix.startsWith(defaultLeader) ||
      prefix.startsWith("<C-w>")
    ) {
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
    this.itemSearch = { side, direction, owner: this.window(side)?.items };
    this.update({ commandPrefix: direction === 1 ? "/" : "?" });
  }
  private currentItemSearch() {
    const search = this.itemSearch;
    return search?.owner && search.owner === this.window(search.side)?.items ? search : null;
  }
  searchingItems(side: string): boolean {
    return this.currentItemSearch()?.side === side;
  }
  commandInput(value: string): void {
    const search = this.currentItemSearch();
    search?.owner?.search(value, search.direction, true);
  }
  busy(side: string): boolean {
    return this.pending.has(side);
  }
  returnPoint(): ReturnPoint {
    const side = this.state.active;
    const handle = side === "prompt" ? undefined : this.window(side);
    const position = handle?.position();
    return { side, ...(position ? { position, line: handle!.lines()[position.line] } : {}) };
  }
  openImageModal(
    urls: readonly string[],
    index: number,
    kind: "image" | "diagram" = "image",
  ): void {
    if (this.state.confirmation || this.state.modal) return;
    this.imageReturn = this.returnPoint();
    this.update({
      imageModal: { urls: [...urls], index, ...(kind === "diagram" ? { kind } : {}) },
    });
  }
  setDiagramScroller(element: HTMLElement | null): void {
    this.diagramScroller = element;
  }
  private scrollDiagram(left: number, top: number): void {
    if (!this.diagramScroller) return;
    this.diagramScroller.scrollLeft += left;
    this.diagramScroller.scrollTop += top;
  }
  openModal(modal: FeatureModal, back = this.returnPoint()): boolean {
    if (this.state.confirmation || this.state.imageModal || this.state.modal) return false;
    this.modalReturn = back;
    this.update({ modal, modalInsert: false });
    return true;
  }
  setModalInsert(modal: FeatureModal, insert: boolean): void {
    if (this.state.modal === modal && this.state.modalInsert !== insert)
      this.update({ modalInsert: insert });
  }
  closeModal(modal: FeatureModal, restore = true): void {
    if (this.state.modal !== modal) return;
    const back = this.modalReturn;
    this.modalReturn = null;
    this.update({ modal: null, modalInsert: false });
    if (restore) this.returnTo(back);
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
    this.returnTo(back);
  }
  private returnTo(back: ReturnPoint | null): void {
    if (back?.side === "prompt") {
      if (!this.state.prompt) this.focusMain();
      else if (this.state.promptImage !== null) this.promptImagesFocus?.();
      return;
    }
    if (back && this.closedTree(back.side)) {
      this.focusMain();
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
      { returnToId: back.position.id },
    );
  }
  openCommand(initial = ""): void {
    this.commandRevision++;
    this.commandRetry = null;
    this.itemSearch = null;
    this.origin = this.state.active;
    this.update({ command: initial, mode: "COMMAND", prefix: "", commandPrefix: ":" });
  }
  closeCommand(): void {
    this.commandRevision++;
    this.commandRetry = null;
    const item = this.currentItemSearch();
    this.itemSearch = null;
    item?.owner?.endSearch();
    this.update({ command: null, mode: "NORMAL" });
    this.restoreInputFocus(this.origin);
  }
  async command(input: string): Promise<void> {
    if (this.itemSearch) {
      const item = this.currentItemSearch();
      this.itemSearch = null;
      this.closeCommand();
      if (!item) return;
      if (input === "") item.owner?.endSearch();
      else {
        this.lastSearch = { query: input, direction: item.direction };
        item.owner?.search(input, item.direction, false);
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
        jump: (line) =>
          this.window(this.state.active)?.place(
            { line, column: 0, topLine: line },
            { select: true },
          ),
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
  changeKeymapInput(): void {
    this.keymapInputRevision++;
    this.keymapConfirmation?.();
  }
  private keymapOrigin() {
    const opening = this.screenOpening();
    const input = this.keymapInputRevision;
    return () =>
      this.screenOpening() === opening &&
      this.keymapInputRevision === input &&
      this.state.command === null;
  }
  private async proposeKeymap(
    entry: KeymapEntry,
    context: ActionContext,
    base = this.keymapLoaded ? this.configured : undefined,
    approved: string[] = [],
  ): Promise<void> {
    const active = this.keymapOrigin();
    const result = await this.saveKeymap({ kind: "command", entry }, base, approved, active);
    if (!active()) return;
    if (result.kind === "confirm") {
      this.keymapConfirmation = this.confirm(
        result.message + " (y: 新しい割り当て / n: 今のまま)",
        context,
        () => this.proposeKeymap(entry, context, result.base, result.approved),
        true,
      );
    } else if (result.kind === "saved") this.notify("キーの割り当てを保存しました");
    else if (result.kind !== "cancel") this.notify(result.message, "error");
  }
  confirmKeymapReset(context: ActionContext): void {
    const base = this.configured;
    const plan = planChange(base, { kind: "reset" }, this.actions);
    if (plan.kind !== "confirm") return;
    this.keymapConfirmation = this.confirm(
      "キーの割り当てを既定に戻しますか?",
      context,
      async () => {
        const active = this.keymapOrigin();
        const result = await this.saveKeymap({ kind: "reset" }, base, plan.approved, active);
        if (!active()) return;
        if (result.kind === "stale") this.confirmKeymapReset(context);
        if (result.kind === "error") this.notify(result.message, "error");
      },
    );
  }
  saveKeymap(
    change: KeymapChange,
    initial?: KeymapConfig,
    approved: string[] = [],
    active: () => boolean = () => true,
    onSending?: (sending: boolean) => void,
  ): Promise<KeymapSaveResult> {
    const followLocalWrite = (before: KeymapConfig, after: KeymapConfig) => {
      if (initial && !changedTarget(initial, before, change, this.actions)) initial = after;
    };
    if (change.kind === "command" && !approved.length) this.waitingCommands.add(followLocalWrite);
    const save = async (): Promise<KeymapSaveResult> => {
      this.waitingCommands.delete(followLocalWrite);
      const port = this.options.keymap;
      if (!port) throw new Error("キーの設定はまだ保存できません");
      if (port.replace && port.loadLatest) this.keymapVersion++;
      const base = initial ?? (await port.load());
      for (;;) {
        const latest = port.replace ? await port.loadLatest?.() : undefined;
        const current =
          latest ?? (port.replace ? await port.load() : this.keymapLoaded ? this.configured : base);
        this.adoptKeymap(current);
        if (!active()) return { kind: "cancel" };
        if (changedTarget(base, current, change, this.actions)) {
          return {
            kind: "stale",
            message: "別の端末で変更されました。最新の値でやり直してください",
          };
        }
        const plan = planChange(current, change, this.actions, approved);
        if (plan.kind === "error") return plan;
        if (plan.kind === "confirm") return { ...plan, base };
        if (plan.config === current) return { kind: "saved" };
        const { entries, leader } = plan.config;
        onSending?.(true);
        if (port.replace) {
          const saved =
            current.leader === undefined &&
            leader === defaultLeader &&
            latest?.revision === undefined
              ? await port.replace(entries)
              : await port.replace(entries, latest?.revision, leader);
          if (saved === null) {
            onSending?.(false);
            continue;
          }
          this.adoptKeymap(saved);
        } else {
          for (const addition of entries.slice(current.entries.length)) await port.save(addition);
          this.adoptKeymap(plan.config);
        }
        this.waitingCommands.forEach((follow) => follow(current, this.configured));
        this.keymapVersion++;
        return { kind: "saved" };
      }
    };
    const result = this.keymapWrite.then(save);
    this.keymapWrite = result.then(
      () => {},
      () => {},
    );
    return result;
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
  flushPrompt(): void {
    this.promptFlush?.();
  }
  registerPromptFlush(flush: () => void): () => void {
    this.promptFlush = flush;
    return () => {
      if (this.promptFlush === flush) this.promptFlush = null;
    };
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
    if (this.state.prompt?.registration) this.update({});
  }
  openPrompt(spec: PromptSpec): void {
    if (spec.registration) this.dismissConfirmation();
    this.promptFlush?.();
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
  closePrompt(given?: string): void {
    const spec = this.state.prompt;
    if (!spec) return;
    const before = this.promptDraft;
    this.flushPrompt();
    const text = given === undefined || this.promptDraft !== before ? this.promptDraft : given;
    this.update({ prompt: null, promptImage: null, mode: "NORMAL", workspaceMode: undefined });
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
      if (close === false || !this.state.prompt || this.state.promptId !== promptId) return true;
      this.flushPrompt();
      if (this.promptDraft !== text) return true;
      this.update({ prompt: null, promptImage: null, mode: "NORMAL", workspaceMode: undefined });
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
  openRight(view: RightView, { focus = true }: { focus?: boolean } = {}): void {
    if (focus) this.changeKeymapInput();
    this.cancelWindowRestoration("right");
    this.rightClosed = false;
    this.right.open(view);
    this.positions.setRight(this.right.state());
    this.update(focus ? { active: "right" } : {});
    if (focus) this.focus("right");
  }
  registerTreeResize(resize: (change: () => void) => void): () => void {
    this.treeResize = resize;
    return () => {
      if (this.treeResize === resize) this.treeResize = null;
    };
  }
  toggleTree(): void {
    const open = !this.state.treeOpen;
    const change = () => {
      this.positions.setTreeOpen(open);
      this.update({ treeOpen: open });
    };
    if (this.treeResize) this.treeResize(change);
    else change();
    if (this.state.active === "tree") this.focusMain();
  }
  private closedTree(side: string): boolean {
    return side === "tree" && !this.state.treeOpen;
  }
  closeRight(): void {
    this.cancelWindowRestoration("right");
    this.rightClosed = true;
    this.right.close();
    this.positions.setRight(this.right.state());
    this.update({});
    this.focusMain();
  }
  focusMainFromRight(): void {
    this.rightUnavailable = true;
    this.cancelWindowRestoration("right");
    if (this.state.active !== "right") return;
    this.positions.setActive("main");
    this.update({ active: "main" });
    this.restoreWindowFocus();
  }
  private restoreInputFocus(origin: string): void {
    if (this.closedTree(origin) || (origin === "right" && this.rightClosed)) {
      this.focusMain();
      return;
    }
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
  previousRight(): void {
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
  onLeave(listener: () => void): () => void {
    this.leaving.add(listener);
    return () => {
      this.leaving.delete(listener);
    };
  }
  beginNavigation(): void {
    if (this.heldOrigin) this.discardHeldKeys();
    this.leaving.forEach((listener) => listener());
  }
  changeScreen(
    url: string,
    entry?: string,
    restoringPosition = false,
    jump: Jump | null = null,
  ): void {
    this.beginNavigation();
    if (url !== this.options.url || entry !== this.options.entry) {
      if (this.state.active === "main" && this.windowCanTakeFocus()) {
        this.resetInput();
        this.update({});
      }
      this.commandRevision++;
      this.commandRetry = null;
      this.options.resumeField = undefined;
      if (this.state.workspaceMenu) this.update({ workspaceMenu: false, workspaceMode: undefined });
      this.closePrompt();
      this.dismissConfirmation();
      if (this.state.imageModal) {
        this.imageReturn = null;
        this.update({ imageModal: null });
      }
      if (this.state.modal) {
        this.modalReturn = null;
        this.update({ modal: null, modalInsert: false });
      }
    }
    this.opening += 1;
    this.expireWaiting();
    this.expireSwitching();
    this.switching = { started: this.now(), windows: new Map(this.windows) };
    this.waiting = null;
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
  restoreRowOnOpen(side: "main" | "tree", id: string): void {
    this.restoration = this.pendingJump({
      window: side,
      url: this.options.url ?? "/",
      entry: this.options.entry,
      id,
      line: 0,
    });
  }
  private pendingJump(jump: Jump): PendingJump | null {
    if (this.closedTree(jump.window)) return null;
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
    if (
      pending.interaction === this.interaction &&
      this.held.length === 0 &&
      this.windowCanTakeFocus()
    )
      this.focus(side);
    handle.place({ line, column: 0, topLine: line });
  }
  registerKeyDelivery(delivery: KeyDelivery): () => void {
    this.keyDelivery = delivery;
    if (this.heldOrigin) this.queueDelivery();
    return () => {
      if (this.keyDelivery === delivery) this.keyDelivery = null;
    };
  }
  holdKeys(escape?: () => void, restored?: KeyOrigin & { keys: HeldKey[] }): KeyHold {
    if (restored) {
      this.held = restored.keys;
      this.heldOrigin = restored;
    }
    const hold = { escape };
    this.keyHolds.add(hold);
    return {
      waiting: () => !this.originReady(),
      take: () => {
        if (!this.keyHolds.delete(hold)) return [];
        const keys = this.held;
        this.discardHeldKeys();
        return keys;
      },
      end: (deliver) => {
        if (!this.keyHolds.delete(hold)) return;
        if (deliver) this.queueDelivery();
        else this.discardHeldKeys();
      },
    };
  }
  holdKey(event: KeyboardEvent, focusNowhere: boolean): boolean {
    if (this.deliveringKeys || passesThrough(event)) return false;
    if (this.keyHolds.size) {
      if (event.key === "Escape" || (event.ctrlKey && event.key === "[")) {
        const cancel = [...this.keyHolds].find((hold) => hold.escape)?.escape;
        if (cancel) cancel();
        else this.discardHeldKeys();
      } else this.held.push(heldKey(event));
      return true;
    }
    this.expireWaiting();
    this.expireSwitching();
    const focus = focusNowhere ? "nowhere" : this.keyFocus(event.target);
    if (!holdsKey(this.switching !== null, this.held.length > 0, focus)) return false;
    this.held.push(heldKey(event));
    return true;
  }
  discardHeldKeys(): void {
    this.held = [];
    if (this.heldOrigin) queueMicrotask(this.heldOrigin.ready);
    this.heldOrigin = null;
  }
  private now(): number {
    return this.options.now?.() ?? 0;
  }
  private expireSwitching(): void {
    if (this.switching && this.now() - this.switching.started >= HOLD_LIMIT_MS) {
      this.switching = null;
      this.held = [];
    }
  }
  private expireWaiting(): void {
    if (this.waiting && this.now() - this.waiting.delivered >= HOLD_LIMIT_MS) {
      this.waiting = null;
      this.held = [];
    }
  }
  private rebuilt(side: string): boolean {
    return this.switching !== null && this.windows.get(side) !== this.switching.windows.get(side);
  }
  private keyFocus(target: EventTarget | null): KeyFocus {
    for (const [side, { handle }] of this.windows)
      if (handle.contains?.(target))
        return this.rebuilt(side) && !hasLines(handle) ? "rebuilt-without-lines" : "elsewhere";
    return "elsewhere";
  }
  private queueDelivery(): void {
    queueMicrotask(() => {
      if (this.waiting === null) this.deliverHeld();
    });
  }
  private atDeliveryPoint(): boolean {
    const side = this.state.active;
    const registration = this.windows.get(side);
    return (
      this.rebuilt("main") &&
      registration !== undefined &&
      (!this.rebuilt(side) || hasLines(registration.handle))
    );
  }
  private originReady(): boolean {
    if (!this.heldOrigin || !this.held.length) return true;
    const { side } = this.heldOrigin.point;
    if (side !== "main" && side !== "tree") return true;
    const handle = this.window(side);
    return !!this.keyDelivery && !!handle && !handle.temporary && hasLines(handle);
  }
  private restoreHeldOrigin(): boolean {
    if (!this.heldOrigin) return true;
    const { side, line, position } = this.heldOrigin.point;
    this.heldOrigin = null;
    const handle = this.window(side);
    if (!handle || !position || !this.windowCanTakeFocus()) {
      this.discardHeldKeys();
      return false;
    }
    const lines = handle.lines();
    const index = line?.id
      ? lines.findIndex((item) => item.id === line.id)
      : line?.seq !== undefined
        ? findSeqLine(lines, line.seq, line.seqLine)
        : -1;
    if (index === null || index < 0) {
      this.discardHeldKeys();
      return false;
    }
    this.focus(side);
    handle.place({ ...position, line: index, topLine: position.topLine + index - position.line });
    return true;
  }
  private deliverHeld(): void {
    if (!this.originReady()) return;
    this.heldOrigin?.ready();
    if (this.keyHolds.size) return;
    this.expireSwitching();
    if (this.switching && !this.atDeliveryPoint()) return;
    this.switching = null;
    if (this.receivesTyping()) this.held = [];
    if (!this.held.length) this.heldOrigin = null;
    if (!this.restoreHeldOrigin()) return;
    const key = this.held.shift();
    if (key === undefined) return;
    const wait = { delivered: this.now() };
    this.waiting = wait;
    this.deliveringKeys = true;
    try {
      this.keyDelivery?.deliver(key);
    } finally {
      this.deliveringKeys = false;
    }
    void Promise.allSettled(this.operations.splice(0)).then(() =>
      this.keyDelivery?.afterRender(() => this.continueDelivery(wait)),
    );
  }
  private continueDelivery(wait: KeyWait): void {
    if (this.waiting !== wait) return;
    this.expireWaiting();
    this.waiting = null;
    this.deliverHeld();
  }
  private receivesTyping(): boolean {
    const { mode, confirmation, modal, imageModal } = this.state;
    return (
      !!this.state.workspaceMenu ||
      !!this.state.workspaceMode ||
      TYPING_MODES.includes(mode) ||
      this.keyDelivery?.focusInField() === true ||
      confirmation !== null ||
      modal !== null ||
      imageModal !== null
    );
  }
  async jumpBack(): Promise<void> {
    let opening = this.opening;
    let pending: PendingJump | null = null;
    let discarded = false;
    const interaction = this.interaction;
    await this.jumps.back(
      this.options.url ?? "/",
      {
        open: (url, jump) => {
          discarded = this.closedTree(jump.window);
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
          if (discarded || this.closedTree(jump.window)) {
            if (this.interaction === interaction) this.focusMain();
            return;
          }
          if (pending === null) this.restoration = this.pendingJump(jump);
          this.restoreWindow(jump.window);
        },
      },
      this.options.entry,
    );
  }
}
export const BufferControllerContext = createContext<BufferController | null>(null);
export const ScreenOpeningContext = createContext<number | undefined>(undefined);
