import { historyInstructions } from "../domain/history-instructions";
import { ScriptedAgent } from "./scripted-agent";
import { startRunnerApp } from "../../../app";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import { testEnvironment } from "../../../../test/directories";
import { expectTimelineGuidance } from "../../../../test/timeline-guidance";
import type { LogEntry } from "../../../../shared/log";
import { ManualClock } from "../../../../test/manual-clock";
import { replayTimeline } from "../../../../shared/progress/timeline-replay";
import { TimelineReminders } from "../usecase/timeline-reminders";
import { describe, expect, it } from "vite-plus/test";
import { ClaudeAgentSdk, type QueryLike, type SdkApi } from "./claude-agent-sdk";
import { CliForkOutcomeUnknown, CliHistoryNotFound } from "../usecase/cli-history-port";
import { AsyncQueue } from "../../../../shared/async-queue";
import type {
  McpSdkServerConfigWithInstance,
  Options,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { OpenParams } from "../domain/agent-port";

type Transport = Parameters<McpSdkServerConfigWithInstance["instance"]["connect"]>[0];

it.each([
  { assistantError: {}, result: "Model unavailable", expected: "Model unavailable" },
  { assistantError: { error: "server_error" }, result: "", expected: "server_error" },
])(
  "ClaudeのHTTPエラーを $expected として警告ログに残す",
  async ({ assistantError, result, expected }) => {
    const home = createTempHome();
    const database = openMigratedDatabase(home);
    const output = new AsyncQueue<unknown>();
    const logs: LogEntry[] = [];
    const agent = new ClaudeAgentSdk({
      resolveSettings: async () => ({ effective: {} }),
      query: () => ({
        [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
        mcpServerStatus: async () => [],
        interrupt: async () => {},
        stopTask: async () => {},
        supportedCommands: async () => [],
        close: () => output.close(),
      }),
      forkSession: async () => ({ sessionId: "fork" }),
    });
    const runner = await startRunnerApp({
      database,
      agent,
      titleAgent: new ScriptedAgent({ rules: [] }),
      environment: testEnvironment(home),
      log: (entry) => logs.push(entry),
    });
    try {
      const { conversationId } = (
        await runner.runtime.start({
          projectId: "p",
          kind: "chat",
          title: "会話",
          cwd: home,
          message: "開始",
        })
      )._unsafeUnwrap();
      const conversationText = "会話の記録だけに残す本文";
      output.push({
        type: "assistant",
        uuid: "a",
        ...assistantError,
        message: { content: [{ type: "text", text: conversationText }] },
      });
      output.push({
        type: "result",
        subtype: "success",
        is_error: true,
        result,
        api_error_status: 503,
      });

      const detail = `${expected}\nHTTP 503`;
      await expect
        .poll(() =>
          runner.runtime.store.events(conversationId).some((event) => event.type === "turn_end"),
        )
        .toBe(true);
      expect(runner.runtime.store.get(conversationId)?.runState).toBe("failed");
      expect(runner.runtime.store.events(conversationId).at(-1)).toMatchObject({
        type: "stopped",
        payload: { reason: "api_error", detail },
      });
      expect(logs).toContainEqual(
        expect.objectContaining({
          conversation_id: conversationId,
          level: "warn",
          error: detail,
        }),
      );
      expect(JSON.stringify(logs)).not.toContain(conversationText);
    } finally {
      await runner.shutdown();
      database.close();
      removeTempHome(home);
    }
  },
);

it.each(["success", "startup", "stream", "result", "result-flag", "usage-limit"] as const)(
  "complete の %s をResultで返し作成済み実行を閉じる",
  async (mode) => {
    let closed = 0;
    const sdk = new ClaudeAgentSdk({
      query: () => {
        if (mode === "startup") throw new Error("起動失敗");
        return {
          async *[Symbol.asyncIterator]() {
            if (mode === "stream") throw new Error("受信失敗");
            if (mode === "usage-limit")
              yield { type: "rate_limit_event", rate_limit_info: { status: "rejected" } };
            yield {
              type: "assistant",
              uuid: "a",
              message: { content: [{ type: "text", text: "要約" }] },
            };
            yield {
              type: "result",
              subtype:
                mode === "result" || mode === "usage-limit" ? "error_during_execution" : "success",
              is_error: mode === "result" || mode === "result-flag" || mode === "usage-limit",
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
      provider: "claude",
      model: "small",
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
              kind:
                mode === "startup" || mode === "stream"
                  ? "connection"
                  : mode === "usage-limit"
                    ? "usage_limit"
                    : "execution",
            },
      closed: mode === "startup" ? 0 : 1,
    });
  },
);

it("complete を会話から独立した記録なしの 1 番の呼び出しで行い、中断できる", async () => {
  let captured: Options | undefined;
  const source = new AbortController();
  let closed = false;
  const sdk = new ClaudeAgentSdk({
    query: ({ options }) => {
      captured = options;
      const messages = new AsyncQueue<unknown>();
      options?.abortController?.signal.addEventListener(
        "abort",
        () => {
          messages.push({
            type: "result",
            subtype: "error_during_execution",
            errors: ["中断した要約"],
          });
          messages.close();
        },
        { once: true },
      );
      return {
        [Symbol.asyncIterator]: () => messages[Symbol.asyncIterator](),
        interrupt: async () => {},
        stopTask: async () => {},
        supportedCommands: async () => [],
        close: () => {
          closed = true;
        },
      };
    },
    forkSession: async () => ({ sessionId: "unused" }),
  });
  const result = sdk.complete({
    purpose: "title",
    model: "small",
    provider: "claude",
    prompt: "題名を付けて",
    system: "system",
    title: "会話の題名を要約",
    signal: source.signal,
  });
  expect(captured).toMatchObject({
    model: "haiku",
    title: "会話の題名を要約",
    tools: [],
    settingSources: [],
    persistSession: false,
    maxTurns: 1,
    effort: "low",
  });
  source.abort();
  const settled = await result;
  expect({ error: settled.isErr() ? settled.error : undefined, closed }).toEqual({
    error: { message: "中断した要約" },
    closed: true,
  });
});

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
    provider: "claude",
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
  session.send({ text: "/context-probe", images: [], additionalContext: "Use the new worktree" });
  expect((await captured.prompt?.[Symbol.asyncIterator]().next())?.value).toMatchObject({
    message: { content: [{ type: "text", text: "/context-probe" }] },
  });
  const submit = captured.options?.hooks?.UserPromptSubmit?.[0]?.hooks[0];
  const onSubmit = (prompt: string) =>
    submit?.(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "session",
        transcript_path: "/transcript",
        cwd: "/repo",
        prompt,
      },
      undefined,
      { signal: new AbortController().signal },
    );
  expect(await onSubmit("hello")).toEqual({});
  expect(await onSubmit("/context-probe")).toEqual({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: "Use the new worktree",
    },
  });
  expect(await onSubmit("/context-probe")).toEqual({});
  expect({
    resume: captured.options?.resume,
    cwd: captured.options?.cwd,
    additionalDirectories: captured.options?.additionalDirectories,
    settings: captured.options?.settings,
    plugins: captured.options?.plugins,
    settingSources: captured.options?.settingSources,
    systemPrompt: captured.options?.systemPrompt,
    forwardSubagentText: captured.options?.forwardSubagentText,
  }).toEqual({
    resume: "session",
    cwd: "/repo",
    additionalDirectories: ["/project"],
    settings: { cleanupPeriodDays: 36500 },
    plugins: undefined,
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

it("ハーネスの版を渡す実行と一覧だけを取る呼び出しには、版のディレクトリをプラグインとして渡し、端末用の harness@harness を止める", async () => {
  const options: (Options | undefined)[] = [];
  const messages = new AsyncQueue<unknown>();
  const sdk = new ClaudeAgentSdk({
    query: (args) => {
      options.push(args.options);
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
  const harness = { path: "/state/harness/versions/abc" };
  const session = sdk.open({
    provider: "claude",
    sessionId: "session",
    resume: false,
    cwd: "/repo",
    model: null,
    permissionMode: "bypassPermissions",
    appendSystemPrompt: "",
    harness,
    appTools: [],
    context: { conversationId: "c", projectId: "p", issueId: null },
    onQuestion: () => Promise.resolve({}),
    onPermission: () => Promise.resolve({ behavior: "allow" }),
  });
  session.close();
  await sdk.commands({ cwd: "/repo", harness });

  const plugins = [{ type: "local", path: "/state/harness/versions/abc" }];
  const enabledPlugins = { "harness@harness": false };
  expect(
    options.map((option) => ({ plugins: option?.plugins, settings: option?.settings })),
  ).toEqual([
    { plugins, settings: { cleanupPeriodDays: 36500, enabledPlugins } },
    { plugins, settings: { enabledPlugins } },
  ]);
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
    provider: "claude",
    sessionId: "session",
    resume: false,
    cwd: "/repo",
    model: null,
    permissionMode: "default",
    appendSystemPrompt: "",
    appTools: [
      {
        name: "example_read",
        description: "確認の要らない架空のツール",
        input: {},
        alwaysLoad: true,
        autoAllow: true,
        handler: () => Promise.resolve({ text: "", isError: false }),
      },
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
  expect(options?.allowedTools).toEqual(["mcp__sukuna__example_read"]);
  session.close();
});

it("アプリのツールは最上位に余分なキーを付けた呼び出しを断ってハンドラを呼ばず、キーの揃った呼び出しはハンドラに渡す", async () => {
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
  const received: unknown[] = [];
  const session = sdk.open({
    provider: "claude",
    sessionId: "session",
    resume: false,
    cwd: "/repo",
    model: null,
    permissionMode: "default",
    appendSystemPrompt: "",
    appTools: [
      {
        name: "example_ask",
        description: "質問を渡す架空のツール",
        input: { text: z.string() },
        alwaysLoad: true,
        handler: (input) => {
          received.push(input);
          return Promise.resolve({ text: "渡しました", isError: false });
        },
      },
    ],
    context: { conversationId: "c", projectId: "p", issueId: null },
    onQuestion: () => Promise.resolve({}),
    onPermission: () => Promise.resolve({ behavior: "allow" }),
  });
  const server = options?.mcpServers?.sukuna;
  if (server?.type !== "sdk") throw new Error("アプリのツールのサーバーがありません。");
  const sent: { id?: unknown; result?: { isError?: boolean } }[] = [];
  const transport: Transport = {
    start: () => Promise.resolve(),
    send: (message) => {
      sent.push(message as (typeof sent)[number]);
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
  };
  await server.instance.connect(transport);
  const call = async (id: number, args: unknown) => {
    transport.onmessage?.({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "example_ask", arguments: args },
    });
    await expect.poll(() => sent.find((message) => message.id === id)).toBeDefined();
    return sent.find((message) => message.id === id)?.result?.isError;
  };

  const results = [await call(1, { text: "a" }), await call(2, { text: "b", note: "x" })];

  expect({ results, received }).toEqual({ results: [false, true], received: [{ text: "a" }] });
  await server.instance.close();
  session.close();
});

it("canUseTool に agentID があると、質問と許可の確認の要求の fromSubagent が真になる", async () => {
  let options: Options | undefined;
  const messages = new AsyncQueue<unknown>();
  const requests: unknown[] = [];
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
    provider: "claude",
    sessionId: "session",
    resume: false,
    cwd: "/repo",
    model: null,
    permissionMode: "default",
    appendSystemPrompt: "",
    appTools: [],
    context: { conversationId: "c", projectId: "p", issueId: null },
    onQuestion: (request) => {
      requests.push(request);
      return Promise.resolve({});
    },
    onPermission: (request) => {
      requests.push(request);
      return Promise.resolve({ behavior: "allow" });
    },
  });
  const canUseTool = options?.canUseTool;
  if (!canUseTool) throw new Error("許可の受け口なし");
  const fromAgent = {
    signal: new AbortController().signal,
    toolUseID: "tool",
    agentID: "agent-1",
  };

  await canUseTool(
    "AskUserQuestion",
    { questions: [{ question: "方針", header: "方針", options: [], multiSelect: false }] },
    { ...fromAgent, requestId: "question" },
  );
  await canUseTool("Bash", { command: "ls" }, { ...fromAgent, requestId: "permission" });

  expect(requests).toEqual([
    {
      requestId: "question",
      questions: [{ question: "方針", header: "方針", options: [], multi_select: false }],
      fromSubagent: true,
    },
    { requestId: "permission", toolName: "Bash", input: { command: "ls" }, fromSubagent: true },
  ]);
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
    provider: "claude",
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

describe("ステータスラインの値", () => {
  const params: OpenParams = {
    provider: "claude",
    sessionId: "session",
    resume: false,
    cwd: "/repo",
    model: null,
    permissionMode: "bypassPermissions",
    appendSystemPrompt: "",
    appTools: [],
    context: { conversationId: "c", projectId: "p", issueId: "i" },
    onQuestion: () => Promise.resolve({}),
    onPermission: () => Promise.resolve({ behavior: "allow" }),
  };
  const timers: { ms: number; fire: () => void | Promise<void> }[] = [];
  const clock = {
    now: () => 0,
    setTimeout: (fire: () => void | Promise<void>, ms: number) => {
      timers.push({ ms, fire });
      return () => {};
    },
  };
  type Extras = Partial<
    Pick<QueryLike, "supportedModels" | "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET">
  >;
  function start(
    extras: Extras,
    resolveSettings?: (options: { cwd: string }) => Promise<{
      effective: { alwaysThinkingEnabled?: boolean };
    }>,
  ) {
    const messages = new AsyncQueue<unknown>();
    const warnings: unknown[] = [];
    let options: Options | undefined;
    const sdk = new ClaudeAgentSdk(
      {
        query: (args) => {
          options = args.options;
          return {
            [Symbol.asyncIterator]: () => messages[Symbol.asyncIterator](),
            interrupt: () => Promise.resolve(),
            stopTask: () => Promise.resolve(),
            supportedCommands: () => Promise.resolve([]),
            close: () => messages.close(),
            ...extras,
          };
        },
        forkSession: () => Promise.resolve({ sessionId: "fork" }),
        ...(resolveSettings ? { resolveSettings } : {}),
      },
      undefined,
      clock,
      (context, message, error) => warnings.push({ context, message, error }),
    );
    const session = sdk.open(params);
    return {
      session,
      messages,
      warnings,
      iterator: session.output[Symbol.asyncIterator](),
      hook: (input: Record<string, unknown>) => {
        const matchers = options?.hooks?.Stop ?? [];
        return Promise.all(
          matchers.flatMap((matcher) =>
            matcher.hooks.map((hook) =>
              hook(input as never, undefined, { signal: new AbortController().signal }),
            ),
          ),
        );
      },
    };
  }
  const init = {
    type: "system",
    subtype: "init",
    session_id: "session",
    model: "claude-opus-5-5",
    fast_mode_state: "off",
  };

  it("init のモデルの ID を、default でない最初の一致する行の表示名に直し、思考を有効な設定から決める", async () => {
    const run = start(
      {
        supportedModels: () =>
          Promise.resolve([
            {
              value: "default",
              resolvedModel: "claude-opus-5-5",
              displayName: "Default (recommended)",
              description: "",
            },
            {
              value: "opus",
              resolvedModel: "claude-opus-5-5",
              displayName: "Opus 5.5",
              description: "",
            },
            {
              value: "opus-2",
              resolvedModel: "claude-opus-5-5",
              displayName: "別名",
              description: "",
            },
          ]),
      },
      ({ cwd }) =>
        Promise.resolve({ effective: cwd === "/repo" ? { alwaysThinkingEnabled: false } : {} }),
    );
    run.messages.push(init);
    expect((await run.iterator.next()).value).toEqual({
      kind: "init",
      sessionId: "session",
      model: "claude-opus-5-5",
      modelDisplayName: "Opus 5.5",
      thinking: false,
      fast: false,
      plugins: [],
      pluginErrors: [],
    });
    expect(run.warnings).toEqual([]);
    run.session.close();
  });

  it("一覧に無いモデルは ID のまま出し、思考の設定が無ければ有効とする", async () => {
    const run = start(
      {
        supportedModels: () =>
          Promise.resolve([
            {
              value: "sonnet",
              resolvedModel: "claude-sonnet-5",
              displayName: "Sonnet 5",
              description: "",
            },
          ]),
      },
      () => Promise.resolve({ effective: {} }),
    );
    run.messages.push(init);
    expect((await run.iterator.next()).value).toMatchObject({
      modelDisplayName: "claude-opus-5-5",
      thinking: true,
    });
    run.session.close();
  });

  it("モデルの一覧と設定の読み取りに失敗したら null にし、warn を 1 行ずつ出して実行を続ける", async () => {
    const run = start({ supportedModels: () => Promise.reject(new Error("一覧の失敗")) }, () =>
      Promise.reject(new Error("設定の失敗")),
    );
    run.messages.push(init);
    expect((await run.iterator.next()).value).toMatchObject({
      modelDisplayName: null,
      thinking: null,
    });
    expect(run.warnings).toEqual([
      {
        context: { conversationId: "c", issueId: "i" },
        message: "モデルの一覧を読めませんでした。",
        error: new Error("一覧の失敗"),
      },
      {
        context: { conversationId: "c", issueId: "i" },
        message: "Claude Code の設定を読めませんでした。",
        error: new Error("設定の失敗"),
      },
    ]);
    run.session.close();
  });

  it("会話の AI の Stop のフックの effort を番の終わりの前に流し、サブエージェントのフックは使わない", async () => {
    const run = start({});
    expect(
      await run.hook({ hook_event_name: "Stop", agent_id: "sub", effort: { level: "low" } }),
    ).toEqual([{}]);
    await run.hook({ hook_event_name: "Stop", effort: { level: "high" } });
    await run.hook({ hook_event_name: "Stop" });
    run.messages.push({ type: "result", subtype: "success" });
    const outputs = [
      (await run.iterator.next()).value,
      (await run.iterator.next()).value,
      (await run.iterator.next()).value,
    ];
    expect(outputs.map((output) => (output.kind === "effort" ? output : output.kind))).toEqual([
      { kind: "effort", level: "high" },
      { kind: "effort", level: null },
      "turn_end",
    ]);
    run.session.close();
  });

  it.each([
    {
      name: "使用率と ISO 8601 の戻る時刻を写し、null の窓は null、使用率が null の窓は使用率を null にする",
      answer: {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: null, resets_at: "2026-12-01T09:00:00Z" },
          seven_day: { utilization: 78.5, resets_at: "2026-12-06T07:00:00Z" },
        },
      },
      expected: {
        value: {
          available: true,
          fiveHour: { percent: null, resetsAt: Date.parse("2026-12-01T09:00:00Z") },
          sevenDay: { percent: 78.5, resetsAt: Date.parse("2026-12-06T07:00:00Z") },
        },
      },
    },
    {
      name: "窓のキーが無ければ null、利用枠が使えなければ available を偽にする",
      answer: { rate_limits_available: false, rate_limits: null },
      expected: { value: { available: false, fiveHour: null, sevenDay: null } },
    },
    {
      name: "戻る時刻が無い窓は resetsAt を null にする",
      answer: {
        rate_limits_available: true,
        rate_limits: { five_hour: null, seven_day: { utilization: 1, resets_at: null } },
      },
      expected: {
        value: { available: true, fiveHour: null, sevenDay: { percent: 1, resetsAt: null } },
      },
    },
  ])("利用量の問い合わせは、$name", async ({ answer, expected }) => {
    const calls: unknown[] = [];
    const run = start({
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: (options) => {
        calls.push(options);
        return Promise.resolve(answer as never);
      },
    });
    expect(await run.session.usageWindows()).toEqual(expected);
    expect(calls).toEqual([{ skipBehaviors: true }]);
    run.session.close();
  });

  it.each([
    { name: "関数が無い", extras: {}, message: "利用量を問い合わせる関数がありません。" },
    {
      name: "例外を投げた",
      extras: {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
          Promise.reject(new Error("問い合わせの失敗")),
      },
      message: "問い合わせの失敗",
    },
    {
      name: "10 秒で返らない",
      extras: {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
          new Promise<never>(() => {}),
      },
      message: "10 秒たっても届きませんでした",
    },
  ])("利用量の問い合わせは、$name ときに失敗を返す", async ({ extras, message }) => {
    timers.length = 0;
    const run = start(extras as Extras);
    const pending = run.session.usageWindows();
    await Promise.resolve();
    for (const timer of timers.filter(({ ms }) => ms === 10_000)) await timer.fire();
    expect(await pending).toEqual({ error: { message } });
    run.session.close();
  });
});

it("（US-021）作業場所が変わった会話でも、作業ディレクトリのフォルダに記録が無ければ、フォルダを指定せずに探し直して分岐する", async () => {
  const calls: { id: string; options: { dir?: string } | undefined }[] = [];
  const sdk = new ClaudeAgentSdk({
    query: () => {
      throw new Error("使わない");
    },
    forkSession: async (id, options) => {
      calls.push({ id, options });
      if (options?.dir) throw new Error("Session session not found");
      return { sessionId: "forked" };
    },
  });

  const forked = await sdk.fork("session", { dir: "/repo" });

  expect({ forked: forked._unsafeUnwrap(), calls }).toEqual({
    forked: { sessionId: "forked" },
    calls: [
      { id: "session", options: { dir: "/repo" } },
      { id: "session", options: undefined },
    ],
  });
});

it("フォルダを指定せずに探し直しても分岐できなければ、探し直したときの文で失敗を返す", async () => {
  const sdk = new ClaudeAgentSdk({
    query: () => {
      throw new Error("使わない");
    },
    forkSession: async (_id, options) => {
      throw new Error(options?.dir ? "フォルダに無い" : "どこにも無い");
    },
  });

  expect((await sdk.fork("session", { dir: "/repo" }))._unsafeUnwrapErr()).toEqual({
    message: "どこにも無い",
  });
});

it.each([
  { source: "plugin", name: "timeline", status: "connected" as const, rejected: true },
  {
    source: undefined,
    name: "plugin:timeline:timeline",
    status: "pending" as const,
    rejected: true,
  },
  { source: "plugin", name: "timeline", status: "disabled" as const, rejected: false },
  { source: "project", name: "timeline", status: "connected" as const, rejected: false },
])(
  "端末の MCP サーバー $name ($source / $status) を初回入力より前に確認する",
  async ({ source, name, status, rejected }) => {
    const seen: { cwd?: string; settings?: Options["settings"]; disallowed?: string[] }[] = [];
    const sdk: SdkApi = {
      resolveSettings: async () => ({
        effective: { enabledPlugins: { "timeline@alternate": true, "other@market": true } },
      }),
      forkSession: async () => ({ sessionId: "fork" }),
      query: ({ options }) => {
        seen.push({
          cwd: options?.cwd,
          settings: options?.settings,
          disallowed: options?.disallowedTools,
        });
        return {
          async *[Symbol.asyncIterator]() {},
          interrupt: async () => {},
          stopTask: async () => {},
          supportedCommands: async () => [
            { name: "timeline", description: "自作コマンド", argumentHint: "" },
          ],
          mcpServerStatus: async () => [{ source, name, status }],
          initializationResult: async () => ({}),
          close: () => {},
        };
      },
    };
    const adapter = new ClaudeAgentSdk(sdk);
    const result = await adapter.commands({ cwd: "/repo", harness: { path: "/harness" } });
    const session = adapter.open({
      provider: "claude",
      sessionId: "session",
      resume: true,
      cwd: "/repo",
      model: null,
      permissionMode: "default",
      appendSystemPrompt: "",
      harness: { path: "/harness" },
      appTools: [
        {
          name: "timeline_tasks",
          description: "計画を書く",
          input: {},
          alwaysLoad: true,
          handler: async () => ({ text: "成功", isError: false }),
        },
      ],
      context: { conversationId: "chat", projectId: "p", issueId: null },
      onQuestion: async () => ({}),
      onPermission: async () => ({ behavior: "allow" }),
    });
    try {
      const disabled = {
        "timeline@claude-timeline": false,
        "timeline@alternate": false,
        "harness@harness": false,
      };
      expect({
        commands: result.isOk() ? result.value : result.error.message,
        ready: (await session.initialized?.())?.isOk(),
        seen,
      }).toEqual({
        commands: rejected
          ? "端末用のタイムラインプラグインが Claude Code の実行に残っています。"
          : [{ name: "timeline", description: "自作コマンド" }],
        ready: !rejected,
        seen: [
          { cwd: "/repo", settings: { enabledPlugins: disabled }, disallowed: undefined },
          {
            cwd: "/repo",
            settings: { enabledPlugins: disabled, cleanupPeriodDays: 36500 },
            disallowed: ["TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"],
          },
        ],
      });
    } finally {
      session.close();
    }
  },
);

it("計画の催促は空の番に一度、計画がある番は主の要求 8 回の後にだけ返す", () => {
  const reminders = new TimelineReminders();
  const tool = { name: "Read", callId: "a", succeeded: true };
  const write = { name: "mcp__sukuna__timeline_tasks", callId: "plan", succeeded: true };
  reminders.startTurn();
  reminders.requestStarted();
  expect([
    reminders.toolFinished(tool, true, () => false),
    reminders.toolFinished(tool, true, () => false),
  ]).toEqual([
    "この会話には sukuna の計画がまだありません。複数の手順がある作業では計画を書いてください。",
    undefined,
  ]);
  reminders.toolFinished(write, true, () => false);
  expect(reminders.toolFinished(tool, true, () => false)).toBeUndefined();
  reminders.startTurn();
  for (let i = 0; i < 7; i++) reminders.requestStarted();
  expect(reminders.toolFinished(tool, true, () => true)).toBeUndefined();
  reminders.requestStarted();
  expect([
    reminders.toolFinished(tool, false, () => true),
    reminders.toolFinished(tool, true, () => true),
    reminders.toolFinished({ ...tool, callId: "parallel" }, true, () => true),
  ]).toEqual([
    undefined,
    "sukuna の計画がしばらく更新されていません。作業の進み具合を計画に反映してください。",
    undefined,
  ]);
});

async function claudeRunner() {
  const home = createTempHome();
  const database = openMigratedDatabase(home);
  const messages = new AsyncQueue<unknown>();
  let options: Options | undefined;
  const agent = new ClaudeAgentSdk({
    resolveSettings: async () => ({ effective: { enabledPlugins: { "timeline@local": true } } }),
    query: (args) => {
      options = args.options;
      return {
        [Symbol.asyncIterator]: () => messages[Symbol.asyncIterator](),
        mcpServerStatus: async () => [
          { name: "timeline", source: "plugin", status: "disabled" },
          { name: "sukuna", status: "connected" },
        ],
        interrupt: async () => {},
        stopTask: async () => {},
        supportedCommands: async () => [],
        initializationResult: async () => ({}),
        close: () => messages.close(),
      };
    },
    forkSession: async () => ({ sessionId: "fork" }),
  });
  const runner = await startRunnerApp({
    database,
    agent,
    titleAgent: new ScriptedAgent({ rules: [] }),
    environment: testEnvironment(home),
    clock: new ManualClock(1000),
    log: () => {},
  });
  return {
    home,
    runner,
    messages,
    options: () => options,
    close: async () => {
      messages.close();
      const server = options?.mcpServers?.sukuna;
      if (server?.type === "sdk") await server.instance.close();
      await runner.shutdown();
      database.close();
      removeTempHome(home);
    },
  };
}

function appendedInstructions(options?: Options) {
  const prompt = options?.systemPrompt;
  return typeof prompt === "object" && "append" in prompt ? prompt.append : undefined;
}

function expectHistoryTools(options?: Options) {
  const guidance = appendedInstructions(options)
    ?.split("\n\n")
    .filter((text) => text.includes("history_search"));
  expect(guidance).toEqual([historyInstructions]);
  expect(options?.allowedTools?.filter((tool) => tool.startsWith("mcp__sukuna__history_"))).toEqual(
    ["mcp__sukuna__history_search", "mcp__sukuna__history_read"],
  );
}

async function connectTools(server: McpSdkServerConfigWithInstance) {
  const responses = new AsyncQueue<{
    id?: unknown;
    result?: { isError?: boolean; content?: unknown };
  }>();
  const transport: Transport = {
    start: async () => {},
    send: async (message) => {
      responses.push(message as { id?: unknown });
    },
    close: async () => {
      responses.close();
    },
  };
  await server.instance.connect(transport);
  let id = 0;
  transport.onmessage?.({ jsonrpc: "2.0", id: ++id, method: "tools/list" });
  const list = (await responses[Symbol.asyncIterator]().next()).value?.result;
  const { tools } = z
    .object({
      tools: z.array(
        z.object({
          name: z.string(),
          description: z.string(),
          inputSchema: z.object({ properties: z.record(z.string(), z.unknown()) }),
          _meta: z.object({ "anthropic/alwaysLoad": z.boolean() }).optional(),
        }),
      ),
    })
    .parse(list);
  expect(
    tools
      .filter(({ name }) => name.startsWith("history_"))
      .map(({ name, inputSchema, _meta }) => ({
        name,
        keys: Object.keys(inputSchema.properties),
        alwaysLoad: _meta?.["anthropic/alwaysLoad"],
      })),
  ).toEqual([
    { name: "history_search", keys: ["query", "before"], alwaysLoad: true },
    { name: "history_read", keys: ["seq", "offset"], alwaysLoad: true },
  ]);
  const call = async (name: string, args?: unknown) => {
    transport.onmessage?.({
      jsonrpc: "2.0",
      id: ++id,
      method: "tools/call",
      params: args === undefined ? { name } : { name, arguments: args },
    });
    return (await responses[Symbol.asyncIterator]().next()).value?.result;
  };
  return { call, tools };
}

it("Claude の会話の開始時に目標ごとの計画の書き方が届き、履歴の検索と条件の修正ができる", async () => {
  const f = await claudeRunner();
  try {
    (
      await f.runner.runtime.start({
        projectId: "p",
        kind: "chat",
        title: "検索",
        cwd: f.home,
        message: "作業を始める",
      })
    )._unsafeUnwrap();
    const options = f.options();
    expectHistoryTools(options);
    const server = options?.mcpServers?.sukuna;
    if (server?.type !== "sdk") throw new Error("アプリの MCP サーバーがありません。");
    const { call, tools } = await connectTools(server);
    expectTimelineGuidance("mcp__sukuna__", appendedInstructions(options), tools);
    expect(await call("history_search", { query: "作業を始める" })).toEqual({
      content: [
        { type: "text", text: '{"matches":[{"seq":1,"speaker":"開発者","text":"作業を始める"}]}' },
      ],
      isError: false,
    });
    const invalidRead = {
      content: [
        {
          type: "text",
          text: "seq と offset 以外の引数を取り除いてください。取得対象はこの会話に限ります。",
        },
      ],
      isError: true,
    };
    expect(await call("history_read", { seq: 1, conversationId: "other" })).toEqual(invalidRead);
    expect(await call("history_read", null)).toEqual(invalidRead);
    expect(await call("history_search")).toEqual({
      content: [
        {
          type: "text",
          text: "query には空白だけでない検索語を UTF-16 で 200 コード単位以内にして指定してください。",
        },
      ],
      isError: true,
    });
    expect(
      await call("history_search", { query: "作業", before: -1, conversationId: "other" }),
    ).toEqual({
      content: [
        {
          type: "text",
          text: "before には検索結果の nextBefore を指定するか、指定を省いてください。",
        },
      ],
      isError: true,
    });
  } finally {
    await f.close();
  }
});

it("Claude の再開時に目標ごとの計画の書き方が届き、最初の送信でも履歴の調べ方を伝える", async () => {
  const f = await claudeRunner();
  try {
    const { conversationId: id } = (
      await f.runner.runtime.start({
        projectId: "p",
        kind: "chat",
        title: "再開",
        cwd: f.home,
        sessionId: "previous",
      })
    )._unsafeUnwrap();
    (
      await f.runner.runtime.send(id, { text: "/context", images: [], origin: "developer" })
    )._unsafeUnwrap();
    const options = f.options();
    expect(options?.resume).toBe("previous");
    expectHistoryTools(options);
    const server = options?.mcpServers?.sukuna;
    if (server?.type !== "sdk") throw new Error("アプリの MCP サーバーがありません。");
    const { call, tools } = await connectTools(server);
    expectTimelineGuidance("mcp__sukuna__", appendedInstructions(options), tools);
    const latest = {
      content: [
        { type: "text", text: '{"messages":[{"seq":1,"speaker":"開発者","text":"/context"}]}' },
      ],
      isError: false,
    };
    expect(await call("history_read")).toEqual(latest);
    expect(await call("history_read", {})).toEqual(latest);

    const submit = options?.hooks?.UserPromptSubmit?.[0]?.hooks[0];
    const prompt = () =>
      submit?.(
        {
          hook_event_name: "UserPromptSubmit",
          session_id: "previous",
          transcript_path: "/transcript",
          cwd: f.home,
          prompt: "/context",
        },
        undefined,
        { signal: new AbortController().signal },
      );
    expect(await prompt()).toEqual({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: historyInstructions,
      },
    });
    expect(await prompt()).toEqual({});
  } finally {
    await f.close();
  }
});

it("端末用プラグインのある Claude の自動開始の番にも催促が届き、応答なしでアプリの計画を書ける", async () => {
  const f = await claudeRunner();
  const { home, runner, messages } = f;
  try {
    const { conversationId: id } = (
      await runner.runtime.start({
        projectId: "p",
        kind: "chat",
        title: "計画の催促",
        cwd: home,
      })
    )._unsafeUnwrap();
    (
      await runner.runtime.send(id, { text: "作業を始める", images: [], origin: "developer" })
    )._unsafeUnwrap();
    const options = f.options();
    const server = options?.mcpServers?.sukuna;
    if (server?.type !== "sdk") throw new Error("アプリの MCP サーバーがありません。");
    expect(options?.settings).toMatchObject({ enabledPlugins: { "timeline@local": false } });
    const hook = options?.hooks?.PostToolUse?.[0]?.hooks[0];
    if (!hook) throw new Error("PostToolUse が登録されていません。");
    const finishedRead = (agentId?: string) =>
      hook(
        {
          hook_event_name: "PostToolUse",
          session_id: "session",
          transcript_path: "/transcript",
          cwd: home,
          tool_name: "Read",
          tool_input: {},
          tool_response: "確認",
          tool_use_id: "read",
          ...(agentId === undefined ? {} : { agent_id: agentId }),
        },
        "read",
        { signal: new AbortController().signal },
      );
    const turnResult = (uuid: string) => ({
      type: "result",
      subtype: "success",
      uuid,
      duration_ms: 0,
      duration_api_ms: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
      permission_denials: [],
    });
    messages.push({
      type: "assistant",
      uuid: "initial-reply",
      parent_tool_use_id: null,
      message: { content: [{ type: "text", text: "裏の作業を待ちます。" }] },
    });
    messages.push(turnResult("first"));
    await expect.poll(() => runner.runtime.store.get(id)?.runState).toBe("idle");
    expect(await finishedRead()).toEqual({});
    const reminder = {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext:
          "この会話には sukuna の計画がまだありません。複数の手順がある作業では計画を書いてください。",
      },
    };
    const canUseTool = options?.canUseTool;
    if (!canUseTool) throw new Error("許可の受け口なし");
    for (const request of [
      {
        id: "permission",
        tool: "Bash",
        input: { command: "ls" },
        state: "waiting_permission",
        resolve: () => runner.runtime.permission(id, "permission", { behavior: "allow" }),
      },
      {
        id: "question",
        tool: "AskUserQuestion",
        input: {
          questions: [{ header: "方針", question: "方針", options: [], multiSelect: false }],
        },
        state: "waiting_answer",
        resolve: () =>
          runner.runtime.answer(id, "question", { "0": { choices: [], text: "続行" } }),
      },
    ]) {
      messages.push({
        type: "assistant",
        uuid: request.id,
        parent_tool_use_id: null,
        message: {
          content: [{ type: "tool_use", id: request.id, name: request.tool, input: request.input }],
        },
      });
      const pending = canUseTool(request.tool, request.input, {
        signal: new AbortController().signal,
        toolUseID: request.id,
        requestId: request.id,
      });
      await expect.poll(() => runner.runtime.store.get(id)?.runState).toBe(request.state);
      expect(await finishedRead()).toEqual({});
      (await request.resolve())._unsafeUnwrap();
      expect((await pending)?.behavior).toBe("allow");
      expect(runner.runtime.store.get(id)?.runState).toBe("working");
      expect(await finishedRead("child")).toEqual({});
      expect(await finishedRead(), request.state).toEqual(reminder);
      messages.push(turnResult(`end-${request.id}`));
      await expect.poll(() => runner.runtime.activeTurnSeq(id)).toBeUndefined();
      expect(await finishedRead()).toEqual({});
    }
    messages.push({
      type: "assistant",
      uuid: "automatic",
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_use", id: "read", name: "Read", input: {} }] },
    });
    await expect.poll(() => runner.runtime.activeTurnSeq(id)).toBeDefined();
    expect(runner.runtime.store.get(id)?.runState).toBe("idle");
    expect(await finishedRead()).toEqual(reminder);
    expect(await finishedRead()).toEqual({});

    const input = { ops: [{ op: "add", id: "plan", title: "Claude の計画" }] };
    const { call } = await connectTools(server);
    const toolResult = await call("timeline_tasks", input);
    expect(toolResult).toMatchObject({ isError: false });
    messages.push({
      type: "assistant",
      uuid: "plan-request",
      parent_tool_use_id: null,
      message: {
        content: [{ type: "tool_use", id: "write", name: "mcp__sukuna__timeline_tasks", input }],
      },
    });
    messages.push({
      type: "user",
      uuid: "plan-response",
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "write",
            is_error: toolResult?.isError,
            content: toolResult?.content,
          },
        ],
      },
    });
    await expect
      .poll(() =>
        replayTimeline({
          journal: runner.runtime.store.readTimelineSnapshot((reader) => reader.timelinePlan(id)),
        }).tasks.map(({ title }) => title),
      )
      .toEqual(["Claude の計画"]);
    messages.push(turnResult("automatic-end"));
    await expect.poll(() => runner.runtime.activeTurnSeq(id)).toBeUndefined();
    expect(await finishedRead()).toEqual({});
  } finally {
    await f.close();
  }
});

it("Claude の候補を全ディレクトリから読み、アーカイブを除いて利用者と AI のテキストだけ表示する", async () => {
  const calls: unknown[] = [];
  const metadata = { summary: "題名", createdAt: 21, lastModified: 45, cwd: "/project/src" };
  const sdk = new ClaudeAgentSdk({
    query: () => {
      throw new Error("履歴の読み取りでは起動しない");
    },
    forkSession: async () => ({ sessionId: "fork" }),
    listSessions: async (options) => {
      calls.push(options);
      return [
        { ...metadata, sessionId: "source" },
        { ...metadata, sessionId: "archived", archived: true },
      ];
    },
    getSessionInfo: async () => ({ ...metadata, sessionId: "source" }),
    getSessionMessages: async (_session, options) => {
      calls.push(options);
      const message = (
        type: "user" | "assistant" | "system",
        content: unknown,
        parent_agent_id: string | null = null,
      ) => ({
        type,
        uuid: "event",
        session_id: "source",
        parent_tool_use_id: null,
        parent_agent_id,
        message: { content },
      });
      return [
        message("user", "指示"),
        { ...message("user", "コンパクションの要約"), isCompactSummary: true, is_meta: true },
        { ...message("user", "本文のタグがない内部の指示"), is_meta: true },
        { ...message("assistant", "内部の応答"), is_meta: true },
        message("user", [{ type: "tool_result", content: "内部" }]),
        message("assistant", [{ type: "text", text: "子の応答" }], "subagent"),
        message("assistant", [
          { type: "thinking", thinking: "内部" },
          { type: "text", text: "親の応答" },
        ]),
        message("user", "<local-command-stdout>内部</local-command-stdout>"),
        message("system", "内部"),
      ];
    },
  });
  const listed = await sdk.cliHistory.list();
  expect(listed).toEqual({
    sessions: [
      {
        id: "source",
        title: "題名",
        cwd: "/project/src",
        lastActivityAt: 45,
        startedAt: { unixMilliseconds: 21 },
      },
    ],
    nextCursor: null,
  });
  expect(await sdk.cliHistory.messages(listed.sessions[0]!)).toEqual([
    { role: "user", text: "指示" },
    { role: "assistant", text: "親の応答" },
  ]);
  expect(calls).toEqual([
    { includeProgrammatic: false, limit: 100, offset: 0 },
    { dir: "/project/src" },
  ]);
});

it("Claude の読み取り時に消えた履歴は見つからない扱いにし、残っている空の履歴は空のまま返す", async () => {
  const session = { id: "source", title: "題名", cwd: "/project", lastActivityAt: 45 };
  let exists = true;
  const sdk = new ClaudeAgentSdk({
    query: () => {
      throw new Error("履歴の読み取りでは起動しない");
    },
    getSessionInfo: async () =>
      exists
        ? { sessionId: session.id, cwd: session.cwd, lastModified: 45, summary: "題名" }
        : undefined,
    getSessionMessages: async () => {
      exists = false;
      return [];
    },
    forkSession: async () => ({ sessionId: "fork" }),
  });
  await expect(sdk.cliHistory.messages(session)).rejects.toBeInstanceOf(CliHistoryNotFound);
  const empty = new ClaudeAgentSdk({
    query: () => {
      throw new Error("履歴の読み取りでは起動しない");
    },
    getSessionInfo: async () => ({
      sessionId: session.id,
      cwd: session.cwd,
      lastModified: 45,
      summary: "題名",
    }),
    getSessionMessages: async () => [],
    forkSession: async () => ({ sessionId: "fork" }),
  });
  await expect(empty.cliHistory.messages(session)).resolves.toEqual([]);
});

it.each([
  {
    name: "指定ディレクトリで履歴が見つからない",
    global: false,
    error: "Session source not found in project directory for /project",
    expected: CliHistoryNotFound,
  },
  {
    name: "全ディレクトリで履歴が見つからない",
    global: true,
    error: "Session source not found",
    expected: CliHistoryNotFound,
  },
  {
    name: "分岐の結果が分からない",
    global: false,
    error: "Session source not found in transport reply after write",
    expected: CliForkOutcomeUnknown,
  },
])("Claude の分岐で $name 場合を区別する", async ({ global, error, expected }) => {
  const session = { id: "source", title: "題名", cwd: "/project", lastActivityAt: 45 };
  const forkIds: string[] = [];
  const sdk = new ClaudeAgentSdk({
    query: () => {
      throw new Error("履歴の分岐では起動しない");
    },
    getSessionInfo: async (_id, options) =>
      global && options?.dir
        ? undefined
        : { sessionId: session.id, cwd: session.cwd, lastModified: 45, summary: "題名" },
    forkSession: async () => {
      throw new Error(error);
    },
  });
  await expect(
    sdk.cliHistory.fork(session, "/other", (id) => forkIds.push(id)),
  ).rejects.toBeInstanceOf(expected);
  expect(forkIds).toEqual([]);
});
