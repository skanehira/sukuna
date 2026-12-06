import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { Layout } from "../buffer/Layout";
import { BufferController } from "../buffer/controller";
import { inboxFixture } from "../lib/inbox.test-support";
import { Tree, registerInboxNavigation, registerTreeActions } from "./tree";
import { lineView, press } from "../items/item-window.test-support";

function searchMarks(
  controller: BufferController,
  view: { contentDOM: HTMLElement },
  query: string,
) {
  act(() => controller.focus("tree"));
  press(view.contentDOM, "/");
  const input = screen.getByRole("textbox", { name: "検索" });
  fireEvent.change(input, { target: { value: query } });
  const found = [...document.querySelectorAll("mark")].map((mark) => mark.textContent);
  fireEvent.keyDown(input, { key: "Escape" });
  return found;
}

describe("左のツリー", () => {
  it("一覧・要対応・プロジェクト・アプリの順に並べ、開いている行を地と太字で示し、停止中を表示する", async () => {
    const { store, api } = inboxFixture();
    api.projects.mockResolvedValue({
      urgent: [],
      projects: [
        {
          id: "p",
          name: "shop-api",
          flowPaused: true,
          counts: { decision: 0, instruction: 0, working: 0 },
          conversations: [{ id: "c", title: "", sign: "working", unread: false }],
          issues: [
            { id: "i", number: 42, title: "在庫", state: "ready", sign: "waiting", unread: false },
          ],
        },
      ],
    });
    const navigate = vi.fn();
    const controller = new BufferController({ navigate });
    const result = render(
      <Layout
        controller={controller}
        tree={<Tree store={store} route={{ kind: "project", id: "p" }} />}
        main={<p>主</p>}
      />,
    );
    await screen.findByText("shop-api (自動フロー停止中)", { exact: true });
    const view = lineView(result.container);
    expect(
      controller.windowLines("tree").map((line) => [line.text, line.current ?? false]),
    ).toEqual([
      ["一覧", false],
      ["要対応  0", false],
      ["  要対応はありません", false],
      ["shop-api (自動フロー停止中)", true],
      ["  ✻ 会話: (題名なし)", false],
      ["  ○ #42 在庫", false],
      ["アプリ", false],
      ["  設定", false],
      ["  ヘルプ", false],
    ]);
    expect(searchMarks(controller, view, "ありません")).toEqual(["ありません"]);
    const tree = screen.getByRole("region", { name: "sukuna" });
    expect(tree.querySelectorAll(".cm-editor")).toHaveLength(0);
    act(() => {
      controller.focus("tree");
      view.dispatch({ selection: { anchor: view.state.doc.line(4).from } });
    });
    fireEvent.keyDown(view.contentDOM, { key: "Enter" });
    expect(navigate.mock.calls).toEqual([["/projects/p"]]);
    api.projects.mockResolvedValue({ urgent: [], projects: [] });
    await act(() => store.reload());
    await waitFor(() => expect(controller.currentLine()?.text).toBe("  設定"));
  });

  it("（US-002）判断待ちと指示待ちの会話と issue を要対応の下へ移し、プロジェクトの見出しに判断待ち・指示待ち・作業中の件数を出す", async () => {
    const { store, api } = inboxFixture();
    api.projects.mockResolvedValue({
      urgent: [
        {
          key: "issue:i",
          kind: "issue",
          id: "i",
          project: { id: "p", name: "shop-api" },
          title: "#42 在庫",
          sign: "decision",
          unread: true,
          issue: { number: 42, state: "design_review" },
        },
        {
          key: "conversation:c",
          kind: "conversation",
          id: "c",
          project: { id: "p", name: "shop-api" },
          title: "会話: 壁打ち",
          sign: "instruction",
          unread: false,
          issue: null,
        },
      ],
      projects: [
        {
          id: "p",
          name: "shop-api",
          flowPaused: false,
          counts: { decision: 1, instruction: 1, working: 2 },
          conversations: [
            { id: "c", title: "壁打ち", sign: "instruction", unread: false },
            { id: "w", title: "調査", sign: "working", unread: false },
          ],
          issues: [
            {
              id: "i",
              number: 42,
              title: "在庫",
              state: "design_review",
              sign: "decision",
              unread: true,
            },
            {
              id: "j",
              number: 43,
              title: "CSV",
              state: "implementing",
              sign: "working",
              unread: false,
            },
          ],
        },
      ],
    });
    const controller = new BufferController({});
    render(
      <Layout
        controller={controller}
        tree={<Tree store={store} route={{ kind: "home" }} />}
        main={<p>主</p>}
      />,
    );
    await screen.findByText("#42 在庫", { exact: true });
    expect({
      lines: controller.windowLines("tree").map((line) => [line.text, line.strong ?? false]),
      counts: screen.getByTitle("作業中 2 件").textContent,
    }).toEqual({
      lines: [
        ["一覧", false],
        ["要対応  2", false],
        ["  ? #42 在庫  shop-api", true],
        ["  › 会話: 壁打ち  shop-api", false],
        ["shop-api  ?1  ›1  ✻2", false],
        ["  ✻ 会話: 調査", false],
        ["  ✻ #43 CSV", false],
        ["アプリ", false],
        ["  設定", false],
        ["  ヘルプ", false],
      ],
      counts: "✻2",
    });
    const view = lineView(document.body);
    expect(
      Object.fromEntries(
        ["在庫", "shop", "要対応", "?", "✻2", "2"].map((query) => [
          query,
          searchMarks(controller, view, query),
        ]),
      ),
    ).toEqual({
      在庫: ["在庫"],
      shop: ["shop", "shop", "shop"],
      要対応: ["要対応"],
      "?": ["?", "?"],
      "✻2": ["✻", "2"],
      "2": ["2", "2", "2"],
    });
  });

  it("スレッドが判断を待つ完了の issue の要対応の行で dd を押すと、取り下げの確認を出さずに閉じていることを知らせる", async () => {
    const { store, api } = inboxFixture();
    api.projects.mockResolvedValue({
      urgent: [
        {
          key: "issue:d",
          kind: "issue",
          id: "d",
          project: { id: "p", name: "shop-api" },
          title: "#9 通知メール",
          sign: "decision",
          unread: false,
          issue: { number: 9, state: "done" },
        },
      ],
      projects: [
        {
          id: "p",
          name: "shop-api",
          flowPaused: false,
          counts: { decision: 1, instruction: 0, working: 0 },
          conversations: [],
          issues: [],
        },
      ],
    });
    const notify = vi.fn();
    const withdraw = vi.fn();
    const controller = new BufferController({ notify });
    const stop = registerTreeActions(controller, store, { openClosing: vi.fn(), withdraw });
    const result = render(
      <Layout
        controller={controller}
        tree={<Tree store={store} route={{ kind: "home" }} />}
        main={<p>主</p>}
      />,
    );
    await screen.findByText("#9 通知メール", { exact: true });
    const view = lineView(result.container);
    act(() => {
      controller.focus("tree");
      view.dispatch({ selection: { anchor: view.state.doc.line(3).from } });
    });
    expect(controller.currentLine()?.id).toBe("issue:d");
    press(view.contentDOM, "dd");
    await waitFor(() =>
      expect(notify.mock.calls).toEqual([
        ["#9 は閉じています。スレッドに答えるか、スレッドを終えると一覧から外れます", "error"],
      ]),
    );
    expect({
      confirmation: controller.snapshot().confirmation,
      withdraw: withdraw.mock.calls,
    }).toEqual({ confirmation: null, withdraw: [] });
    act(() => stop());
  });

  it("Space h・home・lsで一覧へ移り、projectは前方一致が一つのときだけ開く", async () => {
    const { store, api } = inboxFixture();
    const navigate = vi.fn();
    const notify = vi.fn();
    const controller = new BufferController({ navigate, notify });
    const unregister = registerInboxNavigation(controller, store);
    await controller.run("home");
    await controller.command("home");
    await controller.command("ls");
    await controller.command("project shop");
    api.projects.mockResolvedValue({ urgent: [], projects: [] });
    await controller.command("project absent");
    const counts = { decision: 0, instruction: 0, working: 0 };
    api.projects.mockResolvedValue({
      urgent: [],
      projects: [
        { id: "p", name: "shop-api", flowPaused: false, counts, conversations: [], issues: [] },
        { id: "q", name: "shop-web", flowPaused: false, counts, conversations: [], issues: [] },
      ],
    });
    await controller.command("project shop");
    expect(navigate.mock.calls).toEqual([["/"], ["/"], ["/"], ["/projects/p"]]);
    expect(notify.mock.calls).toEqual([
      ["プロジェクトが見つかりません", "info"],
      ["複数あります", "info"],
    ]);
    unregister();
  });
});
