import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptedAgent, turnEnd } from "./scripted-agent";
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
      { kind: "init", sessionId: "session", commands: [] },
      { kind: "background_task", taskId: "t1", running: true },
      { kind: "background_tasks", tasks: [{ taskId: "t1", ambient: false }] },
      { kind: "background_task", taskId: "t2", running: true },
      {
        kind: "background_tasks",
        tasks: [
          { taskId: "t1", ambient: false },
          { taskId: "t2", ambient: true },
        ],
      },
      turnEnd("success"),
    ]);

    agent.finishBackground("t1");

    expect(await turn(output)).toEqual([
      { kind: "background_task", taskId: "t1", running: false },
      { kind: "background_tasks", tasks: [{ taskId: "t2", ambient: true }] },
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

  expect(await drain(output)).toEqual([
    { kind: "background_task", taskId: "t1", running: false },
    { kind: "background_tasks", tasks: [] },
  ]);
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
    { kind: "init", sessionId: "session", commands: [] },
    { kind: "background_task", taskId: "t1", running: true },
    { kind: "background_tasks", tasks: [{ taskId: "t1", ambient: false }] },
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
      { kind: "background_task", taskId: "t1", running: false },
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
      { kind: "background_task", taskId: "t1", running: false },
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
      { kind: "background_task", taskId: "t1", running: false },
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
      { kind: "background_task", taskId: "t1", running: false },
      { kind: "background_tasks", tasks: [] },
      turnEnd("error_during_execution"),
    ]);
  });
});
