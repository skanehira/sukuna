import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { z } from "zod";
import { expect, it, vi } from "vite-plus/test";
import type { OpenParams } from "../domain/agent-port";
import type { Clock } from "../domain/clock";
import { CodexAppServer } from "./codex-app-server";
import { codexProtocol } from "./codex-protocol";
import { CodexRpc } from "./codex-rpc";
import { systemClock } from "./system-clock";

function childWithStreams() {
  return Object.assign(new ChildProcess(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
}

function transport() {
  const child = childWithStreams();
  const writes: unknown[] = [];
  child.stdin.on("data", (chunk) => writes.push(JSON.parse(chunk.toString())));
  const closed = vi.fn();
  const warn = vi.fn();
  const rpc = new CodexRpc(
    child,
    { closed, warn, notification: () => {}, request: async () => ({}) },
    {
      now: () => 0,
      setTimeout: () => () => {},
    },
  );
  const deliver = (frame: unknown) => child.stdout.write(`${JSON.stringify(frame)}\n`);
  return { child, writes, closed, warn, rpc, deliver };
}

it("応答の順番が逆でも要求の ID で結び、知らない ID と重複を読み飛ばす", async () => {
  const { rpc, deliver, writes, child, warn } = transport();
  const model = rpc.request("model/list", {}, z.string());
  const stop = rpc.request("turn/interrupt", {}, z.string());
  deliver({ id: 4, result: "unrelated" });
  deliver({ id: 1, result: "interrupted" });
  deliver({ id: 1, result: "duplicate" });

  expect(writes).toEqual([
    { id: 0, method: "model/list", params: {} },
    { id: 1, method: "turn/interrupt", params: {} },
  ]);
  await expect(stop).resolves.toBe("interrupted");
  deliver({ id: 0, result: "model" });
  await expect(model).resolves.toBe("model");
  expect(warn).not.toHaveBeenCalled();
  child.emit("close", 0, null);
});

it("壊れた行を警告して読み飛ばし、接続が切れたら待っている要求を失敗にする", async () => {
  const { child, rpc, closed, warn } = transport();
  const first = rpc.request("model/list", {}, z.string());
  const second = rpc.request("account/read", {}, z.string());
  child.stdout.write("{broken\n");
  child.stderr.write("final stderr\n");
  child.emit("close", 1, null);

  await expect(first).rejects.toThrow("Codex が終了しました: 1");
  await expect(second).rejects.toThrow("Codex が終了しました: 1");
  expect(warn.mock.calls).toMatchObject([
    ["Codex の app-server の行を読めませんでした。", expect.any(Error)],
    ["Codex の app-server との接続が閉じました。", "final stderr"],
  ]);
  expect(closed).toHaveBeenCalledTimes(1);
});

it("相手の拒否は Error と元のメッセージで返し、次の要求は同じ接続で受け付ける", async () => {
  const { child, rpc, deliver, closed, warn } = transport();
  const rejected = rpc.request("model/list", {}, z.string());
  deliver({ id: 0, error: { code: -32602, message: "無効な設定", data: { reason: "private" } } });
  await expect(rejected).rejects.toBeInstanceOf(Error);
  await expect(rejected).rejects.toHaveProperty("message", "無効な設定");
  const next = rpc.request("model/list", {}, z.string());
  deliver({ id: 1, result: "model" });
  await expect(next).resolves.toBe("model");
  expect(closed).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
  child.emit("close", 0, null);
});

const model = {
  id: "fake",
  model: "fake",
  displayName: "Fake",
  isDefault: true,
  supportedReasoningEfforts: [],
};
const clock = { now: () => 0, setTimeout: () => () => {} };

const completionReplies: Record<string, unknown> = {
  initialize: {},
  "model/list": { data: [model], nextCursor: null },
  "thread/start": { thread: { id: "thread" } },
  "turn/start": { turn: { id: "turn" } },
};

it.each([
  { at: "initialize", codexErrorInfo: null, expected: "request_rejected" },
  { at: "model/list", codexErrorInfo: null, expected: "request_rejected" },
  { at: "thread/start", codexErrorInfo: null, expected: "request_rejected" },
  { at: "turn/start", codexErrorInfo: null, expected: "request_rejected" },
  { at: "stdout", codexErrorInfo: null, expected: "connection" },
  { at: "turn/completed", codexErrorInfo: "usageLimitExceeded", expected: "usage_limit" },
  { at: "turn/completed", codexErrorInfo: "internalServerError", expected: "execution" },
  { at: "turn/completed", codexErrorInfo: null, expected: "success" },
])(
  "標準入出力の $at $codexErrorInfo から短い生成を $expected と判定する",
  async ({ at, codexErrorInfo, expected }) => {
    const child = childWithStreams();
    const warn = vi.fn();
    const receive = (frame: unknown) => child.stdout.write(`${JSON.stringify(frame)}\n`);
    const agent = new CodexAppServer({
      stateDir: "/synthetic",
      clock,
      spawn: (_cwd, _flags, events) => new CodexRpc(child, events, clock),
      tools: () => [],
      harnessIdentity: () => ({ name: "synthetic", version: "1" }),
      warn,
    });
    child.stdin.on("data", (chunk) => {
      const { id, method } = codexProtocol.frame.parse(JSON.parse(chunk.toString()));
      if (id === undefined || method === undefined) return;
      if (method === at) {
        receive({
          id,
          error: { code: -32602, message: "非公開のエラー", data: "非公開の応答データ" },
        });
        return;
      }
      receive({ id, result: completionReplies[method] });
      if (method !== "turn/start") return;
      if (at === "stdout") {
        child.stderr.write("非公開の標準エラー\n");
        child.stdout.end();
        return;
      }
      receive({
        method: "item/completed",
        params: {
          threadId: "thread",
          item: { id: "item", type: "agentMessage", text: "作業の報告" },
        },
      });
      receive({
        method: "turn/completed",
        params: {
          threadId: "thread",
          turn: codexErrorInfo
            ? {
                id: "turn",
                status: "failed",
                error: { message: "非公開のエラー", codexErrorInfo },
              }
            : { id: "turn", status: "completed" },
        },
      });
    });
    try {
      const result = await agent.complete({
        provider: "codex",
        model: "small",
        purpose: "timeline_report",
        system: "要約する",
        prompt: "非公開の作業記録",
        title: "報告",
      });
      if (expected === "success")
        expect(result._unsafeUnwrap()).toEqual({
          text: "作業の報告",
          inputTokens: 0,
          outputTokens: 0,
        });
      else expect(result._unsafeUnwrapErr().kind).toBe(expected);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      child.emit("close", 0, null);
    }
  },
);

const earlierUsage = {
  primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 400 },
  secondary: { usedPercent: 80, windowDurationMins: 10_080, resetsAt: 900 },
};
const latestUsage = { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 800 } };

function usageTransport(
  readLimits: (id: string | number, deliver: (...frames: unknown[]) => void) => void,
  requestClock: Clock = clock,
) {
  const child = childWithStreams();
  const deliver = (...frames: unknown[]) =>
    child.stdout.write(frames.map((f) => JSON.stringify(f)).join("\n") + "\n");
  const agent = new CodexAppServer({
    stateDir: "/synthetic",
    clock: requestClock,
    spawn: (_cwd, _flags, events) => new CodexRpc(child, events, requestClock),
    tools: () => [],
    harnessIdentity: () => ({ name: "synthetic", version: "1" }),
    warn: () => {},
  });
  child.stdin.on("data", (chunk) => {
    const { id, method } = codexProtocol.frame.parse(JSON.parse(chunk.toString()));
    if (id === undefined || method === undefined) return;
    if (method === "account/rateLimits/read") {
      readLimits(id, deliver);
      return;
    }
    if (method === "turn/start") {
      deliver({ id, result: { turn: { id: "turn" } } });
      setImmediate(() =>
        deliver({
          method: "turn/completed",
          params: {
            threadId: "thread",
            turn: {
              id: "turn",
              status: "failed",
              error: { message: "synthetic usage limit", codexErrorInfo: "usageLimitExceeded" },
            },
          },
        }),
      );
      return;
    }
    const replies: Record<string, unknown> = {
      initialize: {},
      "account/read": { account: { type: "chatgpt" }, requiresOpenaiAuth: true },
      "thread/start": { thread: { id: "thread" }, model: "fake" },
      "model/list": { data: [model], nextCursor: null },
      "thread/backgroundTerminals/list": { data: [], nextCursor: null },
    };
    if (method in replies) deliver({ id, result: replies[method] });
  });
  const params: OpenParams = {
    provider: "codex",
    sessionId: "synthetic",
    resume: false,
    cwd: "/synthetic",
    model: null,
    permissionMode: "default",
    appendSystemPrompt: "",
    appTools: [],
    context: { conversationId: "synthetic", projectId: "synthetic", issueId: null },
    onQuestion: async () => ({}),
    onPermission: async () => ({ behavior: "deny", message: "synthetic" }),
  };
  return { session: agent.open(params), child, deliver };
}

const usageNotification = {
  method: "account/rateLimits/updated",
  params: { rateLimits: latestUsage },
};

it("同じ標準出力の塊に入った照会の応答と通知を受信順に利用枠へ反映する", async () => {
  const { session, child } = usageTransport((id, deliver) =>
    deliver({ id, result: { rateLimits: earlierUsage } }, usageNotification),
  );
  const output = session.output[Symbol.asyncIterator]();
  try {
    await session.initialized?.();
    await output.next();
    await output.next();
    expect((await session.usageWindows())._unsafeUnwrap()).toMatchObject({
      fiveHour: { percent: 10, resetsAt: 400_000 },
      sevenDay: { percent: 80, resetsAt: 900_000 },
      observation: 1,
    });
    expect((await output.next()).value).toMatchObject({
      kind: "usage_windows",
      fiveHour: { percent: 100, resetsAt: 800_000 },
      sevenDay: { percent: 80, resetsAt: 900_000 },
      observation: 2,
    });
    expect((await output.next()).value).toMatchObject({ kind: "rate_limit", resetsAt: 800 });
    session.send({ text: "synthetic", images: [] });
    expect((await output.next()).value).toMatchObject({
      kind: "rate_limit",
      status: "rejected",
      resetsAt: 800,
    });
  } finally {
    session.close();
    child.emit("close", 0, null);
  }
});

it.each([
  { name: "照会が失敗した後の空の応答は通知済みの復帰時刻を保つ", timing: "expired" },
  { name: "期限に届いた空の応答はタイマーの処理前でも復帰時刻を保つ", timing: "deadline" },
  { name: "期限内に受け取った空の応答は通知済みの復帰時刻を消す", timing: "timely" },
])("$name", async ({ timing }) => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let readRequested!: (id: string | number) => void;
  const requested = new Promise<string | number>((resolve) => {
    readRequested = resolve;
  });
  const { session, child, deliver } = usageTransport(readRequested, systemClock);
  const output = session.output[Symbol.asyncIterator]();
  try {
    await session.initialized?.();
    await output.next();
    await output.next();
    deliver(usageNotification);
    expect((await output.next()).value).toMatchObject({ kind: "usage_windows" });
    expect((await output.next()).value).toMatchObject({ kind: "rate_limit", resetsAt: 800 });

    const read = session.usageWindows();
    const id = await requested;
    if (timing === "expired") {
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await read).isErr()).toBe(true);
    } else if (timing === "deadline") vi.setSystemTime(Date.now() + 10_000);
    else await vi.advanceTimersByTimeAsync(9_999);
    deliver({ id, result: { rateLimits: {} } });
    if (timing === "timely")
      expect((await read)._unsafeUnwrap()).toEqual({
        available: true,
        fiveHour: null,
        sevenDay: null,
        observation: 2,
      });
    else
      expect((await read)._unsafeUnwrapErr()).toEqual({ message: "10 秒たっても届きませんでした" });

    session.send({ text: "synthetic", images: [] });
    expect((await output.next()).value).toMatchObject({
      kind: "rate_limit",
      status: "rejected",
      resetsAt: timing === "timely" ? null : 800,
    });
  } finally {
    session.close();
    child.emit("close", 0, null);
    vi.useRealTimers();
  }
});
