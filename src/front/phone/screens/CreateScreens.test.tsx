import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { IssueView } from "../../../shared/issue/schema";
import { issueView } from "../../pages/issue/issue.test-support";
import { appServices, openPhone } from "../app.test-support";
import type { PhoneServices } from "../PhoneApp";
import { snapshot } from "../phone.test-support";

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => cleanup());

it("プロジェクトの画面の「+」から会話を始めると、そのプロジェクトと選んだ作業の場所で会話を始めて最初の指示を送り、その会話の画面に置き換える", async () => {
  const { services, conversation } = appServices("/projects/p1", {
    startConversation: vi.fn(async () => ({
      conversation: snapshot({ id: "c7" }).conversation,
      notice: null,
    })),
  });
  await openPhone(services);

  fireEvent.click(await screen.findByRole("button", { name: "会話を始める" }));
  fireEvent.change(screen.getByRole("combobox", { name: "作業する場所" }), {
    target: { value: "project" },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "最初の指示" }), {
    target: { value: "在庫の期限を調べて" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送って始める" }));
  });

  expect(vi.mocked(services.startConversation).mock.calls).toEqual([["p1", { kind: "project" }]]);
  expect(conversation.api.send.mock.calls.map(([id, body]) => [id, body.text])).toEqual([
    ["c7", "在庫の期限を調べて"],
  ]);
  expect(services.navigation.current()).toBe("/conversations/c7");
});

it("会話を始めるで既存の worktree を読めないと、作業する場所の下に読めなかった理由を出し、別のプロジェクトを選ぶと消える", async () => {
  const { services } = appServices("/projects/p1", {
    worktrees: vi.fn(async (project: string) => {
      if (project === "p1") throw new Error("worktree を読めませんでした");
      return [];
    }),
  });
  await openPhone(services);

  fireEvent.click(await screen.findByRole("button", { name: "会話を始める" }));
  const field = screen.getByRole("combobox", { name: "作業する場所" }).closest("label")!;
  await waitFor(() =>
    expect(field.nextElementSibling?.textContent).toBe(
      "既存の worktree を読めませんでした: worktree を読めませんでした",
    ),
  );
  await act(async () => {
    fireEvent.change(screen.getByRole("combobox", { name: "プロジェクト" }), {
      target: { value: "p" },
    });
  });

  expect(vi.mocked(services.worktrees).mock.calls).toEqual([["p1"], ["p"]]);
  await waitFor(() =>
    expect(field.nextElementSibling).toBe(
      screen.getByRole("textbox", { name: "最初の指示" }).closest("label"),
    ),
  );
});

it("issue を作るで「下書きとして保存」を押すと、下書きを作って戻り、「下書きを保存しました」を出す", async () => {
  const { services } = appServices("/projects/p1/issue-new");
  vi.mocked(services.issues.create).mockResolvedValue(issueView({ id: "i9", state: "draft" }));
  await openPhone(services);

  fireEvent.change(screen.getByRole("textbox", { name: "題名" }), {
    target: { value: "在庫の期限を延ばす" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "下書きとして保存" }));
  });

  expect(vi.mocked(services.issues.create).mock.calls).toEqual([
    ["p1", { title: "在庫の期限を延ばす", body: "", priority: null, dependsOn: [] }],
  ]);
  expect(vi.mocked(services.issues.confirm).mock.calls).toEqual([]);
  expect(screen.getByRole("alert").textContent).toBe("下書きを保存しました");
  expect(services.navigation.current()).toBe("/");
});

it("issue を作るで題名を書いて「確定する」を押すと、下書きを作ってから確定して戻る", async () => {
  const { services } = appServices("/projects/p1/issue-new");
  vi.mocked(services.issues.create).mockResolvedValue(issueView({ id: "i9", state: "draft" }));
  await openPhone(services);

  fireEvent.change(screen.getByRole("textbox", { name: "題名" }), {
    target: { value: "在庫の期限を延ばす" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "確定する" }));
  });

  expect(vi.mocked(services.issues.confirm).mock.calls).toEqual([["i9"]]);
  expect(services.navigation.current()).toBe("/");
});

async function startConversation(services: ReturnType<typeof appServices>["services"]) {
  await openPhone(services);
  const start = await screen.findByRole("button", { name: "会話を始める" });
  await act(async () => {
    fireEvent.click(start);
  });
  fireEvent.change(screen.getByRole("textbox", { name: "最初の指示" }), {
    target: { value: "在庫の期限を調べて" },
  });
}

it("既定ブランチを取得できずに手元から worktree を作って会話を始めると、応答の注意の文を出す", async () => {
  const { services } = appServices("/projects/p1", {
    startConversation: vi.fn(async () => ({
      conversation: snapshot({ id: "c7" }).conversation,
      notice: "GitHub から取得できなかったので、手元の既定ブランチから作りました",
    })),
  });
  await startConversation(services);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送って始める" }));
  });

  expect(screen.getByRole("alert").textContent).toBe(
    "GitHub から取得できなかったので、手元の既定ブランチから作りました",
  );
});

it("会話を始めて最初の指示の送信が失敗すると、指示をその会話の書きかけに保存し、注意の文に続けて「最初の指示を送れませんでした: <理由>」を出して会話の画面に置き換える", async () => {
  const { services, conversation } = appServices("/projects/p1", {
    startConversation: vi.fn(async () => ({
      conversation: snapshot({ id: "c7" }).conversation,
      notice: "GitHub から取得できなかったので、手元の既定ブランチから作りました",
    })),
  });
  conversation.api.send.mockRejectedValueOnce(new Error("サーバーにつながりません"));
  await startConversation(services);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送って始める" }));
  });

  expect(conversation.api.saveDraft.mock.calls).toEqual([
    ["c7", { text: "在庫の期限を調べて", images: [], editedAt: 100_000, clientId: "phone-tab" }],
  ]);
  expect(screen.getByRole("alert").textContent).toBe(
    "GitHub から取得できなかったので、手元の既定ブランチから作りました。最初の指示を送れませんでした: サーバーにつながりません",
  );
  expect(services.navigation.current()).toBe("/conversations/c7");
});

it("「送って始める」を応答の前にもう一度押しても、会話を 1 つだけ始める", async () => {
  let respond!: (value: Awaited<ReturnType<PhoneServices["startConversation"]>>) => void;
  const { services } = appServices("/projects/p1", {
    startConversation: vi.fn<PhoneServices["startConversation"]>(
      () => new Promise((resolve) => (respond = resolve)),
    ),
  });
  await startConversation(services);

  fireEvent.click(screen.getByRole("button", { name: "送って始める" }));
  fireEvent.click(screen.getByRole("button", { name: "送って始める" }));
  await act(async () =>
    respond({ conversation: snapshot({ id: "c7" }).conversation, notice: null }),
  );

  expect(vi.mocked(services.startConversation).mock.calls).toEqual([
    ["p1", { kind: "new_worktree" }],
  ]);
  expect(services.navigation.current()).toBe("/conversations/c7");
});

it("issue を作るで「確定する」を応答の前にもう一度押しても、issue を 1 件だけ作る", async () => {
  let respond!: (value: IssueView) => void;
  const { services } = appServices("/projects/p1/issue-new");
  vi.mocked(services.issues.create).mockImplementation(
    () => new Promise((resolve) => (respond = resolve)),
  );
  await openPhone(services);
  fireEvent.change(screen.getByRole("textbox", { name: "題名" }), {
    target: { value: "在庫の期限を延ばす" },
  });

  fireEvent.click(screen.getByRole("button", { name: "確定する" }));
  fireEvent.click(screen.getByRole("button", { name: "確定する" }));
  await act(async () => respond(issueView({ id: "i9", state: "draft" })));

  expect(vi.mocked(services.issues.create).mock.calls).toEqual([
    ["p1", { title: "在庫の期限を延ばす", body: "", priority: null, dependsOn: [] }],
  ]);
  expect(vi.mocked(services.issues.confirm).mock.calls).toEqual([["i9"]]);
});

it("下書きの issue を開いて「確定する」を押すと、新しく作らずに下書きを直して確定する", async () => {
  const { services } = appServices("/issues/i5");
  vi.mocked(services.issues.get).mockResolvedValue(
    issueView({ id: "i5", projectId: "p1", state: "draft", title: "在庫の期限を延ばす", body: "" }),
  );
  vi.mocked(services.issues.update).mockResolvedValue(issueView({ id: "i5", state: "draft" }));
  await openPhone(services);

  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "確定する" }));
  });

  expect({
    created: vi.mocked(services.issues.create).mock.calls,
    updated: vi.mocked(services.issues.update).mock.calls.map(([id]) => id),
    confirmed: vi.mocked(services.issues.confirm).mock.calls,
  }).toEqual({ created: [], updated: ["i5"], confirmed: [["i5"]] });
});

it("issue を作るで確定が失敗してからもう一度「確定する」を押すと、作った下書きを直して確定し、2 件目を作らない", async () => {
  const { services } = appServices("/projects/p1/issue-new");
  vi.mocked(services.issues.create).mockResolvedValue(issueView({ id: "i9", state: "draft" }));
  vi.mocked(services.issues.update).mockResolvedValue(issueView({ id: "i9", state: "draft" }));
  vi.mocked(services.issues.confirm).mockRejectedValueOnce(new Error("確定できませんでした"));
  await openPhone(services);
  fireEvent.change(screen.getByRole("textbox", { name: "題名" }), {
    target: { value: "在庫の期限を延ばす" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "確定する" }));
  });

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "確定する" }));
  });

  expect({
    created: vi.mocked(services.issues.create).mock.calls.map(([project]) => project),
    updated: vi.mocked(services.issues.update).mock.calls.map(([id]) => id),
    confirmed: vi.mocked(services.issues.confirm).mock.calls,
  }).toEqual({ created: ["p1"], updated: ["i9"], confirmed: [["i9"], ["i9"]] });
});
