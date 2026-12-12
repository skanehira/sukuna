import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { InboxCard, InboxResponse } from "../../shared/inbox/schema";
import { BufferController } from "../buffer/controller";
import { Layout } from "../buffer/Layout";
import { WorktreeWindow } from "../components/worktree-window";
import { fullMotion } from "../components/working-line";
import { ConversationApiError } from "../lib/conversation/api";
import { board, card, inboxFixture } from "../lib/inbox.test-support";
import type { WorktreeRemoved } from "../lib/worktree-api";
import { worktreeSelection } from "../lib/worktree-location";
import { press } from "../items/item-window.test-support";
import { ProjectPage } from "./project";

function issueCard(id: string, number: number, patch: Partial<InboxCard> = {}): InboxCard {
  return card({
    key: `issue:${id}`,
    kind: "issue",
    id,
    title: `#${number} 項目 ${number}`,
    sign: "waiting",
    section: "working",
    reason: "flow_waiting",
    status: "開始を待っています",
    stage: null,
    unread: false,
    issue: { number, state: "triage", stopReason: null },
    ...patch,
  });
}
function closedCard(
  id: string,
  number: number,
  kept: { id: string; path: string } | null,
  state: "done" | "withdrawn" = "done",
): InboxCard {
  return issueCard(id, number, {
    sign: state,
    section: null,
    reason: null,
    status: "",
    closedAt: 60000,
    keptWorktree: kept,
    issue: { number, state, stopReason: null },
  });
}
const kept8 = { id: "w8", path: "/p/.claude/worktrees/issue-8" };
const projectBoard = (
  columns: Parameters<typeof board>[0] = {},
  totals?: NonNullable<Parameters<typeof board>[1]>["totals"],
) => board(columns, { draft: true, ...(totals ? { totals } : {}) });

function fixture(data: InboxResponse = projectBoard(), right?: (c: BufferController) => ReactNode) {
  const f = inboxFixture();
  f.api.inbox.mockResolvedValue(data);
  const navigate = vi.fn();
  const notify = vi.fn();
  const controller = new BufferController({ navigate, notify });
  const withdraw = vi.fn(async () => ({ stoppedDependents: [43, 45] }));
  const startConversation = vi.fn(async (_projectId: string, _worktree: boolean) => ({
    conversation: { id: "c9" },
  }));
  const removeWorktree = vi.fn(async (_id: string): Promise<WorktreeRemoved> => ({
    removedBranch: false,
    keptBranch: null,
    movedConversationIds: [],
  }));
  const selection = worktreeSelection(window.sessionStorage);
  const result = render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <Layout
        controller={controller}
        main={
          <ProjectPage
            store={f.store}
            id="p"
            controller={controller}
            rows={{
              withdraw,
              closeConversation: () => {
                throw Error("not used");
              },
            }}
            startConversation={startConversation}
            removeWorktree={removeWorktree}
            worktreeSelection={selection}
            motion={fullMotion}
            schedule={() => () => {}}
          />
        }
        right={right?.(controller)}
      />
    </SWRConfig>,
  );
  const boardElement = () => screen.getByRole("listbox", { name: "shop-apiのボード" });
  return {
    ...f,
    ...result,
    boardElement,
    cardKeys: () => controller.windowLines("main").map((line) => line.id),
    controller,
    navigate,
    notify,
    withdraw,
    startConversation,
    removeWorktree,
    selection,
  };
}
function cardOf(title: string): HTMLElement {
  return screen.getByText(title, { exact: true }).closest<HTMLElement>('[role="option"]')!;
}
function placeCursor(title: string) {
  fireEvent.mouseDown(cardOf(title));
}
function columnOf(name: string) {
  return screen.getByRole("group", { name });
}
beforeEach(() => window.sessionStorage.clear());
describe("プロジェクトのボード", () => {
  it("回数を打ちかけてカードをダブルクリックすると、そのカードを開く", async () => {
    const { boardElement, navigate } = fixture(
      projectBoard({ prepare: [issueCard("a", 1), issueCard("b", 2)] }),
    );
    await screen.findByText("#2 項目 2");
    press(boardElement(), "9");
    placeCursor("#2 項目 2");
    fireEvent.doubleClick(cardOf("#2 項目 2"));
    expect(navigate.mock.calls).toEqual([["/issues/b"]]);
  });

  it("（US-003）左端に下書きを足した 7 つのカラムを出し、カードにプロジェクト名を出さない", async () => {
    fixture(
      projectBoard({
        draft: [issueCard("d", 9, { sign: "draft", section: null, reason: null, status: "" })],
        urgent: [
          issueCard("s", 2, {
            sign: "decision",
            section: "decision",
            reason: "design_review",
            status: "設計の承認",
            stage: "設計レビュー",
          }),
        ],
      }),
    );
    await screen.findByText("#2 項目 2", { exact: true });
    expect({
      columns: screen
        .getAllByRole("group")
        .map((column) => within(column).getAllByText(/./)[0]?.textContent),
      urgent: within(columnOf("要対応")).getByRole("option").textContent,
      draft: within(columnOf("下書き")).getByRole("option").textContent,
    }).toEqual({
      columns: ["下書き", "要対応", "応答", "精査・設計", "実装待ち", "実装中", "完了"],
      urgent: "#2 項目 2?設計の承認判断待ち 設計レビュー1分前",
      draft: "#9 項目 9~下書き · 1分前",
    });
  });

  it("完了の残りを「ほか N 件を表示する」の Enter で読み込んで展開する", async () => {
    const done = Array.from({ length: 11 }, (_, i) => closedCard(`d${i}`, i + 1, null));
    const { api, controller, boardElement, cardKeys } = fixture(
      projectBoard({ done: done.slice(0, 10) }, { done: 11 }),
    );
    await screen.findByText("ほか 1 件を表示する", { exact: true });
    expect(within(columnOf("完了")).getByText("11")).toBeInTheDocument();
    api.inbox.mockResolvedValue(projectBoard({ done }));
    placeCursor("ほか 1 件を表示する");
    press(boardElement(), "<CR>");
    await screen.findByText("#11 項目 11", { exact: true });
    expect({
      cards: cardKeys().filter((key) => key?.startsWith("issue:")).length,
      query: api.inbox.mock.calls.at(-1),
      cursor: controller.currentLine()?.id,
    }).toEqual({
      cards: 11,
      query: [{ project: "p", closed: true }],
      cursor: "issue:d10",
    });
  });

  it("cc で編集へ移り、dd は確認し、n では送らず y で取り下げる", async () => {
    const { boardElement, navigate, withdraw, notify } = fixture(
      projectBoard({ prepare: [issueCard("i", 42)] }),
    );
    await screen.findByText("#42 項目 42", { exact: true });
    placeCursor("#42 項目 42");
    press(boardElement(), "cc");
    await waitFor(() => expect(navigate.mock.calls).toEqual([["/issues/i/edit"]]));
    press(boardElement(), "dd");
    expect(screen.getByLabelText("操作の確認").textContent).toBe(
      "#42 項目 42 を取り下げて閉じますか? (y / n)",
    );
    press(boardElement(), "n");
    expect(withdraw.mock.calls).toEqual([]);
    press(boardElement(), "dd");
    press(boardElement(), "y");
    await waitFor(() => expect(withdraw.mock.calls).toEqual([["i"]]));
    expect(notify.mock.calls).toEqual([["依存する #43、#45 を停止中にしました", "info"]]);
  });

  it("何も無いときは、どのカラムも空のまま応答のカラムに「会話を始める」だけを出し、404 では一覧に戻れる", async () => {
    const { store, api } = fixture();
    await screen.findByText("＋ 会話を始める", { exact: true });
    expect({
      reply: within(columnOf("応答"))
        .getAllByRole("option")
        .map((o) => o.textContent),
      empty: within(columnOf("精査・設計")).getByText("精査・設計はありません").textContent,
    }).toEqual({ reply: ["＋ 会話を始める"], empty: "精査・設計はありません" });
    const { InboxApiError } = await import("../lib/inbox-store");
    api.inbox.mockRejectedValue(
      new InboxApiError("not_found", "プロジェクトが見つかりません。読み直してください。"),
    );
    await act(() => store.reload());
    expect(screen.getByRole("alert").textContent).toBe(
      "プロジェクトが見つかりません。読み直してください。",
    );
    expect(screen.getByRole("button", { name: "一覧へ戻る" })).toBeEnabled();
  });

  it("応答のカラムの最後の「会話を始める」の Enter で、プロジェクトのディレクトリの会話を始めて開き、メッセージは出さない", async () => {
    const { boardElement, navigate, notify, startConversation } = fixture(
      projectBoard({
        reply: [card({ key: "conversation:w", id: "w", title: "会話: 作業", sign: "working" })],
      }),
    );
    await screen.findByText("＋ 会話を始める", { exact: true });
    expect(within(columnOf("応答")).getAllByRole("option").at(-1)?.textContent).toBe(
      "＋ 会話を始める",
    );
    placeCursor("＋ 会話を始める");
    press(boardElement(), "<CR>");
    await waitFor(() => expect(navigate.mock.calls).toHaveLength(1));
    expect({
      start: startConversation.mock.calls,
      navigate: navigate.mock.calls,
      notify: notify.mock.calls,
    }).toEqual({
      start: [["p", false]],
      navigate: [["/conversations/c9"]],
      notify: [],
    });
  });

  it("会話を始められなかったときは、画面を移らずにエラーのお知らせを出す", async () => {
    const { boardElement, navigate, notify, startConversation } = fixture();
    startConversation.mockRejectedValue(new Error("プロジェクトのディレクトリが見つかりません"));
    await screen.findByText("＋ 会話を始める", { exact: true });
    placeCursor("＋ 会話を始める");
    press(boardElement(), "<CR>");
    await waitFor(() => expect(notify.mock.calls).toHaveLength(1));
    expect({ navigate: navigate.mock.calls, notify: notify.mock.calls }).toEqual({
      navigate: [],
      notify: [["プロジェクトのディレクトリが見つかりません", "error"]],
    });
  });

  it("カーソルを「会話を始める」のカードに置いたまま、会話が増えた内容で読み直しても、カーソルはそのカードに残る", async () => {
    const { api, store, controller } = fixture(projectBoard({ prepare: [issueCard("i", 42)] }));
    await screen.findByText("＋ 会話を始める", { exact: true });
    placeCursor("＋ 会話を始める");
    api.inbox.mockResolvedValue(
      projectBoard({
        prepare: [issueCard("i", 42)],
        reply: [card({ key: "conversation:w", id: "w", title: "会話: 作業", sign: "working" })],
      }),
    );
    await act(() => store.reload());
    await screen.findByText("会話: 作業", { exact: true });
    expect(controller.currentLine()?.id).toBe("start");
  });

  it("「ほか N 件を表示する」と「会話を始める」のカードの dd は何もしない", async () => {
    const done = Array.from({ length: 10 }, (_, i) => closedCard(`d${i}`, i + 1, null));
    const { boardElement, notify, withdraw } = fixture(projectBoard({ done }, { done: 11 }));
    await screen.findByText("ほか 1 件を表示する", { exact: true });
    for (const title of ["ほか 1 件を表示する", "＋ 会話を始める"]) {
      placeCursor(title);
      press(boardElement(), "dd");
    }
    expect({
      confirm: screen.queryByLabelText("操作の確認"),
      notify: notify.mock.calls,
      withdraw: withdraw.mock.calls,
      cursor: screen.getByRole("option", { selected: true }).textContent,
    }).toEqual({ confirm: null, notify: [], withdraw: [], cursor: "＋ 会話を始める" });
  });
});

describe("（US-065）プロジェクトのボードの完了と取り下げのカードの dd", () => {
  const closedBoard = (cards: InboxCard[]) => projectBoard({ done: cards });
  const footOf = (title: string) =>
    within(cardOf(title)).queryByText(/^worktree を残しました/)?.textContent ?? null;
  const ddOn = (f: ReturnType<typeof fixture>, title: string) => {
    placeCursor(title);
    press(f.boardElement(), "dd");
  };

  it("完了のカードで dd を押すと確認を出し、y でその worktree を消して読み直し、選んでいた worktree を解除する", async () => {
    const f = fixture(closedBoard([closedCard("i8", 8, kept8)]));
    f.selection.write("p", "w8");
    f.removeWorktree.mockImplementation(async () => {
      f.api.inbox.mockResolvedValue(closedBoard([closedCard("i8", 8, null)]));
      return { removedBranch: false, keptBranch: null, movedConversationIds: [] };
    });
    await screen.findByText("#8 項目 8", { exact: true });
    ddOn(f, "#8 項目 8");
    const question = screen.getByLabelText("操作の確認").textContent;
    press(f.boardElement(), "y");
    await waitFor(() => expect(footOf("#8 項目 8")).toBeNull());

    expect({
      question,
      removed: f.removeWorktree.mock.calls,
      notices: f.notify.mock.calls,
      selection: f.selection.read("p"),
    }).toEqual({
      question: "#8 に残した worktree /p/.claude/worktrees/issue-8 を消しますか? (y / n)",
      removed: [["w8"]],
      notices: [["worktree issue-8 を消しました", "info"]],
      selection: null,
    });
  });

  it("完了のカードの dd で、アプリが作ったブランチを残して worktree を消すと、残したブランチと理由をメッセージに足す", async () => {
    const f = fixture(closedBoard([closedCard("i8", 8, kept8)]));
    f.removeWorktree.mockResolvedValueOnce({
      removedBranch: false,
      keptBranch: { name: "sukuna/issue-8", message: "未 push のコミットがあるため残しました" },
      movedConversationIds: [],
    });
    await screen.findByText("#8 項目 8", { exact: true });
    ddOn(f, "#8 項目 8");
    press(f.boardElement(), "y");

    await waitFor(() =>
      expect(f.notify.mock.calls).toEqual([
        [
          "worktree issue-8 を消しました。ブランチ sukuna/issue-8 は残しました: 未 push のコミットがあるため残しました",
          "info",
        ],
      ]),
    );
  });

  it("取り下げのカードでも確認のあと y で消し、別の worktree を選んでいれば選んだままにする", async () => {
    const f = fixture(closedBoard([closedCard("i8", 8, kept8, "withdrawn")]));
    f.selection.write("p", "w-other");
    await screen.findByText("#8 項目 8", { exact: true });
    ddOn(f, "#8 項目 8");
    const question = screen.getByLabelText("操作の確認").textContent;
    press(f.boardElement(), "y");
    await waitFor(() => expect(f.notify.mock.calls).toHaveLength(1));

    expect({
      question,
      removed: f.removeWorktree.mock.calls,
      notices: f.notify.mock.calls,
      selection: f.selection.read("p"),
    }).toEqual({
      question: "#8 に残した worktree /p/.claude/worktrees/issue-8 を消しますか? (y / n)",
      removed: [["w8"]],
      notices: [["worktree issue-8 を消しました", "info"]],
      selection: "w-other",
    });
  });

  it("確認を出したあとに読み直してカードの worktree が替わっても、y では dd を押した時点の worktree を消す", async () => {
    const f = fixture(closedBoard([closedCard("i8", 8, kept8)]));
    await screen.findByText("#8 項目 8", { exact: true });
    ddOn(f, "#8 項目 8");
    f.api.inbox.mockResolvedValue(
      closedBoard([closedCard("i8", 8, { id: "w9", path: "/p/.claude/worktrees/design-8" })]),
    );
    await act(() => f.store.reload());
    await waitFor(() =>
      expect(footOf("#8 項目 8")).toBe("worktree を残しました: /p/.claude/worktrees/design-8"),
    );

    press(f.boardElement(), "y");
    await waitFor(() => expect(f.notify.mock.calls).toHaveLength(1));

    expect({ removed: f.removeWorktree.mock.calls, notices: f.notify.mock.calls }).toEqual({
      removed: [["w8"]],
      notices: [["worktree issue-8 を消しました", "info"]],
    });
  });

  const worktreeItem = (id: string | null, name: string) => ({
    id,
    name,
    path: id ? `/p/.claude/worktrees/${name}` : "/p",
    branch: name,
    origin: "flow" as const,
    issue: null,
    conversations: [],
    uncommittedCount: 0,
    uncommittedSample: [],
    unpushedCount: 0,
    locked: null,
    missing: false,
    terminalId: null,
  });
  const withWorktreeWindow =
    (list: () => Promise<ReturnType<typeof worktreeItem>[]>, worktreeId: string | null) =>
    (controller: BufferController) => (
      <WorktreeWindow
        api={{ list: vi.fn(list), create: vi.fn(), remove: vi.fn(), switch: vi.fn() }}
        controller={controller}
        location={{
          source: "project",
          projectId: "p",
          projectName: "shop-api",
          conversationId: null,
          worktreeId,
        }}
        selection={worktreeSelection(window.sessionStorage)}
        opening={1}
      />
    );

  it("消せたとき、同じプロジェクトの右のウィンドウ「worktree」の一覧も取り直す", async () => {
    let worktrees = [worktreeItem("w8", "issue-8")];
    const f = fixture(
      closedBoard([closedCard("i8", 8, kept8)]),
      withWorktreeWindow(async () => worktrees, null),
    );
    f.removeWorktree.mockImplementation(async () => {
      worktrees = [];
      return { removedBranch: false, keptBranch: null, movedConversationIds: [] };
    });
    await waitFor(() =>
      expect(f.controller.windowLines("right").some((line) => line.id === "w8")).toBe(true),
    );
    await screen.findByText("#8 項目 8", { exact: true });
    ddOn(f, "#8 項目 8");
    press(f.boardElement(), "y");

    await waitFor(() =>
      expect(f.controller.windowLines("right").some((line) => line.id === "w8")).toBe(false),
    );
    expect(f.controller.windowLines("right")[0]?.text).toBe("1  worktree を作る  名前を付けて作る");
  });

  it.each([
    ["消せた", null, ["worktree issue-8 を消しました", "info"]],
    [
      "404 が返った",
      new ConversationApiError(404, "not_found", "worktree がありません"),
      ["worktree がありません", "error"],
    ],
  ] as const)(
    "右のウィンドウ「worktree」で印を付けていた worktree を閉じたカードの dd で消そうとして%sとき、一覧を取り直して印が main に移る",
    async (_case, failure, notice) => {
      let worktrees = [worktreeItem(null, "main"), worktreeItem("w8", "issue-8")];
      const f = fixture(
        closedBoard([closedCard("i8", 8, kept8)]),
        withWorktreeWindow(async () => worktrees, "w8"),
      );
      f.selection.write("p", "w8");
      f.removeWorktree.mockImplementation(async () => {
        worktrees = [worktreeItem(null, "main")];
        if (failure) throw failure;
        return { removedBranch: false, keptBranch: null, movedConversationIds: [] };
      });
      const markOf = (id: string) =>
        f.controller.windowLines("right").find((line) => line.id === id)?.mark;
      await waitFor(() => expect(markOf("w8")).toBe("●"));
      await screen.findByText("#8 項目 8", { exact: true });
      ddOn(f, "#8 項目 8");
      press(f.boardElement(), "y");

      await waitFor(() =>
        expect(f.controller.windowLines("right").some((line) => line.id === "w8")).toBe(false),
      );
      await waitFor(() => expect(f.notify.mock.calls).toEqual([notice]));
      expect(markOf("main")).toBe("●");
    },
  );

  it("確認で n を押すと消さずに確認を消し、メッセージは出さない", async () => {
    const f = fixture(closedBoard([closedCard("i8", 8, kept8)]));
    await screen.findByText("#8 項目 8", { exact: true });
    ddOn(f, "#8 項目 8");
    press(f.boardElement(), "n");

    expect({
      removed: f.removeWorktree.mock.calls,
      confirmation: f.controller.snapshot().confirmation,
      notices: f.notify.mock.calls,
    }).toEqual({ removed: [], confirmation: null, notices: [] });
  });

  it("残した worktree の無いカードで dd を押すと、確認を出さずにお知らせを出す", async () => {
    const f = fixture(closedBoard([closedCard("i8", 8, null)]));
    await screen.findByText("#8 項目 8", { exact: true });
    ddOn(f, "#8 項目 8");

    expect({
      confirm: screen.queryByLabelText("操作の確認"),
      removed: f.removeWorktree.mock.calls,
      notices: f.notify.mock.calls,
      cursor: f.controller.currentLine()?.id,
    }).toEqual({
      confirm: null,
      removed: [],
      notices: [["#8 に残した worktree はありません", "info"]],
      cursor: "issue:i8",
    });
  });

  it.each([
    [
      409,
      "未コミットの変更があるため消していません (src/a.ts ほか 2 件)",
      kept8,
      "worktree を残しました: /p/.claude/worktrees/issue-8",
      "w8",
    ],
    [404, "worktree がありません", null, null, null],
  ] as const)(
    "API が %s を返すと message をエラーのお知らせに出して読み直し、選んだ worktree は 404 のときだけ解除する",
    async (status, message, keptAfter, footAfter, selected) => {
      const f = fixture(closedBoard([closedCard("i8", 8, kept8)]));
      f.selection.write("p", "w8");
      f.removeWorktree.mockImplementation(async () => {
        f.api.inbox.mockResolvedValue(
          closedBoard([closedCard("i8", 8, keptAfter), closedCard("i9", 9, null)]),
        );
        throw new ConversationApiError(status, status === 409 ? "conflict" : "not_found", message);
      });
      await screen.findByText("#8 項目 8", { exact: true });
      ddOn(f, "#8 項目 8");
      press(f.boardElement(), "y");
      await screen.findByText("#9 項目 9", { exact: true });
      await waitFor(() => expect(f.notify.mock.calls).toHaveLength(1));

      expect({
        foot: footOf("#8 項目 8"),
        notices: f.notify.mock.calls,
        selection: f.selection.read("p"),
      }).toEqual({
        foot: footAfter,
        notices: [[message, "error"]],
        selection: selected,
      });
    },
  );
});
