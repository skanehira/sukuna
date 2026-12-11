import { expect, it } from "vite-plus/test";
import { ClaudeAgentSdk, type QueryLike } from "./claude-agent-sdk";
import { AsyncQueue } from "../../../../shared/async-queue";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentOutput, OpenParams } from "../domain/agent-port";

function open(
  overrides: Partial<OpenParams>,
  initialization: () => Promise<unknown> = () => Promise.resolve({}),
) {
  const captured: { prompt?: AsyncIterable<SDKUserMessage>; options?: Options } = {};
  const messages = new AsyncQueue<unknown>();
  const query: QueryLike = {
    [Symbol.asyncIterator]: () => messages[Symbol.asyncIterator](),
    interrupt: () => Promise.resolve(),
    stopTask: () => Promise.resolve(),
    supportedCommands: () => Promise.resolve([]),
    initializationResult: initialization,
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
  const session = sdk.open({
    provider: "claude",
    sessionId: "session",
    resume: true,
    cwd: "/repo",
    model: null,
    permissionMode: "bypassPermissions",
    appendSystemPrompt: "",
    appTools: [],
    context: { conversationId: "c", projectId: "p", issueId: null },
    onQuestion: () => Promise.resolve({}),
    onPermission: () => Promise.resolve({ behavior: "allow" }),
    ...overrides,
  });
  return { session, captured, messages };
}

it("発言の手前から作り直すときは、保存した会話を resume で開き、残す位置と捨てる発言の uuid を SDK に渡す", () => {
  const { captured } = open({ resumeAt: { sessionAt: "kept-turn", dropsTurn: "retracted" } });

  expect({
    resume: captured.options?.resume,
    sessionId: captured.options?.sessionId,
    resumeSessionAt: captured.options?.resumeSessionAt,
    resumeDropsTurn: captured.options?.resumeDropsTurn,
  }).toEqual({
    resume: "session",
    sessionId: undefined,
    resumeSessionAt: "kept-turn",
    resumeDropsTurn: "retracted",
  });
});

it("uuid を付けて送った発言は、SDK の発言の uuid にその値を渡す", async () => {
  const { session, captured } = open({});

  session.send({ text: "直して", images: [], uuid: "prompt-1" });

  expect(await captured.prompt?.[Symbol.asyncIterator]().next()).toEqual({
    done: false,
    value: {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "直して" }] },
      parent_tool_use_id: null,
      session_id: "session",
      origin: { kind: "human" },
      uuid: "prompt-1",
    },
  });
});

it("SDK が発言の始まり (command_lifecycle の started) を流すと、その発言の uuid の prompt_started を出す", async () => {
  const { session, messages } = open({});
  messages.push({
    type: "command_lifecycle",
    command_uuid: "prompt-1",
    state: "queued",
    uuid: "frame-1",
  });
  messages.push({
    type: "command_lifecycle",
    command_uuid: "prompt-1",
    state: "started",
    uuid: "frame-2",
  });
  messages.close();

  const outputs: AgentOutput[] = [];
  for await (const output of session.output) outputs.push(output);

  expect(outputs).toEqual([{ kind: "prompt_started", uuid: "prompt-1" }]);
});

it("作り直しの確認は、SDK の初期化が通れば成功を返し、断られたらその文を返す", async () => {
  const accepted = open({}).session;
  const refused = open({}, () =>
    Promise.reject(new Error("Resume rejected by --resume-drops-turn: range contains")),
  ).session;

  expect({
    accepted: (await accepted.initialized!()).isOk(),
    refused: (await refused.initialized!())._unsafeUnwrapErr(),
  }).toEqual({
    accepted: true,
    refused: { message: "Resume rejected by --resume-drops-turn: range contains" },
  });
});
