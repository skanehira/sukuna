import { expect, it } from "vite-plus/test";
import { createHistoryNavigation, phoneScreen } from "./routes";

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
