import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import type { IssueView } from "../../shared/issue/schema";
import { board, card, inboxFixture } from "../lib/inbox.test-support";
import { IssueApiError } from "../pages/issue/issue-api";
import { diagramImageUrl } from "../lib/files/markdown-mermaid";
import { issueView } from "../pages/issue/issue.test-support";
import { appServices, openPhone } from "./app.test-support";
import type { PhoneServices } from "./PhoneApp";
import { createStatusLineSource } from "../lib/status-line/use-status-line";
import {
  assistantText,
  conversationFixture,
  createMemoryNavigation,
  scheduler,
  snapshot,
  userMessage,
} from "./phone.test-support";

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => cleanup());

async function openApp(url: string, issue: () => Promise<IssueView> = async () => issueView()) {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  const { services } = appServices(
    url,
    { inbox: inboxFixture().store, issues: { ...appServices(url).services.issues, get: issue } },
    fixture,
  );
  await openPhone(services);
  return fixture;
}

it("スレッドの URL を開くと、スレッドの会話を読み込む", async () => {
  const fixture = await openApp("/conversations/c1?thread=t1");

  expect(fixture.api.get.mock.calls).toEqual([["t1"]]);
});

it("issue の URL を開くと、issue の担当の会話を読み込む", async () => {
  const fixture = await openApp("/issues/i1", async () =>
    issueView({
      id: "i1",
      state: "implementing",
      conversations: [{ id: "c9", kind: "impl", runState: "working" }],
    }),
  );

  expect(fixture.api.get.mock.calls).toEqual([["c9"]]);
});

it("見つからない issue の URL を開くと、「開いた対象が見つかりません。一覧から選び直してください」を出す", async () => {
  await openApp("/issues/gone", async () => {
    throw new IssueApiError(
      "not_found",
      "issue またはプロジェクトが見つかりません。読み直してください。",
    );
  });

  expect((await screen.findByText(/見つかりません/)).textContent).toBe(
    "開いた対象が見つかりません。一覧から選び直してください",
  );
});

it("一覧でスレッドの回答が届いた issue の行を押すと、担当の会話をスレッドのシートを開いた状態で出す", async () => {
  const fixture = conversationFixture(snapshot({ id: "c9" }), [userMessage(1, "始めて")]);
  const row = card({
    key: "issue:i1",
    kind: "issue",
    id: "i1",
    title: "#12 予約を確保する",
    reason: "thread",
  });
  const { services } = appServices(
    "/",
    {
      inbox: inboxFixture(board({ urgent: [row] })).store,
      issues: {
        ...appServices("/").services.issues,
        get: async () =>
          issueView({
            id: "i1",
            state: "implementing",
            conversations: [{ id: "c9", kind: "impl", runState: "idle" }],
          }),
      },
    },
    fixture,
  );
  await openPhone(services);

  await act(async () => {
    fireEvent.click(await screen.findByRole("link", { name: /#12 予約を確保する/ }));
  });

  expect(services.navigation.current()).toBe("/issues/i1/conversation");
  expect(await screen.findByRole("dialog", { name: "スレッド 0 件" })).toBeTruthy();
});

it("会話のシートを開いてブラウザの戻るを押すと、シートだけが閉じ、会話の画面と URL は残る", async () => {
  const navigation = createMemoryNavigation("/");
  const { services } = appServices("/", { navigation });
  await openPhone(services);
  await act(async () => navigation.open("/conversations/c1"));
  fireEvent.click(await screen.findByRole("button", { name: "この会話" }));
  expect(screen.getByRole("dialog", { name: "この会話" })).toBeTruthy();

  await act(async () => navigation.browserBack());

  expect({
    url: navigation.current(),
    sheets: screen.queryAllByRole("dialog").length,
    composer: screen.getByRole("textbox", { name: "返事" }).tagName,
  }).toEqual({ url: "/conversations/c1", sheets: 0, composer: "TEXTAREA" });
});

it("一覧の行からスレッドのシートを開いた状態で開いた会話で、シートの「閉じる」を押すと、シートだけを閉じて会話に留まる", async () => {
  const navigation = createMemoryNavigation("/");
  const { services } = appServices("/", { navigation });
  await openPhone(services);
  await act(async () => navigation.open("/conversations/c1", "threads"));

  fireEvent.click(
    within(await screen.findByRole("dialog", { name: "スレッド 0 件" })).getByRole("button", {
      name: "閉じる",
    }),
  );

  expect({
    url: navigation.current(),
    sheets: screen.queryAllByRole("dialog").length,
    composer: screen.getByRole("textbox", { name: "返事" }).tagName,
  }).toEqual({ url: "/conversations/c1", sheets: 0, composer: "TEXTAREA" });
});

it("会話のシートから「ファイル」を開いてブラウザの戻るで会話に戻り、上の「戻る」を押すと、会話を開く前の画面に戻る", async () => {
  const navigation = createMemoryNavigation("/");
  const { services } = appServices("/", { navigation });
  await openPhone(services);
  await act(async () => navigation.open("/conversations/c1"));
  fireEvent.click(await screen.findByRole("button", { name: "この会話" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "ファイル" }));
  });
  await act(async () => navigation.browserBack());
  const returned = { url: navigation.current(), sheets: screen.queryAllByRole("dialog").length };

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "戻る" }));
  });

  expect({ returned, url: navigation.current() }).toEqual({
    returned: { url: "/conversations/c1", sheets: 0 },
    url: "/",
  });
});

it("質問のシートをブラウザの戻るで閉じると、シートを閉じて会話に留まり、もう一度選んだ範囲から書き始められる", async () => {
  const fixture = conversationFixture(snapshot(), [
    userMessage(1, "期限を決めて"),
    assistantText(2, "期限は **30 分** です"),
  ]);
  const navigation = createMemoryNavigation("/conversations/c1");
  const { services } = appServices("/conversations/c1", { navigation }, fixture);
  await openPhone(services);
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node && node.textContent !== "30 分") node = walker.nextNode();
  const range = document.createRange();
  range.setStart(node!, 0);
  range.setEnd(node!, 4);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
  fireEvent.click(await screen.findByRole("button", { name: "質問" }));
  expect(screen.getByRole("dialog", { name: "質問" })).toBeTruthy();

  await act(async () => navigation.browserBack());

  expect({
    url: navigation.current(),
    sheets: screen.queryAllByRole("dialog").length,
    band: screen.getByText(/^選んだ範囲/).textContent,
  }).toEqual({ url: "/conversations/c1", sheets: 0, band: "選んだ範囲: 30 分" });
});

function toolImageEvents(ids: string[]) {
  return [
    {
      type: "tool_use",
      payload: {
        tool_use_id: "t1",
        name: "Bash",
        input: { command: "shot" },
        parent_tool_use_id: null,
      },
      seq: 1,
      createdAt: 1000,
    },
    {
      type: "tool_result",
      payload: {
        tool_use_id: "t1",
        content: "",
        is_error: false,
        parent_tool_use_id: null,
        images: ids.map((id) => ({ id, media_type: "image/png" })),
      },
      seq: 2,
      createdAt: 2000,
    },
  ] as never[];
}

async function openViewerApp(ids: string[], orientation?: PhoneServices["orientation"]) {
  const fixture = conversationFixture(snapshot(), toolImageEvents(ids));
  const navigation = createMemoryNavigation("/conversations/c1");
  const { services } = appServices(
    "/conversations/c1",
    { navigation, ...(orientation ? { orientation } : {}) },
    fixture,
  );
  await openPhone(services);
  return navigation;
}

const viewerState = () => {
  const viewer = screen.queryByRole("dialog", { name: "画像のビューア" });
  return viewer
    ? {
        title: within(viewer).getByRole("heading").textContent,
        src: viewer.querySelector("img")?.getAttribute("src") ?? null,
      }
    : null;
};

const touch = (x: number, y = 100) => ({ clientX: x, clientY: y });

it("（US-081）会話の画像を押すと画像のビューアを画面いっぱいに開いて押した画像を出し、左に払うと同じ並びの次の画像に替わり、「閉じる」で会話に戻る", async () => {
  const navigation = await openViewerApp(["a", "b", "c"]);

  fireEvent.click(await screen.findByRole("button", { name: "画像 2 / 3" }));
  const opened = viewerState();
  const area = screen
    .getByRole("dialog", { name: "画像のビューア" })
    .querySelector("[data-viewer-area]")!;
  fireEvent.touchStart(area, { touches: [touch(300)], changedTouches: [touch(300)] });
  fireEvent.touchMove(area, { touches: [touch(200)], changedTouches: [touch(200)] });
  fireEvent.touchEnd(area, { touches: [], changedTouches: [touch(200)] });
  const swiped = viewerState();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
  });

  expect({
    opened,
    swiped,
    closed: viewerState(),
    url: navigation.current(),
    composer: screen.getByRole("textbox", { name: "返事" }).tagName,
  }).toEqual({
    opened: { title: "画像 2 / 3", src: "/api/conversations/c1/images/b" },
    swiped: { title: "画像 3 / 3", src: "/api/conversations/c1/images/c" },
    closed: null,
    url: "/conversations/c1",
    composer: "TEXTAREA",
  });
});

it("画像のビューアの「前の画像」「次の画像」で画像を替え、端の画像ではその向きのボタンを押せない", async () => {
  await openViewerApp(["a", "b"]);
  fireEvent.click(await screen.findByRole("button", { name: "画像 1 / 2" }));
  const buttons = () => ({
    title: viewerState()?.title,
    previous: (screen.getByRole("button", { name: "前の画像" }) as HTMLButtonElement).disabled,
    next: (screen.getByRole("button", { name: "次の画像" }) as HTMLButtonElement).disabled,
  });
  const first = buttons();

  fireEvent.click(screen.getByRole("button", { name: "次の画像" }));

  expect({ first, last: buttons() }).toEqual({
    first: { title: "画像 1 / 2", previous: true, next: false },
    last: { title: "画像 2 / 2", previous: false, next: true },
  });
});

it("画像のビューアで読み込めない画像は、画像の代わりに「画像が見つかりません」を出す", async () => {
  await openViewerApp(["gone"]);
  fireEvent.click(await screen.findByRole("button", { name: "画像 1 / 1" }));
  const viewer = screen.getByRole("dialog", { name: "画像のビューア" });

  fireEvent.error(viewer.querySelector("img")!);

  expect(within(viewer).getByText("画像が見つかりません").textContent).toBe("画像が見つかりません");
});

it("画像のビューアで 2 本の指で広げてから画面の向きを変えると、拡大を 1 倍に戻す", async () => {
  let current = "portrait";
  const listeners = new Set<() => void>();
  await openViewerApp(["a"], {
    snapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  fireEvent.click(await screen.findByRole("button", { name: "画像 1 / 1" }));
  const viewer = screen.getByRole("dialog", { name: "画像のビューア" });
  const area = viewer.querySelector("[data-viewer-area]")!;
  const scale = () => (viewer.querySelector("img") as HTMLImageElement).style.transform;
  fireEvent.touchStart(area, { touches: [touch(100), touch(200)] });
  fireEvent.touchMove(area, { touches: [touch(50), touch(250)] });
  const zoomed = scale();

  await act(async () => {
    current = "landscape";
    listeners.forEach((listener) => listener());
  });

  expect({ zoomed, rotated: scale() }).toEqual({
    zoomed: "translate(0px, 0px) scale(2)",
    rotated: "translate(0px, 0px) scale(1)",
  });
});

it("画像のビューアで画像を 2 回続けて押すと 2 倍に拡大し、もう一度 2 回続けて押すと 1 倍に戻す", async () => {
  await openViewerApp(["a"]);
  fireEvent.click(await screen.findByRole("button", { name: "画像 1 / 1" }));
  const viewer = screen.getByRole("dialog", { name: "画像のビューア" });
  const area = viewer.querySelector("[data-viewer-area]")!;
  const scale = () => (viewer.querySelector("img") as HTMLImageElement).style.transform;
  const tap = () => {
    fireEvent.touchStart(area, { touches: [touch(100)], changedTouches: [touch(100)] });
    fireEvent.touchEnd(area, { touches: [], changedTouches: [touch(100)] });
  };

  tap();
  tap();
  const zoomed = scale();
  tap();
  tap();

  expect({ zoomed, reset: scale() }).toEqual({
    zoomed: "translate(0px, 0px) scale(2)",
    reset: "translate(0px, 0px) scale(1)",
  });
});

it("画像のビューアで 2 本の指で広げてから指を離すと、拡大したまま同じ画像を出す", async () => {
  await openViewerApp(["a", "b"]);
  fireEvent.click(await screen.findByRole("button", { name: "画像 1 / 2" }));
  const viewer = screen.getByRole("dialog", { name: "画像のビューア" });
  const area = viewer.querySelector("[data-viewer-area]")!;

  fireEvent.touchStart(area, { touches: [touch(100), touch(200)] });
  fireEvent.touchMove(area, { touches: [touch(50), touch(250)] });
  fireEvent.touchEnd(area, { touches: [touch(250)], changedTouches: [touch(50)] });
  fireEvent.touchEnd(area, { touches: [], changedTouches: [touch(250)] });

  expect({
    title: viewerState()?.title,
    transform: (viewer.querySelector("img") as HTMLImageElement).style.transform,
  }).toEqual({ title: "画像 1 / 2", transform: "translate(0px, 0px) scale(2)" });
});

async function openDiagramApp() {
  const svgs: Record<string, string> = {
    "graph TD": '<svg viewBox="0 0 200 100"><text>TD</text></svg>',
    "graph LR": '<svg viewBox="0 0 300 100"><text>LR</text></svg>',
  };
  const fixture = conversationFixture(snapshot(), [
    assistantText(1, "流れです\n```mermaid\ngraph TD\n```\n```mermaid\ngraph LR\n```"),
  ]);
  const { services } = appServices("/conversations/c1", {}, fixture);
  await openPhone(services, async (code) => svgs[code]);
  return { urls: [diagramImageUrl(svgs["graph TD"]), diagramImageUrl(svgs["graph LR"])] };
}

it("（US-081）AI の発言の Mermaid の図を押すと、図のビューアを開いて押した図を出し、左に払うと同じ発言の次の図に、「前の図」で前の図に替わる", async () => {
  const { urls } = await openDiagramApp();

  fireEvent.click(await screen.findByRole("button", { name: "図 1 / 2" }));
  const opened = viewerState();
  const area = screen
    .getByRole("dialog", { name: "画像のビューア" })
    .querySelector("[data-viewer-area]")!;
  fireEvent.touchStart(area, { touches: [touch(300)], changedTouches: [touch(300)] });
  fireEvent.touchMove(area, { touches: [touch(200)], changedTouches: [touch(200)] });
  fireEvent.touchEnd(area, { touches: [], changedTouches: [touch(200)] });
  const swiped = viewerState();
  fireEvent.click(screen.getByRole("button", { name: "前の図" }));

  expect({ opened, swiped, back: viewerState() }).toEqual({
    opened: { title: "図 1 / 2", src: urls[0] },
    swiped: { title: "図 2 / 2", src: urls[1] },
    back: { title: "図 1 / 2", src: urls[0] },
  });
});

it("図のビューアで図を画像として読み込めなければ、図の代わりに「図を出せませんでした」を出す", async () => {
  await openDiagramApp();
  fireEvent.click(await screen.findByRole("button", { name: "図 1 / 2" }));
  const viewer = screen.getByRole("dialog", { name: "画像のビューア" });

  fireEvent.error(viewer.querySelector("img")!);

  expect(within(viewer).getByText("図を出せませんでした").textContent).toBe("図を出せませんでした");
});

it("図のビューアでは、2 本の指で、図を元の大きさの 2 倍で出す拡大率まで広げられる", async () => {
  await openDiagramApp();
  fireEvent.click(await screen.findByRole("button", { name: "図 1 / 2" }));
  const viewer = screen.getByRole("dialog", { name: "画像のビューア" });
  const area = viewer.querySelector("[data-viewer-area]")!;
  const picture = viewer.querySelector("img")!;
  Object.defineProperty(picture, "naturalWidth", { value: 1000 });
  Object.defineProperty(picture, "offsetWidth", { value: 200 });

  fireEvent.touchStart(area, { touches: [touch(100), touch(200)] });
  fireEvent.touchMove(area, { touches: [touch(0), touch(2000)] });

  expect(picture.style.transform).toBe("translate(0px, 0px) scale(10)");
});

it("スマホでは利用枠の戻る時刻が過ぎると、一覧と会話の状況の行やシートで時刻だけが消える", async () => {
  const clock = scheduler();
  const time = clock.now();
  const navigation = createMemoryNavigation("/");
  const { services } = appServices("/", { navigation });
  const source = createStatusLineSource({
    conversation: { subscribe: () => () => {}, snapshot: () => null },
    subscribeApp: () => () => {},
    fetchWindows: async () => ({
      providers: ["claude"],
      windows: {
        claude: {
          fiveHour: { percent: 25, resetsAt: time + 1_000 },
          sevenDay: { percent: 30, resetsAt: time + 2_000 },
          observedAt: time,
        },
        codex: null,
      },
    }),
    now: clock.now,
    schedule: clock.schedule,
  });
  services.conversations.windows = source;
  const stop = source.start();
  try {
    await openPhone(services);
    const status = () => screen.getByRole("status", { name: "状況の行" });
    expect(status()).toHaveTextContent(/5h:25% →.+, 7d:30% →/);
    act(() => clock.advance(1_000));
    expect(status()).toHaveTextContent(/5h:25%, 7d:30% →/);

    await act(async () => {
      navigation.open("/conversations/c1");
    });
    await screen.findByRole("textbox", { name: "返事" });
    act(() => navigation.openSheet("status"));
    const sheet = () => screen.getByRole("dialog", { name: "状況" });
    expect(sheet()).toHaveTextContent(/5h:25%, 7d:30% →/);

    act(() => clock.advance(1_000));

    expect(status().textContent).toBe("5h:25%, 7d:30%");
    expect(within(sheet()).getByText("5h:25%, 7d:30%")).toBeVisible();
  } finally {
    stop();
  }
});
