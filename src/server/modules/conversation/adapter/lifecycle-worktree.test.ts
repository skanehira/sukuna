import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import { startRunnerApp } from "../../../../runner/app";
import type { PublicConversation } from "../../../../shared/conversation/api";
import { unavailableRunnerError } from "../../../../shared/ipc";
import { openDatabase } from "../../../../shared/db/open";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import { createWorktreeActivity } from "../../../../shared/workspace/sqlite-worktree-activity";
import { directoriesIn, testEnvironment } from "../../../../test/directories";
import { FakeGit } from "../../../../test/fake-git";
import { createApp } from "../../../app";
import { RunnerLink } from "../../../runner-link";
import { incomingWith } from "../../identity/test-support";
import { createWorkspaceDependencies } from "../../workspace/adapter/dependencies";
import type { TerminalSessionsPort } from "../../workspace/domain/terminal-ports";
import { createWorkspaceAgent } from "../../workspace/adapter/worktree-conversation-test-support";
import { createWorktreeDependencies } from "../../workspace/adapter/worktree-dependencies";
import { createConversationDependencies } from "./dependencies";
import { createLifecycleDependencies } from "./lifecycle-dependencies";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const closedAt = Date.parse("2026-12-06T22:40:00Z");

async function fixture(
  options: { deadline?: () => AbortSignal; terminals?: TerminalSessionsPort } = {},
) {
  const home = realpathSync(createTempHome());
  const project = join(home, "project");
  const fake = new FakeGit();
  fake.init(project, { message: "Initial" });
  const serverDb = openMigratedDatabase(home);
  const runnerDb = openDatabase(directoriesIn(home));
  serverDb.sqlite
    .prepare("INSERT INTO projects (id,name,path,default_branch) VALUES ('p','Project',?,'main')")
    .run(project);
  const environment = testEnvironment(home);
  const sdk = createWorkspaceAgent("scripted");
  const runner = await startRunnerApp({
    database: runnerDb,
    agent: sdk.agent,
    environment,
    log: () => {},
  });
  let connected = false;
  const link = new RunnerLink({
    socket: environment.socket,
    log: () => {},
    notice: () => {},
    connection: (value) => {
      connected = value;
    },
  });
  let linked = true;
  const disconnect = () => {
    if (!linked) return;
    linked = false;
    link.stop();
  };
  let beforeComplete: (() => void) | undefined;
  const worktrees = createWorktreeDependencies(() => serverDb, {
    git: fake.worktreePort(),
    inboxChanged: () => {},
    ...(options.terminals && { terminals: options.terminals }),
  });
  const app = createApp({
    build: "test",
    conversations: createConversationDependencies({
      sqlite: serverDb.sqlite,
      home,
      runner: link,
      id: () => "image",
      now: () => closedAt,
      changed: () => {},
      reopened: () => {},
    }),
    worktrees,
    lifecycle: createLifecycleDependencies({
      database: () => serverDb,
      home,
      now: () => closedAt,
      runner: {
        forward: async (method, path, input) => {
          if (path.endsWith("/release/complete")) beforeComplete?.();
          return link.forward(method, path, input);
        },
      },
      git: fake.closingPort(),
      workspace: createWorkspaceDependencies(() => serverDb.db),
      worktrees,
      ...(options.deadline && { worktreeDeadline: options.deadline }),
      gh: {
        run: async () => {
          throw new Error("gh は git の Port の偽物が受け持つ");
        },
      },
      log: () => {},
      withdraw: async () => {},
      changed: () => {},
    }),
  });
  cleanups.push(async () => {
    disconnect();
    await runner.shutdown();
    await sdk.dispose();
    runnerDb.close();
    serverDb.close();
    removeTempHome(home);
  });
  link.start();
  await expect.poll(() => connected).toBe(true);

  async function request<T = unknown>(method: string, path: string, input?: unknown) {
    const response = await app.request(
      `/api${path}`,
      {
        method,
        ...(input === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(input) }),
      },
      incomingWith("127.0.0.1", 1),
    );
    return { status: response.status, body: (await response.json()) as T };
  }
  async function send(id: string, text: string, state = "idle") {
    const response = await request("POST", `/conversations/${id}/messages`, {
      text,
      clientMessageId: text,
      images: [],
      mode: "send",
    });
    expect(response.status).toBe(202);
    await expect.poll(() => runner.runtime.store.get(id)?.runState).toBe(state);
  }
  async function start(
    workspace: { kind: "new_worktree"; name: string } | { kind: "worktree"; worktreeId: string },
  ) {
    const response = await request<{ conversation: PublicConversation }>("POST", "/conversations", {
      projectId: "p",
      workspace,
    });
    expect(response.status).toBe(201);
    const conversation = response.body.conversation;
    await send(conversation.id, `${conversation.id} の最初の指示`);
    return {
      id: conversation.id,
      path: conversation.cwd,
      worktreeId: conversation.worktree!.id,
    };
  }
  const summaryWorktree = async (id: string) =>
    (await request<{ worktree: unknown }>("GET", `/conversations/${id}/closing-summary`)).body
      .worktree;
  const close = (id: string) =>
    request("POST", `/conversations/${id}/close`, { stopIfWorking: false });
  const conversationRow = (id: string) =>
    serverDb.sqlite
      .prepare("SELECT cwd, worktree_id, closed_at FROM conversations WHERE id=?")
      .get(id);
  const removedAt = (worktreeId: string) =>
    serverDb.sqlite.prepare("SELECT removed_at FROM worktrees WHERE id=?").get(worktreeId);
  const eventCount = (id: string) =>
    serverDb.sqlite
      .prepare("SELECT COUNT(*) AS count FROM conversation_events WHERE conversation_id=?")
      .get(id);
  return {
    project,
    fake,
    serverDb,
    sdk,
    request,
    send,
    start,
    summaryWorktree,
    close,
    conversationRow,
    removedAt,
    eventCount,
    async disconnect() {
      disconnect();
      await expect.poll(() => connected).toBe(false);
    },
    beforeComplete(callback: () => void) {
      beforeComplete = callback;
    },
  };
}

it("（US-076）未コミットの変更と未 push のコミットが無い worktree で動く会話を閉じると、worktree が消え、ブランチと会話の内容は残る", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "chat-20261206-2229" });
  const events = f.eventCount(chat.id);

  expect(await f.summaryWorktree(chat.id)).toEqual({
    name: "chat-20261206-2229",
    branch: "chat-20261206-2229",
    plan: "remove",
    reason: null,
    count: 0,
    sample: [],
    terminals: 0,
  });
  expect(await f.close(chat.id)).toEqual({
    status: 200,
    body: {
      closedAt,
      worktree: { name: "chat-20261206-2229", result: "removed", message: null },
    },
  });

  expect(f.fake.worktreePaths(f.project)).not.toContain(chat.path);
  expect(f.fake.branches(f.project)).toContain("chat-20261206-2229");
  expect(f.removedAt(chat.worktreeId)).toEqual({ removed_at: expect.any(Number) });
  expect(f.conversationRow(chat.id)).toEqual({
    cwd: f.project,
    worktree_id: null,
    closed_at: closedAt,
  });
  expect(f.eventCount(chat.id)).toEqual(events);
});

it.each([
  {
    label: "未コミットの変更",
    prepare: (fake: FakeGit, path: string) => fake.edit(path, "src/a.ts"),
    plan: { reason: "uncommitted", count: 1, sample: ["src/a.ts"] },
    message: "未コミットの変更があるため消していません (src/a.ts)",
  },
  {
    label: "未 push のコミット",
    prepare: (fake: FakeGit, path: string) => fake.commit(path, "手元だけの変更", { "a.ts": "a" }),
    plan: { reason: "unpushed", count: 0, sample: [] },
    message: "未 push のコミットがあるため消していません",
  },
])(
  "（US-076）$label がある worktree で動く会話を閉じると、会話は閉じ、worktree は残り、残した理由が返る",
  async ({ prepare, plan, message }) => {
    const f = await fixture();
    const chat = await f.start({ kind: "new_worktree", name: "kept" });
    prepare(f.fake, chat.path);

    expect(await f.summaryWorktree(chat.id)).toEqual({
      name: "kept",
      branch: "kept",
      plan: "blocked",
      terminals: 0,
      ...plan,
    });
    expect(await f.close(chat.id)).toEqual({
      status: 200,
      body: { closedAt, worktree: { name: "kept", result: "blocked", message } },
    });

    expect(f.fake.worktreePaths(f.project)).toContain(chat.path);
    expect(f.conversationRow(chat.id)).toEqual({
      cwd: chat.path,
      worktree_id: chat.worktreeId,
      closed_at: closedAt,
    });
  },
);

it.each([
  {
    label: "変更が無い",
    prepare: () => {},
    plan: { plan: "remove", reason: null, count: 0, sample: [] },
  },
  {
    label: "未コミットの変更がある",
    prepare: (fake: FakeGit, path: string) => fake.edit(path, "src/a.ts"),
    plan: { plan: "blocked", reason: "uncommitted", count: 1, sample: ["src/a.ts"] },
  },
])(
  "HEAD がブランチから外れた worktree に $label とき、締めくくりの確認はブランチを null で返す",
  async ({ prepare, plan }) => {
    const f = await fixture();
    const chat = await f.start({ kind: "new_worktree", name: "detached" });
    f.fake.checkout(chat.path, { detach: f.fake.head(chat.path) });
    prepare(f.fake, chat.path);

    expect(await f.summaryWorktree(chat.id)).toEqual({
      name: "detached",
      branch: null,
      terminals: 0,
      ...plan,
    });
  },
);

it("worktree でターミナルが開いている会話の締めくくりの確認は、開いているターミナルを 1 と返す", async () => {
  const running = new Set<string>();
  const unused = () => {
    throw new Error("締めくくりの確認はターミナルを開かない");
  };
  const f = await fixture({
    terminals: {
      runningId: (path) => (running.has(path) ? "terminal" : null),
      open: unused,
      has: unused,
      endAt: unused,
      end: unused,
      running: unused,
    },
  });
  const chat = await f.start({ kind: "new_worktree", name: "with-terminal" });
  running.add(chat.path);

  expect(await f.summaryWorktree(chat.id)).toEqual({
    name: "with-terminal",
    branch: "with-terminal",
    plan: "remove",
    reason: null,
    count: 0,
    sample: [],
    terminals: 1,
  });
});

it("git でロックされた worktree で動く会話を閉じると、worktree を残し、ロックの理由を返す", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "locked" });
  f.fake.lock(chat.path, "作業中");

  expect(await f.summaryWorktree(chat.id)).toMatchObject({ plan: "blocked", reason: "locked" });
  expect(await f.close(chat.id)).toMatchObject({
    body: {
      worktree: {
        name: "locked",
        result: "blocked",
        message: "この worktree はロックされています: 作業中",
      },
    },
  });
});

it("閉じた会話をもう一度閉じると、worktree を確かめ直し、変更が無くなっていれば消す", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "retry" });
  f.fake.edit(chat.path, "a.ts");
  expect(await f.close(chat.id)).toMatchObject({ body: { worktree: { result: "blocked" } } });
  f.fake.restore(chat.path, "a.ts");

  expect(await f.close(chat.id)).toEqual({
    status: 200,
    body: { closedAt, worktree: { name: "retry", result: "removed", message: null } },
  });
  expect(f.fake.worktreePaths(f.project)).not.toContain(chat.path);
});

it("自動フローの worktree で動く会話を閉じても、その worktree には触れない", async () => {
  const f = await fixture();
  const path = join(f.project, ".claude/worktrees/issue-42");
  f.fake.addWorktree(f.project, path, { branch: "sukuna/issue-42", start: "refs/heads/main" });
  f.serverDb.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('flow','p',?,'sukuna/issue-42','flow')",
    )
    .run(path);
  f.serverDb.sqlite
    .prepare(
      "INSERT INTO conversations (id,project_id,kind,title,cwd,worktree_id,run_state) VALUES ('chat','p','chat','会話',?,'flow','idle')",
    )
    .run(path);

  expect(await f.summaryWorktree("chat")).toBeNull();
  expect(await f.close("chat")).toEqual({ status: 200, body: { closedAt, worktree: null } });
  expect(f.fake.worktreePaths(f.project)).toContain(path);
});

it("締めくくりの確認で worktree を確かめ終える前に締め切りが来たら、閉じるときに確かめると返す", async () => {
  const controller = new AbortController();
  const f = await fixture({ deadline: () => controller.signal });
  const chat = await f.start({ kind: "new_worktree", name: "slow" });
  let resume = () => {};
  f.fake.before("status", async () => {
    controller.abort();
    await new Promise<void>((resolve) => {
      resume = resolve;
    });
  });

  expect(await f.summaryWorktree(chat.id)).toMatchObject({ name: "slow", plan: "unknown" });
  resume();
});

it("（US-076）閉じていないほかの会話が使う worktree は、会話を閉じても残る", async () => {
  const f = await fixture();
  const first = await f.start({ kind: "new_worktree", name: "shared" });
  await f.start({ kind: "worktree", worktreeId: first.worktreeId });

  expect(await f.summaryWorktree(first.id)).toMatchObject({ plan: "shared", reason: null });
  expect(await f.close(first.id)).toEqual({
    status: 200,
    body: { closedAt, worktree: { name: "shared", result: "shared", message: null } },
  });

  expect(f.fake.worktreePaths(f.project)).toContain(first.path);
});

it("閉じる会話のスレッドと、閉じたほかの会話のスレッドは、worktree を使う会話に数えない", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "with-thread" });
  const insert = f.serverDb.sqlite.prepare(
    "INSERT INTO conversations (id,project_id,kind,parent_conversation_id,title,cwd,worktree_id,run_state,closed_at) VALUES (?,'p',?,?,?,?,?,'idle',?)",
  );
  insert.run("thread", "thread", chat.id, "スレッド", chat.path, chat.worktreeId, null);
  insert.run("closed-chat", "chat", null, "閉じた会話", chat.path, chat.worktreeId, 1);
  insert.run(
    "closed-thread",
    "thread",
    "closed-chat",
    "閉じた会話のスレッド",
    chat.path,
    chat.worktreeId,
    null,
  );

  expect(await f.summaryWorktree(chat.id)).toMatchObject({ plan: "remove" });
  expect(await f.close(chat.id)).toMatchObject({ body: { worktree: { result: "removed" } } });
});

it.each([
  {
    label: "プロジェクトのディレクトリで動く開いた会話があっても、worktree を消す",
    thread: false,
    plan: "remove",
    result: "removed",
  },
  {
    label: "開いた会話のスレッドが閉じる会話の worktree で動いていれば、worktree を残す",
    thread: true,
    plan: "shared",
    result: "shared",
  },
])("同じプロジェクトに$label", async ({ thread, plan, result }) => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "neighbor" });
  const insert = f.serverDb.sqlite.prepare(
    "INSERT INTO conversations (id,project_id,kind,parent_conversation_id,title,cwd,worktree_id,run_state) VALUES (?,'p',?,?,?,?,?,'idle')",
  );
  insert.run("other", "chat", null, "ほかの会話", f.project, null);
  if (thread)
    insert.run(
      "other-thread",
      "thread",
      "other",
      "ほかの会話のスレッド",
      chat.path,
      chat.worktreeId,
    );

  expect(await f.summaryWorktree(chat.id)).toMatchObject({ plan });
  expect(await f.close(chat.id)).toMatchObject({ body: { worktree: { result } } });
  expect(f.fake.worktreePaths(f.project).includes(chat.path)).toBe(thread);
});

it("AI が作業中の会話の締めくくりでは、閉じるときに止めるその会話の AI を、worktree を消すかの判定に数えない", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "working" });
  await f.send(chat.id, "first-hold", "working");

  expect(await f.summaryWorktree(chat.id)).toMatchObject({ plan: "remove" });
});

it("生きている裏のタスクを残して閉じた会話の worktree は残し、その理由を返す", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "background" });
  f.serverDb.sqlite
    .prepare("UPDATE conversations SET background_tasks=1, background_wait=? WHERE id=?")
    .run(
      JSON.stringify({
        tasks: [{ kind: "command", alive: true, started_at: 1, last_activity_at: null }],
      }),
      chat.id,
    );

  expect(await f.summaryWorktree(chat.id)).toMatchObject({
    plan: "blocked",
    reason: "background",
  });
  expect(await f.close(chat.id)).toEqual({
    status: 200,
    body: {
      closedAt,
      worktree: {
        name: "background",
        result: "blocked",
        message: "裏の作業が動いているため消していません",
      },
    },
  });
  expect(f.fake.worktreePaths(f.project)).toContain(chat.path);
});

it("worktree の排他を取れないときは、閉じても worktree を残し、確かめられなかったことを返す", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "busy" });
  const lease = createWorktreeActivity(f.serverDb.directories.state)
    .acquire([chat.worktreeId])
    ._unsafeUnwrap();
  try {
    expect(await f.summaryWorktree(chat.id)).toMatchObject({ plan: "unknown" });
    expect(await f.close(chat.id)).toEqual({
      status: 200,
      body: { closedAt, worktree: { name: "busy", result: "unknown", message: null } },
    });
  } finally {
    lease.release();
  }
  expect(f.fake.worktreePaths(f.project)).toContain(chat.path);
});

it("確かめる前に開き直された会話は、worktree を残して null を返す", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "reopened" });
  f.beforeComplete(() => {
    f.serverDb.sqlite.prepare("UPDATE conversations SET closed_at=NULL WHERE id=?").run(chat.id);
  });

  expect(await f.close(chat.id)).toEqual({ status: 200, body: { closedAt, worktree: null } });
  expect(f.fake.worktreePaths(f.project)).toContain(chat.path);
});

it("（US-048）会話を削除すると、その会話の worktree も、閉じたときと同じ条件で消える", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "deleted" });

  expect(await f.request("DELETE", `/conversations/${chat.id}`)).toEqual({
    status: 200,
    body: { deleted: [chat.id] },
  });

  expect(f.fake.worktreePaths(f.project)).not.toContain(chat.path);
  expect(f.fake.branches(f.project)).toContain("deleted");
  expect(f.removedAt(chat.worktreeId)).toEqual({ removed_at: expect.any(Number) });
});

it("ランナーにつながらず会話を削除できなかったときは、worktree を消さない", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "undeleted" });
  await f.disconnect();

  expect(await f.request("DELETE", `/conversations/${chat.id}`)).toEqual({
    status: 503,
    body: { error: unavailableRunnerError },
  });

  expect(f.fake.worktreePaths(f.project)).toContain(chat.path);
  expect(f.conversationRow(chat.id)).toEqual({
    cwd: chat.path,
    worktree_id: chat.worktreeId,
    closed_at: null,
  });
});

it("生きている裏のタスクを残して削除した会話の worktree は残す", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "deleted-background" });
  f.serverDb.sqlite
    .prepare("UPDATE conversations SET background_tasks=1, background_wait=? WHERE id=?")
    .run(
      JSON.stringify({
        tasks: [{ kind: "command", alive: true, started_at: 1, last_activity_at: null }],
      }),
      chat.id,
    );

  expect(await f.request("DELETE", `/conversations/${chat.id}`)).toEqual({
    status: 200,
    body: { deleted: [chat.id] },
  });

  expect(f.fake.worktreePaths(f.project)).toContain(chat.path);
});

it("（US-048）worktree を消した会話に続きを送ると、プロジェクトのディレクトリで会話が再開する", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "resumed" });
  expect(await f.close(chat.id)).toMatchObject({ body: { worktree: { result: "removed" } } });

  await f.send(chat.id, "続きをお願いします");

  expect(f.sdk.opened.at(-1)).toMatchObject({ cwd: f.project, resume: true });
  expect(f.conversationRow(chat.id)).toEqual({
    cwd: f.project,
    worktree_id: null,
    closed_at: null,
  });
});
