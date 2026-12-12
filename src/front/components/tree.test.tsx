import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { Layout } from "../buffer/Layout";
import { BufferController } from "../buffer/controller";
import { ConversationApiError } from "../lib/conversation/api";
import { inboxFixture } from "../lib/inbox.test-support";
import type { ProjectsResponse } from "../../shared/inbox/schema";
import type { Route } from "../lib/routes";
import { Tree, registerInboxNavigation, registerTreeActions } from "./tree";
import { lineView, press } from "../items/item-window.test-support";
import { fullMotion, type Schedule } from "./working-line";

const noTerminals = { open: vi.fn(), end: vi.fn() };

function terminalTree(
  terminals: { open?: () => Promise<void>; end?: () => Promise<void> },
  homeTerminals: ProjectsResponse["homeTerminals"] = [],
) {
  const { store, api } = inboxFixture();
  api.projects.mockResolvedValue({
    homeTerminals,
    urgent: [],
    projects: [
      {
        id: "p",
        name: "shop-api",
        flowPaused: false,
        counts: { decision: 0, instruction: 0, working: 0 },
        conversations: [{ id: "c", title: "壁打ち", sign: "waiting", unread: false }],
        issues: [
          { id: "i", number: 42, title: "在庫", state: "ready", sign: "waiting", unread: false },
        ],
        terminals: [
          { id: "t1", worktreeId: "w", name: "try-2" },
          { id: "t2", worktreeId: null, name: "main" },
        ],
      },
    ],
  });
  const notify = vi.fn();
  const controller = new BufferController({ notify });
  const actions = {
    open: vi.fn(terminals.open ?? (async () => {})),
    end: vi.fn(terminals.end ?? (async () => {})),
  };
  const stop = registerTreeActions(
    controller,
    store,
    { closeConversation: vi.fn(), withdraw: vi.fn() },
    actions,
  );
  const result = render(
    <Layout
      controller={controller}
      tree={
        <Tree
          store={store}
          route={{ kind: "terminal", id: "t2" }}
          terminals={actions}
          motion={fullMotion}
          schedule={() => () => {}}
        />
      }
      main={<p>主</p>}
    />,
  );
  return { api, controller, notify, actions, stop, result };
}

async function cursorOnTerminal(
  tree: ReturnType<typeof terminalTree>,
  text = "  $ ターミナル: try-2",
) {
  await screen.findByText("ターミナル: try-2", { exact: true });
  return cursorOn(tree, text);
}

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

function urgentData(): ProjectsResponse {
  return {
    homeTerminals: [],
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
        terminals: [],
      },
    ],
  };
}

function manualTimers() {
  const pending = new Set<() => void>();
  return {
    schedule: (fn: () => void) => {
      pending.add(fn);
      return () => pending.delete(fn);
    },
    tick: () =>
      act(() => {
        const due = [...pending];
        pending.clear();
        due.forEach((fn) => fn());
      }),
    count: () => pending.size,
  };
}

function urgentTree(
  route: Route = { kind: "home" },
  working: { reduced?: boolean; schedule?: Schedule } = {},
) {
  const { store, api } = inboxFixture();
  api.projects.mockResolvedValue(urgentData());
  const navigate = vi.fn();
  const closeConversation = vi.fn();
  const controller = new BufferController({ navigate });
  const stop = registerTreeActions(
    controller,
    store,
    { closeConversation, withdraw: vi.fn() },
    noTerminals,
  );
  const result = render(
    <Layout
      controller={controller}
      tree={
        <Tree
          store={store}
          route={route}
          terminals={noTerminals}
          motion={{ subscribe: () => () => {}, snapshot: () => working.reduced ?? false }}
          schedule={working.schedule ?? (() => () => {})}
        />
      }
      main={<p>主</p>}
    />,
  );
  return { store, api, controller, navigate, closeConversation, stop, result };
}

function cursorOn(
  tree: { result: { container: HTMLElement }; controller: BufferController },
  text: string,
) {
  const view = lineView(tree.result.container);
  const line = tree.controller.windowLines("tree").findIndex((value) => value.text === text);
  expect(line).toBeGreaterThanOrEqual(0);
  act(() => {
    tree.controller.focus("tree");
    view.dispatch({ selection: { anchor: view.state.doc.line(line + 1).from } });
  });
  return view;
}

describe("左のツリー", () => {
  it("一覧・要対応・プロジェクト・アプリの順に並べ、開いている行を地と太字で示し、停止中を表示する", async () => {
    const { store, api } = inboxFixture();
    api.projects.mockResolvedValue({
      homeTerminals: [],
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
          terminals: [],
        },
      ],
    });
    const navigate = vi.fn();
    const controller = new BufferController({ navigate });
    const result = render(
      <Layout
        controller={controller}
        tree={
          <Tree
            store={store}
            route={{ kind: "project", id: "p" }}
            terminals={noTerminals}
            motion={fullMotion}
            schedule={() => () => {}}
          />
        }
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
    api.projects.mockResolvedValue({ urgent: [], projects: [], homeTerminals: [] });
    await act(() => store.reload());
    await waitFor(() => expect(controller.currentLine()?.text).toBe("  設定"));
  });

  it("（US-002）判断待ちと指示待ちの会話と issue を要対応の下とプロジェクトの下の両方に出し、開いている issue は両方の行を地と太字で示し、プロジェクトの見出しに判断待ち・指示待ち・作業中の件数を出す", async () => {
    const tree = urgentTree({ kind: "issue", id: "i" });
    await screen.findAllByText("#42 在庫", { exact: true });
    expect({
      lines: tree.controller
        .windowLines("tree")
        .map((line) => [line.text, line.strong ?? false, line.current ?? false]),
      counts: screen.getByTitle("作業中 2 件").textContent,
    }).toEqual({
      lines: [
        ["一覧", false, false],
        ["要対応  2", false, false],
        ["  ? #42 在庫  shop-api", true, true],
        ["  › 会話: 壁打ち  shop-api", false, false],
        ["shop-api  ?1  ›1  ✻2", false, false],
        ["  › 会話: 壁打ち", false, false],
        ["  ✻ 会話: 調査", false, false],
        ["  ? #42 在庫", true, true],
        ["  ✻ #43 CSV", false, false],
        ["アプリ", false, false],
        ["  設定", false, false],
        ["  ヘルプ", false, false],
      ],
      counts: "✻2",
    });
    const view = lineView(document.body);
    expect(
      Object.fromEntries(
        ["在庫", "shop", "要対応", "?", "✻2", "2"].map((query) => [
          query,
          searchMarks(tree.controller, view, query),
        ]),
      ),
    ).toEqual({
      在庫: ["在庫", "在庫"],
      shop: ["shop", "shop", "shop"],
      要対応: ["要対応"],
      "?": ["?", "?", "?"],
      "✻2": ["✻", "2"],
      "2": ["2", "2", "2", "2"],
    });
    act(() => tree.stop());
  });

  it("作業中の会話と issue の行の記号を一覧のカードと同じ字の順で回し、見出しの件数の ✻ は回さない", async () => {
    const timers = manualTimers();
    const tree = urgentTree({ kind: "home" }, { schedule: timers.schedule });
    await screen.findAllByText("会話: 調査", { exact: true });
    const signs = () =>
      screen.getAllByRole("img", { name: "作業中" }).map((sign) => sign.textContent);
    const frames = [signs()];
    timers.tick();
    frames.push(signs());
    timers.tick();
    frames.push(signs());
    expect({ frames, counts: screen.getByTitle("作業中 2 件").textContent }).toEqual({
      frames: [
        ["·", "·"],
        ["✢", "✢"],
        ["✳", "✳"],
      ],
      counts: "✻2",
    });
    act(() => tree.stop());
  });

  it("動きを減らす設定のときは、作業中の行の記号を ✻ で止めて回さない", async () => {
    const timers = manualTimers();
    const tree = urgentTree({ kind: "home" }, { reduced: true, schedule: timers.schedule });
    await screen.findAllByText("会話: 調査", { exact: true });
    expect({
      signs: screen.getAllByRole("img", { name: "作業中" }).map((sign) => sign.textContent),
      timers: timers.count(),
    }).toEqual({ signs: ["✻", "✻"], timers: 0 });
    act(() => tree.stop());
  });

  it("検索の語が作業中の行の記号に当たったときは、記号を ✻ で止めて強調する", async () => {
    const timers = manualTimers();
    const tree = urgentTree({ kind: "home" }, { schedule: timers.schedule });
    await screen.findAllByText("会話: 調査", { exact: true });
    timers.tick();
    const view = lineView(document.body);
    expect(searchMarks(tree.controller, view, "✻ 会話: 調査")).toEqual(["✻", "会話: 調査"]);
    act(() => tree.stop());
  });

  it.each([
    { side: "要対応の下", text: "  › 会話: 壁打ち  shop-api", line: 4 },
    { side: "プロジェクトの下", text: "  › 会話: 壁打ち", line: 6 },
  ])(
    "$side の会話の行にカーソルを置いたまま読み直すと、行がずれても $side の同じ行に残る",
    async ({ text, line }) => {
      const tree = urgentTree();
      await screen.findAllByText("会話: 壁打ち", { exact: true });
      cursorOn(tree, text);
      const data = urgentData();
      data.urgent.unshift({
        key: "issue:j",
        kind: "issue",
        id: "j",
        project: { id: "p", name: "shop-api" },
        title: "#43 CSV",
        sign: "decision",
        unread: false,
        issue: { number: 43, state: "implementing" },
      });
      const [project] = data.projects;
      project!.counts = { decision: 2, instruction: 1, working: 1 };
      project!.issues[1]!.sign = "decision";
      tree.api.projects.mockResolvedValue(data);
      await act(() => tree.store.reload());
      await waitFor(() => expect(tree.controller.windowLines("tree")).toHaveLength(13));
      expect({
        text: tree.controller.currentLine()?.text,
        line: tree.controller.windowPosition("tree")?.line,
      }).toEqual({ text, line });
      act(() => tree.stop());
    },
  );

  it.each([
    {
      text: "  › 会話: 壁打ち  shop-api",
      url: "/conversations/c",
      closing: [["c", "壁打ち", "p"]],
      confirmation: null,
    },
    {
      text: "  ? #42 在庫  shop-api",
      url: "/issues/i",
      closing: [],
      confirmation: "#42 在庫 を取り下げて閉じますか?",
    },
  ])(
    "要対応の下の行 $text で Enter を押すと $url を開き、dd を押すとプロジェクトの下の同じ行と同じ操作を出す",
    async ({ text, url, closing, confirmation }) => {
      const tree = urgentTree();
      await screen.findAllByText("#42 在庫", { exact: true });
      const view = cursorOn(tree, text);
      fireEvent.keyDown(view.contentDOM, { key: "Enter" });
      press(view.contentDOM, "dd");
      expect({
        navigate: tree.navigate.mock.calls,
        closing: tree.closeConversation.mock.calls,
        confirmation: tree.controller.snapshot().confirmation?.text ?? null,
      }).toEqual({ navigate: [[url]], closing, confirmation });
      act(() => tree.stop());
    },
  );

  it("スレッドが判断を待つ完了の issue の要対応の行で dd を押すと、取り下げの確認を出さずに閉じていることを知らせる", async () => {
    const { store, api } = inboxFixture();
    api.projects.mockResolvedValue({
      homeTerminals: [],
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
          terminals: [],
        },
      ],
    });
    const notify = vi.fn();
    const withdraw = vi.fn();
    const controller = new BufferController({ notify });
    const stop = registerTreeActions(
      controller,
      store,
      { closeConversation: vi.fn(), withdraw },
      noTerminals,
    );
    const result = render(
      <Layout
        controller={controller}
        tree={
          <Tree
            store={store}
            route={{ kind: "home" }}
            terminals={noTerminals}
            motion={fullMotion}
            schedule={() => () => {}}
          />
        }
        main={<p>主</p>}
      />,
    );
    await screen.findByText("#9 通知メール", { exact: true });
    const view = lineView(result.container);
    act(() => {
      controller.focus("tree");
      view.dispatch({ selection: { anchor: view.state.doc.line(3).from } });
    });
    expect(controller.currentLine()?.id).toBe("urgent:issue:d");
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

  it("（US-068）動いているターミナルをプロジェクトの下の会話と issue の後に $ を付けて並べ、開いているターミナルの行を地と太字で示す", async () => {
    const tree = terminalTree({});
    await screen.findByText("ターミナル: try-2", { exact: true });
    expect(
      tree.controller
        .windowLines("tree")
        .slice(3, 8)
        .map((line) => [line.text, line.current ?? false]),
    ).toEqual([
      ["shop-api", false],
      ["  ○ 会話: 壁打ち", false],
      ["  ○ #42 在庫", false],
      ["  $ ターミナル: try-2", false],
      ["  $ ターミナル: main", true],
    ]);
    act(() => tree.stop());
  });

  it("（US-068）ホームのディレクトリのターミナルが動いていると、プロジェクトの後に ホーム の見出しを出してその下に並べる", async () => {
    const tree = terminalTree({}, [{ id: "h", name: "~" }]);
    await screen.findByText("ターミナル: try-2", { exact: true });
    const texts = tree.controller.windowLines("tree").map((line) => line.text);
    expect(texts.slice(7, 11)).toEqual([
      "  $ ターミナル: main",
      "ホーム",
      "  $ ターミナル: ~",
      "アプリ",
    ]);
    act(() => tree.stop());
  });

  it("（US-068）ホームのディレクトリのターミナルの行で Enter を押すと、開く口にプロジェクトも worktree も渡さない", async () => {
    const tree = terminalTree({}, [{ id: "h", name: "~" }]);
    const view = await cursorOnTerminal(tree, "  $ ターミナル: ~");
    fireEvent.keyDown(view.contentDOM, { key: "Enter" });
    await waitFor(() =>
      expect(tree.actions.open.mock.calls).toEqual([
        [{ projectId: null, projectName: null, worktreeId: null }, expect.any(Function)],
      ]),
    );
    act(() => tree.stop());
  });

  it("（US-068）ホームのディレクトリのターミナルの行で dd を押して y で答えると、そのターミナルを終える", async () => {
    const tree = terminalTree({}, [{ id: "h", name: "~" }]);
    const view = await cursorOnTerminal(tree, "  $ ターミナル: ~");
    press(view.contentDOM, "dd");
    expect(tree.controller.snapshot().confirmation?.text).toBe(
      "ターミナル: ~ を終了しますか? 動いているコマンドも止まります",
    );
    await act(async () => tree.controller.answer(new KeyboardEvent("keydown", { key: "y" })));
    await waitFor(() => expect(tree.actions.end.mock.calls).toEqual([["h"]]));
    act(() => tree.stop());
  });

  it("（US-068）ターミナルの行で Enter を押すと、開く口にプロジェクトと worktree を渡す", async () => {
    const tree = terminalTree({});
    const view = await cursorOnTerminal(tree);
    fireEvent.keyDown(view.contentDOM, { key: "Enter" });
    await waitFor(() =>
      expect(tree.actions.open.mock.calls).toEqual([
        [{ projectId: "p", projectName: "shop-api", worktreeId: "w" }, expect.any(Function)],
      ]),
    );
    act(() => tree.stop());
  });

  it("ターミナルの行で Enter を押して作業ディレクトリが無ければ、エラーのメッセージを出してツリーを読み直す", async () => {
    const tree = terminalTree({
      open: async () => {
        throw new ConversationApiError(404, "not_found", "worktree がありません");
      },
    });
    const view = await cursorOnTerminal(tree);
    const loaded = tree.api.projects.mock.calls.length;
    fireEvent.keyDown(view.contentDOM, { key: "Enter" });
    await waitFor(() =>
      expect(tree.notify.mock.calls).toEqual([["worktree がありません", "error"]]),
    );
    expect(tree.api.projects.mock.calls.length).toBe(loaded + 1);
    act(() => tree.stop());
  });

  it("（US-068）ターミナルの行で dd を押して y で答えると、そのターミナルを終え、終了を知らせてツリーを読み直す", async () => {
    const tree = terminalTree({});
    const view = await cursorOnTerminal(tree);
    press(view.contentDOM, "dd");
    expect(tree.controller.snapshot().confirmation?.text).toBe(
      "ターミナル: try-2 を終了しますか? 動いているコマンドも止まります",
    );
    const loaded = tree.api.projects.mock.calls.length;
    await act(async () => tree.controller.answer(new KeyboardEvent("keydown", { key: "y" })));
    await waitFor(() =>
      expect(tree.notify.mock.calls).toEqual([["ターミナル: try-2 を終了しました", "info"]]),
    );
    expect({
      ended: tree.actions.end.mock.calls,
      reloaded: tree.api.projects.mock.calls.length - loaded,
    }).toEqual({ ended: [["t1"]], reloaded: 1 });
    act(() => tree.stop());
  });

  it.each([
    { status: 404, message: "ターミナルがありません", reloaded: 1 },
    { status: 500, message: "端末の終了を確認できませんでした。", reloaded: 0 },
  ])(
    "ターミナルを終える API が $status を返すと、エラーのメッセージを出し、読み直しは $reloaded 回",
    async ({ status, message, reloaded }) => {
      const tree = terminalTree({
        end: async () => {
          throw new ConversationApiError(status, "error", message);
        },
      });
      const view = await cursorOnTerminal(tree);
      press(view.contentDOM, "dd");
      const loaded = tree.api.projects.mock.calls.length;
      await act(async () => tree.controller.answer(new KeyboardEvent("keydown", { key: "y" })));
      await waitFor(() => expect(tree.notify.mock.calls).toEqual([[message, "error"]]));
      expect(tree.api.projects.mock.calls.length - loaded).toBe(reloaded);
      act(() => tree.stop());
    },
  );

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
    api.projects.mockResolvedValue({ urgent: [], projects: [], homeTerminals: [] });
    await controller.command("project absent");
    const counts = { decision: 0, instruction: 0, working: 0 };
    api.projects.mockResolvedValue({
      homeTerminals: [],
      urgent: [],
      projects: [
        {
          id: "p",
          name: "shop-api",
          flowPaused: false,
          counts,
          conversations: [],
          issues: [],
          terminals: [],
        },
        {
          id: "q",
          name: "shop-web",
          flowPaused: false,
          counts,
          conversations: [],
          issues: [],
          terminals: [],
        },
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
