import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type {
  PublicStatusLine,
  UsageWindows,
  UsageWindowsResponse,
} from "../../../shared/status-line";
import { App } from "../../App";
import { BufferController } from "../../buffer/controller";
import { InboxPage } from "../../pages/inbox";
import { createNavigation } from "../../shell/navigation";
import { createConversationApi } from "../conversation/api";
import type { Event, Snapshot } from "../conversation/types";
import { ShownWorking } from "../conversation/work-monitor";
import { createConversationWorkspace } from "../conversation/workspace";
import { inboxFixture, pageOptions } from "../inbox.test-support";
import type { RealtimeSocket } from "../realtime";
import type { ServerMessage } from "../../../shared/ws";
import { createStatusLineSource } from "./use-status-line";

const stops: (() => void)[] = [];
afterEach(() => {
  cleanup();
  stops.splice(0).forEach((stop) => stop());
  served = snapshot;
  servedEvents = [];
  eventReads.length = 0;
  time = now;
});

const now = Date.parse("2026-12-01T09:00:00+09:00");
const sevenDay = { percent: 78, resetsAt: Date.parse("2026-12-06T16:00:00+09:00") };
const windows: UsageWindows = { fiveHour: null, sevenDay, observedAt: now };
const statusLine: PublicStatusLine = {
  model: "Opus 5.5",
  effort: "high",
  thinking: true,
  fast: false,
  apiDurationMs: 397_000,
  costUsd: 3.57,
  contextPercent: 15.2,
  sessionId: "a02857f8-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
};
const snapshot: Snapshot = {
  conversation: {
    id: "c",
    projectId: "p",
    projectName: "p",
    title: "決済",
    kind: "chat",
    issueId: null,
    provider: "claude",
    parentConversationId: null,
    cwd: "/p",
    worktree: null,
    runState: "idle",
    stopReason: null,
    resetsAt: null,
    lastSeq: 0,
    lastReadSeq: 0,
    lastPosition: null,
    closedAt: null,
  },
  draft: null,
  queue: [],
  pendingAnswers: null,
  pendingPermission: null,
  backgroundWait: null,
  statusLine,
};
let served = snapshot;
let servedEvents: Event[] = [];
let time = now;
const eventReads: Promise<unknown>[] = [];
const conversationApi = createConversationApi(async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes("/conversations/c"))
    return Response.json({ error: { code: "not_found", message: "ありません" } }, { status: 404 });
  return Response.json(
    url.includes("/events")
      ? { events: servedEvents, hasMore: false, lastSeq: servedEvents.length }
      : structuredClone(served),
  );
});
const api: typeof conversationApi = {
  ...conversationApi,
  events: (id, after) => {
    const read = conversationApi.events(id, after);
    eventReads.push(read);
    return read;
  },
};
const retries: (() => void)[] = [];
const env = {
  clientId: "tab",
  id: () => "id",
  now: () => time,
  schedule: (run: () => void, ms: number) => {
    if (ms === 500) retries.push(run);
    return () => {};
  },
};
const status = () => screen.getByRole("status").textContent;

function fakeClock(start: number) {
  let time = start;
  let timers: { at: number; run: () => void }[] = [];
  return {
    now: () => time,
    schedule: (run: () => void, ms: number) => {
      const timer = { at: ms > 2 ** 31 - 1 ? time : time + ms, run };
      timers.push(timer);
      return () => {
        timers = timers.filter((other) => other !== timer);
      };
    },
    advance(ms: number) {
      time += ms;
      for (let runs = 0; ; runs++) {
        const due = timers.find((timer) => timer.at <= time);
        if (!due) return;
        if (runs === 100) throw new Error("過ぎた時刻の処理が仕掛け直され続ける");
        timers = timers.filter((timer) => timer !== due);
        due.run();
      }
    },
  };
}

function realtimeStub(): RealtimeSocket {
  return { onopen: null, onclose: null, onmessage: null, onerror: null, send() {}, close() {} };
}

const progress = {
  api: async () => ({ conversationId: "c", activity: null, timeline: null, readError: null }),
  storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
};

async function openApp(
  fetched: (UsageWindows | null)[] = [windows],
  options: Parameters<typeof createConversationWorkspace>[4] = {},
  workspaceName?: string,
) {
  const navigation = createNavigation({ kind: "home" }, () => {});
  const controller = new BufferController({ navigate: navigation.navigate });
  if (workspaceName)
    controller.options.workspace = { name: workspaceName, register: () => {}, picker: null };
  const realtime = realtimeStub();
  const workspace = createConversationWorkspace(api, controller, env, () => realtime, options);
  stops.push(workspace.start());
  let reads = 0;
  const clock = fakeClock(now);
  const source = createStatusLineSource({
    conversation: workspace.statusLine,
    subscribeApp: (receive) => workspace.subscribeChanges("app", receive),
    fetchWindows: async () => ({
      windows: { claude: fetched[Math.min(reads++, fetched.length - 1)] ?? null, codex: null },
      providers: ["claude"],
    }),
    now: clock.now,
    schedule: clock.schedule,
    timeZone: "Asia/Tokyo",
  });
  render(
    <SWRConfig value={{ provider: () => new Map(), revalidateOnFocus: false }}>
      <App
        controller={controller}
        navigation={navigation}
        loadScreen={workspace.loadScreen}
        connection={workspace.connection}
        statusLine={source}
        working={<ShownWorking source={workspace.working} />}
      />
    </SWRConfig>,
  );
  await act(async () => {
    stops.push(source.start());
    realtime.onopen?.();
  });
  const message = (data: unknown) =>
    act(() => realtime.onmessage?.({ data: JSON.stringify(data) }));
  return { controller, navigation, realtime, message, reads: () => reads, clock };
}

describe("ステータス行", () => {
  it("会話を開いたあとに、ステータス行の値が変わったと知らされると、会話を読み直してステータス行を新しい値に替える", async () => {
    const { controller, message } = await openApp();
    await act(async () => controller.navigate("/conversations/c"));
    await waitFor(() =>
      expect(status()).toBe(
        "NORMAL6m37s | $3.57 | ctx:15% | 7d:78% →12/6 16:00 | Opus 5.5, high, think | sid:a02857f8",
      ),
    );
    served = { ...snapshot, statusLine: { ...statusLine, costUsd: 4.12 } };
    message({
      topic: "conversation:c",
      seq: 1,
      type: "changed",
      payload: { parts: ["status_line"] },
    });
    await waitFor(() =>
      expect(status()).toBe(
        "NORMAL6m37s | $4.12 | ctx:15% | 7d:78% →12/6 16:00 | Opus 5.5, high, think | sid:a02857f8",
      ),
    );
  });

  it("（US-078）AI が作業中の会話を開くと、作業中の表示がステータスラインの文字列のすぐ右に出て会話のウィンドウの下端には出ず、一覧へ移ると消える", async () => {
    served = { ...snapshot, conversation: { ...snapshot.conversation, runState: "working" } };
    const { controller } = await openApp([windows], { progress }, "個人開発");
    await act(async () => controller.navigate("/conversations/c"));
    await waitFor(() =>
      expect(status()).toBe(
        "NORMAL個人開発6m37s | $3.57 | ctx:15% | 7d:78% →12/6 16:00 | Opus 5.5, high, think | sid:a02857f8· 考え中…",
      ),
    );
    const conversation = screen.getByRole("region", { name: "会話: 決済" });
    const shown = {
      statusLine: within(screen.getByRole("status")).getByLabelText("作業中の状況").textContent,
      conversation: conversation.querySelector('[aria-label="作業中の状況"]'),
    };

    await act(async () => controller.navigate("/"));

    await waitFor(() => expect(status()).toBe("NORMAL個人開発7d:78% →12/6 16:00"));
    expect(shown).toEqual({ statusLine: "· 考え中…", conversation: null });
  });

  it("つなぎ直した後に再送された番の始まりでは見本を置き換えず、再送の後に受けたトークンの数から速さを求める", async () => {
    served = { ...snapshot, conversation: { ...snapshot.conversation, runState: "working" } };
    const { controller, realtime, message } = await openApp([windows], { progress });
    await act(async () => controller.navigate("/conversations/c"));
    const working = () =>
      within(screen.getByRole("status")).queryByLabelText("作業中の状況")?.textContent;
    await waitFor(() => expect(working()).toBe("· 考え中…"));
    const started: Event = {
      seq: 1,
      createdAt: now - 2000,
      type: "user_message",
      payload: { text: "依頼", images: [], origin: "developer" },
    };
    servedEvents = [started];
    act(() => realtime.onclose?.());
    act(() => retries.splice(0).forEach((retry) => retry()));
    await act(async () => realtime.onopen?.());

    message({
      topic: "conversation:c",
      seq: 1,
      type: "event",
      payload: { ...started, conversation_id: "c", sdk_uuid: null, created_at: started.createdAt },
    });
    message({ topic: "conversation:c", seq: 1, type: "output_tokens", payload: { tokens: 1500 } });
    time += 1000;
    message({ topic: "conversation:c", seq: 1, type: "output_tokens", payload: { tokens: 1520 } });

    expect(working()).toBe("· 考え中… (3秒 · ↓ 1.5k トークン · 20 tok/s)");
  });

  it("一覧へ移ってから同じ会話に戻ると、離れていたあいだに始まった番の再送の始まりでは見本を置き換えず、戻った後に新しく始まった番では始まりを最初の見本にする", async () => {
    served = { ...snapshot, conversation: { ...snapshot.conversation, runState: "working" } };
    const { controller, message } = await openApp([windows], { progress });
    await act(async () => controller.navigate("/conversations/c"));
    const working = () =>
      within(screen.getByRole("status")).queryByLabelText("作業中の状況")?.textContent;
    await waitFor(() => expect(working()).toBe("· 考え中…"));
    await act(async () => controller.navigate("/"));
    const started: Event = {
      seq: 1,
      createdAt: now - 2000,
      type: "user_message",
      payload: { text: "依頼", images: [], origin: "developer" },
    };
    servedEvents = [started];
    await act(async () => controller.navigate("/conversations/c"));
    await act(() => Promise.all(eventReads));
    const event = (value: Event) =>
      message({
        topic: "conversation:c",
        seq: value.seq,
        type: "event",
        payload: { ...value, conversation_id: "c", sdk_uuid: null, created_at: value.createdAt },
      });

    event(started);
    message({ topic: "conversation:c", seq: 1, type: "output_tokens", payload: { tokens: 1500 } });
    time += 1000;
    message({ topic: "conversation:c", seq: 1, type: "output_tokens", payload: { tokens: 1520 } });
    const replay = working();
    event({ ...started, seq: 2, createdAt: time });
    time += 1000;
    message({ topic: "conversation:c", seq: 2, type: "output_tokens", payload: { tokens: 100 } });

    expect({ replay, fresh: working() }).toEqual({
      replay: "· 考え中… (3秒 · ↓ 1.5k トークン · 20 tok/s)",
      fresh: "· 考え中… (1秒 · ↓ 100 トークン · 100 tok/s)",
    });
  });

  it("issue の画面では、会話の表示に出している会話と issue の見守りを作業中の表示に使い、設計の表示へ替えると出さない", async () => {
    const navigation = createNavigation({ kind: "home" }, () => {});
    const controller = new BufferController({ navigate: navigation.navigate });
    const workspace = createConversationWorkspace(api, controller, env, () => realtimeStub(), {
      progress,
    });
    stops.push(workspace.start());
    const session = await workspace.loadConversation("c");
    const monitor = workspace.issueMonitor(session, "i1");
    controller.options.url = "/issues/i1/conversation";
    const stop = workspace.subscribeIssueConversation(session, monitor);
    const shown = workspace.working.snapshot();
    stop();
    controller.options.url = "/issues/i1/design";
    expect({ shown, design: workspace.working.snapshot() }).toEqual({
      shown: { session, monitor },
      design: null,
    });
  });

  it("issue の画面では、会話の表示に出している会話の値を出し、設計や差分の表示へ替えると会話の値を出さない", async () => {
    const navigation = createNavigation({ kind: "home" }, () => {});
    const controller = new BufferController({ navigate: navigation.navigate });
    const workspace = createConversationWorkspace(api, controller, env, () => realtimeStub(), {});
    stops.push(workspace.start());
    const session = await workspace.loadConversation("c");
    controller.options.url = "/issues/i1/conversation";
    const stop = workspace.subscribeIssueConversation(session);
    const shown = workspace.statusLine.snapshot();
    stop();
    controller.options.url = "/issues/i1/design";
    expect({ shown, design: workspace.statusLine.snapshot() }).toEqual({
      shown: snapshot,
      design: null,
    });
  });

  it("会話の URL にファイルなどの表示が付くと、その会話の値を出さない", async () => {
    const controller = new BufferController();
    const workspace = createConversationWorkspace(api, controller, env, () => realtimeStub(), {});
    stops.push(workspace.start());
    const session = await workspace.loadConversation("c");
    const stop = workspace.subscribeIssueConversation(session);
    controller.options.url = "/conversations/c";
    const conversation = workspace.statusLine.snapshot();
    controller.options.url = "/conversations/c/file?path=a.ts";
    const file = workspace.statusLine.snapshot();
    stop();
    expect({ conversation, file }).toEqual({ conversation: snapshot, file: null });
  });

  it("利用枠の配信を受けると利用枠の要素を替え、つなぎ直すと利用枠を読み直す", async () => {
    const reread: UsageWindows = {
      fiveHour: null,
      sevenDay: { percent: 90, resetsAt: null },
      observedAt: now,
    };
    const { message, realtime, reads } = await openApp([windows, windows, reread]);
    await waitFor(() => expect(status()).toBe("NORMAL7d:78% →12/6 16:00"));
    message({
      topic: "app",
      seq: 1,
      type: "usage_windows",
      payload: {
        providers: ["claude", "codex"],
        windows: {
          claude: { ...windows, fiveHour: { percent: 36, resetsAt: null } },
          codex: { ...windows, fiveHour: { percent: 52, resetsAt: null }, sevenDay: null },
        },
      },
    });
    const received = status();
    act(() => realtime.onclose?.());
    act(() => retries.splice(0).forEach((retry) => retry()));
    await act(async () => realtime.onopen?.());
    await waitFor(() => expect(status()).toBe("NORMAL7d:90%"));
    expect({ received, reads: reads() }).toEqual({
      received: "NORMALclaude 5h:36%, 7d:78% →12/6 16:00 | codex 5h:52%",
      reads: 3,
    });
  });

  it("利用枠の戻る時刻を過ぎると、画面を移らなくても、過ぎた窓の戻る時刻だけが消える", async () => {
    const { clock } = await openApp([
      {
        fiveHour: { percent: 36, resetsAt: now + 60_000 },
        sevenDay: { percent: 78, resetsAt: now + 120_000 },
        observedAt: now,
      },
    ]);
    await waitFor(() => expect(status()).toBe("NORMAL5h:36% →12/1 09:01, 7d:78% →12/1 09:02"));
    act(() => clock.advance(60_000));
    const fiveHourPassed = status();
    act(() => clock.advance(60_000));
    expect({ fiveHourPassed, bothPassed: status() }).toEqual({
      fiveHourPassed: "NORMAL5h:36%, 7d:78% →12/1 09:02",
      bothPassed: "NORMAL5h:36%, 7d:78%",
    });
  });

  it("戻る時刻が 2^31-1 ms より先の窓も、時計を起こし続けずに戻る時刻を出し、過ぎると戻る時刻だけを消す", async () => {
    const thirtyDays = 30 * 24 * 60 * 60 * 1000;
    const { clock } = await openApp([
      {
        fiveHour: null,
        sevenDay: { percent: 78, resetsAt: now + thirtyDays },
        observedAt: now,
      },
    ]);
    await waitFor(() => expect(status()).toBe("NORMAL7d:78% →12/31 09:00"));
    act(() => clock.advance(1));
    const waiting = status();
    act(() => clock.advance(thirtyDays - 1));
    expect({ waiting, passed: status() }).toEqual({
      waiting: "NORMAL7d:78% →12/31 09:00",
      passed: "NORMAL7d:78%",
    });
  });

  it("一覧の画面でも、キーのヒント・件数・ウィンドウの名前・「:h ヘルプ」を出さない", async () => {
    const navigation = createNavigation({ kind: "home" }, () => {});
    const controller = new BufferController({ navigate: navigation.navigate });
    const { store } = inboxFixture();
    render(
      <App
        controller={controller}
        navigation={navigation}
        loadScreen={async () => ({
          kind: "ready",
          title: "一覧",
          fullWindow: true,
          content: <InboxPage {...pageOptions(store, controller)} />,
        })}
      />,
    );
    await screen.findByText("会話: 予約 API の壁打ち", { exact: true });
    expect(status()).toBe("NORMAL");
  });
});

it.each(["配信", "再接続後の読み込み"])(
  "古い利用枠の読み込みが、%sによるプロバイダーの組を上書きしない",
  async (update) => {
    const old: UsageWindowsResponse = {
      providers: ["claude"],
      windows: { claude: windows, codex: null },
    };
    const latest: UsageWindowsResponse = {
      providers: ["codex"],
      windows: { claude: windows, codex: windows },
    };
    let receive!: (message?: ServerMessage) => void;
    const reads: ((value: UsageWindowsResponse) => void)[] = [];
    const source = createStatusLineSource({
      conversation: { subscribe: () => () => {}, snapshot: () => null },
      subscribeApp: (listener) => {
        receive = listener;
        return () => {};
      },
      fetchWindows: () =>
        new Promise((resolve) => {
          reads.push(resolve);
        }),
      now: () => now,
      schedule: () => () => {},
    });
    stops.push(source.start());
    if (update === "配信") {
      receive({ topic: "app", seq: 1, type: "usage_windows", payload: latest });
    } else {
      receive();
      reads[1](latest);
      await Promise.resolve();
    }

    expect(source.snapshot().usage).toEqual(latest);
    reads[0](old);
    await Promise.resolve();

    expect(source.snapshot().usage).toEqual(latest);
  },
);
