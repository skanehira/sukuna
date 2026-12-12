import { act, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import type { RestoreLookup } from "../../shared/settings/restore-schema";
import type { Settings } from "../../shared/settings/settings-schema";
import { BufferController } from "../buffer/controller";
import { Layout } from "../buffer/Layout";
import { createRestoreWorkspace, createRestoreMonitor } from "../lib/settings-restore";
import { createSettingsStore } from "../lib/settings-store";
import { SettingsPage } from "./settings";

const requestId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";

function fixture(storage?: Storage, initialResult: RestoreLookup | null = { status: "pending" }) {
  let current: Settings = {
    keymap: { version: 1, entries: [] },
    flowPaused: false,
    runningAiCount: 1,
    backup: {
      schedule: "03:00",
      lastAt: 10,
      lastError: null,
      items: [
        {
          id: "before-restore-20261125-101500",
          kind: "before_restore",
          createdAt: 10,
          sizeBytes: 3_000_000,
        },
        { id: "2026-11-26", kind: "daily", createdAt: 20, sizeBytes: 12_000_000 },
      ],
    },
    lastRestore: null,
    push: { vapidPublicKey: null },
    harness: { repository: null, status: "none", current: null, error: null },
  };
  const notice = vi.fn();
  const load = vi.fn(async () => current);
  const store = createSettingsStore(
    {
      load,
      replace: async () => current.keymap,
      saveHarness: async () => {},
      refreshHarness: async () => current.harness,
    },
    (error) => notice(error instanceof Error ? error.message : error, "error"),
  );
  const post = vi.fn(async (_id: string) => requestId);
  let result = initialResult;
  const getResult = vi.fn(async (_id: string) => result);
  let timer: (() => void) | undefined;
  const schedule = (callback: () => void) => {
    timer = callback;
    return () => {
      timer = undefined;
    };
  };
  const controller = new BufferController({ keymap: store.keymap, notify: notice });
  const formatTime = (at: number) => (at === 20 ? "11/26 03:00" : "11/25 10:15");
  const restore = createRestoreWorkspace({
    controller,
    store,
    formatTime,
    monitor: createRestoreMonitor({
      formatTime,
      post,
      getResult,
      schedule,
      finish: notice,
      storage,
    }),
  });
  const dispose = restore.start();
  render(
    <Layout
      controller={controller}
      renderRight={(view) => restore.right(view)}
      main={<SettingsPage store={store} formatTime={formatTime} />}
    />,
  );
  return {
    restore,
    store,
    load,
    controller,
    notice,
    post,
    getResult,
    next: (value: RestoreLookup | null) => {
      result = value;
    },
    tick: async () => {
      await act(async () => {
        timer?.();
      });
    },
    dispose,
    set: (changed: Partial<Settings>) => {
      current = { ...current, ...changed };
    },
  };
}

async function openMenu(f: ReturnType<typeof fixture>) {
  await act(async () => f.store.refresh());
  await act(async () =>
    f.controller.run("settings.restore", { window: "main", view: "settings", line: 2 }),
  );
  const editor = await waitFor(() => {
    const panels = screen.getAllByRole("listbox");
    expect(panels).toHaveLength(2);
    expect(document.querySelectorAll(".cm-editor")).toHaveLength(0);
    return panels[1]!;
  });
  expect(editor.textContent).toContain("11/26 03:00");
  expect(editor.textContent).toContain("(復元の直前)");
  expect(editor.textContent!.indexOf("11/26 03:00")).toBeLessThan(
    editor.textContent!.indexOf("11/25 10:15"),
  );
  return editor;
}

it("バックアップの一覧は 1 つの行を 1 つのボタンの並びにして縦に重ね、ボタンの名前に時刻と大きさと復元の直前を書く", async () => {
  const f = fixture();
  const editor = await openMenu(f);

  expect(
    [...editor.querySelectorAll('[role="group"]')].map((group) =>
      [...group.querySelectorAll(".item-text")].map((button) => button.textContent),
    ),
  ).toEqual([["1  11/26 03:00 (12.0 MB)"], ["2  11/25 10:15 (3.0 MB) (復元の直前)"]]);
  act(() => f.dispose());
});

it("直前の稼働件数で確認し、取り消した場合は送らない", async () => {
  const f = fixture();
  await openMenu(f);
  f.set({ runningAiCount: 4 });
  await act(async () =>
    f.controller.run("settings.restore-select", { window: "right", view: "backups", line: 0 }),
  );
  expect(screen.getByLabelText("操作の確認").textContent).toContain(
    "11/26 03:00 の内容に戻します。動いている AI 4 件を止めます。",
  );
  await act(async () => f.controller.answer(new KeyboardEvent("keydown", { key: "n" })));
  expect(f.post).not.toHaveBeenCalled();
  act(() => f.dispose());
});

it("復元前の取得を配信が引き継いだら、最後に取得した稼働件数で確認する", async () => {
  const f = fixture();
  await openMenu(f);
  await act(async () => {
    const selecting = f.controller.run("settings.restore-select", {
      window: "right",
      view: "backups",
      line: 0,
    });
    f.set({ runningAiCount: 8 });
    f.store.refreshInBackground();
    await selecting;
  });
  expect(f.controller.snapshot().confirmation?.text).toBe(
    "11/26 03:00 の内容に戻します。動いている AI 8 件を止めます。",
  );
  act(() => f.dispose());
});

it("復元前の設定の読み直しと配信が失敗したら、最新の失敗を一度だけ知らせて確認を中止する", async () => {
  const f = fixture();
  await openMenu(f);
  f.load
    .mockRejectedValueOnce(new Error("古い取得の失敗"))
    .mockRejectedValueOnce(new Error("稼働件数を取得できません"));
  await act(async () => {
    const selecting = f.controller.run("settings.restore-select", {
      window: "right",
      view: "backups",
      line: 0,
    });
    f.store.refreshInBackground();
    await selecting;
  });
  expect(f.notice).toHaveBeenCalledExactlyOnceWith("稼働件数を取得できません", "error");
  expect(f.controller.snapshot().confirmation).toBeNull();
  act(() => f.dispose());
});

it.each([
  {
    status: "done",
    message: null,
    notice:
      "11/26 03:00 のバックアップから戻しました。自動フローを一時停止しています。:flow-resume で再開します。",
  },
  {
    status: "failed",
    message: "バックアップが壊れています。",
    notice: "バックアップが壊れています。",
  },
] as const)(
  "依頼した画面は接続後に新しい復元結果を出す (%s)",
  async ({ status, message, notice }) => {
    const f = fixture();
    await openMenu(f);
    await act(async () =>
      f.controller.run("settings.restore-select", { window: "right", view: "backups", line: 0 }),
    );
    await act(async () => f.controller.answer(new KeyboardEvent("keydown", { key: "y" })));
    await waitFor(() => expect(f.restore.restarting.snapshot()).toBe(true));
    expect(f.post).toHaveBeenCalledExactlyOnceWith("2026-11-26");
    expect(f.notice).toHaveBeenCalledWith(
      "復元しています。再起動のあと自動でつながります。",
      "info",
    );
    f.set({
      lastRestore: {
        status: "done",
        message: null,
        requestId: otherId,
        at: 50,
        backupId: "2026-11-26",
      },
    });
    await act(async () => f.store.refresh());
    await f.tick();
    expect(f.restore.restarting.snapshot()).toBe(true);
    expect(f.getResult.mock.calls.every(([id]) => id === requestId)).toBe(true);
    f.next({ status, message, at: 100, backupId: "2026-11-26", requestId });
    await f.tick();
    expect(f.restore.restarting.snapshot()).toBe(false);
    expect(f.notice).toHaveBeenCalledWith(notice, status === "done" ? "info" : "error");
    act(() => f.dispose());
  },
);

it("通信中断後に別の復元結果に置き換わっていたら、成功を誤表示せず待機を終える", async () => {
  const f = fixture();
  await openMenu(f);
  await act(async () =>
    f.controller.run("settings.restore-select", { window: "right", view: "backups", line: 0 }),
  );
  await act(async () => f.controller.answer(new KeyboardEvent("keydown", { key: "y" })));
  f.getResult.mockRejectedValueOnce(new Error("offline"));
  await f.tick();
  expect(f.restore.restarting.snapshot()).toBe(true);
  f.set({
    lastRestore: {
      status: "done",
      message: null,
      backupId: "2026-11-25",
      at: 200,
      requestId: otherId,
    },
  });
  await act(async () => f.store.refresh());
  f.next(null);
  await f.tick();
  expect(f.restore.restarting.snapshot()).toBe(false);
  expect(f.notice).toHaveBeenCalledWith(
    "この復元の結果を確認できませんでした。設定を読み直してください。",
    "error",
  );
  act(() => f.dispose());
});

it("復元で再読込する前後で受付番号を保ち、すでに届いた結果も依頼した画面に表示する", async () => {
  const storage = window.sessionStorage;
  storage.clear();
  const before = fixture(storage);
  await openMenu(before);
  await act(async () =>
    before.controller.run("settings.restore-select", { window: "right", view: "backups", line: 0 }),
  );
  await act(async () => before.controller.answer(new KeyboardEvent("keydown", { key: "y" })));
  const result = {
    status: "done",
    message: null,
    backupId: "2026-11-26",
    at: 30,
    requestId,
  } as const;
  before.next(result);
  await before.tick();
  expect(before.restore.restarting.snapshot()).toBe(false);
  before.restore.prepareReload(requestId);
  act(() => before.dispose());

  const after = fixture(storage, result);
  expect(after.post).not.toHaveBeenCalled();
  expect(after.getResult).toHaveBeenCalledWith(requestId);
  await waitFor(() => expect(after.restore.restarting.snapshot()).toBe(false));
  expect(after.notice).toHaveBeenCalledWith(
    "11/26 03:00 のバックアップから戻しました。自動フローを一時停止しています。:flow-resume で再開します。",
    "info",
  );
  act(() => after.dispose());
  const later = fixture(storage);
  await act(async () => {});
  expect(later.getResult).not.toHaveBeenCalled();
  act(() => later.dispose());
});

it("表示先を替えても復元の問い合わせを一度だけ続け、受付番号を再読み込みに残す", async () => {
  const storage = window.sessionStorage;
  storage.clear();
  const f = fixture(storage);
  await openMenu(f);
  await act(async () =>
    f.controller.run("settings.restore-select", { window: "right", view: "backups", line: 0 }),
  );
  await act(async () => f.controller.answer(new KeyboardEvent("keydown", { key: "y" })));
  await waitFor(() => expect(f.restore.restarting.snapshot()).toBe(true));
  act(() => f.dispose());
  f.next({ status: "failed", message: "失敗しました。", backupId: "test", at: 10, requestId });
  await f.tick();
  f.restore.prepareReload(requestId);
  expect([
    f.getResult.mock.calls,
    f.notice.mock.calls.at(-1),
    JSON.parse(storage.getItem("sukuna:restore:pending") ?? "null"),
  ]).toEqual([
    [[requestId], [requestId]],
    ["失敗しました。", "error"],
    { id: requestId, createdAt: 20 },
  ]);
  storage.clear();
});

it("復元の送信中に画面を閉じても、受付前の失敗はタブだけに一度知らせて結果を照会しない", async () => {
  const f = fixture();
  await openMenu(f);
  let reject!: (error: Error) => void;
  f.post.mockReturnValueOnce(
    new Promise<string>((_, fail) => {
      reject = fail;
    }),
  );
  await act(async () =>
    f.controller.run("settings.restore-select", { window: "right", view: "backups", line: 0 }),
  );
  await act(async () => f.controller.answer(new KeyboardEvent("keydown", { key: "y" })));
  act(() => f.dispose());
  await act(async () => reject(new Error("バックアップを開けませんでした。")));
  expect([
    f.post.mock.calls,
    f.getResult.mock.calls,
    f.controller.snapshot().notice,
    f.notice.mock.calls,
  ]).toEqual([[["2026-11-26"]], [], null, [["バックアップを開けませんでした。", "error"]]]);
});
