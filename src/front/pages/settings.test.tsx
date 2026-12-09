import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { KeymapConfig, KeymapEntry } from "../../shared/settings/keymap-schema";
import type { Settings } from "../../shared/settings/settings-schema";
import { Layout } from "../buffer/Layout";
import { BufferController } from "../buffer/controller";
import { createSettingsStore } from "../lib/settings-store";
import { registerSettingsCommands } from "../lib/settings-workspace";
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

async function renderHarness(saveHarness: (repository: string | null) => Promise<void>) {
  let harness = noHarness;
  const load = vi.fn(async () => ({ ...settingsSeed, harness }));
  const store = createSettingsStore({
    load,
    replace: async (entries) => ({ version: 1, entries }),
    saveHarness: async (repository) => {
      await saveHarness(repository);
      harness = {
        repository,
        status: "ready",
        current: {
          name: "harness",
          version: "0.1.0",
          commit: "40c3e04f".padEnd(40, "0"),
          preparedAt: 1,
        },
        error: null,
      };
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
    notify,
    buffer,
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
      "キーの割り当て  既定のまま",
      "1  キーの割り当てを既定に戻す",
      "2  バックアップから復元する",
    ];
    expect(itemTexts(view.buffer())).toEqual(
      rows("未設定", "未設定 (端末の Claude Code と同じスキルを使う)"),
    );

    await view.write("skanehira/harness");

    expect(saved).toEqual(["skanehira/harness"]);
    await waitFor(() =>
      expect(itemTexts(view.buffer())).toEqual(
        rows("skanehira/harness", "0.1.0 (40c3e04、時刻1 から使用)"),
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

const entries: KeymapEntry[] = [
  { keys: "Q", context: "normal", to: { action: "open" } },
  { keys: "Z", context: "normal", to: null },
];

describe("設定画面", () => {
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
      const store = createSettingsStore({ load, replace, saveHarness: async () => {} });
      const navigate = vi.fn();
      const controller = new BufferController({ keymap: store.keymap, navigate });
      const unregister = registerSettingsCommands(controller);
      const { container } = render(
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
      expect(container.textContent).toContain("既定から 2 件を変更 (:map で変える)");
      await act(async () => controller.command(":set"));
      expect(navigate).toHaveBeenCalledWith("/settings");
      const chooseReset = async () => {
        const index = itemTexts(itemWindow("設定")).findIndex((line) =>
          line.includes("キーの割り当てを既定に戻す"),
        );
        expect(index).toBeGreaterThanOrEqual(0);
        await act(async () => controller.command(String(index + 1)));
        act(() => controller.open());
        expect(screen.getByLabelText("操作の確認").textContent).toContain(
          "キーの割り当てを既定に戻しますか?",
        );
      };
      await chooseReset();
      await act(async () => controller.answer(new KeyboardEvent("keydown", { key: "n" })));
      expect(replace).not.toHaveBeenCalled();
      await chooseReset();
      await act(async () => controller.answer(new KeyboardEvent("keydown", { key: "y" })));
      expect(replace).toHaveBeenCalledExactlyOnceWith([]);
      await waitFor(() => expect(container.textContent).toContain("既定のまま"));
      expect(controller.snapshot().notice).toBeNull();
      act(() => unregister());
    },
  );
});
