import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { err, ok } from "neverthrow";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createWorktreeGit } from "../../../../server/modules/workspace/adapter/git-cli";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import { createWorktreeActivity } from "../../../../shared/workspace/sqlite-worktree-activity";
import {
  checkoutIdentity,
  physicalDirectory,
  worktreeGitDirectory,
} from "../../../../shared/workspace/git-registration";
import {
  removeEmptyOwnedWorktreeDirectory,
  reserveWorktreeDirectory,
  withWorktreeDirectory,
} from "../../../../shared/workspace/owned-worktree-directory";
import { FakeGit } from "../../../../test/fake-git";
import { ScriptedGit } from "../../../../test/scripted-git";
import {
  CliForkOutcomeUnknown,
  CliHistoryNotFound,
  type CliHistoryPort,
} from "../usecase/cli-history-port";
import { CliSessionImports, type ImportGit } from "../usecase/import-cli-session";
import { ConversationRuntime } from "../usecase/runtime";
import { createImageFiles } from "./image-files";
import { createIpcRoutes } from "./ipc-routes";
import { ScriptedAgent } from "./scripted-agent";
import { SqliteConversationStore } from "./sqlite-conversation-store";

let home: string;
let database: OpenedDatabase;
let project: string;
let worktree: string;
let historical: string;
let nested: string;
let store: SqliteConversationStore;

const gitAdapter = () =>
  createWorktreeGit(new ScriptedGit([]), {
    run: async () => {
      throw new Error("GitHub is not configured");
    },
  });
const workspaceFiles = {
  directoryIdentity: physicalDirectory,
  directoryBirthtime: () => 19,
  registrationBirthtime: () => 19,
  reserveDirectory: reserveWorktreeDirectory,
  withDirectory: withWorktreeDirectory,
  removeEmptyDirectory: removeEmptyOwnedWorktreeDirectory,
  checkoutIdentity,
  fetchDeadline: () => AbortSignal.timeout(5_000),
};

beforeEach(() => {
  home = realpathSync(createTempHome());
  project = join(home, "project");
  worktree = join(home, "feature");
  historical = join(home, "deleted");
  nested = join(project, "nested-repository");
  for (const path of [project, worktree, join(worktree, "src"), nested])
    mkdirSync(path, { recursive: true });
  database = openMigratedDatabase(home);
  store = new SqliteConversationStore(database.sqlite, database.directories.state);
  database.sqlite
    .prepare("INSERT INTO projects (id,name,path,default_branch) VALUES ('p','Project',?,'main')")
    .run(project);
  database.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin,removed_at) VALUES ('old','p',?,'old','user',1)",
    )
    .run(historical);
});

afterEach(() => {
  database.close();
  removeTempHome(home);
});

function dependencies({
  registrationBirthtime = workspaceFiles.registrationBirthtime,
  directoryBirthtime = workspaceFiles.directoryBirthtime,
}: {
  registrationBirthtime?: () => number | null;
  directoryBirthtime?: () => number | null;
} = {}) {
  const sessions = [
    {
      id: "source",
      title: "source title",
      cwd: join(worktree, "src"),
      lastActivityAt: 22,
      startedAt: { unixMilliseconds: 20 },
    },
    {
      id: "deleted",
      title: "old title",
      cwd: historical,
      lastActivityAt: 21,
      startedAt: { unixMilliseconds: 20 },
    },
    {
      id: "other",
      title: "source title",
      cwd: nested,
      lastActivityAt: 20,
      startedAt: { unixMilliseconds: 20 },
    },
  ];
  const codex = {
    list: vi.fn<CliHistoryPort["list"]>(async (cursor) => ({
      sessions: cursor ? sessions.slice(1) : sessions.slice(0, 1),
      nextCursor: cursor ? null : "more",
    })),
    messages: vi.fn<CliHistoryPort["messages"]>(async () => [
      { role: "user", text: "first instruction" },
      { role: "assistant", text: "saved answer" },
    ]),
    fork: vi.fn<CliHistoryPort["fork"]>(async (_session, _cwd, recordFork) => {
      recordFork("forked");
      return "forked";
    }),
  };
  const claude = {
    ...codex,
    list: vi.fn<CliHistoryPort["list"]>(async () => {
      throw new Error("offline");
    }),
  };
  const activity = createWorktreeActivity(database.directories.state);
  const commonDir = vi.fn(async (path: string) =>
    path === nested
      ? ok(join(nested, ".git"))
      : path === historical
        ? err({ message: "missing" })
        : ok(join(project, ".git")),
  );
  let next = 0;
  const create = () =>
    new CliSessionImports({
      ...workspaceFiles,
      checkoutIdentity: physicalDirectory,
      registrationBirthtime,
      directoryBirthtime,
      store,
      histories: { claude, codex },
      git: {
        ...gitAdapter(),
        list: async () =>
          ok([
            { path: project, branch: "main" },
            { path: worktree, branch: "feature" },
          ]),
        commonDir,
        worktreeRoot: async (path) =>
          ok(
            path === nested
              ? nested
              : path === worktree || path === join(worktree, "src")
                ? worktree
                : project,
          ),
      },
      canonical: async (path) => {
        try {
          return realpathSync(path);
        } catch {
          return null;
        }
      },
      activity,
      now: () => 23,
      id: () => String(++next),
      changed: () => {},
    });
  return { create, claude, codex, activity, commonDir };
}

it("同じ Git のサブディレクトリと消えた登録済み worktree だけを返し、一方の障害はもう一方を妨げない", async () => {
  const service = dependencies().create();
  expect((await service.list("p", "codex"))._unsafeUnwrap()).toEqual({
    sessions: [{ id: "source", title: "source title", lastActivityAt: 22 }],
    nextCursor: "more",
  });
  expect((await service.list("p", "codex", "more"))._unsafeUnwrap()).toEqual({
    sessions: [{ id: "deleted", title: "old title", lastActivityAt: 21 }],
    nextCursor: null,
  });
  expect((await service.list("p", "claude"))._unsafeUnwrapErr()).toEqual({
    code: "internal",
    message: "CLI の会話を取得できませんでした。",
  });
  expect(database.sqlite.prepare("SELECT id FROM worktrees ORDER BY id").all()).toEqual([
    { id: "old" },
  ]);
  expect((await service.messages("p", "codex", "other"))._unsafeUnwrapErr().code).toBe("not_found");
});

it("同時の確定と再度開く要求で分岐が一度だけ作られ、分岐先の会話と発言と保護を保存する", async () => {
  const { create, codex, activity } = dependencies();
  const service = create();
  codex.fork.mockImplementation(async (_session, _cwd, recordFork) => {
    const record = database.sqlite
      .prepare("SELECT id FROM worktrees WHERE path=?")
      .get(worktree) as { id: string };
    expect(activity.acquire([record.id])._unsafeUnwrapErr().code).toBe("conflict");
    recordFork("forked");
    return "forked";
  });
  const results = await Promise.all([
    service.open("p", "codex", "source", {}),
    service.open("p", "codex", "source", {}),
  ]);
  const opened = results[0]!._unsafeUnwrap();
  expect(results[1]!._unsafeUnwrap()).toEqual(opened);
  expect((await service.open("p", "codex", "source", {}))._unsafeUnwrap()).toEqual(opened);
  expect(codex.fork.mock.calls.map(([session, cwd]) => [session.id, cwd])).toEqual([
    ["source", worktree],
  ]);
  expect(codex.messages.mock.calls.map(([session]) => session.id)).toEqual(["forked"]);
  const record = database.sqlite
    .prepare("SELECT id, keep_after_conversation AS keep FROM worktrees WHERE path=?")
    .get(worktree) as { id: string; keep: number };
  expect(record.keep).toBe(1);
  expect(store.get(opened.conversationId)).toMatchObject({
    provider: "codex",
    sessionId: "forked",
    cwd: worktree,
    worktreeId: record.id,
    runState: "idle",
    title: "source title",
  });
  expect(
    store.events(opened.conversationId).map(({ type, payload }) => ({ type, payload })),
  ).toEqual([
    {
      type: "user_message",
      payload: { text: "first instruction", images: [], origin: "developer" },
    },
    { type: "assistant_text", payload: { text: "saved answer", parent_tool_use_id: null } },
  ]);
});

it("消えた worktree の会話でプロジェクトを明示すると、指定した場所で分岐する", async () => {
  const { create, codex } = dependencies();
  const service = create();
  const opened = (
    await service.open("p", "codex", "deleted", { workspace: { kind: "project" } })
  )._unsafeUnwrap();
  expect(store.get(opened.conversationId)?.cwd).toBe(project);
  expect(codex.fork.mock.calls.map(([session, cwd]) => [session.id, cwd])).toEqual([
    ["deleted", project],
  ]);
});

it("分岐の成否が不明なら同じ試行を明示した再試行まで分岐しない", async () => {
  const { create, codex } = dependencies();
  codex.fork.mockRejectedValueOnce(new CliForkOutcomeUnknown());
  await create().open("p", "codex", "source", {});
  const failure = (await create().open("p", "codex", "source", {}))._unsafeUnwrapErr();
  expect(failure).toEqual({
    code: "conflict",
    message: "分岐の結果を確認できませんでした",
    details: { reason: "fork_outcome_unknown", attemptId: "2" },
  });
  const reopened = (
    await create().open("p", "codex", "source", { retryUnknownAttemptId: "2" })
  )._unsafeUnwrap();
  expect(store.get(reopened.conversationId)?.sessionId).toBe("forked");
  expect(codex.fork).toHaveBeenCalledTimes(2);
});

it("分岐後に履歴が読めなかったとき、再試行は保存済みの分岐先から続ける", async () => {
  const { create, codex } = dependencies();
  codex.messages.mockRejectedValueOnce(new Error("read failed"));
  const failed = (await create().open("p", "codex", "source", {}))._unsafeUnwrapErr();
  expect(failed.code).toBe("internal");
  expect(store.list()).toEqual([]);
  const opened = (await create().open("p", "codex", "source", {}))._unsafeUnwrap();
  expect(store.get(opened.conversationId)?.sessionId).toBe("forked");
  expect(codex.fork).toHaveBeenCalledTimes(1);
});

it("代替 worktree が排他の取得後に別の Git に変わると、分岐を作らず作業場所の選択に戻る", async () => {
  database.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('alternative','p',?,'feature','user')",
    )
    .run(worktree);
  const { create, codex, activity, commonDir } = dependencies();
  const originalCommonDir = commonDir.getMockImplementation()!;
  const acquire = activity.acquire.bind(activity);
  const reservation = vi.spyOn(activity, "acquire").mockImplementationOnce((ids) => {
    const result = acquire(ids);
    commonDir.mockImplementation(async (cwd) =>
      cwd === worktree ? ok(join(nested, ".git")) : originalCommonDir(cwd),
    );
    return result;
  });

  const response = await create().open("p", "codex", "deleted", {
    workspace: { kind: "worktree", worktreeId: "alternative" },
  });

  expect(response._unsafeUnwrapErr().details).toEqual({ reason: "workspace_required" });
  expect(reservation).toHaveBeenCalledWith(["alternative"]);
  expect(codex.fork).not.toHaveBeenCalled();
  expect(store.list()).toEqual([]);

  commonDir.mockImplementation(originalCommonDir);
  const opened = (
    await create().open("p", "codex", "deleted", {
      workspace: { kind: "worktree", worktreeId: "alternative" },
    })
  )._unsafeUnwrap();
  expect(store.get(opened.conversationId)?.cwd).toBe(worktree);
  expect(codex.fork.mock.calls.map(([session, cwd]) => [session.id, cwd])).toEqual([
    ["deleted", worktree],
  ]);
});

it.each([
  { when: "排他を取った直後", remainingProjectLookups: 0 },
  { when: "代替先を確定する直前", remainingProjectLookups: 1 },
])(
  "$when にプロジェクトの Git が変わると、消えた worktree の履歴を分岐しない",
  async ({ remainingProjectLookups }) => {
    const { create, codex, activity, commonDir } = dependencies();
    const originalCommonDir = commonDir.getMockImplementation()!;
    const acquire = activity.acquire.bind(activity);
    const reservation = vi.spyOn(activity, "acquire").mockImplementationOnce((ids) => {
      const result = acquire(ids);
      let validLookups = remainingProjectLookups;
      commonDir.mockImplementation(async (cwd) => {
        if (cwd === project) {
          if (validLookups === 0) return ok(join(nested, ".git"));
          validLookups -= 1;
        }
        return originalCommonDir(cwd);
      });
      return result;
    });

    const response = await create().open("p", "codex", "deleted", {
      workspace: { kind: "project" },
    });

    expect(response._unsafeUnwrapErr().details).toEqual({ reason: "workspace_required" });
    expect(reservation).toHaveBeenCalledWith([]);
    expect(codex.fork).not.toHaveBeenCalled();
    expect(database.sqlite.prepare("SELECT id FROM cli_session_imports").all()).toEqual([]);
  },
);

it("分岐 ID を受け取った後にプロセスの終了確認が失敗しても、その分岐から再試行する", async () => {
  const { create, codex } = dependencies();
  const savedAttempt = () =>
    database.sqlite
      .prepare(
        "SELECT state, fork_session_id FROM cli_session_imports WHERE source_session_id='source'",
      )
      .get();
  const states: unknown[] = [];
  codex.fork.mockImplementationOnce(async (_session, _cwd, recordFork) => {
    states.push(savedAttempt());
    recordFork("received");
    states.push(savedAttempt());
    throw new CliForkOutcomeUnknown();
  });

  const failed = (await create().open("p", "codex", "source", {}))._unsafeUnwrapErr();
  expect(failed.code).toBe("internal");
  expect(states).toEqual([
    { state: "preparing", fork_session_id: null },
    { state: "forked", fork_session_id: "received" },
  ]);
  expect(savedAttempt()).toEqual({ state: "forked", fork_session_id: "received" });
  expect(codex.messages).not.toHaveBeenCalled();
  expect(store.list()).toEqual([]);

  const opened = (await create().open("p", "codex", "source", {}))._unsafeUnwrap();
  expect(store.get(opened.conversationId)?.sessionId).toBe("received");
  expect(savedAttempt()).toEqual({ state: "imported", fork_session_id: "received" });
  expect(codex.fork).toHaveBeenCalledTimes(1);
});

it.each([
  {
    name: "指定した代替 worktree",
    source: "deleted",
    workspace: { kind: "worktree", worktreeId: "alternative" },
  },
  { name: "自動的に選んだ元の worktree", source: "source", workspace: undefined },
] as const)(
  "$name を確定する直前にプロジェクトが別の Git を指すと、分岐せず作業場所の選択に戻る",
  async ({ source, workspace }) => {
    const fixture = initializeGit();
    const originalAdmin = join(project, ".git");
    const replacement = join(home, "another");
    const replacementAdmin = join(replacement, ".git");
    const linked = join(home, "linked");
    fixture.fake.init(replacement);
    fixture.addWorktree(linked, "alternative");
    database.sqlite
      .prepare(
        "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('alternative','p',?,'alternative','user')",
      )
      .run(linked);

    const { codex, activity } = dependencies();
    codex.list.mockResolvedValue({
      sessions: [
        {
          id: source,
          cwd: source === "deleted" ? historical : linked,
          title: "履歴",
          lastActivityAt: 20,
          startedAt: { unixMilliseconds: 20 },
        },
      ],
      nextCursor: null,
    });
    const { git } = fixture;
    const commonDir = git.commonDir.bind(git);
    let projectAdmin = originalAdmin;
    vi.spyOn(git, "commonDir").mockImplementation((cwd) =>
      cwd === project ? Promise.resolve(ok(projectAdmin)) : commonDir(cwd),
    );
    let changeAfterRead = false;
    const acquire = activity.acquire.bind(activity);
    vi.spyOn(activity, "acquire").mockImplementationOnce((ids) => {
      const result = acquire(ids);
      changeAfterRead = result.isOk();
      return result;
    });
    let next = 0;
    let listed: ReturnType<typeof git.list> | undefined;
    const service = new CliSessionImports({
      ...workspaceFiles,
      store,
      histories: { codex, claude: codex },
      git: {
        ...git,
        list: (cwd) => {
          listed = git.list(cwd);
          return listed;
        },
        worktreeRoot: (cwd) => git.worktreeRoot(cwd),
        commonDir: async (cwd) => {
          const common = await git.commonDir(cwd);
          if (changeAfterRead && cwd === project) {
            await listed;
            changeAfterRead = false;
            projectAdmin = replacementAdmin;
          }
          return common;
        },
      },
      canonical: async (path) => {
        try {
          return realpathSync(path);
        } catch {
          return null;
        }
      },
      activity,
      now: () => 23,
      id: () => String(++next),
      changed: () => {},
    });
    expect((await git.commonDir(linked))._unsafeUnwrap()).toBe(originalAdmin);

    const result = await service.open("p", "codex", source, { workspace });

    expect((await git.commonDir(project))._unsafeUnwrap()).toBe(replacementAdmin);
    expect((await git.commonDir(linked))._unsafeUnwrap()).toBe(originalAdmin);
    expect(codex.fork).not.toHaveBeenCalled();
    expect(database.sqlite.prepare("SELECT id FROM cli_session_imports").all()).toEqual([]);
    expect(result._unsafeUnwrapErr().details).toEqual({ reason: "workspace_required" });
  },
);

it.each([
  { name: "削除済みの場所を通常のディレクトリに作り直した", removed: true, explicit: false },
  { name: "元の worktree の Git リンクが消えた", removed: false, explicit: false },
  { name: "選択した worktree の Git リンクが消えた", removed: false, explicit: true },
])("$name ときは親リポジトリの worktree としては扱わない", async ({ removed, explicit }) => {
  const linked = join(project, "linked");
  const subdirectory = join(linked, "inside");
  const fixture = initializeGit();
  fixture.addWorktree(linked, "linked");
  if (removed) fixture.fake.removeWorktree(linked);
  else unlinkSync(join(linked, ".git"));
  mkdirSync(subdirectory, { recursive: true });
  expect((await fixture.git.worktreeRoot(subdirectory))._unsafeUnwrap()).toBe(project);
  database.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin,removed_at) VALUES ('w','p',?,'linked','user',?)",
    )
    .run(linked, removed ? 1 : null);
  const { codex, activity } = dependencies();
  codex.list.mockResolvedValue({
    sessions: [
      {
        id: "source",
        cwd: explicit ? project : subdirectory,
        title: "履歴",
        lastActivityAt: 20,
        startedAt: { unixMilliseconds: 20 },
      },
    ],
    nextCursor: null,
  });
  let next = 0;
  const service = new CliSessionImports({
    ...workspaceFiles,
    store,
    histories: { codex, claude: codex },
    git: fixture.git,
    canonical: async (path) => {
      try {
        return realpathSync(path);
      } catch {
        return null;
      }
    },
    activity,
    now: () => 23,
    id: () => String(++next),
    changed: () => {},
  });
  expect((await service.list("p", "codex"))._unsafeUnwrap().sessions).toEqual([
    { id: "source", title: "履歴", lastActivityAt: 20 },
  ]);
  const input = explicit ? ({ workspace: { kind: "worktree", worktreeId: "w" } } as const) : {};
  const opened = await service.open("p", "codex", "source", input);
  if (explicit) {
    expect(opened._unsafeUnwrapErr().details).toEqual({ reason: "workspace_required" });
    expect(codex.fork).not.toHaveBeenCalled();
    expect(store.list()).toEqual([]);
  } else {
    const cwd = store.get(opened._unsafeUnwrap().conversationId)?.cwd;
    expect(cwd).toMatch(new RegExp(`^${project}/\\.claude/worktrees/chat-`));
    expect(codex.fork.mock.calls.map(([, path]) => path)).toEqual([cwd]);
  }
});

it("Git の一覧にだけ残る worktree のリンクが切れた履歴を、選び直した場所で引き継ぐ", async () => {
  const linked = join(project, "unregistered");
  const source = join(linked, "src");
  const alternative = join(home, "alternative");
  const fixture = initializeGit();
  fixture.addWorktree(linked, "unregistered");
  fixture.addWorktree(alternative, "alternative");
  mkdirSync(source);
  database.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('alternative','p',?,'alternative','user')",
    )
    .run(alternative);
  const { codex, activity } = dependencies();
  codex.list.mockResolvedValue({
    sessions: [
      {
        id: "source",
        cwd: source,
        title: "履歴",
        lastActivityAt: 20,
        startedAt: { unixMilliseconds: 20 },
      },
    ],
    nextCursor: null,
  });
  let next = 0;
  const service = new CliSessionImports({
    ...workspaceFiles,
    store,
    histories: { codex, claude: codex },
    git: fixture.git,
    canonical: async (path) => realpathSync(path),
    activity,
    now: () => 23,
    id: () => String(++next),
    changed: () => {},
  });
  const candidates = [{ id: "source", title: "履歴", lastActivityAt: 20 }];
  expect((await service.list("p", "codex"))._unsafeUnwrap().sessions).toEqual(candidates);

  unlinkSync(join(linked, ".git"));
  expect((await fixture.git.list(project))._unsafeUnwrap().map(({ path }) => path)).toContain(
    linked,
  );
  expect((await fixture.git.worktreeRoot(source))._unsafeUnwrap()).toBe(project);
  expect((await service.list("p", "codex"))._unsafeUnwrap().sessions).toEqual(candidates);
  expect((await service.messages("p", "codex", "source"))._unsafeUnwrap()).toEqual({
    messages: [
      { role: "user", text: "first instruction" },
      { role: "assistant", text: "saved answer" },
    ],
  });
  const initial = await service.open("p", "codex", "source", {});
  expect(codex.fork).not.toHaveBeenCalled();
  expect(initial._unsafeUnwrapErr().details).toEqual({ reason: "workspace_required" });
  expect(store.list()).toEqual([]);

  const opened = (
    await service.open("p", "codex", "source", {
      workspace: { kind: "worktree", worktreeId: "alternative" },
    })
  )._unsafeUnwrap();
  expect(store.get(opened.conversationId)).toMatchObject({
    cwd: alternative,
    worktreeId: "alternative",
    sessionId: "forked",
  });
  expect(codex.fork.mock.calls.map(([session, cwd]) => [session.cwd, cwd])).toEqual([
    [source, alternative],
  ]);
});

it("消えた作業場所を選び直して引き継ぐと、元プロバイダーの分岐先へその場所で続きを送る", async () => {
  database.sqlite.prepare("UPDATE projects SET provider='claude' WHERE id='p'").run();
  database.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('alternative','p',?,'feature','user')",
    )
    .run(worktree);
  const { create, codex } = dependencies();
  const agent = new ScriptedAgent({ rules: [], fallback: [] });
  let next = 0;
  const runtime = new ConversationRuntime({
    store,
    agent,
    images: createImageFiles(home),
    clock: { now: () => 30, setTimeout: () => () => {} },
    id: () => `continuation-${++next}`,
    uuid: () => `generated-session-${++next}`,
    log: () => {},
    notice: () => {},
  });
  const routes = createIpcRoutes(runtime, () => {}, undefined, { cliImports: create() });
  const post = (path: string, body: object) =>
    routes.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  try {
    const path = "/projects/p/cli-sessions/codex/deleted/open";
    const opened = await post(path, {
      workspace: { kind: "worktree", worktreeId: "alternative" },
    });
    expect(opened.status).toBe(200);
    expect(agent.opened).toEqual([]);
    const { conversationId } = (await opened.json()) as { conversationId: string };
    expect(store.get(conversationId)).toMatchObject({ cwd: worktree, worktreeId: "alternative" });
    expect(codex.fork.mock.calls.map(([session, cwd]) => [session.cwd, cwd])).toEqual([
      [historical, worktree],
    ]);
    expect(
      store
        .events(conversationId)
        .flatMap(({ type, payload }) =>
          type === "assistant_text" ? [(payload as { text: string }).text] : [],
        ),
    ).toEqual(["saved answer"]);

    const sent = await post(`/conversations/${conversationId}/messages`, {
      text: "next instruction",
      images: [],
      interrupt: false,
      client_id: "next-message",
      origin: "developer",
    });

    expect(sent.status).toBe(200);
    expect(agent.opened).toMatchObject([
      {
        provider: "codex",
        cwd: worktree,
        resume: true,
        sessionId: "forked",
      },
    ]);
    expect(agent.sent).toEqual([
      {
        sessionId: "forked",
        text: "next instruction",
        additionalContext: expect.stringContaining(
          `作業ディレクトリが ${JSON.stringify(historical)} から ${JSON.stringify(worktree)} に変わりました。`,
        ),
      },
    ]);
    expect(
      store
        .events(conversationId)
        .flatMap(({ type, payload }) => (type === "user_message" ? [payload.text] : [])),
    ).toEqual(["first instruction", "next instruction"]);
  } finally {
    await runtime.shutdown();
  }
});

function initializeGit() {
  const fake = new FakeGit();
  const main = fake.init(project);
  const port = fake.worktreePort();
  const inspection = gitAdapter();
  const lock = (path: string, reason: string) => {
    writeFileSync(join(worktreeGitDirectory(path)!, "locked"), `${reason}\n`);
  };
  const completeCheckout = (path: string, reason?: string) => {
    writeFileSync(join(worktreeGitDirectory(path)!, "index"), "");
    if (reason) lock(path, reason);
  };
  const git: ImportGit = {
    ...port,
    list: async (cwd) =>
      (await port.list(cwd)).map((rows) =>
        rows.map((row) => ({ ...row, locked: row.locked?.trimEnd() ?? null })),
      ),
    worktreeRoot: async (cwd) => {
      const rows = await port.list(cwd);
      if (rows.isErr()) return err(rows.error);
      const root = rows.value
        .filter(
          ({ path }) =>
            (path === cwd || cwd.startsWith(`${path}/`)) && existsSync(join(path, ".git")),
        )
        .sort((a, b) => b.path.length - a.path.length)[0];
      return root ? ok(root.path) : err({ message: "Git checkout がありません" });
    },
    resolveStart: async (cwd, ref) => {
      const head = fake.branchHead(cwd, ref.replace(/^refs\/heads\//, ""));
      return head ? ok(head) : err({ message: `ブランチが見つかりません: ${ref}` });
    },
    add: async (cwd, path, branch, start, reason) => {
      const result = await port.add(cwd, path, branch, start);
      if (result.isOk()) completeCheckout(path, reason);
      return result;
    },
    worktreeCreationComplete: (path, identity, reason) =>
      inspection.worktreeCreationComplete(path, identity, reason),
    releaseCreationLock: (path, identity, reason) =>
      inspection.releaseCreationLock(path, identity, reason),
  };
  const addWorktree = (
    path: string,
    branch: string,
    start: string | null = "main",
    reason?: string,
  ) => {
    fake.addWorktree(project, path, { branch, ...(start === null ? {} : { start }) });
    completeCheckout(path, reason);
  };
  const replaceWithClone = (path: string) => {
    fake.removeWorktree(path);
    fake.init(path);
    fake.branch(path, "main", main);
  };
  return { fake, git, main, addWorktree, lock, replaceWithClone };
}

function testImports(
  git: ImportGit,
  cwd: string,
  lastActivityAt = 20,
  times: Partial<Pick<typeof workspaceFiles, "directoryBirthtime" | "registrationBirthtime">> = {},
) {
  const { codex, activity } = dependencies();
  codex.list.mockResolvedValue({
    sessions: [
      {
        id: "source",
        cwd,
        title: "履歴",
        lastActivityAt,
        startedAt: { unixMilliseconds: lastActivityAt },
      },
    ],
    nextCursor: null,
  });
  let next = 0;
  const create = () =>
    new CliSessionImports({
      ...workspaceFiles,
      ...times,
      store,
      histories: { codex, claude: codex },
      git,
      activity,
      canonical: async (path) => {
        try {
          return realpathSync(path);
        } catch {
          return null;
        }
      },
      now: () => new Date(2026, 11, 12, 13, 15).getTime(),
      id: () => `import-${++next}`,
      changed: () => {},
    });
  return { create, codex, git, activity };
}

it("空いた管理下のパスに、元のブランチを使わず既定ブランチから worktree を復元する", async () => {
  const fixture = initializeGit();
  const removed = join(project, ".claude/worktrees/removed");
  fixture.fake.branch(project, "removed");
  database.sqlite.prepare("UPDATE worktrees SET path=? WHERE id='old'").run(removed);
  const { create, codex } = testImports(fixture.git, removed);
  const opened = (await create().open("p", "codex", "source", {}))._unsafeUnwrap();

  expect(codex.fork.mock.calls.map(([, cwd]) => cwd)).toEqual([removed]);
  expect(store.get(opened.conversationId)?.cwd).toBe(removed);
  expect(fixture.fake.currentBranch(removed)).toBe("removed-2");
  expect(fixture.fake.branchHead(project, "removed-2")).toBe(
    fixture.fake.branchHead(project, "main"),
  );
});

it("元の場所に別の checkout へのリンクがあると、新しい作業場所を作り再送でも再利用する", async () => {
  const fixture = initializeGit();
  const removed = join(project, ".claude/worktrees/removed");
  fixture.addWorktree(join(home, "unrelated"), "unrelated");
  mkdirSync(join(project, ".claude/worktrees"), { recursive: true });
  symlinkSync(join(home, "unrelated"), removed);
  database.sqlite.prepare("UPDATE worktrees SET path=? WHERE id='old'").run(removed);
  const { create, codex } = testImports(fixture.git, removed);
  codex.messages.mockRejectedValueOnce(new Error("read failed"));
  const service = create();
  const [first, concurrent] = await Promise.all([
    service.open("p", "codex", "source", {}),
    service.open("p", "codex", "source", {}),
  ]);
  expect(first._unsafeUnwrapErr().code).toBe("internal");
  expect(concurrent._unsafeUnwrapErr()).toEqual(first._unsafeUnwrapErr());
  const opened = (await create().open("p", "codex", "source", {}))._unsafeUnwrap();
  const fallback = join(project, ".claude/worktrees/chat-20261212-1315");
  expect(codex.fork.mock.calls.map(([, cwd]) => cwd)).toEqual([fallback]);
  expect(store.get(opened.conversationId)?.cwd).toBe(fallback);
  expect(realpathSync(removed)).toBe(join(home, "unrelated"));
  expect(fixture.fake.branchHead(project, "chat-20261212-1315")).toBe(
    fixture.fake.branchHead(project, "main"),
  );
});

it("実体のない未登録 worktree は、Git の一覧に残っていても候補にもプレビューにも出さない", async () => {
  const fixture = initializeGit();
  const removed = join(home, "not-registered");
  fixture.addWorktree(removed, "not-registered");
  renameSync(removed, join(home, "moved-away"));
  const { create, codex } = testImports(fixture.git, removed);
  const service = create();
  expect((await service.list("p", "codex"))._unsafeUnwrap().sessions).toEqual([]);
  expect((await service.messages("p", "codex", "source"))._unsafeUnwrapErr().code).toBe(
    "not_found",
  );
  expect(codex.messages).not.toHaveBeenCalled();
});

it("Git だけで消した管理下の worktree を、アプリの既存の登録で復元する", async () => {
  const fixture = initializeGit();
  const removed = join(project, ".claude/worktrees/removed");
  fixture.addWorktree(removed, "removed");
  fixture.fake.removeWorktree(removed);
  database.sqlite
    .prepare("UPDATE worktrees SET path=?, removed_at=NULL WHERE id='old'")
    .run(removed);
  const { create } = testImports(fixture.git, removed);
  const opened = (await create().open("p", "codex", "source", {}))._unsafeUnwrap();

  expect(store.get(opened.conversationId)).toMatchObject({ cwd: removed, worktreeId: "old" });
  expect(
    database.sqlite.prepare("SELECT branch, branch_created FROM worktrees WHERE id='old'").get(),
  ).toEqual({ branch: "removed-2", branch_created: 1 });
});

it("履歴が終わってから消した checkout と同じ場所に別の登録があっても、新しい場所で分岐する", async () => {
  const fixture = initializeGit();
  const cwd = join(project, ".claude/worktrees/recorded");
  fixture.addWorktree(cwd, "recorded");
  fixture.fake.removeWorktree(cwd);
  fixture.addWorktree(cwd, "replacement");
  database.sqlite.prepare("UPDATE worktrees SET path=?, removed_at=21 WHERE id='old'").run(cwd);
  database.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('new','p',?,'replacement','user')",
    )
    .run(cwd);
  const { create, codex } = testImports(fixture.git, cwd, 20, {
    directoryBirthtime: () => 22,
    registrationBirthtime: () => 22,
  });
  const opened = (await create().open("p", "codex", "source", {}))._unsafeUnwrap();
  const fallback = join(project, ".claude/worktrees/chat-20261212-1315");
  expect(codex.fork.mock.calls.map(([, path]) => path)).toEqual([fallback]);
  expect(store.get(opened.conversationId)?.cwd).toBe(fallback);
});

it("履歴より後に同じパスへ作られた未登録 checkout は候補に含めず、選んだプロジェクトへの分岐を拒む", async () => {
  const fixture = initializeGit();
  const cwd = join(home, "replacement");
  fixture.addWorktree(cwd, "replacement");
  const { create, codex } = testImports(fixture.git, cwd, 20, {
    directoryBirthtime: () => 21,
    registrationBirthtime: () => 21,
  });
  const service = create();
  expect((await service.list("p", "codex"))._unsafeUnwrap().sessions).toEqual([]);
  expect((await service.open("p", "codex", "source", {}))._unsafeUnwrapErr().message).toBe(
    "履歴を記録した作業場所を確認できませんでした。",
  );
  expect(codex.fork).not.toHaveBeenCalled();
});

it.each(["履歴時刻より前", "Codex の履歴と同じ秒"] as const)(
  "外部 Git が履歴の作業場所に古い空ディレクトリを使って再登録したら候補に含めない（%s）",
  async (timing) => {
    const fixture = initializeGit();
    const cwd = join(home, "cli-only");
    const empty = join(home, "old-empty");
    mkdirSync(empty);
    fixture.addWorktree(cwd, "original");
    const emptyDirectory = physicalDirectory(empty);
    fixture.fake.removeWorktree(cwd);
    renameSync(empty, cwd);
    fixture.addWorktree(cwd, "replacement");
    expect(physicalDirectory(cwd)).toBe(emptyDirectory);
    const at = timing === "履歴時刻より前" ? 25_123 : 25_000;
    const provider = timing === "履歴時刻より前" ? "claude" : "codex";
    const { create, codex } = testImports(fixture.git, cwd, at, {
      directoryBirthtime: () => 24_900,
      registrationBirthtime: () => 25_456,
    });
    if (provider === "codex") {
      codex.list.mockResolvedValue({
        sessions: [
          {
            id: "source",
            cwd,
            title: "履歴",
            lastActivityAt: at,
            startedAt: { unixSeconds: at / 1000 },
          },
        ],
        nextCursor: null,
      });
    }
    const service = create();

    expect((await service.list("p", provider))._unsafeUnwrap().sessions).toEqual([]);
    expect((await service.messages("p", provider, "source"))._unsafeUnwrapErr().code).toBe(
      "not_found",
    );
    const opened = await service.open("p", provider, "source", { workspace: { kind: "project" } });
    expect(opened._unsafeUnwrapErr().message).toBe(
      "履歴を記録した作業場所を確認できませんでした。",
    );
    expect(codex.fork).not.toHaveBeenCalled();
  },
);

it.each(["claude", "codex"] as const)(
  "履歴の最終更新が置換後でも、元の作業場所が未登録なら新しい checkout を採用しない（%s）",
  async (provider) => {
    let registeredAt = 19;
    let lastActivityAt = 20;
    const { create, ...histories } = dependencies({
      registrationBirthtime: () => registeredAt,
    });
    const history = histories[provider];
    history.list.mockImplementation(async () => ({
      sessions: [
        {
          id: "source",
          title: "履歴",
          cwd: worktree,
          lastActivityAt,
          startedAt: { unixMilliseconds: 20 },
        },
      ],
      nextCursor: null,
    }));
    const service = create();
    expect((await service.list("p", provider))._unsafeUnwrap().sessions).toEqual([
      { id: "source", title: "履歴", lastActivityAt: 20 },
    ]);

    registeredAt = 30;
    lastActivityAt = 40;
    expect((await service.list("p", provider))._unsafeUnwrap().sessions).toEqual([]);
    expect((await service.messages("p", provider, "source"))._unsafeUnwrapErr().code).toBe(
      "not_found",
    );
    expect((await service.open("p", provider, "source", {}))._unsafeUnwrapErr().code).toBe(
      "not_found",
    );
    expect(history.fork).not.toHaveBeenCalled();
  },
);

it("秒境界ぴったりに始めた Codex 履歴では、Git 登録が古くても同秒に置き換わったディレクトリを採用しない", async () => {
  const startedAt = 25_000;
  const { create, codex } = dependencies({
    registrationBirthtime: () => 24_900,
    directoryBirthtime: () => 25_050,
  });
  codex.list.mockResolvedValue({
    sessions: [
      {
        id: "source",
        title: "履歴",
        cwd: worktree,
        lastActivityAt: startedAt,
        startedAt: { unixMilliseconds: startedAt },
      },
    ],
    nextCursor: null,
  });

  const opened = await create().open("p", "codex", "source", {});
  expect(opened._unsafeUnwrapErr().code).toBe("not_found");
  expect(codex.fork).not.toHaveBeenCalled();
});

it("移動した Codex 履歴の作業場所がアプリに登録済みなら、明示選択したその checkout を使える", async () => {
  database.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('moved','p',?,'feature','user')",
    )
    .run(worktree);
  const { create, codex } = dependencies({
    registrationBirthtime: () => 1_500,
    directoryBirthtime: () => 1_500,
  });
  const lastActivityAt = 2_000;
  codex.list.mockResolvedValue({
    sessions: [
      {
        id: "source",
        title: "移動後の履歴",
        cwd: worktree,
        lastActivityAt,
        startedAt: { unixSeconds: 1 },
      },
    ],
    nextCursor: null,
  });
  const service = create();

  expect((await service.list("p", "codex"))._unsafeUnwrap().sessions).toEqual([
    { id: "source", title: "移動後の履歴", lastActivityAt },
  ]);
  const opened = (
    await service.open("p", "codex", "source", {
      workspace: { kind: "worktree", worktreeId: "moved" },
    })
  )._unsafeUnwrap();
  expect(store.get(opened.conversationId)).toMatchObject({ cwd: worktree, worktreeId: "moved" });
  expect(codex.fork.mock.calls.map(([, path]) => path)).toEqual([worktree]);
});

it("後から更新した履歴でも、履歴時点の自動フロー用 worktree を判定に使う", async () => {
  database.sqlite
    .prepare("UPDATE worktrees SET path=?, origin='flow', removed_at=21 WHERE id='old'")
    .run(worktree);
  database.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('new','p',?,'feature','user')",
    )
    .run(worktree);
  const { create, codex } = dependencies({
    registrationBirthtime: () => 30,
    directoryBirthtime: () => 30,
  });
  codex.list.mockResolvedValue({
    sessions: [
      {
        id: "source",
        title: "更新後の履歴",
        cwd: worktree,
        lastActivityAt: 40,
        startedAt: { unixMilliseconds: 20 },
      },
    ],
    nextCursor: null,
  });

  const opened = await create().open("p", "codex", "source", {});
  expect(opened._unsafeUnwrapErr().details).toEqual({ reason: "workspace_required" });
  expect(codex.fork).not.toHaveBeenCalled();
});

it("Git の登録時刻が分からない未登録 worktree の履歴は候補に含めず分岐しない", async () => {
  const { create, codex } = dependencies({ registrationBirthtime: () => null });
  const service = create();
  expect((await service.list("p", "codex"))._unsafeUnwrap().sessions).toEqual([]);
  const opened = await service.open("p", "codex", "source", { workspace: { kind: "project" } });
  expect(opened._unsafeUnwrapErr().message).toBe("履歴を記録した作業場所を確認できませんでした。");
  expect(codex.fork).not.toHaveBeenCalled();
});

it("作業場所が別クローンになっても、元の履歴を読めなければ分岐済みの会話を確定しない", async () => {
  const fixture = initializeGit();
  const source = join(home, "original");
  fixture.addWorktree(source, "original");
  const { create, codex } = testImports(fixture.git, source);
  codex.messages.mockImplementationOnce(async () => {
    fixture.replaceWithClone(source);
    return [];
  });
  expect((await create().open("p", "codex", "source", {}))._unsafeUnwrapErr().details).toEqual({
    reason: "workspace_required",
  });
  codex.messages.mockImplementation(async ({ id }) => {
    if (id === "source") throw new CliHistoryNotFound();
    return [];
  });

  const opened = await create().open("p", "codex", "source", { workspace: { kind: "project" } });
  expect(opened._unsafeUnwrapErr().code).toBe("not_found");
  expect(store.list()).toEqual([]);
  expect(codex.fork).toHaveBeenCalledTimes(1);
});

it.each(["project", "worktree"] as const)(
  "元のパスが別クローンになっても、明示して選んだ作業場所で同じ分岐を確定する（%s）",
  async (kind) => {
    const fixture = initializeGit();
    const source = join(home, "original");
    const destination = kind === "project" ? project : join(home, "selected");
    fixture.addWorktree(source, "original");
    if (kind === "worktree") {
      fixture.addWorktree(destination, "selected");
      database.sqlite
        .prepare(
          "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('selected','p',?,'selected','user')",
        )
        .run(destination);
    }
    const { create, codex } = testImports(fixture.git, source);
    codex.messages.mockImplementationOnce(async () => {
      fixture.replaceWithClone(source);
      return [];
    });
    expect((await create().open("p", "codex", "source", {}))._unsafeUnwrapErr().details).toEqual({
      reason: "workspace_required",
    });
    const opened = (
      await create().open("p", "codex", "source", {
        workspace: kind === "project" ? { kind } : { kind, worktreeId: "selected" },
      })
    )._unsafeUnwrap();
    expect(store.get(opened.conversationId)).toMatchObject({
      cwd: destination,
      sessionId: "forked",
      previousImportCwd: source,
    });
    expect(codex.fork).toHaveBeenCalledTimes(1);
  },
);

it.each(["project", "worktree"] as const)(
  "履歴取得中に置換された分岐を、明示した別の作業場所で確定する（%s）",
  async (kind) => {
    const fixture = initializeGit();
    const destination = kind === "project" ? project : join(home, "selected-after-fork");
    if (kind === "worktree") {
      fixture.addWorktree(destination, "selected-after-fork");
      database.sqlite
        .prepare(
          "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('selected','p',?,'selected-after-fork','user')",
        )
        .run(destination);
    }
    const { create, codex } = testImports(fixture.git, historical);
    codex.messages.mockImplementationOnce(async () => {
      const { path, branch } = store.preparedCliWorktree({
        projectId: "p",
        provider: "codex",
        sourceSessionId: "source",
      })!;
      fixture.fake.removeWorktree(path);
      fixture.addWorktree(path, branch, null);
      return [];
    });
    expect((await create().open("p", "codex", "source", {}))._unsafeUnwrapErr().details).toEqual({
      reason: "workspace_required",
    });
    expect(store.list()).toEqual([]);
    const opened = (
      await create().open("p", "codex", "source", {
        workspace: kind === "project" ? { kind } : { kind, worktreeId: "selected" },
      })
    )._unsafeUnwrap();
    expect(store.get(opened.conversationId)).toMatchObject({
      cwd: destination,
      sessionId: "forked",
      previousImportCwd: historical,
    });
    expect(codex.fork).toHaveBeenCalledTimes(1);
  },
);

it("同じパスとブランチの復元予約を別コミットの checkout が使うと、新しい worktree に分岐する", async () => {
  const fixture = initializeGit();
  const cwd = join(project, ".claude/worktrees/original");
  database.sqlite.prepare("UPDATE worktrees SET path=? WHERE id='old'").run(cwd);
  const { create, codex, git } = testImports(fixture.git, cwd);
  const add = vi.spyOn(git, "add").mockRejectedValueOnce(new Error("runner exited"));
  expect((await create().open("p", "codex", "source", {}))._unsafeUnwrapErr().code).toBe(
    "internal",
  );
  const reservation = store.preparedCliWorktree({
    projectId: "p",
    provider: "codex",
    sourceSessionId: "source",
  })!;
  fixture.fake.checkout(project, { branch: "external" });
  fixture.fake.commit(project, "external");
  fixture.addWorktree(cwd, reservation.branch, "external");
  const opened = (await create().open("p", "codex", "source", {}))._unsafeUnwrap();
  const fallback = join(project, ".claude/worktrees/chat-20261212-1315");
  expect(codex.fork.mock.calls.map(([, path]) => path)).toEqual([fallback]);
  expect(add.mock.calls.map(([, path]) => path)).toEqual([cwd, fallback]);
  expect(store.get(opened.conversationId)?.cwd).toBe(fallback);
  expect(fixture.fake.branchHead(project, reservation.branch)).toBe(
    fixture.fake.branchHead(project, "external"),
  );
  expect(fixture.fake.branchHead(project, "chat-20261212-1315")).toBe(
    fixture.fake.branchHead(project, "main"),
  );
});

it.each(["復元", "新設"] as const)(
  "$0 の予約先を同じディレクトリ・ブランチ・コミットの他の checkout が使っても、別の場所に分岐する",
  async (kind) => {
    const fixture = initializeGit();
    const cwd = kind === "復元" ? join(project, ".claude/worktrees/original") : historical;
    database.sqlite.prepare("UPDATE worktrees SET path=? WHERE id='old'").run(cwd);
    const { create, codex, git } = testImports(fixture.git, cwd);
    const add = git.add.bind(git);
    let external: string | undefined;
    vi.spyOn(git, "add").mockImplementationOnce(async (...args) => {
      const [, path, branch, start] = args;
      const directory = physicalDirectory(path);
      fixture.addWorktree(path, branch, start, "external owner");
      expect(physicalDirectory(path)).toBe(directory);
      fixture.fake.edit(path, "external-draft.txt", "local draft");
      external = path;
      return add(...args);
    });

    const opened = (await create().open("p", "codex", "source", {}))._unsafeUnwrap();
    const selected = store.get(opened.conversationId)!.cwd;
    expect(external).toBeDefined();
    expect(selected).not.toBe(external);
    expect(codex.fork.mock.calls.map(([, path]) => path)).toEqual([selected]);
    expect(fixture.fake.uncommitted(external!)).toEqual(["external-draft.txt"]);
    expect(readFileSync(join(external!, "external-draft.txt"), "utf8")).toBe("local draft");
    expect((await fixture.git.list(project))._unsafeUnwrap()).toContainEqual(
      expect.objectContaining({ path: external, locked: "external owner" }),
    );
  },
);

it("Git 一覧を読んだあとで予約のロック理由が置き換わった checkout は採用しない", async () => {
  const fixture = initializeGit();
  const { create, codex, git } = testImports(fixture.git, historical);
  const list = git.list.bind(git);
  let external: string | undefined;
  vi.spyOn(git, "list").mockImplementation(async (cwd) => {
    const rows = await list(cwd);
    const marked =
      rows.isOk() && rows.value.find(({ locked }) => locked?.startsWith("sukuna-cli-import-"));
    if (marked && !external) {
      external = marked.path;
      unlinkSync(join(worktreeGitDirectory(external)!, "locked"));
      fixture.lock(external, "external owner");
    }
    return rows;
  });

  const opened = (await create().open("p", "codex", "source", {}))._unsafeUnwrap();
  const cwd = store.get(opened.conversationId)!.cwd;
  expect(external).toBeDefined();
  expect(cwd).not.toBe(external);
  expect(codex.fork.mock.calls.map(([, path]) => path)).toEqual([cwd]);
  expect((await fixture.git.list(project))._unsafeUnwrap()).toContainEqual(
    expect.objectContaining({ path: external, locked: "external owner" }),
  );
});

it("明示した checkout の .git が同じリポジトリの別 checkout へのリンクなら確定を断る", async () => {
  const fixture = initializeGit();
  const cwd = join(home, "selected");
  const replacement = join(home, "replacement");
  fixture.addWorktree(cwd, "selected");
  fixture.addWorktree(replacement, "replacement");
  unlinkSync(join(cwd, ".git"));
  symlinkSync(join(replacement, ".git"), join(cwd, ".git"));
  database.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('selected','p',?,'selected','user')",
    )
    .run(cwd);
  const { create, codex } = testImports(fixture.git, project);
  const result = await create().open("p", "codex", "source", {
    workspace: { kind: "worktree", worktreeId: "selected" },
  });
  expect(result._unsafeUnwrapErr().details).toEqual({ reason: "workspace_required" });
  expect(codex.fork).not.toHaveBeenCalled();
});

it("同じ checkout で git switch した履歴は、その登録のまま分岐する", async () => {
  const fixture = initializeGit();
  const cwd = join(home, "recorded");
  fixture.addWorktree(cwd, "recorded");
  fixture.fake.checkout(cwd, { branch: "renamed" });
  database.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('recorded','p',?,'recorded','user')",
    )
    .run(cwd);
  const { create, codex } = testImports(fixture.git, cwd);
  const opened = (await create().open("p", "codex", "source", {}))._unsafeUnwrap();
  expect(store.get(opened.conversationId)).toMatchObject({ cwd, worktreeId: "recorded" });
  expect(codex.fork.mock.calls.map(([, path]) => path)).toEqual([cwd]);
});

it("Codex が worktree の登録と同じ秒に会話を始めた場合も、その順を照合できれば候補に含める", async () => {
  const fixture = initializeGit();
  const cwd = join(home, "cli-only-with-precise-time");
  fixture.addWorktree(cwd, "cli-only");
  const registeredAt = 25_120;
  const at = 25_000;
  const { create, codex } = testImports(fixture.git, cwd, at, {
    directoryBirthtime: () => 25_101,
    registrationBirthtime: () => registeredAt,
  });
  codex.list.mockResolvedValue({
    sessions: [
      {
        id: "source",
        cwd,
        title: "履歴",
        lastActivityAt: at,
        startedAt: { unixMilliseconds: Math.floor(registeredAt) + 1 },
      },
    ],
    nextCursor: null,
  });
  const service = create();
  expect((await service.list("p", "codex"))._unsafeUnwrap().sessions).toEqual([
    { id: "source", title: "履歴", lastActivityAt: at },
  ]);
  const opened = (await service.open("p", "codex", "source", {}))._unsafeUnwrap();
  expect(store.get(opened.conversationId)?.cwd).toBe(cwd);
});

it("元のパスの復元予約を別の checkout が塞ぐと、既存の登録を保ち新しい worktree を用意する", async () => {
  const fixture = initializeGit();
  const cwd = join(project, ".claude/worktrees/original");
  database.sqlite.prepare("UPDATE worktrees SET path=?, removed_at=NULL WHERE id='old'").run(cwd);
  const { create, codex, git } = testImports(fixture.git, cwd);
  vi.spyOn(git, "add").mockRejectedValueOnce(new Error("runner exited"));
  expect((await create().open("p", "codex", "source", {}))._unsafeUnwrapErr().code).toBe(
    "internal",
  );
  fixture.addWorktree(cwd, "replacement");
  const opened = (await create().open("p", "codex", "source", {}))._unsafeUnwrap();
  const fallback = join(project, ".claude/worktrees/chat-20261212-1315");
  expect(codex.fork.mock.calls.map(([, path]) => path)).toEqual([fallback]);
  expect(store.get(opened.conversationId)?.cwd).toBe(fallback);
  expect(database.sqlite.prepare("SELECT removed_at FROM worktrees WHERE id='old'").get()).toEqual({
    removed_at: null,
  });
  expect(fixture.fake.currentBranch(cwd)).toBe("replacement");
});

it("分岐を受け取った worktree を同名ブランチで置き換えても、別 checkout に分岐済みの会話を結び付けない", async () => {
  const fixture = initializeGit();
  const { create, codex } = testImports(fixture.git, historical);
  codex.messages.mockRejectedValueOnce(new Error("read interrupted"));
  expect((await create().open("p", "codex", "source", {}))._unsafeUnwrapErr().code).toBe(
    "internal",
  );
  const prepared = store.preparedCliWorktree({
    projectId: "p",
    provider: "codex",
    sourceSessionId: "source",
  })!;
  fixture.fake.removeWorktree(prepared.path);
  fixture.addWorktree(prepared.path, prepared.branch, null);
  const retry = await create().open("p", "codex", "source", {});
  expect(retry._unsafeUnwrapErr().details).toEqual({ reason: "workspace_required" });
  expect(codex.fork).toHaveBeenCalledTimes(1);
  expect(store.list()).toEqual([]);
});

it.each([
  { state: "作成前", addBeforeExit: false },
  { state: "作成直後", addBeforeExit: true },
])(
  "Git に予約を渡した $state に処理が止まっても、同じ worktree を準備する",
  async ({ addBeforeExit }) => {
    const fixture = initializeGit();
    const { create, codex, git } = testImports(fixture.git, historical);
    const add = git.add.bind(git);
    let reserved: { id: string; path: string } | undefined;
    const spy = vi.spyOn(git, "add").mockImplementationOnce(async (...input) => {
      const booking = store.preparedCliWorktree({
        projectId: "p",
        provider: "codex",
        sourceSessionId: "source",
      });
      expect(booking).toMatchObject({
        path: input[1],
        branch: input[2],
        creation: {
          directory: physicalDirectory(input[1]),
          startCommit: fixture.main,
        },
      });
      expect(input[3]).toBe(booking?.creation?.startCommit);
      expect(input[4]).toMatch(/^sukuna-cli-import-/);
      expect(input[4]).toBe(booking?.creation?.lockReason);
      reserved = booking;
      if (addBeforeExit) {
        (await add(...input))._unsafeUnwrap();
        expect((await fixture.git.list(project))._unsafeUnwrap()).toContainEqual(
          expect.objectContaining({ path: input[1], locked: booking!.creation!.lockReason }),
        );
      }
      throw new Error("runner exited");
    });
    const interrupted = await create().open("p", "codex", "source", {});
    expect(interrupted._unsafeUnwrapErr().code).toBe("internal");
    expect(codex.fork).not.toHaveBeenCalled();

    const opened = (await create().open("p", "codex", "source", {}))._unsafeUnwrap();
    expect(store.get(opened.conversationId)).toMatchObject({
      worktreeId: reserved!.id,
      cwd: reserved!.path,
    });
    expect(spy).toHaveBeenCalledTimes(addBeforeExit ? 1 : 2);
    expect(
      (await fixture.git.list(project))
        ._unsafeUnwrap()
        .map(({ path, locked }) => ({ path, locked })),
    ).toEqual([
      { path: project, locked: null },
      { path: reserved!.path, locked: null },
    ]);
  },
);

it.each([
  { target: "元の作業場所", explicit: false },
  { target: "選択した作業場所", explicit: true },
])(
  "$target が排他取得の直後に同じリポジトリの別 worktree を指すと、分岐せず選択に戻る",
  async ({ explicit }) => {
    const fixture = initializeGit();
    const linked = join(home, "linked");
    const replacement = join(home, "replacement");
    fixture.addWorktree(linked, "linked");
    fixture.addWorktree(replacement, "replacement");
    database.sqlite
      .prepare(
        "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('linked','p',?,'linked','user')",
      )
      .run(linked);
    const { create, codex, activity } = testImports(fixture.git, explicit ? historical : linked);
    const acquire = activity.acquire.bind(activity);
    vi.spyOn(activity, "acquire").mockImplementationOnce((ids) => {
      const lease = acquire(ids);
      renameSync(linked, join(home, "moved"));
      symlinkSync(replacement, linked);
      return lease;
    });
    const input = explicit
      ? { workspace: { kind: "worktree" as const, worktreeId: "linked" } }
      : {};
    const result = await create().open("p", "codex", "source", input);

    expect(result._unsafeUnwrapErr().details).toEqual({ reason: "workspace_required" });
    expect(codex.fork).not.toHaveBeenCalled();
    expect(database.sqlite.prepare("SELECT id FROM cli_session_imports").all()).toEqual([]);
  },
);

it("変更通知を失敗後の再開でも渡し、初めて成功した後に消す", async () => {
  const { create } = dependencies();
  const { conversationId } = (
    await create().open("p", "codex", "deleted", { workspace: { kind: "project" } })
  )._unsafeUnwrap();
  const agent = new ScriptedAgent({
    rules: [{ match: "^fails$", steps: [{ end: "error_during_execution" }] }],
    fallback: [{ end: "success" }],
  });
  const open = agent.open.bind(agent);
  vi.spyOn(agent, "open").mockImplementation((params) => {
    const session = open(params);
    return {
      ...session,
      output: {
        async *[Symbol.asyncIterator]() {
          for await (const event of session.output)
            yield event.kind === "turn_end" && agent.sent.at(-1)?.text === "/context"
              ? { ...event, localOnly: true }
              : event;
        },
      },
    };
  });
  let next = 0;
  const runtime = () =>
    new ConversationRuntime({
      store,
      agent,
      images: createImageFiles(home),
      clock: { now: () => 30, setTimeout: () => () => {} },
      id: () => `resumed-${++next}`,
      uuid: () => `uuid-${++next}`,
      log: () => {},
      notice: () => {},
    });
  const send = (runner: ConversationRuntime, text: string) =>
    runner.send(conversationId, { text, images: [], origin: "developer" });
  const first = runtime();
  try {
    expect((await send(first, "/context")).isOk()).toBe(true);
    await vi.waitFor(() => expect(store.get(conversationId)?.runState).toBe("idle"));
    expect(store.get(conversationId)?.previousImportCwd).toBe(historical);
    expect((await send(first, "fails")).isOk()).toBe(true);
    await vi.waitFor(() => expect(store.get(conversationId)?.runState).toBe("failed"));
    expect(store.get(conversationId)?.previousImportCwd).toBe(historical);
  } finally {
    await first.shutdown();
  }
  const restarted = runtime();
  try {
    expect((await send(restarted, "succeeds")).isOk()).toBe(true);
    await vi.waitFor(() => expect(store.get(conversationId)?.runState).toBe("idle"));
    expect(store.get(conversationId)?.previousImportCwd).toBeUndefined();
    expect((await send(restarted, "again")).isOk()).toBe(true);
    expect(agent.sent.map(({ text, additionalContext }) => [text, additionalContext])).toEqual([
      ["/context", expect.stringContaining(project)],
      ["fails", expect.stringContaining(project)],
      ["succeeds", expect.stringContaining(project)],
      ["again", undefined],
    ]);
  } finally {
    await restarted.shutdown();
  }
});
