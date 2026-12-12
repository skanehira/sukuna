import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { projectFileTreeView } from "../buffer/right-window";
import { createWorkspaceStore } from "./workspaces/store";
import { createBrowserController, watchWorkspaceHistory } from "./browser";

afterEach(() => vi.restoreAllMocks());

describe("ブラウザのタブ", () => {
  it("通知の URL を開き、画面の移動と戻る操作をそのタブの履歴につなぐ", () => {
    window.history.replaceState(null, "", "/conversations/c1?thread=t1");
    const open = vi.fn();
    const { controller, dispose } = createBrowserController(window, open);
    expect(open.mock.calls).toEqual([[{ kind: "conversation", id: "c1", thread: "t1" }]]);
    expect(controller.right.current).toEqual({ view: "thread", target: "t1", parent: "c1" });
    void controller.navigate("/issues/i1");
    expect(window.location.pathname).toBe("/issues/i1");
    expect(open.mock.calls.at(-1)).toEqual([{ kind: "issue", id: "i1" }]);
    dispose();
    window.history.replaceState(null, "", "/");
  });
  it("画面の移動を始めてから、タブの時計で 1 秒たつと、切り替えのあいだに押したキーを溜めない", () => {
    window.history.replaceState(null, "", "/");
    const now = vi.spyOn(window.performance, "now").mockReturnValue(5000);
    const { controller, dispose } = createBrowserController(window, vi.fn());
    void controller.navigate("/issues/i1");
    const hold = () => controller.holdKey(new KeyboardEvent("keydown", { key: "j" }), true);
    const before = hold();
    now.mockReturnValue(6000);
    expect([before, hold()]).toEqual([true, false]);
    dispose();
    window.history.replaceState(null, "", "/");
  });
  it("pagehide で位置を保存し、同じタブの再読み込みで右の表示と位置を戻す", () => {
    window.history.replaceState(null, "", "/");
    window.sessionStorage.clear();
    const first = createBrowserController(window, vi.fn());
    first.controller.positions.setPosition("/:main:home", { line: 4, column: 2, topLine: 1 });
    first.controller.openRight({ view: "recent", target: "c1" });
    window.dispatchEvent(new Event("pagehide"));
    first.dispose();
    const second = createBrowserController(window, vi.fn());
    expect(second.controller.positions.position("/:main:home")).toEqual({
      line: 4,
      column: 2,
      topLine: 1,
    });
    expect(second.controller.right.current).toEqual({ view: "recent", target: "c1" });
    second.dispose();
    window.sessionStorage.clear();
  });
  it("再読み込みで、覚えた右の表示のうちアプリに無い表示は戻さず、右のウィンドウを閉じたまま開く", () => {
    window.history.replaceState(null, "", "/");
    window.sessionStorage.clear();
    const recent = { view: "recent", target: "c1" };
    const first = createBrowserController(window, vi.fn());
    first.controller.positions.setRight({
      current: { view: "example-gone", target: "c1" },
      stack: [recent],
    });
    first.controller.positions.setActive("right");
    window.dispatchEvent(new Event("pagehide"));
    first.dispose();
    const second = createBrowserController(window, vi.fn());
    expect({
      right: second.controller.right.state(),
      active: second.controller.snapshot().active,
    }).toEqual({ right: { current: null, stack: [recent] }, active: "main" });
    second.dispose();
    window.sessionStorage.clear();
  });
});

describe("プロジェクトの範囲のファイルの画面", () => {
  it("ツリーを開いたままファイルの画面へ移るとツリーを保ち、検索の結果の画面へ移ると閉じる", () => {
    window.history.replaceState(null, "", "/projects/p1");
    window.sessionStorage.clear();
    const { controller, dispose } = createBrowserController(window, vi.fn());
    controller.openRight({ view: projectFileTreeView, target: "p1" });
    void controller.navigate("/projects/p1/file?path=README.md&line=1");
    const kept = controller.right.current;
    void controller.navigate("/projects/p1/grep?q=a");
    expect({ kept, closed: controller.right.current }).toEqual({
      kept: { view: projectFileTreeView, target: "p1" },
      closed: null,
    });
    dispose();
    window.history.replaceState(null, "", "/");
    window.sessionStorage.clear();
  });
});

describe("プロジェクトのツリーの再読み込み", () => {
  it("プロジェクトの画面で開いたツリーは、同じタブの再読み込みで右に戻る", () => {
    window.history.replaceState(null, "", "/projects/p1");
    window.sessionStorage.clear();
    const first = createBrowserController(window, vi.fn());
    first.controller.openRight({ view: projectFileTreeView, target: "p1" });
    window.dispatchEvent(new Event("pagehide"));
    first.dispose();
    const second = createBrowserController(window, vi.fn());
    expect(second.controller.right.current).toEqual({ view: projectFileTreeView, target: "p1" });
    second.dispose();
    window.history.replaceState(null, "", "/");
    window.sessionStorage.clear();
  });
});

describe("issue の画面内の履歴", () => {
  it.each([
    ["/issues/i1/log", true],
    ["/issues/i1?view=design", true],
    ["/issues/i2/log", false],
    ["/conversations/c1", false],
  ])("%s は対象が同じ issue のときだけ置き換える", (url, replace) => {
    window.history.replaceState({ sukunaDepth: 0 }, "", "/issues/i1");
    const { controller, dispose } = createBrowserController(window, vi.fn());
    const push = vi.spyOn(window.history, "pushState");
    const replacement = vi.spyOn(window.history, "replaceState");
    void controller.navigate(url);
    expect({
      pushes: push.mock.calls,
      replacements: replacement.mock.calls,
      state: window.history.state,
    }).toEqual({
      pushes: replace ? [] : [[{ sukunaDepth: 1 }, "", url]],
      replacements: replace ? [[{ sukunaDepth: 0 }, "", url]] : [],
      state: { sukunaDepth: replace ? 0 : 1 },
    });
    push.mockRestore();
    replacement.mockRestore();
    dispose();
    window.history.replaceState(null, "", "/");
    window.sessionStorage.clear();
  });
});

it("表示先の違う履歴を戻しても対象を開かず、ツリーの開閉だけ引き継ぎ右とコマンドを分ける", async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  const open = vi.fn();
  const guard = {
    navigate: async (
      url: string,
      show: (url: string) => void,
      history?: { workspaceId?: string },
    ) => show(!history || history.workspaceId === "a" ? url : "/"),
  };
  const first = createBrowserController(window, open, { ...guard, id: "a", reset: true });
  first.controller.toggleTree();
  first.controller.positions.addCommand("project work");
  first.controller.openRight({ view: "recent", target: "a-chat" });
  await first.controller.navigate("/search?q=work");
  expect(window.history.state.workspaceId).toBe("a");
  first.dispose();
  window.history.replaceState(null, "", "/");
  const other = createBrowserController(window, open, { ...guard, id: "b", reset: true });
  expect([
    other.controller.positions.commands(),
    other.controller.right.current,
    other.controller.snapshot().treeOpen,
  ]).toEqual([[], null, false]);
  window.history.replaceState({ workspaceId: "b", sukunaDepth: 1 }, "", "/search?q=other");
  window.dispatchEvent(new PopStateEvent("popstate"));
  expect([open.mock.calls.at(-1), window.location.href.endsWith("/")]).toEqual([
    [{ kind: "home" }],
    true,
  ]);
  other.dispose();
  window.sessionStorage.clear();
});

it("所属からプロジェクトが外れると検索・ジャンプ履歴を消し、通常の再読み込みでは残す", () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  const guard = { id: "a", reset: false, navigate: async () => {} };
  const first = createBrowserController(window, vi.fn(), guard);
  first.controller.positions.addCommand("find secret");
  first.controller.positions.setJumps([{ url: "/search?q=secret", window: "main", line: 2 }]);
  first.controller.toggleTree();
  first.dispose();
  const same = createBrowserController(window, vi.fn(), guard);
  expect(same.controller.positions.commands()).toEqual(["find secret"]);
  same.dispose();
  const changed = createBrowserController(window, vi.fn(), { ...guard, revision: 1, reset: true });
  expect([
    changed.controller.positions.commands(),
    changed.controller.positions.jumps(),
    changed.controller.snapshot().treeOpen,
  ]).toEqual([[], [], false]);
  changed.dispose();
  window.sessionStorage.clear();
});

it("初回の確認中に別の所属の履歴に戻ったら、最新の URL を確かめて一覧に戻す", async () => {
  window.sessionStorage.clear();
  window.history.replaceState({ workspaceId: "A", sukunaDepth: 1 }, "", "/");
  const spaces = [
    { id: "A", name: "仕事", projectIds: [] },
    { id: "B", name: "個人", projectIds: [] },
  ];
  let release!: (rows: typeof spaces) => void;
  const pending = new Promise<typeof spaces>((resolve) => {
    release = resolve;
  });
  const list = vi.fn(async () => spaces).mockReturnValueOnce(pending);
  const display = vi.fn();
  window.sessionStorage.setItem("sukuna:workspace", "A");
  const workspace = createWorkspaceStore({
    storage: window.sessionStorage,
    display,
    api: {
      list,
      contains: async () => false,
      homeTerminal: async () => false,
      create: async () => spaces[0]!,
    },
  });
  const history = watchWorkspaceHistory(window, workspace, () => true);
  try {
    const first = history.open();
    window.history.replaceState({ workspaceId: "B", sukunaDepth: 0 }, "", "/search?q=secret");
    window.dispatchEvent(new PopStateEvent("popstate"));
    release(spaces);
    await first;
    expect(display.mock.calls).toEqual([[{ space: spaces[0], url: "/", reset: true }]]);
  } finally {
    history.stop();
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/");
  }
});

async function workspaceTab(
  contains: (id: string, kind: string, target: string) => Promise<boolean>,
) {
  window.sessionStorage.clear();
  window.sessionStorage.setItem("sukuna:workspace", "A");
  window.history.replaceState(null, "", "/");
  let space = { id: "A", name: "仕事", projectIds: ["p", "q"] };
  let current: ReturnType<typeof createBrowserController> | undefined;
  const store = createWorkspaceStore({
    storage: window.sessionStorage,
    api: {
      list: async () => [space],
      contains,
      create: async () => space,
      homeTerminal: async () => false,
    },
    display(next) {
      current?.dispose();
      current = undefined;
      if (!next) return;
      current = createBrowserController(window, vi.fn(), {
        id: next.space.id,
        initial: next,
        reset: next.reset,
        revision: next.revision,
        navigate: store.navigate,
        rememberView: store.rememberView,
      });
    },
  });
  await store.open("/");
  const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
  return {
    store,
    back,
    controller: () => current!.controller,
    remove() {
      space = { ...space, projectIds: ["p"] };
    },
    close() {
      store.close();
      window.sessionStorage.clear();
      window.history.replaceState(null, "", "/");
    },
  };
}

it("issue の表示を替えた後に同じ所属の別プロジェクトが外れても、今の表示と戻る位置を保つ", async () => {
  const tab = await workspaceTab(
    async (id, kind, target) => id === "A" && kind === "issue" && target === "i",
  );
  try {
    await tab.controller().navigate("/issues/i/conversation", "f2");
    tab.controller().replaceViewUrl("/issues/i/design");
    tab.remove();
    await tab.store.refresh();
    expect([
      window.location.pathname,
      window.history.state,
      tab.controller().options.back?.(),
      tab.back.mock.calls,
    ]).toEqual([
      "/issues/i/design",
      { workspaceId: "A", revision: 1, sukunaDepth: 1, sukunaEntry: "f2" },
      true,
      [[]],
    ]);
  } finally {
    tab.close();
  }
});

async function duringNavigation(included = true) {
  let release!: (value: boolean) => void;
  const pending = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const checking = new Promise<void>((resolve) => {
    started = resolve;
  });
  const contains = vi
    .fn(async () => included)
    .mockImplementationOnce(() => {
      started();
      return pending;
    });
  const tab = await workspaceTab(contains);
  await tab.controller().navigate("/help");
  const push = vi.spyOn(window.history, "pushState");
  return { ...tab, push, checking, release };
}

it("移動中に別の所属変更で確認をやり直しても、許可された移動を履歴に一度だけ追加して戻れる", async () => {
  const tab = await duringNavigation();
  try {
    const url = "/issues/i/design";
    const moving = tab.controller().navigate(url, "f2");
    await tab.checking;
    tab.remove();
    await tab.store.receive({
      topic: "inbox",
      type: "changed",
      seq: 1,
      payload: { project_ids: ["q"] },
    });
    tab.release(true);
    await moving;
    const state = { workspaceId: "A", revision: 1, sukunaDepth: 2, sukunaEntry: "f2" };
    expect([
      tab.push.mock.calls,
      window.location.pathname,
      window.history.state,
      tab.controller().options.back?.(),
      tab.back.mock.calls,
    ]).toEqual([[[state, "", url]], url, state, true, [[]]]);
  } finally {
    tab.close();
  }
});

it("置き換え中の再接続では履歴を追加せず、深さと移動先の項目を保つ", async () => {
  const tab = await duringNavigation();
  try {
    const moving = tab.controller().replace("/issues/i/design", "f2");
    await tab.checking;
    await tab.store.reconnect();
    tab.release(false);
    await moving;
    expect([tab.push.mock.calls, window.location.pathname, window.history.state]).toEqual([
      [],
      "/issues/i/design",
      { workspaceId: "A", sukunaDepth: 1, sukunaEntry: "f2" },
    ]);
  } finally {
    tab.close();
  }
});

it("移動中の再確認で所属外と分かった対象は、古い許可が届いても履歴に加えない", async () => {
  const tab = await duringNavigation(false);
  try {
    const moving = tab.controller().navigate("/issues/i/design", "f2");
    await tab.checking;
    await tab.store.refresh();
    tab.release(true);
    await moving;
    expect([tab.push.mock.calls, window.location.pathname, window.history.state]).toEqual([
      [],
      "/",
      { workspaceId: "A", sukunaDepth: 0 },
    ]);
  } finally {
    tab.close();
  }
});
