import { expect, it } from "vite-plus/test";
import type { IssueView } from "../../shared/issue/schema";
import { issueView } from "../pages/issue/issue.test-support";
import { memoryWindow } from "./phone.test-support";
import { createHistoryNavigation, issuePage, issueScreen, phoneScreen } from "./routes";

it.each([
  { url: "/", screen: { kind: "inbox" } },
  { url: "/?tab=projects", screen: { kind: "projects" } },
  { url: "/search?q=%E5%9C%A8%E5%BA%AB", screen: { kind: "search", query: "在庫" } },
  { url: "/projects/p1", screen: { kind: "project", id: "p1" } },
  {
    url: "/conversations/c1?tail=1&seq=4",
    screen: { kind: "conversation", id: "c1", thread: null, tail: true },
  },
  {
    url: "/conversations/c1?thread=t1",
    screen: { kind: "conversation", id: "c1", thread: "t1", tail: false },
  },
  { url: "/issues/i1/design", screen: { kind: "issue", id: "i1", tail: false } },
  { url: "/issues/i1?tail=1", screen: { kind: "issue", id: "i1", tail: true } },
  { url: "/projects/p1/import", screen: { kind: "unavailable" } },
])("URL $url をスマホの画面に振り分ける", ({ url, screen }) => {
  expect(phoneScreen(url)).toEqual(screen);
});

function historyWindow(url: string) {
  const entries: { url: string; state: unknown }[] = [{ url, state: null }];
  let index = 0;
  const backs: string[] = [];
  const location = () => new URL(entries[index].url, "http://localhost");
  return {
    backs,
    browser: {
      location: {
        get pathname() {
          return location().pathname;
        },
        get search() {
          return location().search;
        },
      },
      history: {
        get state() {
          return entries[index].state;
        },
        pushState(next: unknown, _title: string, to: string) {
          entries.splice(index + 1);
          entries.push({ url: to, state: next });
          index++;
        },
        replaceState(next: unknown, _title: string, to: string) {
          entries[index] = { url: to, state: next };
        },
        back() {
          backs.push(entries[index].url);
        },
      },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as Parameters<typeof createHistoryNavigation>[0],
  };
}

it.each([
  {
    label: "直接開いたスレッドの会話では、元の会話に置き換える",
    start: "/conversations/c1?thread=t1",
    steps: [],
    expected: { url: "/conversations/c1", backs: [] },
  },
  {
    label: "直接開いた会話では、一覧に置き換える",
    start: "/conversations/c1",
    steps: [],
    expected: { url: "/", backs: [] },
  },
  {
    label: "開いた後に URL を置き換えた画面では、ブラウザの履歴を 1 つ戻る",
    start: "/",
    steps: [{ open: "/projects/p1" }, { replace: "/search?q=a" }],
    expected: { url: "/search?q=a", backs: ["/search?q=a"] },
  },
])("画面の上の「戻る」: $label", ({ start, steps, expected }) => {
  const { browser, backs } = historyWindow(start);
  const navigation = createHistoryNavigation(browser);
  for (const step of steps as ({ open: string } | { replace: string })[])
    if ("open" in step) navigation.open(step.open);
    else navigation.replace(step.replace);

  navigation.back();

  expect({ url: navigation.current(), backs }).toEqual(expected);
});

it.each([
  {
    url: "/projects/p1/issue-new",
    screen: { kind: "issue-new", project: "p1" },
  },
  {
    url: "/conversations/c1/files?q=stock",
    screen: { kind: "files", scope: { collection: "conversations", id: "c1" }, query: "stock" },
  },
  {
    url: "/projects/p1/files",
    screen: { kind: "files", scope: { collection: "projects", id: "p1" }, query: "" },
  },
  {
    url: "/conversations/c1/file?path=src%2Fa.ts&line=12",
    screen: {
      kind: "file",
      scope: { collection: "conversations", id: "c1" },
      path: "src/a.ts",
      line: 12,
    },
  },
  {
    url: "/projects/p1/file?path=README.md",
    screen: {
      kind: "file",
      scope: { collection: "projects", id: "p1" },
      path: "README.md",
      line: null,
    },
  },
])("作る画面と読む画面の URL $url をスマホの画面に振り分ける", ({ url, screen }) => {
  expect(phoneScreen(url)).toEqual(screen);
});

it.each([
  { url: "/issues/i1", page: "state" },
  { url: "/issues/i1/design", page: "design" },
  { url: "/issues/i1/diff", page: "diff" },
  { url: "/issues/i1/conversation", page: "conversation" },
  { url: "/issues/i1/edit", page: "edit" },
  { url: "/issues/i1/terminal", page: "unavailable" },
])("issue の URL $url は、$page の画面を開く", ({ url, page }) => {
  expect(issuePage(url)).toBe(page);
});

it.each([
  { label: "設計レビュー", issue: { state: "design_review" }, screen: "design" },
  {
    label: "merge 前の確認で停止中",
    issue: { state: "stopped", stopReason: "merge_confirm" },
    screen: "diff",
  },
  ...(["usage_limit", "failed", "ci_failed", "dependency_withdrawn"] as const).map((reason) => ({
    label: `${reason} で停止中`,
    issue: { state: "stopped", stopReason: reason },
    screen: "stopped",
  })),
  { label: "下書き", issue: { state: "draft" }, screen: "new" },
  {
    label: "質問で停止中で、担当の会話がある",
    issue: {
      state: "stopped",
      stopReason: "question",
      stoppedFrom: "design",
      conversations: [{ id: "c2", kind: "design", runState: "waiting_answer" }],
    },
    screen: "conversation",
  },
  { label: "実装待ちで、担当の会話が無い", issue: { state: "ready" }, screen: "summary" },
] as const)("issue の状態が「$label」なら、$screen の画面を出す", ({ issue, screen }) => {
  expect(issueScreen(issueView(issue as Partial<IssueView>))).toBe(screen);
});

it("URL を持たない画面を開いた後に読み込み直すと、その画面を出さずに下の画面に戻る", () => {
  const { browser } = historyWindow("/conversations/c1");
  const overlay = { kind: "timeline", target: { kind: "conversation", id: "c1" } } as const;
  const opened = createHistoryNavigation(browser, "first-load");
  opened.openOverlay(overlay);

  const reloaded = createHistoryNavigation(browser, "second-load");

  expect({ opened: opened.overlay(), reloaded: reloaded.overlay() }).toEqual({
    opened: overlay,
    reloaded: null,
  });
});

it("URL を持たない画面を開いたまま読み込み直してから「戻る」を押すと、下の画面の 1 つ前の画面へ戻る", () => {
  const browser = memoryWindow("/");
  const opened = createHistoryNavigation(browser, "first-load");
  opened.open("/projects/p1");
  opened.openOverlay({ kind: "start", project: "p1" });
  const reloaded = createHistoryNavigation(browser, "second-load");
  const stop = reloaded.subscribe(() => {});

  reloaded.back();

  stop();
  expect(reloaded.current()).toBe("/");
});

it("入力欄にフォーカスを置く印を付けて画面を置き換えると、印は 1 度だけ受け取れる", () => {
  const navigation = createHistoryNavigation(memoryWindow("/"), "load");
  navigation.openOverlay({ kind: "start", project: null });

  navigation.replace("/conversations/c1", { focusInput: true });

  expect([navigation.takeInputFocus(), navigation.takeInputFocus()]).toEqual([true, false]);
});

it("入力欄にフォーカスを置く印を受け取る前に履歴で移ると、印は受け取れない", () => {
  const navigation = createHistoryNavigation(memoryWindow("/"), "load");
  const stop = navigation.subscribe(() => {});
  navigation.openOverlay({ kind: "start", project: null });
  navigation.replace("/conversations/c1", { focusInput: true });
  navigation.open("/projects/p1");

  navigation.back();

  stop();
  expect({ url: navigation.current(), focus: navigation.takeInputFocus() }).toEqual({
    url: "/conversations/c1",
    focus: false,
  });
});

const shots = [
  { url: "/api/conversations/c1/images/a", alt: "画像 1 / 2" },
  { url: "/api/conversations/c1/images/b", alt: "画像 2 / 2" },
];

it("画像のビューアを URL を変えずに開き、ブラウザの戻るで閉じると、下の画面の URL のまま留まる", () => {
  const browser = memoryWindow("/conversations/c1");
  const navigation = createHistoryNavigation(browser, "load");
  const stop = navigation.subscribe(() => {});

  navigation.openViewer(shots, 1);
  const opened = { url: navigation.current(), viewer: navigation.viewer() };
  browser.history.back();

  stop();
  expect({ opened, closed: { url: navigation.current(), viewer: navigation.viewer() } }).toEqual({
    opened: { url: "/conversations/c1", viewer: { images: shots, index: 1 } },
    closed: { url: "/conversations/c1", viewer: null },
  });
});

it("閉じた画像のビューアの項目にブラウザの進むで着いても、ビューアを開かずに下の画面を出し、「戻る」はその項目を飛ばす", () => {
  const browser = memoryWindow("/");
  const navigation = createHistoryNavigation(browser, "load");
  const stop = navigation.subscribe(() => {});
  navigation.open("/conversations/c1");
  navigation.openViewer(shots, 0);
  browser.history.back();

  browser.history.go(1);
  const forward = navigation.viewer();
  navigation.back();

  stop();
  expect({ forward, url: navigation.current() }).toEqual({ forward: null, url: "/" });
});

it("画像のビューアの「閉じる」を押すと、戻り終える前にビューアを閉じ、もう一度押しても 1 回だけ戻る", () => {
  const { browser, backs } = historyWindow("/conversations/c1");
  const navigation = createHistoryNavigation(browser, "load");
  navigation.openViewer(shots, 0);

  navigation.closeViewer();
  const closing = navigation.viewer();
  navigation.closeViewer();

  expect({ closing, backs }).toEqual({ closing: null, backs: ["/conversations/c1"] });
});
