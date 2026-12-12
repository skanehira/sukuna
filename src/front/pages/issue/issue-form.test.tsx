import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import { SWRConfig } from "swr";
import type { IssueView } from "../../../shared/issue/schema";
import { BufferController } from "../../buffer/controller";
import { Layout } from "../../buffer/Layout";
import type { LifecycleFeed } from "../../components/lifecycle/use-lifecycle";
import { IssueApiError, type IssueApi } from "./issue-api";
import { IssueForm } from "./issue-form";
import { createIssueDraft, type IssueDraft, type IssueTabStorage } from "./issue-draft";
import { issueApi, issueView, tabStorage } from "./issue.test-support";
import { itemRows, itemTexts, lineView } from "../../items/item-window.test-support";
import { fakeAnthy } from "../../ime/anthy.test-support";
import { createImeEngine, type ImeEngine } from "../../ime/engine";

const noFeed = () => () => {};

function mount(
  issue: IssueView | null,
  overrides: Partial<IssueApi> = {},
  subscribe: LifecycleFeed = noFeed,
  shared?: { draft: IssueDraft; storage: IssueTabStorage },
  ime?: ImeEngine,
) {
  const api = { ...issueApi(issue ?? issueView()), ...overrides };
  const storage = shared?.storage ?? tabStorage();
  const draft =
    shared?.draft ??
    (issue
      ? undefined
      : createIssueDraft(storage, "p", "issue-form", (input) => api.create("p", input)));
  let version = 0;
  const notify = vi.fn();
  const navigate = vi.fn();
  const controller = new BufferController({ notify, navigate, url: "/issues/i/edit", ime });
  const ui = render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <Layout
        controller={controller}
        main={
          <IssueForm
            api={api}
            controller={controller}
            initial={issue}
            positionKey="issue-form"
            project={{ id: "p", name: "reservation-api", confirmBeforeMergeDefault: true }}
            storage={storage}
            subscribe={subscribe}
            draft={draft}
            nextVersion={() => String(++version)}
            refreshListings={() => {}}
          />
        }
      />
    </SWRConfig>,
  );
  const editor = () => lineView(ui.container);
  const press = (key: string, init: Partial<KeyboardEventInit> = {}) =>
    act(async () => {
      fireEvent.keyDown(ui.container.querySelector<HTMLElement>(".cm-content")!, { key, ...init });
    });
  return { controller, notify, navigate, editor, draft, press, unmount: ui.unmount };
}

it("空の下書きに対する title_required を示して題名へ移る", async () => {
  const confirm = vi.fn(async () => {
    throw new IssueApiError("title_required", "題名を書いてから確定してください");
  });
  const { controller, notify, navigate } = mount(issueView({ title: "", state: "draft" }), {
    confirm,
  });
  await act(() => controller.run("issue.confirm"));
  expect(confirm).toHaveBeenCalledExactlyOnceWith("i");
  expect(notify).toHaveBeenCalledExactlyOnceWith("題名を書いてから確定してください", "error");
  expect(controller.currentLine()?.id).toBe("title");
  expect(navigate).not.toHaveBeenCalled();
});

it("確定すると、プロジェクトの画面へ移り、メッセージは出さない", async () => {
  const confirm = vi.fn(async () => issueView({ state: "triage" }));
  const { controller, notify, navigate } = mount(issueView({ state: "draft" }), { confirm });
  await act(() => controller.run("issue.confirm"));
  expect({
    confirmed: confirm.mock.calls,
    navigated: navigate.mock.calls.map(([url]) => url),
    notices: notify.mock.calls,
  }).toEqual({ confirmed: [["i"]], navigated: ["/projects/p"], notices: [] });
});

it("下書きとして保存すると、1 つ前の画面へ戻り、メッセージは出さない", async () => {
  const { controller, notify } = mount(issueView({ state: "draft" }));
  const back = vi.fn();
  let unregister = () => {};
  act(() => {
    unregister = controller.actions.register({
      name: "back",
      label: "戻る",
      group: "開く・戻る",
      where: "どこでも",
      run: back,
    });
  });
  await act(() => controller.run("issue.save-draft"));
  act(() => unregister());
  expect({ back: back.mock.calls.length, notices: notify.mock.calls }).toEqual({
    back: 1,
    notices: [],
  });
});

it("確定済みの題名と本文は案内を添え、入力を開かない", async () => {
  const { controller, editor } = mount(issueView());
  const guide = "(会話で AI に頼んで直します)";
  await waitFor(() =>
    expect(itemTexts(editor().contentDOM).slice(1, 4)).toEqual([
      `題名  予約を確保する  ${guide}`,
      `本文  ${guide}`,
      "在庫がある場合に確保する",
    ]),
  );
  act(() => controller.place("main", 1, 0));
  await act(() => controller.run("prompt.open"));
  expect(controller.snapshot().prompt).toBeNull();
  expect(screen.queryByRole("textbox", { name: "題名" })).toBeNull();
  act(() => controller.place("main", 2, 0));
  await act(() => controller.run("prompt.open"));
  fireEvent.keyDown(editor().contentDOM, { key: "Enter" });
  expect(controller.snapshot().prompt).toBeNull();
  expect(document.querySelectorAll(".cm-editor")).toHaveLength(0);
});

it("（US-004）本文は項目の行の下に Markdown として描かれ、装飾は項目の行とほかの欄に及ばず、かたまりの上の Enter と i で本文の入力欄が開く", async () => {
  const body = "## 背景\n- 在庫を `確保` する\n\n| 案 | 期限 |\n| --- | --- |\n| A | 30 分 |";
  const { controller, editor } = mount(issueView({ state: "draft", body }));
  await waitFor(() => expect(editor().contentDOM.querySelector("h2")?.textContent).toBe("背景"));
  const rows = itemRows(editor().contentDOM);
  const decorated = (row: HTMLElement) =>
    [...row.querySelectorAll("h2, li, code, th, td")].map((part) => part.textContent);

  expect(itemTexts(editor().contentDOM).slice(2, 6)).toEqual([
    "本文  ",
    "背景在庫を 確保 する",
    "案期限A30 分",
    "親  ",
  ]);
  expect(rows.slice(2, 6).map(decorated)).toEqual([
    [],
    ["背景", "在庫を 確保 する", "確保"],
    ["案", "期限", "A", "30 分"],
    [],
  ]);

  act(() => controller.place("main", 3, 0));
  fireEvent.keyDown(editor().contentDOM, { key: "Enter" });
  await screen.findByRole("textbox", { name: "本文" });
  expect(controller.snapshot().prompt?.initialText).toBe(body);
  act(() => controller.closePrompt(body));
  expect(controller.snapshot().prompt).toBeNull();
  act(() => controller.place("main", 5, 0));
  fireEvent.keyDown(editor().contentDOM, { key: "i" });
  await screen.findByRole("textbox", { name: "本文" });
});

it("閉じた issue は全項目の代わりに再開を案内し、優先度の入力を開かない", async () => {
  const { controller } = mount(issueView({ state: "done", closedAt: 50 }));
  await waitFor(() => {
    expect(screen.getByText("閉じた issue は直せません。再開してから直します。")).toBeVisible();
  });
  act(() => controller.place("main", 6, 0));
  expect(controller.currentLine()?.id).toBe("priority");
  await act(() => controller.run("prompt.open"));
  expect(controller.snapshot().prompt).toBeNull();
  expect(screen.queryByRole("menu")).toBeNull();
});

it.each([
  { index: 4, label: "親", text: "親 issue", message: "親は issue の番号で書いてください" },
  { index: 5, label: "依存", text: "abc", message: "依存は issue の番号で書いてください" },
])("無効な $label をサーバーへ送らず欄に残す", async ({ index, label, text, message }) => {
  const issue = issueView({ state: "draft" });
  const update = vi.fn(async () => issue);
  const { controller, notify } = mount(issue, { update });
  act(() => controller.place("main", index, 0));
  await act(() => controller.run("prompt.open"));
  const input = await screen.findByRole("textbox", { name: label });
  await act(async () => {
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: "Enter" });
  });
  expect(update).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledExactlyOnceWith(message, "error");
  expect(screen.getByRole("textbox", { name: label })).toHaveValue(text);
});

it("確定した issue の優先度は高・中・低の選択肢だけを出し、選んだ値だけを送る", async () => {
  const issue = issueView({ state: "triage", priority: "medium" });
  const update = vi.fn(async () => issue);
  const { controller, editor } = mount(issue, { update });
  act(() => controller.place("main", 6, 0));
  fireEvent.keyDown(editor().contentDOM, { key: "Enter" });
  const options = [...screen.getByRole("menu").querySelectorAll('[role="menuitemradio"]')].map(
    (option) => option.textContent,
  );
  await act(async () => {
    fireEvent.keyDown(editor().contentDOM, { key: "3" });
    fireEvent.keyDown(editor().contentDOM, { key: "Enter" });
  });
  expect(options).toEqual(["1高", "2中", "3低"]);
  expect(update.mock.calls).toEqual([["i", { priority: "low" }]]);
});

it("優先度の無い確定した issue の優先度の欄は「なし」と出し、Ctrl+a でも Ctrl+x でも保存しない", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const issue = issueView({ state: "triage", priority: null });
    const update = vi.fn(async () => issue);
    const { controller, editor } = mount(issue, { update });
    await act(async () => {});
    act(() => controller.place("main", 6, 0));
    const shown = itemTexts(editor().contentDOM)[6];
    fireEvent.keyDown(editor().contentDOM, { key: "a", ctrlKey: true });
    fireEvent.keyDown(editor().contentDOM, { key: "x", ctrlKey: true });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    expect(shown).toBe("優先度  なし");
    expect(itemTexts(editor().contentDOM)[6]).toBe("優先度  なし");
    expect(update).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("優先度で Ctrl+x を押して 500 ミリ秒たつ前に別の画面へ移っても、その値で保存する", async () => {
  const issue = issueView({ state: "draft", priority: "low" });
  const update = vi.fn(async () => issue);
  const { controller, editor, notify, unmount } = mount(issue, { update });
  await act(async () => {});
  act(() => controller.place("main", 6, 0));
  fireEvent.keyDown(editor().contentDOM, { key: "x", ctrlKey: true });

  act(() => {
    void controller.navigate("/projects/p");
  });
  await act(async () => unmount());

  expect({ updates: update.mock.calls, notices: notify.mock.calls }).toEqual({
    updates: [["i", { priority: "medium" }]],
    notices: [],
  });
});

it("新しい issue の画面で優先度を Ctrl+x で変えてすぐ別の画面へ移ると、下書きを作らずに保存を断る", async () => {
  const create = vi.fn(async () => issueView({ state: "draft" }));
  const { controller, editor, notify, unmount } = mount(null, { create });
  await act(async () => {});
  act(() => controller.place("main", 5, 0));
  fireEvent.keyDown(editor().contentDOM, { key: "x", ctrlKey: true });

  act(() => {
    void controller.navigate("/projects/p");
  });
  await act(async () => unmount());

  expect(create).not.toHaveBeenCalled();
  expect(notify).toHaveBeenLastCalledWith("この画面はもう開いていません", "error");
});

it("題名の欄で Enter を押して書いて Enter を押すと、その項目だけを保存し、優先度は選択肢の番号で選ぶ", async () => {
  const issue = issueView({ state: "draft" });
  const update = vi.fn(async () => issue);
  const { controller, notify, editor } = mount(issue, { update });
  act(() => controller.place("main", 1, 0));
  fireEvent.keyDown(editor().contentDOM, { key: "Enter" });
  await act(async () => {
    const input = screen.getByRole("textbox", { name: "題名" });
    fireEvent.change(input, { target: { value: "新しい題名" } });
    fireEvent.keyDown(input, { key: "Enter" });
  });
  act(() => controller.place("main", 6, 0));
  fireEvent.keyDown(editor().contentDOM, { key: "Enter" });
  const options = [...screen.getByRole("menu").querySelectorAll('[role="menuitemradio"]')].map(
    (option) => option.textContent,
  );
  await act(async () => {
    fireEvent.keyDown(editor().contentDOM, { key: "1" });
    fireEvent.keyDown(editor().contentDOM, { key: "Enter" });
  });
  expect(options).toEqual(["1高", "2中", "3低", "4なし"]);
  expect(update.mock.calls).toEqual([
    ["i", { title: "新しい題名" }],
    ["i", { priority: "high" }],
  ]);
  expect(notify.mock.calls).toEqual([]);
});

it("親の欄に全角の番号を書いて保存すると 40 を送り、読み直した親を #40 と出す", async () => {
  let server = issueView({ state: "draft" });
  const update = vi.fn(async () => {
    server = issueView({
      state: "draft",
      parent: { id: "p40", number: 40, title: "親の issue", state: "ready" },
    });
    return server;
  });
  const { controller, editor } = mount(server, { update, get: async () => server });
  act(() => controller.place("main", 4, 0));
  fireEvent.keyDown(editor().contentDOM, { key: "Enter" });
  await act(async () => {
    const input = screen.getByRole("textbox", { name: "親" });
    fireEvent.change(input, { target: { value: "＃４０" } });
    fireEvent.keyDown(input, { key: "Enter" });
  });

  expect(update).toHaveBeenCalledExactlyOnceWith("i", { parentNumber: 40 });
  await waitFor(() => expect(itemTexts(editor().contentDOM)[4]).toBe("親  #40"));
});

it("保存せず閉じた本文を同じ項目で開き直すと、書きかけが戻る", async () => {
  const issue = issueView({ state: "draft" });
  const update = vi.fn(async () => issue);
  const { controller, editor } = mount(issue, { update });
  act(() => controller.place("main", 2, 0));
  fireEvent.keyDown(editor().contentDOM, { key: "Enter" });
  await screen.findByRole("textbox", { name: "本文" });
  act(() => controller.closePrompt("保存していない本文"));
  await act(() => controller.run("prompt.open"));
  expect(controller.snapshot().prompt?.initialText).toBe("保存していない本文");
  expect(update).not.toHaveBeenCalled();
});

it("最初の保存の応答を待つあいだの編集を残し、続けて保存しても下書きを増やさない", async () => {
  let finishCreate!: (issue: IssueView) => void;
  const created = new Promise<IssueView>((resolve) => {
    finishCreate = resolve;
  });
  const create = vi.fn(() => created);
  const update = vi.fn(async () => issueView({ body: "あとで続き", state: "draft" }));
  const { controller, navigate } = mount(null, { create, update });
  act(() => controller.place("main", 2, 0));
  await act(() => controller.run("prompt.open"));
  act(() => controller.replacePromptText("先に保存"));
  let saving: Promise<boolean> | undefined;
  act(() => {
    saving = controller.submitPrompt("先に保存");
  });
  act(() => controller.replacePromptText("あとで続き"));
  await act(async () => {
    finishCreate(issueView({ body: "先に保存", state: "draft" }));
    await saving;
  });
  expect(navigate).not.toHaveBeenCalled();
  expect(controller.snapshot().prompt?.label).toBe("本文");
  expect(controller.promptText()).toBe("あとで続き");
  await act(() => controller.submitPrompt("あとで続き"));
  expect(create).toHaveBeenCalledExactlyOnceWith("p", { body: "先に保存" });
  expect(update).toHaveBeenCalledExactlyOnceWith("i", { body: "あとで続き" });
});

it("保存の応答を待つあいだに日本語入力で打った未確定の文字は、応答の後に確定し、入力欄を開いたまま残す", async () => {
  let finishCreate!: (issue: IssueView) => void;
  const created = new Promise<IssueView>((resolve) => {
    finishCreate = resolve;
  });
  const ime = createImeEngine({
    request: async (input) =>
      (input instanceof Request ? input.url : input.toString()) === "/api/ime/dictionary"
        ? new Response(new Uint8Array([1]))
        : Response.json({ files: [] }),
    load: async () => ({ port: fakeAnthy({}).port, learningFiles: () => [] }),
    notify: () => {},
    schedule: () => () => {},
  });
  const { controller, navigate, press } = mount(
    null,
    { create: () => created },
    noFeed,
    undefined,
    ime,
  );
  act(() => controller.place("main", 2, 0));
  await act(() => controller.run("prompt.open"));
  await press("j", { ctrlKey: true });
  for (const key of ["k", "a", "Enter"]) await press(key);
  let saving: Promise<boolean> | undefined;
  act(() => {
    saving = controller.submitPrompt(controller.promptText());
  });
  for (const key of ["k", "i"]) await press(key);
  await act(async () => {
    finishCreate(issueView({ body: "か", state: "draft" }));
    await saving;
  });
  expect(navigate).not.toHaveBeenCalled();
  expect([controller.snapshot().prompt?.label, controller.promptText()]).toEqual(["本文", "かき"]);
});

it("最初の保存を待つ間に入力欄を閉じても、その下書きの編集 URL を使う", async () => {
  let finishCreate!: (issue: IssueView) => void;
  const created = new Promise<IssueView>((resolve) => {
    finishCreate = resolve;
  });
  const create = vi.fn(() => created);
  const { controller, navigate } = mount(null, { create });
  act(() => controller.place("main", 2, 0));
  await act(() => controller.run("prompt.open"));
  act(() => controller.replacePromptText("保存する本文"));
  let saving: Promise<boolean> | undefined;
  act(() => {
    saving = controller.submitPrompt("保存する本文");
  });
  act(() => controller.closePrompt());
  await act(async () => {
    finishCreate(issueView({ body: "保存する本文", state: "draft" }));
    await saving;
  });
  expect(navigate).toHaveBeenCalledExactlyOnceWith("/issues/i/edit", undefined, true);
  expect(create).toHaveBeenCalledExactlyOnceWith("p", { body: "保存する本文" });
});

it("先の PATCH の遅い応答で、別タブの保存と入力中の文章を上書きしない", async () => {
  let server = issueView({ body: "編集前の本文", state: "draft" });
  let finishUpdate!: (issue: IssueView) => void;
  const updated = new Promise<IssueView>((resolve) => {
    finishUpdate = resolve;
  });
  const update = vi.fn(() => updated);
  const get = vi.fn(async () => server);
  let receive: Parameters<LifecycleFeed>[1] | undefined;
  const { controller } = mount(server, { get, update }, (_topic, callback) => {
    receive = callback;
    return () => {
      receive = undefined;
    };
  });
  await screen.findByText("編集前の本文", { exact: true });
  act(() => controller.place("main", 2, 0));
  await act(() => controller.run("prompt.open"));
  act(() => controller.replacePromptText("先に保存した本文"));
  let saving: Promise<boolean> | undefined;
  act(() => {
    saving = controller.submitPrompt("先に保存した本文");
  });
  act(() => controller.replacePromptText("自分の書きかけ"));
  server = issueView({ body: "後で保存した別タブの本文", state: "draft" });
  act(() => receive?.());
  await screen.findByText("後で保存した別タブの本文", { exact: true });
  await act(async () => {
    finishUpdate(issueView({ body: "先に保存した本文", state: "draft" }));
    await saving;
  });
  expect(await screen.findByText("後で保存した別タブの本文", { exact: true })).toBeVisible();
  expect(controller.promptText()).toBe("自分の書きかけ");
  expect(update).toHaveBeenCalledExactlyOnceWith("i", { body: "先に保存した本文" });
});

it("作成の応答が画面離脱後に来たときも、下書きIDを記録して移動先を保つ", async () => {
  let finishCreate!: (issue: IssueView) => void;
  const created = new Promise<IssueView>((resolve) => {
    finishCreate = resolve;
  });
  const { controller, navigate, draft } = mount(null, { create: () => created });
  act(() => controller.place("main", 2, 0));
  await act(() => controller.run("prompt.open"));
  act(() => controller.replacePromptText("作成する本文"));
  let saving: Promise<boolean> | undefined;
  act(() => {
    saving = controller.submitPrompt("作成する本文");
  });
  act(() => {
    void controller.navigate("/projects/other");
  });
  await act(async () => {
    finishCreate(issueView({ body: "作成する本文", state: "draft" }));
    await saving;
  });
  expect(navigate).toHaveBeenCalledExactlyOnceWith("/projects/other");
  expect(draft?.snapshot().id).toBe("i");
  expect(controller.options.url).toBe("/projects/other");
});

it.each(["二度書く本文", "確定済みの本文"])(
  "保存待ちに前と同じ「%s」を書き直して閉じたら、新しい控えとして残す",
  async (bufferedText) => {
    let finishUpdate!: (issue: IssueView) => void;
    const original = issueView({ body: "確定済みの本文", state: "draft" });
    const updated = new Promise<IssueView>((resolve) => {
      finishUpdate = resolve;
    });
    let server = original;
    const { controller } = mount(original, { get: async () => server, update: () => updated });
    const type = (text: string) =>
      act(() => {
        controller.replacePromptText(text);
        controller.snapshot().prompt?.change?.(text);
      });
    act(() => controller.place("main", 2, 0));
    await act(() => controller.run("prompt.open"));
    type(bufferedText);
    act(() => controller.closePrompt());
    await act(() => controller.run("prompt.open"));
    type("先に送る本文");
    let saving: Promise<boolean> | undefined;
    act(() => {
      saving = controller.submitPrompt("先に送る本文");
    });
    type(bufferedText);
    act(() => controller.closePrompt());
    await act(async () => {
      server = { ...original, body: "先に送る本文" };
      finishUpdate(server);
      await saving;
    });
    await act(() => controller.run("prompt.open"));
    expect(controller.snapshot().prompt?.initialText).toBe(bufferedText);
  },
);

it("同じ作成画面を開き直して先の保存を待ちながら、次の保存を同じIDへ送る", async () => {
  let finishCreate!: (issue: IssueView) => void;
  const created = new Promise<IssueView>((resolve) => {
    finishCreate = resolve;
  });
  const create = vi.fn(() => created);
  const update = vi.fn(async () => issueView({ body: "次の編集", state: "draft" }));
  const storage = tabStorage();
  const draft = createIssueDraft(storage, "p", "issue-form", create);
  const first = mount(null, { create, update }, noFeed, { draft, storage });
  const start = async (controller: BufferController, text: string) => {
    act(() => controller.place("main", 2, 0));
    await act(() => controller.run("prompt.open"));
    act(() => controller.replacePromptText(text));
  };
  await start(first.controller, "最初の編集");
  let firstSave: Promise<boolean> | undefined;
  act(() => {
    firstSave = first.controller.submitPrompt("最初の編集");
  });
  act(() => {
    void first.controller.navigate("/projects/other");
  });
  first.unmount();
  const second = mount(null, { create, update }, noFeed, { draft, storage });
  await start(second.controller, "次の編集");
  let secondSave: Promise<boolean> | undefined;
  act(() => {
    secondSave = second.controller.submitPrompt("次の編集");
  });
  expect(update).not.toHaveBeenCalled();
  await act(async () => {
    finishCreate(issueView({ body: "最初の編集", state: "draft" }));
    await Promise.all([firstSave, secondSave]);
  });
  expect(create).toHaveBeenCalledExactlyOnceWith({ body: "最初の編集" });
  expect(update).toHaveBeenCalledExactlyOnceWith("i", { body: "次の編集" });
  expect(first.navigate).toHaveBeenCalledExactlyOnceWith("/projects/other");
  expect(second.navigate).toHaveBeenCalledExactlyOnceWith("/issues/i/edit", undefined, true);
});

it("初回保存が失敗したときは下書きIDを残さず、同じ入力から保存し直せる", async () => {
  const saved = issueView({ body: "保存し直す本文", state: "draft" });
  const create = vi
    .fn(async () => saved)
    .mockRejectedValueOnce(new Error("一時的に保存できません"));
  const { controller, draft, navigate, notify } = mount(null, { create });
  act(() => controller.place("main", 2, 0));
  await act(() => controller.run("prompt.open"));
  act(() => controller.replacePromptText(saved.body));
  await act(() => controller.submitPrompt(saved.body));
  expect(draft?.snapshot().id).toBeNull();
  expect(controller.promptText()).toBe(saved.body);
  expect(navigate).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledWith("一時的に保存できません", "error");
  await act(() => controller.submitPrompt(saved.body));
  expect(create.mock.calls).toEqual([
    ["p", { body: saved.body }],
    ["p", { body: saved.body }],
  ]);
  expect(navigate).toHaveBeenCalledExactlyOnceWith("/issues/i/edit", undefined, true);
});

it.each(["draft", "ready"] as const)(
  "（US-004）%s の本文見出しで Enter は開閉し、下書きの i はタグを含む原文を開く",
  async (state) => {
    const body =
      "<details>\r\n<summary>結果</summary>\r\n\r\n|A|B|\r\n|-|-|\r\n|1|2|\r\n</details>\r\n次の文";
    const { controller, editor } = mount(issueView({ state, body }));
    const header = await screen.findByRole("button", { name: "結果" });
    act(() => controller.place("main", 3, 0));
    fireEvent.keyDown(editor().contentDOM, { key: "Enter" });
    expect(screen.getByRole("cell", { name: "2" })).toBeVisible();
    fireEvent.keyDown(editor().contentDOM, { key: "Enter" });
    expect(screen.queryByRole("table")).toBeNull();
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("次の文")).toBeVisible();
    fireEvent.keyDown(editor().contentDOM, { key: "i" });
    expect(controller.snapshot().prompt?.initialText).toBe(state === "draft" ? body : undefined);
  },
);
