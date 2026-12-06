import { expect, it, vi } from "vite-plus/test";
import { createBuildCheck } from "./build-check";
import { createRestoreConnection } from "./restore-connection";

function setup() {
  const fetcher = vi.fn<typeof fetch>();
  const reload = vi.fn();
  const show = vi.fn<() => void>();
  const restore = createRestoreConnection({
    fetcher,
    origin: "https://sukuna.test",
    storage: window.sessionStorage,
    reload,
  });
  const check = createBuildCheck({ build: "loaded", show });
  const connect = async (build: string, headers?: HeadersInit) => {
    fetcher.mockResolvedValueOnce(
      Response.json({ login: "dev@example.com", device: "Mac", build }, { headers }),
    );
    await restore.verify(new AbortController().signal, check.observe);
  };
  return { check, fetcher, show, connect, restore, reload };
}

it("再接続でサーバーのビルドが読み込んだときと違えば、新しい版を見たときだけアプリの更新を知らせる", async () => {
  const { fetcher, show, connect } = setup();
  await connect("loaded");
  const sameBuild = show.mock.calls.length;
  await connect("new");
  await connect("new");
  const afterNew = show.mock.calls.length;
  await connect("loaded");
  await connect("new");

  expect({
    sameBuild,
    afterNew,
    total: show.mock.calls.length,
    request: fetcher.mock.lastCall,
  }).toEqual({
    sameBuild: 0,
    afterNew: 1,
    total: 2,
    request: ["/api/me", { cache: "no-store", signal: expect.any(AbortSignal) }],
  });
});

it("動的チャンクの失敗でも、画面を再読込せずアプリの更新を知らせる", () => {
  const { check, fetcher, show } = setup();
  const detach = check.watchChunks(window);
  try {
    const failed = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(failed);
    detach();
    window.dispatchEvent(new Event("vite:preloadError"));
    expect({
      shown: show.mock.calls.length,
      prevented: failed.defaultPrevented,
      fetched: fetcher.mock.calls.length,
    }).toEqual({ shown: 1, prevented: false, fetched: 0 });
  } finally {
    detach();
  }
});

it("接続が閉じたあとに戻った版を知らせない", async () => {
  const { check, fetcher, show, restore } = setup();
  let sendResponse!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => {
    sendResponse = resolve;
  });
  const connection = new AbortController();
  fetcher.mockReturnValueOnce(response);
  const pending = restore.verify(connection.signal, check.observe);
  connection.abort();
  sendResponse(Response.json({ login: "dev@example.com", device: "Mac", build: "new" }));
  await pending;
  expect({ requested: fetcher.mock.calls.length, shown: show.mock.calls.length }).toEqual({
    requested: 1,
    shown: 0,
  });
});

it("データベースが入れ替わった応答では再読込だけを行い、新しい版を知らせない", async () => {
  const { connect, fetcher, show, reload } = setup();
  try {
    await connect("loaded");
    await connect("new", {
      "x-sukuna-restore-generation": "replacement",
      "x-sukuna-restore-request": "request",
    });
    expect({
      requested: fetcher.mock.calls.length,
      reload: reload.mock.calls,
      shown: show.mock.calls.length,
    }).toEqual({ requested: 2, reload: [["request"]], shown: 0 });
  } finally {
    window.sessionStorage.clear();
  }
});
