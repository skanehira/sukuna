import { eventSchema } from "../../../../shared/events";
import { stateChangedSchema } from "../../../../shared/issue/state";
import { describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import {
  conversations,
  projects,
  questions,
  issueDependencies,
  worktrees,
  settings,
} from "../../../../shared/db/schema";
import { boardOf, emptyBoard, expectedCard, inboxFixture } from "../test-support";
import { inboxResponseSchema, projectsResponseSchema } from "../../../../shared/inbox/schema";
import { createInboxRepository } from "./inbox-repository";

const working = { sign: "working" as const, stage: null };
const unreadInstruction = { unread: true };

describe("一覧のHTTP APIとSQLite", () => {
  const f = inboxFixture();
  it("ツリーの取得から閉じた単独会話を外し、完了ボードとissueに紐づく会話を保つ", async () => {
    f.conversation("closed", { closedAt: 30, stage: "implement" });
    f.conversation("open");
    f.issue("i", 1, { state: "done", closedAt: 40 });
    f.conversation("issue-conversation", { kind: "impl", issueId: "i", closedAt: 40 });
    f.conversation("waiting-thread", {
      kind: "thread",
      parentConversationId: "issue-conversation",
      runState: "waiting_answer",
    });

    const repository = createInboxRepository(() => f.db);
    const snapshot = repository
      .load(undefined, { includeClosedStandaloneChats: false })
      ._unsafeUnwrap();
    expect(snapshot.projects[0]!.conversations.map(({ id }) => id)).toEqual([
      "open",
      "issue-conversation",
      "waiting-thread",
    ]);

    const tree = projectsResponseSchema.parse(await (await f.request("/api/projects")).json());
    expect(tree.urgent.find(({ id }) => id === "i")?.sign).toBe("decision");
    const board = inboxResponseSchema.parse(await (await f.request("/api/inbox")).json());
    expect(boardOf(board).done?.map(({ id }) => id)).toContain("closed");
  });

  it("（US-002）複数プロジェクトの会話と issue を、要対応を左端に置いたカラムに分けて返す", async () => {
    f.conversation("c", { lastSeq: 2 });
    f.event("c", 1, "assistant_text", { text: "応答\n二行目" });
    f.event("c", 2, "turn_end");
    f.issue("i", 1, { projectId: "q", state: "design_review", priority: "high" });
    f.conversation("design", { projectId: "q", kind: "design", issueId: "i", runState: "idle" });
    f.conversation("work", { runState: "working" });
    f.event("work", 1, "user_message", { origin: "developer", text: "開始" }, 20);
    f.event("work", 2, "tool_use", { name: "Bash", input: { command: "vp test\n次" } }, 30);
    f.issue("draft", 2, { state: "draft" });
    f.issue("ready", 3, { state: "ready" });
    f.issue("done", 4, { state: "done", closedAt: 200 });
    f.conversation("closed", { closedAt: 1 });
    const response = await f.request("/api/inbox");
    const body = await response.json();
    const parsed = inboxResponseSchema.parse(body);
    expect({
      status: response.status,
      columns: parsed.columns.map(({ name, total }) => [name, total]),
      board: boardOf(parsed),
    }).toEqual({
      status: 200,
      columns: [
        ["urgent", 2],
        ["reply", 1],
        ["prepare", 0],
        ["waiting", 1],
        ["implementing", 0],
        ["done", 1],
      ],
      board: {
        ...emptyBoard,
        urgent: [
          expectedCard({
            key: "issue:i",
            kind: "issue",
            id: "i",
            project: { id: "q", name: "project-q" },
            title: "#1 i",
            sign: "decision",
            section: "decision",
            reason: "design_review",
            status: "設計の承認",
            notice: "設計の承認を待っています",
            stage: "設計レビュー",
            priority: "high",
            issue: { number: 1, state: "design_review", stopReason: null },
          }),
          expectedCard({ unread: true, status: "応答", notice: "応答" }),
        ],
        reply: [
          expectedCard({
            key: "conversation:work",
            id: "work",
            title: "会話: work",
            ...working,
            section: "working",
            reason: "working",
            activity: {
              stage: "reply",
              stageLabel: "応答",
              stageStartedAt: 20,
              lastAction: "Bash(vp test)",
              lastActionAt: 30,
            },
          }),
        ],
        waiting: [
          expectedCard({
            key: "issue:ready",
            kind: "issue",
            id: "ready",
            title: "#3 ready",
            sign: "waiting",
            section: null,
            reason: null,
            status: "実装の空きを待つ",
            stage: null,
            lastActivityAt: 10,
            issue: { number: 3, state: "ready", stopReason: null },
          }),
        ],
        done: [
          expectedCard({
            key: "issue:done",
            kind: "issue",
            id: "done",
            title: "#4 done",
            sign: "done",
            section: null,
            reason: null,
            stage: null,
            lastActivityAt: 10,
            closedAt: 200,
            issue: { number: 4, state: "done", stopReason: null },
          }),
        ],
      },
    });
    f.db.update(conversations).set({ lastReadSeq: 2 }).where(eq(conversations.id, "c")).run();
    const read = inboxResponseSchema.parse(await (await f.request("/api/inbox")).json());
    expect(boardOf(read).urgent?.[1]).toEqual(expectedCard({ status: "応答", notice: "応答" }));
  });
  it("読んだあとに送った発言を取り消しても、会話を未読にしない", async () => {
    f.conversation("c", { lastSeq: 4, lastReadSeq: 2 });
    f.event("c", 1, "assistant_text", { text: "応答" }, 10);
    f.event("c", 2, "turn_end", {}, 10);
    f.event("c", 3, "user_message", { origin: "developer", text: "取り消す発言" }, 20);
    f.event("c", 4, "retracted", { seq: 3, client_id: "reply" }, 30);

    const body = inboxResponseSchema.parse(await (await f.request("/api/inbox")).json());

    expect(boardOf(body).urgent).toEqual([expectedCard({ status: "応答", notice: "応答" })]);
  });
  it("ツールの結果・差分・サブエージェントの応答が後に続いても、最後のツールの実行と応答と未読を出す", async () => {
    f.conversation("c", { lastSeq: 4, lastReadSeq: 2 });
    f.event("c", 1, "user_message", { origin: "developer", text: "開始" }, 10);
    f.event("c", 2, "assistant_text", { text: "応答" }, 20);
    f.event("c", 3, "tool_result", { content: "結果" }, 30);
    f.event("c", 4, "assistant_text", { text: "子の応答", parent_tool_use_id: "t" }, 40);
    f.conversation("work", { runState: "working" });
    f.event("work", 1, "user_message", { origin: "developer", text: "開始" }, 20);
    f.event("work", 2, "tool_use", { name: "Bash", input: { command: "vp test" } }, 30);
    f.event("work", 3, "tool_result", { content: "結果" }, 40);
    f.event("work", 4, "diff", { path: "/p/a.ts" }, 50);
    f.event("work", 5, "assistant_text", { text: "作業中の応答" }, 60);
    const body = inboxResponseSchema.parse(await (await f.request("/api/inbox")).json());
    expect(boardOf(body)).toEqual({
      ...emptyBoard,
      urgent: [expectedCard({ ...unreadInstruction, status: "応答", notice: "応答" })],
      reply: [
        expectedCard({
          key: "conversation:work",
          id: "work",
          title: "会話: work",
          ...working,
          section: "working",
          reason: "working",
          activity: {
            stage: "reply",
            stageLabel: "応答",
            stageStartedAt: 20,
            lastAction: "Bash(vp test)",
            lastActionAt: 30,
          },
        }),
      ],
    });
  });
  it("（US-082）裏で動くサブエージェントの記録だけが既読の位置より後に届いても未読にせず、最後にしたことは会話の AI のツールの実行にする", async () => {
    const subagentRecords = (id: string, from: number) => {
      f.event(id, from, "subagent_started", { agent_tool_use_id: "agent", task_id: "a1" });
      f.event(id, from + 1, "tool_use", { name: "Read", parent_tool_use_id: "agent" }, 50);
      f.event(id, from + 2, "tool_result", { content: "x", parent_tool_use_id: "agent" });
      f.event(id, from + 3, "assistant_text", { text: "子の応答", parent_tool_use_id: "agent" });
      f.event(id, from + 4, "subagent_ended", { agent_tool_use_id: "agent", status: "completed" });
    };
    f.conversation("c", { lastSeq: 8, lastReadSeq: 3 });
    f.event("c", 1, "user_message", { origin: "developer", text: "開始" }, 10);
    f.event("c", 2, "assistant_text", { text: "応答" }, 20);
    f.event("c", 3, "turn_end", {}, 30);
    subagentRecords("c", 4);
    f.conversation("work", { runState: "working" });
    f.event("work", 1, "user_message", { origin: "developer", text: "開始" }, 20);
    f.event("work", 2, "tool_use", { name: "Agent", input: { description: "調査" } }, 30);
    subagentRecords("work", 3);
    const body = inboxResponseSchema.parse(await (await f.request("/api/inbox")).json());
    expect(boardOf(body)).toEqual({
      ...emptyBoard,
      urgent: [expectedCard({ status: "応答", notice: "応答" })],
      reply: [
        expectedCard({
          key: "conversation:work",
          id: "work",
          title: "会話: work",
          ...working,
          section: "working",
          reason: "working",
          activity: {
            stage: "reply",
            stageLabel: "応答",
            stageStartedAt: 20,
            lastAction: "Agent(調査)",
            lastActionAt: 30,
          },
        }),
      ],
    });
  });
  it("番が終わると待たずに文章の質問で判断待ちに置き、文章の質問と開発者発言以外の未読だけを数える", async () => {
    f.conversation("c", { lastSeq: 3 });
    f.event("c", 1, "user_message", { text: "依頼", origin: "developer" }, 10);
    f.event("c", 2, "assistant_text", { text: "方針は?" }, 20);
    f.event("c", 3, "turn_end", {}, 100);
    f.db
      .insert(questions)
      .values({ id: "question", conversationId: "c", seq: 2, kind: "text", text: "方針は?\n次" })
      .run();
    const board = async () =>
      boardOf(inboxResponseSchema.parse(await (await f.request("/api/inbox")).json()));
    expect((await board()).urgent).toEqual([
      expectedCard({
        sign: "decision",
        section: "decision",
        reason: "question",
        status: "質問 1 件: 方針は?",
        notice: "方針は?",
        unread: true,
      }),
    ]);
    f.db.update(questions).set({ answered: true }).run();
    f.db.update(conversations).set({ lastReadSeq: 3 }).run();
    f.event("c", 4, "user_message", { origin: "developer", text: "次" });
    expect((await board()).urgent).toEqual([
      expectedCard({ status: "方針は?", notice: "方針は?" }),
    ]);
  });
  it("US-073: 文章の質問の後に開発者が発言した会話は、判断待ちでなく指示待ちに置く", async () => {
    f.conversation("c", { lastSeq: 6, lastReadSeq: 6 });
    f.event("c", 1, "user_message", { text: "依頼", origin: "developer" });
    f.event("c", 2, "assistant_text", { text: "方針は?" });
    f.event("c", 3, "turn_end");
    f.event("c", 4, "user_message", { text: "別の作業をして", origin: "developer" });
    f.event("c", 5, "assistant_text", { text: "済みました" });
    f.event("c", 6, "turn_end");
    f.db
      .insert(questions)
      .values({ id: "question", conversationId: "c", seq: 2, kind: "text", text: "方針は?" })
      .run();
    expect(
      boardOf(inboxResponseSchema.parse(await (await f.request("/api/inbox")).json())),
    ).toEqual({
      ...emptyBoard,
      urgent: [expectedCard({ status: "済みました", notice: "済みました" })],
    });
  });
  it("（US-078）開発者が始めた会話で、終わった裏のタスクが残って AI が続きを進めているあいだは、応答のカラムに作業中として返す", async () => {
    f.conversation("c", { runState: "idle", lastSeq: 2, backgroundTasks: 1 });
    f.event("c", 1, "user_message", { text: "実装して", origin: "developer" });
    f.event("c", 2, "turn_end");

    const body = inboxResponseSchema.parse(await (await f.request("/api/inbox")).json());

    expect(boardOf(body)).toEqual({
      ...emptyBoard,
      reply: [
        expectedCard({
          ...working,
          section: "working",
          reason: "background_finished",
          status: "裏の作業が終わり、続きを進めています",
        }),
      ],
    });
  });
  it("スレッドの判断待ちを畳み、未読のidleスレッドを数え、最新活動を全会話から取る", async () => {
    f.issue("i", 1, { state: "ready" });
    f.conversation("impl", { kind: "impl", issueId: "i" });
    f.conversation("old-design", { kind: "design", issueId: "i", lastActivityAt: 700 });
    f.conversation("t", {
      kind: "thread",
      parentConversationId: "impl",
      runState: "failed",
      stopReason: "error",
      lastActivityAt: 500,
    });
    f.event("t", 1, "error", { message: "失敗\n続き" });
    f.conversation("answer", { kind: "thread", parentConversationId: "impl", lastActivityAt: 400 });
    f.event("answer", 1, "assistant_text", { text: "回答" });
    f.conversation("closed-thread", {
      kind: "thread",
      parentConversationId: "impl",
      runState: "waiting_permission",
      closedAt: 1,
    });
    f.issueEvent("i", 1, "comment", { text: "更新" }, 800);
    expect(
      boardOf(inboxResponseSchema.parse(await (await f.request("/api/inbox")).json())),
    ).toEqual({
      ...emptyBoard,
      urgent: [
        expectedCard({
          key: "issue:i",
          kind: "issue",
          id: "i",
          title: "#1 i",
          sign: "decision",
          section: "decision",
          reason: "thread",
          status: "スレッド: 失敗: 失敗",
          notice: "失敗: 失敗",
          stage: "実装待ち",
          unread: true,
          threadAnswers: 1,
          lastActivityAt: 800,
          issue: { number: 1, state: "ready", stopReason: null },
        }),
      ],
    });
  });
  it("idleスレッドの未読回答は既読の位置を進めると件数と印が消える", async () => {
    f.conversation("c");
    f.conversation("t", { kind: "thread", parentConversationId: "c", closedAt: 1 });
    f.event("t", 1, "assistant_text", { text: "回答" });
    const urgent = async () =>
      boardOf(inboxResponseSchema.parse(await (await f.request("/api/inbox")).json())).urgent;
    expect(await urgent()).toEqual([expectedCard({ threadAnswers: 1, unread: true })]);
    f.db.update(conversations).set({ lastReadSeq: 1 }).where(eq(conversations.id, "t")).run();
    expect(await urgent()).toEqual([expectedCard({})]);
  });
  it("実装中のactivityは最新段階と今の番の最後のツールを使い未読にしない", async () => {
    f.issue("i", 1, { state: "implementing" });
    f.conversation("impl", { kind: "impl", issueId: "i", runState: "working" });
    f.conversation("a-later", { kind: "impl", issueId: "i", runState: "idle" });
    f.issueEvent("i", 1, "state_changed", { to: "implementing" }, 40);
    f.issueEvent("i", 2, "stage_changed", { stage: "review" }, 60);
    f.event("impl", 1, "user_message", { origin: "flow" }, 50);
    f.event("impl", 2, "tool_use", { name: "Read", input: { file_path: "/p/src/app.ts" } }, 70);
    expect(
      boardOf(inboxResponseSchema.parse(await (await f.request("/api/inbox")).json())).implementing,
    ).toEqual([
      expectedCard({
        key: "issue:i",
        kind: "issue",
        id: "i",
        title: "#1 i",
        ...working,
        section: "working",
        reason: "working",
        issue: { number: 1, state: "implementing", stopReason: null },
        activity: {
          stage: "review",
          stageLabel: "レビュー",
          stageStartedAt: 60,
          lastAction: "Read(src/app.ts)",
          lastActionAt: 70,
        },
      }),
    ]);
  });
  it("全体の自動フローを一時停止すると、ツリーのすべてのプロジェクトの flowPaused を真にする", async () => {
    f.db.insert(settings).values({ key: "flow_paused", value: true }).run();
    expect(
      projectsResponseSchema
        .parse(await (await f.request("/api/projects")).json())
        .projects.map(({ id, flowPaused }) => ({ id, flowPaused })),
    ).toEqual([
      { id: "p", flowPaused: true },
      { id: "q", flowPaused: true },
    ]);
  });
  it("ツリーは登録順・開始順・番号順で返し、解除したプロジェクトは全APIから除く", async () => {
    f.conversation("z");
    f.conversation("a");
    f.conversation("thread", { kind: "thread", parentConversationId: "a" });
    f.conversation("closed", { closedAt: 1 });
    f.issue("second", 2);
    f.issue("first", 1, { state: "draft" });
    f.issue("done", 3, { state: "done" });
    f.conversation("q-chat", { projectId: "q" });
    const urgentRow = (id: string, project: string) => ({
      key: `conversation:${id}`,
      kind: "conversation",
      id,
      project: { id: project, name: `project-${project}` },
      title: `会話: ${id}`,
      sign: "instruction",
      unread: false,
      issue: null,
    });
    const instruction = { sign: "instruction", unread: false };
    const qProject = {
      id: "q",
      name: "project-q",
      flowPaused: false,
      counts: { decision: 0, instruction: 1, working: 0 },
      conversations: [{ id: "q-chat", title: "q-chat", ...instruction }],
      issues: [],
      terminals: [],
    };
    expect(projectsResponseSchema.parse(await (await f.request("/api/projects")).json())).toEqual({
      homeTerminals: [],
      urgent: [urgentRow("z", "p"), urgentRow("q-chat", "q"), urgentRow("a", "p")],
      projects: [
        {
          id: "p",
          name: "project-p",
          flowPaused: false,
          counts: { decision: 0, instruction: 2, working: 0 },
          conversations: [
            { id: "z", title: "z", ...instruction },
            { id: "a", title: "a", ...instruction },
          ],
          issues: [
            {
              id: "first",
              number: 1,
              title: "first",
              state: "draft",
              sign: "draft",
              unread: false,
            },
            {
              id: "second",
              number: 2,
              title: "second",
              state: "triage",
              sign: "waiting",
              unread: false,
            },
          ],
          terminals: [],
        },
        qProject,
      ],
    });
    f.db.update(projects).set({ removedAt: 1 }).where(eq(projects.id, "p")).run();
    expect(projectsResponseSchema.parse(await (await f.request("/api/projects")).json())).toEqual({
      homeTerminals: [],
      urgent: [urgentRow("q-chat", "q")],
      projects: [qProject],
    });
    expect(
      boardOf(inboxResponseSchema.parse(await (await f.request("/api/inbox")).json())),
    ).toEqual({
      ...emptyBoard,
      urgent: [
        expectedCard({
          key: "conversation:q-chat",
          id: "q-chat",
          title: "会話: q-chat",
          project: { id: "q", name: "project-q" },
        }),
      ],
    });
    for (const id of ["p", "missing"]) {
      const response = await f.request(`/api/inbox?project=${id}`);
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 404,
        body: {
          error: {
            code: "not_found",
            message: "プロジェクトが見つかりません。読み直してください。",
          },
        },
      });
    }
  });
  it("識別子の大小にかかわらず登録した順にプロジェクトを返す", async () => {
    f.db
      .insert(projects)
      .values({ id: "a", name: "last", path: "/a", defaultBranch: "main" })
      .run();
    const empty = { flowPaused: false, counts: { decision: 0, instruction: 0, working: 0 } };
    expect(projectsResponseSchema.parse(await (await f.request("/api/projects")).json())).toEqual({
      homeTerminals: [],
      urgent: [],
      projects: [
        { id: "p", name: "project-p", ...empty, conversations: [], issues: [], terminals: [] },
        { id: "q", name: "project-q", ...empty, conversations: [], issues: [], terminals: [] },
        { id: "a", name: "last", ...empty, conversations: [], issues: [], terminals: [] },
      ],
    });
  });
  it.each([
    ["chat", null, "working", "reply", "応答", ""],
    ["triage", "triage", "working", "triage", "精査", ""],
    ["design", "design", "working", "design", "設計", ""],
    ["impl", "implementing", "working", "implement", "実装", ""],
    ["impl", "implementing", "working", "review", "レビュー", ""],
    ["impl", "implementing", "working", "pr", "PR", ""],
    ["impl", "implementing", "working", "ci", "CI 待ち", ""],
    ["impl", "implementing", "working", "merge", "merge", ""],
    ["chat", null, "idle", "reply", "応答", "回答"],
    ["triage", "triage", "stopped", "triage", "精査", "止めました"],
    ["design", "design", "idle", "design", "設計", "回答"],
    ["impl", "implementing", "idle", "implement", "実装", "回答"],
  ] as const)(
    "プロジェクトのボードの %s/%s/%s/%s のカードは activity と状況の文を返す",
    async (kind, state, runState, stage, stageLabel, status) => {
      if (state !== null) {
        f.issue("i", 1, { state });
        f.issueEvent(
          "i",
          1,
          "state_changed",
          stateChangedSchema.parse({
            from: state === "triage" ? "draft" : state === "design" ? "triage" : "ready",
            to: state,
            stopReason: null,
            detail: null,
            cause:
              state === "triage"
                ? "confirm"
                : state === "design"
                  ? "triage_reported"
                  : "impl_started",
          }),
          40,
        );
        if (["review", "pr", "ci", "merge"].includes(stage))
          f.issueEvent("i", 2, "stage_changed", { stage }, 60);
      }
      f.conversation("c", {
        kind,
        issueId: state === null ? null : "i",
        runState,
        stopReason: runState === "stopped" ? "user" : null,
        lastSeq: runState === "working" ? 2 : 4,
      });
      record(
        f,
        "c",
        1,
        { type: "user_message", payload: { origin: "developer", text: "依頼", images: [] } },
        20,
      );
      record(
        f,
        "c",
        2,
        {
          type: "tool_use",
          payload: {
            tool_use_id: "tool-1",
            parent_tool_use_id: null,
            name: "Bash",
            input: { command: "vp test" },
          },
        },
        70,
      );
      if (runState !== "working") {
        record(
          f,
          "c",
          3,
          { type: "assistant_text", payload: { text: "回答", parent_tool_use_id: null } },
          80,
        );
        record(
          f,
          "c",
          4,
          runState === "stopped"
            ? { type: "stopped", payload: { reason: "user" } }
            : {
                type: "turn_end",
                payload: {
                  subtype: "success",
                  usage: {
                    input_tokens: 1,
                    output_tokens: 1,
                    cache_creation_input_tokens: 0,
                    cache_read_input_tokens: 0,
                  },
                  cost_usd: 0,
                  duration_ms: 1,
                  permission_denials: 0,
                },
              },
          90,
        );
      }
      const activity =
        runState === "working"
          ? {
              stage,
              stageLabel,
              stageStartedAt:
                state === null ? 20 : ["review", "pr", "ci", "merge"].includes(stage) ? 60 : 40,
              lastAction: "Bash(vp test)",
              lastActionAt: 70,
            }
          : null;
      const placement =
        runState === "working"
          ? { sign: "working" as const, section: "working" as const, reason: "working" as const }
          : runState === "stopped"
            ? {
                sign: "instruction" as const,
                section: "instruction" as const,
                reason: "stopped_by_user" as const,
              }
            : {
                sign: "instruction" as const,
                section: "instruction" as const,
                reason: "turn_ended" as const,
              };
      const stageNames = { triage: "精査", design: "設計", implementing: "実装中" };
      const response = await f.request("/api/inbox?project=p");
      const body = inboxResponseSchema.parse(await response.json());
      expect({
        status: response.status,
        cards: body.columns.flatMap(({ name, cards }) => cards.map((card) => ({ name, card }))),
      }).toEqual({
        status: 200,
        cards: [
          {
            name:
              runState !== "working"
                ? "urgent"
                : state === null
                  ? "reply"
                  : state === "implementing"
                    ? "implementing"
                    : "prepare",
            card: expectedCard({
              ...placement,
              ...(state === null
                ? { key: "conversation:c", title: "会話: c" }
                : {
                    key: "issue:i",
                    kind: "issue",
                    id: "i",
                    title: "#1 i",
                    issue: { number: 1, state, stopReason: null },
                  }),
              status,
              notice: runState === "working" || runState === "stopped" ? "" : status,
              stage: runState === "working" ? null : state === null ? "応答" : stageNames[state],
              unread: runState !== "working",
              lastActivityAt: 100,
              activity,
            }),
          },
        ],
      });
    },
  );
  it("最後の発言を使い、閉じたスレッドの更新も経過に反映する", async () => {
    f.conversation("c", { lastSeq: 5 });
    f.event("c", 1, "assistant_text", { text: "前の番" });
    f.event("c", 2, "turn_end");
    f.event("c", 3, "user_message", { origin: "developer" });
    f.event("c", 4, "assistant_text", { text: "最新の発言\n二行目" });
    f.event("c", 5, "turn_end");
    f.conversation("t", {
      kind: "thread",
      parentConversationId: "c",
      closedAt: 200,
      lastActivityAt: 300,
    });
    expect(
      boardOf(inboxResponseSchema.parse(await (await f.request("/api/inbox")).json())).urgent,
    ).toEqual([
      expectedCard({
        status: "最新の発言",
        notice: "最新の発言",
        unread: true,
        lastActivityAt: 300,
      }),
    ]);
  });
  it("停止前の担当の会話から利用枠の戻る時刻を使い、無いときは再試行を案内する", async () => {
    f.issue("i", 1, { state: "stopped", stopReason: "usage_limit" });
    f.issueEvent("i", 1, "state_changed", { from: "design", to: "stopped" });
    f.conversation("design", { issueId: "i", kind: "design", resetsAt: 1000 });
    f.conversation("impl", { issueId: "i", kind: "impl", resetsAt: 2000 });
    const expected = expectedCard({
      key: "issue:i",
      kind: "issue",
      id: "i",
      title: "#1 i",
      sign: "decision",
      section: "decision",
      reason: "usage_limit",
      status: "利用枠切れで停止 (12:34 に再開)",
      notice: "利用枠を使い切りました。12:34 に自動で再開します",
      stage: "設計で停止",
      issue: { number: 1, state: "stopped", stopReason: "usage_limit" },
    });
    const urgent = async () =>
      boardOf(inboxResponseSchema.parse(await (await f.request("/api/inbox")).json())).urgent;
    expect(await urgent()).toEqual([expected]);
    f.db.update(conversations).set({ resetsAt: null }).where(eq(conversations.id, "design")).run();
    expect(await urgent()).toEqual([
      {
        ...expected,
        status: "利用枠切れで停止 (15 分ごとに再開を試みる)",
        notice: "利用枠を使い切りました。15 分ごとに再開を試みます",
      },
    ]);
  });
  it("実装待ちの理由を子・依存・親設計・一時停止・対象段階・空きの順で返す", async () => {
    f.issue("parent", 1, { state: "design" });
    f.issue("dep-low", 2);
    f.issue("dep-high", 3);
    f.issue("child", 4, { state: "ready" });
    f.issue("child-member", 5, { parentId: "child" });
    f.issue("dependency", 6, { state: "ready", parentId: "parent" });
    f.db
      .insert(issueDependencies)
      .values([
        { issueId: "dependency", dependsOnId: "dep-high" },
        { issueId: "dependency", dependsOnId: "dep-low" },
      ])
      .run();
    f.issue("parent-wait", 7, { state: "ready", parentId: "parent" });
    f.issue("slot", 8, { state: "ready" });
    const ready = async () =>
      inboxResponseSchema
        .parse(await (await f.request("/api/inbox?project=p")).json())
        .columns.find((c) => c.name === "waiting")?.cards;
    const summary = (
      id: string,
      number: number,
      status: string,
      children: { closed: number; total: number } | null = null,
    ) =>
      expectedCard({
        key: `issue:${id}`,
        kind: "issue",
        id,
        title: `#${number} ${id}`,
        sign: "waiting",
        section: null,
        reason: null,
        status,
        stage: null,
        lastActivityAt: 10,
        children,
        issue: { number, state: "ready", stopReason: null },
      });
    const expected = [
      summary("slot", 8, "実装の空きを待つ"),
      summary("parent-wait", 7, "親 #1 の設計を待つ"),
      summary("dependency", 6, "#2 の完了を待つ"),
      summary("child", 4, "子の完了を待つ", { closed: 0, total: 1 }),
    ];
    expect(await ready()).toEqual(expected);
    f.db.insert(settings).values({ key: "flow_paused", value: true }).run();
    expect(await ready()).toEqual(
      expected.map((r) =>
        r.id === "slot" ? { ...r, status: "自動フローを一時停止しています" } : r,
      ),
    );
    f.db.delete(settings).run();
    f.db.update(projects).set({ autoStages: [] }).where(eq(projects.id, "p")).run();
    expect(await ready()).toEqual(
      expected.map((r) => (r.id === "slot" ? { ...r, status: "自動で処理しない段階です" } : r)),
    );
  });
  it("完了・取り下げのカードは消していない残した worktree だけを持つ", async () => {
    f.issue("done", 1, { state: "done" });
    f.issue("withdrawn", 2, { state: "withdrawn" });
    f.db
      .insert(worktrees)
      .values([
        { id: "w", projectId: "p", path: "/p/w", branch: "w", origin: "flow" },
        {
          id: "removed",
          projectId: "p",
          path: "/p/removed",
          branch: "r",
          origin: "flow",
          removedAt: 1,
        },
      ])
      .run();
    f.issueEvent("done", 1, "worktree_kept", { worktreeId: "w" });
    f.issueEvent("withdrawn", 1, "worktree_kept", { worktreeId: "removed" });
    const board = boardOf(
      inboxResponseSchema.parse(await (await f.request("/api/inbox?project=p")).json()),
    );
    const closed = (id: string, number: number, state: "done" | "withdrawn") =>
      expectedCard({
        key: `issue:${id}`,
        kind: "issue",
        id,
        title: `#${number} ${id}`,
        sign: state,
        section: null,
        reason: null,
        stage: null,
        issue: { number, state, stopReason: null },
      });
    expect(board.done).toEqual([
      closed("withdrawn", 2, "withdrawn"),
      { ...closed("done", 1, "done"), keptWorktree: { id: "w", path: "/p/w" } },
    ]);
  });
  it("DBの取得に失敗したときはJSONのinternalを返す", async () => {
    f.sqlite.exec("DROP TABLE questions");
    f.conversation("c");
    const response = await f.request("/api/inbox");
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 500,
      body: {
        error: { code: "internal", message: "一覧を取得できませんでした。読み直してください。" },
      },
    });
  });
  it.each([
    { tool: "Read", field: "file_path", target: "src/config.ts", length: "短い" },
    {
      tool: "Read",
      field: "file_path",
      target: "config/application-application-application-application-production.env",
      length: "60字を超える",
    },
    {
      tool: "Read",
      field: "file_path",
      target: `config/application-application-application-application-production.env/${"additional/".repeat(14)}end`,
      length: "通知120字を超える",
    },
  ])(
    "許可通知の $tool の $length 対象は入力を保ち最終通知だけを整形する",
    async ({ tool, field, target }) => {
      const value = `/p/${target}`;
      const input = { [field]: value };
      f.conversation("c", { runState: "waiting_permission" });
      record(f, "c", 1, {
        type: "permission_request",
        payload: { request_id: "permission-1", tool_name: tool, input },
      });
      f.conversation("w", { runState: "working" });
      record(
        f,
        "w",
        1,
        { type: "user_message", payload: { origin: "developer", text: "依頼", images: [] } },
        20,
      );
      record(
        f,
        "w",
        2,
        {
          type: "tool_use",
          payload: { tool_use_id: "tool-1", parent_tool_use_id: null, name: tool, input },
        },
        30,
      );
      const notice = `許可の確認: ${tool}(${target})`;
      const action = `${tool}(${target})`;
      const response = await f.request("/api/inbox");
      expect({
        status: response.status,
        body: boardOf(inboxResponseSchema.parse(await response.json())),
      }).toEqual({
        status: 200,
        body: {
          ...emptyBoard,
          urgent: [
            expectedCard({
              sign: "decision",
              section: "decision",
              reason: "permission",
              status: `許可の確認: ${tool}`,
              notice: notice.length > 120 ? `${notice.slice(0, 120)}…` : notice,
              unread: true,
            }),
          ],
          reply: [
            expectedCard({
              key: "conversation:w",
              id: "w",
              title: "会話: w",
              ...working,
              section: "working",
              reason: "working",
              activity: {
                stage: "reply",
                stageLabel: "応答",
                stageStartedAt: 20,
                lastAction: action.length > 60 ? `${action.slice(0, 60)}…` : action,
                lastActionAt: 30,
              },
            }),
          ],
        },
      });
    },
  );
  it.each(["mcp__server__list"])(
    "対象の無い許可 %s は対象を付けずworkingのツール名も保つ",
    async (tool) => {
      const input = {
        command: "unrelated",
        file_path: "/p/unrelated",
        pattern: "unrelated",
        description: "unrelated",
      };
      f.conversation("c", { runState: "waiting_permission" });
      record(f, "c", 1, {
        type: "permission_request",
        payload: { request_id: "permission-1", tool_name: tool, input },
      });
      f.conversation("w", { runState: "working" });
      record(
        f,
        "w",
        1,
        {
          type: "tool_use",
          payload: { tool_use_id: "tool-1", parent_tool_use_id: null, name: tool, input },
        },
        30,
      );
      expect(
        boardOf(inboxResponseSchema.parse(await (await f.request("/api/inbox")).json())),
      ).toEqual({
        ...emptyBoard,
        urgent: [
          expectedCard({
            sign: "decision",
            section: "decision",
            reason: "permission",
            status: `許可の確認: ${tool}`,
            notice: `許可の確認: ${tool}`,
            unread: true,
          }),
        ],
        reply: [
          expectedCard({
            key: "conversation:w",
            id: "w",
            title: "会話: w",
            ...working,
            section: "working",
            reason: "working",
            activity: {
              stage: "reply",
              stageLabel: "応答",
              stageStartedAt: 0,
              lastAction: "list",
              lastActionAt: 30,
            },
          }),
        ],
      });
    },
  );
});

function record(
  f: ReturnType<typeof inboxFixture>,
  id: string,
  seq: number,
  event: unknown,
  at = 100,
) {
  const parsed = eventSchema.parse(event);
  f.event(id, seq, parsed.type, parsed.payload, at);
}

describe("裏の作業を待つ issue の行", () => {
  const f = inboxFixture();
  it("（US-078）担当の会話に待っている内訳が保存されている issue は、作業中に内訳を添えて返す", async () => {
    f.issue("i", 43, { state: "implementing" });
    f.conversation("impl", {
      kind: "impl",
      issueId: "i",
      runState: "idle",
      lastSeq: 2,
      backgroundWait: JSON.stringify({
        tasks: [{ kind: "command", alive: true, started_at: 10, last_activity_at: null }],
      }),
    });
    f.event("impl", 1, "user_message", { origin: "flow", text: "実装して" });
    f.event("impl", 2, "turn_end");

    const body = inboxResponseSchema.parse(await (await f.request("/api/inbox")).json());

    expect(boardOf(body).implementing).toEqual([
      expectedCard({
        key: "issue:i",
        kind: "issue",
        id: "i",
        title: "#43 i",
        ...working,
        section: "working",
        reason: "background_waiting",
        status: "裏の作業を待っています: コマンド 1 件",
        activity: {
          stage: "implement",
          stageLabel: "実装",
          stageStartedAt: 100,
          lastAction: "応答を作成中",
          lastActionAt: null,
        },
        waitingAlive: true,
        issue: { number: 43, state: "implementing", stopReason: null },
      }),
    ]);
  });

  const task = (counted: "alive" | "child") => ({
    task_id: counted === "alive" ? "impl" : "build",
    task_type: counted === "alive" ? "local_agent" : "local_bash",
    subagent_type: null,
    parent_task_id: counted === "alive" ? null : "impl",
    description: "",
    counted,
    started_at: 10,
    last_activity_at: 10,
  });
  const tasks = (...counted: ("alive" | "child")[]) => ({
    type: "background_tasks",
    payload: { tasks: counted.map(task) },
  });
  const message = (origin: "flow" | "developer") => ({
    type: "user_message",
    payload: {
      text: origin === "flow" ? "実装して" : "この wasm はリポジトリに入れるの？",
      images: [],
      origin,
    },
  });
  const reply = (parent: string | null = null) => ({
    type: "assistant_text",
    payload: { text: "答え", parent_tool_use_id: parent },
  });
  const end = {
    type: "turn_end",
    payload: {
      subtype: "success",
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      cost_usd: 0,
      duration_ms: 0,
      permission_denials: 0,
    },
  };
  const subagentEnded = {
    type: "subagent_ended",
    payload: {
      task_id: "agent",
      run_id: null,
      agent_tool_use_id: "agent",
      status: "completed",
      summary: "",
      truncated: false,
      usage: null,
    },
  };
  const subagentStarted = {
    type: "subagent_started",
    payload: {
      task_id: "agent",
      run_id: null,
      agent_tool_use_id: "agent",
      tool_use_id: null,
      background: true,
      description: "",
      subagent_type: null,
      prompt: null,
      prompt_truncated: false,
    },
  };
  const subagentToolUse = {
    type: "tool_use",
    payload: { tool_use_id: "t", name: "Bash", input: {}, parent_tool_use_id: "agent" },
  };
  const subagentToolResult = {
    type: "tool_result",
    payload: {
      tool_use_id: "t",
      is_error: false,
      content: "",
      truncated: false,
      bytes: 0,
      parent_tool_use_id: "agent",
    },
  };
  const subagentDiff = {
    type: "diff",
    payload: {
      tool_use_id: "t",
      path: "a.ts",
      change: "edit",
      hunks: [],
      truncated: false,
      parent_tool_use_id: "agent",
    },
  };
  type Stage = {
    kind: "triage" | "design" | "impl";
    state: "triage" | "design" | "implementing";
    column: "prepare" | "implementing";
  };
  const implementingStage: Stage = { kind: "impl", state: "implementing", column: "implementing" };
  const issueAt = (stage: Stage, events: unknown[], backgroundWait: string | null) => {
    f.issue("i", 43, { state: stage.state });
    f.conversation("c", {
      kind: stage.kind,
      issueId: "i",
      runState: "idle",
      lastSeq: events.length,
      backgroundWait,
    });
    events.forEach((event, index) => record(f, "c", index + 1, event));
  };
  const implementing = (events: unknown[], backgroundWait: string | null) =>
    issueAt(implementingStage, events, backgroundWait);
  const board = async () =>
    boardOf(inboxResponseSchema.parse(await (await f.request("/api/inbox")).json()));

  it("（US-078）裏の作業を待っている issue の AI に開発者が話しかけ、AI が答えて番を終えても、裏の作業が生きているあいだは、issue は一覧の作業中に出る", async () => {
    implementing(
      [
        message("flow"),
        tasks("alive"),
        end,
        message("developer"),
        reply(),
        end,
        reply("agent"),
        tasks("alive", "child"),
      ],
      JSON.stringify({
        tasks: [{ kind: "subagent", alive: true, started_at: 10, last_activity_at: 100 }],
      }),
    );

    expect((await board()).implementing).toEqual([
      expectedCard({
        key: "issue:i",
        kind: "issue",
        id: "i",
        title: "#43 i",
        ...working,
        section: "working",
        reason: "background_waiting",
        status: "裏の作業を待っています: サブエージェント 1 体",
        activity: {
          stage: "implement",
          stageLabel: "実装",
          stageStartedAt: 100,
          lastAction: "応答を作成中",
          lastActionAt: null,
        },
        waitingAlive: true,
        issue: { number: 43, state: "implementing", stopReason: null },
      }),
    ]);
  });

  it("反応しない裏の作業だけが残る issue は、開発者の発言で始まった番が終わると指示待ちに出る", async () => {
    implementing(
      [message("flow"), tasks("alive"), end, message("developer"), reply(), end],
      JSON.stringify({
        tasks: [{ kind: "subagent", alive: false, started_at: 10, last_activity_at: 10 }],
      }),
    );

    const { urgent, implementing: implementingCards } = await board();

    expect({ urgent, implementing: implementingCards }).toEqual({
      urgent: [
        expectedCard({
          key: "issue:i",
          kind: "issue",
          id: "i",
          title: "#43 i",
          sign: "instruction",
          stage: "実装中",
          section: "instruction",
          reason: "turn_ended",
          status: "答え",
          notice: "答え",
          unread: true,
          issue: { number: 43, state: "implementing", stopReason: null },
        }),
      ],
      implementing: [],
    });
  });

  it.each([
    implementingStage,
    { kind: "triage", state: "triage", column: "prepare" },
    { kind: "design", state: "design", column: "prepare" },
  ] satisfies Stage[])(
    "自動フローの番が起動した裏の作業の終わりで始まった番が終わった $state の issue は、そのまえに開発者が話しかけていても指示待ちに出ない",
    async (stage) => {
      issueAt(
        stage,
        [
          message("flow"),
          tasks("alive"),
          end,
          message("developer"),
          reply(),
          end,
          subagentStarted,
          subagentToolUse,
          subagentToolResult,
          subagentDiff,
          subagentEnded,
          reply("agent"),
          tasks(),
          reply(),
          tasks("alive"),
          reply(),
          end,
          tasks(),
          reply(),
          end,
        ],
        null,
      );

      expect((await board())[stage.column]).toEqual([
        expectedCard({
          key: "issue:i",
          kind: "issue",
          id: "i",
          title: "#43 i",
          sign: "waiting",
          stage: null,
          section: "working",
          reason: "flow_waiting",
          status: "開始を待っています",
          issue: { number: 43, state: stage.state, stopReason: null },
        }),
      ]);
    },
  );
});

describe("プロジェクトのボード", () => {
  const f = inboxFixture({ closedShown: 1 });
  it("（US-003）プロジェクトのボードは下書きを左端に足し、優先度順に並べ、完了と取り下げを閉じた順に混ぜて上限の枚数に畳む", async () => {
    f.issue("draft", 1, { state: "draft" });
    f.issue("low", 2, { state: "triage", priority: "low" });
    f.issue("high", 3, { state: "triage", priority: "high" });
    f.issue("done", 4, { state: "done", closedAt: 1 });
    f.issue("withdrawn", 5, { state: "withdrawn", closedAt: 2 });
    f.issue("other", 1, { projectId: "q", state: "ready" });
    const issueCard = (
      id: string,
      number: number,
      state: "draft" | "triage" | "done" | "withdrawn",
      patch: Parameters<typeof expectedCard>[0] = {},
    ) =>
      expectedCard({
        key: `issue:${id}`,
        kind: "issue",
        id,
        title: `#${number} ${id}`,
        sign: state === "triage" ? "waiting" : state,
        section: null,
        reason: null,
        stage: null,
        lastActivityAt: 10,
        issue: { number, state, stopReason: null },
        ...patch,
      });
    const waiting = {
      section: "working" as const,
      reason: "flow_waiting" as const,
      status: "開始を待っています",
    };
    const closed = [
      issueCard("withdrawn", 5, "withdrawn", { closedAt: 2 }),
      issueCard("done", 4, "done", { closedAt: 1 }),
    ];
    const board = async (query: string) =>
      inboxResponseSchema
        .parse(await (await f.request(`/api/inbox?project=p${query}`)).json())
        .columns.map(({ name, total, cards }) => [name, total, cards]);
    const expected = (shown: number) => [
      ["draft", 1, [issueCard("draft", 1, "draft")]],
      ["urgent", 0, []],
      ["reply", 0, []],
      [
        "prepare",
        2,
        [
          issueCard("high", 3, "triage", { ...waiting, priority: "high" }),
          issueCard("low", 2, "triage", { ...waiting, priority: "low" }),
        ],
      ],
      ["waiting", 0, []],
      ["implementing", 0, []],
      ["done", 2, closed.slice(0, shown)],
    ];
    expect(await board("")).toEqual(expected(1));
    expect(await board("&closed=all")).toEqual(expected(2));
  });
});
