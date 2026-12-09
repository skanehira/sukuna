import { err } from "neverthrow";
import { describe, expect, it } from "vite-plus/test";
import type { InboxCard, InboxResponse } from "../../../../shared/inbox/schema";
import type {
  InboxConversation,
  InboxDependencies,
  InboxIssue,
  InboxProject,
} from "../domain/ports";
import { buildInbox } from "./build-inbox";

const deps: InboxDependencies = {
  repository: { load: () => err({ code: "internal", message: "使わない" }) },
  resetTime: () => "12:34",
};
function issue(
  number: number,
  state: InboxIssue["state"],
  values: Partial<InboxIssue> = {},
): InboxIssue {
  return {
    id: `i${number}`,
    projectId: "p",
    number,
    title: `項目 ${number}`,
    state,
    stopReason: null,
    parentId: null,
    priority: null,
    createdAt: 10,
    closedAt: null,
    events: [],
    ...values,
  };
}
function kept(...worktreeIds: string[]): InboxIssue["events"] {
  return worktreeIds.map((worktreeId, index) => ({
    seq: index + 1,
    type: "worktree_kept",
    payload: { worktreeId },
    createdAt: 0,
  }));
}
function implConversation(values: Partial<InboxConversation> = {}): InboxConversation {
  return {
    id: "impl",
    projectId: "p",
    kind: "impl",
    issueId: "i1",
    parentConversationId: null,
    title: null,
    cwd: "/p",
    runState: "working",
    stopReason: null,
    resetsAt: null,
    lastSeq: 0,
    lastReadSeq: 0,
    recapSeq: 0,
    recapFailedAt: null,
    lastActivityAt: 10,
    closedAt: null,
    stage: null,
    stageChangedAt: null,
    backgroundWait: null,
    backgroundTasks: 0,
    events: [],
    questions: [],
    ...values,
  };
}
function chatConversation(id: string, values: Partial<InboxConversation>): InboxConversation {
  return implConversation({ id, kind: "chat", issueId: null, title: id, ...values });
}
function project(values: Partial<InboxProject>): InboxProject {
  return {
    id: "p",
    name: "shop-api",
    flowPaused: false,
    autoStages: ["triage", "design", "impl"],
    conversations: [],
    issues: [],
    dependencies: [],
    worktrees: [],
    ...values,
  };
}
function card(number: number, values: Partial<InboxCard>): InboxCard {
  return {
    key: `issue:i${number}`,
    kind: "issue",
    id: `i${number}`,
    project: { id: "p", name: "shop-api" },
    title: `#${number} 項目 ${number}`,
    sign: "done",
    section: null,
    reason: null,
    status: "",
    notice: "",
    stage: null,
    unread: false,
    priority: null,
    lastActivityAt: 10,
    closedAt: null,
    threadAnswers: 0,
    activity: null,
    progress: null,
    tree: null,
    waitingAlive: null,
    children: null,
    keptWorktree: null,
    issue: { number, state: "done", stopReason: null },
    ...values,
  };
}
const columnOf = (board: InboxResponse, name: string) =>
  board.columns.find((column) => column.name === name);

describe("ボードの組み立て", () => {
  it("（US-002）一覧のボードは、実装待ちの issue を実装待ちに、完了を完了に出し、下書きと取り下げを出さない", async () => {
    const board = await buildInbox(
      {
        flowPaused: false,
        projects: [
          project({
            issues: [
              issue(1, "ready"),
              issue(2, "done", { closedAt: 5 }),
              issue(3, "draft"),
              issue(4, "withdrawn", { closedAt: 6 }),
            ],
          }),
        ],
      },
      deps,
      { allClosed: false },
    );
    expect(
      board.columns.map(({ name, total, cards }) => [name, total, cards.map((c) => c.key)]),
    ).toEqual([
      ["urgent", 0, []],
      ["reply", 0, []],
      ["prepare", 0, []],
      ["waiting", 1, ["issue:i1"]],
      ["implementing", 0, []],
      ["done", 1, ["issue:i2"]],
    ]);
  });
  it("（US-003）プロジェクトのボードは、左端に下書きのカラムを足し、取り下げのカードを完了に混ぜて閉じた順に並べる", async () => {
    const board = await buildInbox(
      {
        flowPaused: false,
        projects: [
          project({
            issues: [
              issue(2, "done", { closedAt: 5 }),
              issue(3, "draft"),
              issue(4, "withdrawn", { closedAt: 6 }),
            ],
          }),
        ],
      },
      deps,
      { projectId: "p", allClosed: false },
    );
    expect(
      board.columns.map(({ name, cards }) => [name, cards.map((c) => [c.key, c.sign])]),
    ).toEqual([
      ["draft", [["issue:i3", "draft"]]],
      ["urgent", []],
      ["reply", []],
      ["prepare", []],
      ["waiting", []],
      ["implementing", []],
      [
        "done",
        [
          ["issue:i4", "withdrawn"],
          ["issue:i2", "done"],
        ],
      ],
    ]);
  });
  it("（US-002）一覧を開いたまま、AI が作業を進めても、開発者が要対応のカードを開いて読んでも、カラムと判断待ちか指示待ちかと優先度のどれも変わらないカードの並びは変わらない", async () => {
    const chat = (id: string, runState: string, lastReadSeq: number, lastActivityAt: number) =>
      implConversation({
        id,
        kind: "chat",
        issueId: null,
        runState,
        lastSeq: 1,
        lastReadSeq,
        lastActivityAt,
        events: [{ seq: 1, type: "assistant_text", payload: {}, createdAt: 10 }],
      });
    const columns = async (conversations: InboxConversation[]) => {
      const board = await buildInbox(
        { flowPaused: false, projects: [project({ conversations })] },
        deps,
        { allClosed: false },
      );
      return ["urgent", "reply"].map((name) =>
        columnOf(board, name)?.cards.map((c) => [c.key, c.section, c.unread, c.lastActivityAt]),
      );
    };
    const before = await columns([
      chat("c1", "idle", 1, 10),
      chat("c2", "idle", 1, 10),
      chat("c3", "idle", 1, 10),
      chat("c4", "working", 1, 10),
      chat("c5", "working", 1, 10),
    ]);
    const after = await columns([
      chat("c1", "idle", 0, 10),
      chat("c2", "idle", 1, 50),
      chat("c3", "idle", 1, 10),
      chat("c4", "working", 1, 60),
      chat("c5", "working", 1, 10),
    ]);
    expect([before, after]).toEqual([
      [
        [
          ["conversation:c3", "instruction", false, 10],
          ["conversation:c2", "instruction", false, 10],
          ["conversation:c1", "instruction", false, 10],
        ],
        [
          ["conversation:c5", "working", false, 10],
          ["conversation:c4", "working", false, 10],
        ],
      ],
      [
        [
          ["conversation:c3", "instruction", false, 10],
          ["conversation:c2", "instruction", false, 50],
          ["conversation:c1", "instruction", true, 10],
        ],
        [
          ["conversation:c5", "working", false, 10],
          ["conversation:c4", "working", false, 60],
        ],
      ],
    ]);
  });
  it("完了と取り下げのカードは、閉じた時刻と、残した worktree のうち消していないものの id とパスを持ち、ほかの状態のカードは持たない", async () => {
    const board = await buildInbox(
      {
        flowPaused: false,
        projects: [
          project({
            issues: [
              issue(1, "done", { closedAt: 2, events: kept("w1") }),
              issue(3, "done", { closedAt: 1, events: kept("w2", "w3") }),
              issue(5, "withdrawn", { closedAt: 3, events: kept("w5") }),
              issue(6, "withdrawn", { closedAt: 0 }),
              issue(4, "draft", { events: kept("w4") }),
            ],
            worktrees: [
              { id: "w4", path: "/p/w4", removedAt: null },
              { id: "w1", path: "/p/w1", removedAt: null },
              { id: "w2", path: "/p/w2", removedAt: null },
              { id: "w3", path: "/p/w3", removedAt: 5 },
              { id: "w5", path: "/p/w5", removedAt: null },
            ],
          }),
        ],
      },
      deps,
      { projectId: "p", allClosed: false },
    );
    expect([columnOf(board, "draft"), columnOf(board, "done")]).toEqual([
      {
        name: "draft",
        total: 1,
        cards: [
          card(4, {
            sign: "draft",
            lastActivityAt: 10,
            issue: { number: 4, state: "draft", stopReason: null },
          }),
        ],
      },
      {
        name: "done",
        total: 4,
        cards: [
          card(5, {
            sign: "withdrawn",
            closedAt: 3,
            keptWorktree: { id: "w5", path: "/p/w5" },
            issue: { number: 5, state: "withdrawn", stopReason: null },
          }),
          card(1, { closedAt: 2, keptWorktree: { id: "w1", path: "/p/w1" } }),
          card(3, { closedAt: 1, keptWorktree: { id: "w2", path: "/p/w2" } }),
          card(6, {
            sign: "withdrawn",
            closedAt: 0,
            issue: { number: 6, state: "withdrawn", stopReason: null },
          }),
        ],
      },
    ]);
  });
  it.each([
    [10, false, 10],
    [11, false, 10],
    [11, true, 11],
  ])(
    "完了が %i 件のとき、全件の指定 %s では %i 枚を返し、枚数は全件を数える",
    async (count, allClosed, shown) => {
      const board = await buildInbox(
        {
          flowPaused: false,
          projects: [
            project({
              issues: Array.from({ length: count }, (_, i) =>
                issue(i + 1, "done", { closedAt: i + 1 }),
              ),
            }),
          ],
        },
        deps,
        { allClosed },
      );
      const done = columnOf(board, "done");
      expect([done?.total, done?.cards.length, done?.cards[0]?.id]).toEqual([
        count,
        shown,
        `i${count}`,
      ]);
    },
  );
  it("（US-078）実装中のカードは、担当の会話のタイムラインの木の進捗の割合と、進行中のタスクの題名と木を足した時刻を持ち、読めなければどれも持たない", async () => {
    const read: string[] = [];
    const snapshot = {
      flowPaused: false,
      projects: [
        project({
          issues: [issue(1, "implementing")],
          conversations: [implConversation()],
        }),
      ],
    };
    const progressOf = async (
      value: Awaited<ReturnType<NonNullable<InboxDependencies["progress"]>>>,
    ) =>
      columnOf(
        await buildInbox(
          snapshot,
          {
            ...deps,
            progress: async (id) => {
              read.push(id);
              return value;
            },
          },
          { allClosed: false },
        ),
        "implementing",
      )?.cards.map((c) => [c.progress, c.tree]);
    expect([
      await progressOf({ progress: 37.5, task: "レビューと修正", startedAt: 5 }),
      await progressOf(null),
      read,
    ]).toEqual([
      [[37.5, { task: "レビューと修正", startedAt: 5 }]],
      [[null, null]],
      ["impl", "impl"],
    ]);
  });
  it("（US-002）会話のカードは工程でカラムが決まり、要対応では補足に工程を出し、実装の工程のまま閉じた会話だけを完了に出す", async () => {
    const board = await buildInbox(
      {
        flowPaused: false,
        projects: [
          project({
            issues: [issue(2, "done", { closedAt: 60 })],
            conversations: [
              chatConversation("waiting-impl", { runState: "idle", stage: "implement" }),
              chatConversation("working-design", { stage: "design", stageChangedAt: 30 }),
              chatConversation("closed-impl", { closedAt: 50, stage: "implement" }),
              chatConversation("closed-design", { closedAt: 50, stage: "design" }),
              chatConversation("closed-reply", { closedAt: 50 }),
            ],
          }),
        ],
      },
      deps,
      { allClosed: false },
    );
    expect(
      board.columns.map(({ name, cards }) => [
        name,
        cards.map((c) => [c.key, c.sign, c.stage, c.activity?.stageLabel ?? null]),
      ]),
    ).toEqual([
      ["urgent", [["conversation:waiting-impl", "instruction", "実装中", null]]],
      ["reply", []],
      ["prepare", [["conversation:working-design", "working", null, "設計"]]],
      ["waiting", []],
      ["implementing", []],
      [
        "done",
        [
          ["issue:i2", "done", null, null],
          ["conversation:closed-impl", "done", null, null],
        ],
      ],
    ]);
  });
  it("実装の工程のまま閉じた会話の完了のカードは、会話の閉じた時刻と最後の更新を持ち、状況の文を持たない", async () => {
    const board = await buildInbox(
      {
        flowPaused: false,
        projects: [
          project({
            conversations: [
              chatConversation("closed-impl", {
                closedAt: 50,
                lastActivityAt: 40,
                stage: "review",
                stageChangedAt: 30,
              }),
            ],
          }),
        ],
      },
      deps,
      { allClosed: false },
    );
    expect(columnOf(board, "done")?.cards).toEqual([
      card(0, {
        key: "conversation:closed-impl",
        kind: "conversation",
        id: "closed-impl",
        title: "会話: closed-impl",
        lastActivityAt: 40,
        closedAt: 50,
        issue: null,
      }),
    ]);
  });
  it("子のある実装待ちのカードは、閉じた子と子の数を持つ", async () => {
    const board = await buildInbox(
      {
        flowPaused: false,
        projects: [
          project({
            issues: [
              issue(1, "ready"),
              issue(2, "done", { parentId: "i1" }),
              issue(3, "withdrawn", { parentId: "i1" }),
              issue(4, "triage", { parentId: "i1" }),
            ],
          }),
        ],
      },
      deps,
      { projectId: "p", allClosed: false },
    );
    expect(columnOf(board, "waiting")?.cards).toEqual([
      card(1, {
        sign: "waiting",
        status: "子の完了を待つ",
        children: { closed: 2, total: 3 },
        issue: { number: 1, state: "ready", stopReason: null },
      }),
    ]);
  });
});
