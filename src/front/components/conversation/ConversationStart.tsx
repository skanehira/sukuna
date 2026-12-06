import { useId, useSyncExternalStore } from "react";
import type { BufferController, FeatureModal } from "../../buffer/controller";
import { eventKey } from "../../buffer/keymap/notation";
import {
  decidedProject,
  projectCandidates,
  stepCandidate,
  type StartProject,
} from "../../lib/conversation/start-modal";
import type { ConversationApi } from "../../lib/conversation/types";
import { Spinner } from "../../shell/loading";

type StartApi = Pick<ConversationApi, "projects" | "start">;
type Listing =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "loaded"; projects: StartProject[] };
type StarterState = {
  text: string;
  edited: boolean;
  focus: "field" | "button";
  button: number;
  selected: number;
  note: boolean;
  listing: Listing;
  pending: boolean;
};

const buttons = [
  {
    name: "worktree を作って始める",
    description: "新しい worktree を作り、その中で会話を始める",
    worktree: true,
  },
  { name: "始める", description: "プロジェクトのディレクトリで会話を始める", worktree: false },
];
const notePick = "候補からプロジェクトを選んでください";

function candidatesOf({ listing, text }: StarterState): StartProject[] {
  if (listing.kind !== "loaded") return [];
  return projectCandidates(
    listing.projects.map((project) => project.name),
    text,
  ).map((name) => listing.projects.find((project) => project.name === name)!);
}

function listingMessage(state: StarterState, count: number): string | null {
  if (state.listing.kind === "loading") return "読み込み中";
  if (state.listing.kind === "failed") return "プロジェクトを取得できませんでした";
  if (state.listing.projects.length === 0)
    return "プロジェクトがありません。:set からプロジェクトを登録します。";
  return count === 0 ? "一致するプロジェクトはありません" : null;
}

class Starter {
  private state: StarterState;
  private listeners = new Set<() => void>();
  private readonly controller: BufferController;
  private readonly api: StartApi;
  private readonly initial: StartProject | null;
  readonly modal: FeatureModal;
  constructor(controller: BufferController, api: StartApi, initial: StartProject | null) {
    this.controller = controller;
    this.api = api;
    this.initial = initial;
    this.state = {
      text: initial?.name ?? "",
      edited: false,
      focus: initial ? "button" : "field",
      button: 0,
      selected: 0,
      note: false,
      listing: { kind: "loading" },
      pending: false,
    };
    this.modal = { content: <ConversationStart starter={this} />, receiveKey: this.receiveKey };
  }
  snapshot = (): StarterState => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  open(): void {
    if (!this.controller.openModal(this.modal)) return;
    this.controller.setModalInsert(this.modal, this.state.focus === "field");
    this.api.projects().then(
      (projects) =>
        this.set({
          listing: { kind: "loaded", projects: projects.map(({ id, name }) => ({ id, name })) },
        }),
      () => this.set({ listing: { kind: "failed" } }),
    );
  }
  candidates = (): StartProject[] => candidatesOf(this.state);
  decided(): StartProject | null {
    const { listing, ...rest } = this.state;
    return decidedProject({
      ...rest,
      initial: this.initial,
      projects: listing.kind === "loaded" ? listing.projects : [],
    });
  }
  private set(patch: Partial<StarterState>): void {
    this.state = { ...this.state, ...patch };
    this.controller.setModalInsert(this.modal, this.state.focus === "field");
    this.listeners.forEach((listener) => listener());
  }
  close = (): void => this.controller.closeModal(this.modal);
  input = (text: string): void => this.set({ text, edited: true, selected: 0, note: false });
  focusField = (): void => {
    if (this.state.focus !== "field" && !this.state.pending) this.set({ focus: "field" });
  };
  pick = (index: number): void => {
    const picked = this.candidates()[index];
    if (picked && !this.state.pending)
      this.set({ text: picked.name, edited: true, focus: "button", button: 0, note: false });
  };
  press = (index: number): void => {
    if (!this.state.pending) void this.run(index);
  };
  private receiveKey = (event: KeyboardEvent): void => {
    if (this.state.pending) {
      event.preventDefault();
      return;
    }
    if (event.isComposing) return;
    const key = eventKey(event);
    if (this.state.focus === "field") {
      const step =
        key === "<Down>" || key === "<C-n>" ? 1 : key === "<Up>" || key === "<C-p>" ? -1 : 0;
      const count = this.candidates().length;
      if (step !== 0) {
        event.preventDefault();
        if (count > 0) this.set({ selected: stepCandidate(this.state.selected, count, step) });
      } else if (key === "<S-Tab>") event.preventDefault();
      else if (key === "<CR>" || key === "<Tab>") {
        event.preventDefault();
        this.pick(this.state.selected);
      } else if (key === "<Esc>") {
        event.preventDefault();
        this.close();
      }
      return;
    }
    event.preventDefault();
    if (key === "h" || key === "<Left>") this.set({ button: 0 });
    else if (key === "l" || key === "<Right>") this.set({ button: buttons.length - 1 });
    else if (key === "<CR>") void this.run(this.state.button);
    else if (key === "<Tab>" || key === "<S-Tab>" || key === "i") this.set({ focus: "field" });
    else if (key === "<Esc>" || key === "q") this.close();
  };
  private async run(index: number): Promise<void> {
    const project = this.decided();
    if (!project) {
      this.set({ focus: "field", button: index, note: true });
      return;
    }
    const { worktree } = buttons[index];
    this.set({ focus: "button", button: index, pending: true });
    try {
      const { conversation, notice } = await this.api.start(project.id, worktree);
      if (this.controller.snapshot().modal === this.modal) {
        this.controller.closeModal(this.modal, false);
        await this.controller.navigate(`/conversations/${encodeURIComponent(conversation.id)}`);
        if (notice) this.controller.notify(notice);
      } else {
        this.controller.notify(
          worktree
            ? `worktree ${conversation.worktree?.name ?? ""} を作り、その中で会話を始めました`
            : `${project.name} で会話を始めました`,
        );
        if (notice) this.controller.notify(notice);
      }
    } catch (error) {
      this.set({ pending: false });
      this.controller.notify(
        error instanceof Error ? error.message : "会話を始められませんでした",
        "error",
      );
    }
  }
}

export function registerConversationStart(
  controller: BufferController,
  api: StartApi,
  initial: () => StartProject | null,
): () => void {
  return controller.actions.register({
    name: "conversation.new",
    label: "会話を始める",
    group: "開く・戻る",
    where: "どこでも",
    run: () => new Starter(controller, api, initial()).open(),
  });
}

function ConversationStart({ starter }: { starter: Starter }) {
  const state = useSyncExternalStore(starter.subscribe, starter.snapshot);
  const listId = useId();
  const descriptionId = useId();
  const candidates = starter.candidates();
  const message = listingMessage(state, candidates.length);
  const ready = starter.decided() !== null;
  const current = state.focus === "button" ? buttons[state.button] : undefined;
  return (
    <div
      role="dialog"
      aria-label="会話を始める"
      tabIndex={-1}
      ref={(element) => {
        if (element && state.focus === "button" && document.activeElement !== element)
          element.focus();
      }}
      className="absolute inset-x-0 top-0 bottom-7 z-20 bg-ink/60 outline-none"
      onClick={(event) => {
        if (event.target === event.currentTarget && !state.pending) starter.close();
      }}
    >
      <div className="absolute top-[20%] left-1/2 flex w-[32rem] max-w-[calc(100%-2rem)] -translate-x-1/2 flex-col gap-3 rounded-lg border border-line bg-surface p-4 shadow-lg">
        <p className="flex items-baseline justify-between text-[13px] font-bold">
          会話を始める
          <span className="text-[12px] font-normal text-muted">
            {[
              ["Tab", "移る"],
              ["Enter", "決める"],
              ["Esc", "閉じる"],
            ].map(([key, label]) => (
              <span key={key} className="ml-4">
                <span className="font-mono">{key}</span> {label}
              </span>
            ))}
          </span>
        </p>
        <div className="flex items-start gap-3 text-[13px]">
          <span className="shrink-0 leading-7 text-muted">プロジェクト</span>
          <div className="min-w-0 flex-1">
            <input
              role="combobox"
              aria-label="プロジェクト"
              aria-expanded={state.focus === "field"}
              aria-controls={listId}
              aria-autocomplete="list"
              autoComplete="off"
              spellCheck={false}
              value={state.text}
              placeholder="名前の一部を打つ"
              readOnly={state.pending}
              ref={(element) => {
                if (
                  !element ||
                  state.focus !== "field" ||
                  state.pending ||
                  document.activeElement === element
                )
                  return;
                element.focus();
                element.setSelectionRange(element.value.length, element.value.length);
              }}
              onChange={(event) => starter.input(event.target.value)}
              onFocus={starter.focusField}
              className={`h-7 w-full rounded-[6px] border bg-surface px-2 font-mono text-[13px] outline-none placeholder:text-muted ${state.focus === "field" ? "border-accent" : "border-line"}`}
            />
            {state.focus === "field" ? (
              <div
                id={listId}
                role="listbox"
                aria-label="プロジェクトの候補"
                className="mt-1 max-h-[12rem] overflow-y-auto"
              >
                {state.note ? <p className="px-2 leading-6 text-muted">{notePick}</p> : null}
                {message !== null ? (
                  <p className="px-2 leading-6 text-muted">{message}</p>
                ) : (
                  candidates.map((project, index) => {
                    const selected = index === state.selected;
                    return (
                      <div
                        key={project.id}
                        role="option"
                        aria-selected={selected}
                        ref={(element) => {
                          if (selected) element?.scrollIntoView?.({ block: "nearest" });
                        }}
                        onMouseDown={(event) => {
                          event.preventDefault();
                          starter.pick(index);
                        }}
                        className={`h-6 cursor-pointer truncate rounded-[6px] px-2 font-mono leading-6 ${selected ? "bg-sel text-accent" : "text-ink"}`}
                      >
                        {project.name}
                      </div>
                    );
                  })
                )}
              </div>
            ) : null}
          </div>
        </div>
        <div>
          <div className="flex flex-wrap items-center gap-2" style={{ opacity: ready ? 1 : 0.5 }}>
            {buttons.map((button, index) => {
              const cursor = state.focus === "button" && state.button === index;
              const main = index === 0;
              return (
                <button
                  key={button.name}
                  type="button"
                  tabIndex={-1}
                  aria-describedby={cursor ? descriptionId : undefined}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => starter.press(index)}
                  className={`inline-flex cursor-pointer items-center rounded-md border py-1 pr-3 pl-2 text-[13px] ${main ? "border-accent bg-accent font-bold text-surface" : `${cursor ? "border-accent bg-sel" : "border-line bg-surface"} font-medium text-ink`} ${cursor ? "outline-2 outline-offset-2 outline-accent" : ""}`}
                >
                  {button.name}
                </button>
              );
            })}
            {state.pending ? <Spinner /> : null}
          </div>
          {current ? (
            <p id={descriptionId} className="mt-1 truncate text-[12px] leading-5 text-muted">
              {current.name}: {current.description}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
