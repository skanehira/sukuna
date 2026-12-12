import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { App } from "../App";
import { BufferController } from "../buffer/controller";
import { ItemWindow } from "../items/ItemWindow";
import { createWorkspaceStore, type WorkspaceDisplay } from "../lib/workspaces/store";
import { createMessages } from "./messages";
import { attachScreenMessages, renderMessagesRight, type MessageHistory } from "./MessagesWindow";

afterEach(() => cleanup());

function mount(display?: WorkspaceDisplay, previous?: MessageHistory) {
  let now = new Date(2026, 11, 6, 15, 56, 7).getTime();
  const controller = new BufferController();
  const { messages, stop, history } = attachScreenMessages(
    controller,
    () => now,
    display,
    previous,
  );
  render(
    <App
      controller={controller}
      main={<ItemWindow side="main" lines={[{ kind: "text", text: "本文" }]} onReady={() => {}} />}
      renderRight={(view) => renderMessagesRight(view, messages)}
    />,
  );
  const main = screen.getAllByRole("listbox")[1]!;
  act(() => controller.focus("main"));
  const press = (key: string, extra: Partial<KeyboardEventInit> = {}) =>
    act(() => {
      fireEvent.keyDown(document.activeElement ?? main, { key, ...extra });
    });
  const line = () =>
    screen.queryByRole("alert", { name: "メッセージ" }) ??
    screen.queryByRole("status", { name: "メッセージ" });
  return {
    controller,
    messages,
    history,
    press,
    line,
    stop,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

it("（US-024）空の入力欄で送ると、ステータス行のすぐ上の 1 行にエラーのメッセージが出て、次のキーで消え、その行も無くなる", async () => {
  const f = mount();
  act(() => {
    f.controller.openPrompt({
      label: "指示",
      target: "会話",
      verb: "送る",
      submit: () => true,
      close: () => {},
    });
  });
  await act(async () => {
    await f.controller.submitPrompt(" ");
  });
  const shown = f.line();
  const statusBelow = shown?.nextElementSibling?.getAttribute("role");
  const text = shown?.textContent;
  f.press("a");
  expect({
    role: shown?.getAttribute("role"),
    text,
    statusBelow,
    after: f.line(),
    prompt: f.controller.snapshot().prompt?.label,
  }).toEqual({
    role: "alert",
    text: "! 内容が空です。書いてから送ってください",
    statusBelow: "status",
    after: null,
    prompt: "指示",
  });
});

it("メッセージを出したキーでは消えず、Shift だけの押下とかな漢字変換の途中のキーでも消えない", () => {
  const f = mount();
  f.press("-");
  const afterOwnKey = f.line()?.textContent;
  f.press("Shift");
  f.press("a", { isComposing: true });
  const kept = f.line()?.textContent;
  f.press("j");
  expect({ afterOwnKey, kept, cleared: f.line() }).toEqual({
    afterOwnKey: "これより前の画面はありません",
    kept: "これより前の画面はありません",
    cleared: null,
  });
});

it("ふつうのメッセージは status で ink の字、次のメッセージが出ると置き換わる", () => {
  const f = mount();
  act(() => {
    f.controller.notify("保存できません", "error");
    f.controller.notify("見つかりません: 在庫");
  });
  expect({
    role: f.line()?.getAttribute("role"),
    text: f.line()?.textContent,
  }).toEqual({ role: "status", text: "見つかりません: 在庫" });
});

it("（US-024）:messages を実行すると、このタブで出したメッセージが古い順に右のウィンドウに並ぶ", async () => {
  const f = mount();
  const run = (command: string) =>
    act(async () => {
      await f.controller.command(command);
    });
  await run("messages");
  const empty = within(screen.getByRole("region", { name: "メッセージ" })).getByRole(
    "listbox",
  ).textContent;
  act(() => f.controller.notify("見つかりません: 在庫"));
  f.tick(1000);
  act(() => f.controller.notify("保存できません", "error"));
  const listed = within(screen.getByRole("region", { name: "メッセージ" })).getByRole(
    "listbox",
  ).textContent;
  await run("messages clear");
  expect({
    empty,
    listed,
    cleared: f.messages.snapshot(),
  }).toEqual({
    empty: "メッセージはありません",
    listed: "15:56:07  見つかりません: 在庫15:56:08  ! 保存できません",
    cleared: [],
  });
});

it.each([
  { count: 100, first: "メッセージ 1" },
  { count: 101, first: "メッセージ 2" },
])("メッセージを $count 件出すと、一覧の先頭は「$first」になる", ({ count, first }) => {
  const messages = createMessages(() => 0);
  for (let index = 1; index <= count; index += 1) messages.record(`メッセージ ${index}`, "info");
  const texts = messages.snapshot().map(({ text }) => text);
  expect([texts.length, texts[0]]).toEqual([100, first]);
});

it("表示先を切り替えた後の :messages は現在の画面で出したメッセージだけを並べる", async () => {
  const a = { id: "A", name: "仕事", projectIds: [] };
  let current: ReturnType<typeof mount>;
  const store = createWorkspaceStore({
    storage: { getItem: () => "A", setItem: () => {} },
    api: {
      list: async () => [a, { id: "B", name: "個人", projectIds: [] }],
      create: async () => a,
      contains: async () => false,
      homeTerminal: async () => false,
    },
    display: (next) => {
      if (next) current = mount(next);
      else {
        current.stop();
        cleanup();
      }
    },
  });
  await store.open("/");
  act(() => current.controller.notify("仕事のメッセージ"));
  await store.select("B");
  act(() => current.controller.notify("個人のメッセージ"));
  await act(async () => current.controller.command("messages"));
  expect(
    within(screen.getByRole("region", { name: "メッセージ" })).getByRole("listbox").textContent,
  ).toBe("15:56:07  個人のメッセージ");
});

it("登録後に所属の配信を受けても注意の文は次の操作まで残り、その後は履歴だけに一度残る", async () => {
  const space = { id: "A", name: "仕事", projectIds: ["p"] };
  const note = "リポジトリの最上位のパスで登録しました";
  let current: ReturnType<typeof mount>;
  const store = createWorkspaceStore({
    storage: { getItem: () => "A", setItem: () => {} },
    api: {
      list: async () => [space],
      create: async () => space,
      contains: async () => false,
      homeTerminal: async () => false,
    },
    display: (next) => {
      current?.stop();
      cleanup();
      if (next) current = mount(next);
    },
  });
  await store.open("/");
  await store.save("A", async () => ({ project: "p", note }));
  await store.receive({ topic: "inbox", seq: 1, type: "changed", payload: { project_ids: ["p"] } });
  expect(current!.line()?.textContent).toBe(note);
  current!.press("j");
  await store.refresh();
  expect([current!.line(), current!.messages.snapshot().map(({ text }) => text)]).toEqual([
    null,
    [note],
  ]);
});

it("ほかのプロジェクトが外れても登録の注意と履歴を保ち、登録したプロジェクトが外れたら消す", async () => {
  let space = { id: "A", name: "仕事", projectIds: ["p", "q"] };
  const note = "リポジトリの最上位のパスで登録しました";
  let current: ReturnType<typeof mount>;
  const store = createWorkspaceStore({
    storage: { getItem: () => "A", setItem: () => {} },
    api: {
      list: async () => [space],
      create: async () => space,
      contains: async () => false,
      homeTerminal: async () => false,
    },
    display(next) {
      const previous = next?.sameScreen ? current.history() : undefined;
      current?.stop();
      cleanup();
      if (next) current = mount(next, previous);
    },
  });
  await store.open("/");
  space = { ...space, projectIds: ["p", "q", "new"] };
  await store.save("A", async () => ({ project: "new", note }));
  const history = current!.messages.snapshot();
  space = { ...space, projectIds: ["q", "new"] };
  await store.receive({ topic: "inbox", seq: 1, type: "changed", payload: { project_ids: ["p"] } });
  expect([current!.line()?.textContent, current!.messages.snapshot()]).toEqual([note, history]);
  current!.press("j");
  act(() => {
    current.controller.notify("q の処理に失敗しました", "error");
  });
  space = { ...space, projectIds: ["new"] };
  await store.refresh();
  expect([current!.line(), current!.messages.snapshot()]).toEqual([null, history]);
  space = { ...space, projectIds: [] };
  await store.refresh();
  expect([current!.line(), current!.messages.snapshot()]).toEqual([null, []]);
});

it("別画面への移動中に一覧を読み直しても、残ったプロジェクトの登録メッセージだけを履歴に残す", async () => {
  let space = { id: "A", name: "仕事", projectIds: ["p", "q"] };
  let current: ReturnType<typeof mount> | undefined;
  let history: MessageHistory | undefined;
  const store = createWorkspaceStore({
    storage: { getItem: () => "A", setItem: () => {} },
    api: {
      list: async () => [space],
      create: async () => space,
      contains: async () => true,
      homeTerminal: async () => false,
    },
    display(next, temporary) {
      history = current?.history() ?? history;
      if (!next && !temporary) history = undefined;
      current?.stop();
      cleanup();
      current = next ? mount(next, history) : undefined;
    },
  });
  await store.open("/");
  await store.save("A", async () => ({ project: "p", note: "パスを補正しました" }));
  await store.save("A", async () => ({ project: "q", note: "GitHub を使えません" }));
  current!.press("j");
  const moving = store.navigate("/help", () => {});
  space = { ...space, projectIds: ["q"] };
  await store.reconnect();
  await moving;
  expect([current!.line(), current!.messages.snapshot().map(({ text }) => text)]).toEqual([
    null,
    ["GitHub を使えません"],
  ]);
  await act(async () => current!.controller.command("messages clear"));
  await store.save("A", async () => "q");
  expect(current!.messages.snapshot()).toEqual([]);
});
