import { useId, useSyncExternalStore } from "react";
import { cliWorkspaceRequiredMessage } from "../../../shared/conversation/cli-session";
import type { BufferController } from "../../buffer/controller";
import type { ResumeApi } from "../../lib/conversation/resume-api";
import { ResumePicker, sourceNames, sources } from "../../lib/conversation/resume-picker";
import type { ResumeSlot } from "../../lib/conversation/resume-transition";
import type { StartProject } from "../../lib/conversation/start-modal";
import { ConversationPreview } from "../../pages/conversation/ConversationPreview";

const actionClass =
  "button-content cursor-pointer rounded px-2 py-1 text-[12px] text-muted hover:bg-raised disabled:cursor-default disabled:opacity-50";
const messages: Record<ResumeSlot, string> = {
  projects: "プロジェクトを取得できませんでした",
  sukuna: "会話を取得できませんでした",
  claude: "Claude Code の会話を取得できませんでした",
  codex: "Codex CLI の会話を取得できませんでした",
  preview: "会話の履歴を取得できませんでした",
  workspaces: "作業場所を取得できませんでした",
};

export function registerConversationResume(
  controller: BufferController,
  api: ResumeApi,
  now: () => number,
  initial: () => StartProject | null,
): () => void {
  return controller.commands.register({
    name: "resume",
    label: "プロジェクトの会話を探す",
    run: (args) => {
      if (args.length) {
        controller.notify("使い方: :resume", "error");
        return;
      }
      new ResumePicker(controller, api, now, initial(), (picker) => (
        <ConversationResume picker={picker} />
      )).open();
    },
  });
}

function ReadError({ slot, picker }: { slot: ResumeSlot; picker: ResumePicker }) {
  return (
    <div className="flex flex-wrap items-center gap-1 px-2 py-1.5 text-[12px] text-muted">
      <span role="status">{messages[slot]}</span>
      <button type="button" className={actionClass} onClick={() => picker.retry(slot)}>
        再試行
      </button>
    </div>
  );
}

function WorkspacePicker({
  picker,
  state,
}: {
  picker: ResumePicker;
  state: ReturnType<ResumePicker["snapshot"]>;
}) {
  return (
    <section
      role="dialog"
      aria-label="作業場所を選ぶ"
      aria-modal="true"
      ref={(element) => {
        picker.dialog = element;
      }}
      className="max-h-full w-full max-w-lg overflow-y-auto rounded-lg border border-line bg-surface shadow-lg"
    >
      <header className="flex items-center gap-3 border-b border-line px-4 py-3">
        <h2 className="text-[14px] font-bold">作業場所を選ぶ</h2>
        <button type="button" onClick={picker.close} className={`${actionClass} ml-auto`}>
          戻る
        </button>
      </header>
      <div className="space-y-2 p-4 text-[13px]">
        <p className="font-bold">{state.selected?.title}</p>
        <p className="text-muted">{cliWorkspaceRequiredMessage}</p>
        <button
          type="button"
          autoFocus
          ref={(element) => {
            picker.workspaceDefault = element;
          }}
          className="block w-full cursor-pointer rounded-md border border-line px-2.5 py-1.5 text-left hover:bg-raised"
          onClick={() => picker.chooseWorkspace({ kind: "project" })}
        >
          プロジェクトのディレクトリ
        </button>
        {state.worktrees.map(
          (tree) =>
            tree.id && (
              <button
                type="button"
                key={tree.id}
                className="block w-full cursor-pointer rounded-md border border-line px-2.5 py-1.5 text-left hover:bg-raised"
                onClick={() => {
                  if (tree.id) picker.chooseWorkspace({ kind: "worktree", worktreeId: tree.id });
                }}
              >
                {tree.name}
              </button>
            ),
        )}
        {state.load.workspaces === "loading" ? (
          <p role="status" className="text-muted">
            読み込み中
          </p>
        ) : null}
        {state.load.workspaces === "failed" ? (
          <ReadError slot="workspaces" picker={picker} />
        ) : null}
      </div>
    </section>
  );
}

function CandidateList({
  state,
  listId,
  picker,
}: {
  state: ReturnType<ResumePicker["snapshot"]>;
  listId: string;
  picker: ResumePicker;
}) {
  const { project, selected, candidates, load, count } = state;
  const slots = project ? sources : ["projects" as const];
  const done = slots.every((slot) => load[slot] === "ready");
  const empty =
    count > 0
      ? project
        ? "一致する会話はありません"
        : "一致するプロジェクトはありません"
      : project
        ? "このプロジェクトに会話はありません"
        : "プロジェクトがありません";
  return (
    <div
      id={listId}
      role="listbox"
      aria-label={project ? "会話の候補" : "プロジェクトの候補"}
      className="min-h-0 overflow-y-auto px-2 py-2"
    >
      {candidates.map((candidate, index) => (
        <div
          key={`${candidate.source ?? "project"}:${candidate.id}`}
          id={`${listId}-${index}`}
          role="option"
          aria-selected={selected === candidate}
          ref={(element) => {
            if (selected === candidate) element?.scrollIntoView?.({ block: "nearest" });
          }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => picker.pick(candidate)}
          className={`cursor-pointer rounded-md px-2.5 py-1.5 text-[13px] ${selected === candidate ? "bg-sel" : "hover:bg-raised"}`}
        >
          <p className="break-words font-medium">{candidate.title}</p>
          {candidate.source ? (
            <p className="text-[12px] text-muted">{picker.meta(candidate)}</p>
          ) : null}
        </div>
      ))}
      {!candidates.length && (done || count > 0) ? (
        <p className="p-2 text-[13px] text-muted">{empty}</p>
      ) : null}
      {slots.map((slot) =>
        load[slot] === "failed" ? (
          <ReadError key={slot} slot={slot} picker={picker} />
        ) : load[slot] === "loading" ? (
          <p key={slot} role="status" className="p-2 text-[12px] text-muted">
            {slot === "projects" ? "読み込み中" : `${sourceNames[slot]} を読み込み中`}
          </p>
        ) : null,
      )}
    </div>
  );
}

function PreviewPane({
  state,
  picker,
}: {
  state: ReturnType<ResumePicker["snapshot"]>;
  picker: ResumePicker;
}) {
  const { selected, importState, load, preview, previewKey, problem, retryAttempt } = state;
  return (
    <section aria-label="プレビュー" className="flex min-h-0 min-w-0 flex-col">
      <div className="flex min-h-12 items-center gap-2 border-b border-line px-3 py-2 text-[13px]">
        <span className="text-muted">プレビュー</span>
        {selected ? (
          <>
            <span className="min-w-0 flex-1 truncate font-bold">{selected.title}</span>
            {importState === "pending" ? (
              <span role="status" className="text-[12px] text-muted">
                引き継ぎ中
              </span>
            ) : (
              <button
                type="button"
                className="button-content shrink-0 cursor-pointer rounded-md border border-line px-2 py-1 text-[12px] font-medium hover:bg-raised disabled:cursor-default disabled:opacity-50"
                disabled={!picker.canOpen || !!retryAttempt}
                onClick={picker.confirm}
              >
                {selected.source === "sukuna" ? "開く" : "Sukuna で開く"}
              </button>
            )}
          </>
        ) : null}
      </div>
      {problem ? (
        <div className="flex items-center gap-2 px-3 py-2 text-[12px] text-muted">
          <span role="status">{problem}</span>
          {retryAttempt ? (
            <button type="button" className={actionClass} onClick={picker.retryFork}>
              もう一度分岐する
            </button>
          ) : null}
        </div>
      ) : null}
      {load.preview === "loading" ? (
        <p role="status" className="p-3 text-[13px] text-muted">
          読み込み中
        </p>
      ) : null}
      {load.preview === "failed" ? <ReadError slot="preview" picker={picker} /> : null}
      {preview ? (
        <div
          ref={(element) => {
            picker.previewPane = element;
          }}
          onMouseDown={(event) => event.preventDefault()}
          className="flex min-h-0 flex-1 flex-col"
        >
          {preview.events.length ? (
            <ConversationPreview key={previewKey} preview={preview} />
          ) : (
            <p className="p-3 text-[13px] text-muted">表示できる発言はありません</p>
          )}
        </div>
      ) : null}
    </section>
  );
}

function ConversationResume({ picker }: { picker: ResumePicker }) {
  const state = useSyncExternalStore(picker.subscribe, picker.snapshot);
  const { project, query, selected, candidates, importState, problem } = state;
  const listId = useId();
  const heading = project ? "会話を探す" : "プロジェクトを選ぶ";
  const field = project ? "会話の題名を検索" : "プロジェクト名を検索";
  const pending = importState === "pending";
  return (
    <div
      className="absolute inset-x-0 top-0 bottom-7 z-20 flex items-center justify-center bg-ink/60 p-3"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) picker.backdrop();
      }}
    >
      {importState === "workspace" ? (
        <WorkspacePicker picker={picker} state={state} />
      ) : (
        <section
          role="dialog"
          aria-label={heading}
          aria-modal="true"
          ref={(element) => {
            picker.dialog = element;
          }}
          className={`flex w-full flex-col overflow-hidden rounded-lg border border-line bg-surface shadow-lg ${project ? "h-[min(34rem,100%)] max-w-5xl" : "max-h-full max-w-lg"}`}
        >
          <header className="flex shrink-0 items-center gap-3 border-b border-line px-4 py-3">
            <h2 className="text-[14px] font-bold">{heading}</h2>
            {project ? (
              <button
                type="button"
                disabled={pending}
                onClick={picker.chooseProject}
                className={`${actionClass} max-w-[45%] truncate border border-line`}
                aria-label={`プロジェクトを変更 ${project.name}`}
              >
                {project.name} ▾
              </button>
            ) : null}
            <button type="button" onClick={picker.backdrop} className={`${actionClass} ml-auto`}>
              閉じる
            </button>
          </header>
          <div
            className={`min-h-0 flex-1 ${project ? "grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)]" : "flex flex-col"}`}
          >
            <div
              className={`flex min-h-0 min-w-0 flex-col ${project ? "border-r border-line" : ""}`}
            >
              <div className="shrink-0 border-b border-line p-3">
                <input
                  key={project?.id ?? "projects"}
                  autoFocus
                  role="combobox"
                  aria-label={field}
                  ref={(element) => {
                    picker.search = element;
                  }}
                  aria-expanded="true"
                  aria-controls={listId}
                  aria-activedescendant={
                    selected ? `${listId}-${candidates.indexOf(selected)}` : undefined
                  }
                  autoComplete="off"
                  spellCheck={false}
                  value={query}
                  readOnly={pending}
                  placeholder={field}
                  onChange={(event) => picker.input(event.target.value)}
                  className="w-full rounded-md border border-accent bg-surface px-2.5 py-1.5 text-[13px] outline-none"
                />
              </div>
              {!project && problem ? (
                <p role="status" className="p-2 text-[13px] text-muted">
                  {problem}
                </p>
              ) : null}
              <CandidateList state={state} listId={listId} picker={picker} />
            </div>
            {project ? <PreviewPane state={state} picker={picker} /> : null}
          </div>
          <footer className="flex shrink-0 flex-wrap gap-x-4 gap-y-1 border-t border-line bg-ground px-4 py-2 text-[12px] text-muted">
            {!pending ? (
              <>
                <span>↑↓ 候補を選ぶ</span>
                <span>Enter {project ? "開く" : "決める"}</span>
              </>
            ) : null}
            {project ? <span>PgUp / PgDn 履歴をスクロール</span> : null}
            <span>Esc 閉じる</span>
          </footer>
        </section>
      )}
    </div>
  );
}
