import { act, render, screen, waitFor, within } from "@testing-library/react";
import { itemRows, itemTexts, itemWindow } from "../items/item-window.test-support";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { KeymapConfig } from "../../shared/settings/keymap-schema";
import { Layout } from "../buffer/Layout";
import { BufferController } from "../buffer/controller";
import { helpLines } from "../buffer/help-lines";
import { registerSettingsCommands } from "../lib/settings-workspace";
import { HelpPage } from "./help";

const defaultConfig: KeymapConfig = { version: 1, entries: [] };

function mountHelp(beforeSave?: () => Promise<void>) {
  let config = defaultConfig;
  let changed = () => {};
  const put = vi.fn(async (entries: KeymapConfig["entries"]) => {
    await beforeSave?.();
    config = { version: 1, entries };
    return config;
  });
  const navigate = vi.fn();
  const controller = new BufferController({
    navigate,
    keymap: {
      load: async () => config,
      subscribe: (listener) => {
        changed = listener;
        return () => {};
      },
      replace: put,
    },
  });
  controller.actions.register({
    name: "timeline.open",
    label: "タイムライン",
    group: "そのほか",
    where: "会話",
    run: () => {},
  });
  controller.actions.register({
    name: "stock.send.all",
    label: "全部送る",
    group: "質問と指示",
    where: "会話",
    run: () => {},
  });
  const unregister = registerSettingsCommands(controller);
  const view = render(
    <Layout controller={controller} main={<HelpPage controller={controller} />} />,
  );
  return {
    ...view,
    controller,
    put,
    navigate,
    unregister,
    remote(entries: KeymapConfig["entries"], leader?: string) {
      config = { version: 1, entries, leader };
      changed();
    },
  };
}

function focusAction(name: string) {
  const lines = itemTexts(itemWindow("ヘルプ"));
  const line = lines.findIndex((text) => text.includes(name));
  expect(line).toBeGreaterThanOrEqual(0);
  return line + 1;
}

function answer(controller: BufferController, key: "y" | "n") {
  expect(controller.answer(new KeyboardEvent("keydown", { key }))).toBe(true);
}

afterEach(() => vi.restoreAllMocks());

describe("ヘルプとキーの設定", () => {
  it(":help と :h を同じ画面へ開き、解除後はどちらも利用できない", async () => {
    const f = mountHelp();
    await act(async () => {
      await f.controller.command(":help");
      await f.controller.command(":h");
    });
    expect(f.navigate.mock.calls).toEqual([["/help"], ["/help"]]);
    act(() => f.unregister());
    await act(async () => {
      await f.controller.command(":help");
      await f.controller.command(":h");
    });
    expect(f.navigate).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert").textContent).toContain("コマンド :h はありません");
  });

  it("Vim のキー列への割り当てを今のヘルプへ出し、外したら消す", async () => {
    const f = mountHelp();
    await act(async () => f.controller.command(":map <Space>T j"));
    await waitFor(() => {
      const line = screen.getByText("Vim: j").closest('[role="option"]');
      expect(line?.textContent).toContain("Space T");
      expect(line?.textContent).toContain("Normal");
    });
    await act(async () => f.controller.command(":unmap <Space>T"));
    await waitFor(() => expect(screen.queryByText("Vim: j")).toBeNull());
    act(() => f.unregister());
  });

  it("部品のウィンドウで何もしない組み込みのキーには「バッファだけ」と書き、ターミナルの Normal モードで使えるキーにはその場所も書く", async () => {
    const f = mountHelp();
    await act(async () => {});
    const nativeKeys = helpLines(
      f.controller.entries(),
      f.controller.actions,
      f.controller.commands,
    )
      .at(-1)
      ?.text.split("、");
    expect(nativeKeys).toEqual(
      expect.arrayContaining([
        "f (バッファだけ)",
        "h (バッファ・ターミナルの Normal モード)",
        "$ (バッファ・ターミナルの Normal モード)",
        "j (ターミナルの Normal モードも)",
        "{",
        "Ctrl+f (ターミナルの Normal モードも)",
        "Ctrl+b (ターミナルの Normal モードも)",
        "← (バッファ・ターミナルの Normal モード)",
        "→ (バッファ・ターミナルの Normal モード)",
        "↓ (ターミナルの Normal モードも)",
        "↑ (ターミナルの Normal モードも)",
      ]),
    );
    act(() => f.unregister());
  });

  it("上書きした組み込みキーを以前の Vim 動作として案内しない", async () => {
    const f = mountHelp();
    const nativeKeys = () =>
      helpLines(f.controller.entries(), f.controller.actions, f.controller.commands)
        .at(-1)
        ?.text.split("、");
    expect(nativeKeys()).toContain("j (ターミナルの Normal モードも)");
    await act(async () => f.controller.command(":map j timeline.open"));
    await act(async () => answer(f.controller, "y"));
    expect(nativeKeys()).not.toContain("j (ターミナルの Normal モードも)");
    expect(nativeKeys()).toContain("k (ターミナルの Normal モードも)");
    await act(async () => f.controller.command(":unmap j"));
    expect(nativeKeys()).toContain("j (ターミナルの Normal モードも)");
    act(() => f.unregister());
  });

  it("別タブの更新で増えた重なりは、承認を取り直したあと一括で外す", async () => {
    const f = mountHelp();
    const first = { keys: "<Space>Pp", context: "normal", to: { action: "open" } } as const;
    const newConflict = {
      keys: "<Space>Pq",
      context: "normal",
      to: { action: "jump.back" },
    } as const;
    const unrelated = { keys: "<Space>U", context: "normal", to: { action: "open" } } as const;
    await act(async () => f.remote([first]));
    await act(async () => f.controller.command(":map <Space>P timeline.open"));
    expect(screen.getByLabelText("操作の確認").textContent).toContain("Space P p");
    await act(async () => f.remote([first, newConflict, unrelated]));
    await act(async () => answer(f.controller, "y"));
    expect(screen.getByLabelText("操作の確認").textContent).toContain("Space P q");
    expect(f.put).not.toHaveBeenCalled();
    await act(async () => answer(f.controller, "y"));
    expect(f.put).toHaveBeenCalledExactlyOnceWith([
      first,
      newConflict,
      unrelated,
      { keys: first.keys, context: "normal", to: null },
      { keys: newConflict.keys, context: "normal", to: null },
      { keys: "<Space>P", context: "normal", to: { action: "timeline.open" } },
    ]);
    expect(f.controller.entries()).toContainEqual(unrelated);
    act(() => f.unregister());
  });

  it("保存待ちのあとに同じキーを変更する場合は、今の割り当てを示してから保存する", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = mountHelp(() => blocked);
    await act(async () => {
      void f.controller.command(":map <Space>T jump.back");
    });
    expect(f.put).toHaveBeenCalledTimes(1);
    await act(async () => {
      void f.controller.command(":map <Space>T timeline.open");
      release();
    });
    expect(f.put).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("操作の確認").textContent).toContain(
      "Space T は「ジャンプを戻る」",
    );
    await act(async () => answer(f.controller, "n"));
    expect(f.controller.entries()).toContainEqual({
      keys: "<Space>T",
      context: "normal",
      to: { action: "jump.back" },
    });
    act(() => f.unregister());
  });

  it("ウィンドウ内の移動を先に、閉じる動作を最後に表示する", async () => {
    const f = mountHelp();
    await act(async () => {});
    expect(document.querySelectorAll(".cm-editor")).toHaveLength(0);
    const windowLabels = itemRows(itemWindow("ヘルプ"))
      .map((line) => line.textContent)
      .filter((line) => /  (左へ|右へ|入力欄へ|会話へ|右を閉じる)  /.test(line ?? ""));
    expect(windowLabels.map((line) => line?.split("  ")[1])).toEqual([
      "左へ",
      "右へ",
      "入力欄へ",
      "会話へ",
      "右を閉じる",
    ]);
    act(() => f.unregister());
  });

  it(":h を実行し、新しいキーとカーソルの行の動作の名前を表示する", async () => {
    const f = mountHelp();
    const help = within(screen.getByRole("region", { name: "ヘルプ" }));
    await act(async () => f.controller.command(":h"));
    expect(f.navigate).toHaveBeenCalledWith("/help");
    await act(async () => f.controller.command(":map <Space>T timeline.open"));
    expect(f.put).toHaveBeenCalledWith([
      { keys: "<Space>T", context: "normal", to: { action: "timeline.open" } },
    ]);
    await waitFor(() => expect(help.getByText(/Space t、Space T/)).toBeTruthy());
    await act(async () => f.controller.command(String(focusAction("タイムライン"))));
    expect(f.controller.currentLine()?.cols).toEqual([
      "Space t、Space T",
      "タイムライン",
      "timeline.open",
      "会話",
    ]);
    act(() => f.unregister());
  });

  it.each([
    ["<Space>sa", "Space s a"],
    ["<Space>s", "Space s a"],
  ])("%s の同一・先頭一致を表示し、n では見送り y では 1 回で保存する", async (keys, readable) => {
    const f = mountHelp();
    await act(async () => f.controller.command(`:map ${keys} timeline.open`));
    expect(screen.getByLabelText("操作の確認").textContent).toContain(
      `${readable} は「全部送る」に使われています`,
    );
    expect(f.put).not.toHaveBeenCalled();
    await act(async () => answer(f.controller, "n"));
    expect(f.put).not.toHaveBeenCalled();
    await act(async () => f.controller.command(`:map ${keys} timeline.open`));
    await act(async () => answer(f.controller, "y"));
    expect(f.put).toHaveBeenCalledTimes(1);
    const argument = f.put.mock.calls[0][0];
    expect(argument).toContainEqual({ keys: "<Leader>sa", context: "normal", to: null });
    if (keys === "<Space>s") {
      expect(argument.slice(0, -1).map((entry) => entry.keys)).toEqual([
        "<Leader>sa",
        "<Leader>sq",
        "<Leader>sc",
        "<Leader>sg",
      ]);
      expect(screen.queryByLabelText("操作の確認")).toBeNull();
    }
    expect(argument.at(-1)).toEqual({ keys, context: "normal", to: { action: "timeline.open" } });
    expect(
      f.controller.entries().find((x) => x.keys === keys && x.context === "normal")?.to,
    ).toEqual({ action: "timeline.open" });
    await act(async () => f.remote(argument, "Q"));
    expect(
      f.controller
        .entries()
        .filter((entry) => entry.context === "normal" && [keys, "Qsa"].includes(entry.keys)),
    ).toEqual([{ keys, context: "normal", to: { action: "timeline.open" } }]);
    act(() => f.unregister());
  });

  it("別端末の割り当てを反映し、カーソルの動作の名前を保つ", async () => {
    const f = mountHelp();
    await act(async () => f.controller.command(String(focusAction("タイムライン"))));
    await act(async () =>
      f.remote([
        { keys: "<Space>t", context: "normal", to: null },
        { keys: "<Space>T", context: "normal", to: { action: "timeline.open" } },
      ]),
    );
    await waitFor(() => expect(screen.getByText("Space T")).toBeTruthy());
    expect(f.controller.currentLine()?.cols).toEqual([
      "Space T",
      "タイムライン",
      "timeline.open",
      "会話",
    ]);
    act(() => f.unregister());
  });

  it("割り当て直せる動作の行には :map で使う名前を、組み込みのキーとコマンドの行には「—」を名前の列に出し、先頭で名前の使い方を案内する", async () => {
    const f = mountHelp();
    await act(async () => f.controller.command(":map <Space>T j"));
    const rows = () =>
      helpLines(f.controller.entries(), f.controller.actions, f.controller.commands, "help");
    await waitFor(() =>
      expect(rows().find((line) => line.text.includes("Vim: j"))?.cols).toEqual([
        "Space T",
        "Vim: j",
        "—",
        "Normal",
      ]),
    );
    expect({
      notes: rows()
        .filter((line) => line.kind === "note")
        .map((line) => line.text),
      action: rows().find((line) => line.id === "timeline.open")?.cols,
      command: rows().find((line) => line.id === ":h")?.cols,
      map: rows().find((line) => line.id === ":map <キー> <動作>")?.cols,
    }).toEqual({
      notes: [
        "Ctrl を使うキーは macOS のブラウザを前提にしています。",
        "名前の列の値を :map <キー> <動作> の <動作> に書くと、その動作にキーを割り当てられます。",
      ],
      action: ["Space t", "タイムライン", "timeline.open", "会話"],
      command: [":h", "ヘルプ", "—", "共通"],
      map: [":map <キー> <動作>", "Normal のキーを割り当てる", "—", "共通"],
    });
    act(() => f.unregister());
  });
});

it("番号付きの操作から最後のキーを外してもヘルプに名前と場所が残り、設定の初期化で行が消える", async () => {
  const f = mountHelp();
  const rows = () =>
    itemTexts(itemWindow("ヘルプ")).filter((row) => row.includes("  conversation.diff.1  "));
  await act(async () => f.controller.command(":map <F1> conversation.diff.1"));
  expect(rows()).toEqual(["F1  記録 1 の差分を開く  conversation.diff.1  会話"]);

  await act(async () => f.controller.command(":unmap <F1>"));
  expect(rows()).toEqual(["—  記録 1 の差分を開く  conversation.diff.1  会話"]);

  await act(async () => f.remote([]));
  expect(rows()).toEqual([]);
  act(() => f.unregister());
});

it("配信で開いたヘルプのプレフィックスと場面別のキーを更新し、解除した場面も表示する", async () => {
  const f = mountHelp();
  await act(async () => f.remote([{ context: "visual", keys: ":", to: null }], ","));
  const rows = itemTexts(itemWindow("ヘルプ"));
  expect(
    rows.filter((text) => text.startsWith("プレフィックスは") || text.includes("  cmdline  ")),
  ).toEqual([
    "プレフィックスは「,」です。:set の「キーの割り当てを開く」で変更できます。",
    ":  コマンド  cmdline  共通（通常操作、添付画像）",
    "—  コマンド  cmdline  共通（範囲選択）",
  ]);
  act(() => f.unregister());
});

it("画面を開く前から範囲選択による投稿と issue の表示切り替えのキーを調べられる", async () => {
  const f = mountHelp();
  await act(async () => {});
  expect(
    itemTexts(itemWindow("ヘルプ")).filter((row) => /  (stock.publish|view.next)  /.test(row)),
  ).toEqual([
    "Ctrl+l  次の表示  view.next  issue",
    "Space s g  PR のレビューコメントを GitHub に投稿する  stock.publish  ストックの一覧",
  ]);
  act(() => f.unregister());
});

it("設定で初期化の確認中に別の端末で変更したら、初期化をやり直すまで最新のキーを保持する", async () => {
  const f = mountHelp();
  await act(async () => {
    f.remote([{ context: "normal", keys: "W", to: { action: "back" } }]);
  });
  await act(async () => {
    await f.controller.run("settings.keymap-reset", {
      ...f.controller.context(),
      view: "settings",
    });
  });
  const other = { context: "normal", keys: "R", to: { action: "back" } } as const;
  await act(async () => f.remote([other]));
  await act(async () => answer(f.controller, "y"));
  expect(f.controller.entries().filter((entry) => entry.keys === "R")).toEqual([other]);
  expect(f.put.mock.calls).toEqual([]);
  await act(async () => answer(f.controller, "y"));
  expect(f.put.mock.calls).toEqual([[[]]]);
  act(() => f.unregister());
});

it("先行する保存が412後に取り込んだ別端末のキーを待機中のコマンドでは解除しない", async () => {
  const entry = { context: "normal", keys: "Q", to: { action: "back" } } as const;
  let current: KeymapConfig = { version: 1, entries: [entry] };
  const replace = vi.fn(async (entries: KeymapConfig["entries"]) => {
    if (current.entries[0] === entry) {
      current = { version: 1, entries: [{ ...entry, to: { action: "open" } }] };
      return null;
    }
    current = { version: 1, entries };
    return current;
  });
  const controller = new BufferController({
    keymap: { load: async () => current, subscribe: () => () => {}, replace },
  });
  const stop = controller.start();
  await Promise.resolve();
  await Promise.all([controller.command("map R back"), controller.command("unmap Q")]);
  expect(controller.snapshot().notice).toEqual({
    message: "別の端末で変更されました。最新の値でやり直してください",
    kind: "error",
  });
  expect(replace).toHaveBeenCalledTimes(2);
  expect(controller.contextAction("normal", "Q")).toBe("open");
  stop();
});

it("設定のプロジェクト固有の操作は別端末から届いたらヘルプと競合確認に出し、設定の外では呼ばない", async () => {
  const f = mountHelp();
  const action = "settings.project.remove:p1";
  await act(async () => f.remote([{ context: "normal", keys: "Q", to: { action } }]));
  expect(itemTexts(itemWindow("ヘルプ")).filter((row) => row.includes(action))).toEqual([
    "Q  プロジェクトの登録を解除する（p1）  settings.project.remove:p1  設定",
  ]);
  expect(f.controller.matchKeys("normal", "help", "Q").matches).toEqual([]);
  await act(async () => f.controller.command(":map Q back"));
  expect(f.controller.snapshot().confirmation?.text).toBe(
    "Q は「プロジェクトの登録を解除する（p1）」に使われています。新しい割り当てを使いますか? (y: 新しい割り当て / n: 今のまま)",
  );
  act(() => f.unregister());
});
