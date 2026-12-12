import {
  createWorkspaceStore,
  type WorkspaceDisplay,
} from "../../../../front/lib/workspaces/store";
import { createWorkspaceApi } from "../../../../front/lib/workspaces/api";
import { createProjectSettingsApi } from "../../../../front/lib/project-settings-api";
import { createServer } from "node:http";
import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { err, ok } from "neverthrow";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { startRunnerApp } from "../../../../runner/app";
import type { AgentPort } from "../../../../runner/modules/conversation/domain/agent-port";
import { ScriptedAgent } from "../../../../runner/modules/conversation/adapter/scripted-agent";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import { openDatabase } from "../../../../shared/db/open";
import {
  projectSettingsRevisionHeader,
  projectSettingsSchema,
} from "../../../../shared/api/project";
import { providerModelsPath } from "../../../../shared/ipc";
import type { ServerMessage } from "../../../../shared/ws";
import { notifications } from "../../../../shared/db/schema";
import { createLifecycleDependencies } from "../../conversation/adapter/lifecycle-dependencies";
import { createUsageDependencies } from "../../conversation/adapter/usage-routes";
import { createInboxRepository } from "../../inbox/adapter/inbox-repository";
import { ScriptedGh } from "../../../../shared/gh/scripted-gh";
import { createApp } from "../../../app";
import { RunnerLink, runnerUnavailable } from "../../../runner-link";
import { WsHub } from "../../../ws-hub";
import { incomingWith } from "../../identity/test-support";
import { createProjectDependencies } from "./project-dependencies";
import { createWorktreeDependencies } from "./worktree-dependencies";
import { FakeGit } from "../../../../test/fake-git";
import { WorkspaceClock } from "./worktree-conversation-test-support";
import { directoriesIn, testEnvironment } from "../../../../test/directories";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ghLoginNote = "gh にログインしていません。ターミナルで gh auth login を実行してください";
const rootNote = "リポジトリの最上位のパスで登録しました";
const defaultSettings = {
  usesGithub: false,
  defaultBranch: "main",
  provider: "claude",
  model: null,
  permissionMode: "bypassPermissions",
  autoStages: ["triage", "design", "impl"],
  designMergeMode: "direct",
  implConcurrency: 5,
  confirmBeforeMergeDefault: false,
  flowPaused: false,
  settingsRevision: 0,
  globalFlowPaused: false,
  stopTargetCount: 0,
};

async function fixture(
  options: {
    ghExit?: number;
    ghStderr?: string;
    beforeHasBranch?: () => Promise<void>;
    beforeOrigin?: () => Promise<void>;
    providerSupportResponse?: () => Promise<Response | undefined>;
    legacyRunner?: boolean;
    codexModelLookupFails?: boolean;
    running?: () => { id: string; projectId: string | null; name: string; worktreeId: null }[];
  } = {},
) {
  const home = realpathSync(createTempHome());
  cleanups.push(() => removeTempHome(home));
  const repository = join(home, "shop-api");
  const fake = new FakeGit();
  fake.init(repository, { files: { "README.md": "fixture\n" } });
  const database = openMigratedDatabase(home);
  cleanups.push(() => database.close());
  const clock = new WorkspaceClock();
  const environment = testEnvironment(home);
  const agent = new ScriptedAgent({
    models: [{ id: "codex-test", displayName: "Codex Test", isDefault: true }],
    rules: [
      {
        match: "^limit$",
        steps: [{ rate_limit: { status: "rejected", resetsAt: 5 } }, { end: "success" }],
      },
      { match: "^background$", steps: [{ background: "t1" }, { end: "success" }] },
      { match: "^done$", steps: [{ end: "success" }] },
      {
        match: "^background-turn$",
        steps: [{ background: "t1" }, { end: "success" }],
        after_background: [{ text: "結果を見ます" }, { hold: true }],
      },
    ],
    fallback: [{ text: "作業中" }, { hold: true }],
  });
  const modelAgent: AgentPort = agent;
  if (options.codexModelLookupFails) {
    const models = modelAgent.models.bind(modelAgent);
    modelAgent.models = async (provider) =>
      provider === "codex" ? err({ message: "Codex のモデルに接続できません" }) : models(provider);
  }
  const runner = await startRunnerApp({
    database,
    environment,
    log: () => {},
    clock,
    agent: modelAgent,
  });
  cleanups.push(() => runner.shutdown());
  let socket = environment.socket;
  if (options.legacyRunner) {
    socket = environment.socket.replace(/\.sock$/, "-old.sock");
    const legacy = createServer((_req, res) => res.writeHead(404).end("404 Not Found"));
    await new Promise<void>((resolve) => legacy.listen(socket, resolve));
    cleanups.push(() => new Promise<void>((resolve) => legacy.close(() => resolve())));
  }
  const link = new RunnerLink({
    socket,
    now: clock.now,
    log: () => {},
    notice: () => {},
    connection: () => {},
  });
  const disconnected = new RunnerLink({
    socket: join(home, "missing.sock"),
    now: clock.now,
    log: () => {},
    notice: () => {},
    connection: () => {},
  });
  const calls: { method: string; path: string; input?: unknown }[] = [];
  let unavailable = false;
  let beforeStop: (() => Promise<void>) | undefined;
  let afterStop: (() => Promise<void>) | undefined;
  const { providerSupportResponse } = options;
  const forward: RunnerLink["forward"] = async (method, path, input, options) => {
    calls.push({ method, path, ...(input === undefined ? {} : { input }) });
    if (path === "/flow/notify") return Response.json({});
    if (path === providerModelsPath("claude") && providerSupportResponse) {
      const response = await providerSupportResponse();
      if (response) return response;
    }
    await beforeStop?.();
    if (unavailable) {
      const result = await disconnected.call(method, path, input);
      if (result.isErr()) return Response.json({ error: result.error }, { status: 503 });
      throw new Error("存在しないソケットへ接続しました");
    }
    const response = await link.call(method, path, input, options);
    await afterStop?.();
    return response.isErr()
      ? Response.json({ error: response.error }, { status: 503 })
      : Response.json(response.value.body, { status: response.value.status });
  };
  const gh = new ScriptedGh({
    fallback: { stdout: "", stderr: "unexpected gh command", exit_code: 1 },
    responses: [
      {
        match: "^repo view",
        stdout: "{}",
        stderr: options.ghStderr ?? "",
        exit_code: options.ghExit ?? 0,
      },
    ],
  });
  const hub = new WsHub(database.sqlite, {
    inbox: { repository: createInboxRepository(() => database.db), resetTime: () => "" },
    now: clock.now,
    id: () => "new-notice",
  });
  const messages: ServerMessage[] = [];
  const client = {
    bufferedAmount: 0,
    send: (data: string) => messages.push(JSON.parse(data)),
    close: () => {},
  };
  hub.add(client);
  hub.receive(client, { op: "subscribe", topic: "inbox" });
  let projectNumber = 0;
  const git = fake.projectPort();
  const worktrees = createWorktreeDependencies(() => database, {
    git: fake.worktreePort(),
    now: clock.now,
    inboxChanged: () => {},
  });
  const app = createApp({
    build: "test",
    usage: createUsageDependencies(() => database, clock.now),
    lifecycle: createLifecycleDependencies({
      database: () => database,
      home,
      runner: { forward },
      worktrees,
      now: clock.now,
      changed: () => {},
      withdraw: async () => {},
      log: () => {},
    }),
    inbox: {
      terminals: options.running,
      repository: createInboxRepository(() => database.db),
      resetTime: () => "",
      notifications: {
        list: (limit, scope) => hub.listNotifications(limit, scope),
        dismiss: (ids) => hub.dismissNotifications(ids),
      },
    },
    projects: createProjectDependencies(() => database, {
      runner: () => ({ forward }),
      workspaceCreated: () => hub.inbox(),
      terminals: options.running
        ? () => ({ projectId: (id) => options.running?.().find((t) => t.id === id)?.projectId })
        : undefined,
      changed: (id, membershipChanged) =>
        hub.notice({ kind: "project", project_id: id }, membershipChanged),
      notifications: {
        dismissProject: (id, at) => hub.projectRemoved(id, at),
        restoreProject: (id) => hub.projectRestored(id),
      },
      git:
        options.beforeHasBranch || options.beforeOrigin
          ? {
              ...git,
              origin: async (...args) => {
                await options.beforeOrigin?.();
                return git.origin(...args);
              },
              hasBranch: async (...args) => {
                await options.beforeHasBranch?.();
                return git.hasBranch(...args);
              },
            }
          : git,
      gh,
      home,
      now: clock.now,
      id: () => `p${++projectNumber}`,
    }),
    worktrees,
  });
  const fetchApi = (path: string, method = "GET", body?: unknown) =>
    app.request(
      path,
      {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
      },
      incomingWith("127.0.0.1", 1234),
    );
  async function request(path: string, method = "GET", body?: unknown) {
    const response = await fetchApi(path, method, body);
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  const register = (path = repository, name?: string) =>
    request("/api/projects", "POST", { path, ...(name === undefined ? {} : { name }) });
  async function start(
    message: string,
    state: "working" | "usage_limited" | "idle",
    projectId = "p1",
    cwd = repository,
  ) {
    const { conversationId } = (
      await runner.runtime.start({
        projectId,
        kind: "impl",
        cwd,
        title: message,
        message,
      })
    )._unsafeUnwrap();
    await vi.waitFor(() => expect(runner.runtime.store.get(conversationId)?.runState).toBe(state));
    return conversationId;
  }
  return {
    agent,
    calls,
    clock,
    database,
    fake,
    fetchApi,
    gh,
    home,
    ipc: (path: string, input: unknown) =>
      link.call("POST", path, input).then((result) => result._unsafeUnwrap()),
    messages,
    register,
    repository,
    request,
    runner,
    start,
    setUnavailable: () => {
      unavailable = true;
    },
    beforeStop: (callback: () => Promise<void>) => {
      beforeStop = callback;
    },
    afterStop: (callback: () => Promise<void>) => {
      afterStop = callback;
    },
  };
}

it("Git のリポジトリではないディレクトリを登録せず理由を返す", async () => {
  const f = await fixture();
  expect(await f.register(f.home)).toEqual({
    status: 400,
    body: {
      error: {
        code: "not_a_repository",
        message: `Git のリポジトリではありません: ${f.home}。リポジトリのパスを指定してください`,
      },
    },
  });
  expect(f.database.sqlite.prepare("SELECT * FROM projects").all()).toEqual([]);
  expect(f.calls).toEqual([]);
});

it("ホームからのサブディレクトリとシンボリックリンクを最上位の同じパスへ解決する", async () => {
  const f = await fixture();
  mkdirSync(join(f.repository, "src"));
  symlinkSync(join(f.repository, "src"), join(f.home, "source"));
  expect(await f.register("~/source")).toEqual({
    status: 201,
    body: {
      project: {
        id: "p1",
        name: "shop-api",
        path: f.repository,
        usesGithub: false,
        defaultBranch: "main",
      },
      restored: false,
      notes: [rootNote],
    },
  });
  expect(await f.register()).toEqual({
    status: 409,
    body: { error: { code: "conflict", message: "このパスはすでに登録されています。" } },
  });
  expect(f.calls).toEqual([{ method: "POST", path: "/flow/notify", input: { project_id: "p1" } }]);
});

it("別の作業場所を登録せずリポジトリ本体を案内する", async () => {
  const f = await fixture();
  const worktree = join(f.home, "separate");
  f.fake.addWorktree(f.repository, worktree, { branch: "feature", start: "refs/heads/main" });
  expect(await f.register(worktree)).toEqual({
    status: 400,
    body: {
      error: {
        code: "invalid_input",
        message: `これは worktree です。リポジトリ本体のパス ${f.repository} を指定してください`,
      },
    },
  });
  expect(f.database.sqlite.prepare("SELECT id FROM projects").all()).toEqual([]);
});

it("gh の未ログインを通知し、手元の既定ブランチで登録する", async () => {
  const f = await fixture({
    ghExit: 1,
    ghStderr: "To get started with GitHub CLI, please run:  gh auth login",
  });
  f.fake.setOrigin(f.repository, "git@github.com:example/shop.git");
  f.fake.setRemoteRef(f.repository, "trunk", f.fake.head(f.repository));
  f.fake.setRemoteHead(f.repository, "trunk");
  expect(await f.register()).toEqual({
    status: 201,
    body: {
      project: {
        id: "p1",
        name: "shop-api",
        path: f.repository,
        usesGithub: false,
        defaultBranch: "main",
      },
      restored: false,
      notes: [ghLoginNote],
    },
  });
});

it("設定を全項目で検査し、一部が不正な間は書き込みも配信もしない", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  const original = { id: "p1", name: "shop-api", path: f.repository, ...defaultSettings };
  expect(await f.request("/api/projects/p1")).toEqual({ status: 200, body: original });
  const invalid = { name: "new-name", defaultBranch: "missing" };
  expect(await f.request("/api/projects/p1", "PATCH", invalid)).toEqual({
    status: 400,
    body: {
      error: {
        code: "invalid_input",
        message: "指定された既定ブランチが手元にありません。",
      },
    },
  });
  expect(await f.request("/api/projects/p1")).toEqual({ status: 200, body: original });
  f.fake.branch(f.repository, "release");
  const patch = {
    defaultBranch: "release",
    model: "sonnet",
    autoStages: [],
    confirmBeforeMergeDefault: true,
    implConcurrency: 20,
  };
  const updated = { ...original, ...patch, settingsRevision: 1 };
  expect(await f.request("/api/projects/p1", "PATCH", patch)).toEqual({
    status: 200,
    body: updated,
  });
  expect(await f.request("/api/projects/p1")).toEqual({ status: 200, body: updated });
  const notify = { method: "POST", path: "/flow/notify", input: { project_id: "p1" } };
  expect(f.calls).toEqual([notify, notify]);
  const changed = (seq: number) => ({
    topic: "inbox",
    seq,
    type: "changed",
    payload: { conversation_ids: [], issue_ids: [], project_ids: ["p1"] },
  });
  expect(f.messages).toEqual([
    changed(1),
    {
      topic: "app",
      seq: 2,
      type: "usage_windows",
      payload: { windows: { claude: null, codex: null }, providers: ["claude"] },
    },
    { ...changed(3), payload: { ...changed(3).payload, membership_changed: false } },
  ]);
});

it("作業中と利用枠待ちを止めて解除し、同じ記録と設定で戻しても再開しない", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  expect((await f.request("/api/projects/p1", "PATCH", { name: "restored-name" })).status).toBe(
    200,
  );
  const working = await f.start("work", "working");
  const limited = await f.start("limit", "usage_limited");
  const queued = await f.runner.runtime.send(working, {
    text: "あとで",
    images: [],
    origin: "developer",
  });
  expect(queued.isOk()).toBe(true);
  const queuedBefore = f.runner.runtime.store.queue(working);
  expect(queuedBefore.map(({ text }) => text)).toEqual(["あとで"]);
  const restarted = (
    await f.runner.runtime.start({
      projectId: "p1",
      kind: "design",
      cwd: f.repository,
      title: "再起動",
    })
  )._unsafeUnwrap().conversationId;
  f.runner.runtime.record(restarted, [{ type: "stopped", payload: { reason: "restarted" } }]);
  const stoppedIds = [working, limited, restarted].sort();
  expect(await f.request("/api/projects/p1")).toEqual({
    status: 200,
    body: {
      id: "p1",
      name: "restored-name",
      path: f.repository,
      ...defaultSettings,
      settingsRevision: 1,
      stopTargetCount: 3,
    },
  });
  expect(await f.request("/api/projects/p1", "DELETE")).toEqual({
    status: 200,
    body: { stoppedConversationIds: stoppedIds },
  });
  const removed = await f.fetchApi("/api/projects/p1");
  expect({ status: removed.status, body: await removed.json() }).toEqual({
    status: 404,
    body: { error: { code: "not_found", message: "プロジェクトが見つかりません。" } },
  });
  expect(removed.headers.get(projectSettingsRevisionHeader)).toBe("2");
  expect(await f.request("/api/projects/p1", "DELETE")).toEqual({
    status: 404,
    body: { error: { code: "not_found", message: "プロジェクトが見つかりません。" } },
  });
  expect(f.database.sqlite.prepare("SELECT removed_at FROM projects WHERE id='p1'").get()).toEqual({
    removed_at: 1000,
  });
  expect(existsSync(join(f.repository, "README.md"))).toBe(true);
  expect(await f.register(f.repository, "new-name")).toEqual({
    status: 200,
    body: {
      project: {
        id: "p1",
        name: "restored-name",
        path: f.repository,
        usesGithub: false,
        defaultBranch: "main",
      },
      restored: true,
      notes: [],
    },
  });
  expect(await f.request("/api/projects/p1")).toEqual({
    status: 200,
    body: {
      id: "p1",
      name: "restored-name",
      path: f.repository,
      ...defaultSettings,
      settingsRevision: 3,
    },
  });
  await f.clock.advance(65_000);
  expect(f.agent.sent.map(({ text }) => text)).toEqual(["work", "limit"]);
  expect(f.runner.runtime.store.queue(working)).toEqual(queuedBefore);
  expect(
    f.database.sqlite
      .prepare("SELECT run_state, stop_reason, resets_at FROM conversations ORDER BY id")
      .all(),
  ).toEqual(stoppedIds.map(() => ({ run_state: "stopped", stop_reason: "user", resets_at: null })));
});

it("バックグラウンドのタスクが残る作業の無い会話も、解除の件数に数えてタスクごと止める", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  const waiting = await f.start("background", "idle");
  await f.start("done", "idle");
  expect(f.runner.runtime.store.get(waiting)?.backgroundTasks).toBe(1);
  expect(await f.request("/api/projects/p1")).toEqual({
    status: 200,
    body: {
      id: "p1",
      name: "shop-api",
      path: f.repository,
      ...defaultSettings,
      stopTargetCount: 1,
    },
  });

  expect(await f.request("/api/projects/p1", "DELETE")).toEqual({
    status: 200,
    body: { stoppedConversationIds: [waiting] },
  });

  expect(f.agent.stoppedTasks).toEqual(["t1"]);
  expect(f.runner.runtime.store.get(waiting)).toMatchObject({
    runState: "stopped",
    stopReason: "user",
    backgroundTasks: 0,
  });
  expect(
    f.runner.runtime.store.events(waiting).findLast((event) => event.type === "stopped")?.payload,
  ).toEqual({
    reason: "user",
    background_tasks: 1,
    tasks_stopped: true,
  });
});

it("タスクの終わりで AI が始めた番が動いている会話を解除すると、その番も止めて止まったままにする", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  const waiting = await f.start("background-turn", "idle");
  f.agent.finishBackground("t1");
  await vi.waitFor(() =>
    expect(f.runner.runtime.store.events(waiting).at(-1)?.type).toBe("assistant_text"),
  );

  expect(await f.request("/api/projects/p1", "DELETE")).toEqual({
    status: 200,
    body: { stoppedConversationIds: [waiting] },
  });

  expect(
    f.runner.runtime.store
      .events(waiting)
      .slice(-3)
      .map((event) => (event.type === "turn_end" ? event.payload.subtype : event.type)),
  ).toEqual(["assistant_text", "error_during_execution", "stopped"]);
  expect(f.runner.runtime.store.events(waiting).at(-1)?.payload).toEqual({
    reason: "user",
    tasks_stopped: true,
  });
  expect(f.runner.runtime.store.get(waiting)).toMatchObject({
    runState: "stopped",
    stopReason: "user",
    backgroundTasks: 0,
  });
});

it("ランナー接続が無い解除は 503 を返して登録を残す", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  f.setUnavailable();
  expect(await f.request("/api/projects/p1", "DELETE")).toEqual({
    status: 503,
    body: { error: runnerUnavailable },
  });
  expect(await f.request("/api/projects/p1")).toEqual({
    status: 200,
    body: { id: "p1", name: "shop-api", path: f.repository, ...defaultSettings },
  });
  expect(f.calls).toEqual([
    { method: "POST", path: "/flow/notify", input: { project_id: "p1" } },
    { method: "POST", path: "/flow/projects/p1/stop" },
  ]);
});

it("停止の応答から解除を記録するまで新しい番と新規会話の開始を拒む", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  const id = (
    await f.runner.runtime.start({
      projectId: "p1",
      kind: "chat",
      cwd: f.repository,
      title: "待機",
    })
  )._unsafeUnwrap().conversationId;
  const input = { text: "新しい指示", images: [], origin: "developer" as const };
  const refusals: unknown[] = [];
  const otherResults: unknown[] = [];
  f.afterStop(async () => {
    const started = await f.runner.runtime.start({
      projectId: "p1",
      kind: "chat",
      cwd: f.repository,
      title: "同時に開始",
      message: "同時に開始",
    });
    const sent = await f.runner.runtime.send(id, input);
    refusals.push(started._unsafeUnwrapErr(), sent._unsafeUnwrapErr());
    otherResults.push(await f.request("/api/projects/p1", "DELETE"));
  });
  expect(await f.request("/api/projects/p1", "DELETE")).toEqual({
    status: 200,
    body: { stoppedConversationIds: [] },
  });
  const conflict = {
    code: "conflict",
    message: "プロジェクトの登録を解除しました。または解除中です。登録の状態を確認してください。",
  };
  expect(refusals).toEqual([conflict, conflict]);
  expect(otherResults).toEqual([
    {
      status: 409,
      body: {
        error: {
          code: "conflict",
          message:
            "プロジェクトの会話が動き始めたか、登録を解除しています。状態を確認してください。",
        },
      },
    },
  ]);
  expect((await f.runner.runtime.send(id, input))._unsafeUnwrapErr()).toEqual(conflict);
  expect((await f.register()).status).toBe(200);
  expect((await f.runner.runtime.send(id, input))._unsafeUnwrap().result).toBe("delivered");
  expect(f.agent.sent.map(({ text }) => text)).toEqual(["新しい指示"]);
});

it("GitHub を使う指定と PR 反映を同じ要求で保存し、GitHub を外すだけの操作を断る", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  f.fake.setOrigin(f.repository, "git@github.com:example/shop.git");
  const updated = {
    id: "p1",
    name: "shop-api",
    path: f.repository,
    ...defaultSettings,
    usesGithub: true,
    designMergeMode: "pr",
    permissionMode: "acceptEdits",
    settingsRevision: 1,
  };
  expect(
    await f.request("/api/projects/p1", "PATCH", {
      usesGithub: true,
      designMergeMode: "pr",
      permissionMode: "編集だけ確認しない",
    }),
  ).toEqual({ status: 200, body: updated });
  expect(await f.request("/api/projects/p1", "PATCH", { usesGithub: false })).toEqual({
    status: 400,
    body: {
      error: {
        code: "invalid_input",
        message: "設計書を PR で反映するには、GitHub を使う設定にしてください。",
      },
    },
  });
  expect(await f.request("/api/projects/p1")).toEqual({ status: 200, body: updated });
  expect(f.gh.calls).toEqual([
    {
      args: ["repo", "view", "https://github.com/example/shop", "--json", "nameWithOwner"],
      cwd: f.repository,
    },
  ]);
});

it("同じパスを同時に登録しても 1 件だけ作り、登録中の別のパスには名前を重ねない", async () => {
  const f = await fixture();
  const other = join(f.home, "second");
  f.fake.init(other);
  const simultaneous = await Promise.all([f.register(), f.register()]);
  expect(simultaneous.sort((a, b) => a.status - b.status)).toEqual([
    {
      status: 201,
      body: {
        project: {
          id: "p1",
          name: "shop-api",
          path: f.repository,
          usesGithub: false,
          defaultBranch: "main",
        },
        restored: false,
        notes: [],
      },
    },
    {
      status: 409,
      body: { error: { code: "conflict", message: "このパスはすでに登録されています。" } },
    },
  ]);
  expect(await f.register(other, "shop-api")).toEqual({
    status: 409,
    body: { error: { code: "conflict", message: "この名前のプロジェクトがすでにあります。" } },
  });
  expect(f.database.sqlite.prepare("SELECT id, path FROM projects").all()).toEqual([
    { id: "p1", path: f.repository },
  ]);
  expect(f.calls).toEqual([{ method: "POST", path: "/flow/notify", input: { project_id: "p1" } }]);
});

it("解除の停止に接続できなかった場合、解除中に期限を迎えた同じ利用枠待ちを再開する", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  const id = await f.start("limit", "usage_limited");
  f.setUnavailable();
  let duringStop: string[] = [];
  f.beforeStop(async () => {
    await f.clock.advance(65_000);
    duringStop = f.agent.sent.map(({ text }) => text);
  });
  expect(await f.request("/api/projects/p1", "DELETE")).toEqual({
    status: 503,
    body: { error: runnerUnavailable },
  });
  expect(duringStop).toEqual(["limit"]);
  expect((await f.request("/api/projects/p1")).status).toBe(200);
  await f.clock.advance(1000);
  expect(f.agent.sent.map(({ text }) => text)).toEqual([
    "limit",
    "中断したところから続けてください。",
  ]);
  expect(f.runner.runtime.store.get(id)?.runState).toBe("working");
});

it("解除中に競合した割込みは元の番のイベントを変えず、解除失敗後の割込みは続けて受け付ける", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  const id = await f.start("work", "working");
  await vi.waitFor(() =>
    expect(f.runner.runtime.store.events(id).map(({ type }) => type)).toEqual([
      "user_message",
      "assistant_text",
    ]),
  );
  const original = f.runner.runtime.store.events(id);
  let blocked: number | undefined;
  const interrupt = (clientId: string) =>
    f.ipc(`/conversations/${id}/messages`, {
      text: "割込み",
      images: [],
      interrupt: true,
      client_id: clientId,
      origin: "developer",
    });
  f.setUnavailable();
  f.beforeStop(async () => {
    blocked = (await interrupt("first")).status;
  });
  expect((await f.request("/api/projects/p1", "DELETE")).status).toBe(503);
  expect(blocked).toBe(409);
  expect(f.runner.runtime.store.events(id)).toEqual(original);
  expect((await interrupt("second")).status).toBe(200);
  expect(f.agent.sent.map(({ text }) => text)).toEqual(["work", "割込み"]);
});

it("指示つきの開始を受け付けている間は解除を延期し、成立した会話を次の解除で止める", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  let release!: () => void;
  let entered!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const inGuard = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.runner.runtime.runOptions.registerDeliveryGuard(async (_conversation, input) => {
    if (input.text === "初回") {
      entered();
      await wait;
    }
    return ok(undefined);
  });
  const start = f.ipc("/conversations", {
    project_id: "p1",
    kind: "impl",
    cwd: f.repository,
    title: "先行",
    message: "初回",
  });
  let removal: Awaited<ReturnType<typeof f.request>>;
  let other: Awaited<ReturnType<typeof f.ipc>>;
  try {
    await inGuard;
    other = await f.ipc("/conversations", {
      project_id: "p1",
      kind: "chat",
      cwd: f.repository,
      title: "別会話",
      message: "別の指示",
    });
    removal = await f.request("/api/projects/p1", "DELETE");
  } finally {
    release();
  }
  const created = await start;
  expect(removal.status).toBe(409);
  expect(created.status).toBe(200);
  expect(other.status).toBe(200);
  const { conversation_id: id } = created.body as { conversation_id: string };
  const { conversation_id: otherId } = other.body as { conversation_id: string };
  expect(f.agent.sent.map(({ text }) => text)).toEqual(["別の指示", "初回"]);
  expect(await f.request("/api/projects/p1", "DELETE")).toEqual({
    status: 200,
    body: { stoppedConversationIds: [id, otherId].sort() },
  });
});

it("GitHub 無効時は origin 専用ブランチを拒み、有効化と設定を一緒に行えば受け付ける", async () => {
  const f = await fixture();
  f.fake.setRemoteRef(f.repository, "release", f.fake.head(f.repository));
  f.fake.setRemoteHead(f.repository, "release");
  expect(await f.register()).toEqual({
    status: 201,
    body: {
      project: {
        id: "p1",
        name: "shop-api",
        path: f.repository,
        usesGithub: false,
        defaultBranch: "main",
      },
      restored: false,
      notes: [],
    },
  });
  expect(await f.request("/api/projects/p1", "PATCH", { defaultBranch: "release" })).toEqual({
    status: 400,
    body: {
      error: { code: "invalid_input", message: "指定された既定ブランチが手元にありません。" },
    },
  });
  expect(
    (
      await f.request("/api/projects/p1", "PATCH", {
        defaultBranch: "main^{commit}",
      })
    ).status,
  ).toBe(400);
  const worktree = await f.request("/api/projects/p1/worktrees", "POST", {
    name: "after-settings",
  });
  expect(worktree.status).toBe(201);
  expect(f.fake.branchHead(f.repository, "after-settings")).toBe(
    f.fake.branchHead(f.repository, "main"),
  );
  f.fake.setOrigin(f.repository, "https://github.com/example/shop.git");
  expect(
    (await f.request("/api/projects/p1", "PATCH", { usesGithub: true, defaultBranch: "release" }))
      .status,
  ).toBe(200);
  expect((await f.request("/api/projects/p1", "PATCH", { usesGithub: false })).status).toBe(400);
  expect(
    (await f.request("/api/projects/p1", "PATCH", { usesGithub: false, defaultBranch: "main" }))
      .status,
  ).toBe(200);
});

it("設定入力の失敗理由は項目ごとに異なり、入力値をエラーへ反映しない", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  const before = await f.request("/api/projects/p1");
  expect(await f.request("/api/projects/p1", "PATCH", { model: "typo", name: "変更" })).toEqual({
    status: 400,
    body: {
      error: {
        code: "invalid_input",
        message: "モデルは opus、sonnet、haiku、または未指定を表す null から選んでください。",
      },
    },
  });
  expect(await f.request("/api/projects/p1", "PATCH", { implConcurrency: 21 })).toEqual({
    status: 400,
    body: {
      error: {
        code: "invalid_input",
        message: "実装の同時実行は 1〜20 件の整数で指定してください。",
      },
    },
  });
  expect(await f.request("/api/projects", "POST", { path: 1 })).toEqual({
    status: 400,
    body: { error: { code: "invalid_input", message: "登録するパスは文字列で指定してください。" } },
  });
  expect(await f.request("/api/projects/p1")).toEqual(before);
  expect(f.calls).toEqual([{ method: "POST", path: "/flow/notify", input: { project_id: "p1" } }]);
});

it.each([
  "ssh://git@GITHUB.COM/example/shop.git",
  "ssh://git@SSH.GITHUB.COM:443/example/shop.git",
  "https://GITHUB.COM/example/shop.git",
  "git@GITHUB.COM:example/shop.git",
])("origin の GitHub ホスト名 %s を正規化して確認する", async (origin) => {
  const f = await fixture();
  f.fake.setOrigin(f.repository, origin);
  expect(await f.register()).toEqual({
    status: 201,
    body: {
      project: {
        id: "p1",
        name: "shop-api",
        path: f.repository,
        usesGithub: true,
        defaultBranch: "main",
      },
      restored: false,
      notes: [],
    },
  });
  expect(f.gh.calls).toEqual([
    {
      cwd: f.repository,
      args: ["repo", "view", "https://github.com/example/shop", "--json", "nameWithOwner"],
    },
  ]);
});

it("GitHub の実在する origin/HEAD があれば本体のローカル HEAD に優先する", async () => {
  const f = await fixture();
  f.fake.setOrigin(f.repository, "https://github.com/example/shop.git");
  f.fake.setRemoteRef(f.repository, "trunk", f.fake.head(f.repository));
  f.fake.setRemoteHead(f.repository, "trunk");
  expect(await f.register()).toEqual({
    status: 201,
    body: {
      project: {
        id: "p1",
        name: "shop-api",
        path: f.repository,
        usesGithub: true,
        defaultBranch: "trunk",
      },
      restored: false,
      notes: [],
    },
  });
});

it("GitHub と名前が似た別ホストの origin は GitHub の確認へ送らない", async () => {
  const f = await fixture();
  f.fake.setOrigin(f.repository, "ssh://git@GITHUB.COM.EXAMPLE.INVALID/example/shop.git");
  expect(await f.register()).toEqual({
    status: 201,
    body: {
      project: {
        id: "p1",
        name: "shop-api",
        path: f.repository,
        usesGithub: false,
        defaultBranch: "main",
      },
      restored: false,
      notes: [],
    },
  });
  expect((await f.request("/api/projects/p1", "PATCH", { usesGithub: true })).status).toBe(400);
  expect(f.gh.calls).toEqual([]);
});

it.each([
  { label: "停止を記録できなければその会話も自動再開する", locked: true, status: 500 },
  {
    label: "停止を記録した会話は自動再開せず、別プロジェクトは再開する",
    locked: false,
    status: 200,
  },
])("解除の利用枠待ち: $label", async ({ locked, status }) => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  const otherPath = join(f.home, "second");
  f.fake.init(otherPath);
  expect((await f.register(otherPath)).status).toBe(201);
  const limited = await f.start("limit", "usage_limited");
  const other = await f.start("limit", "usage_limited", "p2", otherPath);
  const original = f.runner.runtime.store.get(limited);
  const otherOriginal = f.runner.runtime.store.get(other);
  expect(original?.resetsAt).toBe(5000);
  const writer = openDatabase(directoriesIn(f.home));
  try {
    if (locked) {
      f.database.sqlite.pragma("busy_timeout = 0");
      writer.sqlite.exec("BEGIN IMMEDIATE");
      writer.sqlite.prepare("UPDATE projects SET flow_paused = ? WHERE id = ?").run(1, "p1");
    }
    const removed = await f.request("/api/projects/p1", "DELETE");
    expect(removed).toEqual(
      locked
        ? {
            status,
            body: {
              error: {
                code: "internal",
                message: "プロジェクトの会話を停止できませんでした。もう一度操作してください。",
              },
            },
          }
        : { status, body: { stoppedConversationIds: [limited] } },
    );
  } finally {
    if (writer.sqlite.inTransaction) writer.sqlite.exec("ROLLBACK");
    writer.close();
  }
  expect((await f.request("/api/projects/p1")).status).toBe(locked ? 200 : 404);
  if (locked) expect(f.runner.runtime.store.get(limited)).toEqual(original);
  expect(f.runner.runtime.store.get(other)).toEqual(otherOriginal);
  await f.clock.advance(65000 - f.clock.now() - 1);
  expect(f.agent.sent.map(({ text }) => text)).toEqual(["limit", "limit"]);
  await f.clock.advance(1);
  const resumeInstruction = "中断したところから続けてください。";
  expect(f.agent.sent.map(({ sessionId, text }) => ({ sessionId, text }))).toEqual([
    { sessionId: original?.sessionId, text: "limit" },
    { sessionId: otherOriginal?.sessionId, text: "limit" },
    ...(locked ? [{ sessionId: original?.sessionId, text: resumeInstruction }] : []),
    { sessionId: otherOriginal?.sessionId, text: resumeInstruction },
  ]);
  expect(f.runner.runtime.store.get(limited)?.runState).toBe(locked ? "working" : "stopped");
  expect(f.runner.runtime.store.get(other)?.runState).toBe("working");
});

it("HTTPで解除したプロジェクトの通知だけを取り下げ、再登録時には同じ通知を残す", async () => {
  const f = await fixture();
  const registered = await f.register();
  expect(registered.status).toBe(201);
  const id = await f.start("作業中", "working");
  const notice = {
    id: "existing",
    targetKind: "conversation",
    targetId: id,
    title: "作業中",
    body: "以前の判断待ち",
    reason: "question",
    createdAt: 20,
    dismissedAt: null,
  };
  const other = { ...notice, id: "other", targetId: "other-c" };
  f.database.db.insert(notifications).values([notice, other]).run();

  const removed = await f.request("/api/projects/p1", "DELETE");
  const restored = await f.register();
  expect([removed, restored.status, f.database.db.select().from(notifications).all()]).toEqual([
    { status: 200, body: { stoppedConversationIds: [id] } },
    200,
    [{ ...notice, dismissedAt: f.clock.now() }, other],
  ]);
});

it.each([
  { kind: "issue", notified: false },
  { kind: "conversation", notified: false },
  { kind: "issue", notified: true },
] as const)(
  "独立対照: 解除復帰した $kind の再起動後お知らせ (旧記録=$notified)",
  async ({ kind, notified }) => {
    const f = await fixture();
    expect((await f.register()).status).toBe(201);
    if (kind === "issue") {
      f.database.sqlite
        .prepare(
          "INSERT INTO issues(id,project_id,number,title,state,created_at,updated_at) VALUES ('legacy-i','p1',13,'既存の設計','design_review',100,100)",
        )
        .run();
      f.database.sqlite
        .prepare(
          "INSERT INTO issue_events(issue_id,seq,type,payload,created_at) VALUES ('legacy-i',1,'state_changed','{}',100)",
        )
        .run();
    } else {
      f.database.sqlite
        .prepare(
          "INSERT INTO conversations(id,project_id,kind,title,cwd,run_state,last_seq,last_activity_at) VALUES ('legacy-c','p1','chat','既存の会話',?,'idle',1,100)",
        )
        .run(f.repository);
      f.database.sqlite
        .prepare(
          "INSERT INTO conversation_events(conversation_id,seq,type,payload,created_at) VALUES ('legacy-c',1,'assistant_text',?,100)",
        )
        .run(JSON.stringify({ text: "以前に済んだ応答" }));
    }
    const prior = {
      id: "before-remove",
      targetKind: "issue",
      targetId: "legacy-i",
      reason: "design_review",
      title: "以前の設計",
      body: "以前の承認待ち",
      createdAt: 110,
      dismissedAt: null,
    };
    if (notified) f.database.db.insert(notifications).values(prior).run();
    expect(await f.request("/api/projects/p1", "DELETE")).toEqual({
      status: 200,
      body: { stoppedConversationIds: [] },
    });
    expect((await f.register()).status).toBe(200);
    expect(f.database.db.select().from(notifications).all()).toEqual(
      notified ? [{ ...prior, dismissedAt: f.clock.now() }] : [],
    );
    expect(f.messages.filter((m) => (m as { type?: string }).type === "notification")).toEqual([]);

    const reopened = openDatabase(directoriesIn(f.home));
    try {
      const next = new WsHub(reopened.sqlite, {
        inbox: { repository: createInboxRepository(() => reopened.db), resetTime: () => "" },
        now: () => 2000,
        id: () => "after-restart",
      });
      const messages: { type: string }[] = [];
      const client = {
        bufferedAmount: 0,
        send: (raw: string) => messages.push(JSON.parse(raw)),
        close() {},
      };
      next.add(client);
      next.receive(client, { op: "subscribe", topic: "app" });
      next.receive(client, { op: "shown", topics: [] });
      expect(messages.filter(({ type }) => type === "notification")).toEqual([]);
    } finally {
      reopened.close();
    }
  },
);

it("独立対照: 取り下げ失敗なら解除まで巻き戻し、再試行で会話とissueの通知を取り下げる", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  const id = await f.start("作業中", "working");
  f.database.sqlite
    .prepare(
      "INSERT INTO issues(id,project_id,number,title,state,created_at,updated_at) VALUES ('issue-p','p1',13,'設計','design_review',100,100)",
    )
    .run();
  const notice = {
    reason: "question",
    title: "待機",
    body: "以前からの待機",
    createdAt: 20,
    dismissedAt: null,
  };
  const records = [
    { ...notice, id: "c", targetKind: "conversation", targetId: id },
    { ...notice, id: "i", targetKind: "issue", targetId: "issue-p" },
    { ...notice, id: "other", targetKind: "conversation", targetId: "unrelated" },
  ];
  f.database.db.insert(notifications).values(records).run();
  f.database.sqlite.exec(
    "CREATE TRIGGER fixture_reject_dismiss BEFORE UPDATE OF dismissed_at ON notifications WHEN new.id = 'i' BEGIN SELECT raise(ABORT, 'fixture rejected notification write'); END",
  );
  expect(await f.request("/api/projects/p1", "DELETE")).toEqual({
    status: 500,
    body: {
      error: {
        code: "internal",
        message: "プロジェクトの操作に失敗しました。もう一度操作してください。",
      },
    },
  });
  expect((await f.request("/api/projects/p1")).status).toBe(200);
  expect(f.database.db.select().from(notifications).all()).toEqual(records);
  f.database.sqlite.exec("DROP TRIGGER fixture_reject_dismiss");
  expect(await f.request("/api/projects/p1", "DELETE")).toEqual({
    status: 200,
    body: { stoppedConversationIds: [] },
  });
  expect((await f.request("/api/projects/p1")).status).toBe(404);
  expect(f.database.db.select().from(notifications).all()).toEqual(
    records.map((r) => ({ ...r, dismissedAt: r.id === "other" ? null : f.clock.now() })),
  );
});

it("独立対照: 再登録後に新しく判断待ちへ進んだissueは画面サーバー起動時に通知される", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  expect((await f.request("/api/projects/p1", "DELETE")).status).toBe(200);
  expect((await f.register()).status).toBe(200);
  f.database.sqlite
    .prepare(
      "INSERT INTO issues(id,project_id,number,title,state,created_at,updated_at) VALUES ('new-i','p1',14,'新着の設計','design_review',1500,1500)",
    )
    .run();
  f.database.sqlite
    .prepare(
      "INSERT INTO issue_events(issue_id,seq,type,payload,created_at) VALUES ('new-i',1,'state_changed','{}',1500)",
    )
    .run();
  const reopened = openDatabase(directoriesIn(f.home));
  try {
    const hub = new WsHub(reopened.sqlite, {
      inbox: { repository: createInboxRepository(() => reopened.db), resetTime: () => "" },
      now: () => 2000,
      id: () => "after-restart",
    });
    const messages: { type: string; payload: unknown }[] = [];
    const client = {
      bufferedAmount: 0,
      send: (raw: string) => messages.push(JSON.parse(raw)),
      close() {},
    };
    hub.add(client);
    hub.receive(client, { op: "subscribe", topic: "app" });
    hub.receive(client, { op: "shown", topics: [] });
    expect(
      messages.filter(({ type }) => type === "notification").map(({ payload }) => payload),
    ).toEqual([
      {
        id: "after-restart",
        kind: "decision",
        level: "info",
        title: "#14 新着の設計 (shop-api)",
        body: "設計の承認を待っています",
        url: "/issues/new-i",
        created_at: "1970-01-01T00:00:02.000Z",
      },
    ]);
  } finally {
    reopened.close();
  }
});

it("同じissueの再登録時の待機を記録しても、次に承認待ちへ入った記録は通知する", async () => {
  const f = await fixture();
  expect((await f.register()).status).toBe(201);
  f.database.sqlite
    .prepare(
      "INSERT INTO issues(id,project_id,number,title,state,created_at,updated_at) VALUES ('existing-i','p1',13,'設計','design_review',100,100)",
    )
    .run();
  const event = f.database.sqlite.prepare(
    "INSERT INTO issue_events(issue_id,seq,type,payload,created_at) VALUES ('existing-i',?,'state_changed',?,100)",
  );
  event.run(1, JSON.stringify({ from: "design", to: "design_review" }));
  expect((await f.request("/api/projects/p1", "DELETE")).status).toBe(200);
  expect((await f.register()).status).toBe(200);
  expect(f.database.db.select().from(notifications).all()).toEqual([]);
  event.run(2, JSON.stringify({ from: "design_review", to: "design" }));
  event.run(3, JSON.stringify({ from: "design", to: "design_review" }));
  const reopened = openDatabase(directoriesIn(f.home));
  try {
    const hub = new WsHub(reopened.sqlite, {
      inbox: { repository: createInboxRepository(() => reopened.db), resetTime: () => "" },
      now: () => 2000,
      id: () => "new-wait",
    });
    const messages: { type: string; payload: unknown }[] = [];
    const client = {
      bufferedAmount: 0,
      send: (raw: string) => messages.push(JSON.parse(raw)),
      close() {},
    };
    hub.add(client);
    hub.receive(client, { op: "shown", topics: [] });
    expect(
      messages.filter(({ type }) => type === "notification").map(({ payload }) => payload),
    ).toEqual([
      {
        id: "new-wait",
        kind: "decision",
        level: "info",
        title: "#13 設計 (shop-api)",
        body: "設計の承認を待っています",
        url: "/issues/existing-i",
        created_at: "1970-01-01T00:00:02.000Z",
      },
    ]);
  } finally {
    reopened.close();
  }
});

it("旧ランナーでは Codex への変更を断り、Claude Code のモデルだけは保存できる", async () => {
  const f = await fixture({ legacyRunner: true });
  await f.register();
  const path = "/api/projects/p1";
  const saved = await f.request(path, "PATCH", { model: "sonnet" });
  expect(saved.status).toBe(200);

  expect(await f.request(path, "PATCH", { provider: "codex" })).toEqual({
    status: 503,
    body: {
      error: {
        code: "runner_unavailable",
        message: "ランナーを更新してから、プロバイダーを Codex に変更してください。",
      },
    },
  });

  expect(f.calls.filter(({ path }) => path === providerModelsPath("claude"))).toEqual([
    { method: "GET", path: providerModelsPath("claude") },
  ]);
  expect(await f.request(path)).toEqual(saved);
});

it("Codex のモデル一覧を取得できなくても、プロバイダーだけなら Codex に変更できる", async () => {
  const f = await fixture({ codexModelLookupFails: true });
  await f.register();
  const path = "/api/projects/p1";
  expect((await f.request("/api/providers/codex/models")).status).toBe(502);

  const saved = await f.request(path, "PATCH", { provider: "codex" });

  const { provider, model } = projectSettingsSchema.parse(saved.body);
  expect({ status: saved.status, provider, model }).toEqual({
    status: 200,
    provider: "codex",
    model: null,
  });
  expect(await f.request(path)).toEqual(saved);
});

it("プロバイダーだけを替えると、以前のモデルを保存した設定から外す", async () => {
  const f = await fixture();
  await f.register();
  const before = await f.request("/api/projects/p1", "PATCH", { model: "sonnet" });

  const changed = await f.request("/api/projects/p1", "PATCH", { provider: "codex" });

  const expected = {
    status: 200,
    body: {
      ...(before.body as Record<string, unknown>),
      provider: "codex",
      model: null,
      settingsRevision: 2,
    },
  };
  expect(changed).toEqual(expected);
  expect(await f.request("/api/projects/p1")).toEqual(expected);
});

it("利用中のプロバイダーに Codex が加わるときと外れるときに利用枠を配信する", async () => {
  const f = await fixture();
  await f.register();
  const second = join(f.home, "second");
  f.fake.init(second, { files: { "README.md": "fixture\n" } });
  await f.register(second);
  const from = f.messages.length;
  const path = "/api/projects/p2";

  expect((await f.request(path, "PATCH", { provider: "codex" })).status).toBe(200);
  expect((await f.request(path, "PATCH", { provider: "claude" })).status).toBe(200);

  expect(
    f.messages
      .slice(from)
      .filter(({ topic }) => topic === "app")
      .map((message) => ({
        type: message.type,
        payload: message.payload,
      })),
  ).toEqual([
    {
      type: "usage_windows",
      payload: { providers: ["claude", "codex"], windows: { claude: null, codex: null } },
    },
    {
      type: "usage_windows",
      payload: { providers: ["claude"], windows: { claude: null, codex: null } },
    },
  ]);
});

it("モデルの保存前の確認中にプロバイダーが変わると、保存を断って現在の値を保つ", async () => {
  let startChecking!: () => void;
  let finishChecking!: () => void;
  const checking = new Promise<void>((resolve) => (startChecking = resolve));
  const checked = new Promise<void>((resolve) => (finishChecking = resolve));
  const f = await fixture({
    beforeHasBranch: async () => {
      startChecking();
      await checked;
    },
  });
  await f.register();
  const path = "/api/projects/p1";
  const pending = f.request(path, "PATCH", {
    defaultBranch: "main",
    model: "opus",
    expectedProvider: "claude",
  });
  await checking;

  const changed = await f.request(path, "PATCH", { provider: "codex", model: "codex-test" });
  finishChecking();
  const stale = await pending;

  expect(stale).toEqual({
    status: 409,
    body: {
      error: {
        code: "conflict",
        message: "プロバイダーが変更されました。モデルを選び直してください。",
      },
    },
  });
  expect(await f.request(path)).toEqual(changed);
});

it("無効な名前を含むモデル保存でも、選んだプロバイダーが変わっていれば競合を返す", async () => {
  const f = await fixture();
  await f.register();
  const path = "/api/projects/p1";
  const request = { name: "invalid name", model: "opus", expectedProvider: "claude" };

  expect(await f.request(path, "PATCH", request)).toEqual({
    status: 400,
    body: {
      error: {
        code: "invalid_input",
        message: "名前は空白と / を含まない 1〜40 字で指定してください。",
      },
    },
  });
  const changed = await f.request(path, "PATCH", { provider: "codex" });

  expect(await f.request(path, "PATCH", request)).toEqual({
    status: 409,
    body: {
      error: {
        code: "conflict",
        message: "プロバイダーが変更されました。モデルを選び直してください。",
      },
    },
  });
  expect(await f.request(path)).toEqual(changed);
});

it("GitHub の確認中にプロバイダーが変わると、GitHub を使えない場合も競合を返す", async () => {
  let startChecking!: () => void;
  let finishChecking!: () => void;
  const checking = new Promise<void>((resolve) => (startChecking = resolve));
  const checked = new Promise<void>((resolve) => (finishChecking = resolve));
  let holdOrigin = false;
  const f = await fixture({
    beforeOrigin: async () => {
      if (!holdOrigin) return;
      startChecking();
      await checked;
    },
  });
  await f.register();
  const path = "/api/projects/p1";
  const request = { usesGithub: true, model: "opus", expectedProvider: "claude" };
  expect((await f.request(path, "PATCH", request)).status).toBe(400);
  holdOrigin = true;
  const pending = f.request(path, "PATCH", request);
  await checking;

  let changed;
  try {
    expect(f.database.sqlite.inTransaction).toBe(false);
    changed = await f.request(path, "PATCH", { provider: "codex" });
  } finally {
    finishChecking();
  }

  expect(await pending).toEqual({
    status: 409,
    body: {
      error: {
        code: "conflict",
        message: "プロバイダーが変更されました。モデルを選び直してください。",
      },
    },
  });
  expect(await f.request(path)).toEqual(changed);
});

it("ランナーの対応確認に失敗しても、その間にプロバイダーが変われば競合を返す", async () => {
  let startChecking!: () => void;
  let finishChecking!: () => void;
  const checking = new Promise<void>((resolve) => (startChecking = resolve));
  const checked = new Promise<void>((resolve) => (finishChecking = resolve));
  let firstCheck = true;
  const f = await fixture({
    providerSupportResponse: async () => {
      if (!firstCheck) return undefined;
      firstCheck = false;
      startChecking();
      await checked;
      return Response.json({ error: runnerUnavailable }, { status: 503 });
    },
  });
  await f.register();
  const path = "/api/projects/p1";
  const pending = f.request(path, "PATCH", {
    provider: "codex",
    model: "sol",
    expectedProvider: "claude",
  });
  let changed;
  try {
    expect(await Promise.race([checking, pending])).toBeUndefined();
    expect(f.database.sqlite.inTransaction).toBe(false);
    changed = await f.request(path, "PATCH", { provider: "codex", model: "codex-test" });
    expect(changed.status).toBe(200);
  } finally {
    finishChecking();
  }

  expect(await pending).toEqual({
    status: 409,
    body: {
      error: {
        code: "conflict",
        message: "プロバイダーが変更されました。モデルを選び直してください。",
      },
    },
  });
  expect(await f.request(path)).toEqual(changed);
});

it("選択時のプロバイダーが現在と同じなら、モデルとほかの有効な変更をまとめて保存する", async () => {
  const f = await fixture();
  await f.register();
  const path = "/api/projects/p1";
  const before = await f.request(path);

  f.fake.setOrigin(f.repository, "https://github.com/example/shop.git");

  const saved = await f.request(path, "PATCH", {
    model: "opus",
    expectedProvider: "claude",
    name: "renamed-project",
    usesGithub: true,
  });

  expect(saved).toEqual({
    status: 200,
    body: {
      ...(before.body as object),
      model: "opus",
      name: "renamed-project",
      usesGithub: true,
      settingsRevision: 1,
    },
  });
  expect(await f.request(path)).toEqual(saved);
});

it("無効な Codex のモデル ID で PATCH すると、保存済みのプロバイダーとモデルを保つ", async () => {
  const f = await fixture();
  await f.register();
  const path = "/api/projects/p1";
  const before = await f.request(path, "PATCH", { model: "sonnet" });

  const rejected = await f.request(path, "PATCH", { provider: "codex", model: "invalid model" });

  expect(rejected).toEqual({
    status: 400,
    body: {
      error: {
        code: "invalid_input",
        message:
          "Codex のモデルの ID は英数字、ピリオド、アンダースコア、コロン、ハイフンで 1〜100 字にしてください。",
      },
    },
  });
  expect(await f.request(path)).toEqual(before);
});

it("プロジェクトの切り替え後も、以前の会話は元のプロバイダーの既定で開く", async () => {
  const f = await fixture();
  await f.register();
  const { conversationId } = (
    await f.runner.runtime.start({
      projectId: "p1",
      kind: "chat",
      cwd: f.repository,
      title: "以前",
    })
  )._unsafeUnwrap();
  await f.request("/api/projects/p1", "PATCH", { provider: "codex", model: "codex-test:1.2" });

  const newId = await f.start("done", "idle");
  (
    await f.runner.runtime.send(conversationId, { text: "done", images: [], origin: "developer" })
  )._unsafeUnwrap();

  expect(f.agent.opened.map(({ provider, model }) => ({ provider, model }))).toEqual([
    { provider: "codex", model: "codex-test:1.2" },
    { provider: "claude", model: null },
  ]);
  expect(f.runner.runtime.store.get(newId)?.provider).toBe("codex");
  expect(f.runner.runtime.store.get(conversationId)?.provider).toBe("claude");
});

it("プロバイダーのモデルの一覧をランナーから読み、未知のプロバイダーは 404 を返す", async () => {
  const f = await fixture();

  expect(await f.request("/api/providers/codex/models")).toEqual({
    status: 200,
    body: { models: [{ id: "codex-test", displayName: "Codex Test", isDefault: true }] },
  });
  expect(await f.request("/api/providers/unknown/models")).toEqual({
    status: 404,
    body: { error: { code: "not_found", message: "プロバイダーが見つかりません。" } },
  });
});

const initialId = "00000000000000000000000000";
const secondId = "00000000000000000000000001";
it("名前をコードポイントで数え、空・改行・制御文字・41 文字・重複を断り、空の所属先も作成順で返す", async () => {
  const { request, messages } = await fixture();
  const create = (name: string) => request("/api/workspaces", "POST", { name });
  const max = "🎨".repeat(40);
  for (const invalid of ["   ", "a\nb", "a\u007fb", "\ud800", "\udfff", max + "x"])
    expect((await create(invalid)).status).toBe(400);
  const first = await create("  A  ");
  expect(first).toEqual({
    status: 201,
    body: { id: expect.any(String), name: "A", projectIds: [] },
  });
  expect(messages).toEqual([
    {
      topic: "inbox",
      seq: expect.any(Number),
      type: "changed",
      payload: { conversation_ids: [], issue_ids: [], project_ids: [] },
    },
  ]);
  expect(await create("A")).toEqual({
    status: 409,
    body: { error: { code: "conflict", message: "この名前は使用中です。" } },
  });
  const next = await create(max);
  expect(next).toEqual({
    status: 201,
    body: { id: expect.any(String), name: max, projectIds: [] },
  });
  expect(await request("/api/workspaces")).toEqual({
    status: 200,
    body: {
      workspaces: [{ id: initialId, name: "デフォルト", projectIds: [] }, first.body, next.body],
    },
  });
});

it("所属だけを移し、元の所属を前提にした更新と重複登録を拒み、実行中の会話を保つ", async () => {
  const { request, repository, database, start, runner } = await fixture();
  database.sqlite.prepare("INSERT INTO workspaces VALUES (?, '個人', 10)").run(secondId);
  const path = repository;
  expect((await request("/api/projects", "POST", { path, workspaceId: secondId })).status).toBe(
    201,
  );
  const conversation = await start("作業", "working");
  const contains = (id: string) =>
    request("/api/workspaces/" + id + "/contains?kind=conversation&target=" + conversation);
  expect(await contains(secondId)).toEqual({ status: 200, body: { included: true } });
  expect((await request("/api/projects", "POST", { path, workspaceId: initialId })).status).toBe(
    409,
  );
  const move = { workspaceId: initialId, expectedWorkspaceId: secondId };
  const previous = await request("/api/projects/p1");
  expect(await request("/api/projects/p1", "PATCH", move)).toEqual({
    status: 200,
    body: { ...previous.body, settingsRevision: 1 },
  });
  expect((await request("/api/projects/p1", "PATCH", move)).status).toBe(409);
  expect(await contains(secondId)).toEqual({ status: 200, body: { included: false } });
  expect(await contains(initialId)).toEqual({ status: 200, body: { included: true } });
  expect(runner.runtime.store.get(conversation)?.runState).toBe("working");
  expect(await request("/api/workspaces")).toEqual({
    status: 200,
    body: {
      workspaces: [
        { id: initialId, name: "デフォルト", projectIds: ["p1"] },
        { id: secondId, name: "個人", projectIds: [] },
      ],
    },
  });
});
it("移動は両方の所属先のみ指定でき、存在しない所属先での登録や移動を断る", async () => {
  const { request, repository, register } = await fixture();
  expect(
    (await request("/api/projects", "POST", { path: repository, workspaceId: secondId })).status,
  ).toBe(404);
  await register();
  const move = { workspaceId: secondId, expectedWorkspaceId: initialId };
  for (const [body, status] of [
    [move, 404],
    [{ ...move, name: "a" }, 400],
    [{ workspaceId: secondId }, 400],
    [{ ...move, workspaceId: "?" }, 400],
  ] as const)
    expect((await request("/api/projects/p1", "PATCH", body)).status).toBe(status);
});
it("解除後に指定した所属先に同じプロジェクトと会話を戻し、省略時はその所属先を使う", async () => {
  const { request, repository, register, database, start } = await fixture();
  database.sqlite.prepare("INSERT INTO workspaces VALUES (?, '個人', 10)").run(secondId);
  await register();
  const conversation = await start("done", "idle");
  const contains = () =>
    request("/api/workspaces/" + secondId + "/contains?kind=conversation&target=" + conversation);
  for (const extra of [{ workspaceId: secondId }, {}]) {
    await request("/api/projects/p1", "DELETE");
    expect(await contains()).toEqual({ status: 200, body: { included: false } });
    expect((await request("/api/projects", "POST", { path: repository, ...extra })).status).toBe(
      200,
    );
    expect(await contains()).toEqual({ status: 200, body: { included: true } });
  }
});

it("ツリー、未読の要対応、検索、通知、利用量は所属が一致するものを集計し、指定なしなら両方を返す", async () => {
  const { request, database, clock } = await fixture();
  const db = database.sqlite;
  db.prepare("INSERT INTO workspaces VALUES (?, '個人', 10)").run(secondId);
  for (const [id, scope] of [
    ["work", initialId],
    ["private", secondId],
  ] as const) {
    db.prepare(
      "INSERT INTO projects(id,name,path,default_branch,workspace_id) VALUES(?,?,?,'main',?)",
    ).run(id, id, "/" + id, scope);
    db.prepare(
      "INSERT INTO conversations(id,project_id,title,cwd,kind,last_seq) VALUES(?,?,?,'/','chat',1)",
    ).run(id, id, "test " + id);
    db.prepare(
      "INSERT INTO conversation_events(conversation_id,seq,type,created_at,payload) VALUES(?,1,'turn_end',?,?)",
    ).run(
      id,
      clock.now(),
      JSON.stringify({
        subtype: "success",
        usage: {
          input_tokens: 1,
          output_tokens: 2,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 4,
        },
        cost_usd: 1,
        duration_ms: 10,
        permission_denials: 0,
      }),
    );
    db.prepare(
      "INSERT INTO notifications(id,target_kind,target_id,reason,title,body,created_at) VALUES(?,'conversation',?,'alert_info','title','body',1)",
    ).run(id, id);
  }
  for (const [query, ids] of [
    ["workspaceId=" + secondId, ["private"]],
    ["", ["private", "work"]],
  ] as const) {
    const tree = (await request("/api/projects?" + query)).body;
    expect(tree.projects.map((p: { id: string }) => p.id).sort()).toEqual(ids);
    expect(
      tree.urgent.map((row: { id: string; unread: boolean }) => [row.id, row.unread]).sort(),
    ).toEqual(ids.map((id) => [id, true]));
    const board = (await request("/api/inbox?" + query)).body;
    expect(
      board.columns
        .flatMap((column: { cards: { id: string }[] }) => column.cards.map((card) => card.id))
        .sort(),
    ).toEqual(ids);
    const search = (await request("/api/search?q=test&" + query)).body;
    expect(search.results.map((p: { id: string }) => p.id).sort()).toEqual(ids);
    const notices = (await request("/api/notifications?" + query)).body;
    expect(notices.notifications.map((p: { id: string }) => p.id).sort()).toEqual(ids);
    const usage = (await request("/api/usage?" + query)).body;
    expect(usage.projects.map((p: { projectId: string }) => p.projectId).sort()).toEqual(ids);
  }
  expect((await request("/api/inbox?project=work&workspaceId=" + secondId)).status).toBe(404);
});
it("表示先の形式違反と見つからない表示先を区別する", async () => {
  const { request } = await fixture();
  expect((await request("/api/projects?workspaceId=invalid")).status).toBe(400);
  expect((await request("/api/inbox?workspaceId=" + secondId)).status).toBe(404);
});

it("別の表示先を読んでもターミナルと下書きが残り、所属する issue とターミナルだけを開ける", async () => {
  const terminal = {
    id: "00000000000000000000000003",
    name: "main",
    worktreeId: null,
    projectId: "p1",
  };
  const { request, database, register, start } = await fixture({ running: () => [terminal] });
  await register();
  const conversation = await start("done", "idle");
  database.sqlite.prepare("INSERT INTO workspaces VALUES (?, '個人', 10)").run(secondId);
  database.sqlite
    .prepare(
      "INSERT INTO drafts(conversation_id,text,updated_at,updated_by) VALUES (?,'下書き',1,'pc')",
    )
    .run(conversation);
  database.sqlite
    .prepare(
      "INSERT INTO issues(id,project_id,number,title,state,created_at,updated_at) VALUES ('00000000000000000000000004','p1',1,'未完了','draft',1,1)",
    )
    .run();
  for (const [id, included] of [
    [secondId, false],
    [initialId, true],
  ] as const) {
    const tree = await request("/api/projects?workspaceId=" + id);
    expect(
      tree.body.projects.flatMap((project: { terminals: unknown[] }) => project.terminals),
    ).toEqual(included ? [{ id: terminal.id, name: "main", worktreeId: null }] : []);
    for (const query of [
      "kind=issue&target=00000000000000000000000004",
      "kind=terminal&target=" + terminal.id,
    ]) {
      expect(await request("/api/workspaces/" + id + "/contains?" + query)).toEqual({
        status: 200,
        body: { included },
      });
    }
  }
  expect(
    database.sqlite.prepare("SELECT text FROM drafts WHERE conversation_id=?").get(conversation),
  ).toEqual({ text: "下書き" });
});

it("登録先が無ければ存在しないパスの解決より先に登録先のエラーを返す", async () => {
  const { request } = await fixture();
  expect(
    await request("/api/projects", "POST", {
      workspaceId: secondId,
      path: "/missing/subdirectory",
    }),
  ).toEqual({
    status: 404,
    body: {
      error: { code: "not_found", message: "ワークスペースが見つかりません。選び直してください。" },
    },
  });
});
it("所属確認は対象の形式違反を未登録の識別子と区別する", async () => {
  const { request } = await fixture();
  const check = (target: string) =>
    request("/api/workspaces/" + initialId + "/contains?kind=conversation&target=" + target);
  expect(await check(secondId)).toEqual({ status: 200, body: { included: false } });
  expect(await check("c1")).toEqual({
    status: 400,
    body: {
      error: { code: "invalid_input", message: "確認するワークスペースと対象を指定してください。" },
    },
  });
});
it("所属先の検査で読み取りが失敗したら、共通のエラーと再試行の案内を返す", async () => {
  const { request, database } = await fixture();
  database.sqlite.exec("ALTER TABLE workspaces RENAME TO unavailable");
  for (const path of ["projects", "inbox", "notifications", "usage", "search"]) {
    expect(await request("/api/" + path + "?workspaceId=" + initialId)).toEqual({
      status: 500,
      body: {
        error: {
          code: "internal",
          message: "ワークスペースを確認できませんでした。もう一度試してください。",
        },
      },
    });
  }
});

it.each(["登録", "移動"])(
  "%s の配信を成功応答の前に受けたとき、操作したタブだけが移動先の設定を開く",
  async (operation) => {
    const { repository, database, register, fetchApi, messages } = await fixture();
    database.sqlite.prepare("INSERT INTO workspaces VALUES (?, '個人', 10)").run(secondId);
    if (operation === "移動") await register();
    messages.length = 0;
    const request: typeof fetch = async (path, init) => {
      if (typeof path !== "string") throw new Error("URL が必要です");
      return fetchApi(
        path,
        init?.method,
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      );
    };
    const openTab = async () => {
      const screens: (WorkspaceDisplay | null)[] = [];
      const storage = new Map([["sukuna:workspace", initialId]]);
      const tab = createWorkspaceStore({
        api: createWorkspaceApi(request),
        storage: {
          getItem: (key) => storage.get(key) ?? null,
          setItem: (key, value) => {
            storage.set(key, value);
          },
        },
        display: (next) => screens.push(next),
      });
      await tab.open(operation === "移動" ? "/projects/p1" : "/");
      return { tab, screen: () => screens.at(-1) };
    };
    const first = await openTab();
    const second = await openTab();
    const settings = createProjectSettingsApi(async (path, init) => {
      const response = await request(path, init);
      const message = messages.find((m) => m.topic === "inbox" && m.type === "changed");
      if (!message) throw new Error("所属変更の配信がありません");
      await Promise.all([first.tab.receive(message), second.tab.receive(message)]);
      expect([first.screen()?.url, second.screen()?.url]).toEqual(["/", "/"]);
      return response;
    });
    await first.tab.save(secondId, async () =>
      operation === "登録"
        ? (await settings.register(repository, secondId)).project.id
        : (await settings.update("p1", { workspaceId: secondId, expectedWorkspaceId: initialId }))
            .id,
    );
    expect([first, second].map(({ screen }) => [screen()?.space.id, screen()?.url])).toEqual([
      [secondId, "/settings?project=p1"],
      [initialId, "/"],
    ]);
  },
);

it("同じ所属を保存すると所属は変わらず、移動したときだけ受信側に再確認を求める", async () => {
  const { request, register, database, messages } = await fixture();
  await register();
  database.sqlite.prepare("INSERT INTO workspaces VALUES (?, '個人', 10)").run(secondId);
  messages.length = 0;
  for (const workspaceId of [initialId, secondId])
    expect(
      (await request("/api/projects/p1", "PATCH", { workspaceId, expectedWorkspaceId: initialId }))
        .status,
    ).toBe(200);
  const payload = { conversation_ids: [], issue_ids: [], project_ids: ["p1"] };
  expect(messages.filter((m) => m.type === "changed").map((m) => m.payload)).toEqual([
    { ...payload, membership_changed: false },
    payload,
  ]);
});

it("所属の確認後に利用量の読み取りが失敗すると再試行の案内を返す", async () => {
  const { request, database } = await fixture();
  database.sqlite.exec("ALTER TABLE projects RENAME TO unavailable");
  for (const path of ["/api/usage?workspaceId=" + initialId, "/api/usage/windows"]) {
    expect(await request(path)).toEqual({
      status: 500,
      body: {
        error: {
          code: "internal",
          message: "利用量を読み込めませんでした。もう一度試してください。",
        },
      },
    });
  }
});
