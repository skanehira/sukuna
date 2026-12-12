import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { mutate } from "swr";
import { press } from "./items/item-window.test-support";
import { mountDesktop } from "./desktop";
import type { RealtimeSocket } from "./lib/realtime";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) await stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await mutate("/api/me", undefined);
  sessionStorage.clear();
  history.replaceState(null, "", "/");
  document.body.replaceChildren();
});

function pauseResponse() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, pending };
}

async function setup() {
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const { workspaceFixture } = await import("../test/workspace-fixture").finally(() =>
    canvas.mockRestore(),
  );
  const f = workspaceFixture();
  cleanups.push(() => f.close());
  const sockets: (RealtimeSocket & { sent: string[] })[] = [];
  vi.stubGlobal(
    "WebSocket",
    class {
      onopen = null;
      onmessage: RealtimeSocket["onmessage"] = null;
      onclose = null;
      onerror = null;
      sent: string[] = [];
      client = {
        bufferedAmount: 0,
        send: (data: string) => this.onmessage?.({ data }),
        close: () => this.close(),
      };
      send(frame: string) {
        this.sent.push(frame);
        const message = JSON.parse(frame);
        if (message.topic === "inbox") f.hub.receive(this.client, message);
      }
      close = vi.fn();
      constructor() {
        f.hub.add(this.client);
        sockets.push(this);
      }
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const request = vi.fn(f.request);
  function pause(path: string) {
    const { release, pending } = pauseResponse();
    request.mockImplementation(async (url, init) => {
      if (url === path) await pending;
      return f.request(url, init);
    });
    return release;
  }
  vi.stubGlobal("fetch", request);
  const host = document.createElement("div");
  host.id = "root";
  document.body.append(host);
  const open = async (url: string) => {
    sessionStorage.setItem("sukuna:workspace", f.work);
    history.replaceState(null, "", url);
    await act(async () => {
      const stop = mountDesktop();
      cleanups.push(async () => {
        await act(async () => stop());
      });
    });
  };
  const socket = () => sockets.at(-1)!;
  const connect = () => act(async () => socket().onopen?.());
  const change = (id = "q") =>
    act(async () =>
      socket().onmessage?.({
        data: JSON.stringify({
          topic: "inbox",
          type: "changed",
          seq: 1,
          payload: { project_ids: [id], issue_ids: [], conversation_ids: [] },
        }),
      }),
    );
  return { ...f, requestApi: f.request, open, socket, connect, change, request, pause };
}

it("表示を切り替えて画面を外しても元の未読、通知、下書き、実行中の AI と端末が残る", async () => {
  const f = await setup();
  const work = await f.startWork();
  const before = {
    record: { text: "下書き", unread: 1, dismissed_at: null },
    state: "working",
    terminal: work.terminal,
  };
  await waitFor(() => expect(work.read()).toEqual(before));
  await f.open("/");
  const terminal = await screen.findByRole("option", { name: /作業端末/ });
  fireEvent.click(screen.getByRole("button", { name: "ワークスペース" }));
  await act(async () => screen.getByRole("button", { name: "個人" }).click());
  expect(await screen.findByRole("option", { name: /注文/ })).toBeVisible();
  expect(terminal).not.toBeInTheDocument();
  expect(work.read()).toEqual(before);
});

it.each(["初回接続", "初回の接続前に切断して再接続"])(
  "%sで所属が確かめられなければ、購読前に画面を外して再試行を出す",
  async (when) => {
    const f = await setup();
    await f.open("/usage");
    expect(await screen.findByRole("listbox", { name: "利用量" })).toBeVisible();
    if (when !== "初回接続") {
      vi.useFakeTimers();
      f.socket().onclose?.();
      await act(async () => vi.advanceTimersByTimeAsync(500));
      vi.useRealTimers();
    }
    const next = f.socket();
    f.request.mockImplementation((url, init) =>
      url === "/api/workspaces"
        ? Promise.resolve(new Response(null, { status: 503 }))
        : f.requestApi(url, init),
    );
    await f.connect();
    expect(screen.getByRole("button", { name: "再試行" })).toBeVisible();
    expect(next.sent).toEqual([]);
  },
);

it("購読要求の配送が遅れても受付まで画面を止め、配信前に移ったプロジェクトの料金を戻さない", async () => {
  const f = await setup();
  f.seedUsage();
  f.move("q", f.work);
  await f.open("/usage");
  const usage = screen.getByRole("listbox", { name: "利用量" });
  expect(within(usage).getByRole("option", { name: /注文/ })).toBeVisible();
  const socket = f.socket();
  const deliver = socket.send.bind(socket);
  const pending: string[] = [];
  vi.spyOn(socket, "send").mockImplementation((data) => {
    pending.push(data);
  });
  f.request.mockClear();
  await f.connect();
  f.move("q", f.personal);
  await act(async () => f.hub.inbox([], [], ["q"]));
  expect(f.request.mock.calls.filter(([url]) => url === "/api/workspaces")).toHaveLength(1);
  expect(screen.queryAllByRole("option")).toEqual([]);
  expect(document.getElementById("root")).toHaveAttribute("inert");
  await act(async () => pending.splice(0).forEach(deliver));
  expect(screen.getByRole("option", { name: "直近 7 日に AI は動いていません" })).toBeVisible();
  expect(screen.queryAllByRole("option", { name: /注文/ })).toEqual([]);
});

it("購読の受付待ちで切断したら選択と再試行を出し、遅れて届いた受付を無視する", async () => {
  const f = await setup();
  await f.open("/usage");
  const socket = f.socket();
  const deliver = socket.send.bind(socket);
  const send = vi.spyOn(socket, "send").mockImplementationOnce(() => {});
  await f.connect();
  await act(async () => socket.onclose?.());
  expect(screen.getByRole("button", { name: "再試行" })).toBeVisible();
  await act(async () => deliver(send.mock.calls[0]![0]));
  expect(screen.getByRole("button", { name: "個人" })).toBeVisible();
  expect(screen.queryAllByRole("option")).toEqual([]);
});

it("購読の受付が届かなければ ping が届いても待ちを打ち切り、再試行を案内する", async () => {
  const f = await setup();
  await f.open("/usage");
  vi.useFakeTimers();
  vi.spyOn(f.socket(), "send").mockImplementationOnce(() => {});
  await f.connect();
  await act(async () => {
    for (let i = 0; i < 2; i++) {
      await vi.advanceTimersByTimeAsync(20000);
      f.hub.ping();
    }
  });
  expect(document.getElementById("root")).toHaveAttribute("inert");
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(screen.getByRole("button", { name: "再試行" })).toBeVisible();
});

it("初回接続で購読前に移ったプロジェクトは、購読後の確認中も失敗後も利用量に出さず再試行できる", async () => {
  const f = await setup();
  f.seedUsage();
  f.move("q", f.work);
  await f.open("/usage");
  const usage = screen.getByRole("listbox", { name: "利用量" });
  expect(within(usage).getByRole("option", { name: /注文/ })).toBeVisible();
  const socket = f.socket();
  const { release, pending } = pauseResponse();
  let read = 0;
  f.request.mockImplementation(async (url, init) => {
    if (url === "/api/workspaces") {
      if (++read === 1) {
        const before = await f.requestApi(url, init);
        f.move("q", f.personal);
        return before;
      }
      if (read === 2) {
        await pending;
        return new Response(null, { status: 503 });
      }
    }
    return f.requestApi(url, init);
  });
  await f.connect();
  expect(screen.queryAllByRole("option")).toEqual([]);
  expect(document.activeElement).toBe(document.body);
  expect(socket.sent.map((frame) => JSON.parse(frame))).toEqual([
    { op: "subscribe", topic: "inbox", ack: true },
  ]);
  await act(async () => release());
  expect(usage).not.toBeInTheDocument();
  await f.connect();
  expect(screen.getByRole("button", { name: "個人" })).toBeVisible();
  await act(async () => screen.getByRole("button", { name: "再試行" }).click());
  expect(screen.getByRole("option", { name: "直近 7 日に AI は動いていません" })).toBeVisible();
});

it("再接続の購読直後に所属の変更を受けたら、遅れた確認で移動前の利用量を戻さない", async () => {
  const f = await setup();
  f.seedUsage();
  f.move("q", f.work);
  await f.open("/usage");
  await f.connect();
  vi.useFakeTimers();
  f.socket().onclose?.();
  await act(async () => vi.advanceTimersByTimeAsync(500));
  vi.useRealTimers();
  const socket = f.socket();
  let read = 0;
  const { release, pending } = pauseResponse();
  f.request.mockImplementation(async (url, init) => {
    const response = await f.requestApi(url, init);
    if (url === "/api/workspaces" && ++read === 2) await pending;
    return response;
  });
  await f.connect();
  f.move("q", f.personal);
  await f.change();
  expect(screen.getByRole("option", { name: "直近 7 日に AI は動いていません" })).toBeVisible();
  await act(async () => release());
  expect(screen.queryAllByRole("option", { name: /注文/ })).toEqual([]);
  expect(socket.sent.map((frame) => JSON.parse(frame))).toEqual([
    { op: "subscribe", topic: "inbox", ack: true },
  ]);
});

it("所属を再確認している間は古い行とフォーカスを外し、所属が同じときだけ元の操作に戻す", async () => {
  const f = await setup();
  await f.open("/usage");
  await f.connect();
  const usage = await screen.findByRole("listbox", { name: "利用量" });
  expect(usage).toHaveFocus();
  const resume = f.pause("/api/workspaces");
  await f.change();
  expect(screen.queryAllByRole("option")).toEqual([]);
  expect(document.activeElement).toBe(document.body);
  await act(async () => resume());
  expect(usage).toHaveFocus();
  expect(screen.getByRole("option", { name: /予約/ })).toBeVisible();
});

it("表示中の所属に別のプロジェクトが加わると利用量を再集計する", async () => {
  const f = await setup();
  f.seedUsage();
  await f.open("/usage");
  await f.connect();
  const usage = () => within(screen.getByRole("listbox", { name: "利用量" }));
  expect(usage().getByRole("option", { name: "直近 7 日に AI は動いていません" })).toBeVisible();
  f.move("q", f.work);
  await f.change();
  expect(usage().getByRole("option", { name: /注文/ })).toBeVisible();
});

it("表示先変更後の設定の再取得が失敗しても、無効にしたキーは動かない", async () => {
  const f = await setup();
  f.setKeymap();
  await f.open("/");
  const select = () => screen.getByRole("button", { name: "ワークスペース" });
  const toggle = () => press(screen.getByLabelText("一覧のボード"), "<Space>m");
  await screen.findByRole("option", { name: /予約/ });
  toggle();
  fireEvent.click(select());
  f.request.mockImplementation((url, init) =>
    url === "/api/settings"
      ? Promise.resolve(new Response(null, { status: 503 }))
      : f.requestApi(url, init),
  );
  await act(async () => screen.getByRole("button", { name: "個人" }).click());
  await screen.findByRole("option", { name: /注文/ });
  toggle();
  expect(select().textContent).toBe("個人");
});

async function openField(name: RegExp) {
  const settings = await screen.findByRole("listbox", { name: "設定" });
  const row = await within(settings).findByRole("option", { name });
  fireEvent.mouseDown(row);
  fireEvent.keyDown(settings, { key: "Enter" });
}

it("同じ設定画面で他のプロジェクトが外れても編集中の値と選択範囲が残る", async () => {
  const f = await setup();
  f.move("q", f.work);
  await f.open("/settings?project=p");
  await f.connect();
  await openField(/^名前/);
  const field = () => screen.getByRole<HTMLInputElement>("textbox", { name: "名前" });
  fireEvent.change(field(), { target: { value: "未保存の名前" } });
  field().setSelectionRange(1, 3);
  f.move("q", f.personal);
  await f.change();
  await waitFor(() => expect(screen.queryByRole("option", { name: /注文/ })).toBeNull());
  expect(field()).toHaveValue("未保存の名前");
  expect(field()).toHaveFocus();
  expect([field().selectionStart, field().selectionEnd]).toEqual([1, 3]);
});

it("所属の変更が競合して設定から一覧に戻ると、保存したタブで選び直しを案内する", async () => {
  const f = await setup();
  await f.open("/settings?project=p");
  await f.connect();
  await openField(/^ワークスペース/);
  f.move("p", f.other);
  await act(async () => fireEvent.mouseDown(screen.getByRole("menuitemradio", { name: /個人/ })));
  await waitFor(() => expect(location.pathname).toBe("/"));
  expect(screen.getByRole("alert").textContent).toBe(
    "! 所属が変更されました。選び直してください。",
  );
});

it("移動の失敗より先に所属変更が配信されたときも、移動元の一覧へ一度だけ案内を出す", async () => {
  const f = await setup();
  await f.open("/settings?project=p");
  await f.connect();
  await openField(/^ワークスペース/);
  const release = f.pause("/api/projects/p");
  fireEvent.mouseDown(screen.getByRole("menuitemradio", { name: /個人/ }));
  f.move("p", f.other);
  await f.change();
  expect(location.pathname).toBe("/");
  await act(async () => release());
  expect(screen.getByRole("alert").textContent).toBe(
    "! 所属が変更されました。選び直してください。",
  );
});

it("移動の応答を待つ間に表示先を選び直したら、移動の失敗を選び直した先で出さない", async () => {
  const f = await setup();
  await f.open("/settings?project=p");
  await f.connect();
  await openField(/^ワークスペース/);
  const release = f.pause("/api/projects/p");
  fireEvent.mouseDown(screen.getByRole("menuitemradio", { name: /個人/ }));
  f.move("p", f.other);
  fireEvent.click(screen.getByRole("button", { name: "ワークスペース" }));
  await act(async () => screen.getByRole("button", { name: "個人" }).click());
  await act(async () => release());
  expect(screen.getByRole("button", { name: "ワークスペース" }).textContent).toBe("個人");
  expect(screen.queryAllByRole("alert")).toEqual([]);
});

it("同じ所属を確認中の数値欄は自動保存せず、確認が済むと元の編集位置に戻す", async () => {
  const f = await setup();
  await f.open("/settings?project=p");
  await f.connect();
  await openField(/^実装の同時実行/);
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: "実装の同時実行" });
  fireEvent.change(input, { target: { value: "13" } });
  input.setSelectionRange(1, 1);
  const resume = f.pause("/api/workspaces");
  await f.change();
  expect(document.activeElement).toBe(document.body);
  await act(async () => resume());
  expect(input).toHaveFocus();
  expect([input.value, input.selectionStart]).toEqual(["13", 1]);
  expect(f.request.mock.calls.filter(([, init]) => init?.method === "PATCH")).toEqual([]);
});

it("移動が競合した時点で設定を隠し、所属を再確認できなければ再試行を出す", async () => {
  const f = await setup();
  await f.open("/settings?project=p");
  await f.connect();
  await openField(/^ワークスペース/);
  f.move("p", f.other);
  let release!: (value: Response) => void;
  const list = new Promise<Response>((resolve) => {
    release = resolve;
  });
  f.request.mockImplementation((url, init) =>
    url === "/api/workspaces" ? list : f.requestApi(url, init),
  );
  await act(async () => fireEvent.mouseDown(screen.getByRole("menuitemradio", { name: /個人/ })));
  expect(screen.queryAllByRole("option", { name: /予約/ })).toEqual([]);
  await act(async () => release(new Response(null, { status: 503 })));
  expect(screen.getByRole("button", { name: "再試行" })).toBeVisible();
});

it("全体設定のハーネスの入力は最後のプロジェクトが外れても値と選択範囲が残る", async () => {
  const f = await setup();
  await f.open("/settings");
  await f.connect();
  await openField(/^ハーネス /);
  const field = () => screen.getByRole<HTMLInputElement>("textbox", { name: "ハーネス" });
  fireEvent.change(field(), { target: { value: "x/y" } });
  field().setSelectionRange(0, 2);
  f.move("p", f.personal);
  await f.change("p");
  expect(screen.getByRole("option", { name: "プロジェクトはまだありません" })).toBeVisible();
  expect(field()).toHaveFocus();
  expect([field().value, field().selectionStart, field().selectionEnd]).toEqual(["x/y", 0, 2]);
});

it("設定の復元を待つ間に表示先の作成を始めたら、作成中の欄を閉じずに入力を続けられる", async () => {
  const f = await setup();
  f.move("q", f.work);
  await f.open("/settings?project=p");
  await f.connect();
  await openField(/^名前/);
  const resume = f.pause("/api/projects/p");
  f.move("q", f.personal);
  await f.change();
  fireEvent.click(screen.getByRole("button", { name: "ワークスペース" }));
  fireEvent.click(screen.getByRole("button", { name: "ワークスペースを作成" }));
  const name = screen.getByRole("textbox", { name: "名前" });
  fireEvent.change(name, { target: { value: "読書" } });
  await act(async () => resume());
  expect(screen.getByRole("option", { name: "プロジェクト 予約" })).toBeVisible();
  expect(name).toHaveFocus();
  expect(name).toHaveValue("読書");
});

it("登録先の確定前にツリーで設定を選ぶと、所属の再確認後も Enter で設定を開ける", async () => {
  const f = await setup();
  f.move("q", f.work);
  await f.open("/usage");
  await f.connect();
  const tree = () => screen.getByRole("listbox", { name: "sukuna" });
  fireEvent.mouseDown(within(tree()).getByRole("option", { name: /プロジェクトを登録する/ }));
  await act(async () => press(tree(), "<CR>"));
  expect(screen.getByRole("button", { name: "登録先のワークスペース" })).toHaveFocus();
  fireEvent.mouseDown(within(tree()).getByRole("option", { name: /設定/ }));
  f.move("q", f.personal);
  await f.change();
  expect(tree()).toHaveFocus();
  await act(async () => press(tree(), "<CR>"));
  expect(location.pathname).toBe("/settings");
});

it("利用量に戻って登録先を選び直す途中で再集計されても、候補の操作を続けられる", async () => {
  const f = await setup();
  f.seedUsage();
  await f.open("/usage");
  await f.connect();
  const tree = screen.getByRole("listbox", { name: "sukuna" });
  fireEvent.mouseDown(within(tree).getByRole("option", { name: /プロジェクトを登録する/ }));
  await act(async () => press(tree, "<CR>"));
  const target = screen.getByRole("button", { name: "登録先のワークスペース" });
  await act(async () => press(target, "<CR>"));
  press(screen.getByRole("textbox", { name: "プロジェクトのパス" }), "<Esc><C-w>k");
  expect(screen.getByRole("listbox", { name: "利用量" })).toHaveFocus();
  act(() => target.focus());
  fireEvent.click(target);
  const choice = screen.getByRole("button", { pressed: true });
  f.move("q", f.work);
  await f.change();
  expect(
    within(screen.getByRole("listbox", { name: "利用量" })).getByRole("option", { name: /注文/ }),
  ).toBeVisible();
  expect(choice).toHaveFocus();
});

function pauseSave(f: Awaited<ReturnType<typeof setup>>) {
  let release!: (response?: Response) => void;
  const waiting = new Promise<Response | undefined>((resolve) => {
    release = resolve;
  });
  const writes: (BodyInit | null | undefined)[] = [];
  f.request.mockImplementation(async (url, init) => {
    if (init?.method === "PATCH" || init?.method === "PUT") {
      writes.push(init.body);
      const response = await waiting;
      if (response) return response;
    }
    return f.requestApi(url, init);
  });
  return {
    writes,
    release,
    fail: () =>
      release(
        Response.json(
          { error: { code: "invalid_input", message: "設定を修正してください。" } },
          { status: 400 },
        ),
      ),
  };
}

it("別のプロジェクトが繰り返し出入りしても保存待ちの数値を再送せず、失敗を一度通知して書き直せる", async () => {
  const f = await setup();
  f.move("q", f.work);
  await f.open("/settings?project=p");
  await f.connect();
  await openField(/^実装の同時実行/);
  const field = () => screen.getByRole<HTMLInputElement>("textbox", { name: "実装の同時実行" });
  fireEvent.change(field(), { target: { value: "13" } });
  const save = pauseSave(f);
  press(field(), "<CR>");
  for (const destination of [f.personal, f.work, f.personal]) {
    f.move("q", destination);
    await f.change();
    if (destination === f.personal) await f.connect();
  }
  expect(field().readOnly).toBe(true);
  expect(field()).toHaveValue("13");
  press(field(), "<CR>");
  await act(async () => save.fail());
  expect(save.writes).toEqual([JSON.stringify({ implConcurrency: 13 })]);
  expect(screen.getByRole("alert").textContent).toBe("! 設定を修正してください。");
  expect(field()).toHaveValue("13");
  expect(field().readOnly).toBe(false);
  expect(field()).toHaveFocus();
});

it("設定の再表示後に名前の保存が成功すると、配信がなくても保存した名前に替わる", async () => {
  const f = await setup();
  f.move("q", f.work);
  await f.open("/settings?project=p");
  await f.connect();
  await openField(/^名前/);
  const field = screen.getByRole("textbox", { name: "名前" });
  fireEvent.change(field, { target: { value: "new-name" } });
  const save = pauseSave(f);
  press(field, "<CR>");
  f.move("q", f.personal);
  await f.change();
  await act(async () => save.release());
  expect(screen.getByRole("option", { name: "名前 new-name" })).toBeVisible();
  expect(screen.queryAllByRole("textbox", { name: "名前" })).toEqual([]);
});

it("全体設定の保存が遅れて失敗しても後から選んだ作成欄を閉じず、ハーネスの入力を残す", async () => {
  const f = await setup();
  await f.open("/settings");
  await f.connect();
  await openField(/^ハーネス /);
  const field = screen.getByRole("textbox", { name: "ハーネス" });
  fireEvent.change(field, { target: { value: "x/y" } });
  const save = pauseSave(f);
  press(field, "<CR>");
  fireEvent.click(screen.getByRole("button", { name: "ワークスペース" }));
  fireEvent.click(screen.getByRole("button", { name: "ワークスペースを作成" }));
  const name = screen.getByRole("textbox", { name: "名前" });
  fireEvent.change(name, { target: { value: "読書" } });
  await act(async () => save.fail());
  expect(name).toHaveFocus();
  expect(field).toHaveValue("x/y");
  expect(screen.getByRole("alert").textContent).toBe("! 設定を修正してください。");
});

it("設定の再表示後もプロバイダーを保存中はモデルも重ねて変更できず、失敗を通知する", async () => {
  const f = await setup();
  f.move("q", f.work);
  await f.open("/settings?project=p");
  await f.connect();
  await openField(/^プロバイダー /);
  const save = pauseSave(f);
  fireEvent.mouseDown(screen.getByRole("menuitemradio", { name: /Codex/ }));
  f.move("q", f.personal);
  await f.change();
  await openField(/^モデル /);
  expect(screen.queryAllByRole("menu")).toEqual([]);
  await act(async () => save.fail());
  expect(screen.getByRole("alert").textContent).toBe("! 設定を修正してください。");
  expect(screen.getByRole("option", { name: "プロバイダー Claude Code" })).toBeVisible();
});

it.each(["成功", "失敗"])(
  "所属の再確認中に保存が%sしてから別のプロジェクトが外れても、応答の結果が残る",
  async (result) => {
    const f = await setup();
    f.move("q", f.work);
    await f.open("/settings?project=p");
    await f.connect();
    await openField(/^名前/);
    const field = screen.getByRole("textbox", { name: "名前" });
    fireEvent.change(field, { target: { value: "saved" } });
    const save = pauseSave(f);
    press(field, "<CR>");
    const resume = f.pause("/api/workspaces");
    f.move("q", f.personal);
    await f.change();
    await act(async () => (result === "成功" ? save.release() : save.fail()));
    await act(async () => resume());
    if (result === "成功") {
      expect(screen.getByRole("option", { name: "名前 saved" })).toBeVisible();
      expect(screen.queryAllByRole("textbox", { name: "名前" })).toEqual([]);
    } else {
      expect(screen.getByRole("alert").textContent).toBe("! 設定を修正してください。");
      expect(screen.getByRole("textbox", { name: "名前" })).toHaveValue("saved");
    }
  },
);

it("別の画面を自分で開いた後は設定の保存失敗を通知しない", async () => {
  const f = await setup();
  await f.open("/settings?project=p");
  await f.connect();
  await openField(/^名前/);
  const field = screen.getByRole("textbox", { name: "名前" });
  fireEvent.change(field, { target: { value: "stale" } });
  const save = pauseSave(f);
  press(field, "<CR>");
  await act(async () => {
    history.pushState({ sukunaDepth: 1, workspaceId: f.work }, "", "/usage");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await act(async () => save.fail());
  expect(screen.getByRole("listbox", { name: "利用量" })).toBeVisible();
  expect(screen.queryAllByRole("alert")).toEqual([]);
});

it("全体設定を保存中に作成欄へ移り、最後のプロジェクトが外れても、作成欄と失敗した設定値を保つ", async () => {
  const f = await setup();
  await f.open("/settings");
  await f.connect();
  await openField(/^ハーネス /);
  const field = screen.getByRole("textbox", { name: "ハーネス" });
  fireEvent.change(field, { target: { value: "x/y" } });
  const save = pauseSave(f);
  press(field, "<CR>");
  fireEvent.click(screen.getByRole("button", { name: "ワークスペース" }));
  fireEvent.click(screen.getByRole("button", { name: "ワークスペースを作成" }));
  fireEvent.change(screen.getByRole("textbox", { name: "名前" }), { target: { value: "読書" } });
  f.move("p", f.personal);
  await f.change("p");
  await act(async () => save.fail());
  expect(screen.getByRole("textbox", { name: "名前" })).toHaveFocus();
  expect(screen.getByRole("textbox", { name: "ハーネス" })).toHaveValue("x/y");
  expect(screen.getByRole("alert").textContent).toBe("! 設定を修正してください。");
});

it("同時実行の増分をまとめて保存する前に別のプロジェクトが外れても、元の値での再送を防いで失敗を通知する", async () => {
  const f = await setup();
  f.move("q", f.work);
  await f.open("/settings?project=p");
  await f.connect();
  const list = () => screen.getByRole("listbox", { name: "設定" });
  const row = () => within(list()).getByRole("option", { name: /^実装の同時実行/ });
  const save = pauseSave(f);
  fireEvent.mouseDown(row());
  press(list(), "<C-a>");
  f.move("q", f.personal);
  await f.change();
  expect(row().textContent).toBe("実装の同時実行  6 件まで");
  fireEvent.mouseDown(row());
  press(list(), "<C-x><CR>");
  await act(async () => save.fail());
  expect(save.writes).toEqual([JSON.stringify({ implConcurrency: 6 })]);
  expect(screen.getByRole("alert").textContent).toBe("! 設定を修正してください。");
  expect(row().textContent).toBe("実装の同時実行  5 件まで");
});
