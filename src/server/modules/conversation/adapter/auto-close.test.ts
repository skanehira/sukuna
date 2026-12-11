import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it, vi } from "vite-plus/test";
import { startRunnerApp } from "../../../../runner/app";
import { ScriptedAgent } from "../../../../runner/modules/conversation/adapter/scripted-agent";
import { systemClock } from "../../../../runner/modules/conversation/adapter/system-clock";
import type { AgentPort } from "../../../../runner/modules/conversation/domain/agent-port";
import type { Clock } from "../../../../runner/modules/conversation/domain/clock";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import { eventSchema } from "../../../../shared/events";
import { inboxResponseSchema } from "../../../../shared/inbox/schema";
import { directoriesIn, testEnvironment } from "../../../../test/directories";
import { createApp } from "../../../app";
import {
  getConversationDependencies,
  getDatabase,
  getLifecycleDependencies,
  getRunnerLink,
  initializeRuntime,
} from "../../../runtime";
import { incomingWith } from "../../identity/test-support";
import { createInboxRepository } from "../../inbox/adapter/inbox-repository";
import { createRecapDependencies } from "../../recap/adapter/dependencies";
import type { DismissNotification } from "../../inbox/domain/push-port";
import { FakeGit } from "../../../../test/fake-git";
import { z } from "zod";

const issueTool = (title: string) => ({
  tool: "mcp__sukuna__issue_create",
  input: { title, body: "本文" },
});
const scripted = new ScriptedAgent({
  rules: [
    {
      match: "^issue を作って終える",
      steps: [issueTool("在庫の引き当て"), { text: "issue を作りました。" }, { end: "success" }],
    },
    {
      match: "^別の issue を作って終える",
      steps: [issueTool("出荷の連絡"), { text: "issue を作りました。" }, { end: "success" }],
    },
    {
      match: "^issue を作って尋ねる",
      steps: [
        issueTool("在庫の引き当て"),
        {
          tool: "mcp__sukuna__ask_developer",
          input: { questions: [{ text: "ほかに直すところはありますか？" }] },
        },
        { end: "success" },
      ],
    },
    {
      match: "^issue を作って文で尋ねる",
      steps: [
        issueTool("在庫の引き当て"),
        { text: "ほかに直すところはありますか？" },
        { end: "success" },
      ],
    },
    { match: "^調べ続けて", steps: [{ text: "調べています" }, { hold: true }] },
  ],
  fallback: [{ text: "対応しました。" }, { end: "success" }],
});
const released: string[] = [];
let answering: Promise<void> | null = null;
const agent: AgentPort = {
  fork: (...args) => scripted.fork(...args),
  complete: (params) => scripted.complete(params),
  commands: (params) => scripted.commands(params),
  models: (provider) => scripted.models(provider),
  open(params) {
    const session = scripted.open(params);
    return {
      ...session,
      send(input) {
        if (answering) void answering.then(() => session.send(input));
        else session.send(input);
      },
      close() {
        released.push(params.context.conversationId);
        session.close();
      },
    };
  },
};
let last = 0;
const clock: Clock = {
  now: () => (last = Math.max(systemClock.now(), last + 1)),
  setTimeout: (callback, milliseconds) => systemClock.setTimeout(callback, milliseconds),
};

const home = createTempHome();
const runnerDatabase = openMigratedDatabase(home);
const environment = testEnvironment(home);
const pushes: DismissNotification[] = [];
const git = new FakeGit();
let runner: Awaited<ReturnType<typeof startRunnerApp>>;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  runner = await startRunnerApp({
    database: runnerDatabase,
    environment,
    agent,
    clock,
    log: () => {},
  });
  const started = await initializeRuntime(
    { directories: directoriesIn(home) },
    {
      socket: environment.socket,
      log: () => {},
      notificationPush: async (message) => {
        if (message.type === "dismiss") pushes.push(message);
      },
      worktreeGit: git.worktreePort(),
    },
  );
  expect(started.isOk()).toBe(true);
  await vi.waitFor(async () =>
    expect((await getRunnerLink().forward("GET", "/health")).status).toBe(200),
  );
  app = createApp({
    build: "test",
    conversations: getConversationDependencies(),
    lifecycle: getLifecycleDependencies(),
    inbox: { repository: createInboxRepository(() => getDatabase().db), resetTime: String },
    recap: createRecapDependencies(
      () => getDatabase().db,
      () => {},
    ),
  });
});
afterAll(async () => {
  getRunnerLink().stop();
  await runner.shutdown();
  getDatabase().close();
  runnerDatabase.close();
  removeTempHome(home);
});

async function request(method: string, path: string, input?: unknown) {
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
  return (await response.json()) as unknown;
}
const conversationResponse = z.object({
  conversation: z.object({ closedAt: z.number().nullable() }),
});
const eventsResponse = z.object({
  events: z.array(
    z.intersection(eventSchema, z.object({ seq: z.number(), createdAt: z.number() })),
  ),
});
const closedAt = async (id: string) =>
  conversationResponse.parse(await request("GET", `/conversations/${id}`)).conversation.closedAt;
const events = async (id: string) =>
  eventsResponse.parse(await request("GET", `/conversations/${id}/events`)).events;
const inboxRow = async (id: string) =>
  inboxResponseSchema
    .parse(await request("GET", "/inbox"))
    .columns.flatMap(({ cards }) => cards)
    .find((row) => row.id === id);
async function turnEnded(id: string) {
  await expect
    .poll(async () => {
      const recorded = await events(id);
      const ended = recorded.findLastIndex(({ type }) => type === "turn_end");
      const sent = recorded.findLastIndex(({ type }) => type === "user_message");
      return ended > sent;
    })
    .toBe(true);
}
const lastRecord = async (id: string) => (await events(id)).at(-1);
async function send(id: string, text: string) {
  let answer = () => {};
  answering = new Promise((resolve) => {
    answer = resolve;
  });
  try {
    return await request("POST", `/conversations/${id}/messages`, {
      text,
      images: [],
      mode: "send",
      clientMessageId: ulid(),
    });
  } finally {
    answering = null;
    answer();
  }
}

function project() {
  const id = ulid();
  const path = join(home, id);
  mkdirSync(path);
  getDatabase()
    .sqlite.prepare(
      "INSERT INTO projects (id,name,path,default_branch,auto_stages) VALUES (?,?,?,'main','[]')",
    )
    .run(id, id, path);
  return {
    start: async (message: string) =>
      (
        await runner.runtime.start({
          projectId: id,
          cwd: path,
          kind: "chat",
          title: "会話",
          message,
        })
      )._unsafeUnwrap().conversationId,
  };
}

it("（US-084）会話で AI が issue を作り、その応答が質問なしで終わると、会話が閉じて一覧から外れ、会話の末尾に作った issue の番号と閉じたことが表示される", async () => {
  const id = await project().start("issue を作って終える");

  await expect.poll(() => closedAt(id)).not.toBeNull();

  const recorded = (await events(id)).at(-1);
  expect(recorded).toMatchObject({ type: "auto_closed", payload: { issues: [1] } });
  expect(await closedAt(id)).toBe(recorded?.createdAt);
  expect(await inboxRow(id)).toBeUndefined();
  await expect.poll(() => released).toContain(id);
});

it("（US-084）issue を作った応答で AI が質問を渡すツールで判断を求めると、会話は閉じずに判断待ちに残り、開発者が答えた後の応答が質問なしで終わると閉じる", async () => {
  const id = await project().start("issue を作って尋ねる");
  await turnEnded(id);
  expect(await inboxRow(id)).toMatchObject({ section: "decision", reason: "question" });
  expect(await closedAt(id)).toBeNull();

  await send(id, "ありません");

  await expect.poll(() => closedAt(id)).not.toBeNull();
  expect(await lastRecord(id)).toMatchObject({ type: "auto_closed", payload: { issues: [1] } });
});

it("（US-084）issue を作った後、AI が質問を渡すツールを使わずに発言の文章だけで問いを書いて応答を終えると、会話は閉じる", async () => {
  const id = await project().start("issue を作って文で尋ねる");

  await expect.poll(() => closedAt(id)).not.toBeNull();
  expect(await lastRecord(id)).toMatchObject({ type: "auto_closed", payload: { issues: [1] } });
});

it("（US-084）自動で閉じた会話に続きを送って再開すると、新しい issue を作るまでは、質問なしで応答が終わっても閉じない", async () => {
  const id = await project().start("issue を作って終える");
  await expect.poll(() => closedAt(id)).not.toBeNull();

  await send(id, "続きをお願いします");
  await turnEnded(id);
  expect(await inboxRow(id)).toMatchObject({ section: "instruction", reason: "turn_ended" });
  expect(await closedAt(id)).toBeNull();

  await send(id, "別の issue を作って終える");
  await expect.poll(() => closedAt(id)).not.toBeNull();
  expect(await lastRecord(id)).toMatchObject({ type: "auto_closed", payload: { issues: [2] } });
});

it("（US-084）閉じていないスレッドの AI が動いているときは、issue を作った応答が質問なしで終わっても、会話は閉じない", async () => {
  const id = await project().start("相談です");
  await turnEnded(id);
  const thread = (
    await runner.runtime.fork(id, { title: "調べもの", kind: "thread" })
  )._unsafeUnwrap().conversationId;
  (
    await runner.runtime.send(thread, { text: "調べ続けて", images: [], origin: "developer" })
  )._unsafeUnwrap();

  await send(id, "issue を作って終える");
  await turnEnded(id);
  expect(await closedAt(id)).toBeNull();
  expect(await lastRecord(id)).toMatchObject({ type: "turn_end" });

  (await runner.runtime.stop(thread))._unsafeUnwrap();
  const before = released.length;
  await send(id, "別の issue を作って終える");
  await expect.poll(() => closedAt(id)).not.toBeNull();
  expect(await lastRecord(id)).toMatchObject({ type: "auto_closed", payload: { issues: [2] } });
  await expect.poll(() => released.slice(before).sort()).toEqual([id, thread].sort());
});

it("（US-084）自動で閉じた会話に、新しい issue を作る続きを送ると、開き直したあとにもう一度閉じる", async () => {
  const id = await project().start("issue を作って終える");
  await expect.poll(() => closedAt(id)).not.toBeNull();
  const first = await closedAt(id);

  await send(id, "別の issue を作って終える");

  await expect.poll(async () => (await lastRecord(id))?.payload).toEqual({ issues: [2] });
  const second = await lastRecord(id);
  expect(await closedAt(id)).toBe(second?.createdAt);
  expect(second?.createdAt).toBeGreaterThan(first!);
});

it("自動で閉じると、閉じた時刻より前に出した会話とスレッドの通知を、取り下げの印の有無を問わずに端末から取り下げる", async () => {
  const id = await project().start("相談です");
  await turnEnded(id);
  const thread = (
    await runner.runtime.fork(id, { title: "調べもの", kind: "thread" })
  )._unsafeUnwrap().conversationId;
  const notify = getDatabase().sqlite.prepare(
    "INSERT INTO notifications (id,target_kind,target_id,reason,title,body,created_at,dismissed_at) VALUES (?,'conversation',?,'waiting','題名','本文',?,?)",
  );
  const mine = { open: ulid(), dismissed: ulid(), thread: ulid(), later: ulid() };
  notify.run(mine.open, id, 1, null);
  notify.run(mine.dismissed, id, 2, 3);
  notify.run(mine.thread, thread, 4, null);
  notify.run(mine.later, id, Number.MAX_SAFE_INTEGER, null);

  await send(id, "issue を作って終える");
  await expect.poll(() => closedAt(id)).not.toBeNull();

  const withdrawn = (tag: string) =>
    pushes.filter((push) => push.tag === tag).flatMap(({ ids }) => ids);
  await expect
    .poll(() => ({
      conversation: withdrawn(`conversation:${id}`)
        .filter((one) => [mine.open, mine.dismissed, mine.later].includes(one))
        .sort(),
      thread: withdrawn(`conversation:${thread}`),
    }))
    .toEqual({ conversation: [mine.open, mine.dismissed].sort(), thread: [mine.thread] });
});

it("（US-084）issue を作って自動で閉じた会話の worktree も、閉じたときと同じ条件で消える", async () => {
  const projectId = ulid();
  const projectPath = join(home, projectId);
  const worktreePath = join(projectPath, ".claude/worktrees/chat-20261206-2229");
  git.init(projectPath);
  git.addWorktree(projectPath, worktreePath, {
    branch: "chat-20261206-2229",
    start: "refs/heads/main",
  });
  const { sqlite } = getDatabase();
  sqlite
    .prepare(
      "INSERT INTO projects (id,name,path,default_branch,auto_stages) VALUES (?,?,?,'main','[]')",
    )
    .run(projectId, projectId, projectPath);
  const worktreeId = ulid();
  sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES (?,?,?,'chat-20261206-2229','user')",
    )
    .run(worktreeId, projectId, worktreePath);

  const id = (
    await runner.runtime.start({
      projectId,
      cwd: worktreePath,
      worktreeId,
      kind: "chat",
      title: "会話",
      message: "issue を作って終える",
    })
  )._unsafeUnwrap().conversationId;

  const workspace = sqlite.prepare(
    "SELECT cwd, worktree_id, closed_at IS NOT NULL AS closed FROM conversations WHERE id=?",
  );
  await expect
    .poll(() => ({ paths: git.worktreePaths(projectPath), conversation: workspace.get(id) }))
    .toEqual({
      paths: [projectPath],
      conversation: { cwd: projectPath, worktree_id: null, closed: 1 },
    });
  expect(git.branches(projectPath)).toEqual(["chat-20261206-2229", "main"]);
});
