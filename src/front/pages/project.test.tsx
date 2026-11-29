import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EditorView } from "@codemirror/view";
import type { OverviewResponse } from "../../shared/inbox/schema";
import { BufferController } from "../buffer/controller";
import { Layout } from "../buffer/Layout";
import { bufferField } from "../buffer/state";
import { WorktreeWindow } from "../components/worktree-window";
import { ConversationApiError } from "../lib/conversation/api";
import { inboxFixture } from "../lib/inbox.test-support";
import { worktreeSelection } from "../lib/worktree-location";
import { ProjectPage } from "./project";

function issue(id: string, number: number) {
  return {
    key: `issue:${id}`,
    id,
    number,
    title: `項目 ${number}`,
    status: "—",
    lastActivityAt: 60000,
    unread: false,
    activity: null,
    keptWorktree: null,
  };
}
function closedIssue(id: string, number: number, kept: { id: string; path: string } | null) {
  return {
    ...issue(id, number),
    status: kept ? `worktree を残しました: ${kept.path}` : "—",
    keptWorktree: kept,
  };
}
const kept8 = { id: "w8", path: "/p/.claude/worktrees/issue-8" };
function fixture(
  data?: Partial<OverviewResponse>,
  right?: (controller: BufferController) => ReactNode,
) {
  const f = inboxFixture();
  f.api.overview.mockResolvedValue({
    project: { id: "p", name: "shop-api", flowPaused: false },
    issueSections: [],
    conversations: [],
    ...data,
  });
  const navigate = vi.fn();
  const notify = vi.fn();
  const controller = new BufferController({ navigate, notify });
  const withdraw = vi.fn(async () => ({ stoppedDependents: [43, 45] }));
  const startConversation = vi.fn(async (_projectId: string, _worktree: boolean) => ({
    conversation: { id: "c9" },
  }));
  const removeWorktree = vi.fn(async (_id: string) => ({
    removedBranch: false as const,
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
            withdraw={withdraw}
            startConversation={startConversation}
            openClosing={() => {
              throw Error("not used");
            }}
            removeWorktree={removeWorktree}
            worktreeSelection={selection}
          />
        }
        right={right?.(controller)}
      />
    </SWRConfig>,
  );
  const view = () =>
    EditorView.findFromDOM(result.container.querySelector<HTMLElement>(".cm-editor")!)!;
  return {
    ...f,
    ...result,
    view,
    controller,
    navigate,
    notify,
    withdraw,
    startConversation,
    removeWorktree,
    selection,
  };
}
function statusOf(view: EditorView, title: string) {
  return view.state.field(bufferField).lines.find((line) => line.text.startsWith(title))?.cols?.[1];
}
function placeCursor(view: EditorView, text: string) {
  act(() => {
    const index = view.state.field(bufferField).lines.findIndex((line) => line.text.includes(text));
    view.dispatch({ selection: { anchor: view.state.doc.line(index + 1).from } });
  });
}
beforeEach(() => window.sessionStorage.clear());
describe("プロジェクト", () => {
  it("issueを状態順に、会話を最後に表示し、列に題名・状況・経過を出す", async () => {
    const { view } = fixture({
      issueSections: [
        { state: "draft", total: 1, rows: [issue("d", 9)] },
        { state: "stopped", total: 1, rows: [issue("s", 2)] },
      ],
      conversations: [{ ...issue("c", 0), key: "conversation:c", title: "" }],
    });
    await screen.findByRole("heading", { name: "shop-api" });
    await screen.findByText("#2 項目 2", { exact: true });
    expect(
      view()
        .state.field(bufferField)
        .lines.map((line) => line.text),
    ).toEqual([
      "停止中  1",
      "#2 項目 2  —  1分前",
      "下書き  1",
      "#9 項目 9  —  1分前",
      "会話  1",
      "会話: (題名なし)  —  1分前",
      "1  会話を始める  プロジェクトのディレクトリで始める",
    ]);
  });

  it("完了の残りをEnterで展開し、取り下げの畳みは維持する", async () => {
    const done = Array.from({ length: 11 }, (_, i) => issue(`d${i}`, i + 1));
    const withdrawn = Array.from({ length: 12 }, (_, i) => issue(`w${i}`, i + 20));
    const { store, api, controller, view } = fixture({
      issueSections: [
        { state: "done", total: 11, rows: done.slice(0, 10) },
        { state: "withdrawn", total: 12, rows: withdrawn.slice(0, 10) },
      ],
    });
    await screen.findByText("ほか 1 件を表示する", { exact: true });
    api.overview.mockResolvedValue({
      project: { id: "p", name: "shop-api", flowPaused: false },
      issueSections: [
        { state: "done", total: 11, rows: done },
        { state: "withdrawn", total: 12, rows: withdrawn },
      ],
      conversations: [],
    });
    act(() => {
      const index = view()
        .state.field(bufferField)
        .lines.findIndex((line) => line.action === "project.expand.done");
      view().dispatch({ selection: { anchor: view().state.doc.line(index + 1).from } });
    });
    fireEvent.keyDown(view().contentDOM, { key: "Enter" });
    await screen.findByText("#11 項目 11", { exact: true });
    expect(
      view()
        .state.field(bufferField)
        .lines.filter((line) => line.kind === "row"),
    ).toHaveLength(21);
    expect(store.isExpanded("p", "done")).toBe(true);
    expect(store.isExpanded("p", "withdrawn")).toBe(false);
    expect(controller.currentLine()?.id).toBe("issue:d10");
  });

  it("ccで編集へ移り、ddは確認し、nでは送らずyで取り下げる", async () => {
    const { controller, view, navigate, withdraw, notify } = fixture({
      issueSections: [{ state: "triage", total: 1, rows: [issue("i", 42)] }],
    });
    await screen.findByText("#42 項目 42", { exact: true });
    await act(() => controller.run("item.edit"));
    expect(navigate.mock.calls).toEqual([["/issues/i/edit"]]);
    await act(() => controller.run("item.delete"));
    expect(screen.getByLabelText("操作の確認").textContent).toBe(
      "#42 項目 42 を取り下げて閉じますか? (y / n)",
    );
    fireEvent.keyDown(view().contentDOM, { key: "n" });
    expect(withdraw.mock.calls).toEqual([]);
    await act(() => controller.run("item.delete"));
    fireEvent.keyDown(view().contentDOM, { key: "y" });
    await waitFor(() => expect(withdraw.mock.calls).toEqual([["i"]]));
    expect(notify.mock.calls).toEqual([
      ["やめました", "info"],
      ["issue を取り下げて閉じました。依存する #43、#45 を停止中にしました", "info"],
    ]);
  });

  it("何も無いときは作成を案内してその下に「会話を始める」を出し、404では一覧に戻れる", async () => {
    const { store, api, view } = fixture();
    await screen.findByText("issue はまだありません。Space o で作ります。", { exact: true });
    expect(
      view()
        .state.field(bufferField)
        .lines.map((line) => line.text),
    ).toEqual([
      "issue はまだありません。Space o で作ります。",
      "1  会話を始める  プロジェクトのディレクトリで始める",
    ]);
    const { InboxApiError } = await import("../lib/inbox-store");
    api.overview.mockRejectedValue(
      new InboxApiError("not_found", "プロジェクトが見つかりません。読み直してください。"),
    );
    await act(() => store.reload());
    expect(screen.getByRole("alert").textContent).toBe(
      "プロジェクトが見つかりません。読み直してください。",
    );
    expect(screen.getByRole("button", { name: "一覧へ戻る" })).toBeEnabled();
  });

  it("「会話を始める」の行の Enter で、プロジェクトのディレクトリの会話を始めて開き、お知らせを出す", async () => {
    const { view, navigate, notify, startConversation } = fixture();
    await screen.findByText("会話を始める", { exact: true });
    placeCursor(view(), "会話を始める");
    fireEvent.keyDown(view().contentDOM, { key: "Enter" });
    await waitFor(() => expect(notify.mock.calls).toHaveLength(1));
    expect({
      start: startConversation.mock.calls,
      navigate: navigate.mock.calls,
      notify: notify.mock.calls,
    }).toEqual({
      start: [["p", false]],
      navigate: [["/conversations/c9"]],
      notify: [["shop-api で会話を始めました (プロジェクトのディレクトリ)", "info"]],
    });
  });

  it("会話を始められなかったときは、画面を移らずにエラーのお知らせを出す", async () => {
    const { view, navigate, notify, startConversation } = fixture();
    startConversation.mockRejectedValue(new Error("プロジェクトのディレクトリが見つかりません"));
    await screen.findByText("会話を始める", { exact: true });
    placeCursor(view(), "会話を始める");
    fireEvent.keyDown(view().contentDOM, { key: "Enter" });
    await waitFor(() => expect(notify.mock.calls).toHaveLength(1));
    expect({ navigate: navigate.mock.calls, notify: notify.mock.calls }).toEqual({
      navigate: [],
      notify: [["プロジェクトのディレクトリが見つかりません", "error"]],
    });
  });

  it("カーソルを「会話を始める」の行に置いたまま、issue が増えた内容で読み直しても、カーソルはその行に残る", async () => {
    const { view, api, store, controller } = fixture({
      issueSections: [{ state: "triage", total: 1, rows: [issue("i", 42)] }],
    });
    await screen.findByText("会話を始める", { exact: true });
    placeCursor(view(), "会話を始める");
    api.overview.mockResolvedValue({
      project: { id: "p", name: "shop-api", flowPaused: false },
      issueSections: [{ state: "triage", total: 2, rows: [issue("i", 42), issue("j", 43)] }],
      conversations: [],
    });
    await act(() => store.reload());
    await screen.findByText("#43 項目 43", { exact: true });
    expect(controller.currentLine()?.text).toBe(
      "1  会話を始める  プロジェクトのディレクトリで始める",
    );
  });
});

describe("プロジェクトの画面の完了と取り下げの行の dd", () => {
  const overview = (
    rows: ReturnType<typeof closedIssue>[],
    state: "done" | "withdrawn" = "done",
  ) => ({
    project: { id: "p", name: "shop-api", flowPaused: false },
    issueSections: [{ state, total: rows.length, rows }],
    conversations: [],
  });

  it("完了の行で dd を押すと確認を出し、y でその行の worktree を消して読み直し、選んでいた worktree を解除する", async () => {
    const f = fixture(overview([closedIssue("i8", 8, kept8)]));
    f.selection.write("p", "w8");
    f.removeWorktree.mockImplementation(async () => {
      f.api.overview.mockResolvedValue(overview([closedIssue("i8", 8, null)]));
      return { removedBranch: false, movedConversationIds: [] };
    });
    await screen.findByText("#8 項目 8", { exact: true });
    placeCursor(f.view(), "#8 項目 8");

    await act(() => f.controller.run("item.delete"));
    const question = screen.getByLabelText("操作の確認").textContent;
    fireEvent.keyDown(f.view().contentDOM, { key: "y" });
    await waitFor(() => expect(statusOf(f.view(), "#8 項目 8")).toBe("—"));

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

  it("取り下げの行でも確認のあと y で消し、別の worktree を選んでいれば選んだままにする", async () => {
    const f = fixture(overview([closedIssue("i8", 8, kept8)], "withdrawn"));
    f.selection.write("p", "w-other");
    await screen.findByText("#8 項目 8", { exact: true });
    placeCursor(f.view(), "#8 項目 8");

    await act(() => f.controller.run("item.delete"));
    const question = screen.getByLabelText("操作の確認").textContent;
    fireEvent.keyDown(f.view().contentDOM, { key: "y" });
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

  it("確認を出したあとに読み直して行の worktree が替わっても、y では dd を押した時点の worktree を消す", async () => {
    const f = fixture(overview([closedIssue("i8", 8, kept8)]));
    await screen.findByText("#8 項目 8", { exact: true });
    placeCursor(f.view(), "#8 項目 8");
    await act(() => f.controller.run("item.delete"));
    f.api.overview.mockResolvedValue(
      overview([closedIssue("i8", 8, { id: "w9", path: "/p/.claude/worktrees/design-8" })]),
    );
    await act(() => f.store.reload());
    await waitFor(() =>
      expect(statusOf(f.view(), "#8 項目 8")).toBe(
        "worktree を残しました: /p/.claude/worktrees/design-8",
      ),
    );

    fireEvent.keyDown(f.view().contentDOM, { key: "y" });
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
      overview([closedIssue("i8", 8, kept8)]),
      withWorktreeWindow(async () => worktrees, null),
    );
    f.removeWorktree.mockImplementation(async () => {
      worktrees = [];
      return { removedBranch: false, movedConversationIds: [] };
    });
    await waitFor(() =>
      expect(f.controller.windowLines("right").some((line) => line.id === "w8")).toBe(true),
    );
    await screen.findByText("#8 項目 8", { exact: true });
    placeCursor(f.view(), "#8 項目 8");

    await act(() => f.controller.run("item.delete"));
    fireEvent.keyDown(f.view().contentDOM, { key: "y" });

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
    "右のウィンドウ「worktree」で印を付けていた worktree を閉じた行の dd で消そうとして%sとき、一覧を取り直して印が main に移る",
    async (_case, failure, notice) => {
      let worktrees = [worktreeItem(null, "main"), worktreeItem("w8", "issue-8")];
      const f = fixture(
        overview([closedIssue("i8", 8, kept8)]),
        withWorktreeWindow(async () => worktrees, "w8"),
      );
      f.selection.write("p", "w8");
      f.removeWorktree.mockImplementation(async () => {
        worktrees = [worktreeItem(null, "main")];
        if (failure) throw failure;
        return { removedBranch: false, movedConversationIds: [] };
      });
      const markOf = (id: string) =>
        f.controller.windowLines("right").find((line) => line.id === id)?.mark;
      await waitFor(() => expect(markOf("w8")).toBe("●"));
      await screen.findByText("#8 項目 8", { exact: true });
      placeCursor(f.view(), "#8 項目 8");

      await act(() => f.controller.run("item.delete"));
      fireEvent.keyDown(f.view().contentDOM, { key: "y" });

      await waitFor(() =>
        expect(f.controller.windowLines("right").some((line) => line.id === "w8")).toBe(false),
      );
      await waitFor(() => expect(f.notify.mock.calls).toEqual([notice]));
      expect(markOf("main")).toBe("●");
    },
  );

  it("確認で n を押すと消さずに「やめました」を出す", async () => {
    const f = fixture(overview([closedIssue("i8", 8, kept8)]));
    await screen.findByText("#8 項目 8", { exact: true });
    placeCursor(f.view(), "#8 項目 8");

    await act(() => f.controller.run("item.delete"));
    fireEvent.keyDown(f.view().contentDOM, { key: "n" });

    expect({ removed: f.removeWorktree.mock.calls, notices: f.notify.mock.calls }).toEqual({
      removed: [],
      notices: [["やめました", "info"]],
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
    [404, "worktree がありません", null, "—", null],
  ] as const)(
    "API が %s を返すと message をエラーのお知らせに出して読み直し、選んだ worktree は 404 のときだけ解除する",
    async (status, message, keptAfter, statusAfter, selected) => {
      const f = fixture(overview([closedIssue("i8", 8, kept8)]));
      f.selection.write("p", "w8");
      f.removeWorktree.mockImplementation(async () => {
        f.api.overview.mockResolvedValue(
          overview([closedIssue("i8", 8, keptAfter), closedIssue("i9", 9, null)]),
        );
        throw new ConversationApiError(status, status === 409 ? "conflict" : "not_found", message);
      });
      await screen.findByText("#8 項目 8", { exact: true });
      placeCursor(f.view(), "#8 項目 8");

      await act(() => f.controller.run("item.delete"));
      fireEvent.keyDown(f.view().contentDOM, { key: "y" });
      await screen.findByText("#9 項目 9", { exact: true });
      await waitFor(() => expect(f.notify.mock.calls).toHaveLength(1));

      expect({
        status: statusOf(f.view(), "#8 項目 8"),
        notices: f.notify.mock.calls,
        selection: f.selection.read("p"),
      }).toEqual({
        status: statusAfter,
        notices: [[message, "error"]],
        selection: selected,
      });
    },
  );
});
