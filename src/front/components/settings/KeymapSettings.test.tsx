import { deferred } from "../../deferred.test-support";
import userEvent from "@testing-library/user-event";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { KeymapConfig, KeymapEntry } from "../../../shared/settings/keymap-schema";
import { Layout } from "../../buffer/Layout";
import { BufferController } from "../../buffer/controller";
import { createSettingsStore } from "../../lib/settings-store";
import { loadSettingsScreen } from "../../lib/settings-workspace";
import { parseRoute } from "../../lib/routes";
import { keyInit, press } from "../../items/item-window.test-support";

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
const recorder = () => screen.getByRole("group", { name: /のキーを記録$/ });
const preview = () => screen.getByLabelText("保存前のプレビュー");
const record = (keys: string) => {
  press(recorder(), keys);
  click("記録を終了");
};
const redo = (keys: string) => {
  fireEvent.click(
    within(screen.getByRole("group", { name: "割り当て 1" })).getByRole("button", {
      name: "記録し直す",
    }),
  );
  record(keys);
};
const add = (keys: string) => {
  click("割り当てを追加");
  record(keys);
};
const save = async () =>
  act(async () => {
    click("保存");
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
    redo("<C-z>");
    await save();
  }
  expect(controller.entries().filter(({ keys }) => keys === "<C-z>")).toEqual(
    edits.map(([, , action, context]) => ({ context, keys: "<C-z>", to: { action } })),
  );
  expect(screen.getByText("変更した項目 8 件")).toBeVisible();
});

it("（US-027）通常操作を最初に選び、場面を切り替え、操作名と実際のキーで絞って入力を取り消す", async () => {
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
  for (const value of ["会話を始める", "/ N"]) {
    fireEvent.change(search, { target: { value } });
    expect(screen.getByRole("button", { name: "会話を始めるを編集" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "開く・実行するを編集" })).toBeNull();
  }
  fireEvent.keyDown(search, { key: "Enter" });
  const row = screen.getByRole("button", { name: "会話を始めるを編集" });
  expect(row).toHaveFocus();
  fireEvent.keyDown(row, { key: "i" });
  redo("/N");
  add("<Space>T");
  expect(preview().textContent).toBe("/→NまたはSpace→T");
  fireEvent.keyDown(document.activeElement!, keyInit("<C-[>"));
  expect(screen.getByRole("button", { name: "会話を始めるを編集" }).textContent).toBe(
    "会話を始める/→n編集",
  );
  expect(controller.leader).toBe("/");
  fireEvent.keyDown(document.activeElement!, { key: "-" });
  expect(navigate).toHaveBeenCalledWith("/settings");
});

it("（US-027）プレフィックスの変更はプレビューだけを動かし、組み込みとの競合で n を押すと Space のままになる", async () => {
  const { controller, replace } = await setup();
  click("変更");
  record(",");
  const action = screen.getByRole("button", { name: "会話を始めるを編集" });
  expect(action.textContent).toBe("会話を始める,→n編集");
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
  expect(action.textContent).toBe("会話を始めるSpace→n編集");
});

it("（US-027）プレフィックスが空か複数打なら入力を残し、修飾キー付きの 1 打を承認すると保存する", async () => {
  const { controller, replace } = await setup();
  click("変更");
  click("記録を終了");
  expect(screen.getByRole("alert").textContent).toBe("プレフィックスは 1 打で指定してください");
  record("dd");
  expect(screen.getByRole("alert").textContent).toBe("プレフィックスは 1 打で指定してください");
  expect(recorder().textContent).toBe("記録中d→dEsc で終了ボタンへ");
  click("やり直す");
  record("<C-b>");
  expect(preview().textContent).toBe("Ctrl+b");
  expect(replace.mock.calls).toEqual([]);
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
  record(",");
  await save();
  expect(screen.getByRole("alert").textContent).toBe(
    ", n は「戻る」に使われています。先に個別の割り当てを変更してください",
  );
  expect(preview().textContent).toBe(",");
  expect(controller.leader).toBe("<Space>");
  expect(replace.mock.calls).toEqual([]);
});

it("（US-027）旧設定の Esc と Command を保ち、別の操作を複数キーで呼び、すべて外して解除できる", async () => {
  const old = [
    { context: "normal", keys: "<Esc>", to: { action: "back" } },
    { context: "terminal", keys: "<M-x>", to: { action: "terminal.normal" } },
  ] as const;
  const { controller, replace } = await setup([...old]);
  click("会話を始めるを編集");
  redo("<Space>Q");
  add("<Space>T");
  fireEvent.click(screen.getAllByRole("checkbox", { name: "プレフィックスに連動" })[1]);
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
  fireEvent.click(screen.getAllByRole("button", { name: "解除" })[0]);
  click("解除");
  expect(preview().textContent).toBe("未割り当て");
  await save();
  expect(run()).toEqual([undefined, undefined]);
  click("戻るを編集");
  fireEvent.click(screen.getAllByRole("button", { name: "解除" })[1]);
  await save();
  expect(controller.matchKeys("normal", "main", "<Esc>").exact).toBeUndefined();
});

it("（US-027）配信で検索条件から外れた行にも入力を残し、同時に変更した値の上書きを断る", async () => {
  const { remote, replace } = await setup();
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "Space n" } });
  click("会話を始めるを編集");
  redo("Q");
  await remote({ version: 1, leader: ",", entries: [] });
  expect(preview().textContent).toBe("Q");
  await save();
  expect(replace.mock.calls).toEqual([]);
  expect(screen.getByRole("alert").textContent).toBe(
    "別の端末で変更されました。最新の値でやり直してください",
  );
  expect(search).toHaveFocus();
});

it("配信で番号付きの操作が消えても記録中の行だけを残し、保存で競合を伝えて最新の一覧に戻る", async () => {
  const { remote, replace } = await setup([
    { context: "normal", keys: "<F1>", to: { action: "conversation.diff.1" } },
    { context: "normal", keys: "<F2>", to: { action: "conversation.answer.0" } },
  ]);
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "F1" } });
  click("記録 1 の差分を開くを編集");
  click("割り当てを追加");
  press(recorder(), "Q");
  await remote({ version: 1, entries: [] });

  expect(recorder()).toHaveFocus();
  expect(screen.getByText("変更した項目 0 件")).toBeVisible();
  record("T");
  expect(preview().textContent).toBe("F1またはQ→T");
  await save();

  expect(screen.getByRole("alert").textContent).toBe(
    "別の端末で変更されました。最新の値でやり直してください",
  );
  expect(replace.mock.calls).toEqual([]);
  expect(search).toHaveFocus();
  expect(
    screen.getByText("「通常操作」に一致する操作がありません。検索する文字を変えてください。"),
  ).toBeVisible();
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
  redo("<Space>Q");
  add("<Space>Qx");
  await save();
  expect(screen.getByRole("alert").textContent).toBe("同じ欄でキーが重なっています");
  const cancel = screen.getByRole("button", { name: "キャンセル" });
  act(() => cancel.focus());
  expect(preview().textContent).toBe("Space→QまたはSpace→Q→x");
  const settings = screen.getByRole("button", { name: "設定" });
  act(() => settings.focus());
  expect(settings).toHaveFocus();
  expect(screen.getByRole("button", { name: "会話を始めるを編集" })).toBeEnabled();
  expect(replace.mock.calls).toEqual([]);
});

it("編集中の変換確定は保存せず、保存を連打しても送信は 1 回で、失敗後に同じ入力でやり直せる", async () => {
  const { replace } = await setup();
  click("会話を始めるを編集");
  redo("<Space>N");
  fireEvent.keyDown(document.activeElement!, { key: "Enter", isComposing: true });
  expect(replace).not.toHaveBeenCalled();
  replace.mockRejectedValueOnce(new Error("保存に失敗しました"));
  await act(async () => {
    click("保存");
    click("保存");
  });
  expect(replace).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("alert").textContent).toBe("保存に失敗しました");
  expect(preview().textContent).toBe("Space→N");
  await save();
  expect(screen.getByRole("button", { name: "会話を始めるを編集" }).textContent).toBe(
    "会話を始める変更済みSpace→N編集",
  );
});

it("編集中に他の端末が同じ操作のキーを変えたら、未保存のキーを送らず最新の割り当てに戻す", async () => {
  const { replace, remote } = await setup();
  click("会話を始めるを編集");
  redo("<Space>N");
  await remote({
    version: 1,
    leader: "<Space>",
    entries: [{ context: "normal", keys: "Z", to: { action: "conversation.new" } }],
  });
  await save();
  expect(screen.getByRole("button", { name: "会話を始めるを編集" }).textContent).toBe(
    "会話を始める変更済みSpace→nまたはZ編集",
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
  record("Q");
  await save();
  expect(replace).toHaveBeenCalledTimes(1);
  const cancel = screen.getByRole("button", { name: "キャンセル" });
  expect(cancel).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(cancel);
  fireEvent.keyDown(cancel, { key: "Escape" });
  act(() => screen.getByRole("button", { name: "設定" }).focus());
  await act(async () => fail(new Error("保存失敗")));
  expect(screen.getByRole("alert").textContent).toBe("保存失敗");
  expect(preview().textContent).toBe("Q");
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

it("別の端末の変更で検索結果が減っても編集中の操作名で記録先を識別できる", async () => {
  const { remote } = await setup();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Space" } });
  click("ツリーを開く・閉じるを編集");
  click("記録し直す");
  press(recorder(), "Q");
  await remote({ version: 1, entries: [], leader: "," });
  expect(recorder()).toHaveAccessibleName("ツリーを開く・閉じるのキーを記録");
  expect(recorder()).toHaveFocus();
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
  expect(preview().textContent).toBe("-またはShift+1またはCtrl+SpaceまたはCtrl+Tab");
  fireEvent.click(screen.getAllByRole("button", { name: "解除" })[1]);
  await save();
  expect(replace.mock.calls[0][0]).toEqual([...entries, { ...old, to: null }]);
  click("戻るを編集");
  expect(preview().textContent).toBe("-またはCtrl+SpaceまたはCtrl+Tab");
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

it("ハイフンが欠けた旧形式の行だけを unmap と tunmap で外し、新しい Ctrl+- は残す", async () => {
  const normal = { context: "normal", keys: "x<C-A->b", to: { action: "back" } } as const;
  const terminal = {
    context: "terminal",
    keys: "<C->",
    to: { action: "terminal.normal" },
  } as const;
  const entries = [
    normal,
    terminal,
    { ...normal, keys: "x<C-A-->b" },
    { ...terminal, keys: "<C-->" },
  ];
  const { controller, replace } = await setup(entries);
  await act(async () => {
    await controller.command(":unmap x<C-A->b");
    await controller.command(":tunmap <C->");
  });
  expect(replace.mock.calls.at(-1)?.[0]).toEqual([
    ...entries,
    { ...normal, to: null },
    { ...terminal, to: null },
  ]);
});

it("（US-027）記録中は Enter、Tab、操作キーを順に取り込み、反復や変換中のキー、記録を離れた後の入力を除く", async () => {
  const { controller, replace, navigate } = await setup();
  click("会話を始めるを編集");
  click("記録し直す");
  const target = recorder();
  expect(target).toHaveFocus();
  for (const ignored of [
    { key: "Meta" },
    { key: "Enter", isComposing: true },
    { key: "a", repeat: true },
    { key: "k", keyCode: 229 },
  ])
    fireEvent.keyDown(target, ignored);
  press(target, "<Space>m-:<CR><Tab>");
  expect(target.textContent).toBe("記録中Space→m→-→:→Enter→TabEsc で終了ボタンへ");
  fireEvent.keyDown(target, { key: "Escape" });
  const end = screen.getByRole("button", { name: "記録を終了" });
  expect(end).toHaveFocus();
  fireEvent.keyDown(target, { key: "q" });
  fireEvent.click(end);
  press(document.activeElement as HTMLElement, "jk");
  expect(preview().textContent).toBe("Space→m→-→:→Enter→Tab");
  expect(controller.snapshot().treeOpen).toBe(true);
  expect(controller.snapshot().command).toBeNull();
  expect(navigate.mock.calls).toEqual([]);
  expect(replace.mock.calls).toEqual([]);
});

it("（US-027）Space で始まる組ごとに連動と固定を選び、記録し直しても選択どおりに保存する", async () => {
  const { controller, replace } = await setup();
  click("会話を始めるを編集");
  redo("<Space>Q");
  const linked = screen.getByRole("checkbox", { name: "プレフィックスに連動" });
  expect(linked).toBeChecked();
  fireEvent.click(linked);
  redo("<Space>T");
  expect(screen.getByRole("checkbox", { name: "プレフィックスに連動" })).not.toBeChecked();
  add("<Space>N");
  await save();
  expect(replace.mock.calls[0][0]).toEqual([
    { context: "normal", keys: "<Leader>n", to: null },
    { context: "normal", keys: "<Space>T", to: { action: "conversation.new" } },
    { context: "normal", keys: "<Leader>N", to: { action: "conversation.new" } },
  ]);
  click("変更");
  record("Q");
  await save();
  expect(controller.leader).toBe("Q");
  expect(screen.getByRole("button", { name: "会話を始めるを編集" }).textContent).toBe(
    "会話を始める変更済みSpace→TまたはQ→N編集",
  );
});

it("空の記録では元の割り当てが消えず、画像表示の Esc はキャンセルと区別して追加できる", async () => {
  const { replace } = await setup();
  tab("画像表示");
  click("画像のモーダルを閉じるを編集");
  fireEvent.click(screen.getAllByRole("button", { name: "記録し直す" })[0]);
  click("記録を終了");
  expect(screen.getByRole("alert").textContent).toBe("キーを押してください");
  expect(preview().textContent).toBe("Escまたはq");
  click("Esc を追加");
  click("記録を終了");
  expect(preview().textContent).toBe("Escまたはq");
  click("キャンセル");
  expect(replace.mock.calls).toEqual([]);
});

it("旧形式の Ctrl+- と現行の Ctrl+- が並ぶとき、画面で一組だけを外せる", async () => {
  const old = { context: "normal", keys: "<C->", to: { action: "back" } } as const;
  const entries = [old, { ...old, keys: "<C-->" }];
  const { replace } = await setup(entries);
  click("戻るを編集");
  expect(preview().textContent).toBe("-またはCtrl+-（旧形式）またはCtrl+-");
  fireEvent.click(screen.getAllByRole("button", { name: "解除" })[1]);
  await save();
  expect(replace.mock.calls[0][0]).toEqual([...entries, { ...old, to: null }]);
});

it("プレフィックスに使えない Ctrl+w を押したら、実際のキーを知らせて記録し直せる", async () => {
  const { replace } = await setup();
  click("変更");
  record("<C-w>");
  expect(screen.getByRole("alert").textContent).toBe("この場面では使えないキーです: Ctrl+w");
  click("やり直す");
  record("Q");
  expect(preview().textContent).toBe("Q");
  expect(replace.mock.calls).toEqual([]);
});

it("入力欄の送信に複数打を記録すると実際のキーで制限を示し、やり直すまで保存しない", async () => {
  const { replace } = await setup();
  tab("入力欄");
  click("送るを編集");
  redo("<Tab><CR>");
  await save();
  expect(screen.getByRole("alert").textContent).toBe("この場面では使えないキーです: Tab Enter");
  expect(preview().textContent).toBe("Tab→Enter");
  expect(replace.mock.calls).toEqual([]);
});

it("範囲選択で記録した Ctrl+b に続くキーは、先頭だけを共通プレフィックスにできる", async () => {
  const { replace } = await setup([], "<C-b>");
  tab("範囲選択");
  click("コマンドを編集");
  redo("<C-b>Q");
  const check = screen.getByRole("checkbox", { name: "プレフィックスに連動" });
  expect(check).not.toBeChecked();
  fireEvent.click(check);
  expect(preview().textContent).toBe("Ctrl+b→Q");
  await save();
  expect(replace.mock.calls[0][0]).toEqual([
    { context: "visual", keys: ":", to: null },
    { context: "visual", keys: "<Leader>Q", to: { action: "cmdline" } },
  ]);
});

it("編集中のプレビューと連動の文字を押しても記録が残り、確認文から承認できる", async () => {
  const { replace } = await setup();
  const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  onTestFinished(() => {
    focused.mockRestore();
  });
  const user = userEvent.setup();
  click("会話を始めるを編集");
  redo("<Space>m");
  await user.click(screen.getByText("保存前のプレビュー"));
  await user.click(screen.getByText("プレフィックスに連動"));
  expect(screen.getByRole("checkbox")).not.toBeChecked();
  await save();
  await user.click(
    screen.getByText(
      "Space m は「ツリーを開く・閉じる」に使われています。新しい割り当てを使いますか?",
    ),
  );
  await act(async () => {
    click("はい (y)");
  });
  expect(replace.mock.calls[0][0].at(-1)).toEqual({
    context: "normal",
    keys: "<Space>m",
    to: { action: "conversation.new" },
  });
});

it.each([
  { name: "操作の行", start: "会話を始めるを編集", label: "会話を始める" },
  { name: "プレフィックス", start: "変更", label: "共通のプレフィックス" },
])(
  "$name の上段でキーや名前を押しても記録を残し、欄外を押すと中止する",
  async ({ start, label }) => {
    const { replace } = await setup();
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    onTestFinished(() => {
      focused.mockRestore();
    });
    const user = userEvent.setup();
    click(start);
    if (start !== "変更") click("記録し直す");
    record("Q");

    await user.click(within(preview()).getByText("Q"));
    expect(preview().textContent).toBe("Q");
    await user.click(screen.getByText(label));
    expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
    await user.click(screen.getByText("実際に押すキー"));
    expect(screen.getByRole("button", { name: start })).toBeEnabled();
    expect(replace.mock.calls).toEqual([]);
  },
);

it("別の端末の変更で選択行が消えたら先頭の一致行へ移り、0件になれば検索欄へ戻る", async () => {
  const { remote } = await setup();
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "Space" } });
  fireEvent.keyDown(search, { key: "Enter" });
  const first = screen.getByRole("button", { name: "会話を始めるを編集" });
  expect(first).toHaveFocus();
  await remote({ version: 1, entries: [{ context: "normal", keys: "<Leader>n", to: null }] });
  expect(screen.getByRole("button", { name: "ツリーを開く・閉じるを編集" })).toHaveFocus();
  await remote({ version: 1, leader: ",", entries: [] });
  expect(search).toHaveFocus();
});

it("別の端末で既定に戻すと初期化ボタンから先頭へ戻り、欄外にいるときは移動しない", async () => {
  const { remote } = await setup([], ",");
  const reset = screen.getByRole("button", { name: "すべて既定に戻す" });
  act(() => reset.focus());
  await remote({ version: 1, entries: [] });
  expect(screen.getByRole("button", { name: "開く・実行するを編集" })).toHaveFocus();
  const back = screen.getByRole("button", { name: "設定" });
  await remote({ version: 1, leader: ",", entries: [] });
  act(() => {
    reset.focus();
    back.focus();
  });
  await remote({ version: 1, entries: [] });
  expect(back).toHaveFocus();
});

it("プロジェクト設定を離れても対象ごとにコマンドの割り当てを数え、選んだ一つを解除できる", async () => {
  const entries = [
    "settings.project-flow.toggle:p1",
    "settings.project.remove:p1",
    "settings.project.github-import:p1",
    "settings.project.remove:p2",
    "settings.project.unknown:p1",
    "settings.project.remove:",
  ].map((action, index) => ({
    context: "normal" as const,
    keys: `<F${index + 1}>`,
    to: { action },
  }));
  const { controller } = await setup(entries);
  expect(screen.getByText("変更した項目 4 件")).toBeVisible();
  click("プロジェクトの登録を解除する（p1）を編集");
  click("解除");
  await save();
  expect(screen.getByText("変更した項目 3 件")).toBeVisible();
  expect(
    controller
      .entries()
      .filter(({ context, keys }) => context === "normal" && keys.startsWith("<F")),
  ).toEqual([entries[0], entries[2], entries[3]]);
});

it("キー一覧では選んだ場所で最後まで押せる割り当てだけを候補に出す", async () => {
  const { controller } = await setup(
    [
      "-",
      "/",
      "h",
      "l",
      "<Left>",
      "<Right>",
      "j",
      "k",
      "<Down>",
      "<Up>",
      "<CR>",
      "<Tab>",
      "<S-Tab>",
      "<Space>",
      "i",
      "a",
      "Zh",
      "W",
    ].map((key) => ({
      context: "normal",
      keys: "<Leader>" + key,
      to: { action: "back" },
    })),
    ",",
  );
  const candidates = () => screen.getByLabelText("続けて押せるキー").textContent;
  fireEvent.keyDown(document.activeElement!, { key: "," });
  expect(candidates()).toBe(",m ツリーを開く・閉じるW 戻る");
  fireEvent.keyDown(document.activeElement!, { key: "h" });
  expect(screen.getByRole("tab", { name: "ターミナル入力", selected: true })).toBeVisible();
  const tab = screen.getByRole("tab", { name: "通常操作" });
  act(() => tab.focus());
  press(tab, ",");
  expect(candidates()).toBe(",m ツリーを開く・閉じるi 戻るa 戻るW 戻る");
  press(tab, "m");
  expect(controller.snapshot().treeOpen).toBe(false);
});

it("キー一覧でプレフィックスの直後の PageDown を消費し、次の単打は続きにしない", async () => {
  const { controller } = await setup([], ",");
  const input = document.activeElement!;
  fireEvent.keyDown(input, { key: "," });
  expect(fireEvent.keyDown(input, { key: "PageDown" })).toBe(false);
  fireEvent.keyDown(input, { key: "m" });
  expect(controller.snapshot().treeOpen).toBe(true);
  fireEvent.keyDown(input, { key: "," });
  fireEvent.keyDown(input, { key: "Shift" });
  fireEvent.keyDown(input, { key: "m" });
  expect(controller.snapshot().treeOpen).toBe(false);
});

async function pendingMap(controller: BufferController) {
  const read = deferred<KeymapConfig>();
  const port = controller.options.keymap!;
  if (!port.replace || !port.loadLatest) throw new Error("設定がありません");
  const loading = vi.spyOn(port, "loadLatest").mockReturnValueOnce(read.promise);
  let result: Promise<void>;
  await act(async () => {
    result = controller.command("map j back");
  });
  expect(loading).toHaveBeenCalledOnce();
  return () =>
    act(async () => {
      read.resolve({ version: 1, leader: "<Space>", entries: [] });
      await result;
    });
}

it("コマンドの確認待ちに記録を開始したら遅れて届いた確認で y を奪わない", async () => {
  const { controller, replace } = await setup();
  const finish = await pendingMap(controller);
  await userEvent.click(screen.getByRole("button", { name: "変更" }));
  await finish();
  await userEvent.keyboard("y");
  expect(recorder().textContent).toBe("記録中yEsc で終了ボタンへ");
  expect(replace).not.toHaveBeenCalled();
});

it("コマンドの確認が表示されている間はクリックで編集を始めず、同じ一覧に再フォーカスしても y で保存できる", async () => {
  const { controller, replace } = await setup();
  await act(() => controller.command("map j back"));
  await userEvent.click(screen.getByRole("button", { name: "変更" }));
  expect(screen.getByRole("button", { name: "変更" })).toBeEnabled();
  act(() => controller.focus("main"));
  expect(screen.getByLabelText("操作の確認")).toBeVisible();
  await userEvent.keyboard("y");
  expect(replace).toHaveBeenCalledOnce();
});

it("コマンドの確認を表示してからフォーカスが検索欄に移ると、y は検索語になる", async () => {
  const { controller, replace } = await setup();
  await act(() => controller.command("map j back"));
  const search = screen.getByRole("searchbox");
  act(() => search.focus());
  await userEvent.keyboard("y");
  expect(search).toHaveValue("y");
  expect(screen.queryByLabelText("操作の確認")).toBeNull();
  expect(replace).not.toHaveBeenCalled();
});

it("確認を承認した後の再取得中に別のコマンドを始めると、未送信の変更を捨てる", async () => {
  const { controller, replace } = await setup();
  await act(() => controller.command("map j back"));
  const read = deferred<KeymapConfig>();
  const port = controller.options.keymap!;
  if (!port.replace || !port.loadLatest) throw new Error("設定がありません");
  const loading = vi.spyOn(port, "loadLatest").mockReturnValueOnce(read.promise);
  await userEvent.keyboard("y");
  expect(loading).toHaveBeenCalledOnce();
  act(() => controller.openCommand());
  await act(async () => read.resolve({ version: 1, leader: "<Space>", entries: [] }));
  await userEvent.keyboard("y");
  expect(screen.getByRole("textbox", { name: "コマンド" })).toHaveValue("y");
  expect(replace).not.toHaveBeenCalled();
});

it("キー変更の読み直し中に検索を始めて閉じても、元の一覧に古い確認は戻らない", async () => {
  const { controller, replace } = await setup();
  const finish = await pendingMap(controller);
  act(() => {
    controller.openItemSearch("main", 1);
    controller.closeCommand();
  });
  await finish();
  await userEvent.keyboard("y");
  expect(replace).not.toHaveBeenCalled();
  await act(() => controller.command("map j back"));
  await userEvent.keyboard("y");
  expect(replace).toHaveBeenCalledOnce();
});

it("別の確認を取り消した後にキー変更の読み直しが終わっても古い確認は開かない", async () => {
  const { controller, replace } = await setup();
  const finish = await pendingMap(controller);
  const submit = vi.fn();
  act(() => {
    controller.confirm("送りますか?", controller.context(), submit);
  });
  expect(screen.getByLabelText("操作の確認").textContent).toBe("送りますか? (y / n)");
  await userEvent.keyboard("n");
  await finish();
  expect(screen.queryByLabelText("操作の確認")).toBeNull();
  await userEvent.keyboard("y");
  expect(submit.mock.calls).toEqual([]);
  expect(replace.mock.calls).toEqual([]);
});

it("初期化の承認後に別の確認が開いたら、読み直しで更新を見つけても初期化の再確認を出さない", async () => {
  const { controller, replace } = await setup([], ",");
  const port = controller.options.keymap!;
  if (!port.replace || !port.loadLatest) throw new Error("設定がありません");
  const read = deferred<KeymapConfig>();
  const load = vi.spyOn(port, "loadLatest").mockReturnValueOnce(read.promise);
  act(() => controller.confirmKeymapReset(controller.context()));
  await userEvent.keyboard("y");
  expect(load).toHaveBeenCalledOnce();
  const send = vi.fn();
  act(() => {
    controller.confirm("送りますか?", controller.context(), send);
  });
  await act(async () => read.resolve({ version: 1, entries: [], leader: "<F6>" }));
  await userEvent.keyboard("y");
  expect(send).toHaveBeenCalledOnce();
  expect(replace.mock.calls).toEqual([]);
});
