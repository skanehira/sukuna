import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BufferController } from "../buffer/controller";
import { ConversationSession } from "../lib/conversation/session";
import { WorkMonitor, WorkingActivity } from "../lib/conversation/work-monitor";
import type { ConversationApi, Event, Snapshot } from "../lib/conversation/types";
import type { ProgressResponse } from "../../shared/progress/schema";
import type { ServerMessage } from "../../shared/ws";
import { WorkingLine } from "./working-line";

const start = 1_764_000_000_000;
const schedule = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};
const disposals: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});
afterEach(() => {
  cleanup();
  disposals.splice(0).forEach((dispose) => dispose());
  vi.useRealTimers();
});
const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

const message = (seq: number, at: number): Event => ({
  seq,
  createdAt: at,
  type: "user_message",
  payload: { text: "依頼", images: [], origin: "developer" },
});
const toolUse = (seq: number, at: number): Event => ({
  seq,
  createdAt: at,
  type: "tool_use",
  payload: {
    tool_use_id: "call",
    name: "Bash",
    input: { command: "npm test" },
    parent_tool_use_id: null,
  },
});

async function open({
  events,
  issueStage,
  reducedMotion = false,
}: {
  events: Event[];
  issueStage?: { stageStartedAt: number };
  reducedMotion?: boolean;
}) {
  const snapshot: Snapshot = {
    conversation: {
      id: "c",
      projectId: "p",
      projectName: "shop",
      title: "会話",
      kind: issueStage ? "impl" : "chat",
      issueId: issueStage ? "i" : null,
      provider: "claude",
      parentConversationId: null,
      cwd: "/work",
      worktree: null,
      runState: "working",
      stopReason: null,
      resetsAt: null,
      lastSeq: events.length,
      lastReadSeq: events.length,
      lastPosition: null,
      closedAt: null,
    },
    draft: null,
    queue: [],
    pendingAnswers: null,
    pendingPermission: null,
    backgroundWait: null,
  };
  const controller = new BufferController({ url: "/conversations/c" });
  const env = { clientId: "one", id: () => "one", now: () => Date.now(), schedule };
  const session = new ConversationSession(
    "c",
    {
      get: async () => snapshot,
      events: async () => ({ events, lastSeq: events.length, hasMore: false }),
    } as Partial<ConversationApi> as ConversationApi,
    controller,
    env,
  );
  await session.load();
  let progress: ProgressResponse = {
    conversationId: "c",
    activity: issueStage
      ? {
          stage: "implement",
          stageLabel: "実装",
          stageStartedAt: issueStage.stageStartedAt,
          lastAction: "Bash(npm test)",
          lastActionAt: start,
        }
      : {
          stage: "reply",
          stageLabel: "応答",
          stageStartedAt: events[0]!.createdAt,
          lastAction: "応答を作成中",
          lastActionAt: null,
        },
    timeline: null,
    readError: null,
  };
  const monitor = new WorkMonitor(
    session,
    {
      api: async () => progress,
      now: env.now,
      schedule,
      storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      motion: { subscribe: () => () => {}, snapshot: () => reducedMotion },
    },
    issueStage ? { kind: "issue", id: "i" } : undefined,
  );
  disposals.push(monitor.connect());
  const view = render(<WorkingActivity monitor={monitor} session={session} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  const receive = (value: Omit<ServerMessage, "topic">) =>
    act(() => session.receive({ topic: "conversation:c", ...value } as ServerMessage));
  const receiveEvent = (event: Event) =>
    receive({
      seq: event.seq,
      type: "event",
      payload: {
        conversation_id: "c",
        seq: event.seq,
        type: event.type,
        payload: event.payload,
        created_at: event.createdAt,
        sdk_uuid: null,
      } as never,
    });
  return {
    snapshot,
    session,
    receive,
    receiveEvent,
    monitor,
    answer(activity: ProgressResponse["activity"]) {
      progress = { ...progress, activity };
    },
    text: () => view.container.textContent,
  };
}

it("印を 120 ミリ秒ごとに替え、✽ まで進んだら同じ形を逆にたどって · に戻る", () => {
  const view = render(
    <WorkingLine
      status={{
        action: "考え中",
        turnStartedAt: start,
        outputTokens: null,
        samples: [],
        heldRate: null,
        online: true,
        stage: null,
      }}
      still={false}
      now={() => Date.now()}
      schedule={schedule}
    />,
  );
  const marks = [view.container.firstElementChild?.textContent];
  for (let frame = 0; frame < 10; frame++) {
    advance(120);
    marks.push(view.container.firstElementChild?.textContent);
  }
  expect(marks).toEqual(["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢", "·"]);
});

it("番の経過もトークンの数も分からなければ、括弧ごと出さない", () => {
  const view = render(
    <WorkingLine
      status={{
        action: "考え中",
        turnStartedAt: null,
        outputTokens: null,
        samples: [],
        heldRate: null,
        online: true,
        stage: null,
      }}
      still
      now={() => Date.now()}
      schedule={schedule}
    />,
  );
  expect(view.container.textContent).toBe("✻ 考え中…");
});

it("印を止めていても、番の経過を 1 秒ごとに計算し直す", () => {
  const view = render(
    <WorkingLine
      status={{
        action: "考え中",
        turnStartedAt: start - 59_000,
        outputTokens: null,
        samples: [],
        heldRate: null,
        online: true,
        stage: null,
      }}
      still
      now={() => Date.now()}
      schedule={schedule}
    />,
  );
  expect(view.container.textContent).toBe("✻ 考え中… (59秒)");
  advance(1000);
  expect(view.container.textContent).toBe("✻ 考え中… (1分0秒)");
});

it("開発者が始めた会話では、動き・番の経過・トークンの数だけを出し、最後にしたことを出さない", async () => {
  const { receive, text } = await open({
    events: [message(1, start - 8000)],
    reducedMotion: true,
  });
  receive({ seq: 1, type: "output_tokens", payload: { tokens: 120 } });
  expect(text()).toBe("✻ 考え中… (8秒 · ↓ 120 トークン)");
});

it("（US-078）開発者が始めた会話の AI が実装を始めたことを知らせると、工程の変化を受けて読み直し、工程「実装」とその経過を続ける", async () => {
  const { monitor, text, ...progress } = await open({
    events: [message(1, start - 8000)],
    reducedMotion: true,
  });
  expect(text()).toBe("✻ 考え中… (8秒)");
  progress.answer({
    stage: "implement",
    stageLabel: "実装",
    stageStartedAt: start - 3 * 60_000,
    lastAction: "応答を作成中",
    lastActionAt: null,
  });
  await act(async () => {
    monitor.receive({
      topic: "conversation:c",
      seq: 1,
      type: "changed",
      payload: { parts: ["stage"] },
    });
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(text()).toBe("✻ 考え中… (8秒) / 実装 3分");
});

it("issue では工程とその経過を続け、結果の届いていないツールの実行があるあいだはツールを実行中と出す", async () => {
  const { receive, receiveEvent, text } = await open({
    events: [message(1, start - 125_000), toolUse(2, start - 10_000)],
    issueStage: { stageStartedAt: start - 11 * 60_000 },
    reducedMotion: true,
  });
  receive({ seq: 2, type: "output_tokens", payload: { tokens: 2149 } });
  expect(text()).toBe("✻ ツールを実行中… (2分5秒 · ↓ 2.1k トークン) / 実装 11分");
  receiveEvent({
    seq: 3,
    createdAt: start,
    type: "tool_result",
    payload: { tool_use_id: "call", is_error: false, content: "ok", truncated: false, bytes: 2 },
  });
  expect(text()).toBe("✻ 考え中… (2分5秒 · ↓ 2.1k トークン) / 実装 11分");
});

it.each([
  {
    type: "answer",
    payload: {
      request_id: "q",
      answers: { 方針: { choices: ["A"], text: null } },
      as_message: false,
    },
  },
  { type: "permission_decision", payload: { request_id: "q", behavior: "allow" } },
] as const)("$type を受けると、その時刻から番の経過とトークンの数を数え直す", async (answer) => {
  const { receive, receiveEvent, text } = await open({
    events: [message(1, start - 600_000)],
    reducedMotion: true,
  });
  receive({ seq: 1, type: "output_tokens", payload: { tokens: 120 } });
  receiveEvent({ seq: 2, createdAt: start, ...answer } as Event);
  advance(3000);
  expect(text()).toBe("✻ 考え中… (3秒)");
  receive({ seq: 2, type: "output_tokens", payload: { tokens: 0 } });
  expect(text()).toBe("✻ 考え中… (3秒)");
  receive({ seq: 2, type: "output_tokens", payload: { tokens: 5 } });
  expect(text()).toBe("✻ 考え中… (3秒 · ↓ 5 トークン · 1 tok/s)");
});

it("（US-078）考え中のあいだは直近 5 秒の出力の速さを tok/s で出し、ツールを実行中のあいだは考え中の最後に求めた速さを出し続ける", async () => {
  const { receive, receiveEvent, text } = await open({
    events: [message(1, start)],
    reducedMotion: true,
  });
  receive({ seq: 1, type: "output_tokens", payload: { tokens: 100 } });
  advance(1000);
  receive({ seq: 1, type: "output_tokens", payload: { tokens: 200 } });
  expect(text()).toBe("✻ 考え中… (1秒 · ↓ 200 トークン · 100 tok/s)");

  receiveEvent(toolUse(2, start + 1000));
  advance(10_000);

  expect(text()).toBe("✻ ツールを実行中… (11秒 · ↓ 200 トークン · 100 tok/s)");
});

it("ツールを実行中から考え中に戻ると、新しい速さを求められるまではツールの前の速さを出し、求められたら置き換える", async () => {
  const { receive, receiveEvent, text } = await open({
    events: [message(1, start)],
    reducedMotion: true,
  });
  receive({ seq: 1, type: "output_tokens", payload: { tokens: 100 } });
  advance(1000);
  receive({ seq: 1, type: "output_tokens", payload: { tokens: 200 } });
  receiveEvent(toolUse(2, start + 1000));
  advance(1000);
  receiveEvent({
    seq: 3,
    createdAt: start + 2000,
    type: "tool_result",
    payload: { tool_use_id: "call", is_error: false, content: "ok", truncated: false, bytes: 2 },
  });
  receive({ seq: 3, type: "output_tokens", payload: { tokens: 300 } });
  const resumed = text();
  advance(1000);

  receive({ seq: 3, type: "output_tokens", payload: { tokens: 350 } });

  expect({ resumed, measured: text() }).toEqual({
    resumed: "✻ 考え中… (2秒 · ↓ 300 トークン · 100 tok/s)",
    measured: "✻ 考え中… (3秒 · ↓ 350 トークン · 50 tok/s)",
  });
});

it("新しい番が始まると、前の番で求めた速さを出さない", async () => {
  const { receive, receiveEvent, text } = await open({
    events: [message(1, start)],
    reducedMotion: true,
  });
  receive({ seq: 1, type: "output_tokens", payload: { tokens: 100 } });
  advance(1000);
  receive({ seq: 1, type: "output_tokens", payload: { tokens: 200 } });
  receiveEvent(toolUse(2, start + 1000));

  receiveEvent(message(3, start + 1000));
  receive({ seq: 3, type: "output_tokens", payload: { tokens: 50 } });

  expect(text()).toBe("✻ 考え中… (0秒 · ↓ 50 トークン)");
});

it("ツールを実行中から考え中に戻ると、戻った後に最初に受けたトークンの数を速さの基準にする", async () => {
  const { receive, receiveEvent, text } = await open({
    events: [message(1, start - 10_000), toolUse(2, start - 5000)],
    reducedMotion: true,
  });
  receive({ seq: 2, type: "output_tokens", payload: { tokens: 1000 } });
  advance(1000);
  receiveEvent({
    seq: 3,
    createdAt: start + 1000,
    type: "tool_result",
    payload: { tool_use_id: "call", is_error: false, content: "ok", truncated: false, bytes: 2 },
  });
  receive({ seq: 3, type: "output_tokens", payload: { tokens: 1200 } });
  advance(1000);

  receive({ seq: 3, type: "output_tokens", payload: { tokens: 1300 } });

  expect(text()).toBe("✻ 考え中… (12秒 · ↓ 1.3k トークン · 100 tok/s)");
});

it("つながらないあいだは出力の速さを出さず、つなぎ直した後は最初に受けたトークンの数を速さの基準にする", async () => {
  const { session, receive, text } = await open({
    events: [message(1, start)],
    reducedMotion: true,
  });
  receive({ seq: 1, type: "output_tokens", payload: { tokens: 100 } });
  advance(1000);
  receive({ seq: 1, type: "output_tokens", payload: { tokens: 200 } });

  act(() => session.connection(false));
  expect(text()).toBe("✻ 考え中… (1秒 · ↓ 200 トークン)");

  act(() => session.connection(true));
  receive({ seq: 1, type: "output_tokens", payload: { tokens: 1000 } });
  advance(1000);
  receive({ seq: 1, type: "output_tokens", payload: { tokens: 1050 } });
  expect(text()).toBe("✻ 考え中… (2秒 · ↓ 1.0k トークン · 50 tok/s)");
});

it("つなぎ直した後、つなぎ直しの読み直しの結果が届く前に再送された起点のイベントでは、つなぎ直す前に始めた読み込みが終わっていても見本を空のままにし、次のトークンの数から速さを求める", async () => {
  const { session, receive, receiveEvent, text } = await open({
    events: [message(1, start - 10_000)],
    reducedMotion: true,
  });
  const before = session.load();
  act(() => session.connection(false));
  act(() => {
    session.connection(true);
    session.expectReplay();
  });
  await act(() => before);

  receiveEvent(message(2, start - 2000));
  receive({ seq: 2, type: "output_tokens", payload: { tokens: 1500 } });
  advance(1000);
  receive({ seq: 2, type: "output_tokens", payload: { tokens: 1520 } });

  expect(text()).toBe("✻ 考え中… (3秒 · ↓ 1.5k トークン · 20 tok/s)");
});

it("つなぎ直した時点の最後のイベントまでの再送では見本を空のままにし、その後に届いた起点のイベントでは、後の読み込みで先に受けていても見本をその時刻と値 0 にする", async () => {
  const events = [message(1, start - 10_000)];
  const { session, receive, receiveEvent, text } = await open({ events, reducedMotion: true });
  act(() => session.connection(false));
  act(() => {
    session.connection(true);
    session.expectReplay();
  });
  const replayed = message(2, start - 2000);
  events.push(replayed);
  await act(() => session.load());

  receiveEvent(replayed);
  receive({ seq: 2, type: "output_tokens", payload: { tokens: 1500 } });
  advance(1000);
  receive({ seq: 2, type: "output_tokens", payload: { tokens: 1520 } });
  const replay = text();
  const fresh = message(3, start + 1000);
  events.push(fresh);
  await act(() => session.load());
  receiveEvent(fresh);
  advance(1000);
  receive({ seq: 3, type: "output_tokens", payload: { tokens: 100 } });

  expect({ replay, fresh: text() }).toEqual({
    replay: "✻ 考え中… (3秒 · ↓ 1.5k トークン · 20 tok/s)",
    fresh: "✻ 考え中… (1秒 · ↓ 100 トークン · 100 tok/s)",
  });
});

it("動きを減らす設定のときは、タイマーを進めても印を ✻ で止め、経過だけを進める", async () => {
  const { text } = await open({ events: [message(1, start)], reducedMotion: true });
  expect(text()).toBe("✻ 考え中… (0秒)");
  advance(1200);
  expect(text()).toBe("✻ 考え中… (1秒)");
});

it("つながらないあいだは印を ✻ で止め、つなぎ直すと次の知らせまでトークンの数を出さない", async () => {
  const { session, receive, text } = await open({ events: [message(1, start)] });
  receive({ seq: 1, type: "output_tokens", payload: { tokens: 120 } });
  expect(text()).toBe("· 考え中… (0秒 · ↓ 120 トークン)");
  act(() => session.connection(false));
  advance(1200);
  expect(text()).toBe("✻ 考え中… (1秒 · ↓ 120 トークン)");
  act(() => session.connection(true));
  advance(120);
  expect(text()).toBe("✢ 考え中… (1秒)");
});

it("AI が作業中でなくなると、作業中の表示を消す", async () => {
  const { snapshot, receive, text } = await open({
    events: [message(1, start)],
    reducedMotion: true,
  });
  expect(text()).toBe("✻ 考え中… (0秒)");
  snapshot.conversation.runState = "stopped";
  receive({
    seq: 1,
    type: "state",
    payload: { run_state: "stopped", stop_reason: "user", resets_at: null },
  });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(text()).toBe("");
});
