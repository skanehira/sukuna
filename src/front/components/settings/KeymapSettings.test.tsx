import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { KeymapConfig, KeymapEntry } from "../../../shared/settings/keymap-schema";
import { Layout } from "../../buffer/Layout";
import { BufferController } from "../../buffer/controller";
import { createSettingsStore } from "../../lib/settings-store";
import { loadSettingsScreen } from "../../lib/settings-workspace";
import { parseRoute } from "../../lib/routes";
import { keyInit } from "../../items/item-window.test-support";

afterEach(cleanup);

async function setup(entries: KeymapEntry[] = [], leader = "<Space>") {
  let keymap: KeymapConfig = { version: 1, leader, entries };
  const replace = vi.fn(async (entries: KeymapEntry[], _revision?: string, leader?: string) => {
    keymap = { version: 1, entries, leader };
    return keymap;
  });
  const store = createSettingsStore({
    load: async () => ({
      keymap,
      keymapRevision: JSON.stringify(keymap),
      backup: { schedule: "03:00", items: [], lastAt: null, lastError: null },
      flowPaused: false,
      runningAiCount: 0,
      lastRestore: null,
      push: { vapidPublicKey: null },
      harness: { repository: null, status: "none", current: null, error: null },
    }),
    replace,
    saveHarness: async () => {},
    refreshHarness: async () => {
      throw new Error("キーの割り当てからハーネスを更新できません");
    },
  });
  const url = "/settings?section=keymap";
  const navigate = vi.fn();
  const controller = new BufferController({ url, navigate, keymap: store.keymap });
  controller.actions.declareHelp([
    { name: "conversation.new", where: "どこでも", label: "会話を始める", group: "開く・戻る" },
  ]);
  const page = await loadSettingsScreen(parseRoute(url), controller, store, String);
  if (page?.kind !== "ready") throw new Error("設定を取得できません");
  await act(async () => {
    render(<Layout controller={controller} main={page.content} />);
  });
  return {
    controller,
    replace,
    navigate,
    async remote(this: void, next: KeymapConfig) {
      keymap = next;
      await act(async () => {
        await store.refresh();
      });
    },
  };
}

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const tab = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));
const input = () => screen.getByRole("textbox");
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const save = async () =>
  act(async () => {
    fireEvent.keyDown(input(), { key: "Enter" });
  });

it("（US-027）場面を切り替え各欄を個別に保存しても、他の場面の変更が残る", async () => {
  const { controller } = await setup();
  const edits = [
    ["通常操作", "会話を始める", "conversation.new", "normal"],
    ["範囲選択", "コマンド", "cmdline", "visual"],
    ["入力欄", "送る", "prompt.submit", "prompt"],
    ["添付画像", "選んだ画像を外す", "prompt.image.delete", "prompt-images"],
    ["補完", "選んでいる候補を入れる", "prompt.completion.accept", "prompt-completion"],
    ["日本語入力", "変換を始める。変換中は次の候補を選ぶ", "prompt.ime.convert", "prompt-ime"],
    ["画像表示", "次の画像か図を出す", "image.next", "image-modal"],
    ["ターミナル入力", "Normal モードへ戻る", "terminal.normal", "terminal"],
  ];
  for (const [scene, label] of edits) {
    tab(scene);
    click(`${label}を編集`);
    type("<C-z>");
    await save();
  }
  expect(controller.entries().filter(({ keys }) => keys === "<C-z>")).toEqual(
    edits.map(([, , action, context]) => ({ context, keys: "<C-z>", to: { action } })),
  );
  expect(screen.getByText("変更した項目 8 件")).toBeVisible();
});

it("（US-027）通常操作を最初に選び、場面を切り替え、操作名、実際のキー、Vim 記法で絞って入力を取り消す", async () => {
  const { navigate, controller } = await setup([], "/");
  expect(screen.getByRole("heading", { name: /キーの割り当て/ }).textContent).toBe(
    "‹ 設定/キーの割り当てh / l　場面の切り替え　　j / k　移動　　Enter　編集",
  );
  const first = screen.getByRole("button", { name: "開く・実行するを編集" });
  expect(first).toHaveFocus();
  fireEvent.keyDown(first, { key: "l" });
  expect(screen.getByRole("tab", { name: "範囲選択", selected: true })).toBeVisible();
  fireEvent.keyDown(document.activeElement!, { key: "h" });
  fireEvent.keyDown(document.activeElement!, { key: "/" });
  const search = screen.getByRole("searchbox");
  expect(search).toHaveFocus();
  for (const value of ["会話を始める", "/ N", "<leader>n"]) {
    fireEvent.change(search, { target: { value } });
    expect(screen.getByRole("button", { name: "会話を始めるを編集" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "開く・実行するを編集" })).toBeNull();
  }
  fireEvent.keyDown(search, { key: "Enter" });
  const row = screen.getByRole("button", { name: "会話を始めるを編集" });
  expect(row).toHaveFocus();
  fireEvent.keyDown(row, { key: "i" });
  type("<Leader>N <Space>T");
  expect(screen.getByText("保存前のプレビュー").parentElement?.textContent).toBe(
    "会話を始める/→NまたはSpace→T保存前のプレビュー編集中",
  );
  fireEvent.keyDown(input(), keyInit("<C-[>"));
  expect(screen.getByRole("button", { name: "会話を始めるを編集" }).textContent).toBe(
    "会話を始める/→n<Leader>n編集",
  );
  expect(controller.leader).toBe("/");
  fireEvent.keyDown(document.activeElement!, { key: "-" });
  expect(navigate).toHaveBeenCalledWith("/settings");
});

it("（US-027）プレフィックスの変更はプレビューだけを動かし、組み込みとの競合で n を押すと Space のままになる", async () => {
  const { controller, replace } = await setup();
  click("変更");
  type(",");
  const action = screen.getByRole("button", { name: "会話を始めるを編集" });
  expect(action.textContent).toBe("会話を始める,→n<Leader>n編集");
  expect(controller.leader).toBe("<Space>");
  await save();
  const confirmation = screen.getByRole("alertdialog");
  expect(confirmation.textContent).toBe(
    "「,」は Vim の逆方向の繰り返しに使われています。プレフィックスにしますか?はい (y)いいえ (n)",
  );
  fireEvent.keyDown(confirmation, { key: "n" });
  expect(controller.entries().filter(({ keys }) => keys === "<Space>n")).toEqual([
    { context: "normal", keys: "<Space>n", to: { action: "conversation.new" } },
  ]);
  expect(replace.mock.calls).toEqual([]);
  expect(action.textContent).toBe("会話を始めるSpace→n<Leader>n編集");
});

it("（US-027）プレフィックスが空か複数打なら入力を残し、修飾キー付きの 1 打を承認すると保存する", async () => {
  const { controller, replace } = await setup();
  click("変更");
  for (const value of ["", "dd"]) {
    type(value);
    await save();
    expect(screen.getByRole("alert").textContent).toBe("プレフィックスは 1 打で指定してください");
    expect(input()).toHaveValue(value);
  }
  type("<C-b>");
  await save();
  await act(async () => {
    click("はい (y)");
  });
  expect(controller.leader).toBe("<C-b>");
  expect(replace).toHaveBeenCalledTimes(1);
});

it("（US-027）固定したキーと重なるとキーと操作を示してプレフィックスの編集を続ける", async () => {
  const { controller, replace } = await setup([
    { context: "normal", keys: ",n", to: { action: "back" } },
  ]);
  click("変更");
  type(",");
  await save();
  expect(screen.getByRole("alert").textContent).toBe(
    ", n は「戻る」に使われています。先に個別の割り当てを変更してください",
  );
  expect(input()).toHaveValue(",");
  expect(controller.leader).toBe("<Space>");
  expect(replace.mock.calls).toEqual([]);
});

it("（US-027）旧設定の Esc と Command を保ち、別の操作を複数キーで呼び、空欄で解除できる", async () => {
  const old = [
    { context: "normal", keys: "<Esc>", to: { action: "back" } },
    { context: "terminal", keys: "<M-x>", to: { action: "terminal.normal" } },
  ] as const;
  const { controller, replace } = await setup([...old]);
  click("会話を始めるを編集");
  type("<Leader>Q  <Space>T");
  await save();
  expect(replace.mock.calls[0][0].slice(0, 2)).toEqual(old);
  const call = vi.fn();
  await act(async () => {
    controller.actions.register({
      name: "conversation.new",
      label: "会話を始める",
      where: "共通",
      group: "会話",
      run: call,
    });
  });
  const run = () =>
    ["<Space>Q", "<Space>T"].map((keys) => controller.matchKeys("normal", "main", keys).exact?.to);
  expect(run()).toEqual([{ action: "conversation.new" }, { action: "conversation.new" }]);
  click("会話を始めるを編集");
  type("");
  await save();
  expect(run()).toEqual([undefined, undefined]);
  click("戻るを編集");
  type("-");
  await save();
  expect(controller.matchKeys("normal", "main", "<Esc>").exact).toBeUndefined();
});

it("（US-027）配信で検索条件から外れた行にも入力を残し、同時に変更した値の上書きを断る", async () => {
  const { remote, replace } = await setup();
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "Space n" } });
  click("会話を始めるを編集");
  type("Q");
  await remote({ version: 1, leader: ",", entries: [] });
  expect(input()).toHaveValue("Q");
  await save();
  expect(replace.mock.calls).toEqual([]);
  expect(screen.getByRole("alert").textContent).toBe(
    "別の端末で変更されました。最新の値でやり直してください",
  );
  expect(search).toHaveFocus();
});

it("（US-027）コマンドで追加したキーも含め、全体の初期化前に変更があれば確認を取り直す", async () => {
  const { controller, remote, replace } = await setup([], ",");
  await act(async () => {
    await controller.command(":map <Leader>T back");
  });
  click("すべて既定に戻す");
  await remote({
    version: 1,
    leader: ",",
    entries: [{ keys: "Q", context: "normal", to: { action: "open" } }],
  });
  await act(async () => {
    click("はい (y)");
  });
  expect(replace).toHaveBeenCalledTimes(1);
  await act(async () => {
    fireEvent.keyDown(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "はい (y)" }),
      { key: "y" },
    );
  });
  expect(replace.mock.calls.at(-1)?.[0]).toEqual([]);
  expect(controller.leader).toBe("<Space>");
  expect(screen.getByRole("button", { name: "すべて既定に戻す" })).toBeDisabled();
});

it("検索で一致しなければ Enter で欄に留まり、Esc で検索を空にして先頭の操作へ戻る", async () => {
  await setup();
  const search = screen.getByRole("searchbox");
  fireEvent.keyDown(document.activeElement!, { key: "/" });
  fireEvent.change(search, { target: { value: "見つからない" } });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(search).toHaveFocus();
  expect(
    screen.getByText("「通常操作」に一致する操作がありません。検索する文字を変えてください。"),
  ).toBeVisible();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.getByRole("button", { name: "開く・実行するを編集" })).toHaveFocus();
});

it("編集中に押したキーが同じ欄で重なれば保存せず、欄の外に移ると編集を捨てる", async () => {
  const { replace } = await setup();
  click("会話を始めるを編集");
  type("<Leader>Q <Space>Qx");
  await save();
  expect(screen.getByRole("alert").textContent).toBe("同じ欄でキーが重なっています");
  const cancel = screen.getByRole("button", { name: "キャンセル" });
  act(() => cancel.focus());
  expect(input()).toHaveValue("<Leader>Q <Space>Qx");
  const settings = screen.getByRole("button", { name: "設定" });
  act(() => settings.focus());
  expect(settings).toHaveFocus();
  expect(screen.getByRole("button", { name: "会話を始めるを編集" })).toBeEnabled();
  expect(replace.mock.calls).toEqual([]);
});

it("編集中の変換確定は保存せず、Enter を連打しても送信は 1 回で、失敗後に同じ入力でやり直せる", async () => {
  const { replace } = await setup();
  click("会話を始めるを編集");
  type("<Leader>N");
  fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
  expect(replace).not.toHaveBeenCalled();
  replace.mockRejectedValueOnce(new Error("保存に失敗しました"));
  await act(async () => {
    fireEvent.keyDown(input(), { key: "Enter" });
    fireEvent.keyDown(input(), { key: "Enter" });
  });
  expect(replace).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("alert").textContent).toBe("保存に失敗しました");
  expect(input()).toHaveValue("<Leader>N");
  await save();
  expect(screen.getByRole("button", { name: "会話を始めるを編集" }).textContent).toBe(
    "会話を始める変更済みSpace→N<Leader>N編集",
  );
});

it("編集中に他の端末が同じ操作のキーを変えたら、未保存のキーを送らず最新の割り当てに戻す", async () => {
  const { replace, remote } = await setup();
  click("会話を始めるを編集");
  type("<Leader>N");
  await remote({
    version: 1,
    leader: "<Space>",
    entries: [{ context: "normal", keys: "Z", to: { action: "conversation.new" } }],
  });
  await save();
  expect(screen.getByRole("button", { name: "会話を始めるを編集" }).textContent).toBe(
    "会話を始める変更済みSpace→nまたはZ<Leader>n Z編集",
  );
  expect(replace.mock.calls).toEqual([]);
});

it("送信した値は Esc や欄外のフォーカスで取り消せず、失敗時に入力と理由が残る", async () => {
  const { replace } = await setup();
  let fail!: (error: Error) => void;
  replace.mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      fail = reject;
    }),
  );
  click("変更");
  type("Q");
  await save();
  expect(replace).toHaveBeenCalledTimes(1);
  const cancel = screen.getByRole("button", { name: "キャンセル" });
  expect(cancel).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(cancel);
  fireEvent.keyDown(input(), { key: "Escape" });
  act(() => screen.getByRole("button", { name: "設定" }).focus());
  await act(async () => fail(new Error("保存失敗")));
  expect(screen.getByRole("alert").textContent).toBe("保存失敗");
  expect(input()).toHaveValue("Q");
});

it("初期化を送信してから n を押しても応答を待って失敗を伝える", async () => {
  const { replace } = await setup([], ",");
  let fail!: (error: Error) => void;
  replace.mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      fail = reject;
    }),
  );
  click("すべて既定に戻す");
  await act(async () => {
    click("はい (y)");
  });
  const decline = screen.getByRole("button", { name: "いいえ (n)" });
  expect(decline).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(decline);
  fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "n" });
  await act(async () => fail(new Error("初期化失敗")));
  expect(screen.getByRole("alert").textContent).toBe("初期化失敗");
});

it("別の端末の変更で検索結果が減っても編集中の操作名で入力欄を識別できる", async () => {
  const { remote } = await setup();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Space" } });
  click("ツリーを開く・閉じるを編集");
  type("Q");
  await remote({ version: 1, entries: [], leader: "," });
  expect(input()).toHaveAccessibleName("ツリーを開く・閉じるの設定値");
});

it("一覧がキーを受け取ったら編集中の列と回数を消し、別の行で以前の続きを実行しない", async () => {
  const { controller } = await setup([], ",");
  const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
  press("2");
  press(",");
  expect(screen.getByLabelText("続けて押せるキー")).toBeVisible();
  press("j");
  press("m");
  expect(controller.snapshot().treeOpen).toBe(true);
  expect(controller.snapshot().number).toBe("");
  press(",");
  click("変更");
  expect(screen.queryByLabelText("続けて押せるキー")).toBeNull();
});

it("旧記法を含む欄で一部だけを外しても、修飾キー内の空白や別の場面の割り当ては残る", async () => {
  const old = { context: "normal", keys: "<S-1>", to: { action: "back" } } as const;
  const entries = [
    old,
    { ...old, keys: "<C- >" },
    { ...old, keys: "<C-\t>" },
    { context: "terminal", keys: old.keys, to: { action: "terminal.normal" } },
  ] satisfies KeymapEntry[];
  const { replace } = await setup(entries);
  expect(screen.getByText("変更した項目 2 件")).toBeVisible();
  click("戻るを編集");
  expect(input()).toHaveValue("- <S-1> <C- > <C-\t>");
  type("- <C- > <C-\t>");
  await save();
  expect(replace.mock.calls[0][0]).toEqual([...entries, { ...old, to: null }]);
  click("戻るを編集");
  expect(input()).toHaveValue("- <C- > <C-\t>");
  type("- <C- > <C-\t> <S-1>");
  await save();
  expect(screen.getByRole("alert").textContent).toBe("キーの書き方が読めません: <S-1>");
});

it("旧記法は unmap と tunmap で元の指定だけを解除できる", async () => {
  const normal = { context: "normal", keys: "<S-.>", to: { action: "back" } } as const;
  const terminal = {
    context: "terminal",
    keys: "<C-<>",
    to: { action: "terminal.normal" },
  } as const;
  const { controller, replace } = await setup([normal, terminal]);
  await act(async () => {
    await controller.command(":unmap <S-.>");
    await controller.command(":tunmap <C-<>");
  });
  expect(replace.mock.calls.at(-1)?.[0]).toEqual([
    normal,
    terminal,
    { ...normal, to: null },
    { ...terminal, to: null },
  ]);
  expect(screen.getByText("変更した項目 0 件")).toBeVisible();
});
