import { describe, expect, it, vi } from "vite-plus/test";
import type { KeymapConfig, KeymapEntry } from "../../shared/settings/keymap-schema";
import type { Settings } from "../../shared/settings/settings-schema";
import { BufferController } from "../buffer/controller";
import { loadSettingsScreen } from "./settings-workspace";
import { createSettingsApi, createSettingsStore } from "./settings-store";

const defaults: Settings = {
  keymap: { version: 1, entries: [] },
  flowPaused: false,
  runningAiCount: 0,
  backup: { schedule: "03:00", lastAt: null, lastError: null, items: [] },
  lastRestore: null,
  push: { vapidPublicKey: null },
  harness: { repository: null, status: "none", current: null, error: null },
};
const entry = (keys: string): KeymapEntry => ({ keys, context: "normal", to: { action: "open" } });
const config = (keys: string): KeymapConfig => ({ version: 1, entries: [entry(keys)] });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((finish, fail) => {
    resolve = finish;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("端末間の設定", () => {
  it("起動時にキーの設定を読む間に配信を受けたら、最新の失敗だけを伝える", async () => {
    const error = new Error("最新の設定を読めません");
    const notify = vi.fn();
    const store = createSettingsStore(
      {
        load: vi
          .fn(async () => defaults)
          .mockRejectedValueOnce(new Error("起動時の失敗"))
          .mockRejectedValueOnce(error),
        replace: async () => defaults.keymap,
        saveHarness: async () => {},
        refreshHarness: async () => defaults.harness,
      },
      notify,
    );

    const loading = store.keymap.load().catch(notify);
    store.refreshInBackground();
    await loading;

    expect(notify).toHaveBeenCalledExactlyOnceWith(error);
  });

  it("保存前に始まった取得が遅れても、保存結果を取り消さず、その後の別タブの保存を反映する", async () => {
    const stale = deferred<Settings>();
    const remote = deferred<Settings>();
    const read = vi
      .fn(async () => defaults)
      .mockResolvedValueOnce(defaults)
      .mockImplementationOnce(() => stale.promise)
      .mockImplementationOnce(() => remote.promise);
    const local = config("Q");
    const store = createSettingsStore({
      load: read,
      replace: async () => local,
      saveHarness: async () => {},
      refreshHarness: async () => defaults.harness,
    });
    await store.refresh();
    const olderRequest = store.refresh();
    await store.keymap.replace(local.entries);
    expect(await store.keymap.load()).toEqual(local);
    stale.resolve(defaults);
    await olderRequest;
    expect(store.snapshot()?.keymap).toEqual(local);

    const newer = config("W");
    const updated = deferred<Settings>();
    const unsubscribe = store.subscribe(() => {
      const value = store.snapshot();
      if (value) updated.resolve(value);
    });
    remote.resolve({ ...defaults, keymap: newer });
    expect((await updated.promise).keymap).toEqual(newer);
    expect(await store.keymap.load()).toEqual(newer);
    unsubscribe();
  });

  it("二つの通知が再確認の取得と重なっても、最後に採用したキーを渡す", async () => {
    const reads = [deferred<Settings>(), deferred<Settings>(), deferred<Settings>()];
    const load = vi.fn(async () => defaults).mockResolvedValueOnce(defaults);
    for (const read of reads) load.mockImplementationOnce(() => read.promise);
    const store = createSettingsStore({
      load,
      replace: async () => defaults.keymap,
      saveHarness: async () => {},
      refreshHarness: async () => defaults.harness,
    });
    await store.refresh();

    const beforeApproval = store.keymap.loadLatest!();
    const notification = store.refresh();
    const latest = config("Qz");
    reads[0].resolve({ ...defaults, keymap: config("Qp") });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const newerNotification = store.refresh();
    reads[1].resolve({ ...defaults, keymap: config("Qq") });
    await notification;
    reads[2].resolve({ ...defaults, keymap: latest });
    await newerNotification;

    expect(await beforeApproval).toMatchObject({ entries: latest.entries });
    expect(store.snapshot()?.keymap).toEqual(latest);
  });

  it("最後の読み直しに失敗したら、古い結果を確認の基準として返さない", async () => {
    const earlier = deferred<Settings>();
    const error = new Error("設定を読み直せません");
    const load = vi
      .fn(async () => defaults)
      .mockResolvedValueOnce(defaults)
      .mockImplementationOnce(() => earlier.promise)
      .mockRejectedValueOnce(error);
    const store = createSettingsStore({
      load,
      replace: async () => defaults.keymap,
      saveHarness: async () => {},
      refreshHarness: async () => defaults.harness,
    });
    await store.refresh();
    const fresh = store.keymap.loadLatest!();
    await expect(store.refresh()).rejects.toThrow(error.message);
    earlier.resolve({ ...defaults, keymap: config("Q") });
    await expect(fresh).rejects.toThrow(error.message);
    expect(store.snapshot()?.keymap).toEqual(defaults.keymap);
  });

  it("PUT が失敗したら応答の理由を返し、画面に保存前の割り当てを残す", async () => {
    const api = createSettingsApi(async (path, options) =>
      path === "/api/settings/keymap" && options?.method === "PUT"
        ? Response.json(
            { error: { code: "internal", message: "設定ファイルを更新できません" } },
            { status: 500 },
          )
        : Response.json(defaults),
    );
    const store = createSettingsStore(api);
    await store.refresh();
    await expect(store.keymap.replace([entry("Q")])).rejects.toThrow(
      "設定ファイルを更新できません",
    );
    expect(store.snapshot()?.keymap).toEqual(defaults.keymap);
  });
});

describe("手動更新と配信", () => {
  const repository = "me/harness";
  const current = { name: "harness", version: null, commit: "a".repeat(40), preparedAt: 1 };
  const previous = {
    ...defaults,
    harness: { repository, current, status: "ready", error: null },
  } satisfies Settings;
  const next = {
    ...defaults,
    harness: { ...previous.harness, current: { ...current, commit: "b".repeat(40) } },
  };
  const other = { ...defaults, harness: { ...next.harness, repository: "/other" } };

  it("開き直しの読み込みが失敗しても、その間に配信で受け取った最新の設定を開く", async () => {
    const stale = deferred<Settings>();
    const store = createSettingsStore({
      load: vi.fn(async (): Promise<Settings> => other).mockImplementationOnce(() => stale.promise),
      replace: async () => defaults.keymap,
      saveHarness: async () => {},
      refreshHarness: async () => other.harness,
    });
    const opening = store.open();
    await store.refresh();
    stale.reject(new Error("古い読み込みの失敗"));
    expect(await opening).toEqual(other);
    expect(store.snapshot()).toEqual(other);
  });

  it("設定を開く間にキーの割り当てを保存したら、古い成功を捨て、保存後の読み直しの失敗を伝える", async () => {
    const stale = deferred<Settings>();
    const writing = deferred<KeymapConfig>();
    const error = new Error("保存後の再読み込みに失敗");
    const store = createSettingsStore({
      load: vi
        .fn(async (): Promise<Settings> => previous)
        .mockImplementationOnce(() => stale.promise)
        .mockRejectedValueOnce(error),
      replace: () => writing.promise,
      saveHarness: async () => {},
      refreshHarness: async () => previous.harness,
    });
    const opening = store.open();
    const save = store.keymap.replace([]);
    stale.resolve(previous);
    writing.resolve(defaults.keymap);
    await save;
    await expect(opening).rejects.toThrow(error.message);
  });

  it("開き直す前後で保存が重なったら、最後の読み直しが終わるまで更新できず、失敗後も再開できる", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const reading = deferred<void>();
    const reload = deferred<Settings>();
    const refreshHarness = vi.fn(async () => previous.harness);
    const notify = vi.fn();
    const store = createSettingsStore(
      {
        load: vi
          .fn(async (): Promise<Settings> => previous)
          .mockResolvedValueOnce(previous)
          .mockImplementationOnce(() => {
            reading.resolve();
            return reload.promise;
          }),
        replace: async () => defaults.keymap,
        saveHarness: (value) => (value === "/one" ? first.promise : second.promise),
        refreshHarness,
      },
      notify,
    );
    const saving = store.saveHarness("/one");
    await store.open();
    const another = store.saveHarness("/two");
    first.resolve();
    await reading.promise;
    second.reject(new Error("保存失敗"));
    await expect(another).rejects.toThrow("保存失敗");

    expect(store.savingHarness()).toBe(true);
    await store.updateHarness();
    expect(refreshHarness).not.toHaveBeenCalled();

    reload.reject(new Error("読み直し失敗"));
    await saving;
    expect(notify).toHaveBeenCalledExactlyOnceWith(new Error("読み直し失敗"));
    expect(store.savingHarness()).toBe(false);
    await store.updateHarness();
    expect(refreshHarness).toHaveBeenCalledExactlyOnceWith(repository);
  });

  it("複数のハーネス保存が待つ配信の読み込みが失敗したら、古い応答を待たずに一度だけ通知して更新を許す", async () => {
    const first = deferred<Settings>();
    const second = deferred<Settings>();
    const reading = deferred<void>();
    const error = new Error("最新の設定を読み込めません");
    const notify = vi.fn();
    const refreshHarness = vi.fn(async () => previous.harness);
    const store = createSettingsStore(
      {
        load: vi
          .fn(async (): Promise<Settings> => previous)
          .mockResolvedValueOnce(previous)
          .mockReturnValueOnce(first.promise)
          .mockImplementationOnce(() => {
            reading.resolve();
            return second.promise;
          })
          .mockRejectedValueOnce(error),
        replace: async () => defaults.keymap,
        saveHarness: async () => {},
        refreshHarness,
      },
      notify,
    );
    await store.open();
    const one = store.saveHarness("/one");
    const two = store.saveHarness("/two");
    await reading.promise;
    store.refreshInBackground();
    await Promise.all([one, two]);
    expect(store.savingHarness()).toBe(false);
    first.reject(new Error("古い読み込みの失敗"));
    second.resolve(other);
    await store.updateHarness();
    expect(refreshHarness).toHaveBeenCalledExactlyOnceWith(repository);
    expect(notify).toHaveBeenCalledExactlyOnceWith(error);
  });

  it("（US-086）手動更新の読み直しと配信が重なったら、後から始めた配信の取得元と版を残す", async () => {
    const stale = deferred<Settings>();
    const reading = deferred<void>();
    const store = createSettingsStore({
      load: vi
        .fn(async (): Promise<Settings> => other)
        .mockResolvedValueOnce(previous)
        .mockImplementationOnce(() => {
          reading.resolve();
          return stale.promise;
        }),
      replace: async () => defaults.keymap,
      saveHarness: async () => {},
      refreshHarness: async () => next.harness,
    });
    await store.refresh();
    const refresh = store.updateHarness();
    await reading.promise;
    await store.refresh();
    stale.resolve(next);
    await refresh;

    expect(store.snapshot()).toEqual(other);
    expect(store.refreshState()).toEqual({ kind: "idle" });
  });

  it("手動更新の応答よりも先に設定が変わったら、旧リポジトリの失敗を通知しない", async () => {
    const reply = deferred<Response>();
    const notify = vi.fn();
    const reads = vi
      .fn(async () => Response.json(other))
      .mockResolvedValueOnce(Response.json(previous));
    const store = createSettingsStore(
      createSettingsApi(async (url) => (url === "/api/settings" ? reads() : reply.promise)),
      notify,
    );
    await store.refresh();
    const pending = store.updateHarness();
    await store.refresh();
    reply.resolve(Response.json({ error: { message: "旧設定の結果" } }, { status: 409 }));
    await pending;

    expect(store.snapshot()).toEqual(other);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(notify).not.toHaveBeenCalled();
  });

  const failure = "ハーネスの更新結果を確認できませんでした。設定を開き直してください。";
  it("更新結果を読み直す間に届いた配信の取得が失敗したら、更新結果の確認失敗だけを通知する", async () => {
    const stale = deferred<Settings>();
    const reading = deferred<void>();
    const notify = vi.fn();
    const store = createSettingsStore(
      {
        load: vi
          .fn(async (): Promise<Settings> => previous)
          .mockResolvedValueOnce(previous)
          .mockImplementationOnce(() => {
            reading.resolve();
            return stale.promise;
          })
          .mockRejectedValueOnce(new Error("設定を読み込めませんでした。")),
        replace: async () => defaults.keymap,
        saveHarness: async () => {},
        refreshHarness: async () => next.harness,
      },
      notify,
    );
    await store.refresh();
    const refresh = store.updateHarness();
    await reading.promise;
    await store.refresh().catch(notify);
    stale.resolve(next);
    await refresh;
    expect(notify).toHaveBeenCalledExactlyOnceWith(new Error(failure));
    expect(store.refreshState()).toEqual({ kind: "idle" });
    expect(store.snapshot()).toEqual(previous);
  });

  it.each([
    [
      "API の失敗",
      async () =>
        Response.json({ error: { message: "ランナーを更新してください。" } }, { status: 503 }),
      "ランナーを更新してください。",
    ],
    [
      "通信失敗",
      async () => {
        throw new TypeError("Network Error");
      },
      failure,
    ],
    ["設定の読み直し失敗", async () => Response.json({ harness: next.harness }), failure],
  ] as const)("%s で理由を通知し、再試行できる", async (_name, result, message) => {
    const notify = vi.fn();
    let first = true;
    const requests: unknown[] = [];
    const store = createSettingsStore(
      createSettingsApi(async (url, options) => {
        if (options?.method === "POST") {
          if (typeof options.body !== "string") throw new Error("JSON で送ってください");
          requests.push([url, JSON.parse(options.body)]);
          return requests.length === 1 ? result() : Response.json({ harness: next.harness });
        }
        if (first) {
          first = false;
          return Response.json(previous);
        }
        return requests.length === 1 ? Response.error() : Response.json(next);
      }),
      notify,
    );
    await store.refresh();
    await store.updateHarness();
    expect(notify).toHaveBeenCalledExactlyOnceWith(new Error(message));
    expect(store.refreshState()).toEqual({ kind: "idle" });

    await store.updateHarness();
    expect(requests).toEqual([
      ["/api/settings/harness/refresh", { repository }],
      ["/api/settings/harness/refresh", { repository }],
    ]);
    expect(store.refreshState()).toEqual({
      kind: "done",
      repository,
      commit: next.harness.current.commit,
      result: "updated",
    });
  });
});

it("同じタブで保存中に通知が届いたら送信後に1回だけ読み直し、新しい設定を反映する", async () => {
  const later = deferred<KeymapConfig>();
  const newer: Settings = { ...defaults, keymap: { ...config("Q"), leader: "," } };
  const load = vi.fn(async () => newer).mockResolvedValueOnce(defaults);
  const store = createSettingsStore({
    load,
    replace: () => later.promise,
    saveHarness: async () => {},
    refreshHarness: async () => defaults.harness,
  });
  await store.refresh();
  const writing = store.keymap.replace([], "initial", ",");
  const notices = [store.refresh(), store.refresh()];
  expect(load).toHaveBeenCalledTimes(1);
  later.resolve({ ...defaults.keymap, leader: "," });
  await Promise.all([...notices, writing]);
  expect(store.snapshot()).toEqual(newer);
  expect(load).toHaveBeenCalledTimes(2);
});

it("キーの設定を直接開いたとき初回の読み込みを配信が追い越しても、最新の設定を読めてから画面を開く", async () => {
  const first = deferred<Settings>();
  const newer = deferred<Settings>();
  const load = vi.fn(() => newer.promise).mockReturnValueOnce(first.promise);
  const store = createSettingsStore({
    load,
    replace: async () => defaults.keymap,
    saveHarness: async () => {},
    refreshHarness: async () => defaults.harness,
  });
  const controller = new BufferController({ keymap: store.keymap });
  const opened = loadSettingsScreen(
    { kind: "settings", query: "section=keymap" },
    controller,
    store,
    String,
  )!.then((screen) => ({ kind: screen.kind, keymap: store.snapshot()?.keymap }));
  const initial = store.keymap.load();
  const delivery = store.refresh();
  first.resolve(defaults);
  const keymap = config("Q");
  newer.resolve({ ...defaults, keymap });
  await delivery;
  expect(await initial).toEqual(keymap);
  expect(await opened).toEqual({ kind: "ready", keymap });
});
