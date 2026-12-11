import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { startRunnerApp } from "../../../../runner/app";
import { switchWorkspace } from "../../../../runner/modules/conversation/usecase/switch-workspace";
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
import { createWorkspaceAgent } from "../../workspace/adapter/worktree-conversation-test-support";
import { createWorktreeDependencies } from "../../workspace/adapter/worktree-dependencies";
import { createConversationDependencies } from "./dependencies";
import { createLifecycleDependencies } from "./lifecycle-dependencies";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const closedAt = Date.parse("2026-12-06T22:40:00Z");
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture() {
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
    git: () => fake.runnerPorts(),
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
      worktrees,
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
  const close = (id: string) =>
    request("POST", `/conversations/${id}/close`, { stopIfWorking: false });
  const conversationRow = (id: string) =>
    serverDb.sqlite
      .prepare("SELECT cwd, worktree_id, closed_at FROM conversations WHERE id=?")
      .get(id);
  const restoreRow = (id: string) =>
    serverDb.sqlite
      .prepare("SELECT cwd, worktree_id, removed_worktree_id FROM conversations WHERE id=?")
      .get(id) as { cwd: string; worktree_id: string | null; removed_worktree_id: string | null };
  const liveWorktrees = () =>
    serverDb.sqlite
      .prepare(
        "SELECT path, branch, origin, branch_created FROM worktrees WHERE removed_at IS NULL",
      )
      .all();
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
    close,
    conversationRow,
    restoreRow,
    liveWorktrees,
    runner,
    forward: (method: string, path: string, input?: unknown) => link.forward(method, path, input),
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

it("（US-076）未コミットの変更と未 push のコミットが無い worktree で動く会話を閉じると、worktree とアプリが作ったブランチが消え、会話の内容は残る", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "chat-20261206-2229" });
  const events = f.eventCount(chat.id);

  expect(await f.close(chat.id)).toEqual({
    status: 200,
    body: {
      closedAt,
      worktree: {
        name: "chat-20261206-2229",
        result: "removed",
        message: null,
        keptBranch: null,
      },
    },
  });

  expect(f.fake.worktreePaths(f.project)).not.toContain(chat.path);
  expect(f.fake.branches(f.project)).toEqual(["main"]);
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
    message: "未コミットの変更があるため消していません (src/a.ts)",
  },
  {
    label: "未 push のコミット",
    prepare: (fake: FakeGit, path: string) => fake.commit(path, "手元だけの変更", { "a.ts": "a" }),
    message: "未 push のコミットがあるため消していません",
  },
])(
  "（US-076）$label がある worktree で動く会話を閉じると、会話は閉じ、worktree は残り、残した理由が返る",
  async ({ prepare, message }) => {
    const f = await fixture();
    const chat = await f.start({ kind: "new_worktree", name: "kept" });
    prepare(f.fake, chat.path);

    expect(await f.close(chat.id)).toEqual({
      status: 200,
      body: { closedAt, worktree: { name: "kept", result: "blocked", message, keptBranch: null } },
    });

    expect(f.fake.worktreePaths(f.project)).toContain(chat.path);
    expect(f.conversationRow(chat.id)).toEqual({
      cwd: chat.path,
      worktree_id: chat.worktreeId,
      closed_at: closedAt,
    });
  },
);

it("worktree の中で別のブランチに切り替え、アプリが作ったブランチに未 push のコミットを残した会話を閉じると、worktree は消え、残したブランチと理由が応答に入る", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "kept-branch" });
  const head = f.fake.commit(chat.path, "未 push の作業", { "work.ts": "draft\n" });
  f.fake.checkout(chat.path, { branch: "other" });
  f.fake.reset(chat.path, "refs/heads/main");

  expect(await f.close(chat.id)).toEqual({
    status: 200,
    body: {
      closedAt,
      worktree: {
        name: "kept-branch",
        result: "removed",
        message: null,
        keptBranch: { name: "kept-branch", message: "未 push のコミットがあるため残しました" },
      },
    },
  });
  expect(f.fake.branchHead(f.project, "kept-branch")).toBe(head);
});

it("git でロックされた worktree で動く会話を閉じると、worktree を残し、ロックの理由を返す", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "locked" });
  f.fake.lock(chat.path, "作業中");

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
    body: {
      closedAt,
      worktree: { name: "retry", result: "removed", message: null, keptBranch: null },
    },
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

  expect(await f.close("chat")).toEqual({ status: 200, body: { closedAt, worktree: null } });
  expect(f.fake.worktreePaths(f.project)).toContain(path);
});

it("（US-076）閉じていないほかの会話が使う worktree は、会話を閉じても残る", async () => {
  const f = await fixture();
  const first = await f.start({ kind: "new_worktree", name: "shared" });
  await f.start({ kind: "worktree", worktreeId: first.worktreeId });

  expect(await f.close(first.id)).toEqual({
    status: 200,
    body: {
      closedAt,
      worktree: { name: "shared", result: "shared", message: null, keptBranch: null },
    },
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

  expect(await f.close(chat.id)).toMatchObject({ body: { worktree: { result: "removed" } } });
});

it.each([
  {
    label: "プロジェクトのディレクトリで動く開いた会話があっても、worktree を消す",
    thread: false,
    result: "removed",
  },
  {
    label: "開いた会話のスレッドが閉じる会話の worktree で動いていれば、worktree を残す",
    thread: true,
    result: "shared",
  },
])("同じプロジェクトに$label", async ({ thread, result }) => {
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

  expect(await f.close(chat.id)).toMatchObject({ body: { worktree: { result } } });
  expect(f.fake.worktreePaths(f.project).includes(chat.path)).toBe(thread);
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

  expect(await f.close(chat.id)).toEqual({
    status: 200,
    body: {
      closedAt,
      worktree: {
        name: "background",
        result: "blocked",
        message: "裏の作業が動いているため消していません",
        keptBranch: null,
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
    expect(await f.close(chat.id)).toEqual({
      status: 200,
      body: {
        closedAt,
        worktree: { name: "busy", result: "unknown", message: null, keptBranch: null },
      },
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
  expect(f.fake.branches(f.project)).toEqual(["main"]);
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

it("（US-048）worktree を消した会話に続きを送ると、同じ場所に既定ブランチの最新から worktree が作り直され、その中で会話が再開する", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "resumed" });
  expect(await f.close(chat.id)).toMatchObject({ body: { worktree: { result: "removed" } } });
  const latest = f.fake.commit(f.project, "閉じたあとに既定ブランチへ入った変更");

  await f.send(chat.id, "続きをお願いします");

  const row = f.restoreRow(chat.id);
  expect({
    head: f.fake.head(chat.path),
    branch: f.fake.currentBranch(chat.path),
    opened: f.sdk.opened.at(-1),
    row,
    closed: (f.conversationRow(chat.id) as { closed_at: number | null }).closed_at,
    worktrees: f.liveWorktrees(),
  }).toEqual({
    head: latest,
    branch: "resumed",
    opened: expect.objectContaining({ cwd: chat.path, resume: true }),
    row: { cwd: chat.path, worktree_id: expect.any(String), removed_worktree_id: null },
    closed: null,
    worktrees: [{ path: chat.path, branch: "resumed", origin: "user", branch_created: 1 }],
  });
  expect(row.worktree_id).not.toBe(chat.worktreeId);
});

it.each([
  { label: "手元のブランチ", leave: (f: Fixture) => f.fake.branch(f.project, "resumed") },
  {
    label: "リモートのブランチ",
    leave: (f: Fixture) => f.fake.setRemoteRef(f.project, "resumed", f.fake.head(f.project)),
  },
])(
  "消した worktree と同じ名前の $label が残っていれば、-2 の付いたブランチで同じ場所に作り直す",
  async ({ leave }) => {
    const f = await fixture();
    const chat = await f.start({ kind: "new_worktree", name: "resumed" });
    await f.close(chat.id);
    leave(f);

    await f.send(chat.id, "続きをお願いします");

    expect({
      branch: f.fake.currentBranch(chat.path),
      cwd: f.restoreRow(chat.id).cwd,
    }).toEqual({ branch: "resumed-2", cwd: chat.path });
  },
);

it("同じパスにほかのフォルダがあって作り直せなければ、プロジェクトのディレクトリで再開し、作り直しの印を残す", async () => {
  const f = await fixture();
  const chat = await f.start({ kind: "new_worktree", name: "occupied" });
  await f.close(chat.id);
  mkdirSync(chat.path, { recursive: true });
  writeFileSync(join(chat.path, "note.txt"), "開発者のファイル");

  await f.send(chat.id, "続きをお願いします");
  const thread = (
    await f.runner.runtime.fork(chat.id, { title: "スレッド", kind: "thread" })
  )._unsafeUnwrap().conversationId;

  expect({
    opened: f.sdk.opened.at(-1),
    row: f.restoreRow(chat.id),
    thread: f.restoreRow(thread),
    note: readFileSync(join(chat.path, "note.txt"), "utf8"),
  }).toEqual({
    opened: expect.objectContaining({ cwd: f.project, resume: true }),
    row: { cwd: f.project, worktree_id: null, removed_worktree_id: chat.worktreeId },
    thread: { cwd: f.project, worktree_id: null, removed_worktree_id: chat.worktreeId },
    note: "開発者のファイル",
  });
});

describe("結合 (作り直し)", () => {
  function addThread(f: Fixture, parent: string, removedWorktreeId: string) {
    f.serverDb.sqlite
      .prepare(
        "INSERT INTO conversations (id,project_id,kind,parent_conversation_id,title,cwd,removed_worktree_id) VALUES ('thread','p','thread',?,'スレッド',?,?)",
      )
      .run(parent, f.project, removedWorktreeId);
  }

  it("元の会話とスレッドに同じ印があり、続けて送ると、worktree が 1 つだけでき、両方がそこへ戻る", async () => {
    const f = await fixture();
    const chat = await f.start({ kind: "new_worktree", name: "shared-restore" });
    await f.close(chat.id);
    addThread(f, chat.id, chat.worktreeId);

    await f.send(chat.id, "元の会話の続き");
    await f.send("thread", "スレッドの続き");

    const restored = f.restoreRow(chat.id).worktree_id;
    expect({
      worktrees: f.liveWorktrees(),
      chat: f.restoreRow(chat.id),
      thread: f.restoreRow("thread"),
    }).toEqual({
      worktrees: [{ path: chat.path, branch: "shared-restore", origin: "user", branch_created: 1 }],
      chat: { cwd: chat.path, worktree_id: restored, removed_worktree_id: null },
      thread: { cwd: chat.path, worktree_id: restored, removed_worktree_id: null },
    });
  });

  it("同じパスに記録だけがあり、フォルダも Git の登録も無ければ、古い記録を消した扱いにして作り直す", async () => {
    const f = await fixture();
    const chat = await f.start({ kind: "new_worktree", name: "stale-record" });
    await f.close(chat.id);
    f.serverDb.sqlite
      .prepare(
        "INSERT INTO worktrees (id,project_id,path,branch,branch_created,origin) VALUES ('stale','p',?,'stale-record',1,'user')",
      )
      .run(chat.path);

    await f.send(chat.id, "続きをお願いします");

    expect({
      stale: f.removedAt("stale"),
      worktrees: f.liveWorktrees(),
      cwd: f.restoreRow(chat.id).cwd,
    }).toEqual({
      stale: { removed_at: expect.any(Number) },
      worktrees: [{ path: chat.path, branch: "stale-record", origin: "user", branch_created: 1 }],
      cwd: chat.path,
    });
  });

  it("作業場所を切り替えると、元の会話とスレッドの印が消え、次に送っても作り直さない", async () => {
    const f = await fixture();
    const chat = await f.start({ kind: "new_worktree", name: "switched-away" });
    await f.close(chat.id);
    addThread(f, chat.id, chat.worktreeId);

    const switched = await switchWorkspace(
      f.runner.runtime,
      chat.id,
      { cwd: f.project, worktreeId: null },
      () => false,
    );
    await f.send(chat.id, "続きをお願いします");

    expect({
      switched: switched.isOk(),
      chat: f.restoreRow(chat.id),
      thread: f.restoreRow("thread"),
      worktrees: f.liveWorktrees(),
    }).toEqual({
      switched: true,
      chat: { cwd: f.project, worktree_id: null, removed_worktree_id: null },
      thread: { cwd: f.project, worktree_id: null, removed_worktree_id: null },
      worktrees: [],
    });
  });

  it("印のある会話からストックの質問を送ると、元の会話の worktree が作り直され、スレッドが始まる", async () => {
    const f = await fixture();
    const chat = await f.start({ kind: "new_worktree", name: "stocked" });
    await f.close(chat.id);
    f.serverDb.sqlite
      .prepare(
        "INSERT INTO stock_items (id,conversation_id,kind,text,quote,state) VALUES ('q',?,'question','この関数は何をしますか',?,'stocked')",
      )
      .run(chat.id, JSON.stringify({ kind: "terminal", mode: "line", text: "予約時間" }));

    const response = await f.forward("POST", `/conversations/${chat.id}/stock/send`, {
      kinds: "questions",
      stockIds: ["q"],
    });
    const body = (await response.json()) as { questions: { ok: boolean; threadId?: string }[] };

    const restored = f.restoreRow(chat.id).worktree_id;
    expect({
      status: response.status,
      started: body.questions.map(({ ok }) => ok),
      chat: f.restoreRow(chat.id),
      thread: f.restoreRow(body.questions[0]!.threadId!),
    }).toEqual({
      status: 200,
      started: [true],
      chat: { cwd: chat.path, worktree_id: restored, removed_worktree_id: null },
      thread: { cwd: chat.path, worktree_id: restored, removed_worktree_id: null },
    });
  });

  it("同じパスにほかのフォルダがあって作り直せなければ、ストックの質問で始めたスレッドに元の会話の印を写す", async () => {
    const f = await fixture();
    const chat = await f.start({ kind: "new_worktree", name: "occupied-stock" });
    await f.close(chat.id);
    mkdirSync(chat.path, { recursive: true });
    writeFileSync(join(chat.path, "note.txt"), "開発者のファイル");
    f.serverDb.sqlite
      .prepare(
        "INSERT INTO stock_items (id,conversation_id,kind,text,quote,state) VALUES ('q',?,'question','この関数は何をしますか',?,'stocked')",
      )
      .run(chat.id, JSON.stringify({ kind: "terminal", mode: "line", text: "予約時間" }));

    const response = await f.forward("POST", `/conversations/${chat.id}/stock/send`, {
      kinds: "questions",
      stockIds: ["q"],
    });
    const body = (await response.json()) as { questions: { ok: boolean; threadId?: string }[] };

    expect({
      status: response.status,
      started: body.questions.map(({ ok }) => ok),
      thread: f.restoreRow(body.questions[0]!.threadId!),
    }).toEqual({
      status: 200,
      started: [true],
      thread: { cwd: f.project, worktree_id: null, removed_worktree_id: chat.worktreeId },
    });
  });

  it("印のある会話へ、プロジェクトのディレクトリにだけあるファイルを引用した指示を送ると、作り直した worktree のファイルと比べて引用に違うと付ける", async () => {
    const f = await fixture();
    const chat = await f.start({ kind: "new_worktree", name: "quoted" });
    await f.close(chat.id);
    writeFileSync(join(f.project, "a.txt"), "X\n");
    f.serverDb.sqlite
      .prepare(
        "INSERT INTO stock_items (id,conversation_id,kind,text,quote,state) VALUES ('i',?,'instruction','直してください',?,'stocked')",
      )
      .run(
        chat.id,
        JSON.stringify({
          kind: "file",
          mode: "line",
          text: "X",
          path: "a.txt",
          start: { line: 1, col: 0 },
          end: { line: 1, col: 1 },
        }),
      );

    const response = await f.forward("POST", `/conversations/${chat.id}/stock/send`, {
      kinds: "instructions",
      stockIds: ["i"],
    });

    const restored = f.restoreRow(chat.id).worktree_id;
    expect({
      status: response.status,
      chat: f.restoreRow(chat.id),
      text: f.sdk.delivered.at(-1)?.text,
    }).toEqual({
      status: 200,
      chat: { cwd: chat.path, worktree_id: restored, removed_worktree_id: null },
      text: "ストックした指示が 1 件あります。順に対応してください。\n\n1. a.txt 1 行目 (引用した時点の内容。いまのファイルとは違います)\n> X\n直してください",
    });
  });

  it("印のある会話からスレッドを始めると、元の会話の worktree が作り直され、スレッドの作業ディレクトリがそのパスになる", async () => {
    const f = await fixture();
    const chat = await f.start({ kind: "new_worktree", name: "forked" });
    await f.close(chat.id);

    const thread = (
      await f.runner.runtime.fork(chat.id, { title: "スレッド", kind: "thread" })
    )._unsafeUnwrap().conversationId;

    const restored = f.restoreRow(chat.id).worktree_id;
    expect({ chat: f.restoreRow(chat.id), thread: f.restoreRow(thread) }).toEqual({
      chat: { cwd: chat.path, worktree_id: restored, removed_worktree_id: null },
      thread: { cwd: chat.path, worktree_id: restored, removed_worktree_id: null },
    });
  });
});

it("CLI の引き継ぎに使った worktree は、最後の別の会話を閉じて引き継いだ会話を削除しても残る", async () => {
  const f = await fixture();
  const imported = await f.start({ kind: "new_worktree", name: "imported" });
  const other = await f.start({ kind: "worktree", worktreeId: imported.worktreeId });
  f.serverDb.sqlite
    .prepare("UPDATE worktrees SET keep_after_conversation=1 WHERE id=?")
    .run(imported.worktreeId);
  f.serverDb.sqlite
    .prepare(
      "INSERT INTO cli_session_imports (id, project_id, provider, source_session_id, fork_session_id, conversation_id, state) VALUES ('import','p','codex','original','fork',?,'imported')",
    )
    .run(imported.id);

  expect(await f.close(imported.id)).toEqual({ status: 200, body: { closedAt, worktree: null } });
  expect(await f.close(other.id)).toEqual({ status: 200, body: { closedAt, worktree: null } });
  expect(await f.request("DELETE", `/conversations/${imported.id}`)).toEqual({
    status: 200,
    body: { deleted: [imported.id] },
  });

  expect(f.fake.worktreePaths(f.project)).toContain(imported.path);
  expect(f.removedAt(imported.worktreeId)).toEqual({ removed_at: null });
  expect(
    f.serverDb.sqlite
      .prepare(
        "SELECT state, conversation_id, fork_session_id FROM cli_session_imports WHERE id='import'",
      )
      .get(),
  ).toEqual({ state: "detached", conversation_id: null, fork_session_id: "fork" });
});
