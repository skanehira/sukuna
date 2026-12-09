import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import type { IssueView } from "../../shared/issue/schema";
import { board, card, inboxFixture } from "../lib/inbox.test-support";
import { IssueApiError } from "../pages/issue/issue-api";
import { issueView } from "../pages/issue/issue.test-support";
import { appServices, openPhone } from "./app.test-support";
import {
  assistantText,
  conversationFixture,
  createMemoryNavigation,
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
