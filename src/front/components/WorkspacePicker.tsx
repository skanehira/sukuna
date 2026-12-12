import { useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { workspaceNameSchema, type Workspace } from "../../shared/api/workspaces";
import type { BufferController } from "../buffer/controller";
import type { WorkspaceStore } from "../lib/workspaces/store";
import type { ProjectSettingsApi } from "../lib/project-settings-api";
import { createPathCompletion } from "./settings/path-completion";

const colors = [
  "text-accent bg-indigo-50",
  "text-teal-700 bg-teal-50",
  "text-orange-700 bg-orange-50",
  "text-emerald-700 bg-emerald-50",
];
function WorkspaceName({ name, index }: { name: string; index: number }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className={`shrink-0 rounded p-0.5 ${colors[index % colors.length]}`}>
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5" />
        </svg>
      </span>
      <span className="truncate">{name}</span>
    </span>
  );
}
const focus = (element: HTMLElement | null) => {
  element?.focus();
};
type PickerProps = {
  store: WorkspaceStore;
  controller?: BufferController;
  selected: Workspace | null;
  open: boolean;
  change: (open: boolean) => void;
  choose: (space: Workspace) => void;
  register?: boolean;
  cancel?: () => void;
  button?: React.RefObject<HTMLButtonElement | null>;
};
function WorkspacePicker({
  store,
  controller,
  selected,
  open,
  change,
  choose,
  register = false,
  cancel,
  button,
}: PickerProps) {
  const { spaces } = useSyncExternalStore(store.subscribe, store.snapshot);
  const [creating, setCreating] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  function back() {
    setText("");
    setError("");
    setCreating(false);
    controller?.update({ workspaceMode: "NORMAL" });
  }
  function pick(space: Workspace) {
    back();
    choose(space);
  }
  async function create() {
    if (saving) return;
    const parsed = workspaceNameSchema.safeParse(text);
    if (!parsed.success) {
      setError(
        !text.trim()
          ? "名前を入力してください。"
          : "制御文字を含めず、40 文字以内で入力してください。",
      );
      return;
    }
    const operation = store.operation();
    setSaving(true);
    try {
      const space = await store.create(parsed.data);
      if (host.current && operation === store.operation()) pick(space);
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "作成できませんでした。もう一度お試しください。",
      );
    } finally {
      setSaving(false);
    }
  }
  function key(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" || (event.ctrlKey && event.key === "[")) {
      event.preventDefault();
      if (saving) return;
      if (creating) back();
      else if (open) change(false);
      else cancel?.();
      return;
    }
    if (creating) return;
    if (!open && register && selected && (event.key === "Enter" || event.key === "Tab")) {
      event.preventDefault();
      pick(selected);
      return;
    }
    const delta =
      event.key === "j" || event.key === "ArrowDown"
        ? 1
        : event.key === "k" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (!delta) return;
    event.preventDefault();
    if (!open) {
      change(true);
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=group] button"),
    );
    const index = items.findIndex((option) => option === event.target);
    items[(index + delta + items.length) % items.length]?.focus();
  }
  const label = register ? "登録先のワークスペース" : "ワークスペース";
  return (
    <div
      ref={host}
      className="relative min-w-0 text-[13px]"
      onKeyDown={key}
      onFocus={() => {
        if (register || open) controller?.update({ workspaceMode: creating ? "INSERT" : "NORMAL" });
      }}
      onBlur={(event) => {
        if (!open && !event.currentTarget.contains(event.relatedTarget))
          controller?.update({ workspaceMode: undefined });
      }}
    >
      <div className="mb-1.5 flex justify-between text-xs text-muted">
        <span className={register ? "font-bold text-ink" : ""}>{label}</span>
        {register ? null : <span className="font-mono">Space w</span>}
      </div>
      <button
        type="button"
        ref={button}
        aria-label={label}
        aria-expanded={open}
        disabled={saving}
        className={`flex h-9 w-full items-center justify-between rounded-md border bg-surface px-2 font-bold ${open ? "border-accent" : "border-line"}`}
        onClick={() => {
          back();
          change(!open);
        }}
      >
        {selected ? (
          <WorkspaceName
            name={selected.name}
            index={Math.max(
              0,
              spaces.findIndex((item) => item.id === selected.id),
            )}
          />
        ) : (
          "選んでください"
        )}
        <svg
          aria-hidden="true"
          width="14"
          height="14"
          viewBox="0 0 14 14"
          fill="none"
          stroke="currentColor"
        >
          <path d="m3 5 4 4 4-4" />
        </svg>
      </button>
      {open ? (
        <div
          role="group"
          aria-label="ワークスペースの候補"
          className={`absolute left-0 z-50 w-full rounded-lg border border-line bg-surface p-1.5 shadow-lg ${register ? "bottom-full mb-2" : "top-full mt-1"}`}
        >
          {creating ? (
            <form
              className="flex flex-col gap-2 p-1"
              onSubmit={(event) => {
                event.preventDefault();
                void create();
              }}
            >
              <strong>ワークスペースを作成</strong>
              <label className="text-xs text-muted">
                名前
                <input
                  ref={focus}
                  className="mt-1 w-full rounded border border-line px-2 py-1.5 text-sm text-ink"
                  disabled={saving}
                  value={text}
                  onChange={(event) => {
                    setText(event.target.value);
                    setError("");
                  }}
                />
              </label>
              {error ? (
                <p role="alert" className="text-wait">
                  {error}
                </p>
              ) : null}
              <div className="flex justify-end gap-2">
                <button
                  disabled={saving}
                  className="rounded-md border border-line px-2 py-1"
                  type="button"
                  onClick={back}
                >
                  キャンセル
                </button>
                <button
                  disabled={saving}
                  className="rounded-md bg-accent px-3 py-1 font-bold text-white"
                >
                  作成
                </button>
              </div>
            </form>
          ) : (
            <>
              <div className="max-h-48 overflow-auto">
                {spaces.map((space, index) => {
                  const active = space.id === selected?.id;
                  return (
                    <button
                      key={space.id}
                      type="button"
                      ref={active || (!selected && index === 0) ? focus : undefined}
                      aria-pressed={active}
                      aria-label={space.name}
                      className={`flex h-9 w-full items-center justify-between rounded px-2 focus-visible:outline-offset-[-2px] ${active ? "bg-indigo-50 font-bold text-accent" : "hover:bg-raised"}`}
                      onClick={() => pick(space)}
                    >
                      <WorkspaceName name={space.name} index={index} />
                      {active ? "✓" : null}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                className="mt-1 w-full border-t border-line px-1 pt-2 pb-1 text-left font-bold text-accent"
                onClick={() => {
                  controller?.dismissConfirmation();
                  setCreating(true);
                }}
              >
                <span aria-hidden="true">＋ </span>ワークスペースを作成
              </button>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function ChooseWorkspace({ store, retry }: { store: WorkspaceStore; retry: () => void }) {
  const { failed } = useSyncExternalStore(store.subscribe, store.snapshot);
  const [open, setOpen] = useState(true);
  return (
    <div className="w-64 p-3">
      {failed ? (
        <div role="alert" className="mb-3 text-sm">
          所属を確認できませんでした。
          <button onClick={retry} className="font-bold text-accent">
            再試行
          </button>
        </div>
      ) : null}
      <WorkspacePicker
        store={store}
        selected={null}
        open={open}
        change={setOpen}
        choose={(space) => void store.select(space.id)}
      />
    </div>
  );
}

function CurrentWorkspace({
  controller,
  store,
}: {
  controller: BufferController;
  store: WorkspaceStore;
}) {
  const { selected } = useSyncExternalStore(store.subscribe, store.snapshot);
  const { workspaceMenu } = useSyncExternalStore(controller.subscribe, controller.snapshot);
  const change = (open: boolean) => {
    if (open) controller.dismissConfirmation();
    controller.update({ workspaceMenu: open, workspaceMode: open ? "NORMAL" : undefined });
    if (!open) controller.focus(controller.snapshot().active);
  };
  return (
    <div className="shrink-0 bg-ground px-3 pt-3 pb-1">
      <WorkspacePicker
        key={workspaceMenu ? controller.screenOpening() : "closed"}
        store={store}
        controller={controller}
        selected={selected}
        open={!!workspaceMenu}
        change={change}
        choose={(space) => {
          change(false);
          void store.select(space.id);
        }}
      />
    </div>
  );
}

export function registerWorkspaceControls(
  controller: BufferController,
  store: WorkspaceStore,
  api: ProjectSettingsApi,
) {
  const savingNotice = "登録か移動の保存中です。保存後にもう一度お試しください。";
  function register() {
    if (store.saving()) {
      controller.notify(savingNotice, "error");
      return;
    }
    const current = store.snapshot().selected;
    if (!current) return;
    let target: Workspace | undefined;
    let saving = false;
    let choosing = false;
    const button = { current: null as HTMLButtonElement | null };
    const submit = { current: null as HTMLButtonElement | null };
    controller.openPrompt({
      label: "プロジェクトのパス",
      target: "Git リポジトリ",
      verb: "登録する",
      singleLine: true,
      completion: createPathCompletion(api.pathCandidates),
      tab(backwards) {
        if (backwards || submit.current?.disabled) button.current?.focus();
        else submit.current?.focus();
      },
      registration: (editor) => (
        <Registration
          editor={editor}
          controller={controller}
          store={store}
          target={target ?? current}
          confirmed={!!target}
          button={button}
          submit={submit}
          saving={saving}
          choosing={(value) => {
            choosing = value;
          }}
          choose={(space) => {
            target = space;
            controller.update({});
          }}
        />
      ),
      async submit(path) {
        if (!target || saving || choosing) return false;
        saving = true;
        controller.update({});
        const workspaceId = target.id;
        try {
          const sent = await store.save(workspaceId, async () => {
            const result = await api.register(path, workspaceId);
            return { project: result.project.id, note: result.notes.join(" / ") };
          });
          if (!sent) controller.notify(savingNotice, "error");
          return sent;
        } finally {
          saving = false;
          controller.update({});
        }
      },
      close() {},
    });
  }
  controller.options.workspace = {
    name: store.snapshot().selected?.name ?? "",
    register,
    picker: <CurrentWorkspace controller={controller} store={store} />,
  };
  return controller.actions.register({
    name: "workspace.select",
    label: "ワークスペースを選ぶ",
    group: "ウィンドウ",
    where: "どこでも",
    run: () => {
      controller.dismissConfirmation();
      controller.update({ workspaceMenu: true, workspaceMode: "NORMAL" });
    },
  });
}

function Registration({
  controller,
  store,
  editor,
  target,
  choose,
  confirmed,
  button,
  submit,
  saving,
  choosing,
}: {
  controller: BufferController;
  store: WorkspaceStore;
  editor: ReactNode;
  target: Workspace;
  choose: (space: Workspace) => void;
  confirmed: boolean;
  button: React.RefObject<HTMLButtonElement | null>;
  submit: React.RefObject<HTMLButtonElement | null>;
  saving: boolean;
  choosing: (value: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const initial = useRef(true);
  return (
    <div
      className="mx-2 mb-2 flex shrink-0 items-start gap-3 rounded-lg border border-line bg-ground p-3 shadow-md"
      ref={(host) => {
        if (host && initial.current) {
          button.current?.focus();
          initial.current = false;
        }
      }}
    >
      <div className="w-60 shrink-0">
        <WorkspacePicker
          store={store}
          register
          controller={controller}
          selected={target}
          open={open}
          button={button}
          change={(value) => {
            choosing(value);
            setOpen(value);
            if (!value) button.current?.focus();
          }}
          cancel={() => controller.closePrompt()}
          choose={(space) => {
            choosing(false);
            controller.update({ workspaceMode: undefined });
            setOpen(false);
            choose(space);
            if (confirmed) controller.focus("prompt", true);
          }}
        />
      </div>
      <div className="min-w-0 flex-1">
        {confirmed ? (
          editor
        ) : (
          <label className="block text-xs font-bold">
            プロジェクトのパス
            <input
              className="mt-1.5 block h-9 w-full rounded-md border border-line bg-raised px-3 text-sm font-normal"
              disabled
              placeholder="登録先を確定すると入力できます"
            />
          </label>
        )}
      </div>
      <button
        ref={submit}
        type="button"
        className="mt-[22px] h-9 shrink-0 rounded-md bg-accent px-4 text-[13px] font-bold text-white disabled:opacity-40"
        disabled={open || saving || !confirmed || !controller.promptText().trim()}
        onClick={() => void controller.submitPrompt(controller.promptText())}
      >
        登録する
      </button>
    </div>
  );
}
