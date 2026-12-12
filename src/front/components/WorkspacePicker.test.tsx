import { act, fireEvent, render, screen } from "@testing-library/react";
import { it, expect, vi } from "vite-plus/test";
import { BufferController } from "../buffer/controller";
import { Layout } from "../buffer/Layout";
import { createWorkspaceStore } from "../lib/workspaces/store";
import { createProjectSettingsApi } from "../lib/project-settings-api";
import { attachScreenMessages } from "../shell/MessagesWindow";
import { ChooseWorkspace, registerWorkspaceControls } from "./WorkspacePicker";

import { Buffer } from "../buffer/Buffer";
import { Board } from "./board/Board";
const board = <Board label="一覧のボード" viewName="inbox" posKey="/:main:inbox" columns={[]} />;

function pendingResult<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { resolve, reject, promise };
}

it.each(["再試行後に成功", "履歴で戻った後に失敗"])(
  "未選択画面で作成が%sしても、表示先を変えず、名前の編集と選択を再開できる",
  async (outcome) => {
    const spaces = [
      { id: "a", name: "仕事", projectIds: [] },
      { id: "b", name: "個人", projectIds: [] },
    ];
    const sending = pendingResult<(typeof spaces)[number]>();
    const create = vi.fn(() => sending.promise);
    const list = vi.fn(async () => spaces.slice());
    const retry = outcome === "再試行後に成功";
    if (retry) list.mockRejectedValueOnce(new Error("取得失敗"));
    const store = createWorkspaceStore({
      storage: { getItem: () => null, setItem: () => {} },
      display: () => {},
      api: { list, create, homeTerminal: async () => false, contains: async () => true },
    });
    await store.open("/");
    render(<ChooseWorkspace store={store} retry={() => void store.open("/")} />);
    fireEvent.click(screen.getByRole("button", { name: "ワークスペースを作成" }));
    const name = () => screen.getByRole("textbox", { name: "名前" });
    fireEvent.change(name(), { target: { value: "読書会" } });
    fireEvent.click(screen.getByRole("button", { name: "作成" }));
    if (retry) await act(async () => screen.getByRole("button", { name: "再試行" }).click());
    else await act(async () => store.open("/help"));
    fireEvent.click(screen.getByRole("button", { name: "作成" }));
    expect(create.mock.calls).toEqual([["読書会"]]);
    await act(async () => {
      if (retry) {
        const space = { id: "c", name: "読書会", projectIds: [] };
        spaces.push(space);
        sending.resolve(space);
      } else sending.reject(new Error("この名前は使用中です。"));
    });
    expect(name()).toBeEnabled();
    expect(store.snapshot().selected).toBeNull();
    fireEvent.keyDown(name(), { key: "Escape" });
    await act(async () => screen.getByRole("button", { name: "個人" }).click());
    expect(store.snapshot().selected?.name).toBe("個人");
  },
);

async function setup(beforeCreate?: () => Promise<void>) {
  const a = { id: "a", name: "仕事", projectIds: ["p"] };
  const b = { id: "b", name: "個人", projectIds: [] };
  const spaces = [a, b];
  const controller = new BufferController();
  const store = createWorkspaceStore({
    storage: { getItem: () => "a", setItem: () => {} },
    display: () => controller.closePrompt(),
    api: {
      list: async () => spaces.slice(),
      homeTerminal: async () => false,
      contains: async () => true,
      create: async (name) => {
        await beforeCreate?.();
        const space = { id: "c", name, projectIds: [] };
        spaces.push(space);
        return space;
      },
    },
  });
  await store.open("/");
  const request = vi.fn<typeof fetch>(async () =>
    Response.json({ entries: [], repository: false, status: "listed", truncated: false }),
  );
  registerWorkspaceControls(controller, store, createProjectSettingsApi(request));
  const view = render(
    <Layout controller={controller} tree={<div>ツリー</div>} main={<div>一覧</div>} />,
  );
  return { store, controller, request, spaces, view };
}

it("ツリーを閉じてもステータス行に現在名を残し、Space w で候補を開いて選べる", async () => {
  const { controller, store } = await setup();
  act(() => controller.toggleTree());
  expect(screen.getByRole("status").textContent).toBe("NORMAL仕事");
  const entry = controller.entries().find((row) => row.keys === "<Space>w");
  if (!entry?.to || !("action" in entry.to)) throw new Error("Space w がありません");
  const { action } = entry.to;
  await act(async () => controller.run(action));
  const current = screen.getByRole("button", { pressed: true });
  expect(current).toHaveFocus();
  fireEvent.keyDown(current, { key: "j" });
  const next = screen.getByRole("button", { name: "個人" });
  expect(next).toHaveFocus();
  await act(async () => next.click());
  expect([store.snapshot().selected?.id, controller.snapshot().treeOpen]).toEqual(["b", false]);
});
it("登録先の確定までパスを補完せず、入力後にワークスペースを作成してもパスと表示先を保つ", async () => {
  const { controller, store, request } = await setup();
  act(() => controller.options.workspace?.register());
  const target = screen.getByRole("button", { name: "登録先のワークスペース" });
  expect(target).toHaveFocus();
  expect(screen.getByRole("status").textContent).toBe("NORMAL表示中 仕事");
  expect(screen.getByPlaceholderText("登録先を確定すると入力できます")).toBeDisabled();
  expect(request.mock.calls).toEqual([]);
  await act(async () => {
    fireEvent.keyDown(target, { key: "Tab" });
  });
  const path = screen.getByRole("textbox", { name: "プロジェクトのパス" });
  expect(path).toHaveFocus();
  expect(screen.getByRole("button", { name: "登録する" })).toBeDisabled();
  await act(async () => controller.replacePromptText("/work/new"));
  expect(screen.getByRole("button", { name: "登録する" })).toBeEnabled();
  fireEvent.click(target);
  expect(screen.getByRole("button", { name: "登録する" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "ワークスペースを作成" }));
  expect(screen.getByRole("status").textContent).toBe("INSERT表示中 仕事");
  fireEvent.change(screen.getByRole("textbox", { name: "名前" }), { target: { value: "読書会" } });
  await act(async () => screen.getByRole("button", { name: "作成" }).click());
  expect(target.textContent).toBe("読書会");
  expect(path.textContent).toBe("/work/new");
  expect(store.snapshot().selected?.id).toBe("a");
  expect(screen.getByRole("status").textContent).toBe("INSERT表示中 仕事");
});

it("確認とワークスペース作成の入力を重ねず、y を入力しても取り下げない", async () => {
  const { controller } = await setup();
  const withdraw = vi.fn();
  const confirm = () =>
    controller.confirm("取り下げますか?", { window: "main", view: "inbox", line: 0 }, withdraw);
  act(() => {
    confirm();
  });
  fireEvent.click(screen.getByRole("button", { name: "ワークスペース" }));
  fireEvent.click(screen.getByRole("button", { name: "ワークスペースを作成" }));
  const name = screen.getByRole("textbox", { name: "名前" });
  expect(controller.snapshot().confirmation).toBeNull();
  act(() => {
    confirm();
  });
  fireEvent.keyDown(name, { key: "y" });
  expect([withdraw.mock.calls, screen.getByRole("status").textContent]).toEqual([[], "INSERT仕事"]);
  fireEvent.keyDown(name, { key: "Escape" });
  expect(screen.getByRole("status").textContent).toBe("NORMAL仕事");
});
it("作成待ちに別の画面を開いたら候補のみを追加し表示先を変更しない", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { store } = await setup(() => pending);
  fireEvent.click(screen.getByRole("button", { name: "ワークスペース" }));
  fireEvent.click(screen.getByRole("button", { name: "ワークスペースを作成" }));
  fireEvent.change(screen.getByRole("textbox", { name: "名前" }), { target: { value: "読書会" } });
  fireEvent.click(screen.getByRole("button", { name: "作成" }));
  await act(async () => store.navigate("/help", () => {}));
  await act(async () => release());
  expect([store.snapshot().spaces.map((s) => s.name), store.snapshot().selected?.name]).toEqual([
    ["仕事", "個人", "読書会"],
    "仕事",
  ]);
});
it("別の所属の保存中と登録先の選び直し中は、入力を保って送信を止める", async () => {
  const { store, controller, request } = await setup();
  let fail!: (error: Error) => void;
  const pending = new Promise<string>((_, reject) => {
    fail = reject;
  });
  act(() => controller.options.workspace?.register());
  const target = screen.getByRole("button", { name: "登録先のワークスペース" });
  await act(async () => fireEvent.keyDown(target, { key: "Enter" }));
  await act(async () => controller.replacePromptText("/repo"));
  const saving = store.save("a", () => pending);
  await act(async () => controller.submitPrompt("/repo"));
  expect(controller.snapshot().notice).toEqual({
    kind: "error",
    message: "登録か移動の保存中です。保存後にもう一度お試しください。",
  });
  const path = screen.getByRole("textbox", { name: "プロジェクトのパス" });
  expect(path.textContent).toBe("/repo");
  await act(async () => {
    fail(new Error("移動できませんでした。"));
    await expect(saving).rejects.toThrow("移動できませんでした。");
  });
  fireEvent.click(target);
  await act(async () => controller.submitPrompt("/repo", true));
  expect([
    request.mock.calls.filter((args) => args[0] === "/api/projects"),
    path.textContent,
  ]).toEqual([[], "/repo"]);
  fireEvent.keyDown(target, { key: "Escape" });
  expect(screen.getByRole("button", { name: "登録する" })).toBeEnabled();
});

it("移動の保存中は登録欄を開かず、保存後に操作し直すよう知らせる", async () => {
  const { store, controller, spaces } = await setup();
  const saving = store.save("b", async () => {
    spaces[0] = { ...spaces[0], projectIds: [] };
    spaces[1] = { ...spaces[1], projectIds: ["p"] };
    return "p";
  });
  act(() => controller.options.workspace?.register());
  const { prompt, notice } = controller.snapshot();
  await act(async () => saving);
  expect([store.snapshot().selected?.id, prompt, notice]).toEqual([
    "b",
    null,
    { kind: "error", message: "登録か移動の保存中です。保存後にもう一度お試しください。" },
  ]);
});
it("別タブから同じ所属に追加されても登録先とパスを保ち、表示を切り替えたときに破棄する", async () => {
  const { store, controller, spaces, request } = await setup();
  act(() => controller.options.workspace?.register());
  fireEvent.click(screen.getByRole("button", { name: "登録先のワークスペース" }));
  await act(async () => screen.getByRole("button", { name: "個人" }).click());
  await act(async () => controller.replacePromptText("/work/new"));
  spaces[0] = { ...spaces[0], projectIds: ["p", "another"] };
  await act(async () =>
    store.receive({
      topic: "inbox",
      type: "changed",
      seq: 1,
      payload: { project_ids: ["another"] },
    }),
  );
  expect([
    screen.getByRole("button", { name: "登録先のワークスペース" }).textContent,
    screen.getByRole("textbox", { name: "プロジェクトのパス" }).textContent,
    request.mock.calls.filter(([path]) => path === "/api/projects"),
  ]).toEqual(["個人", "/work/new", []]);
  await act(async () => store.select("b"));
  expect(controller.snapshot().prompt).toBeNull();
});

it("作成の失敗直後は名前を残し、画面移動で閉じて再度 Space w を押したら候補から始める", async () => {
  const { controller } = await setup(async () => {
    throw new Error("この名前は使用中です。");
  });
  await act(async () => controller.run("workspace.select"));
  const create = () =>
    fireEvent.click(screen.getByRole("button", { name: "ワークスペースを作成" }));
  create();
  fireEvent.change(screen.getByRole("textbox", { name: "名前" }), { target: { value: "読書会" } });
  await act(async () => screen.getByRole("button", { name: "作成" }).click());
  expect(screen.getByRole("alert").textContent).toBe("この名前は使用中です。");
  expect(screen.getByRole("textbox", { name: "名前" })).toHaveValue("読書会");
  act(() => controller.changeScreen("/help"));
  await act(async () => controller.run("workspace.select"));
  expect(screen.getByRole("button", { pressed: true })).toHaveFocus();
  create();
  expect(screen.getByRole("textbox", { name: "名前" })).toHaveValue("");
  expect(screen.queryByRole("alert")).toBeNull();
});

async function reloadingForm(beforeCreate?: () => Promise<void>, main = <div>一覧</div>) {
  const spaces = [
    { id: "a", name: "仕事", projectIds: ["p", "q"] },
    { id: "b", name: "個人", projectIds: [] },
  ];
  const request = vi.fn<typeof fetch>(async () =>
    Response.json({ entries: [], repository: false, status: "listed", truncated: false }),
  );
  const api = createProjectSettingsApi(request);
  let controller: BufferController;
  let controls: ReturnType<typeof registerWorkspaceControls>;
  let messages: ReturnType<typeof attachScreenMessages>;
  let ui: ReturnType<typeof render>;
  const list = vi.fn(async () => spaces.slice());
  const store = createWorkspaceStore({
    storage: { getItem: () => "a", setItem: () => {} },
    api: {
      list,
      homeTerminal: async () => false,
      contains: async () => true,
      create: async (name) => {
        await beforeCreate?.();
        const space = { id: "c", name, projectIds: [] };
        spaces.push(space);
        return space;
      },
    },
    display(next) {
      const draft = next?.sameScreen ? controls.take() : undefined;
      const history = messages?.history();
      controls?.();
      messages?.stop();
      controller?.closePrompt();
      ui?.unmount();
      if (!next) return;
      controller = new BufferController();
      messages = attachScreenMessages(controller, () => 0, next, history);
      controls = registerWorkspaceControls(controller, store, api, draft);
      ui = render(<Layout controller={controller} tree={<div>ツリー</div>} main={main} />);
    },
  });
  await store.open("/");
  return {
    store,
    spaces,
    list,
    request,
    controller: () => controller,
    async drop(this: void, project: string) {
      spaces[0] = {
        ...spaces[0]!,
        projectIds: spaces[0]!.projectIds.filter((id) => id !== project),
      };
      const before = controller;
      await act(async () => store.reconnect());
      expect(controller).not.toBe(before);
    },
  };
}

it.each(["失敗", "配信と競合"])(
  "作成後の候補取得が%sしても、登録先に作成した名前を表示し、その ID と入力済みのパスを送る",
  async (result) => {
    const { store, request, controller, list, spaces, drop } = await reloadingForm();
    act(() => controller().options.workspace?.register());
    const target = () => screen.getByRole("button", { name: "登録先のワークスペース" });
    fireEvent.click(target());
    await act(async () => screen.getByRole("button", { name: "個人" }).click());
    await act(async () => controller().replacePromptText("/work/new"));
    fireEvent.click(target());
    fireEvent.click(screen.getByRole("button", { name: "ワークスペースを作成" }));
    fireEvent.change(screen.getByRole("textbox", { name: "名前" }), {
      target: { value: "読書会" },
    });
    const first = pendingResult<typeof spaces>();
    if (result === "失敗") list.mockRejectedValueOnce(new Error("取得失敗"));
    else list.mockReturnValueOnce(first.promise);
    await act(async () => screen.getByRole("button", { name: "作成" }).click());
    if (result === "配信と競合") {
      const latest = pendingResult<typeof spaces>();
      list.mockReturnValueOnce(latest.promise);
      const refresh = store.receive({
        topic: "inbox",
        type: "changed",
        seq: 1,
        payload: { project_ids: [] },
      });
      await act(async () => first.resolve(spaces.slice()));
      expect(target().textContent).toBe("読書会");
      await act(async () => {
        latest.resolve(spaces.slice());
        await refresh;
      });
    }
    expect(target().textContent).toBe("読書会");
    expect(store.snapshot().selected?.name).toBe("仕事");
    await drop("q");
    expect(target().textContent).toBe("読書会");
    await act(async () => screen.getByRole("button", { name: "登録する" }).click());
    expect(
      request.mock.calls.filter(([url]) => url === "/api/projects").map(([, init]) => init?.body),
    ).toEqual([JSON.stringify({ path: "/work/new", workspaceId: "c" })]);
  },
);

it("所属の再確認で登録先が消えたら、ボタンでもキーでもその先に登録できない", async () => {
  const { store, controller, spaces, request } = await reloadingForm();
  act(() => controller().options.workspace?.register());
  fireEvent.click(screen.getByRole("button", { name: "登録先のワークスペース" }));
  await act(async () => screen.getByRole("button", { name: "個人" }).click());
  await act(async () => controller().replacePromptText("/work/new"));
  spaces.pop();
  await act(async () => store.refresh());
  expect(screen.getByRole("button", { name: "登録する" })).toBeDisabled();
  await act(async () => controller().submitPrompt("/work/new"));
  expect(request.mock.calls.filter(([url]) => url === "/api/projects")).toEqual([]);
});

it("同じ一覧で別のプロジェクトが外れたら登録先と未送信のパスを保ち、取り消すと復元しない", async () => {
  const { store, spaces, request, controller } = await reloadingForm();
  act(() => controller().options.workspace?.register());
  fireEvent.click(screen.getByRole("button", { name: "登録先のワークスペース" }));
  await act(async () => screen.getByRole("button", { name: "個人" }).click());
  await act(async () => controller().replacePromptText("/work/new"));
  spaces[0] = { ...spaces[0]!, projectIds: ["q"] };
  spaces[1] = { ...spaces[1]!, projectIds: ["p"] };
  await act(async () =>
    store.receive({ topic: "inbox", type: "changed", seq: 1, payload: { project_ids: ["p"] } }),
  );
  expect([
    screen.getByRole("button", { name: "登録先のワークスペース" }).textContent,
    screen.getByRole("textbox", { name: "プロジェクトのパス" }).textContent,
    request.mock.calls.filter(([path]) => path === "/api/projects"),
  ]).toEqual(["個人", "/work/new", []]);
  expect(screen.getByRole("textbox", { name: "プロジェクトのパス" })).toHaveFocus();
  expect(screen.getByRole("button", { name: "登録する" })).toBeEnabled();
  act(() => controller().closePrompt());
  spaces[0] = { ...spaces[0]!, projectIds: [] };
  await act(async () => store.refresh());
  expect(controller().snapshot().prompt).toBeNull();
});

it("登録の送信前後に別プロジェクトが外れても一度だけ送り、失敗の理由と入力を残す", async () => {
  const { request, controller, drop } = await reloadingForm();
  act(() => controller().options.workspace?.register());
  fireEvent.click(screen.getByRole("button", { name: "登録先のワークスペース" }));
  await act(async () => screen.getByRole("button", { name: "個人" }).click());
  await act(async () => controller().replacePromptText("/work/new"));
  let finish!: (response: Response) => void;
  request.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "登録する" }));
  await drop("p");
  expect(screen.getByRole("button", { name: "登録する" })).toBeDisabled();
  await act(async () => controller().submitPrompt("/work/new"));
  await act(async () =>
    finish(Response.json({ error: { message: "パスがありません: /work/new" } }, { status: 400 })),
  );
  await drop("q");
  expect([
    screen.getByRole("button", { name: "登録先のワークスペース" }).textContent,
    screen.getByRole("textbox", { name: "プロジェクトのパス" }).textContent,
    screen.getByRole("alert").textContent,
    request.mock.calls
      .filter(([path]) => path === "/api/projects")
      .map(([, options]) => options?.body),
  ]).toEqual([
    "個人",
    "/work/new",
    "! パスがありません: /work/new",
    [JSON.stringify({ path: "/work/new", workspaceId: "b" })],
  ]);
  expect(screen.getByRole("button", { name: "登録する" })).toBeEnabled();
});

it.each(["登録先のワークスペース", "ワークスペース"])(
  "%s で作成を送信し、送信中と失敗後に別プロジェクトが外れても再試行で作成先を選ぶ",
  async (label) => {
    let fail!: (error: Error) => void;
    const creating = vi
      .fn(async () => {})
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            fail = reject;
          }),
      );
    const { controller, drop, store } = await reloadingForm(creating);
    const register = label === "登録先のワークスペース";
    if (register) {
      act(() => controller().options.workspace?.register());
      await act(async () =>
        fireEvent.keyDown(screen.getByRole("button", { name: label }), { key: "Enter" }),
      );
      await act(async () => controller().replacePromptText("/work/new"));
    }
    fireEvent.click(screen.getByRole("button", { name: label }));
    fireEvent.click(screen.getByRole("button", { name: "ワークスペースを作成" }));
    const input = () => screen.getByRole("textbox", { name: "名前" });
    fireEvent.change(input(), { target: { value: "読書会" } });
    fireEvent.click(screen.getByRole("button", { name: "作成" }));
    await drop("p");
    expect(screen.getByRole("button", { name: "作成" })).toBeDisabled();
    if (register) expect(screen.getByRole("button", { name: "登録する" })).toBeDisabled();
    await act(async () => fail(new Error("この名前は使用中です。")));
    await drop("q");
    expect(input()).toHaveValue("読書会");
    expect(screen.getByRole("alert").textContent).toBe("この名前は使用中です。");
    fireEvent.change(input(), { target: { value: "読書会2" } });
    await act(async () => screen.getByRole("button", { name: "作成" }).click());
    expect([
      creating.mock.calls,
      screen.getByRole("button", { name: label }).textContent,
      store.snapshot().selected?.name,
    ]).toEqual([[[], []], "読書会2", register ? "仕事" : "読書会2"]);
    if (register)
      expect(screen.getByRole("textbox", { name: "プロジェクトのパス" }).textContent).toBe(
        "/work/new",
      );
  },
);

it("初回の選択を閉じるとショートカットの案内を出さず、候補を開くボタンに戻す", async () => {
  const { store } = await setup();
  const ui = render(<ChooseWorkspace store={store} retry={vi.fn()} />);
  const button = ui.container.querySelector("button")!;
  fireEvent.keyDown(screen.getByRole("button", { name: "仕事" }), { key: "Escape" });
  expect(button).toHaveFocus();
  expect(button.parentElement?.textContent).toBe("ワークスペース選んでください");
});

it("登録先の確定前に表示先の候補を閉じると、元の登録先に戻って確定と取り消しができる", async () => {
  const { controller } = await setup();
  act(() => controller.options.workspace?.register());
  const target = screen.getByRole("button", { name: "登録先のワークスペース" });
  const menu = screen.getByRole("button", { name: "ワークスペース" });
  fireEvent.click(menu);
  fireEvent.keyDown(screen.getByRole("button", { pressed: true }), { key: "Escape" });
  expect(target).toHaveFocus();
  expect(screen.getByRole("status").textContent).toBe("NORMAL表示中 仕事");
  act(() => menu.focus());
  fireEvent.click(menu);
  fireEvent.click(screen.getByRole("button", { pressed: true }));
  expect(target).toHaveFocus();
  await act(async () => fireEvent.keyDown(target, { key: "Enter" }));
  const path = screen.getByRole("textbox", { name: "プロジェクトのパス" });
  expect(path).toHaveFocus();
  fireEvent.keyDown(path, { key: "Escape" });
  expect(screen.getByText(/^Enter 登録する/).textContent).toBe(
    "Enter 登録する　Esc 閉じる (書きかけは捨てる)",
  );
});

it("作成欄への入力中にボードを読み終えてもフォーカスを保ち、ボードを選んだら作成をやめる", async () => {
  const { controller, view } = await setup();
  fireEvent.click(screen.getByRole("button", { name: "ワークスペース" }));
  fireEvent.click(screen.getByRole("button", { name: "ワークスペースを作成" }));
  const name = screen.getByRole("textbox", { name: "名前" });
  expect(name).toHaveFocus();
  view.rerender(<Layout controller={controller} tree={<div>ツリー</div>} main={board} />);
  expect(name).toHaveFocus();
  const main = screen.getByLabelText("一覧のボード");
  act(() => main.focus());
  expect(screen.getByRole("button", { name: "ワークスペース", expanded: false })).toBeEnabled();
  expect(screen.getByRole("status").textContent).toBe("NORMAL仕事");
});

it("登録欄を残したまま主のウィンドウへ戻ると、そちらの確認に答えられる", async () => {
  const { controller, view } = await setup();
  view.rerender(<Layout controller={controller} tree={<div>ツリー</div>} main={board} />);
  act(() => controller.options.workspace?.register());
  const target = screen.getByRole("button", { name: "登録先のワークスペース" });
  await act(async () => fireEvent.keyDown(target, { key: "Enter" }));
  const path = screen.getByRole("textbox", { name: "プロジェクトのパス" });
  fireEvent.keyDown(path, { key: "Escape" });
  fireEvent.keyDown(path, { key: "w", ctrlKey: true });
  fireEvent.keyDown(path, { key: "k" });
  const main = screen.getByLabelText("一覧のボード");
  expect(main).toHaveFocus();
  const withdraw = vi.fn();
  act(() => {
    controller.confirm("取り下げますか?", controller.context("main"), withdraw);
  });
  await act(async () => fireEvent.keyDown(main, { key: "y" }));
  expect(withdraw.mock.calls).toEqual([[]]);
  expect(target).toBeEnabled();
});

it("登録先で送信中の名前を左上から重ねて送れず、成功したら登録先だけに反映する", async () => {
  const pending = pendingResult<void>();
  const send = vi.fn(() => pending.promise);
  const { controller, store } = await setup(send);
  act(() => controller.options.workspace?.register());
  const submit = (label: string, text: string) => {
    fireEvent.click(screen.getByRole("button", { name: label }));
    fireEvent.click(screen.getByRole("button", { name: "ワークスペースを作成" }));
    const input = screen
      .getAllByRole("textbox", { name: "名前" })
      .find((field) => !field.hasAttribute("disabled"))!;
    fireEvent.change(input, { target: { value: text } });
    fireEvent.submit(input.closest("form")!);
  };
  submit("登録先のワークスペース", "読書会");
  submit("ワークスペース", " 読書会 ");
  expect(send.mock.calls).toEqual([[]]);
  await act(async () => pending.resolve());
  expect(screen.getByRole("button", { name: "登録先のワークスペース" }).textContent).toBe("読書会");
  expect(store.snapshot().selected?.name).toBe("仕事");
});

it("左上の案内は表示先を選ぶキーの変更と無効化に追従する", async () => {
  const { controller } = await setup();
  let notify!: () => void;
  let disabled = false;
  controller.options.keymap = {
    subscribe: (changed) => {
      notify = changed;
      return () => {};
    },
    save: vi.fn(),
    load: async () => ({
      version: 1,
      entries: [
        { context: "normal", keys: "<Space>w", to: null },
        {
          context: "normal",
          keys: "<Space>p",
          to: disabled ? null : { action: "workspace.select" },
        },
      ],
    }),
  };
  let stop!: () => void;
  await act(async () => {
    stop = controller.start();
  });
  const label = () =>
    screen.getByRole("button", { name: "ワークスペース" }).parentElement?.textContent;
  expect(label()).toBe("ワークスペースSpace p仕事");
  disabled = true;
  await act(async () => notify());
  expect(label()).toBe("ワークスペース仕事");
  stop();
});

it("所属から別のプロジェクトが外れたら Vim の検索履歴を引き継がない", async () => {
  const { drop } = await reloadingForm(
    undefined,
    <Buffer onReady={() => {}} side="main" lines={[{ kind: "text", text: "顧客" }]} />,
  );
  const search = () => {
    const buffer = document.querySelector(".cm-content")!;
    fireEvent.keyDown(buffer, { key: "/" });
    return document.querySelector<HTMLInputElement>(".cm-vim-panel input")!;
  };
  const input = search();
  input.value = "client-abc-123";
  fireEvent.keyUp(input, { key: "3" });
  fireEvent.keyDown(input, { key: "Enter", keyCode: 13, which: 13 });
  const recall = () => {
    const field = search();
    fireEvent.keyDown(field, { key: "ArrowUp", keyCode: 38, which: 38 });
    fireEvent.keyUp(field, { key: "ArrowUp", keyCode: 38, which: 38 });
    return field.value;
  };
  expect(document.querySelector(".cm-vim-panel input")).toBeNull();
  await drop("q");
  expect(recall()).toBe("");
});

it("登録先の初回確定前に一覧を操作して戻っても、選んだらパスの入力に移る", async () => {
  const { controller, view } = await setup();
  view.rerender(<Layout controller={controller} tree={<div>ツリー</div>} main={board} />);
  act(() => controller.options.workspace?.register());
  act(() => screen.getByLabelText("一覧のボード").focus());
  const target = screen.getByRole("button", { name: "登録先のワークスペース" });
  act(() => target.focus());
  fireEvent.click(target);
  await act(async () => screen.getByRole("button", { name: "個人" }).click());
  expect(screen.getByRole("textbox", { name: "プロジェクトのパス" })).toHaveFocus();
});

it("登録ボタンへ Tab で移ったまま別のプロジェクトが外れても、登録ボタンに戻る", async () => {
  const { controller, drop } = await reloadingForm();
  act(() => controller().options.workspace?.register());
  const target = screen.getByRole("button", { name: "登録先のワークスペース" });
  await act(async () => fireEvent.keyDown(target, { key: "Enter" }));
  await act(async () => controller().replacePromptText("/work/new"));
  const submit = () => screen.getByRole("button", { name: "登録する" });
  fireEvent.keyDown(screen.getByRole("textbox", { name: "プロジェクトのパス" }), { key: "Tab" });
  expect(submit()).toHaveFocus();
  await drop("q");
  expect(submit()).toHaveFocus();
  expect(screen.getByRole("status").textContent).toBe("INSERT表示中 仕事");
});

it("登録先を確定した後は、表示先の選択を取り消すと直前に操作した登録先ボタンへ戻る", async () => {
  const { controller } = await setup();
  act(() => controller.options.workspace?.register());
  const target = screen.getByRole("button", { name: "登録先のワークスペース" });
  await act(async () => fireEvent.keyDown(target, { key: "Enter" }));
  const menu = screen.getByRole("button", { name: "ワークスペース" });
  act(() => target.focus());
  act(() => menu.focus());
  fireEvent.click(menu);
  fireEvent.keyDown(screen.getByRole("button", { pressed: true }), { key: "Escape" });
  expect(target).toHaveFocus();
  expect(screen.getByRole("status").textContent).toBe("NORMAL表示中 仕事");
});

it("登録先を確定した後に別のプロジェクトが外れても、選び直している登録先と主のウィンドウの操作を保つ", async () => {
  const { controller, drop } = await reloadingForm(undefined, board);
  act(() => controller().options.workspace?.register());
  const target = () => screen.getByRole("button", { name: "登録先のワークスペース" });
  await act(async () => fireEvent.keyDown(target(), { key: "Enter" }));
  act(() => target().focus());
  await drop("q");
  expect(target()).toHaveFocus();
  act(() => controller().focus("main"));
  await drop("p");
  expect(screen.getByLabelText("一覧のボード")).toHaveFocus();
});

it("登録先で確定前に移動した候補は、再表示されても同じ候補のまま確定してパスへ移る", async () => {
  const { controller, drop, spaces } = await reloadingForm();
  act(() => controller().options.workspace?.register());
  const target = () => screen.getByRole("button", { name: "登録先のワークスペース" });
  fireEvent.keyDown(target(), { key: "ArrowDown" });
  fireEvent.keyDown(screen.getByRole("button", { pressed: true }), { key: "j" });
  spaces.splice(1, 0, { id: "c", name: "読書会", projectIds: [] });
  await drop("q");
  expect(target().textContent).toBe("仕事");
  const personal = screen.getByRole("button", { name: "個人" });
  expect(personal).toHaveFocus();
  await act(async () => personal.click());
  expect(target().textContent).toBe("個人");
  expect(screen.getByRole("textbox", { name: "プロジェクトのパス" })).toHaveFocus();
  fireEvent.click(target());
  fireEvent.keyDown(screen.getByRole("button", { pressed: true }), { key: "k" });
  spaces.splice(1, 1);
  await drop("p");
  expect(screen.getByRole("button", { name: "個人" })).toHaveFocus();
});

it("表示先の作成を開くボタンに戻り、作成欄のキャンセルも再表示後にそのまま押せる", async () => {
  const { controller, drop } = await reloadingForm();
  act(() => controller().options.workspace?.register());
  const menu = () => screen.getByRole("button", { name: "ワークスペース" });
  fireEvent.click(menu());
  fireEvent.keyDown(screen.getByRole("button", { pressed: true }), { key: "k" });
  await drop("q");
  const create = screen.getByRole("button", { name: "ワークスペースを作成" });
  expect(create).toHaveFocus();
  fireEvent.click(create);
  const cancel = () => screen.getByRole("button", { name: "キャンセル" });
  act(() => cancel().focus());
  await drop("p");
  expect(cancel()).toHaveFocus();
  fireEvent.click(cancel());
  expect(screen.getByRole("button", { name: "仕事" })).toHaveFocus();
});

it("登録先を選び直すときは再表示後も作成ボタンに戻り、作成するとパスの編集に戻る", async () => {
  const { controller, drop } = await reloadingForm();
  act(() => controller().options.workspace?.register());
  const target = () => screen.getByRole("button", { name: "登録先のワークスペース" });
  await act(async () => fireEvent.keyDown(target(), { key: "Enter" }));
  fireEvent.click(target());
  fireEvent.click(screen.getByRole("button", { name: "ワークスペースを作成" }));
  fireEvent.change(screen.getByRole("textbox", { name: "名前" }), { target: { value: "読書会" } });
  const save = () => screen.getByRole("button", { name: "作成" });
  act(() => save().focus());
  await drop("q");
  expect(save()).toHaveFocus();
  await act(async () => save().click());
  expect(target().textContent).toBe("読書会");
  expect(screen.getByRole("textbox", { name: "プロジェクトのパス" })).toHaveFocus();
});

it("表示先の候補を復元してから一覧を操作したら、未確定の登録先に引き戻さない", async () => {
  const { controller, drop } = await reloadingForm(undefined, board);
  act(() => controller().options.workspace?.register());
  fireEvent.click(screen.getByRole("button", { name: "ワークスペース" }));
  fireEvent.keyDown(screen.getByRole("button", { pressed: true }), { key: "j" });
  await drop("q");
  expect(screen.getByRole("button", { name: "個人" })).toHaveFocus();
  const main = screen.getByLabelText("一覧のボード");
  act(() => main.focus());
  expect(main).toHaveFocus();
});
