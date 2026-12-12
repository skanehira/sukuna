import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { KeymapConfig, KeymapEntry } from "../../shared/settings/keymap-schema";
import type { Settings } from "../../shared/settings/settings-schema";
import { App } from "../App";
import { createNavigation } from "../shell/navigation";
import { Layout } from "../buffer/Layout";
import { BufferController } from "../buffer/controller";
import { createSettingsStore } from "../lib/settings-store";
import { loadSettingsScreen, registerSettingsCommands } from "../lib/settings-workspace";
import { SettingsPage } from "./settings";
import { itemRows, itemTexts, itemWindow } from "../items/item-window.test-support";

const noHarness: Settings["harness"] = {
  repository: null,
  status: "none",
  current: null,
  error: null,
};
const settingsSeed: Settings = {
  keymap: { version: 1, entries: [] },
  flowPaused: false,
  runningAiCount: 0,
  backup: { schedule: "03:00", lastAt: null, lastError: null, items: [] },
  lastRestore: null,
  push: { vapidPublicKey: null },
  harness: noHarness,
};

afterEach(() => cleanup());

const ready = {
  repository: "skanehira/harness",
  status: "ready",
  current: { name: "harness", version: "0.1.0", commit: "40c3e04f".padEnd(40, "0"), preparedAt: 1 },
  error: null,
} satisfies Settings["harness"];

async function renderHarness(
  saveHarness: (repository: string | null) => Promise<void>,
  initial = noHarness,
  refreshHarness = vi.fn(async (_repository: string): Promise<Settings["harness"]> => initial),
) {
  let harness = initial;
  const load = vi.fn(async () => ({ ...settingsSeed, harness }));
  const store = createSettingsStore({
    load,
    replace: async (entries) => ({ version: 1, entries }),
    refreshHarness,
    saveHarness: async (repository) => {
      await saveHarness(repository);
      harness = repository ? { ...ready, repository } : noHarness;
    },
  });
  await store.refresh();
  const notify = vi.fn();
  const controller = new BufferController({ keymap: store.keymap, notify });
  await act(async () => {
    render(
      <Layout
        controller={controller}
        main={<SettingsPage store={store} formatTime={(at) => `時刻${at}`} />}
      />,
    );
  });
  const buffer = () => itemWindow("設定");
  const row = (name: string) =>
    itemRows(buffer()).findIndex((line) => line.textContent?.includes(name));
  const press = async (key: string) => {
    await act(async () => {
      fireEvent.keyDown(buffer(), { key });
      fireEvent.keyUp(buffer(), { key });
    });
  };
  return {
    controller,
    store,
    load,
    notify,
    buffer,
    press,
    refreshHarness,
    async received(view: Settings["harness"]) {
      harness = view;
      await act(async () => {
        await store.refresh();
      });
    },
    async select(name: string) {
      await act(async () => controller.command(String(row(name) + 1)));
    },
    async write(value: string) {
      await act(async () => controller.command(String(row("ハーネス  ") + 1)));
      await press("Enter");
      const input = screen.getByRole("textbox", { name: "ハーネス" });
      await act(async () => {
        fireEvent.change(input, { target: { value } });
        fireEvent.keyDown(input, { key: "Enter" });
      });
    },
  };
}

describe("ハーネスの 2 行", () => {
  it("（US-086）ハーネスの行にリポジトリを書いて Enter を押すと保存し、読み直したハーネスの版の行に版とコミットが出る", async () => {
    const saved: (string | null)[] = [];
    const view = await renderHarness(async (repository) => {
      saved.push(repository);
    });
    const rows = (harness: string, version: string) => [
      "全体",
      "バックアップ  毎日 03:00  (まだありません)",
      `ハーネス  ${harness}`,
      `ハーネスの版  ${version}`,
      "1  バックアップから復元する",
      "キーの割り当て",
      "プレフィックス  Space",
      "変更した項目  0 件",
      "2  キーの割り当てを開く",
    ];
    expect(itemTexts(view.buffer())).toEqual(
      rows("未設定", "未設定 (端末の Claude Code と同じスキルを使う)"),
    );

    await view.write("skanehira/harness");

    expect(saved).toEqual(["skanehira/harness"]);
    await waitFor(() =>
      expect(itemTexts(view.buffer())).toEqual(
        rows("skanehira/harness", "0.1.0 (40c3e04、時刻1 から使用)  更新する"),
      ),
    );
  });

  it("ハーネスの行を空にして Enter を押すと、null を送って設定を外す", async () => {
    const saved: (string | null)[] = [];
    const view = await renderHarness(async (repository) => {
      saved.push(repository);
    });

    await view.write("");

    expect(saved).toEqual([null]);
  });

  it("書ける形に合わない値を送ると、応答のメッセージをエラーに出し、欄を書いているままにする", async () => {
    const message =
      "ハーネスのリポジトリは、owner/repo、git の URL、/ か ~/ で始まる絶対パスのどれかで書いてください。";
    const view = await renderHarness(() => Promise.reject(new Error(message)));

    await view.write("./harness");

    expect(view.notify).toHaveBeenCalledWith(message, "error");
    expect(screen.getByRole("textbox", { name: "ハーネス" })).toHaveValue("./harness");
  });
});

describe("ハーネスの手動更新", () => {
  const button = () => screen.getByRole("button", { name: "ハーネスを更新する" });
  const updated = {
    ...ready,
    current: { ...ready.current, commit: "40c3e04f".padEnd(40, "1"), preparedAt: 2 },
  };

  it("（US-086）未設定の版の行では操作できず、設定すると Enter で同じ版を確認できる", async () => {
    const view = await renderHarness(async () => {});
    await view.select("ハーネスの版");
    await view.press("Enter");
    expect(screen.queryByRole("button", { name: "ハーネスを更新する" })).toBeNull();
    expect(view.refreshHarness).not.toHaveBeenCalled();
    await view.write(ready.repository);
    view.refreshHarness.mockResolvedValue(ready);
    await view.select("ハーネスの版");
    await view.press("Enter");

    expect(view.refreshHarness).toHaveBeenCalledExactlyOnceWith(ready.repository);
    expect(within(view.buffer()).getByRole("status").textContent).toBe("✓ すでに最新版です");
    expect(itemTexts(view.buffer()).slice(3)).toEqual([
      "ハーネスの版  0.1.0 (40c3e04、時刻1 から使用)  更新する  ✓ すでに最新版です",
      "1  バックアップから復元する",
      "キーの割り当て",
      "プレフィックス  Space",
      "変更した項目  0 件",
      "2  キーの割り当てを開く",
    ]);
  });

  it("（US-086）クリック後は版の行にカーソルを残し、配信だけでは完了にせず連打と Enter を抑える", async () => {
    let finish!: (value: Settings["harness"]) => void;
    const pending = new Promise<Settings["harness"]>((resolve) => {
      finish = resolve;
    });
    const view = await renderHarness(
      async () => {},
      ready,
      vi.fn(async () => pending),
    );
    const refresh = button();
    fireEvent.mouseDown(refresh);
    fireEvent.click(refresh);
    expect(view.controller.currentLine()?.id).toBe("ハーネスの版");
    expect(screen.getByRole("button", { name: "ハーネスを更新中" })).toBeDisabled();
    expect(itemTexts(view.buffer())[3]).toBe(
      "ハーネスの版  0.1.0 (40c3e04、時刻1 から使用)  更新中…",
    );
    fireEvent.click(refresh);
    await view.press("Enter");
    await view.received(updated);
    expect(within(view.buffer()).queryByRole("status")).toBeNull();
    expect(view.refreshHarness).toHaveBeenCalledTimes(1);

    await act(async () => finish(updated));
    expect(within(view.buffer()).getByRole("status").textContent).toBe("✓ 更新しました");
    await act(async () => {
      fireEvent.click(button(), { detail: 2 });
      fireEvent.doubleClick(button());
    });
    expect(view.refreshHarness).toHaveBeenCalledTimes(1);
  });

  it("ハーネスの編集中と保存中は取り直せず、保存後に操作できる", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const view = await renderHarness(async () => pending, ready);
    await view.select("ハーネス  ");
    await view.press("Enter");
    const input = screen.getByRole("textbox", { name: "ハーネス" });
    fireEvent.change(input, { target: { value: "/different" } });
    expect(button()).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(button()).toBeDisabled();

    await act(async () => finish());
    expect(button()).toBeEnabled();
    expect(view.refreshHarness).not.toHaveBeenCalled();
  });

  function pendingSettings() {
    let resolve!: (value: Settings) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<Settings>((finish, fail) => {
      resolve = finish;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  it("保存後の読み直しが配信で置き換わったら、配信の設定が届くまでクリックと Enter を受け付けない", async () => {
    const view = await renderHarness(async () => {}, ready);
    const saved = pendingSettings();
    const broadcast = pendingSettings();
    view.load.mockReturnValueOnce(saved.promise).mockReturnValueOnce(broadcast.promise);
    await view.write("/other");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "ハーネス" }), { key: "Escape" });
    view.store.refreshInBackground();
    await act(async () => saved.resolve({ ...settingsSeed, harness: ready }));

    expect(button()).toBeDisabled();
    fireEvent.click(button());
    await view.select("ハーネスの版");
    await view.press("Enter");
    expect(view.refreshHarness).not.toHaveBeenCalled();

    await act(async () => {
      broadcast.resolve({ ...settingsSeed, harness: { ...ready, repository: "/other" } });
    });
    expect(button()).toBeEnabled();
    await view.press("Enter");
    expect(view.refreshHarness).toHaveBeenCalledExactlyOnceWith("/other");
  });

  it("（US-086）失敗したら前の版と理由を残し、取り直して初めて成功を表示する", async () => {
    const failed: Settings["harness"] = {
      ...ready,
      status: "failed",
      error: { message: "接続できません", at: 3 },
    };
    const view = await renderHarness(async () => {}, ready);
    view.refreshHarness.mockResolvedValueOnce(failed);
    await act(async () => {
      fireEvent.click(button());
      await view.received(failed);
    });
    expect(itemTexts(view.buffer())[3]).toBe(
      "ハーネスの版  0.1.0 (40c3e04)  更新する  取得に失敗: 接続できません (時刻3)",
    );
    await act(async () => {
      fireEvent.click(button());
      await view.received(ready);
    });
    expect(within(view.buffer()).getByRole("status").textContent).toBe("✓ すでに最新版です");
  });

  async function renderUpdatingApp(connected: boolean) {
    let finish!: (value: Settings["harness"]) => void;
    const pending = new Promise<Settings["harness"]>((resolve) => {
      finish = resolve;
    });
    const load = vi.fn(async (): Promise<Settings> => ({ ...settingsSeed, harness: ready }));
    const notify = vi.fn();
    const replace = vi.fn(async () => settingsSeed.keymap);
    const store = createSettingsStore(
      {
        load,
        replace,
        refreshHarness: async () => pending,
        saveHarness: async () => {},
      },
      notify,
    );
    const navigation = createNavigation({ kind: "settings" }, () => {});
    const controller = new BufferController({
      navigate: navigation.navigate,
      keymap: store.keymap,
      notify: (message) => notify(new Error(message)),
    });
    const listeners = new Set<() => void>();
    const connection = {
      snapshot: () => connected,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const reconnect = () => {
      connected = true;
      listeners.forEach((listener) => listener());
      store.refreshInBackground();
    };
    await act(async () => {
      render(
        <App
          controller={controller}
          navigation={navigation}
          connection={connection}
          loadScreen={(route) =>
            loadSettingsScreen(route, controller, store, (time) => String(time))!
          }
        />,
      );
    });
    fireEvent.click(button());
    return { controller, load, finish, store, notify, replace, reconnect };
  }

  it("（US-086）手動更新の結果を確認する間にヘルプへ移ったら、確認の失敗を通知しない", async () => {
    const { controller, load, finish, notify } = await renderUpdatingApp(true);
    const confirmation = pendingSettings();
    load.mockClear().mockReturnValueOnce(confirmation.promise);
    await act(async () => finish(updated));
    expect(load).toHaveBeenCalledOnce();

    await act(async () => controller.navigate("/help"));
    expect(screen.getByRole("region", { name: "ヘルプ" })).toBeVisible();
    await act(async () => confirmation.reject(new Error("設定を読み込めませんでした。")));

    expect(notify).not.toHaveBeenCalled();
  });

  it("確認の途中で配信を受けてから設定を離れたら、配信の読み直しの失敗だけを一度通知する", async () => {
    const { controller, load, finish, store, notify } = await renderUpdatingApp(true);
    const confirmation = pendingSettings();
    const broadcast = pendingSettings();
    load.mockReturnValueOnce(confirmation.promise).mockReturnValueOnce(broadcast.promise);
    await act(async () => finish(updated));
    store.refreshInBackground();
    await act(async () => controller.navigate("/help"));

    const error = new Error("配信された設定を読み込めませんでした。");
    await act(async () => {
      broadcast.reject(error);
      confirmation.reject(new Error("古い確認の失敗"));
    });

    expect(notify).toHaveBeenCalledExactlyOnceWith(error);
  });

  it.each(["保存", "配信"])(
    "%sの読み直しを手動確認が引き継いでから設定を離れても、設定の失敗を一度だけ知らせる",
    async (source) => {
      const { controller, load, finish, store, notify } = await renderUpdatingApp(true);
      const earlier = pendingSettings();
      const latest = pendingSettings();
      load.mockClear().mockReturnValueOnce(earlier.promise).mockReturnValueOnce(latest.promise);
      await act(async () => {
        if (source === "保存") void store.saveHarness(ready.repository);
        else store.refreshInBackground();
      });
      await act(async () => finish(updated));
      await act(async () => controller.navigate("/help"));
      expect(load).toHaveBeenCalledTimes(2);
      expect(store.savingHarness()).toBe(source === "保存");

      const error = new Error("最新の設定を読み込めませんでした。");
      await act(async () => latest.reject(error));
      expect(store.savingHarness()).toBe(false);
      await act(async () => earlier.reject(new Error("古い失敗")));

      expect(notify).toHaveBeenCalledExactlyOnceWith(error);
    },
  );

  it.each(["配信", "手動確認"])(
    ":map の事前確認を%sが引き継いで失敗したら、割り当てを保存せず、操作ごとに一度だけ失敗を知らせる",
    async (source) => {
      const { controller, load, finish, store, notify, replace } = await renderUpdatingApp(true);
      const earlier = pendingSettings();
      const latest = pendingSettings();
      load.mockClear().mockReturnValueOnce(earlier.promise).mockReturnValueOnce(latest.promise);
      await act(async () => {
        void controller.command(":map zo open");
      });
      expect(load).toHaveBeenCalledOnce();
      if (source === "配信") store.refreshInBackground();
      else await act(async () => finish(updated));

      const error = new Error("設定を読み込めませんでした。");
      await act(async () => latest.reject(error));
      await act(async () => earlier.resolve(settingsSeed));

      expect(replace).not.toHaveBeenCalled();
      const manualFailure = new Error(
        "ハーネスの更新結果を確認できませんでした。設定を開き直してください。",
      );
      expect(notify.mock.calls).toEqual(source === "配信" ? [[error]] : [[manualFailure], [error]]);
    },
  );

  it("開き直しと配信の読み込みが残っていても、キー割り当て保存後の最新の設定をすぐ表示する", async () => {
    const { controller, load, finish, store, notify } = await renderUpdatingApp(true);
    const opening = pendingSettings();
    const broadcast = pendingSettings();
    load
      .mockReturnValueOnce(opening.promise)
      .mockReturnValueOnce(broadcast.promise)
      .mockResolvedValueOnce({ ...settingsSeed, harness: updated });
    await act(async () => controller.navigate("/settings"));
    store.refreshInBackground();
    await act(async () => {
      await store.keymap.replace([]);
      finish(updated);
    });
    expect(itemTexts(itemWindow("設定"))[3]).toBe(
      "ハーネスの版  0.1.0 (40c3e04、2 から使用)  更新する",
    );
    expect(button()).toBeEnabled();
    await act(async () => {
      opening.resolve({ ...settingsSeed, harness: ready });
      broadcast.reject(new Error("破棄した配信の失敗"));
    });
    expect(notify).not.toHaveBeenCalled();
  });

  it("切断中に設定を開き直すと前の版と失敗理由が見え、再接続で最新版だけが残る", async () => {
    const { controller, load, finish, reconnect } = await renderUpdatingApp(false);
    await act(async () => controller.navigate("/help"));
    load.mockRejectedValueOnce(new Error("通信失敗"));
    await act(async () => controller.navigate("/settings"));
    expect(screen.getByRole("alert").textContent).toBe("通信失敗");
    expect(itemTexts(itemWindow("設定"))[3]).toBe(
      "ハーネスの版  0.1.0 (40c3e04、1 から使用)  更新する",
    );

    load.mockResolvedValue({ ...settingsSeed, harness: updated });
    await act(async () => reconnect());
    await act(async () => finish(updated));

    expect(itemTexts(itemWindow("設定"))[3]).toBe(
      "ハーネスの版  0.1.0 (40c3e04、2 から使用)  更新する",
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("再読み込みの失敗後に手動更新を始めたら、再接続で読み込みエラーだけを消す", async () => {
    const { load, finish, reconnect } = await renderUpdatingApp(false);
    load.mockRejectedValueOnce(new Error("再読み込み失敗"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
    });
    expect(screen.getByRole("alert").textContent).toBe("再読み込み失敗");
    fireEvent.click(button());
    load.mockResolvedValue({ ...settingsSeed, harness: updated });
    await act(async () => reconnect());

    expect(screen.getByRole("button", { name: "ハーネスを更新中" })).toBeDisabled();
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => finish(updated));
    expect(within(itemWindow("設定")).getByRole("status").textContent).toBe("✓ 更新しました");
  });

  it("切断時の再読み込みで設定が取れなくても更新中の表示を消し、古い応答を無視する", async () => {
    const { load, finish } = await renderUpdatingApp(false);
    expect(screen.getByRole("button", { name: "ハーネスを更新中" })).toBeDisabled();
    load.mockRejectedValueOnce(new Error("再読み込み失敗"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
    });

    expect(screen.getByText("再読み込み失敗")).toBeVisible();
    expect(button()).toBeEnabled();
    await act(async () => finish(ready));
    expect(itemTexts(itemWindow("設定"))[3]).toBe(
      "ハーネスの版  0.1.0 (40c3e04、1 から使用)  更新する",
    );
  });

  it("（US-086）手動更新中に設定を開き直したら、最新の版を読み、前の応答で完了を表示しない", async () => {
    const { controller, load, finish } = await renderUpdatingApp(true);
    load.mockResolvedValue({ ...settingsSeed, harness: updated });
    await act(async () => controller.navigate("/settings"));
    await act(async () => finish(updated));

    expect(button()).toBeEnabled();
    expect(itemTexts(itemWindow("設定"))[3]).toBe(
      "ハーネスの版  0.1.0 (40c3e04、2 から使用)  更新する",
    );
  });
});

const entries: KeymapEntry[] = [
  { keys: "Q", context: "normal", to: { action: "open" } },
  { keys: "Z", context: "normal", to: null },
];

describe("設定画面", () => {
  it("起動時の取得中に :map と配信が重なっても、最後の読み直しの失敗を一度だけ知らせる", async () => {
    const notify = vi.fn();
    const load = vi.fn(async () => settingsSeed);
    let complete!: (settings: Settings) => void;
    const pending = new Promise<Settings>((resolve) => (complete = resolve));
    load
      .mockReturnValueOnce(pending)
      .mockReturnValueOnce(pending)
      .mockRejectedValueOnce(new Error("設定を取得できません"));
    const replace = vi.fn(async () => settingsSeed.keymap);
    const store = createSettingsStore(
      {
        load,
        replace,
        saveHarness: async () => {},
        refreshHarness: async () => noHarness,
      },
      (error) => notify(error instanceof Error ? error.message : error, "error"),
    );
    const controller = new BufferController({ keymap: store.keymap, notify });
    const stop = controller.start();
    await act(async () => {
      void controller.command(":map zo open");
    });
    await act(async () => store.refreshInBackground());
    await act(async () => complete(settingsSeed));
    stop();

    expect(notify).toHaveBeenCalledExactlyOnceWith("設定を取得できません", "error");
    expect(replace).not.toHaveBeenCalled();
  });

  it("前回の成功日時が残っていても、ファイルが無ければまだありませんと表示する", async () => {
    const store = createSettingsStore({
      load: async () => ({
        keymap: { version: 1, entries: [] },
        flowPaused: false,
        runningAiCount: 0,
        lastRestore: null,
        push: { vapidPublicKey: null },
        harness: noHarness,
        backup: {
          schedule: "03:00",
          items: [],
          lastError: null,
          lastAt: Date.UTC(2026, 10, 26, 3),
        },
      }),
      replace: async (entries) => ({ version: 1, entries }),
      saveHarness: async () => {},
      refreshHarness: async () => noHarness,
    });
    const controller = new BufferController({ keymap: store.keymap });
    const { container } = render(
      <Layout
        controller={controller}
        main={<SettingsPage store={store} formatTime={() => "11/26 03:00"} />}
      />,
    );
    await waitFor(() => expect(container.textContent).toContain("毎日 03:00  (まだありません)"));
    expect(container.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
    expect(container.querySelectorAll(".cm-editor")).toHaveLength(0);
  });

  it.each([false, true])(
    "バックアップの最終結果と割り当てを表示し、確認して既定へ戻す (failure=%s)",
    async (failure) => {
      const backup = {
        schedule: "03:00",
        lastAt: Date.UTC(2026, 10, 26, 3, 0),
        lastError: failure ? "空き容量がありません" : null,
        items: [
          { id: "2026-11-26", kind: "daily", createdAt: 0, sizeBytes: 1 },
          {
            id: "before-restore-20261125-101500",
            kind: "before_restore",
            createdAt: 0,
            sizeBytes: 1,
          },
        ],
      } satisfies Settings["backup"];
      let keymap: KeymapConfig = { version: 1, entries };
      const load = vi.fn(async () => ({
        keymap,
        backup,
        flowPaused: false,
        runningAiCount: 0,
        lastRestore: null,
        push: { vapidPublicKey: null },
        harness: noHarness,
      }));
      const replace = vi.fn(async (entries: KeymapEntry[]) => {
        keymap = { version: 1, entries };
        return keymap;
      });
      const store = createSettingsStore({
        load,
        replace,
        saveHarness: async () => {},
        refreshHarness: async () => noHarness,
      });
      const navigate = vi.fn();
      const controller = new BufferController({ keymap: store.keymap, navigate });
      const unregister = registerSettingsCommands(controller);
      const { container, rerender } = render(
        <Layout
          controller={controller}
          main={<SettingsPage store={store} formatTime={() => "11/26 03:00"} />}
        />,
      );
      await waitFor(() =>
        expect(container.textContent).toContain(
          failure
            ? "毎日 03:00  (最終: 失敗 11/26 03:00 空き容量がありません)"
            : "毎日 03:00  (最終: 11/26 03:00、1 日分)",
        ),
      );
      expect(itemTexts(itemWindow("設定"))).toContain("変更した項目  1 件");
      await act(async () => controller.command(":set"));
      expect(navigate).toHaveBeenCalledWith("/settings");
      const index = itemTexts(itemWindow("設定")).indexOf("2  キーの割り当てを開く");
      expect(index).toBeGreaterThanOrEqual(0);
      await act(async () => controller.command(String(index + 1)));
      act(() => controller.open());
      expect(navigate).toHaveBeenLastCalledWith("/settings?section=keymap");
      await act(async () => {
        const page = await loadSettingsScreen(
          { kind: "settings", query: "section=keymap" },
          controller,
          store,
          String,
        );
        if (page?.kind !== "ready") throw new Error("設定を取得できません");
        rerender(<Layout controller={controller} main={page.content} />);
      });
      const chooseReset = () => {
        fireEvent.click(screen.getByRole("button", { name: "すべて既定に戻す" }));
        expect(screen.getByRole("alertdialog").textContent).toBe(
          "プレフィックスとすべてのキーの割り当てを既定に戻しますか?はい (y)いいえ (n)",
        );
      };
      chooseReset();
      fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "n" });
      expect(replace).not.toHaveBeenCalled();
      chooseReset();
      await act(async () => {
        fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "y" });
      });
      expect(replace).toHaveBeenCalledExactlyOnceWith([]);
      await waitFor(() => expect(screen.getByText("変更した項目 0 件")).toBeVisible());
      expect(controller.snapshot().notice).toBeNull();
      act(() => unregister());
    },
  );
});
