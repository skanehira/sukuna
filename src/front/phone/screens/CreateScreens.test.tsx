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

it("プロジェクトの画面の「+」から会話を始めると、そのプロジェクトと選んだ作業の場所で会話を始め、その会話の画面に置き換えて入力欄にフォーカスを置く", async () => {
  const { services } = appServices("/projects/p1", {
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
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "始める" }));
  });

  expect(vi.mocked(services.startConversation).mock.calls).toEqual([["p1", { kind: "project" }]]);
  expect(services.navigation.current()).toBe("/conversations/c7");
  expect(document.activeElement).toBe(await screen.findByRole("textbox", { name: "返事" }));
});

it("一覧から会話を始めるを開くと、プロジェクトを選ぶまで「始める」を押せず、ボタンに「プロジェクトを選ぶと始められる」を出す", async () => {
  const { services } = appServices("/");
  await openPhone(services);

  fireEvent.click(screen.getByRole("button", { name: "作る" }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "会話を始める" })));

  expect(
    (screen.getByRole("button", { name: "プロジェクトを選ぶと始められる" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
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
  await waitFor(() => expect(field.nextElementSibling).toBeNull());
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

async function openStart(services: ReturnType<typeof appServices>["services"]) {
  await openPhone(services);
  const start = await screen.findByRole("button", { name: "会話を始める" });
  await act(async () => {
    fireEvent.click(start);
  });
}

type Started = Awaited<ReturnType<PhoneServices["startConversation"]>>;

function pendingStart() {
  const settle = { respond: (_value: Started) => {}, fail: (_error: Error) => {} };
  const startConversation = vi.fn<PhoneServices["startConversation"]>(
    () =>
      new Promise((resolve, reject) => {
        settle.respond = resolve;
        settle.fail = reject;
      }),
  );
  return { startConversation, settle };
}

it("既定ブランチを取得できずに手元から worktree を作って会話を始めると、応答の注意の文を出す", async () => {
  const { services } = appServices("/projects/p1", {
    startConversation: vi.fn(async () => ({
      conversation: snapshot({ id: "c7" }).conversation,
      notice: "GitHub から取得できなかったので、手元の既定ブランチから作りました",
    })),
  });
  await openStart(services);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "始める" }));
  });

  expect(screen.getByRole("alert").textContent).toBe(
    "GitHub から取得できなかったので、手元の既定ブランチから作りました",
  );
});

it("「始める」を押すと、応答を待つあいだボタンを「始めています…」にして欄とボタンを押せなくし、もう一度押しても会話を 1 つだけ始める", async () => {
  const pending = pendingStart();
  const { services } = appServices("/projects/p1", {
    startConversation: pending.startConversation,
  });
  await openStart(services);
  const button = screen.getByRole("button", { name: "始める" }) as HTMLButtonElement;

  fireEvent.click(button);
  fireEvent.click(button);
  const waiting = {
    button: [button.textContent, button.disabled],
    fields: ["プロジェクト", "作業する場所"].map(
      (name) => (screen.getByRole("combobox", { name }) as HTMLSelectElement).disabled,
    ),
  };
  await act(async () =>
    pending.settle.respond({ conversation: snapshot({ id: "c7" }).conversation, notice: null }),
  );

  expect({ waiting, calls: vi.mocked(services.startConversation).mock.calls }).toEqual({
    waiting: { button: ["始めています…", true], fields: [true, true] },
    calls: [["p1", { kind: "new_worktree" }]],
  });
  expect(services.navigation.current()).toBe("/conversations/c7");
});

it.each([
  {
    label: "プロジェクトのディレクトリ",
    workspace: "project",
    worktree: null,
    notice: null,
    message: "shop-api で会話を始めました",
  },
  {
    label: "新しい worktree (注意の文あり)",
    workspace: "new_worktree",
    worktree: { id: "w1", name: "try-cache", branch: "try-cache" },
    notice: "GitHub から取得できなかったので、手元の既定ブランチから作りました",
    message:
      "worktree try-cache を作り、その中で会話を始めました。GitHub から取得できなかったので、手元の既定ブランチから作りました",
  },
])(
  "$label で始める応答を待つあいだに戻ると、届いても会話の画面へ移らず、メッセージに「$message」を出す",
  async ({ workspace, worktree, notice, message }) => {
    const pending = pendingStart();
    const { services } = appServices("/projects/p1", {
      startConversation: pending.startConversation,
    });
    await openStart(services);
    fireEvent.change(screen.getByRole("combobox", { name: "作業する場所" }), {
      target: { value: workspace },
    });
    fireEvent.click(screen.getByRole("button", { name: "始める" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "戻る" })));

    await act(async () =>
      pending.settle.respond({
        conversation: snapshot({ id: "c7", worktree }).conversation,
        notice,
      }),
    );

    expect({
      url: services.navigation.current(),
      overlay: services.navigation.overlay(),
      message: screen.getByRole("alert").textContent,
    }).toEqual({ url: "/projects/p1", overlay: null, message });
  },
);

it("会話を始められなかったときは、会話を始める画面に留まって選んだ値を残し、メッセージにサーバーのメッセージを出す", async () => {
  const { services } = appServices("/projects/p", {
    startConversation: vi.fn(async () => {
      throw new Error("worktree を作れませんでした: fatal: invalid reference");
    }),
  });
  await openStart(services);
  fireEvent.change(screen.getByRole("combobox", { name: "作業する場所" }), {
    target: { value: "project" },
  });

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "始める" }));
  });

  expect({
    overlay: services.navigation.overlay(),
    values: ["プロジェクト", "作業する場所"].map(
      (name) => (screen.getByRole("combobox", { name }) as HTMLSelectElement).value,
    ),
    button: (screen.getByRole("button", { name: "始める" }) as HTMLButtonElement).disabled,
    message: screen.getByRole("alert").textContent,
  }).toEqual({
    overlay: { kind: "start", project: "p" },
    values: ["p", "project"],
    button: false,
    message: "worktree を作れませんでした: fatal: invalid reference",
  });
});

it("始める応答を待つあいだに戻ってから会話を始められなかったと届くと、移らずにメッセージにサーバーのメッセージを出す", async () => {
  const pending = pendingStart();
  const { services } = appServices("/projects/p1", {
    startConversation: pending.startConversation,
  });
  await openStart(services);
  fireEvent.click(screen.getByRole("button", { name: "始める" }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "戻る" })));

  await act(async () => pending.settle.fail(new Error("プロジェクトが見つかりません")));

  expect({
    url: services.navigation.current(),
    overlay: services.navigation.overlay(),
    message: screen.getByRole("alert").textContent,
  }).toEqual({ url: "/projects/p1", overlay: null, message: "プロジェクトが見つかりません" });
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
