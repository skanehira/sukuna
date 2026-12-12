import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { InboxCard } from "../../shared/inbox/schema";
import { BufferController } from "../buffer/controller";
import { Layout } from "../buffer/Layout";
import { registerBoardActions } from "../components/board/Board";
import { fullMotion } from "../components/working-line";
import { board, card, inboxFixture } from "../lib/inbox.test-support";
import { worktreeSelection } from "../lib/worktree-location";
import { press } from "../items/item-window.test-support";
import { registerWorkspaceControls } from "../components/WorkspacePicker";
import { createProjectSettingsApi } from "../lib/project-settings-api";
import { createWorkspaceStore } from "../lib/workspaces/store";
import { InboxPage } from "./inbox";

const disposals: (() => void)[] = [];
afterEach(() => {
  cleanup();
  disposals.splice(0).forEach((dispose) => dispose());
});

function mount(
  fixture = inboxFixture(),
  spies = { navigate: vi.fn(), notify: vi.fn() },
  controller = new BufferController(spies),
) {
  const { navigate, notify } = spies;
  disposals.push(registerBoardActions(controller, ["inbox"]));
  const closeConversation = vi.fn();
  const withdraw = vi.fn(async () => ({ stoppedDependents: [] }));
  const removeWorktree = vi.fn(async (_id: string) => ({ keptBranch: null }));
  const result = render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <Layout
        controller={controller}
        tree={controller.options.workspace ? <div>ツリー</div> : undefined}
        main={
          <InboxPage
            store={fixture.store}
            controller={controller}
            rows={{ closeConversation, withdraw }}
            removeWorktree={removeWorktree}
            worktreeSelection={worktreeSelection(window.sessionStorage)}
            motion={fullMotion}
            schedule={() => () => {}}
          />
        }
      />
    </SWRConfig>,
  );
  const boardElement = () => screen.getByRole("listbox", { name: "一覧のボード" });
  return {
    ...fixture,
    ...result,
    spies,
    controller,
    navigate,
    notify,
    closeConversation,
    removeWorktree,
    boardElement,
  };
}
const cardOf = (title: string) =>
  screen.getByText(title, { exact: true }).closest<HTMLElement>('[role="option"]')!;
const working = (patch: Partial<InboxCard>) =>
  card({
    key: "conversation:work",
    id: "work",
    title: "会話: 作業",
    sign: "working",
    section: "working",
    reason: "working",
    status: "",
    stage: null,
    unread: false,
    activity: {
      stage: "reply",
      stageLabel: "応答",
      stageStartedAt: 0,
      lastAction: "Read(src/app.ts)",
      lastActionAt: 60000,
    },
    ...patch,
  });
const implementing = working({
  key: "issue:i",
  kind: "issue",
  id: "i",
  title: "#43 注文 CSV",
  progress: 37.5,
  tree: { task: "レビューと修正", startedAt: 0 },
  activity: {
    stage: "implement",
    stageLabel: "実装",
    stageStartedAt: 0,
    lastAction: "Bash(npm test)",
    lastActionAt: 60000,
  },
  issue: { number: 43, state: "implementing", stopReason: null },
});

describe("一覧のボード", () => {
  it("（US-002）どのカードにも題名とプロジェクト名を出し、要対応のカードには記号と段階と最後の更新からの経過を出す", async () => {
    mount(inboxFixture(board({ urgent: [card()], reply: [working({})] })));
    await screen.findByText("会話: 予約 API の壁打ち", { exact: true });
    expect({
      urgent: cardOf("会話: 予約 API の壁打ち").textContent,
      reply: cardOf("会話: 作業").textContent,
      unread: within(cardOf("会話: 予約 API の壁打ち")).getByLabelText("未読").textContent,
      sign: within(cardOf("会話: 予約 API の壁打ち")).getByRole("img").getAttribute("aria-label"),
    }).toEqual({
      urgent: "●会話: 予約 API の壁打ちshop-api?質問 1 件: 期限は?判断待ち 応答1分前",
      reply: "会話: 作業shop-api·応答 2分 · Read(src/app.ts)",
      unread: "●",
      sign: "判断待ち",
    });
  });

  it("（US-002）要対応が 1 件も無いときは、要対応のカラムに「要対応はありません」を出す", async () => {
    mount(inboxFixture(board({ reply: [working({})] })));
    await screen.findByText("会話: 作業", { exact: true });
    expect(
      within(screen.getByRole("group", { name: "要対応" })).getByText(/はありません$/).textContent,
    ).toBe("要対応はありません");
  });

  it("カードの題名にインラインコードと強調を表示する", async () => {
    const title = "#43 `:resume` で**会話**を探す";
    mount(inboxFixture(board({ implementing: [{ ...implementing, title }] })));
    const option = await screen.findByRole("option", { name: /^#43 / });

    expect(within(option).getByRole("code").textContent).toBe(":resume");
    expect(within(option).getByRole("strong").textContent).toBe("会話");
    expect(option.textContent).toContain("#43 :resume で会話を探す");
  });

  it("（US-078）実装中のカードに、文・進捗の行・進捗の棒の順で欄を出し、その下に最後にしたことを出す", async () => {
    mount(inboxFixture(board({ implementing: [implementing] })));
    await screen.findByText("#43 注文 CSV", { exact: true });
    const value = cardOf("#43 注文 CSV");
    expect({
      text: value.textContent,
      bar: within(value).getByRole("progressbar").getAttribute("aria-valuenow"),
    }).toEqual({
      text: "#43 注文 CSVshop-api·レビューと修正37.50% · 2分Bash(npm test)",
      bar: "37.5",
    });
  });

  it("（US-078）反応しない裏の作業だけが残る実装中のカードは、補足の内訳を判断待ちと同じ色で出す", async () => {
    const status = "裏の作業が反応しません: サブエージェント 1 体";
    mount(
      inboxFixture(
        board({
          implementing: [
            { ...implementing, reason: "background_waiting", status, waitingAlive: false },
          ],
        }),
      ),
    );

    const foot = await screen.findByText(status, { exact: true });

    expect(foot.classList.contains("text-wait")).toBe(true);
  });

  it("スレッドの回答があるカードは、状況の前に件数を付ける", async () => {
    mount(inboxFixture(board({ urgent: [card({ threadAnswers: 2 })] })));
    await screen.findByText("スレッドの回答 2 件 · 質問 1 件: 期限は?", { exact: true });
  });

  it("状況の文は折り返さず、カードの幅を超える分を…で切る", async () => {
    const status = "長い状況の文".repeat(30);
    mount(inboxFixture(board({ urgent: [card({ status })] })));
    const cell = await screen.findByText(status, { exact: true });
    const style = getComputedStyle(cell);
    expect({
      whiteSpace: style.whiteSpace,
      overflow: style.overflow,
      textOverflow: style.textOverflow,
    }).toEqual({ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" });
  });

  it.each([
    ["（US-002）要対応の会話のカード", "urgent", card(), "/conversations/c"],
    [
      "（US-002）要対応の issue のカード",
      "urgent",
      card({ key: "issue:i", kind: "issue", id: "i", title: "#42 決済" }),
      "/issues/i",
    ],
    ["（US-078）作業中の会話のカード", "reply", working({}), "/conversations/work?tail=1"],
    ["（US-078）作業中の issue のカード", "implementing", implementing, "/issues/i?tail=1"],
  ] as const)("%s で Enter を押すと、その画面を開く", async (_, column, value, url) => {
    const { navigate, boardElement } = mount(inboxFixture(board({ [column]: [value] })));
    await screen.findByText(value.title, { exact: true });
    fireEvent.mouseDown(cardOf(value.title));
    press(boardElement(), "<CR>");
    expect(navigate.mock.calls).toEqual([[url]]);
  });

  it("h・l と回数と 0 で、カードの無いカラムを飛ばしてカラムを移る", async () => {
    const { boardElement, controller } = mount(
      inboxFixture(
        board({
          urgent: [card(), card({ key: "conversation:d", id: "d", title: "会話: 二枚目" })],
          prepare: [working({ key: "issue:p", id: "p", title: "#1 精査" })],
          done: [working({ key: "issue:x", id: "x", title: "#2 完了" })],
        }),
      ),
    );
    await screen.findByText("会話: 二枚目", { exact: true });
    fireEvent.mouseDown(cardOf("会話: 二枚目"));
    const visited: (string | undefined)[] = [];
    for (const keys of ["l", "h", "9l", "0"]) {
      press(boardElement(), keys);
      await waitFor(() => expect(controller.snapshot().number).toBe(""));
      visited.push(controller.currentLine()?.id);
    }
    expect(visited).toEqual(["issue:p", "conversation:c", "issue:x", "conversation:c"]);
  });

  it("（US-002）読み直しでカーソルのカードが別のカラムへ移ると、ボードを開き直さずに、カーソルがそのカードについて行く", async () => {
    const next = card({ key: "conversation:next", id: "next", title: "会話: 次" });
    const { store, api, controller, boardElement } = mount(
      inboxFixture(board({ urgent: [next, card()] })),
    );
    await screen.findByText("会話: 予約 API の壁打ち", { exact: true });
    fireEvent.mouseDown(cardOf("会話: 予約 API の壁打ち"));
    const before = boardElement();
    api.inbox.mockResolvedValue(
      board({ urgent: [next], reply: [working({ key: "conversation:c" })] }),
    );
    await act(() => store.reload());
    await waitFor(() =>
      expect(
        screen
          .getByRole("option", { selected: true })
          .closest("[data-column]")
          ?.getAttribute("data-column"),
      ).toBe("reply"),
    );
    expect({ cursor: controller.currentLine()?.id, same: boardElement() === before }).toEqual({
      cursor: "conversation:c",
      same: true,
    });
  });

  it("V・v・Ctrl+v は範囲を選ばず、カーソルはカードの単位で動く", async () => {
    const next = card({ key: "conversation:next", id: "next", title: "会話: 次" });
    const { boardElement, controller } = mount(inboxFixture(board({ urgent: [card(), next] })));
    await screen.findByText("会話: 次", { exact: true });
    fireEvent.mouseDown(cardOf("会話: 予約 API の壁打ち"));
    press(boardElement(), "V");
    press(boardElement(), "v");
    press(boardElement(), "<C-v>");
    press(boardElement(), "j");
    expect({
      mode: controller.snapshot().mode,
      cursor: controller.currentLine()?.id,
      range: controller.context().selectedLines,
    }).toEqual({ mode: "NORMAL", cursor: "conversation:next", range: undefined });
  });

  const next = card({ key: "conversation:next", id: "next", title: "会話: 次" });
  const added = card({ key: "conversation:new", id: "new", title: "会話: 新" });
  it.each([
    ["前に置いていたカードの識別子へカーソルを戻す", [added, card(), next], "conversation:next"],
    [
      "前に置いていたカードが無くなっていれば、同じ位置に詰めたカードへ置く",
      [added, card()],
      "conversation:c",
    ],
  ] as const)("別の画面から戻ると、%s", async (_, after, expected) => {
    const fixture = inboxFixture(board({ urgent: [card(), next] }));
    const first = mount(fixture);
    await screen.findByText("会話: 次", { exact: true });
    fireEvent.mouseDown(cardOf("会話: 次"));
    disposals.push(fixture.store.inbox.subscribe(() => {}));
    first.unmount();
    fixture.api.inbox.mockResolvedValue(board({ urgent: [...after] }));
    await act(() => fixture.store.reload());
    const again = mount(fixture, first.spies, first.controller);
    await screen.findByText("会話: 新", { exact: true });
    expect(again.controller.currentLine()?.id).toBe(expected);
  });

  it("yy でカーソルのカードの題名・状況の文・補足を改行でつないでコピーする", async () => {
    const { boardElement, controller } = mount();
    const copied: string[] = [];
    controller.options.clipboard = {
      secure: true,
      write: async (text) => {
        copied.push(text);
      },
      fallback: () => false,
      notify: () => {},
    };
    await screen.findByText("会話: 予約 API の壁打ち", { exact: true });
    fireEvent.mouseDown(cardOf("会話: 予約 API の壁打ち"));
    press(boardElement(), "yy");
    await waitFor(() =>
      expect(copied).toEqual(["会話: 予約 API の壁打ち\n質問 1 件: 期限は?\n判断待ち 応答 1分前"]),
    );
  });

  it("（US-002）取得に失敗しても最後のボードと再読み込みを出し、つながると新しいボードへ入れ替える", async () => {
    const { api, store } = mount();
    await screen.findByText("会話: 予約 API の壁打ち", { exact: true });
    api.inbox.mockRejectedValueOnce(new Error("サーバーにつながりません。"));
    await act(() => store.reload());
    expect(screen.getByRole("alert").textContent).toBe("サーバーにつながりません。");
    expect(screen.getByText("会話: 予約 API の壁打ち", { exact: true })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "再読み込み" })).toBeEnabled();
    api.inbox.mockResolvedValue(board({ urgent: [card({ title: "会話: 再接続後" })] }));
    await act(() => store.reload());
    await screen.findByText("会話: 再接続後", { exact: true });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("プロジェクトが無いときは、ボードを出さずに登録を案内する", async () => {
    const { api, store } = mount();
    await screen.findByText("会話: 予約 API の壁打ち", { exact: true });
    api.projects.mockResolvedValue({ urgent: [], projects: [], homeTerminals: [] });
    await act(() => store.reload());
    await screen.findByText("プロジェクトはまだありません", {
      exact: true,
    });
    expect(screen.getByRole("button", { name: "プロジェクトを登録する" })).toBeEnabled();
    expect(screen.queryByRole("listbox", { name: "一覧のボード" })).toBeNull();
  });
});

describe("一覧のボードの dd", () => {
  const closed = (patch: Partial<InboxCard>) =>
    card({
      key: "issue:i8",
      kind: "issue",
      id: "i8",
      title: "#8 通知メール",
      issue: { number: 8, state: "done", stopReason: null },
      ...patch,
    });

  it("（US-002）完了のカラムの会話のカードの dd は、閉じる操作を呼ばずに、消し方を知らせる", async () => {
    const { boardElement, notify, closeConversation } = mount(
      inboxFixture(
        board({
          done: [card({ sign: "done", section: null, reason: null, stage: null, closedAt: 0 })],
        }),
      ),
    );
    await screen.findByText("会話: 予約 API の壁打ち", { exact: true });
    fireEvent.mouseDown(cardOf("会話: 予約 API の壁打ち"));
    press(boardElement(), "dd");
    await waitFor(() =>
      expect(notify.mock.calls).toEqual([
        ["閉じた会話です。消すときは、会話とスレッドの一覧 (Space b) で dd を押します", "error"],
      ]),
    );
    expect(closeConversation.mock.calls).toEqual([]);
  });

  it("スレッドが判断を待つ完了の issue のカードの dd は、確認を出さずに閉じていることを知らせる", async () => {
    const { boardElement, notify } = mount(inboxFixture(board({ urgent: [closed({})] })));
    await screen.findByText("#8 通知メール", { exact: true });
    fireEvent.mouseDown(cardOf("#8 通知メール"));
    press(boardElement(), "dd");
    await waitFor(() =>
      expect(notify.mock.calls).toEqual([
        ["#8 は閉じています。スレッドに答えるか、スレッドを終えると一覧から外れます", "error"],
      ]),
    );
    expect(screen.queryByLabelText("操作の確認")).toBeNull();
  });

  it("（US-065）完了のカラムのカードの dd は、確認のあと y で残した worktree を消す", async () => {
    const kept = { id: "w8", path: "/p/.claude/worktrees/issue-8" };
    const selection = worktreeSelection(window.sessionStorage);
    selection.write("p", "w8");
    const { boardElement, removeWorktree, notify } = mount(
      inboxFixture(
        board({
          done: [
            closed({
              sign: "done",
              section: null,
              reason: null,
              status: "",
              closedAt: 1,
              keptWorktree: kept,
            }),
          ],
        }),
      ),
    );
    await screen.findByText("worktree を残しました: /p/.claude/worktrees/issue-8", { exact: true });
    fireEvent.mouseDown(cardOf("#8 通知メール"));
    press(boardElement(), "dd");
    const question = screen.getByLabelText("操作の確認").textContent;
    press(boardElement(), "y");
    await waitFor(() => expect(notify.mock.calls).toHaveLength(1));
    expect({
      question,
      removed: removeWorktree.mock.calls,
      notices: notify.mock.calls,
      selection: selection.read("p"),
    }).toEqual({
      question: "#8 に残した worktree /p/.claude/worktrees/issue-8 を消しますか? (y / n)",
      removed: [["w8"]],
      notices: [["worktree issue-8 を消しました", "info"]],
      selection: null,
    });
  });

  it("完了の残りを「ほか N 件を表示する」の Enter で読み込んで展開する", async () => {
    const done = Array.from({ length: 11 }, (_, i) =>
      closed({
        key: `issue:d${i}`,
        id: `d${i}`,
        title: `#${i + 1} 項目 ${i + 1}`,
        sign: "done",
        section: null,
        reason: null,
        status: "",
        closedAt: 100 - i,
      }),
    );
    const fixture = inboxFixture(board({ done: done.slice(0, 10) }, { totals: { done: 11 } }));
    const { boardElement, api } = mount(fixture);
    await screen.findByText("ほか 1 件を表示する", { exact: true });
    api.inbox.mockResolvedValue(board({ done }));
    fireEvent.mouseDown(cardOf("ほか 1 件を表示する"));
    press(boardElement(), "<CR>");
    await screen.findByText("#11 項目 11", { exact: true });
    expect(api.inbox.mock.calls.at(-1)).toEqual([{ closed: true }]);
  });
});

it("空の一覧でツリーを閉じて Space w を押し、選択を取り消してから改めて切り替える", async () => {
  const empty = { id: "a", name: "個人", projectIds: [] };
  const workspaces = createWorkspaceStore({
    storage: { getItem: () => "a", setItem: () => {} },
    display: () => {},
    api: {
      list: async () => [empty, { id: "b", name: "本", projectIds: ["p"] }],
      create: async () => empty,
      contains: async () => false,
      homeTerminal: async () => false,
    },
  });
  await workspaces.open("/");
  const controller = new BufferController();
  disposals.push(
    registerWorkspaceControls(controller, workspaces, createProjectSettingsApi(vi.fn())),
  );
  const fixture = inboxFixture();
  fixture.api.projects.mockResolvedValue({ projects: [], urgent: [], homeTerminals: [] });
  disposals.push(() => fixture.store.dispose());
  mount(fixture, undefined, controller);
  await screen.findByText("プロジェクトはまだありません");
  const key = async (key: string) =>
    act(async () => fireEvent.keyDown(document.activeElement!, { key }));
  await key(" ");
  await key("m");
  expect(controller.snapshot().treeOpen).toBe(false);
  await key(" ");
  await key("w");
  expect(screen.getByRole("button", { name: "個人" })).toHaveFocus();
  await key("Escape");
  await key(" ");
  await key("w");
  await key("j");
  const next = screen.getByRole("button", { name: "本" });
  expect(next).toHaveFocus();
  await act(async () => next.click());
  expect([workspaces.snapshot().selected?.id, controller.snapshot().treeOpen]).toEqual([
    "b",
    false,
  ]);
});
