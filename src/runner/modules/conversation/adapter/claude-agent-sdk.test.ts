import { expect, it } from "vite-plus/test";
import { ClaudeAgentSdk, type QueryLike } from "./claude-agent-sdk";
import { AsyncQueue } from "../../../../shared/async-queue";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { OpenParams } from "../domain/agent-port";
import { recapRead } from "../../recap/adapter/recap-tool";
import { createDecisionFileStore } from "../../../../shared/recap/decision-file-store";

it.each(["success", "startup", "stream", "result"] as const)(
  "complete の %s をResultで返し作成済み実行を閉じる",
  async (mode) => {
    let closed = 0;
    const sdk = new ClaudeAgentSdk({
      query: () => {
        if (mode === "startup") throw new Error("起動失敗");
        return {
          async *[Symbol.asyncIterator]() {
            if (mode === "stream") throw new Error("受信失敗");
            yield {
              type: "assistant",
              uuid: "a",
              message: { content: [{ type: "text", text: "要約" }] },
            };
            yield {
              type: "result",
              subtype: mode === "result" ? "error_during_execution" : "success",
              usage: { input_tokens: 12, output_tokens: 34 },
              errors: ["API失敗"],
            };
          },
          interrupt: () => Promise.resolve(),
          stopTask: () => Promise.resolve(),
          supportedCommands: () => Promise.resolve([]),
          close: () => {
            closed++;
          },
        };
      },
      forkSession: () => Promise.resolve({ sessionId: "fork" }),
    });
    const result = await sdk.complete({
      purpose: "summary",
      model: "haiku",
      prompt: "要約して",
      system: "system",
      title: "題名",
    });
    expect({ result: result.isOk() ? result.value : result.error, closed }).toEqual({
      result:
        mode === "success"
          ? { text: "要約", inputTokens: 12, outputTokens: 34 }
          : {
              message: mode === "startup" ? "起動失敗" : mode === "stream" ? "受信失敗" : "API失敗",
            },
      closed: mode === "startup" ? 0 : 1,
    });
  },
);

it("SDK の実行で再開設定と保存期間を渡し、入力・質問・許可・バックグラウンド停止を通す", async () => {
  const captured: { prompt?: AsyncIterable<SDKUserMessage>; options?: Options } = {};
  const messages = new AsyncQueue<unknown>();
  const actions: string[] = [];
  const requests: unknown[] = [];
  const query: QueryLike = {
    [Symbol.asyncIterator]: () => messages[Symbol.asyncIterator](),
    interrupt: () => {
      actions.push("interrupt");
      return Promise.resolve();
    },
    stopTask: (id) => {
      actions.push(id);
      return Promise.resolve();
    },
    supportedCommands: () =>
      Promise.resolve([
        { name: "dev-spec", description: "設計", argumentHint: "<file>", aliases: ["spec"] },
      ]),
    close: () => messages.close(),
  };
  const sdk = new ClaudeAgentSdk({
    query: (args) => {
      captured.prompt = args.prompt as AsyncIterable<SDKUserMessage>;
      captured.options = args.options;
      return query;
    },
    forkSession: () => Promise.resolve({ sessionId: "fork" }),
  });
  const params: OpenParams = {
    sessionId: "session",
    resume: true,
    cwd: "/repo",
    model: null,
    permissionMode: "bypassPermissions",
    appendSystemPrompt: "追加",
    additionalDirectories: ["/project"],
    appTools: [],
    context: { conversationId: "c", projectId: "p", issueId: null },
    onQuestion: () => Promise.resolve({ 方針: "A" }),
    onPermission: (request) => {
      requests.push(request);
      return Promise.resolve({ behavior: "deny", message: "不要" });
    },
  };
  const session = sdk.open(params);
  session.send({ text: "hello", images: [] });
  expect(await captured.prompt?.[Symbol.asyncIterator]().next()).toEqual({
    done: false,
    value: {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "hello" }] },
      parent_tool_use_id: null,
      session_id: "session",
      origin: { kind: "human" },
    },
  });
  expect({
    resume: captured.options?.resume,
    cwd: captured.options?.cwd,
    additionalDirectories: captured.options?.additionalDirectories,
    settings: captured.options?.settings,
    settingSources: captured.options?.settingSources,
    systemPrompt: captured.options?.systemPrompt,
    forwardSubagentText: captured.options?.forwardSubagentText,
  }).toEqual({
    resume: "session",
    cwd: "/repo",
    additionalDirectories: ["/project"],
    settings: { cleanupPeriodDays: 36500 },
    settingSources: undefined,
    systemPrompt: { type: "preset", preset: "claude_code", append: "追加" },
    forwardSubagentText: true,
  });
  const canUseTool = captured.options?.canUseTool;
  if (!canUseTool) throw new Error("許可の受け口なし");
  const requestOptions = {
    signal: new AbortController().signal,
    toolUseID: "request",
    requestId: "request",
  };
  expect(
    await canUseTool(
      "AskUserQuestion",
      { questions: [{ question: "方針", header: "方針", options: [], multiSelect: false }] },
      requestOptions,
    ),
  ).toEqual({
    behavior: "allow",
    updatedInput: {
      questions: [{ question: "方針", header: "方針", options: [], multiSelect: false }],
      answers: { 方針: "A" },
    },
  });
  expect(
    await canUseTool(
      "Bash",
      { command: "ls" },
      {
        ...requestOptions,
        requestId: "control-id",
        title: "コマンドの実行",
        decisionReason: "確認のルール",
        blockedPath: "/repo",
      },
    ),
  ).toEqual({
    behavior: "deny",
    message: "不要",
  });
  expect(requests).toEqual([
    {
      requestId: "control-id",
      toolName: "Bash",
      input: { command: "ls" },
      title: "コマンドの実行",
      reason: "確認のルール",
      blockedPath: "/repo",
    },
  ]);
  messages.push({ type: "system", subtype: "task_started", task_id: "task" });
  messages.push({
    type: "assistant",
    uuid: "a",
    message: { content: [{ type: "text", text: "done" }] },
  });
  const iterator = session.output[Symbol.asyncIterator]();
  await iterator.next();
  await iterator.next();
  await session.interrupt();
  expect(actions).toEqual(["interrupt", "task"]);
  expect(await session.commands()).toEqual([{ name: "dev-spec", description: "設計" }]);
  session.close();
});

it("確認なしで使わせるアプリのツールだけを options.allowedTools に渡す", () => {
  let options: Options | undefined;
  const messages = new AsyncQueue<unknown>();
  const sdk = new ClaudeAgentSdk({
    query: (args) => {
      options = args.options;
      return {
        [Symbol.asyncIterator]: () => messages[Symbol.asyncIterator](),
        interrupt: () => Promise.resolve(),
        stopTask: () => Promise.resolve(),
        supportedCommands: () => Promise.resolve([]),
        close: () => messages.close(),
      };
    },
    forkSession: () => Promise.resolve({ sessionId: "fork" }),
  });
  const session = sdk.open({
    sessionId: "session",
    resume: false,
    cwd: "/repo",
    model: null,
    permissionMode: "default",
    appendSystemPrompt: "",
    appTools: [
      recapRead(
        { get: () => undefined, chapters: () => [] },
        createDecisionFileStore({ directory: "/data", exists: () => true }),
      ),
      {
        name: "issue_get",
        description: "issue を読む",
        input: {},
        alwaysLoad: false,
        handler: () => Promise.resolve({ text: "", isError: false }),
      },
    ],
    context: { conversationId: "c", projectId: "p", issueId: null },
    onQuestion: () => Promise.resolve({}),
    onPermission: () => Promise.resolve({ behavior: "allow" }),
  });
  expect(options?.allowedTools).toEqual(["mcp__sukuna__recap_read"]);
  session.close();
});

it("バックグラウンドのタスクだけを止める操作は、番を止めずに活動のタスクごとに stopTask を呼ぶ", async () => {
  const messages = new AsyncQueue<unknown>();
  const actions: string[] = [];
  const sdk = new ClaudeAgentSdk({
    query: () => ({
      [Symbol.asyncIterator]: () => messages[Symbol.asyncIterator](),
      interrupt: () => {
        actions.push("interrupt");
        return Promise.resolve();
      },
      stopTask: (id) => {
        actions.push(id);
        return Promise.resolve();
      },
      supportedCommands: () => Promise.resolve([]),
      close: () => messages.close(),
    }),
    forkSession: () => Promise.resolve({ sessionId: "fork" }),
  });
  const session = sdk.open({
    sessionId: "session",
    resume: false,
    cwd: "/repo",
    model: null,
    permissionMode: "bypassPermissions",
    appendSystemPrompt: "",
    appTools: [],
    context: { conversationId: "c", projectId: "p", issueId: null },
    onQuestion: () => Promise.resolve({}),
    onPermission: () => Promise.resolve({ behavior: "allow" }),
  });
  messages.push({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [
      { task_id: "agent", task_type: "local_agent", description: "レビュー" },
      { task_id: "watch", task_type: "local_bash", description: "監視", ambient: true },
    ],
  });
  const iterator = session.output[Symbol.asyncIterator]();
  for (let index = 0; index < 3; index++) await iterator.next();

  await session.stopBackgroundTasks();

  expect(actions).toEqual(["agent"]);
  session.close();
});

it.each(["listed", "failed", "timeout"] as const)(
  "一覧だけを取る呼び出しは、cwd で開いた query の supportedCommands() を名前と説明で返し、%s でも close() する",
  async (mode) => {
    const captured: { prompt?: unknown; options?: Options } = {};
    const timers: { ms: number; fire: () => void | Promise<void> }[] = [];
    let closed = 0;
    const sdk = new ClaudeAgentSdk(
      {
        query: (args) => {
          captured.prompt = args.prompt;
          captured.options = args.options;
          return {
            [Symbol.asyncIterator]: () => new AsyncQueue<unknown>()[Symbol.asyncIterator](),
            interrupt: () => Promise.resolve(),
            stopTask: () => Promise.resolve(),
            supportedCommands: () =>
              mode === "listed"
                ? Promise.resolve([
                    { name: "dev-spec", description: "設計ループ (user)", argumentHint: "" },
                  ])
                : mode === "failed"
                  ? Promise.reject(new Error("起動に失敗しました"))
                  : new Promise(() => {}),
            close: () => {
              closed++;
            },
          };
        },
        forkSession: () => Promise.resolve({ sessionId: "fork" }),
      },
      undefined,
      {
        now: () => 0,
        setTimeout: (fire, ms) => {
          timers.push({ ms, fire });
          return () => {};
        },
      },
    );
    const pending = sdk.commands({ cwd: "/repo" });
    await Promise.resolve();
    if (mode === "timeout") await timers[0]?.fire();
    const result = await pending;
    expect({
      result: result.isOk() ? result.value : result.error,
      cwd: captured.options?.cwd,
      permissionMode: captured.options?.permissionMode,
      skip: captured.options?.allowDangerouslySkipPermissions,
      streamed: typeof captured.prompt === "object",
      timeout: timers.map(({ ms }) => ms),
      closed,
    }).toEqual({
      result:
        mode === "listed"
          ? [{ name: "dev-spec", description: "設計ループ (user)" }]
          : { message: mode === "failed" ? "起動に失敗しました" : "30 秒たっても届きませんでした" },
      cwd: "/repo",
      permissionMode: "bypassPermissions",
      skip: true,
      streamed: true,
      timeout: [30_000],
      closed: 1,
    });
  },
);
