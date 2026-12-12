import { registerWorkspaceControls } from "../WorkspacePicker";
import { createWorkspaceStore } from "../../lib/workspaces/store";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  projectPatchSchema,
  projectSettingsRevisionHeader,
  type ProjectPatch,
  type PathCandidates,
  type ProjectSettings,
} from "../../../shared/api/project";
import type { ProjectsResponse } from "../../../shared/inbox/schema";
import { attachScreenMessages } from "../../shell/MessagesWindow";
import type { Settings } from "../../../shared/settings/settings-schema";
import type { ServerMessage } from "../../../shared/ws";
import { EditorView } from "@codemirror/view";
import { App } from "../../App";
import { Layout } from "../../buffer/Layout";
import { createNavigation, type NavigationPort } from "../../shell/navigation";
import { BufferController } from "../../buffer/controller";
import { InboxStore } from "../../lib/inbox-store";
import { createConversationApi } from "../../lib/conversation/api";
import { createConversationWorkspace } from "../../lib/conversation/workspace";
import type { RealtimeSocket } from "../../lib/realtime";
import { createProjectSettingsApi } from "../../lib/project-settings-api";
import { parseRoute } from "../../lib/routes";
import { createSettingsStore } from "../../lib/settings-store";
import { loadSettingsScreen, registerSettingsCommands } from "../../lib/settings-workspace";
import { itemRows, itemWindow, keyInit } from "../../items/item-window.test-support";

const first: ProjectSettings = {
  id: "p1",
  name: "shop-api",
  path: "/tmp/shop-api",
  usesGithub: true,
  defaultBranch: "main",
  provider: "claude",
  model: null,
  permissionMode: "bypassPermissions",
  autoStages: ["triage", "design", "impl"],
  implConcurrency: 5,
  confirmBeforeMergeDefault: false,
  designMergeMode: "direct",
  flowPaused: false,
  settingsRevision: 0,
  globalFlowPaused: false,
  stopTargetCount: 0,
};
const second: ProjectSettings = { ...first, id: "p2", name: "web", path: "/tmp/web" };
const settingsSeed: Settings = {
  flowPaused: false,
  keymap: { version: 1, entries: [] },
  runningAiCount: 0,
  backup: { schedule: "03:00", lastAt: null, lastError: null, items: [] },
  lastRestore: null,
  push: { vapidPublicKey: null },
  harness: { repository: null, status: "none", current: null, error: null },
};

const listed = (entries: [string, boolean][], repository = false): PathCandidates => ({
  entries: entries.map(([name, isRepository]) => ({ name, repository: isRepository })),
  truncated: false,
  status: "listed",
  repository,
});
const directories: Record<string, PathCandidates> = {
  "~/": listed([
    ["src", false],
    ["work", false],
  ]),
  "~/src/": listed([
    ["Shop-web", true],
    ["shop-api", true],
    ["shop-notes", false],
    ["tools", false],
  ]),
  "~/src/shop-notes/": listed([["drafts", false]]),
};

const readBody = (init?: RequestInit) =>
  typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const disposals: (() => void)[] = [];
afterEach(() => {
  cleanup();
  disposals.splice(0).forEach((dispose) => dispose());
});

async function setup(
  seed = [first],
  url = "/settings",
  responseError?: string,
  options: {
    strictMode?: boolean;
    navigation?: NavigationPort;
    active?: () => boolean;
    models?: (provider: ProjectSettings["provider"]) => Promise<Response>;
    saveProvider?: (updated: ProjectSettings) => Promise<Response>;
    saveModel?: (updated: ProjectSettings) => Promise<Response>;
    readProject?: (project: ProjectSettings) => Promise<Response>;
    beforeSaveSettings?: (patch: ProjectPatch) => Promise<void> | undefined;
    saveSettings?: (updated: ProjectSettings) => Promise<Response>;
  } = {},
) {
  const details = new Map(seed.map((project) => [project.id, { ...project }]));
  let globalPaused = false;
  const load = vi.fn(async () => ({ ...settingsSeed, flowPaused: globalPaused }));
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    if (typeof input !== "string") throw new Error("文字列の URL を指定してください");
    const path = input;
    const method = init?.method ?? "GET";
    if (path === "/api/providers/claude/models" || path === "/api/providers/codex/models")
      return (
        options.models?.(path === "/api/providers/claude/models" ? "claude" : "codex") ??
        Response.json({ models: [] })
      );
    if (path === "/api/issues/closed-issue" && method === "GET") {
      return Response.json({ issue: { projectId: second.id } });
    }
    if (path.startsWith("/api/path-candidates?") && method === "GET") {
      const directory = new URLSearchParams(path.split("?")[1]).get("directory") ?? "";
      return Response.json(
        directories[directory] ?? {
          entries: [],
          truncated: false,
          status: "missing",
          repository: false,
        },
      );
    }
    if (path === "/api/projects" && method === "POST") {
      const registered = readBody(init).path as string;
      if (registered === "/tmp/already-registered")
        return Response.json({ error: { message: "すでに登録されています" } }, { status: 409 });
      return Response.json({
        project: {
          id: "p3",
          name: "new",
          path: registered,
          usesGithub: false,
          defaultBranch: "main",
        },
        restored: false,
        notes:
          registered === "/tmp/with-notes" ? ["GitHub を使いません", "既定ブランチは main"] : [],
      });
    }
    if (path === "/api/settings/flow-paused" && method === "PUT") {
      globalPaused = readBody(init).paused;
      return Response.json({ paused: globalPaused });
    }
    const id = path.split("/").at(-1)!;
    const detail = details.get(id);
    if (detail && method === "GET") return options.readProject?.(detail) ?? Response.json(detail);
    if (detail && method === "PATCH") {
      if (responseError)
        return Response.json({ error: { message: responseError } }, { status: 400 });
      if (readBody(init).workspaceId) {
        initial.projectIds = initial.projectIds.filter((key) => key !== id);
        other.projectIds.push(id);
        return Response.json(detail);
      }
      const { expectedProvider: _, ...patch } = projectPatchSchema.parse(readBody(init));
      const pending = options.beforeSaveSettings?.(patch);
      if (pending) await pending;
      const latest = details.get(id)!;
      const updated = { ...latest, ...patch, settingsRevision: latest.settingsRevision + 1 };
      if (patch.provider !== undefined && options.saveProvider)
        return options.saveProvider(updated);
      if (patch.provider === undefined && patch.model !== undefined && options.saveModel)
        return options.saveModel(updated);
      details.set(id, updated);
      return options.saveSettings?.(updated) ?? Response.json(updated);
    }
    if (detail && method === "DELETE") {
      details.delete(id);
      return Response.json({ stoppedConversationIds: [] });
    }
    if (path.startsWith("/api/projects/") && method === "GET")
      return Response.json({ error: { message: "プロジェクトが見つかりません" } }, { status: 404 });
    throw new Error(`${method} ${path}`);
  });
  const notify = vi.fn();
  const store = createSettingsStore(
    {
      load,
      replace: async (entries) => ({ version: 1, entries }),
      saveHarness: async () => {},
      refreshHarness: async () => settingsSeed.harness,
    },
    (error) => notify(error instanceof Error ? error.message : error, "error"),
  );
  const projectIndex = async (): Promise<ProjectsResponse> => ({
    homeTerminals: [],
    urgent: [],
    projects: [...details.values()].map(({ id, name, flowPaused }) => ({
      id,
      name,
      flowPaused,
      counts: { decision: 0, instruction: 0, working: 0 },
      conversations:
        id === second.id ? [{ id: "c2", title: "web work", sign: "working", unread: false }] : [],
      issues: [],
      terminals: [],
    })),
  });
  const inbox = new InboxStore(
    { projects: projectIndex, inbox: async () => ({ columns: [] }) },
    { now: Date.now, schedule: () => () => {}, storage: window.sessionStorage },
  );
  const navigate = vi.fn();
  let destinationMessages: ReturnType<typeof attachScreenMessages> | undefined;
  const controller = new BufferController({ keymap: store.keymap, url, navigate, notify });
  const socket: RealtimeSocket = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send() {},
    close() {},
  };
  const conversation = createConversationWorkspace(
    createConversationApi(fetcher),
    controller,
    { id: () => "fixture-id", clientId: "fixture", now: Date.now, schedule: () => () => {} },
    () => socket,
    { inbox, settingsChanged: store.refreshInBackground },
  );
  const initial = {
    id: "00000000000000000000000000",
    name: "デフォルト",
    projectIds: [...details.keys(), "p3"],
  };
  const other = {
    id: "00000000000000000000000001",
    name: "個人開発",
    projectIds: new Array<string>(),
  };
  const workspaces = createWorkspaceStore({
    api: {
      list: async () => [initial, other],
      create: async () => other,
      contains: async () => true,
      homeTerminal: async () => false,
    },
    storage: { getItem: () => initial.id, setItem: () => {} },
    display: (next) => {
      if (next?.reset) navigate(next.url);
      if (next?.reset)
        destinationMessages = attachScreenMessages(new BufferController(), () => 0, next.note);
    },
  });
  await workspaces.open(url);
  const projects = {
    workspaces,
    api: createProjectSettingsApi(fetcher, options.active),
    projects: inbox.projects,
    subscribeInbox: (receive: (message?: ServerMessage) => void) =>
      conversation.subscribeChanges("inbox", receive),
  };
  disposals.push(registerWorkspaceControls(controller, workspaces, projects.api));
  const stopCommands = registerSettingsCommands(controller, projects, store);
  const stopRealtime = conversation.start();
  socket.onopen?.();
  disposals.push(stopRealtime, stopCommands);
  let page;
  if (options.navigation) {
    page = (
      <App
        controller={controller}
        navigation={options.navigation}
        loadScreen={(route) => loadSettingsScreen(route, controller, store, () => "", projects)!}
      />
    );
  } else {
    const rendered = await loadSettingsScreen(
      parseRoute(url),
      controller,
      store,
      () => "",
      projects,
    );
    if (rendered?.kind !== "ready") throw new Error("設定の画面を開けない");
    page = <Layout controller={controller} main={rendered.content} />;
  }
  const swrConfig = { provider: () => new Map(), dedupingInterval: 0 };
  const view = (shown: boolean) => {
    const content = <SWRConfig value={swrConfig}>{shown ? page : null}</SWRConfig>;
    return options.strictMode ? <StrictMode>{content}</StrictMode> : content;
  };
  let rerender!: ReturnType<typeof render>["rerender"];
  await act(async () => {
    ({ rerender } = render(view(true)));
  });
  const buffer = () => itemWindow("設定");
  const rows = () => itemRows(buffer());
  const row = (name: string) => rows().findIndex((line) => line.textContent?.includes(name));
  const press = async (key: string) => {
    await act(async () => {
      const input = keyInit(key);
      fireEvent.keyDown(buffer(), input);
      fireEvent.keyUp(buffer(), input);
    });
  };
  const select = async (name: string) => {
    await waitFor(() => expect(row(name)).toBeGreaterThanOrEqual(0));
    await act(async () => controller.command(String(row(name) + 1)));
  };
  const writes = () =>
    fetcher.mock.calls.flatMap(([path, init]) =>
      typeof path === "string" && init?.method && init.method !== "GET"
        ? [
            {
              path,
              method: init.method,
              body: readBody(init),
            },
          ]
        : [],
    );
  const receive = (message: ServerMessage) => socket.onmessage?.({ data: JSON.stringify(message) });
  let inboxSeq = 0;
  const inboxChanged = (ids: string[]) =>
    receive({ topic: "inbox", seq: ++inboxSeq, type: "changed", payload: { project_ids: ids } });
  const externalFlowChange = (paused: boolean) => {
    globalPaused = paused;
    receive({ topic: "app", seq: 1, type: "settings_changed", payload: {} });
  };
  const typeAndSave = async (value: string) => {
    const editor = screen.getByRole("textbox", { name: controller.snapshot().prompt!.label });
    await act(async () => {
      controller.replacePromptText(value);
      if (controller.snapshot().mode === "INSERT") fireEvent.keyDown(editor, { key: "Escape" });
      fireEvent.keyDown(editor, { key: "Enter" });
    });
  };
  const writeField = async (label: string, value: string) => {
    const input = screen.getByRole("textbox", { name: label });
    await act(async () => {
      fireEvent.change(input, { target: { value } });
      fireEvent.keyDown(input, { key: "Enter" });
    });
  };
  const choose = async (label: string, option: string) => {
    await select(label);
    await press("Enter");
    const options = [...screen.getByRole("menu").querySelectorAll('[role^="menuitem"]')].map(
      (item) => item.textContent?.replace(/^\d+/, "").replace(/^\[[x ]\] /, ""),
    );
    for (const digit of String(options.indexOf(option) + 1)) await press(digit);
    await press("Enter");
  };
  return {
    controller,
    load,
    async reopen() {
      await act(async () => rerender(view(false)));
      await act(async () => rerender(view(true)));
    },
    writeField,
    choose,
    navigate,
    notify,
    destinationNotice: () =>
      destinationMessages?.messages.snapshot().map(({ text, kind }) => [text, kind]),
    workspaces,
    details,
    fetcher,
    refreshProjects: inbox.projects.refresh.bind(inbox.projects),
    inboxChanged,
    externalFlowChange,
    store,
    rows,
    buffer,
    press,
    select,
    typeAndSave,
    writes,
  };
}

it("値の欄で選択肢を選ぶか値を書くと、その項目だけを API の値に直して PATCH で保存する", async () => {
  const app = await setup();
  await app.select("許可の扱い");
  await app.press("Enter");
  const permissionOptions = screen.getByRole("menu", { name: "許可の扱いの選択肢" });
  expect(permissionOptions).toHaveTextContent("1確認しない (bypassPermissions)");
  await app.press("2");
  await app.press("Enter");
  await waitFor(() => expect(app.buffer()).toHaveTextContent("編集だけ確認しない (acceptEdits)"));
  expect(app.notify.mock.calls).toEqual([]);

  await app.choose("自動で処理する段階", "実装");
  await app.press("Escape");
  await app.select("実装の同時実行");
  await app.press("Enter");
  await app.writeField("実装の同時実行", "8");
  await app.choose("merge", "確認する");
  await app.choose("モデル", "opus");
  await app.choose("モデル", "Claude Code の既定");
  await app.select("実装の同時実行");
  await app.press("i");
  await app.writeField("実装の同時実行", "５");
  expect(app.writes()).toEqual(
    [
      { permissionMode: "acceptEdits" },
      { autoStages: ["triage", "design"] },
      { implConcurrency: 8 },
      { confirmBeforeMergeDefault: true },
      { model: "opus", expectedProvider: "claude" },
      { model: null, expectedProvider: "claude" },
      { implConcurrency: 5 },
    ].map((body) => ({ path: "/api/projects/p1", method: "PATCH", body })),
  );
  expect(document.querySelectorAll(".cm-editor")).toHaveLength(0);
});

it("変換できない値は送らず、API エラーでも欄を書いたままにして再送できる", async () => {
  const app = await setup([first], "/settings", "同時実行数を変更できませんでした");
  await app.select("実装の同時実行");
  await app.press("i");
  const input = await screen.findByRole("textbox", { name: "実装の同時実行" });
  expect(input).toHaveValue("5");
  await app.writeField("実装の同時実行", "21");
  expect(app.notify).toHaveBeenCalledWith(
    expect.stringMatching(/^実装の同時実行に書ける値:/),
    "error",
  );
  expect(input).toHaveValue("21");
  expect(app.writes()).toEqual([]);
  await app.writeField("実装の同時実行", "3");
  expect(app.writes()).toEqual([
    { method: "PATCH", path: "/api/projects/p1", body: { implConcurrency: 3 } },
  ]);
  expect(app.notify).toHaveBeenLastCalledWith("同時実行数を変更できませんでした", "error");
  expect(screen.getByRole("textbox", { name: "実装の同時実行" })).toHaveValue("3");
});

it("設計順に値と操作を並べ、パスとフローの状態行を編集しない", async () => {
  const app = await setup();
  await app.select("このプロジェクトの登録を解除する");
  const projectRows = app.rows().map((row) => row.textContent ?? "");
  const expected = [
    "プロジェクト shop-api",
    "ワークスペース",
    "プロバイダー",
    "モデル",
    "許可の扱い",
    "自動で処理する段階",
    "実装の同時実行",
    "merge",
    "設計書の反映のしかた",
    "このプロジェクトの自動フロー  動作中",
    "名前",
    "パス",
    "GitHub を使う",
    "既定ブランチ",
    "このプロジェクトの自動フローを一時停止する",
    "GitHub の issue を下書きとして取り込む",
    "利用量を見る",
    "プロジェクトを登録する",
    "このプロジェクトの登録を解除する",
  ];
  const start = projectRows.findIndex((line) => line.includes(expected[0]));
  expect(projectRows.slice(start)).toEqual(expected.map((text) => expect.stringContaining(text)));

  for (const name of ["パス", "このプロジェクトの自動フロー  動作中"]) {
    await app.select(name);
    await app.press("Enter");
    await app.press("i");
    expect(app.controller.snapshot().prompt).toBeNull();
    expect(screen.queryByRole("textbox", { name: name.split("  ")[0] })).toBeNull();
  }
  expect(app.writes()).toEqual([]);
});

it("最新の停止対象件数とファイルを消さないことを確認に示し、y で解除する", async () => {
  const app = await setup();
  await app.select("このプロジェクトの登録を解除する");
  app.details.set(first.id, { ...first, stopTargetCount: 2 });
  await app.press("Enter");
  const confirm = await screen.findByLabelText("操作の確認");
  expect(confirm).toHaveTextContent("AI を止める会話 2 件");
  expect(confirm).toHaveTextContent("ファイルは消しません");
  await act(async () => app.controller.answer(new KeyboardEvent("keydown", { key: "n" })));
  expect(app.writes()).toEqual([]);
  await app.press("Enter");
  await screen.findByLabelText("操作の確認");
  await act(async () => app.controller.answer(new KeyboardEvent("keydown", { key: "y" })));
  await waitFor(() =>
    expect(app.writes()).toEqual([{ method: "DELETE", path: "/api/projects/p1", body: undefined }]),
  );
  expect(app.notify.mock.calls).toEqual([]);
});

it("登録がなければ空の案内と登録の操作を出す", async () => {
  const app = await setup([]);
  await app.select("プロジェクトはまだありません");
  await app.select("プロジェクトを登録する");
  await app.press("Enter");
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("button", { name: "登録先のワークスペース" }), {
      key: "Enter",
    });
  });
  const input = await screen.findByRole("textbox", { name: "プロジェクトのパス" });
  await app.typeAndSave("/tmp/already-registered");
  expect(app.notify).toHaveBeenLastCalledWith("すでに登録されています", "error");
  expect(input).toHaveTextContent("/tmp/already-registered");
  expect(app.navigate).not.toHaveBeenCalled();
});

it.each([
  { path: "/tmp/new-project", notices: [] },
  {
    path: "/tmp/with-notes",
    notices: [["GitHub を使いません / 既定ブランチは main", "info"]],
  },
])(
  "$path を登録すると、応答の notes があるときだけ「 / 」でつないでメッセージに出す",
  async ({ path, notices }) => {
    const app = await setup([]);
    await app.select("プロジェクトを登録する");
    await app.press("Enter");
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: "登録先のワークスペース" }), {
        key: "Enter",
      });
    });
    await screen.findByRole("textbox", { name: "プロジェクトのパス" });
    await app.typeAndSave(path);
    await waitFor(() => expect(app.navigate).toHaveBeenCalledWith("/settings?project=p3"));
    expect(app.destinationNotice()).toEqual(notices);
    expect(app.notify.mock.calls).toEqual([]);
  },
);

async function openRegistration(app: Awaited<ReturnType<typeof setup>>) {
  await app.select("プロジェクトを登録する");
  await app.press("Enter");
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("button", { name: "登録先のワークスペース" }), {
      key: "Enter",
    });
  });
  const input = await screen.findByRole("textbox", { name: "プロジェクトのパス" });
  const view = EditorView.findFromDOM(input)!;
  const key = (key: string, ctrlKey = false) =>
    act(async () => {
      fireEvent.keyDown(input, { key, ctrlKey });
    });
  const type = (text: string) =>
    act(async () =>
      view.dispatch({
        changes: { from: view.state.doc.length, insert: text },
        selection: { anchor: view.state.doc.length + text.length },
      }),
    );
  const rows = () =>
    within(screen.getByRole("listbox", { name: "補完の候補の一覧" }))
      .getAllByRole("option")
      .map(
        (option) =>
          `${option.getAttribute("aria-selected") === "true" ? ">" : " "}${option.firstElementChild?.textContent}`,
      );
  const listedRows = async (expected: string[]) => {
    await waitFor(() => expect(rows()).toEqual(expected));
    return rows();
  };
  return { input, key, type, rows, listedRows };
}

it("（US-001）登録の入力欄を開くと、ホームディレクトリの直下のディレクトリが候補のウィンドウに並び、打った文字で絞られる。Ctrl+n で選んで Enter を押すと、そのパスが入り、Git のリポジトリでなければその中のディレクトリが続けて並ぶ", async () => {
  const app = await setup([]);
  const registration = await openRegistration(app);
  const opened = await registration.listedRows([">~/src/", " ~/work/"]);
  await registration.type("~/src/sh");
  const narrowed = await registration.listedRows([
    ">~/src/shop-api/",
    " ~/src/shop-notes/",
    " ~/src/Shop-web/",
  ]);
  await registration.key("n", true);
  const chosen = registration.rows();
  await registration.key("Enter");
  const inner = await registration.listedRows([">~/src/shop-notes/drafts/"]);
  expect({
    opened,
    narrowed,
    chosen,
    text: registration.input.textContent,
    inner,
    writes: app.writes(),
    listings: app.fetcher.mock.calls.flatMap(([path]) =>
      typeof path === "string" && path.startsWith("/api/path-candidates") ? [path] : [],
    ),
  }).toEqual({
    opened: [">~/src/", " ~/work/"],
    narrowed: [">~/src/shop-api/", " ~/src/shop-notes/", " ~/src/Shop-web/"],
    chosen: [" ~/src/shop-api/", ">~/src/shop-notes/", " ~/src/Shop-web/"],
    text: "~/src/shop-notes/",
    inner: [">~/src/shop-notes/drafts/"],
    writes: [],
    listings: ["~/", "~/src/", "~/src/shop-notes/"].map(
      (directory) => `/api/path-candidates?directory=${encodeURIComponent(directory)}`,
    ),
  });
});

it("（US-001）登録の入力欄で Git のリポジトリの候補を ↓ で選んで Enter を押すと、ウィンドウが閉じ、もう一度 Enter を押すとそのリポジトリが登録される", async () => {
  const app = await setup([]);
  const registration = await openRegistration(app);
  await registration.type("~/src/s");
  await registration.listedRows([">~/src/shop-api/", " ~/src/shop-notes/", " ~/src/Shop-web/"]);
  await registration.key("ArrowDown");
  await registration.key("ArrowDown");
  await registration.key("Enter");
  const accepted = {
    text: registration.input.textContent,
    window: screen.queryByLabelText("補完の候補"),
  };
  await registration.key("Enter");
  await waitFor(() => expect(app.navigate).toHaveBeenCalledWith("/settings?project=p3"));
  expect({ accepted, writes: app.writes() }).toEqual({
    accepted: { text: "~/src/Shop-web/", window: null },
    writes: [
      {
        method: "POST",
        path: "/api/projects",
        body: { path: "~/src/Shop-web/", workspaceId: "00000000000000000000000000" },
      },
    ],
  });
});

it("全体の一時停止と再開をコマンドで保存し、設定を読み直して表示する", async () => {
  const app = await setup();
  await act(async () => app.controller.command(":pause"));
  await app.select("自動フロー  停止中");
  expect(app.buffer()).toHaveTextContent("自動フローを再開する");
  await act(async () => app.controller.command(":flow-resume"));
  await app.select("自動フロー  動作中");
  expect(app.buffer()).toHaveTextContent("自動フローを一時停止する");
  expect(app.notify.mock.calls).toEqual([]);
  await act(async () => app.externalFlowChange(true));
  await app.select("自動フロー  停止中");
  expect(app.buffer()).toHaveTextContent("自動フローを再開する");
  expect(app.writes()).toEqual([
    { path: "/api/settings/flow-paused", method: "PUT", body: { paused: true } },
    { path: "/api/settings/flow-paused", method: "PUT", body: { paused: false } },
  ]);
});

it("全体の一時停止後の読み直しを配信が引き継いだら、最新の失敗だけを一度知らせる", async () => {
  const app = await setup();
  let failSaveRead!: (error: Error) => void;
  app.load
    .mockReturnValueOnce(new Promise<Settings>((_, reject) => (failSaveRead = reject)))
    .mockRejectedValueOnce(new Error("最新の設定を取得できません"));

  await act(async () => {
    void app.controller.command(":pause");
  });
  await act(async () => app.externalFlowChange(true));
  await act(async () => failSaveRead(new Error("古い読み直しの失敗")));

  expect(app.writes()).toEqual([
    { path: "/api/settings/flow-paused", method: "PUT", body: { paused: true } },
  ]);
  expect(app.notify).toHaveBeenCalledExactlyOnceWith("最新の設定を取得できません", "error");
});

it("プロジェクトの操作で一時停止し、そのプロジェクトの配信だけで設定を読み直す", async () => {
  const app = await setup();
  await app.select("このプロジェクトの自動フローを一時停止する");
  await app.press("Enter");
  await app.select("このプロジェクトの自動フローを再開する");
  expect(app.writes()).toEqual([
    { path: "/api/projects/p1", method: "PATCH", body: { flowPaused: true } },
  ]);
  app.details.set(first.id, { ...first, model: "sonnet", flowPaused: true, settingsRevision: 2 });
  const reads = app.fetcher.mock.calls.length;
  await act(async () => app.inboxChanged(["unrelated"]));
  expect(app.fetcher.mock.calls.length).toBe(reads);
  await act(async () => app.inboxChanged([first.id]));
  await app.select("モデル  sonnet");
});

it("名前の指定、現在の会話、ツリーに無い issue から設定を開き、取り込みと利用量へ移る", async () => {
  const app = await setup([first, second], "/settings?project=p2");
  await app.select("プロジェクト web");
  await act(async () => app.controller.command(":set shop-api"));
  expect(app.navigate).toHaveBeenLastCalledWith("/settings?project=p1");
  app.controller.options.url = "/conversations/c2";
  await act(async () => app.controller.command(":set"));
  expect(app.navigate).toHaveBeenLastCalledWith("/settings?project=p2");
  app.controller.options.url = "/issues/closed-issue";
  app.navigate.mockClear();
  await act(async () => app.controller.command(":set"));
  expect(app.navigate).toHaveBeenLastCalledWith("/settings?project=p2");
  await app.select("GitHub の issue を下書きとして取り込む");
  await app.press("Enter");
  expect(app.navigate).toHaveBeenLastCalledWith("/projects/p2/import");
  await app.select("利用量を見る");
  await app.press("Enter");
  expect(app.navigate).toHaveBeenLastCalledWith("/usage");
});

it("値の欄の行から、番号を受け付けてメニューの操作を実行する", async () => {
  const app = await setup();
  await app.select("実装の同時実行");
  const registration = app
    .rows()
    .find((line) => line.textContent?.includes("プロジェクトを登録する"));
  const menuNumber = registration?.textContent?.match(/^\s*(\d+)/)?.[1];
  expect(menuNumber).toBeDefined();
  for (const digit of menuNumber ?? "") await app.press(digit);
  await app.press("Enter");
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("button", { name: "登録先のワークスペース" }), {
      key: "Enter",
    });
  });
  expect(await screen.findByRole("textbox", { name: "プロジェクトのパス" })).toBeVisible();
});

it("ツリー先頭が変わると、対象を明記した解除確認を解除し、古い対象を削除しない", async () => {
  const app = await setup([second]);
  await app.select("このプロジェクトの登録を解除する");
  await app.press("Enter");
  expect(await screen.findByLabelText("操作の確認")).toHaveTextContent(`「${second.name}」`);

  await act(async () => {
    app.details.clear();
    app.details.set(first.id, first);
    app.details.set(second.id, second);
    await app.refreshProjects();
  });
  await app.select(`プロジェクト ${first.name}`);
  expect(screen.queryByLabelText("操作の確認")).not.toBeInTheDocument();
  await app.press("y");
  expect(app.writes()).toEqual([]);
});

it("解除の件数を待つ間に値を書き始めると、後から届いた確認は表示しない", async () => {
  const app = await setup();
  await app.select("このプロジェクトの登録を解除する");
  let release!: (response: Response) => void;
  app.fetcher.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      release = resolve;
    }),
  );
  await app.press("Enter");
  await app.select("名前");
  await app.press("i");
  const editor = await screen.findByRole("textbox", { name: "名前" });
  await act(async () => release(Response.json({ ...first, stopTargetCount: 2 })));

  expect(editor).toHaveFocus();
  expect(screen.queryByLabelText("操作の確認")).not.toBeInTheDocument();
  expect(app.writes()).toEqual([]);
});

it("旧プロジェクトの欄を書いているあいだに先頭が替わると、書きかけの欄を閉じて新しい先頭の値に書き込まない", async () => {
  const app = await setup([second]);
  await app.select("名前");
  await app.press("i");
  const input = await screen.findByRole("textbox", { name: "名前" });
  expect(input).toHaveFocus();
  fireEvent.change(input, { target: { value: "renamed" } });

  await act(async () => {
    app.details.clear();
    app.details.set(first.id, first);
    app.details.set(second.id, second);
    await app.refreshProjects();
  });
  await waitFor(() => expect(app.buffer()).toHaveTextContent(`プロジェクト ${first.name}`));

  expect(screen.queryByRole("textbox", { name: "名前" })).toBeNull();
  expect(app.writes()).toEqual([]);
  expect(app.buffer()).toHaveTextContent(`名前 ${first.name}`);
});

it("明示 URL の対象が解除されたら、別の対象を表示せずその編集欄を閉じる", async () => {
  const app = await setup([first, second], "/settings?project=p2");
  await app.select("許可の扱い");
  await app.press("i");
  expect(screen.getByRole("menu", { name: "許可の扱いの選択肢" })).toBeVisible();

  await act(async () => {
    app.details.delete(second.id);
    app.inboxChanged([second.id]);
    await app.refreshProjects();
  });

  expect(await screen.findByRole("alert")).toHaveTextContent("プロジェクトが見つかりません");
  expect(screen.queryByRole("menu", { name: "許可の扱いの選択肢" })).not.toBeInTheDocument();
  expect(app.controller.snapshot().field).toBeNull();
  expect(screen.queryByText(`プロジェクト ${first.name}`)).not.toBeInTheDocument();
  expect(app.navigate).not.toHaveBeenCalled();
});

it.each([{ keys: ["k", "j"], mode: "NORMAL", operation: "カーソルを元の行へ戻す" }])(
  "件数を待つ間に別の操作を始めると確認を出さない ($operation)",
  async ({ keys, mode }) => {
    const app = await setup();
    await app.select("このプロジェクトの登録を解除する");
    let release!: (response: Response) => void;
    app.fetcher.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
    );
    await app.press("Enter");
    for (const key of keys) await app.press(key);
    expect(app.controller.snapshot().mode).toBe(mode);
    await act(async () => release(Response.json({ ...first, stopTargetCount: 2 })));

    expect(screen.queryByLabelText("操作の確認")).not.toBeInTheDocument();
    await app.press("y");
    expect(app.writes()).toEqual([]);
  },
);

it.each([
  { action: "カーソルで選んだ値を確定する", digits: "", next: ["astra", "sol"], saved: "sol" },
  { action: "番号が同じ値を指す", digits: "2", next: ["sol", "astra"], saved: "sol" },
  { action: "番号が別の値を指す", digits: "2", next: ["astra", "sol"], saved: null },
  { action: "カーソルが指す値が消える", digits: "", next: ["astra"], saved: null },
])(
  "開いたモデル一覧を読み直しても別の値を保存しない ($action)",
  async ({ digits, next, saved }) => {
    let answer!: (response: Response) => void;
    let reads = 0;
    const list = (ids: string[]) =>
      Response.json({ models: ids.map((id) => ({ id, displayName: id, isDefault: false })) });
    const app = await setup(
      [{ ...first, provider: "codex", model: "sol" }],
      "/settings",
      undefined,
      {
        models: async () =>
          reads++ === 0
            ? list(["sol"])
            : new Promise((resolve) => {
                answer = resolve;
              }),
      },
    );
    await app.select("モデル  sol");
    await waitFor(() => expect(reads).toBe(1));
    await app.press("Enter");
    expect(screen.getByRole("menu")).toHaveTextContent("2sol");
    if (digits) await app.press(digits);
    await act(async () => answer(list(next)));
    if (saved === null) {
      expect(screen.queryByRole("menu")).toBeNull();
      expect(app.writes()).toEqual([]);
    } else {
      await app.press("Enter");
      expect(app.writes()).toEqual([
        {
          path: "/api/projects/p1",
          method: "PATCH",
          body: { model: saved, expectedProvider: "codex" },
        },
      ]);
    }
  },
);

it.each([
  { digits: "01", swapped: 10, selected: null },
  { digits: "1", swapped: 2, selected: "sol" },
])(
  "モデルの番号を入力中に、その後も指定できる番号の対応が変わると選択を取り消す ($digits 入力後に $swapped 番を交換)",
  async ({ digits, swapped, selected }) => {
    const models = Array.from({ length: 8 }, (_, index) => `model-${index + 2}`);
    const initial = [...models, "sol", "astra"];
    const refreshed = initial.slice();
    const index = swapped - 2;
    refreshed.splice(index, 2, initial[index + 1], initial[index]);
    const list = (ids: string[]) =>
      Response.json({ models: ids.map((id) => ({ id, displayName: id, isDefault: false })) });
    const refresh = deferredResponse();
    let reads = 0;
    const app = await setup(
      [{ ...first, provider: "codex", model: "sol" }],
      "/settings",
      undefined,
      {
        models: async () => (reads++ === 0 ? list(initial) : refresh.promise),
      },
    );

    await app.select("モデル  sol");
    await waitFor(() => expect(reads).toBe(1));
    await app.press("Enter");
    expect(screen.getAllByRole("menuitemradio")[9].textContent).toBe("10sol");
    for (const digit of digits) await app.press(digit);
    await act(async () => refresh.resolve(list(refreshed)));

    if (selected === null) expect(screen.queryByRole("menu")).toBeNull();
    await app.press("0");
    await app.press("Enter");
    expect(app.writes().map(({ body }) => body)).toEqual(
      selected ? [{ model: selected, expectedProvider: "codex" }] : [],
    );
  },
);

it("切断中に設定を開き直すと、選んだプロジェクトの最後の設定だけを表示する", async () => {
  const url = "/settings?project=p1";
  const navigation = createNavigation(parseRoute(url), () => {});
  const readProject = vi.fn(async (project: ProjectSettings) => Response.json(project));
  const app = await setup([first, second], url, undefined, { navigation, readProject });
  expect(await screen.findByText("プロジェクト shop-api", { exact: true })).toBeVisible();
  await act(async () => navigation.navigate("/settings?project=p2"));
  expect(await screen.findByText("プロジェクト web", { exact: true })).toBeVisible();

  app.load.mockRejectedValueOnce(new Error("設定を取得できません"));
  readProject.mockRejectedValueOnce(new Error("プロジェクトを取得できません"));
  await act(async () => navigation.navigate(url));

  expect(screen.getByRole("alert").textContent).toBe("設定を取得できません");
  expect(screen.getByText("プロジェクト shop-api", { exact: true })).toBeVisible();
  expect(screen.queryByText("プロジェクト web", { exact: true })).toBeNull();
});

it("設定を離れてから一時停止の保存が完了しても、切断中に開き直すと停止中のプロジェクトを再開できる", async () => {
  const url = "/settings?project=p1";
  const navigation = createNavigation(parseRoute(url), () => {});
  const saved = deferredResponse();
  const readProject = vi.fn(async (project: ProjectSettings) => Response.json(project));
  const app = await setup([first], url, undefined, {
    navigation,
    readProject,
    saveSettings: () => saved.promise,
  });
  await app.select("このプロジェクトの自動フローを一時停止する");
  await app.press("Enter");
  await act(async () => navigation.navigate("/help"));
  readProject.mockRejectedValue(new Error("プロジェクトを取得できません"));
  await act(async () => saved.resolve(Response.json(app.details.get(first.id))));
  app.load.mockRejectedValueOnce(new Error("設定を取得できません"));
  await act(async () => navigation.navigate(url));

  expect(app.notify.mock.calls).toEqual([]);
  expect(screen.getByRole("alert").textContent).toBe("設定を取得できません");
  expect(app.rows().map((row) => row.textContent)).toEqual(
    expect.arrayContaining(["このプロジェクトの自動フロー  停止中"]),
  );
  expect(screen.getByText("このプロジェクトの自動フローを再開する")).toBeVisible();
});

it("別画面で配信の取得結果を受け取ってから切断したら、開き直した設定には新しい許可の扱いが残る", async () => {
  const url = "/settings?project=p1";
  const navigation = createNavigation(parseRoute(url), () => {});
  const broadcast = deferredResponse();
  const readProject = vi.fn(async (project: ProjectSettings) => Response.json(project));
  const app = await setup([first], url, undefined, { navigation, readProject });
  await app.select("許可の扱い");
  readProject.mockReturnValueOnce(broadcast.promise);
  await act(async () => app.inboxChanged([first.id]));
  await act(async () => navigation.navigate("/help"));
  await act(async () =>
    broadcast.resolve(Response.json({ ...first, permissionMode: "default", settingsRevision: 1 })),
  );
  app.load.mockRejectedValueOnce(new Error("設定を取得できません"));
  readProject.mockRejectedValueOnce(new Error("プロジェクトを取得できません"));
  await act(async () => navigation.navigate(url));

  expect(screen.getByRole("alert").textContent).toBe("設定を取得できません");
  expect(screen.getByText("毎回確認する (default)")).toBeVisible();
});

it("設定を開き直すと Codex のモデル一覧の過去の失敗を消し、新しい失敗は表示する", async () => {
  const fresh = deferredResponse();
  const retry = deferredResponse();
  const error = "Codex のモデルの一覧を読めませんでした:";
  const previousFailure = `${error} 以前の取得に失敗しました`;
  const currentFailure = `${error} 今回の取得に失敗しました`;
  const failed = (message: string) => Response.json({ error: { message } }, { status: 502 });
  const models = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(failed(previousFailure))
    .mockReturnValueOnce(fresh.promise)
    .mockReturnValue(retry.promise);
  const app = await setup([{ ...first, provider: "codex", model: "sol" }], "/settings", undefined, {
    models,
  });
  expect(await screen.findByText(previousFailure)).toBeVisible();

  await app.reopen();
  await waitFor(() => expect(models).toHaveBeenCalledTimes(2));

  expect(screen.queryByText(previousFailure)).not.toBeInTheDocument();
  await act(async () => fresh.resolve(failed(currentFailure)));
  expect(screen.getByText(currentFailure)).toBeVisible();
  await app.select("モデル  sol");
  await app.press("Enter");
  expect(screen.getAllByRole("menuitemradio").map((option) => option.textContent)).toEqual([
    "1Codex の既定",
    "2sol",
  ]);
  await act(async () => {
    retry.resolve(Response.json({ models: [{ id: "sol", displayName: "Sol", isDefault: true }] }));
  });
  expect(screen.queryByText(currentFailure)).not.toBeInTheDocument();
});

it("StrictMode でも設定を開いたときにプロジェクト設定の GET を 1 回送る", async () => {
  const app = await setup([first], "/settings?project=p1", undefined, { strictMode: true });

  expect(await screen.findByText("プロバイダー", { exact: true })).toBeVisible();
  const reads = app.fetcher.mock.calls.filter(
    ([path, init]) => path === "/api/projects/p1" && (init?.method ?? "GET") === "GET",
  );
  expect(reads).toHaveLength(1);
});

it("プロバイダーの保存に成功したら、直後の設定の読み直しに失敗しても応答の値を表示する", async () => {
  const app = await setup([{ ...first, model: "sonnet" }], "/settings", undefined, {
    readProject: async (project) =>
      project.provider === "codex" ? new Response(null, { status: 503 }) : Response.json(project),
  });

  await app.choose("プロバイダー", "Codex");

  expect(app.buffer()).toHaveTextContent("プロバイダー Codex");
  expect(app.buffer()).toHaveTextContent("モデル Codex の既定");
});

it("別画面の設定を読んだ後にプロバイダーの保存が成功したら、読み直しに失敗しても両方を表示する", async () => {
  const response = deferredResponse();
  let failRead = false;
  const app = await setup([{ ...first, model: "sonnet" }], "/settings", undefined, {
    readProject: async (project) =>
      failRead ? new Response(null, { status: 503 }) : Response.json(project),
    saveProvider: () => response.promise,
  });

  await app.choose("プロバイダー", "Codex");
  const observed = {
    ...first,
    settingsRevision: 1,
    model: "sonnet",
    permissionMode: "default" as const,
  };
  await act(async () => {
    app.details.set(first.id, observed);
    app.inboxChanged([first.id]);
  });
  expect(screen.getByText("毎回確認する (default)", { exact: true })).toBeVisible();

  const saved = { ...observed, settingsRevision: 2, provider: "codex" as const, model: null };
  failRead = true;
  await act(async () => {
    app.details.set(first.id, saved);
    response.resolve(Response.json(saved));
  });

  expect(screen.getByText("Codex", { exact: true })).toBeVisible();
  expect(screen.getByText("Codex の既定", { exact: true })).toBeVisible();
  expect(screen.getByText("毎回確認する (default)", { exact: true })).toBeVisible();
});

it("同じ欄の二つの保存が発行の逆順で確定したら、後で確定した値を表示する", async () => {
  let commitFirstSave!: () => void;
  const canCommit = new Promise<void>((resolve) => (commitFirstSave = resolve));
  let failRead = false;
  const app = await setup([first], "/settings", undefined, {
    readProject: async (project) =>
      failRead ? new Response(null, { status: 503 }) : Response.json(project),
    beforeSaveSettings: (patch) => (patch.permissionMode === "default" ? canCommit : undefined),
  });

  failRead = true;
  await app.choose("許可の扱い", "毎回確認する (default)");
  await app.reopen();
  await app.choose("許可の扱い", "編集だけ確認しない (acceptEdits)");
  expect(screen.getByText("編集だけ確認しない (acceptEdits)", { exact: true })).toBeVisible();

  await act(async () => commitFirstSave());

  expect(screen.getByText("毎回確認する (default)", { exact: true })).toBeVisible();
});

it("再登録した設定を読んだ後に解除時の応答が届いても、設定を表示し続ける", async () => {
  const removed = deferredResponse();
  const app = await setup();
  app.fetcher.mockReturnValueOnce(removed.promise);
  await act(async () => app.inboxChanged([first.id]));

  await act(async () => {
    app.details.set(first.id, { ...first, settingsRevision: 2 });
    app.inboxChanged([first.id]);
  });
  expect(screen.getByText("Claude Code", { exact: true })).toBeVisible();

  await act(async () =>
    removed.resolve(
      new Response(null, {
        status: 404,
        headers: { [projectSettingsRevisionHeader]: "1" },
      }),
    ),
  );

  expect(screen.getByText("Claude Code", { exact: true })).toBeVisible();
});

it("モデルの保存が競合で断られたら、変更通知がなくても現在のプロバイダーを表示する", async () => {
  const message = "プロバイダーが変更されました。モデルを選び直してください。";
  const app = await setup([first], "/settings", undefined, {
    saveModel: async () => Response.json({ error: { message } }, { status: 409 }),
  });
  await app.select("モデル");
  await app.press("Enter");
  app.details.set(first.id, { ...first, provider: "codex", settingsRevision: 1 });

  await act(async () => fireEvent.mouseDown(screen.getByRole("menuitemradio", { name: "2opus" })));

  expect(app.writes().map(({ body }) => body)).toEqual([
    { model: "opus", expectedProvider: "claude" },
  ]);
  expect(app.buffer()).toHaveTextContent("モデル Codex の既定");
  expect(app.notify).toHaveBeenCalledWith(message, "error");
});

it.each(["番号で確定する", "保留を確定する"])(
  "変更通知から設定を読み直す間に旧プロバイダーのモデルを送らない (%s)",
  async (operation) => {
    const refresh = deferredResponse();
    const app = await setup([first], "/settings", undefined, {
      readProject: async (project) =>
        project.provider === "codex" ? refresh.promise : Response.json(project),
    });
    await app.select("モデル");
    if (operation === "番号で確定する") {
      await app.press("Enter");
      await app.press("2");
    } else {
      await app.press("<C-a>");
    }

    const switched = { ...first, provider: "codex" as const };
    await act(async () => {
      app.details.set(first.id, switched);
      app.inboxChanged([first.id]);
    });
    await app.press(operation === "番号で確定する" ? "Enter" : "j");

    expect(app.writes()).toEqual([]);

    await act(async () => refresh.resolve(Response.json(switched)));

    expect(app.buffer()).toHaveTextContent("モデル Codex の既定");
    expect(app.writes()).toEqual([]);
  },
);

it.each([
  { timing: "最新の読み直しの前に確定", whileReading: true },
  { timing: "最新の読み直しの後に確定", whileReading: false },
])(
  "前の読み直しが返らなくても、最新のプロバイダーが同じならモデルを保存する ($timing)",
  async ({ whileReading }) => {
    const earlierRead = deferredResponse();
    const latestRead = deferredResponse();
    const initial = { ...first, model: "sonnet" };
    const latest = { ...initial, settingsRevision: 2, permissionMode: "default" as const };
    const app = await setup([initial]);

    app.fetcher.mockReturnValueOnce(earlierRead.promise);
    await act(async () => app.inboxChanged([first.id]));
    if (whileReading) {
      await app.select("モデル");
      await app.press("<C-x>");
      await app.press("j");
    }

    app.fetcher.mockReturnValueOnce(latestRead.promise);
    await act(async () => {
      app.details.set(first.id, latest);
      app.inboxChanged([first.id]);
    });
    expect(app.writes()).toEqual([]);

    await act(async () => latestRead.resolve(Response.json(latest)));
    expect(app.buffer()).toHaveTextContent("許可の扱い 毎回確認する (default)");
    if (!whileReading) {
      await app.select("モデル");
      await app.press("<C-x>");
      await app.press("j");
    }

    expect(app.writes().map(({ body }) => body)).toEqual([
      { model: "opus", expectedProvider: "claude" },
    ]);
    expect(app.buffer()).toHaveTextContent("モデル opus");
  },
);

it("前の読み直しが失敗しても、最新の読み直しでプロバイダーを確認するまでモデルを送らない", async () => {
  const earlierRead = deferredResponse();
  const latestRead = deferredResponse();
  const app = await setup([{ ...first, model: "sonnet" }]);

  app.fetcher.mockReturnValueOnce(earlierRead.promise);
  await act(async () => app.inboxChanged([first.id]));

  const switched = { ...first, provider: "codex" as const, settingsRevision: 2 };
  app.fetcher.mockReturnValueOnce(latestRead.promise);
  await act(async () => {
    app.details.set(first.id, switched);
    app.inboxChanged([first.id]);
  });
  await act(async () => earlierRead.resolve(new Response(null, { status: 503 })));
  await app.select("モデル");
  await app.press("<C-x>");
  await app.press("j");
  expect(app.writes()).toEqual([]);

  await act(async () => latestRead.resolve(Response.json(switched)));
  expect(app.buffer()).toHaveTextContent("モデル Codex の既定");
  expect(app.writes()).toEqual([]);
});

it("通知後の最新の読み直しが失敗したら、待たせていたモデルの確定を取り消す", async () => {
  const earlierRead = deferredResponse();
  const latestRead = deferredResponse();
  const app = await setup();

  app.fetcher.mockReturnValueOnce(earlierRead.promise);
  await act(async () => app.inboxChanged([first.id]));
  await app.select("モデル");
  await app.press("Enter");
  await act(async () => fireEvent.mouseDown(screen.getByRole("menuitemradio", { name: "2opus" })));

  app.fetcher.mockReturnValueOnce(latestRead.promise);
  await act(async () => app.inboxChanged([first.id]));
  await act(async () => latestRead.resolve(new Response(null, { status: 503 })));
  expect(app.buffer()).toHaveTextContent(
    "プロバイダーを確認できませんでした。モデルを選び直してください。",
  );
  expect(app.buffer()).toHaveTextContent("モデル Claude Code の既定");
  expect(app.writes()).toEqual([]);

  const switched = { ...first, provider: "codex", settingsRevision: 2 };
  await act(async () => earlierRead.resolve(Response.json(switched)));
  expect(app.buffer()).toHaveTextContent("モデル Codex の既定");
  expect(app.writes()).toEqual([]);
});

it("確認に失敗したら、まだ送信待ちに入っていない Ctrl+x のモデル変更も取り消す", async () => {
  const app = await setup([{ ...first, model: "sonnet" }]);
  const failedRead = deferredResponse();
  app.fetcher.mockReturnValueOnce(failedRead.promise);
  await act(async () => app.inboxChanged([first.id]));

  await app.select("モデル");
  await app.press("<C-x>");
  expect(app.buffer()).toHaveTextContent("モデル opus");
  await act(async () => failedRead.resolve(new Response(null, { status: 503 })));

  expect(app.buffer()).toHaveTextContent("モデル sonnet");
  await app.press("j");
  expect(app.writes()).toEqual([]);
});

it.each([
  { provider: "claude", label: "opus", model: "opus" },
  { provider: "codex", label: "Codex の既定", model: null },
] as const)(
  "読み直しの失敗後の再選択は、現在のプロバイダーが $provider のときにだけ対応するモデルで保存する",
  async ({ provider, label, model }) => {
    const app = await setup();
    const earlierRead = deferredResponse();
    const failedRead = deferredResponse();
    const retryRead = deferredResponse();
    app.fetcher.mockReturnValueOnce(earlierRead.promise);
    await act(async () => app.inboxChanged([first.id]));
    app.fetcher.mockReturnValueOnce(failedRead.promise);
    await act(async () => app.inboxChanged([first.id]));
    await act(async () => failedRead.resolve(new Response(null, { status: 503 })));
    await act(async () => earlierRead.resolve(Response.json(first)));

    await app.select("モデル");
    await app.press("Enter");
    await app.press("2");
    app.fetcher.mockImplementationOnce((path, init) => {
      expect([path, init?.method ?? "GET"]).toEqual(["/api/projects/p1", "GET"]);
      return retryRead.promise;
    });
    await app.press("Enter");
    expect(app.writes()).toEqual([]);

    await act(async () => {
      const current = { ...first, provider, settingsRevision: 1 };
      app.details.set(first.id, current);
      retryRead.resolve(Response.json(current));
    });
    expect(app.buffer()).toHaveTextContent(`モデル ${label}`);
    expect(app.writes().map(({ body }) => body)).toEqual(
      model === null ? [] : [{ model, expectedProvider: "claude" }],
    );
  },
);

it("読み直しの失敗後に再選択して 404 を受け取ると、プロジェクトが見つからないことを表示する", async () => {
  const app = await setup();
  app.fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await act(async () => app.inboxChanged([first.id]));
  app.details.delete(first.id);

  await app.choose("モデル", "opus");

  expect(screen.getByText("プロジェクトが見つかりません", { exact: true })).toBeVisible();
  expect(app.writes()).toEqual([]);
});

it("最新の読み直しが保存済みの設定より古い版を返したら、モデルの保存の前提に使わない", async () => {
  const app = await setup([{ ...first, settingsRevision: 2 }]);
  const staleRead = deferredResponse();
  app.fetcher.mockReturnValueOnce(staleRead.promise);
  await act(async () => app.inboxChanged([first.id]));
  await app.choose("モデル", "opus");

  await act(async () => staleRead.resolve(Response.json({ ...first, settingsRevision: 1 })));

  expect(app.buffer()).toHaveTextContent(
    "プロバイダーを確認できませんでした。モデルを選び直してください。",
  );
  expect(app.buffer()).toHaveTextContent("モデル Claude Code の既定");
  expect(app.writes()).toEqual([]);
});

it("先に始まった読み直しの応答でも、サーバーの設定の版が新しければ表示する", async () => {
  const earlierRead = deferredResponse();
  const app = await setup();

  app.fetcher.mockReturnValueOnce(earlierRead.promise);
  await act(async () => app.inboxChanged([first.id]));
  await act(async () => {
    app.details.set(first.id, { ...first, settingsRevision: 1, model: "sonnet" });
    app.inboxChanged([first.id]);
  });
  expect(app.buffer()).toHaveTextContent("モデル sonnet");

  const newest = { ...first, settingsRevision: 2, model: "opus" };
  await act(async () => earlierRead.resolve(Response.json(newest)));
  expect(app.buffer()).toHaveTextContent("モデル opus");
});

it("待っている間に別のプロバイダーへ切り替わったモデル選択は、元のプロバイダーに戻っても送らない", async () => {
  const changedRead = deferredResponse();
  const restoredRead = deferredResponse();
  const app = await setup();

  app.fetcher.mockReturnValueOnce(changedRead.promise);
  await act(async () => app.inboxChanged([first.id]));
  await app.choose("モデル", "opus");
  app.fetcher.mockReturnValueOnce(restoredRead.promise);
  await act(async () => app.inboxChanged([first.id]));

  await act(async () =>
    changedRead.resolve(Response.json({ ...first, settingsRevision: 1, provider: "codex" })),
  );
  expect(screen.getByText("Codex の既定", { exact: true })).toBeVisible();
  await app.select("プロバイダー");
  await app.press("Enter");
  expect(screen.getByRole("menu", { name: "プロバイダーの選択肢" })).toBeVisible();
  await act(async () => restoredRead.resolve(Response.json({ ...first, settingsRevision: 2 })));

  expect(screen.getByText("Claude Code の既定", { exact: true })).toBeVisible();
  expect(app.writes()).toEqual([]);
});

it("別の欄の新しい保存を古い応答で上書きせず、読み直しに失敗しても両方を表示する", async () => {
  const permissionResponse = deferredResponse();
  let failRead = false;
  const app = await setup([first], "/settings", undefined, {
    readProject: async (project) =>
      failRead ? new Response(null, { status: 503 }) : Response.json(project),
    saveSettings: async (saved) =>
      saved.model === null ? permissionResponse.promise : Response.json(saved),
  });

  failRead = true;
  await app.choose("許可の扱い", "毎回確認する (default)");
  const previous = app.details.get(first.id)!;
  await app.choose("モデル", "sonnet");
  await act(async () => permissionResponse.resolve(Response.json(previous)));

  expect(app.buffer()).toHaveTextContent("許可の扱い 毎回確認する (default)");
  expect(app.buffer()).toHaveTextContent("モデル sonnet");
});

it("設定を開き直したあとに同じ欄を保存すると、遅れて届く開き直す前の値を表示しない", async () => {
  const previousResponse = deferredResponse();
  let failRead = false;
  const app = await setup([first], "/settings", undefined, {
    readProject: async (project) =>
      failRead ? new Response(null, { status: 503 }) : Response.json(project),
    saveSettings: async (saved) =>
      saved.permissionMode === "default" ? previousResponse.promise : Response.json(saved),
  });

  failRead = true;
  await app.choose("許可の扱い", "毎回確認する (default)");
  const previous = app.details.get(first.id)!;
  await app.reopen();
  await app.choose("許可の扱い", "編集だけ確認しない (acceptEdits)");
  await act(async () => previousResponse.resolve(Response.json(previous)));

  expect(app.buffer()).toHaveTextContent("許可の扱い 編集だけ確認しない (acceptEdits)");
});

it("Claude Code のモデルの保存応答より先に Codex への変更が届くと、Codex の既定を表示し続ける", async () => {
  const response = deferredResponse();
  const app = await setup([first], "/settings", undefined, {
    saveModel: async (updated) => {
      app.details.set(first.id, updated);
      return response.promise;
    },
  });

  await app.choose("モデル", "sonnet");
  const previous = app.details.get(first.id)!;
  await act(async () => {
    app.details.set(first.id, {
      ...previous,
      settingsRevision: previous.settingsRevision + 1,
      provider: "codex",
      model: null,
    });
    app.inboxChanged([first.id]);
  });
  await app.select("プロバイダー  Codex");
  await act(async () => response.resolve(Response.json(previous)));

  expect(app.buffer()).toHaveTextContent("モデル Codex の既定");
  expect(app.writes().map(({ body }) => body)).toEqual([
    { model: "sonnet", expectedProvider: "claude" },
  ]);
});

it("Codex への切替応答より先に別画面で選んだモデルが届くと、そのモデルを表示し続ける", async () => {
  const response = deferredResponse();
  const app = await setup([{ ...first, model: "sonnet" }], "/settings", undefined, {
    models: async () =>
      Response.json({ models: [{ id: "sol", displayName: "Sol", isDefault: false }] }),
    saveProvider: async (updated) => {
      app.details.set(first.id, updated);
      return response.promise;
    },
  });

  await app.choose("プロバイダー", "Codex");
  const previous = app.details.get(first.id)!;
  await act(async () => {
    app.details.set(first.id, {
      ...previous,
      settingsRevision: previous.settingsRevision + 1,
      model: "sol",
    });
    app.inboxChanged([first.id]);
  });
  await app.select("モデル  Sol");
  await act(async () => response.resolve(Response.json(previous)));

  expect(app.buffer()).toHaveTextContent("モデル Sol");
  expect(app.writes().map(({ body }) => body)).toEqual([{ provider: "codex", model: null }]);
});

it("別画面で保存前のモデルに戻した場合も、古い保存応答で表示を書き換えない", async () => {
  const response = deferredResponse();
  let failRead = false;
  const project = { ...first, model: "opus" };
  const app = await setup([project], "/settings", undefined, {
    readProject: async (project) =>
      failRead ? new Response(null, { status: 503 }) : Response.json(project),
    saveModel: async (updated) => {
      app.details.set(first.id, updated);
      return response.promise;
    },
  });

  await app.choose("モデル", "sonnet");
  expect(app.buffer()).toHaveTextContent("モデル sonnet");
  const previous = app.details.get(first.id)!;
  await act(async () => {
    app.details.set(first.id, { ...project, settingsRevision: previous.settingsRevision + 1 });
    app.inboxChanged([first.id]);
  });
  failRead = true;
  await act(async () => response.resolve(Response.json(previous)));

  expect(app.buffer()).toHaveTextContent("モデル opus");
});

it("配信による設定の読み直しが保存後の読み直しより遅れても、Codex の新しいモデルを表示する", async () => {
  const response = deferredResponse();
  const notificationRead = deferredResponse();
  const app = await setup([{ ...first, model: "sonnet" }], "/settings", undefined, {
    models: async () =>
      Response.json({ models: [{ id: "sol", displayName: "Sol", isDefault: false }] }),
    saveProvider: async (updated) => {
      app.details.set(first.id, updated);
      return response.promise;
    },
  });

  await app.choose("プロバイダー", "Codex");
  const previous = app.details.get(first.id)!;
  app.fetcher.mockImplementationOnce((path) => {
    expect(path).toBe("/api/projects/p1");
    return notificationRead.promise;
  });
  await act(async () => {
    app.details.set(first.id, {
      ...previous,
      settingsRevision: previous.settingsRevision + 1,
      model: "sol",
    });
    app.inboxChanged([first.id]);
  });
  await act(async () => response.resolve(Response.json(previous)));
  await act(async () => notificationRead.resolve(Response.json(previous)));

  expect(app.buffer()).toHaveTextContent("モデル Sol");
});

it("モデルの送信前にプロバイダーが切り替わると、同じ ID が候補にあっても以前の変更を送らない", async () => {
  const app = await setup([first], "/settings", undefined, {
    models: async () =>
      Response.json({ models: [{ id: "opus", displayName: "Opus", isDefault: false }] }),
  });
  await app.select("モデル");
  vi.useFakeTimers();
  try {
    await app.press("<C-a>");
    expect(app.buffer()).toHaveTextContent("モデル opus");

    await act(async () => {
      app.details.set(first.id, { ...first, provider: "codex" });
      app.inboxChanged([first.id]);
    });
    await app.press("j");

    expect(app.buffer()).toHaveTextContent("モデル Codex の既定");
    expect(app.writes()).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("モデル一覧を開いている間にプロバイダーが切り替わると、以前の選択を閉じて新しい値を保つ", async () => {
  const app = await setup([first], "/settings", undefined, {
    models: async () =>
      Response.json({ models: [{ id: "sol", displayName: "Sol", isDefault: false }] }),
  });

  await app.select("モデル");
  await app.press("Enter");
  expect(screen.getByRole("menu", { name: "モデルの選択肢" })).toBeVisible();
  await act(async () => {
    app.details.set(first.id, { ...first, provider: "codex", model: "sol" });
    app.inboxChanged([first.id]);
  });

  expect(screen.queryByRole("menu")).toBeNull();
  expect(app.buffer()).toHaveTextContent("モデル Sol");
  expect(app.writes()).toEqual([]);
});

it("同じプロバイダーの設定を読み直しても、連続で変更したモデルをまとめて保存する", async () => {
  const app = await setup();
  await app.select("モデル");
  vi.useFakeTimers();
  try {
    await app.press("<C-a>");
    await app.press("<C-a>");
    await act(async () => {
      app.details.set(first.id, { ...first, permissionMode: "default" });
      app.inboxChanged([first.id]);
    });

    expect(app.buffer()).toHaveTextContent("モデル sonnet");
    expect(app.buffer()).toHaveTextContent("許可の扱い 毎回確認する (default)");
    expect(app.writes()).toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(500));

    expect(app.writes().map(({ body }) => body)).toEqual([
      { model: "sonnet", expectedProvider: "claude" },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])(
  "プロバイダーの保存待ちはモデルの変更を止め、応答後に操作を再開する (成功=%s)",
  async (success) => {
    let finish!: () => void;
    const app = await setup([{ ...first, model: "sonnet" }], "/settings", undefined, {
      models: async () =>
        Response.json({ models: [{ id: "sol", displayName: "Sol", isDefault: false }] }),
      saveProvider: async (updated) =>
        new Promise((resolve) => {
          finish = () => {
            const current = app.details.get(first.id)!;
            if (success) {
              app.details.set(first.id, {
                ...current,
                provider: updated.provider,
                model: updated.model,
              });
              resolve(Response.json(updated));
            } else {
              resolve(Response.json({ error: { message: "保存できません" } }, { status: 400 }));
            }
          };
        }),
    });
    await app.choose("プロバイダー", "Codex");
    await app.select("モデル");
    await app.press("<CR>");
    expect(screen.queryByRole("menu")).toBeNull();
    await app.press("<C-a>");
    expect(app.buffer()).toHaveTextContent("モデル sonnet");
    await app.press("<C-x>");
    expect(app.buffer()).toHaveTextContent("モデル sonnet");
    await app.choose("許可の扱い", "毎回確認する (default)");
    expect(app.writes().map(({ body }) => body)).toEqual([
      { provider: "codex", model: null },
      { permissionMode: "default" },
    ]);

    await act(async () => finish());
    if (success) {
      await app.select("モデル  Codex の既定");
      await app.choose("モデル", "Sol");
      expect(app.buffer()).toHaveTextContent("毎回確認する (default)");
      expect(app.writes().at(-1)?.body).toEqual({ model: "sol", expectedProvider: "codex" });
    } else {
      await app.select("モデル  sonnet");
      await app.choose("モデル", "haiku");
      expect(app.writes().at(-1)?.body).toEqual({ model: "haiku", expectedProvider: "claude" });
    }
  },
);

it.each(["プロバイダー保存", "モデル保存", "モデル競合"] as const)(
  "%s の PATCH が返ったら、再取得が終わる前でも設定欄を編集できる",
  async (operation) => {
    const response = deferredResponse();
    const refresh = deferredResponse();
    const message = "プロバイダーが変更されました。モデルを選び直してください。";
    let holdRead = false;
    let saved: ProjectSettings | undefined;
    const deferSave = (updated: ProjectSettings) => {
      if (saved) {
        app.details.set(first.id, updated);
        return Promise.resolve(Response.json(updated));
      }
      saved = updated;
      return response.promise;
    };
    const app = await setup([first], "/settings", undefined, {
      saveProvider: deferSave,
      saveModel: deferSave,
      models: async () =>
        Response.json({ models: [{ id: "sol", displayName: "Sol", isDefault: false }] }),
      readProject: (project) =>
        holdRead ? refresh.promise : Promise.resolve(Response.json(project)),
    });

    if (operation === "プロバイダー保存") await app.choose("プロバイダー", "Codex");
    else await app.choose("モデル", "opus");
    await app.select("プロバイダー");
    await app.press("Enter");
    expect(screen.queryByRole("menu")).toBeNull();
    holdRead = true;
    app.fetcher.mockClear();
    await act(async () => {
      if (operation === "モデル競合")
        response.resolve(Response.json({ error: { message } }, { status: 409 }));
      else {
        app.details.set(first.id, saved!);
        response.resolve(Response.json(saved));
      }
    });
    expect(app.fetcher).toHaveBeenCalledWith("/api/projects/p1", undefined);
    if (operation === "モデル競合") expect(app.notify).toHaveBeenCalledWith(message, "error");
    else if (operation === "モデル保存") expect(app.buffer()).toHaveTextContent("モデル opus");
    else expect(app.buffer()).toHaveTextContent("モデル Codex の既定");

    await app.press("Enter");
    expect(screen.getByRole("menu", { name: "プロバイダーの選択肢" })).toBeVisible();
    await app.press("Escape");
    const next =
      operation === "プロバイダー保存"
        ? { label: "Sol", model: "sol", provider: "codex" }
        : { label: "haiku", model: "haiku", provider: "claude" };
    await app.choose("モデル", next.label);
    if (operation === "モデル競合") {
      expect(app.writes()).toEqual([]);
      await act(async () => refresh.resolve(Response.json(app.details.get(first.id))));
    }
    expect(app.writes().map(({ body }) => body)).toEqual([
      { model: next.model, expectedProvider: next.provider },
    ]);
  },
);

it("モデルの保存待ちに設定を開き直しても、応答までは同じプロジェクトのプロバイダーの変更を止める", async () => {
  let finish!: () => void;
  const app = await setup([first, second], "/settings", undefined, {
    saveModel: async (updated) =>
      new Promise((resolve) => {
        finish = () => {
          app.details.set(first.id, updated);
          resolve(Response.json(updated));
        };
      }),
  });
  await app.choose("モデル", "sonnet");
  await app.reopen();
  await app.select("プロバイダー");
  await app.press("<CR>");
  expect(screen.queryByRole("menu")).toBeNull();
  await app.press("<C-a>");
  expect(app.buffer()).toHaveTextContent("プロバイダー Claude Code");

  app.details.delete(first.id);
  app.details.set(first.id, first);
  await act(async () => app.refreshProjects());
  await app.select("プロジェクト web");
  await app.choose("プロバイダー", "Codex");
  expect(app.writes().map(({ path, body }) => [path, body])).toEqual([
    ["/api/projects/p1", { model: "sonnet", expectedProvider: "claude" }],
    ["/api/projects/p2", { provider: "codex", model: null }],
  ]);

  await act(async () => finish());
  app.details.delete(second.id);
  app.details.set(second.id, second);
  await act(async () => app.refreshProjects());
  await app.select("モデル  sonnet");
  await app.choose("プロバイダー", "Codex");
  expect(app.writes().at(-1)).toEqual({
    path: "/api/projects/p1",
    method: "PATCH",
    body: { provider: "codex", model: null },
  });
});

it("表示先を移った後にプロバイダーの確認に失敗しても、保留したモデルを送らず再取得しない", async () => {
  let active = true;
  const app = await setup([first], "/settings", undefined, { active: () => active });
  const read = deferredResponse();
  app.fetcher.mockReturnValueOnce(read.promise);
  await act(async () => app.inboxChanged([first.id]));
  await app.select("モデル");
  await app.press("Enter");
  await act(async () => fireEvent.mouseDown(screen.getByRole("menuitemradio", { name: "2opus" })));
  const count = app.fetcher.mock.calls.length;
  active = false;
  await act(async () => read.resolve(new Response(null, { status: 503 })));
  expect([app.writes(), app.fetcher.mock.calls.length]).toEqual([[], count]);
});

it("所属の Ctrl+a の確定前に他の画面へ移ったら保存後もその画面に残る", async () => {
  const app = await setup();
  await app.select("ワークスペース");
  await app.press("<C-a>");
  await act(async () => app.workspaces.navigate("/help", app.navigate));
  await app.press("j");
  expect(app.writes()).toEqual([
    {
      path: "/api/projects/p1",
      method: "PATCH",
      body: {
        workspaceId: "00000000000000000000000001",
        expectedWorkspaceId: "00000000000000000000000000",
      },
    },
  ]);
  expect(app.navigate.mock.calls.at(-1)).toEqual(["/help"]);
});
