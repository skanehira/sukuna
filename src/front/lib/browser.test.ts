import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { projectFileTreeView } from "../buffer/right-window";
import { createBrowserController } from "./browser";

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
