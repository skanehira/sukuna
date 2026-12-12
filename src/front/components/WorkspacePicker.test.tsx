import { act, fireEvent, render, screen } from "@testing-library/react";
import { it, expect, vi } from "vite-plus/test";
import { BufferController } from "../buffer/controller";
import { Layout } from "../buffer/Layout";
import { createWorkspaceStore } from "../lib/workspaces/store";
import { createProjectSettingsApi } from "../lib/project-settings-api";
import { attachScreenMessages } from "../shell/MessagesWindow";
import { registerWorkspaceControls } from "./WorkspacePicker";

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
  render(<Layout controller={controller} tree={<div>ツリー</div>} main={<div>一覧</div>} />);
  return { store, controller, request, spaces };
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

async function reloadingForm(beforeCreate?: () => Promise<void>) {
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
  const store = createWorkspaceStore({
    storage: { getItem: () => "a", setItem: () => {} },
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
      ui = render(
        <Layout controller={controller} tree={<div>ツリー</div>} main={<div>一覧</div>} />,
      );
    },
  });
  await store.open("/");
  return {
    store,
    spaces,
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
