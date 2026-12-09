import { act, cleanup, render, screen } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { IssueView } from "../../shared/issue/schema";
import { inboxFixture } from "../lib/inbox.test-support";
import { IssueApiError } from "../pages/issue/issue-api";
import { issueView } from "../pages/issue/issue.test-support";
import { PhoneApp, type PhoneServices } from "./PhoneApp";
import {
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
  const services: PhoneServices = {
    navigation: createMemoryNavigation(url),
    inbox: inboxFixture().store,
    search: vi.fn(async () => ({ results: [] })),
    issues: { get: issue },
    conversations: fixture.services,
    update: { snapshot: () => false, subscribe: () => () => {} },
    reload: vi.fn(),
  };
  await act(async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <PhoneApp services={services} />
      </SWRConfig>,
    );
  });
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
