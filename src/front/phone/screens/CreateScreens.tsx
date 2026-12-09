import { useState, useSyncExternalStore } from "react";
import useSWR from "swr";
import type { ConversationWorkspaceChoice } from "../../../shared/conversation/api";
import type { IssueInput, IssueView } from "../../../shared/issue/schema";
import { Footer, primaryButton, secondaryButton, Sheet, SheetButton, TopBar } from "../parts";
import type { PhoneServices } from "../PhoneApp";
import type { PhoneNavigation } from "../routes";

const reason = (error: unknown) => (error instanceof Error ? error.message : "操作に失敗しました");
const field = "block text-[16px]";
const fieldName = "mb-1 block text-xs font-bold text-muted";
const control = "h-11 w-full rounded border border-line bg-surface px-3";

export function CreateButton({ navigation }: { navigation: PhoneNavigation }) {
  const open = useSyncExternalStore(navigation.subscribe, navigation.sheet) === "create";
  return (
    <>
      <button
        type="button"
        aria-label="作る"
        className="h-11 min-w-11 text-xl text-accent"
        onClick={() => navigation.openSheet("create")}
      >
        +
      </button>
      {open ? (
        <Sheet title="作る" onClose={navigation.closeSheet}>
          <SheetButton
            label="会話を始める"
            onPress={() => navigation.openOverlay({ kind: "start", project: null })}
          />
          <SheetButton
            label="issue を作る"
            onPress={() => navigation.openOverlay({ kind: "issue-new" })}
          />
        </Sheet>
      ) : null}
    </>
  );
}

export function StartButton({
  navigation,
  project,
}: {
  navigation: PhoneNavigation;
  project: string;
}) {
  return (
    <button
      type="button"
      aria-label="会話を始める"
      className="h-11 min-w-11 text-xl text-accent"
      onClick={() => navigation.openOverlay({ kind: "start", project })}
    >
      +
    </button>
  );
}

function useProjects(services: PhoneServices) {
  const { projects } = services.inbox;
  return useSyncExternalStore(projects.subscribe, projects.snapshot).data?.projects ?? [];
}

type Workspace = "new_worktree" | "project" | `worktree:${string}`;

function workspaceChoice(value: Workspace): ConversationWorkspaceChoice {
  if (value === "new_worktree" || value === "project") return { kind: value };
  return { kind: "worktree", worktreeId: value.slice("worktree:".length) };
}

export function StartConversationScreen({
  project: initial,
  services,
}: {
  project: string | null;
  services: PhoneServices;
}) {
  const { navigation } = services;
  const projects = useProjects(services);
  const [project, setProject] = useState(initial ?? "");
  const [workspace, setWorkspace] = useState<Workspace>("new_worktree");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const { data: worktrees, error: worktreesError } = useSWR(
    project ? ["phone-worktrees", project] : null,
    () => services.worktrees(project),
  );
  const start = async () => {
    setBusy(true);
    try {
      const { conversation, notice } = await services.startConversation(
        project,
        workspaceChoice(workspace),
      );
      const url = `/conversations/${encodeURIComponent(conversation.id)}`;
      let failure: string | null = null;
      try {
        await services.conversations.actions.send(
          conversation.id,
          { text, images: [] },
          { interrupt: false, clientMessageId: services.conversations.env.id() },
        );
      } catch (error) {
        const store = services.conversations.store(conversation.id);
        store.draft.edit({ text, images: [] }, services.conversations.env.now());
        await store.saveDraft().catch(() => {});
        failure = `最初の指示を送れませんでした: ${reason(error)}`;
      }
      const message = [notice, failure].filter(Boolean).join("。");
      if (message) services.flash.show(message);
      navigation.replace(url);
    } catch (error) {
      services.flash.show(reason(error));
      setBusy(false);
    }
  };
  const ready = text.trim() !== "";
  return (
    <>
      <TopBar title="会話を始める" onBack={navigation.back} />
      <main className="flex flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
        <label className={field}>
          <span className={fieldName}>プロジェクト</span>
          <select
            aria-label="プロジェクト"
            value={project}
            className={control}
            onChange={(event) => {
              setProject(event.target.value);
              setWorkspace("new_worktree");
            }}
          >
            <option value="">選んでください</option>
            {projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <label className={field}>
          <span className={fieldName}>作業する場所</span>
          <select
            aria-label="作業する場所"
            value={workspace}
            className={control}
            onChange={(event) => setWorkspace(event.target.value as Workspace)}
          >
            <option value="new_worktree">新しい worktree</option>
            <option value="project">プロジェクトのディレクトリ</option>
            {(worktrees ?? [])
              .filter((item) => item.origin !== "main" && item.id !== null)
              .map((item) => (
                <option key={item.id} value={`worktree:${item.id}`}>
                  既存の worktree: {item.name}
                </option>
              ))}
          </select>
        </label>
        {worktrees === undefined && worktreesError ? (
          <p className="text-[14px] text-wait">
            既存の worktree を読めませんでした: {reason(worktreesError)}
          </p>
        ) : null}
        <label className={field}>
          <span className={fieldName}>最初の指示</span>
          <textarea
            aria-label="最初の指示"
            rows={5}
            value={text}
            className="w-full rounded border border-line bg-surface px-3 py-2"
            onChange={(event) => setText(event.target.value)}
          />
        </label>
      </main>
      <Footer>
        <button
          type="button"
          disabled={busy || !ready || !project}
          className={primaryButton}
          onClick={() => void start()}
        >
          {ready ? "送って始める" : "最初の指示を書くと始められる"}
        </button>
      </Footer>
    </>
  );
}

const priorities = [
  ["", "なし"],
  ["high", "高"],
  ["medium", "中"],
  ["low", "低"],
] as const;

export function IssueNewScreen({
  project: initial,
  draft,
  services,
}: {
  project: string | null;
  draft?: IssueView;
  services: PhoneServices;
}) {
  const { navigation } = services;
  const projects = useProjects(services);
  const [project, setProject] = useState(initial ?? "");
  const [title, setTitle] = useState(draft?.title ?? "");
  const [body, setBody] = useState(draft?.body ?? "");
  const [priority, setPriority] = useState<string>(draft?.priority ?? "");
  const [dependsOn, setDependsOn] = useState<number[]>(
    draft?.dependsOn.map((item) => item.number) ?? [],
  );
  const [confirm, setConfirm] = useState<"" | "yes" | "no">(
    draft ? (draft.confirmBeforeMerge ? "yes" : "no") : "",
  );
  const [saved, setSaved] = useState<string | null>(draft?.id ?? null);
  const [busy, setBusy] = useState(false);
  const candidates = (projects.find((item) => item.id === project)?.issues ?? []).filter(
    (issue) => !["done", "withdrawn"].includes(issue.state) && issue.id !== saved,
  );
  const input = (): IssueInput => ({
    title,
    body,
    priority: priority === "" ? null : (priority as NonNullable<IssueInput["priority"]>),
    dependsOn,
    ...(confirm === "" ? {} : { confirmBeforeMerge: confirm === "yes" }),
  });
  const save = async (confirmed: boolean) => {
    setBusy(true);
    try {
      const issue = saved
        ? await services.issues.update(saved, input())
        : await services.issues.create(project, input());
      setSaved(issue.id);
      if (confirmed) await services.issues.confirm(issue.id);
      else services.flash.show("下書きを保存しました");
      navigation.back();
    } catch (error) {
      services.flash.show(reason(error));
      setBusy(false);
    }
  };
  const titled = title.trim() !== "";
  return (
    <>
      <TopBar title="issue を作る" onBack={navigation.back} />
      <main className="flex flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
        <label className={field}>
          <span className={fieldName}>プロジェクト</span>
          <select
            aria-label="プロジェクト"
            value={project}
            disabled={saved !== null}
            className={control}
            onChange={(event) => {
              const value = event.target.value;
              setProject(value);
              setDependsOn([]);
              if (value) navigation.replace(`/projects/${encodeURIComponent(value)}/issue-new`);
            }}
          >
            <option value="">選んでください</option>
            {projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <label className={field}>
          <span className={fieldName}>題名</span>
          <input
            aria-label="題名"
            value={title}
            className={control}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
        <label className={field}>
          <span className={fieldName}>本文</span>
          <textarea
            aria-label="本文"
            rows={5}
            value={body}
            className="w-full rounded border border-line bg-surface px-3 py-2"
            onChange={(event) => setBody(event.target.value)}
          />
        </label>
        <details className="text-[15px]">
          <summary className="flex h-11 items-center font-bold text-accent">
            詳細 (優先度・依存・merge 前の確認)
          </summary>
          <label className="flex h-11 items-center justify-between border-b border-line">
            <span>優先度</span>
            <select
              aria-label="優先度"
              value={priority}
              className="h-11 rounded border border-line bg-surface px-2"
              onChange={(event) => setPriority(event.target.value)}
            >
              {priorities.map(([value, text]) => (
                <option key={value} value={value}>
                  {text}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="border-b border-line py-2">
            <legend>依存</legend>
            {candidates.length === 0 ? (
              <p className="text-[13px] text-muted">選べる issue はありません</p>
            ) : (
              candidates.map((issue) => (
                <label key={issue.id} className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={dependsOn.includes(issue.number)}
                    onChange={(event) =>
                      setDependsOn((current) =>
                        event.target.checked
                          ? [...current, issue.number]
                          : current.filter((number) => number !== issue.number),
                      )
                    }
                  />
                  <span className="truncate">
                    #{issue.number} {issue.title}
                  </span>
                </label>
              ))
            )}
          </fieldset>
          <label className="flex h-11 items-center justify-between">
            <span>merge 前の確認</span>
            <select
              aria-label="merge 前の確認"
              value={confirm}
              className="h-11 rounded border border-line bg-surface px-2"
              onChange={(event) => setConfirm(event.target.value as "" | "yes" | "no")}
            >
              <option value="">プロジェクトの既定</option>
              <option value="yes">する</option>
              <option value="no">しない</option>
            </select>
          </label>
        </details>
      </main>
      <Footer>
        <button
          type="button"
          disabled={busy || !project}
          className={secondaryButton}
          onClick={() => void save(false)}
        >
          下書きとして保存
        </button>
        <button
          type="button"
          disabled={busy || !project || !titled}
          className={primaryButton}
          onClick={() => void save(true)}
        >
          {titled ? "確定する" : "題名を書くと確定できる"}
        </button>
      </Footer>
    </>
  );
}
