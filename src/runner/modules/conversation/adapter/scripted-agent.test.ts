import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initOutput, ScriptedAgent, turnEnd } from "./scripted-agent";
import { registeredCommands } from "../../../../test/registered-commands";
import type { OpenParams, AgentOutput } from "../domain/agent-port";
const params: OpenParams = {
  sessionId: "session",
  resume: false,
  cwd: "/tmp",
  model: null,
  permissionMode: "bypassPermissions",
  appendSystemPrompt: "",
  appTools: [],
  context: { conversationId: "c", projectId: "p", issueId: null },
  onQuestion: () => Promise.resolve({}),
  onPermission: () => Promise.resolve({ behavior: "allow" }),
};

const edge = (taskId: string, running: boolean): AgentOutput => ({
  kind: "background_task",
  taskId,
  running,
  toolUseId: null,
  parentTaskId: null,
});
const entry = (taskId: string, ambient = false) => ({
  taskId,
  taskType: "local_bash",
  subagentType: null,
  parentTaskId: null,
  description: "",
  ambient,
});

const counter = () => {
  let n = 0;
  return () => `u${++n}`;
};

async function turn(iterator: AsyncIterator<AgentOutput>): Promise<AgentOutput[]> {
  const outputs: AgentOutput[] = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done) throw new Error("番の終わりがありません");
    outputs.push(next.value);
    if (next.value.kind === "turn_end") return outputs;
  }
}

async function drain(iterator: AsyncIterator<AgentOutput>): Promise<AgentOutput[]> {
  const outputs: AgentOutput[] = [];
  for (let next = await iterator.next(); !next.done; next = await iterator.next())
    outputs.push(next.value);
  return outputs;
}

describe("台本型の AI", () => {
  it("最初に一致した規則・fallback・停止・1 回きりの呼び出しで台本を使う", async () => {
    const agent = new ScriptedAgent({
      rules: [
        { match: "^hi", steps: [{ text: "hello" }, { end: "success" }] },
        { match: "hi", steps: [{ text: "wrong" }] },
      ],
      fallback: [{ hold: true }],
      completions: [{ purpose: "recap", match: "memo", text: "summary" }],
    });
    const session = agent.open(params);
    const iterator = session.output[Symbol.asyncIterator]();
    session.send({ text: "hi", images: [] });
    const outputs = await turn(iterator);
    expect(outputs.map((o) => o.kind)).toEqual([
      "init",
      "message_start",
      "text_delta",
      "message_usage",
      "assistant_text",
      "turn_end",
    ]);
    expect(outputs.filter((o) => o.kind === "message_usage")).toEqual([
      { kind: "message_usage", outputTokens: 2, parentToolUseId: null },
    ]);
    session.send({ text: "other", images: [] });
    await session.interrupt();
    expect((await turn(iterator)).map((o) => (o.kind === "turn_end" ? o.subtype : o.kind))).toEqual(
      ["error_during_execution"],
    );
    expect(
      await agent.complete({
        model: "haiku",
        prompt: "memo",
        system: "",
        purpose: "recap",
        title: "要約",
      }),
    ).toEqual({ value: { text: "summary", inputTokens: 0, outputTokens: 0 } });
    session.close();
  });

  it("アプリのツールを実行し、shell を会話の作業ディレクトリで実行する", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "sukuna-script-")));
    const contexts: unknown[] = [];
    const agent = new ScriptedAgent({
      rules: [],
      fallback: [
        { tool: "mcp__sukuna__report", input: { done: true }, result: "unused" },
        { shell: "printf '%s' \"$PWD\"; exit 7" },
        { end: "success" },
      ],
    });
    const session = agent.open({
      ...params,
      cwd: dir,
      appTools: [
        {
          name: "report",
          description: "report",
          input: {},
          alwaysLoad: true,
          handler: (input, ctx) => {
            contexts.push({ input, ctx });
            return Promise.resolve({ text: "reported", isError: false });
          },
        },
      ],
    });
    try {
      session.send({ text: "run", images: [] });
      const outputs = await turn(session.output[Symbol.asyncIterator]());
      expect(
        outputs.flatMap((o) =>
          o.kind === "tool_result" ? [{ content: o.content, isError: o.isError }] : [],
        ),
      ).toEqual([
        { content: "reported", isError: false },
        { content: dir, isError: true },
      ]);
      expect(contexts).toEqual([{ input: { done: true }, ctx: params.context }]);
    } finally {
      session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("shell の段は、登録したコマンドでは登録した処理の戻り値を結果にし、登録の無いコマンドでは結果を失敗にする", async () => {
  const received: unknown[] = [];
  const agent = new ScriptedAgent(
    {
      rules: [],
      fallback: [{ shell: "pwd" }, { shell: "git push" }, { end: "success" }],
    },
    undefined,
    registeredCommands({
      pwd: ({ cwd }) => {
        received.push(cwd);
        return { stdout: `${cwd}\n`, stderr: "", exitCode: 0 };
      },
    }),
  );
  const session = agent.open({ ...params, cwd: "/work/tree" });
  try {
    session.send({ text: "run", images: [] });
    const outputs = await turn(session.output[Symbol.asyncIterator]());

    expect({
      received,
      results: outputs.flatMap((o) =>
        o.kind === "tool_result" ? [{ content: o.content, isError: o.isError }] : [],
      ),
    }).toEqual({
      received: ["/work/tree"],
      results: [
        { content: "/work/tree\n", isError: false },
        { content: "登録の無いコマンドです: git push", isError: true },
      ],
    });
  } finally {
    session.close();
  }
});

it("ask の段で質問を断られると、断りの文を覚えて次の段へ進む", async () => {
  const agent = new ScriptedAgent(
    {
      rules: [],
      fallback: [
        { ask: [{ question: "方針", header: "方針", options: [], multi_select: false }] },
        { text: "文で聞き直します" },
        { end: "success" },
      ],
    },
    counter(),
  );
  const session = agent.open({
    ...params,
    onQuestion: () => Promise.reject(new Error("この番は終了しました。")),
  });
  const output = session.output[Symbol.asyncIterator]();
  try {
    session.send({ text: "run", images: [] });
    const outputs = await turn(output);
    expect({
      refused: agent.refusedQuestions,
      texts: outputs.flatMap((event) => (event.kind === "assistant_text" ? [event.text] : [])),
      end: outputs.at(-1),
    }).toEqual({
      refused: [{ requestId: "u1", message: "この番は終了しました。" }],
      texts: ["文で聞き直します"],
      end: turnEnd("success"),
    });
  } finally {
    session.close();
  }
});

it("台本の連続出力を指定回数だけ送り、停止した場合は残りを送らない", async () => {
  const agent = new ScriptedAgent({
    rules: [],
    fallback: [{ stream: { prefix: "出力 ", count: 3, interval_ms: 2 } }, { end: "success" }],
  });
  const session = agent.open(params);
  const output = session.output[Symbol.asyncIterator]();
  try {
    session.send({ text: "run", images: [] });
    expect(
      (await turn(output)).flatMap((event) =>
        event.kind === "assistant_text" ? [event.text] : [],
      ),
    ).toEqual(["出力 1", "出力 2", "出力 3"]);

    session.send({ text: "cancel", images: [] });
    await session.interrupt();
    expect((await turn(output)).map((event) => event.kind)).toEqual(["turn_end"]);
  } finally {
    session.close();
  }
});

it("background の段でタスクを始め、finishBackground で終えると指示を受けずに after_background の段を流す", async () => {
  const agent = new ScriptedAgent({
    rules: [
      {
        match: "^裏で待つ",
        after_background: [{ text: "終わりました" }, { end: "success" }],
        steps: [{ background: "t1" }, { background: "t2", ambient: true }, { end: "success" }],
      },
    ],
  });
  const session = agent.open(params);
  const output = session.output[Symbol.asyncIterator]();
  try {
    session.send({ text: "裏で待つ", images: [] });
    expect(await turn(output)).toEqual([
      initOutput("session"),
      edge("t1", true),
      { kind: "background_tasks", tasks: [entry("t1")] },
      edge("t2", true),
      {
        kind: "background_tasks",
        tasks: [entry("t1"), entry("t2", true)],
      },
      turnEnd("success"),
    ]);

    agent.finishBackground("t1");

    expect(await turn(output)).toEqual([
      edge("t1", false),
      { kind: "background_tasks", tasks: [entry("t2", true)] },
      { kind: "message_start", parentToolUseId: null },
      { kind: "text_delta", text: "終わりました", parentToolUseId: null },
      { kind: "message_usage", outputTokens: 2, parentToolUseId: null },
      {
        kind: "assistant_text",
        uuid: expect.any(String),
        text: "終わりました",
        parentToolUseId: null,
      },
      turnEnd("success"),
    ]);
    expect(agent.sent).toEqual([{ sessionId: "session", text: "裏で待つ" }]);
  } finally {
    session.close();
  }
});

it("background の段は type を種類にし、裏のサブエージェントの中の段はそのサブエージェントを親にする。progressBackground はタスクの活動を流す", async () => {
  const agent = new ScriptedAgent(
    {
      rules: [
        {
          match: "^裏",
          steps: [
            { background: "m1", type: "monitor" },
            {
              subagent: {
                task: "a1",
                description: "レビュー",
                background: true,
                steps: [{ background: "b1" }],
              },
            },
            { end: "success" },
          ],
        },
      ],
    },
    counter(),
  );
  const session = agent.open(params);
  const output = session.output[Symbol.asyncIterator]();
  try {
    session.send({ text: "裏", images: [] });
    const outputs = await turn(output);
    agent.progressBackground("a1");

    expect(
      outputs.filter((o) => o.kind === "background_task" || o.kind === "background_tasks"),
    ).toEqual([
      edge("m1", true),
      { kind: "background_tasks", tasks: [{ ...entry("m1"), taskType: "monitor" }] },
      { ...edge("a1", true), toolUseId: "u1" },
      {
        kind: "background_tasks",
        tasks: [
          { ...entry("m1"), taskType: "monitor" },
          { ...entry("a1"), taskType: "local_agent" },
        ],
      },
      { ...edge("b1", true), parentTaskId: "a1" },
      {
        kind: "background_tasks",
        tasks: [
          { ...entry("m1"), taskType: "monitor" },
          { ...entry("a1"), taskType: "local_agent" },
          { ...entry("b1"), parentTaskId: "a1" },
        ],
      },
    ]);
    expect((await output.next()).value).toEqual({
      kind: "task_activity",
      taskId: "a1",
      parentToolUseId: null,
    });
  } finally {
    session.close();
  }
});

it("閉じた実行のタスクは finishBackground に応えず、いま開いている実行の同じ ID のタスクが終わる", async () => {
  const agent = new ScriptedAgent({
    rules: [{ match: "^裏で動かす", steps: [{ background: "t1" }, { end: "success" }] }],
  });
  const first = agent.open(params);
  first.send({ text: "裏で動かす", images: [] });
  await turn(first.output[Symbol.asyncIterator]());
  first.close();
  const second = agent.open({ ...params, sessionId: "second" });
  const output = second.output[Symbol.asyncIterator]();
  second.send({ text: "裏で動かす", images: [] });
  await turn(output);

  agent.finishBackground("t1");
  second.close();

  expect(await drain(output)).toEqual([edge("t1", false), { kind: "background_tasks", tasks: [] }]);
});

describe("番の途中で終わったタスクの after_background", () => {
  const script = {
    rules: [
      {
        match: "^止めるまで待つ",
        steps: [{ background: "t1" }, { hold: true as const }],
        after_background: [{ text: "結果を読みました" }, { end: "success" }],
      },
      {
        match: "^質問する",
        steps: [
          { background: "t1" },
          {
            ask: [{ question: "続けますか?", header: "確認", options: [], multi_select: false }],
          },
          { end: "success" },
        ],
        after_background: [{ text: "結果を読みました" }, { end: "success" }],
      },
      {
        match: "^報告するまで待つ",
        steps: [{ background: "t1" }, { hold: true as const }],
        after_background: [{ tool: "mcp__sukuna__report", input: {} }, { end: "success" }],
      },
    ],
  };
  const started = [
    initOutput("session"),
    edge("t1", true),
    { kind: "background_tasks", tasks: [entry("t1")] },
  ];

  it("いまの番の turn_end のあとに流す", async () => {
    const agent = new ScriptedAgent(script);
    let answer = (_answers: Record<string, string>) => {};
    let questioned = () => {};
    const asked = new Promise<void>((resolve) => {
      questioned = resolve;
    });
    const session = agent.open({
      ...params,
      onQuestion: () => {
        questioned();
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
    });
    const output = session.output[Symbol.asyncIterator]();
    session.send({ text: "質問する", images: [] });
    await asked;

    agent.finishBackground("t1");
    answer({});
    const first = await turn(output);
    const second = await turn(output);
    session.close();

    expect(first).toEqual([
      ...started,
      edge("t1", false),
      { kind: "background_tasks", tasks: [] },
      turnEnd("success"),
    ]);
    expect(second.map((event) => event.kind)).toEqual([
      "message_start",
      "text_delta",
      "message_usage",
      "assistant_text",
      "turn_end",
    ]);
  });

  it("その番が止まると流さない", async () => {
    const agent = new ScriptedAgent(script);
    const session = agent.open(params);
    const output = session.output[Symbol.asyncIterator]();
    session.send({ text: "止めるまで待つ", images: [] });
    for (let index = 0; index < started.length; index++) await output.next();

    agent.finishBackground("t1");
    await session.interrupt();
    session.close();

    expect(await drain(output)).toEqual([
      edge("t1", false),
      { kind: "background_tasks", tasks: [] },
      turnEnd("error_during_execution"),
    ]);
  });

  const openReporting = (agent: ScriptedAgent) => {
    const reports: unknown[] = [];
    const session = agent.open({
      ...params,
      appTools: [
        {
          name: "report",
          description: "report",
          input: {},
          alwaysLoad: true,
          handler: (input) => {
            reports.push(input);
            return Promise.resolve({ text: "reported", isError: false });
          },
        },
      ],
    });
    session.send({ text: "報告するまで待つ", images: [] });
    return { session, reports, output: session.output[Symbol.asyncIterator]() };
  };

  it("その番の途中で実行を閉じると流さない", async () => {
    const agent = new ScriptedAgent(script);
    const { session, reports, output } = openReporting(agent);
    for (let index = 0; index < started.length; index++) await output.next();

    agent.finishBackground("t1");
    session.close();
    await new Promise((resolve) => setImmediate(resolve));

    expect(reports).toEqual([]);
    expect(await drain(output)).toEqual([
      edge("t1", false),
      { kind: "background_tasks", tasks: [] },
    ]);
  });

  it("停止の操作が番の終わりを待つあいだにタスクが終わっても流さない", async () => {
    const agent = new ScriptedAgent(script);
    const { session, reports, output } = openReporting(agent);
    for (let index = 0; index < started.length; index++) await output.next();

    const stopping = session.interrupt();
    agent.finishBackground("t1");
    await stopping;
    await new Promise((resolve) => setImmediate(resolve));
    session.close();

    expect(reports).toEqual([]);
    expect(await drain(output)).toEqual([
      edge("t1", false),
      { kind: "background_tasks", tasks: [] },
      turnEnd("error_during_execution"),
    ]);
  });
});

describe("subagent の段", () => {
  it("起動の実行・始まり・サブエージェントの発言とツール・終わり・起動の結果を流し、続きの回は SendMessage から最初の起動に結びつける", async () => {
    const agent = new ScriptedAgent(
      {
        rules: [
          {
            match: "^任せる",
            steps: [
              {
                subagent: {
                  task: "a1",
                  description: "期限を調べる",
                  prompt: "決済の期限を調べて",
                  via: "Agent",
                  steps: [
                    { text: "読みます" },
                    { tool: "Read", input: { file_path: "a.ts" }, result: "x" },
                  ],
                  end: { status: "completed", summary: "30 日です" },
                },
              },
              { end: "success" },
            ],
          },
          {
            match: "^続き",
            steps: [
              {
                subagent: {
                  task: "a1",
                  prompt: "60 日の場合も",
                  via: "SendMessage",
                  steps: [{ text: "続けます" }],
                  end: { status: "failed", summary: "分かりません", notify: false },
                },
              },
              { end: "success" },
            ],
          },
        ],
      },
      counter(),
    );
    const session = agent.open(params);
    const output = session.output[Symbol.asyncIterator]();
    try {
      session.send({ text: "任せる", images: [] });
      expect(await turn(output)).toEqual([
        initOutput("session"),
        {
          kind: "tool_use",
          uuid: "u2",
          toolUseId: "u1",
          name: "Agent",
          input: { description: "期限を調べる", prompt: "決済の期限を調べて" },
          parentToolUseId: null,
        },
        {
          kind: "subagent_started",
          uuid: "u3",
          taskId: "a1",
          runId: "a1-1",
          toolUseId: "u1",
          background: false,
          description: "期限を調べる",
          subagentType: null,
          prompt: "決済の期限を調べて",
        },
        { kind: "assistant_text", uuid: "u4", text: "読みます", parentToolUseId: "u1" },
        {
          kind: "tool_use",
          uuid: "u6",
          toolUseId: "u5",
          name: "Read",
          input: { file_path: "a.ts" },
          parentToolUseId: "u1",
        },
        {
          kind: "tool_result",
          uuid: "u7",
          toolUseId: "u5",
          isError: false,
          content: "x",
          images: [],
          omittedImages: 0,
          diff: null,
          parentToolUseId: "u1",
        },
        {
          kind: "subagent_ended",
          uuid: "u8",
          taskId: "a1",
          runId: "a1-1",
          status: "completed",
          summary: "30 日です",
          usage: null,
        },
        {
          kind: "tool_result",
          uuid: "u9",
          toolUseId: "u1",
          isError: false,
          content: "30 日です",
          images: [],
          omittedImages: 0,
          diff: null,
          parentToolUseId: null,
        },
        turnEnd("success"),
      ]);
      session.send({ text: "続き", images: [] });
      expect(await turn(output)).toEqual([
        {
          kind: "tool_use",
          uuid: "u11",
          toolUseId: "u10",
          name: "SendMessage",
          input: { to: "a1", message: "60 日の場合も" },
          parentToolUseId: null,
        },
        {
          kind: "subagent_started",
          uuid: "u12",
          taskId: "a1",
          runId: "a1-2",
          toolUseId: "u10",
          background: false,
          description: "",
          subagentType: null,
          prompt: "60 日の場合も",
        },
        { kind: "assistant_text", uuid: "u13", text: "続けます", parentToolUseId: "u1" },
        {
          kind: "tool_result",
          uuid: "u14",
          toolUseId: "u10",
          isError: true,
          content: "分かりません",
          images: [],
          omittedImages: 0,
          diff: null,
          parentToolUseId: null,
        },
        turnEnd("success"),
      ]);
    } finally {
      session.close();
    }
  });

  it("終わりの無い裏の段はタスクに足して番を進め、finishSubagent で終わりと起動の結果を流してタスクから外す", async () => {
    const agent = new ScriptedAgent(
      {
        rules: [
          {
            match: "^裏",
            steps: [
              {
                subagent: {
                  task: "a1",
                  description: "裏",
                  via: "Agent",
                  background: true,
                  steps: [],
                },
              },
              { end: "success" },
            ],
          },
        ],
      },
      counter(),
    );
    const session = agent.open(params);
    const output = session.output[Symbol.asyncIterator]();
    try {
      session.send({ text: "裏", images: [] });
      expect((await turn(output)).map((o) => o.kind)).toEqual([
        "init",
        "tool_use",
        "background_task",
        "background_tasks",
        "subagent_started",
        "turn_end",
      ]);
      agent.finishSubagent("a1", { status: "stopped", summary: "止めました" });
      expect(
        await Promise.all([output.next(), output.next(), output.next(), output.next()]).then((r) =>
          r.map((n) => n.value),
        ),
      ).toEqual([
        {
          kind: "subagent_ended",
          uuid: "u4",
          taskId: "a1",
          runId: "a1-1",
          status: "stopped",
          summary: "止めました",
          usage: null,
        },
        {
          kind: "tool_result",
          uuid: "u5",
          toolUseId: "u1",
          isError: true,
          content: "止めました",
          images: [],
          omittedImages: 0,
          diff: null,
          parentToolUseId: null,
        },
        edge("a1", false),
        { kind: "background_tasks", tasks: [] },
      ]);
    } finally {
      session.close();
    }
  });

  it("終わりの無い前景の段を流しているあいだに止めると、起動の結果を失敗で流してから番を終える", async () => {
    const agent = new ScriptedAgent(
      {
        rules: [
          {
            match: "^前景",
            steps: [{ subagent: { task: "a1", description: "前景", via: "Agent", steps: [] } }],
          },
        ],
      },
      counter(),
    );
    const session = agent.open(params);
    const output = session.output[Symbol.asyncIterator]();
    try {
      session.send({ text: "前景", images: [] });
      await output.next();
      await output.next();
      await output.next();
      await session.interrupt();
      expect(await turn(output)).toEqual([
        {
          kind: "tool_result",
          uuid: "u4",
          toolUseId: "u1",
          isError: true,
          content: "サブエージェントを止めました",
          images: [],
          omittedImages: 0,
          diff: null,
          parentToolUseId: null,
        },
        turnEnd("error_during_execution"),
      ]);
    } finally {
      session.close();
    }
  });
});

describe("ステータスラインの値の台本", () => {
  it("session を init に載せ、end の values を番の終わりの前のコンテキストと effort と、番の終わりの値にする", async () => {
    const agent = new ScriptedAgent({
      session: {
        model: "claude-opus-5-5",
        modelDisplayName: "Opus 5.5",
        thinking: true,
        fast: true,
      },
      rules: [],
      fallback: [
        {
          end: "success",
          values: {
            apiDurationMs: 397_000,
            costUsd: 3.57,
            contextTokens: 152_000,
            contextWindow: 1_000_000,
            effort: "high",
          },
        },
      ],
    });
    const session = agent.open(params);
    session.send({ text: "hi", images: [] });
    expect(await turn(session.output[Symbol.asyncIterator]())).toEqual([
      {
        kind: "init",
        sessionId: "session",
        model: "claude-opus-5-5",
        modelDisplayName: "Opus 5.5",
        thinking: true,
        fast: true,
      },
      { kind: "context_usage", model: "claude-opus-5-5", tokens: 152_000 },
      { kind: "effort", level: "high" },
      {
        ...turnEnd("success"),
        apiDurationMs: 397_000,
        costUsd: 3.57,
        contextWindows: { "claude-opus-5-5": 1_000_000 },
      },
    ]);
    session.close();
  });

  it("session と values が無ければ、init のモデルを fake にし、番の終わりの値を 0 と空にする", async () => {
    const agent = new ScriptedAgent({ rules: [], fallback: [{ end: "success" }] });
    const session = agent.open(params);
    session.send({ text: "hi", images: [] });
    expect(await turn(session.output[Symbol.asyncIterator]())).toEqual([
      {
        kind: "init",
        sessionId: "session",
        model: "fake",
        modelDisplayName: null,
        thinking: null,
        fast: false,
      },
      {
        kind: "turn_end",
        subtype: "success",
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
        },
        costUsd: 0,
        durationMs: 0,
        apiDurationMs: 0,
        contextWindows: {},
        fast: false,
        permissionDenials: 0,
        terminalReason: null,
      },
    ]);
    session.close();
  });

  it("rate_limit の段の利用枠の種類と使用率を流す", async () => {
    const agent = new ScriptedAgent({
      rules: [],
      fallback: [
        { rate_limit: { status: "allowed", rateLimitType: "seven_day", utilization: 0.82 } },
        { end: "success" },
      ],
    });
    const session = agent.open(params);
    session.send({ text: "hi", images: [] });
    const outputs = await turn(session.output[Symbol.asyncIterator]());
    expect(outputs.filter((output) => output.kind === "rate_limit")).toEqual([
      {
        kind: "rate_limit",
        status: "allowed",
        resetsAt: null,
        overageStatus: null,
        errorCode: null,
        rateLimitType: "seven_day",
        utilization: 0.82,
        raw: {
          rate_limit_info: { status: "allowed", rateLimitType: "seven_day", utilization: 0.82 },
        },
      },
    ]);
    session.close();
  });

  it.each([
    {
      name: "台本の usage_windows を答える",
      usage: { available: true, fiveHour: null, sevenDay: { percent: 78, resetsAt: 1 } },
      expected: {
        value: { available: true, fiveHour: null, sevenDay: { percent: 78, resetsAt: 1 } },
      },
    },
    {
      name: "usage_windows が fail なら失敗を返す",
      usage: "fail" as const,
      expected: { error: { message: "利用量の問い合わせに失敗しました。" } },
    },
    {
      name: "usage_windows が無ければ、利用枠が使えないと答える",
      usage: undefined,
      expected: { value: { available: false, fiveHour: null, sevenDay: null } },
    },
  ])("利用量の問い合わせは、$name", async ({ usage, expected }) => {
    const agent = new ScriptedAgent({
      rules: [],
      ...(usage === undefined ? {} : { usage_windows: usage }),
    });
    const session = agent.open(params);
    expect(await session.usageWindows()).toEqual(expected);
    session.close();
  });
});
