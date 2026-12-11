import { realpathSync } from "node:fs";
import { join } from "node:path";
import { err } from "neverthrow";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import { createWorktreeActivity } from "../../../../shared/workspace/sqlite-worktree-activity";
import { FakeGit } from "../../../../test/fake-git";
import { SqliteConversationStore } from "./sqlite-conversation-store";
import { restoreWorktree, type RestoreWorktreeDependencies } from "../usecase/restore-worktree";

let home: string;
let database: OpenedDatabase;
let project: string;
let fake: FakeGit;
const path = () => join(project, ".claude/worktrees/chat-1");

beforeEach(() => {
  home = realpathSync(createTempHome());
  project = join(home, "project");
  fake = new FakeGit();
  fake.init(project);
  database = openMigratedDatabase(home);
  database.sqlite
    .prepare("INSERT INTO projects (id,name,path,default_branch) VALUES ('p','Project',?,'main')")
    .run(project);
  database.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,branch_created,origin,removed_at) VALUES ('removed','p',?,'chat-1',1,'user',1)",
    )
    .run(path());
  database.sqlite
    .prepare(
      "INSERT INTO conversations (id,project_id,kind,title,cwd,removed_worktree_id) VALUES ('c','p','chat','会話',?, 'removed')",
    )
    .run(project);
});
afterEach(() => {
  database.close();
  removeTempHome(home);
});

function dependencies(wait: RestoreWorktreeDependencies["wait"]): RestoreWorktreeDependencies {
  return {
    store: new SqliteConversationStore(database.sqlite, database.directories.state),
    git: fake.worktreePort(),
    activity: createWorktreeActivity(database.directories.state),
    now: () => 5,
    id: () => "restored",
    wait,
    fetchDeadline: () => new AbortController().signal,
    changed: () => {},
    log: () => {},
  };
}
const row = () =>
  database.sqlite
    .prepare("SELECT cwd, worktree_id, removed_worktree_id FROM conversations WHERE id='c'")
    .get();

it("消した worktree の排他が取れなければ 100 ms ごとに取り直し、取れたら作り直す", async () => {
  const held = createWorktreeActivity(database.directories.state).acquire(["removed"]);
  const waits: number[] = [];

  await restoreWorktree(
    "c",
    dependencies(async (milliseconds) => {
      waits.push(milliseconds);
      if (waits.length === 3) held._unsafeUnwrap().release();
    }),
  );

  expect({ waits, row: row() }).toEqual({
    waits: [100, 100, 100],
    row: { cwd: path(), worktree_id: "restored", removed_worktree_id: null },
  });
});

it("消した worktree の排他が 5 秒取れなければ作り直さず、プロジェクトのディレクトリのまま印を残す", async () => {
  const held = createWorktreeActivity(database.directories.state).acquire(["removed"]);
  let waits = 0;
  try {
    await restoreWorktree(
      "c",
      dependencies(async () => {
        waits += 1;
      }),
    );
  } finally {
    held._unsafeUnwrap().release();
  }

  expect({ waits, row: row(), worktrees: fake.worktreePaths(project) }).toEqual({
    waits: 50,
    row: { cwd: project, worktree_id: null, removed_worktree_id: "removed" },
    worktrees: [project],
  });
});

it("印のある会話がプロジェクトのディレクトリの外にいれば、作り直さずに印を消す", async () => {
  database.sqlite.prepare("UPDATE conversations SET cwd='/elsewhere' WHERE id='c'").run();

  await restoreWorktree(
    "c",
    dependencies(async () => {}),
  );

  expect({ row: row(), worktrees: fake.worktreePaths(project) }).toEqual({
    row: { cwd: "/elsewhere", worktree_id: null, removed_worktree_id: null },
    worktrees: [project],
  });
});

it.each([
  { label: "取得できれば、取得したリモートの既定ブランチ", fetched: true },
  { label: "取得できなければ、手元の既定ブランチ", fetched: false },
])("GitHub を使うプロジェクトで既定ブランチを$labelから作り直す", async ({ fetched }) => {
  database.sqlite.prepare("UPDATE projects SET uses_github=1 WHERE id='p'").run();
  fake.addRemote(project);
  const remote = fake.commitOnRemote(project, "main", "リモートだけにある変更");
  if (!fetched) fake.failNext("fetch", "fatal: unable to access");

  await restoreWorktree(
    "c",
    dependencies(async () => {}),
  );

  expect({ head: fake.head(path()), row: row() }).toEqual({
    head: fetched ? remote : fake.branchHead(project, "main"),
    row: { cwd: path(), worktree_id: "restored", removed_worktree_id: null },
  });
});

it("GitHub を使うプロジェクトで取得が打ち切りの時刻を過ぎれば、取得を待たずに手元の既定ブランチから作り直す", async () => {
  database.sqlite.prepare("UPDATE projects SET uses_github=1 WHERE id='p'").run();
  fake.addRemote(project);
  fake.commitOnRemote(project, "main", "リモートだけにある変更");
  const port = fake.worktreePort();
  const git: RestoreWorktreeDependencies["git"] = {
    ...port,
    fetch: (cwd, branch, signal) =>
      signal
        ? new Promise((resolve) => {
            const stop = () => resolve(err({ message: "fatal: 打ち切りました" }));
            if (signal.aborted) stop();
            else signal.addEventListener("abort", stop);
          })
        : port.fetch(cwd, branch),
  };

  await restoreWorktree("c", {
    ...dependencies(async () => {}),
    git,
    fetchDeadline: () => AbortSignal.abort(),
  });

  expect({ head: fake.head(path()), row: row() }).toEqual({
    head: fake.branchHead(project, "main"),
    row: { cwd: path(), worktree_id: "restored", removed_worktree_id: null },
  });
});

function returnSetup(restoredRemovedAt: number | null) {
  const insert = database.sqlite.prepare(
    "INSERT INTO conversations (id,project_id,kind,title,cwd,run_state,removed_worktree_id) VALUES (?,'p','chat','会話',?,?,?)",
  );
  insert.run("idle-same", project, "idle", "removed");
  insert.run("unmarked", project, "idle", null);
  insert.run("working-same", project, "working", "removed");
  database.sqlite.prepare("UPDATE conversations SET run_state='working' WHERE id='c'").run();
  database.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,branch_created,origin,removed_at) VALUES ('restored','p',?,'chat-1',1,'user',?)",
    )
    .run(path(), restoredRemovedAt);
  const returned = new SqliteConversationStore(
    database.sqlite,
    database.directories.state,
  ).returnRestoredConversations({
    worktreeId: "restored",
    path: path(),
    projectPath: project,
    removedWorktreeId: "removed",
    conversationId: "c",
  });
  const rows = database.sqlite
    .prepare("SELECT id, cwd, worktree_id, removed_worktree_id FROM conversations ORDER BY id")
    .all();
  return { returned, rows };
}

it("作り直した worktree へは、同じ印で止まっている会話と指示を届ける会話だけを戻し、印の無い会話と AI が動いている会話は変えない", () => {
  expect(returnSetup(null)).toEqual({
    returned: ["c", "idle-same"],
    rows: [
      { id: "c", cwd: path(), worktree_id: "restored", removed_worktree_id: null },
      { id: "idle-same", cwd: path(), worktree_id: "restored", removed_worktree_id: null },
      { id: "unmarked", cwd: project, worktree_id: null, removed_worktree_id: null },
      { id: "working-same", cwd: project, worktree_id: null, removed_worktree_id: "removed" },
    ],
  });
});

it("作り直した worktree の記録が消されていれば、どの会話も戻さない", () => {
  expect(returnSetup(9)).toEqual({
    returned: null,
    rows: [
      { id: "c", cwd: project, worktree_id: null, removed_worktree_id: "removed" },
      { id: "idle-same", cwd: project, worktree_id: null, removed_worktree_id: "removed" },
      { id: "unmarked", cwd: project, worktree_id: null, removed_worktree_id: null },
      { id: "working-same", cwd: project, worktree_id: null, removed_worktree_id: "removed" },
    ],
  });
});
