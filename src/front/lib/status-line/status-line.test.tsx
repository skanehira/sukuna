import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { PublicStatusLine, UsageWindows } from "../../../shared/status-line";
import { App } from "../../App";
import { BufferController } from "../../buffer/controller";
import { InboxPage } from "../../pages/inbox";
import { createNavigation } from "../../shell/navigation";
import { createConversationApi } from "../conversation/api";
import type { Snapshot } from "../conversation/types";
import { createConversationWorkspace } from "../conversation/workspace";
import { inboxFixture } from "../inbox.test-support";
import type { RealtimeSocket } from "../realtime";
import { createStatusLineSource } from "./use-status-line";

const stops: (() => void)[] = [];
afterEach(() => {
  cleanup();
  stops.splice(0).forEach((stop) => stop());
  served = snapshot;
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
const api = createConversationApi(async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes("/conversations/c"))
    return Response.json({ error: { code: "not_found", message: "ありません" } }, { status: 404 });
  return Response.json(
    url.includes("/events") ? { events: [], hasMore: false, lastSeq: 0 } : structuredClone(served),
  );
});
const retries: (() => void)[] = [];
const env = {
  clientId: "tab",
  id: () => "id",
  now: () => now,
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

async function openApp(fetched: (UsageWindows | null)[] = [windows]) {
  const navigation = createNavigation({ kind: "home" }, () => {});
  const controller = new BufferController({ navigate: navigation.navigate });
  const realtime = realtimeStub();
  const workspace = createConversationWorkspace(api, controller, env, () => realtime, {});
  stops.push(workspace.start());
  let reads = 0;
  const clock = fakeClock(now);
  const source = createStatusLineSource({
    conversation: workspace.statusLine,
    subscribeApp: (receive) => workspace.subscribeChanges("app", receive),
    fetchWindows: async () => fetched[Math.min(reads++, fetched.length - 1)] ?? null,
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
  it("会話を開くと、モードの札の右に、その会話の経過時間・料金・コンテキスト・利用枠・モデル・セッションが並ぶ", async () => {
    const { controller } = await openApp();
    await act(async () => controller.navigate("/conversations/c"));
    await waitFor(() =>
      expect(status()).toBe(
        "NORMAL6m37s | $3.57 | ctx:15% | 7d:78% →12/6 16:00 | Opus 5.5, high, think | sid:a02857f8",
      ),
    );
  });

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

  it("会話を出していない画面へ移ると、モードの札と利用枠だけが出る", async () => {
    const { controller } = await openApp();
    await act(async () => controller.navigate("/conversations/c"));
    await waitFor(() => expect(status()).toContain("sid:a02857f8"));
    await act(async () => controller.navigate("/"));
    await waitFor(() => expect(status()).toBe("NORMAL7d:78% →12/6 16:00"));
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
      shown: statusLine,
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
    expect({ conversation, file }).toEqual({ conversation: statusLine, file: null });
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
      payload: { ...windows, fiveHour: { percent: 36, resetsAt: null } },
    });
    const received = status();
    act(() => realtime.onclose?.());
    act(() => retries.splice(0).forEach((retry) => retry()));
    await act(async () => realtime.onopen?.());
    await waitFor(() => expect(status()).toBe("NORMAL7d:90%"));
    expect({ received, reads: reads() }).toEqual({
      received: "NORMAL5h:36%, 7d:78% →12/6 16:00",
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
          content: <InboxPage store={store} controller={controller} />,
        })}
      />,
    );
    await screen.findByText("会話: 予約 API の壁打ち", { exact: true });
    expect(status()).toBe("NORMAL");
  });
});
