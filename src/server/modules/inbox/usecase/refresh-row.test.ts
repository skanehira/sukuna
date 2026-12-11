import { err } from "neverthrow";
import { expect, it } from "vite-plus/test";
import type { BackgroundWait } from "../../../../shared/activity/background-wait";
import type { InboxConversation, InboxDependencies, InboxProject } from "../domain/ports";
import { projectRelations } from "../domain/project-relations";
import { expectedRow } from "../test-support";
import { refreshRow } from "./refresh-row";

const deps: InboxDependencies = {
  repository: { load: () => err({ code: "internal", message: "使わない" }) },
  resetTime: () => "",
};

function implementing(backgroundWait: BackgroundWait | null): InboxProject {
  const conversation: InboxConversation = {
    id: "c",
    projectId: "p",
    kind: "impl",
    issueId: "i",
    parentConversationId: null,
    title: null,
    cwd: "/work",
    runState: "idle",
    stopReason: null,
    resetsAt: null,
    lastSeq: 6,
    lastReadSeq: 3,
    lastActivityAt: 100,
    closedAt: null,
    stage: null,
    stageChangedAt: null,
    backgroundWait,
    backgroundTasks: 0,
    events: [
      {
        seq: 1,
        type: "user_message",
        payload: { origin: "flow", text: "実装して" },
        createdAt: 10,
      },
      { seq: 3, type: "turn_end", payload: { subtype: "success" }, createdAt: 30 },
      { seq: 5, type: "subagent_started", payload: { task_id: "a1" }, createdAt: 40 },
      { seq: 6, type: "background_tasks", payload: { tasks: [] }, createdAt: 50 },
    ],
    questions: [],
  };
  return {
    id: "p",
    name: "project-p",
    flowPaused: false,
    autoStages: ["triage", "design", "impl"],
    conversations: [conversation],
    issues: [
      {
        id: "i",
        projectId: "p",
        number: 43,
        title: "注文 CSV",
        state: "implementing",
        stopReason: null,
        parentId: null,
        priority: null,
        createdAt: 0,
        closedAt: null,
        events: [],
      },
    ],
    dependencies: [],
    worktrees: [],
  };
}

const task = (alive: boolean) => ({
  kind: "subagent" as const,
  alive,
  started_at: 10,
  last_activity_at: 20,
});

const issueRow = (values: Parameters<typeof expectedRow>[0]) =>
  expectedRow({
    key: "issue:i",
    kind: "issue",
    id: "i",
    title: "#43 注文 CSV",
    section: "working",
    issue: { number: 43, state: "implementing", stopReason: null },
    ...values,
  });

it.each([
  {
    waiting: "生きているタスクがある",
    tasks: [task(true), task(true), task(false)],
    status: "裏の作業を待っています: サブエージェント 2 体",
    waitingAlive: true,
  },
  {
    waiting: "どのタスクも反応しない",
    tasks: [task(false)],
    status: "裏の作業が反応しません: サブエージェント 1 体",
    waitingAlive: false,
  },
])(
  "（US-078）裏の作業を待つ issue は、番の終わりのあとに記録が足されて最後の番号が進んでも、$waiting ときは作業中に内訳と工程と生きている作業の有無を添えて出る",
  ({ tasks, status, waitingAlive }) => {
    const project = implementing({ tasks });

    const row = refreshRow(projectRelations(project), project.issues[0]!, deps, false);

    expect(row).toEqual(
      issueRow({
        reason: "background_waiting",
        status,
        activity: {
          stage: "implement",
          stageLabel: "実装",
          stageStartedAt: 10,
          lastAction: "応答を作成中",
          lastActionAt: null,
        },
        waitingAlive,
      }),
    );
  },
);

it("番の終わりのあとに足されたタスクの集合の記録は、会話の行を未読にしない", () => {
  const project = implementing(null);
  const chat = { ...project.conversations[0]!, kind: "chat", issueId: null };

  const row = refreshRow(
    projectRelations({ ...project, conversations: [chat] }),
    chat,
    deps,
    false,
  );

  expect(row).toEqual(expectedRow({ title: "会話: (題名なし)" }));
});
