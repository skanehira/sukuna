import { createWorktreeActivity } from "../../../shared/workspace/sqlite-worktree-activity";
import {
  physicalDirectory,
  physicalFile,
  worktreeGitDirectory,
  worktreeRegistration,
} from "../../../shared/workspace/git-registration";
import { restartInstruction } from "./domain/instructions";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { issueFixture } from "../../../server/modules/issue/test-support";
import { ScriptedAgent } from "../conversation/adapter/scripted-agent";
import { ScriptedGh } from "../../../shared/gh/scripted-gh";
import type { TerminalCleanupRequest } from "../../../shared/ipc";
import { beforeEach } from "vite-plus/test";
import { ulid } from "ulid";
import { randomUUID } from "node:crypto";
import { gitlink } from "../../../test/fake-git";
import { registeredCommands } from "../../../test/registered-commands";
import {
  issueEvents,
  conversations,
  issues,
  notifications,
  projects,
  settings,
  worktrees,
} from "../../../shared/db/schema";

const pr = "https://github.com/fixture/project/pull/42";
const commit = "b".repeat(40);
let closeTerminal = (_request: TerminalCleanupRequest) => Promise.resolve();
const f = issueFixture(
  { rules: [], fallback: [{ hold: true }] },
  {
    autoFlow: true,
    terminalCleanup: (request) => () => closeTerminal(request),
    ghScript: {
      responses: [
        {
          match: "^repo view ",
          stdout: JSON.stringify({
            nameWithOwner: "fixture/project",
            url: "https://github.com/fixture/project",
          }),
          exit_code: 0,
        },
      ],
      fallback: { exit_code: 1, stdout: "", stderr: "想定していない試験コマンド" },
    },
  },
);

beforeEach(() => {
  closeTerminal = () => Promise.resolve();
});

function prepareGit(usesGithub = false) {
  const path = join(f.home, "repo");
  mkdirSync(path);
  const cwd = realpathSync(path);
  f.git.init(cwd, { message: "base" });
  if (usesGithub) f.git.addRemote(cwd, join(realpathSync(f.home), "remote.git"));
  f.db.update(projects).set({ path: cwd, usesGithub }).where(eq(projects.id, "p")).run();
  return cwd;
}

function state(id: string) {
  return f.db.select().from(issues).where(eq(issues.id, id)).get()?.state;
}

async function notify(issueId: string) {
  const response = await f.link.forward("POST", "/flow/notify", { issue_id: issueId });
  expect(response.status).toBe(200);
}

it("実装待ちの issue を worktree で始め、続けて評価しても二重に始めない", async () => {
  const path = prepareGit();
  f.addIssue("ready", 42, { state: "ready" });
  await notify("ready");
  await notify("ready");
  await expect
    .poll(() => f.events("ready").filter((row) => row.type === "ai_started").length, {
      timeout: 350,
    })
    .toBe(1);
  const conversation = f.runner.runtime.store.list().find((row) => row.issueId === "ready");
  expect(state("ready")).toBe("implementing");
  expect(conversation).toMatchObject({
    kind: "impl",
    cwd: join(path, ".claude/worktrees/issue-42"),
  });
  expect(f.git.currentBranch(conversation!.cwd)).toBe("sukuna/issue-42");
  expect(f.events("ready").find((row) => row.type === "stage_changed")?.payload).toEqual({
    stage: "implement",
  });
});

function conversation(id = "ready") {
  return f.runner.runtime.store.list().find((row) => row.issueId === id && row.kind === "impl");
}

const tool = (name: string, input: Record<string, unknown>) => ({
  tool: `mcp__sukuna__${name}`,
  input,
});
const send = (id: string, text: string) =>
  f.link.forward("POST", `/conversations/${id}/messages`, {
    text,
    origin: "developer",
    images: [],
    interrupt: false,
    client_id: `impl-test-${text}`,
  });

async function report(id: string, name: string, input: Record<string, unknown>) {
  const c = conversation(id)!;
  const definition = f.runner.runtime.tools.all("impl").find((entry) => entry.name === name)!;
  return definition.handler(input, { conversationId: c.id, projectId: c.projectId, issueId: id });
}

async function ready(id = "ready", number = 42, confirmBeforeMerge = false) {
  f.addIssue(id, number, { state: "ready", confirmBeforeMerge });
  await notify(id);
  await expect
    .poll(() => f.events(id).some(({ type }) => type === "ai_started"), { timeout: 3000 })
    .toBe(true);
}

function scriptedPr(head: string, initial: "OPEN" | "MERGED" = "OPEN", onView?: () => void) {
  let viewState = initial;
  let fields = { base: "main", branch: "sukuna/issue-42", head, baseTip: head };
  const request = (next: "OPEN" | "MERGED", changes: Partial<typeof fields> = {}) => {
    viewState = next;
    fields = { ...fields, ...changes };
  };
  const runner = f.runner.gh;
  const fallback = runner.run.bind(runner);
  runner.run = (args, options) => {
    if (args[0] !== "pr" || args[1] !== "view") return fallback(args, options);
    onView?.();
    return new ScriptedGh({
      responses: [],
      fallback: {
        exit_code: 0,
        stderr: "",
        stdout: JSON.stringify({
          state: viewState,
          url: args[2],
          baseRefName: fields.base,
          baseRefOid: fields.baseTip,
          headRefName: fields.branch,
          headRefOid: fields.head,
          isCrossRepository: false,
          headRepository: { nameWithOwner: "fixture/project" },
          mergeCommit: viewState === "MERGED" ? { oid: commit } : null,
        }),
      },
    }).run(args, options);
  };
  return request;
}

const readyReport = (head: string, url: string | null = pr) => ({
  number: 42,
  head_sha: head,
  ...(url ? { pr_url: url } : {}),
  summary: "検証済み",
});
const finishReport = (sha: string, url: string | null = pr) => ({
  number: 42,
  merge_commit: sha,
  ...(url ? { pr_url: url } : {}),
  summary: "完了",
});

it("（US-013）issue が完了になると、自動フローが作った worktree とそのブランチが片付けられる (実際の報告と偽 PR を確認し、段階を記録する)", async () => {
  const path = prepareGit(true);
  const head = f.git.head(path);
  const view = scriptedPr(head);
  f.runner.runtime.options.agent = new ScriptedAgent({
    rules: [
      {
        match: "^#42",
        steps: [
          tool("report_stage", { number: 42, stage: "review" }),
          tool("report_stage", { number: 42, stage: "review" }),
          tool("report_stage", { number: 42, stage: "pr" }),
          tool("report_ready_for_merge", readyReport(head)),
          { end: "success" },
        ],
      },
      {
        match: "^確認した PR を完了",
        steps: [
          tool("report_stage", { number: 42, stage: "merge" }),
          tool("report_implementation_done", finishReport(commit)),
          { end: "success" },
        ],
      },
    ],
  });

  await ready();
  const c = conversation()!;
  const root = c.cwd;
  await expect.poll(() => f.runner.runtime.store.get(c.id)?.runState).toBe("idle");
  expect(
    f
      .events("ready")
      .filter(({ type }) => type === "stage_changed")
      .map(({ payload }) => payload),
  ).toEqual([{ stage: "implement" }, { stage: "review" }, { stage: "pr" }, { stage: "ci" }]);
  view("MERGED");
  expect((await send(c.id, "確認した PR を完了")).status).toBe(200);
  await expect
    .poll(() => f.events("ready").find(({ type }) => type === "worktree_removed")?.payload, {
      timeout: 2500,
    })
    .toEqual({ worktreeId: c.worktreeId, path: root });
  expect(state("ready")).toBe("done");
  expect(existsSync(root)).toBe(false);
  expect(f.git.branchHead(path, "sukuna/issue-42")).toBeNull();
  expect(f.runner.runtime.store.get(c.id)).toMatchObject({ cwd: path, worktreeId: null });
  expect(f.events("ready").find(({ type }) => type === "implementation_done")?.payload).toEqual({
    prUrl: pr,
    mergeCommit: commit,
    summary: "完了",
  });
  expect(
    f
      .events("ready")
      .filter(({ type }) => type === "stage_changed")
      .at(-1)?.payload,
  ).toEqual({ stage: "merge" });
});

it("実装の AI がレビューの周回ごとに件数を報告すると記録に残り、状態と工程は変わらない", async () => {
  prepareGit();
  const counts = { high: 2, medium: 1, decision: 0, preexisting: 3 };
  f.runner.runtime.options.agent = new ScriptedAgent({
    rules: [
      {
        match: "^#42",
        steps: [
          tool("report_stage", { number: 42, stage: "review" }),
          tool("report_review", { number: 42, round: 1, ...counts }),
          tool("report_review", { number: 42, round: 2, ...counts, high: 0 }),
          { hold: true },
        ],
      },
    ],
  });
  await ready();
  const c = conversation()!;
  await expect
    .poll(() =>
      f.runner.runtime.store
        .events(c.id)
        .filter((event) => event.type === "tool_result")
        .map((event) => event.payload.content),
    )
    .toEqual(["記録しました", "記録しました", "記録しました"]);
  expect(
    f
      .events("ready")
      .filter(({ type }) => type === "review_reported" || type === "stage_changed")
      .map(({ type, payload }) => ({ type, payload })),
  ).toEqual([
    { type: "stage_changed", payload: { stage: "implement" } },
    { type: "stage_changed", payload: { stage: "review" } },
    { type: "review_reported", payload: { round: 1, ...counts } },
    { type: "review_reported", payload: { round: 2, ...counts, high: 0 } },
  ]);
  expect(state("ready")).toBe("implementing");
});

it("実装枠を優先順に取り、1件の完了後に次の候補を始める", async () => {
  const path = prepareGit();
  const head = f.git.head(path);
  f.addIssue("ready", 42, { state: "ready", priority: "low" });
  f.addIssue("one", 1, { state: "ready", priority: "medium" });
  for (const number of [2, 3, 4, 5, 6]) {
    f.addIssue(String(number), number, {
      state: "ready",
      priority: number === 6 ? "high" : "medium",
    });
  }
  f.depend("6", "ready");
  await notify("ready");
  await expect
    .poll(() => f.agent.sent.map(({ text }) => /^#\d+/.exec(text)?.[0]), { timeout: 3000 })
    .toEqual(["#42", "#1", "#2", "#3", "#4"]);
  expect(state("5")).toBe("ready");
  expect(state("6")).toBe("ready");
  expect(
    (await report("ready", "report_implementation_done", finishReport(head, null))).isError,
  ).toBe(false);
  await expect
    .poll(() => f.agent.sent.map(({ text }) => /^#\d+/.exec(text)?.[0]), { timeout: 3000 })
    .toEqual(["#42", "#1", "#2", "#3", "#4", "#6"]);
  expect(state("5")).toBe("ready");
});

it.each([
  {
    reason: "人の判断が要る",
    timed: false,
    needsHuman: "secrets が足りません\nリポジトリの設定で足してください",
    expected: "型検査、配備: secrets が足りません",
  },
  {
    reason: "時間切れ",
    timed: true,
    needsHuman: null,
    expected: "CI が 60 分で終わりませんでした",
  },
])(
  "CI の失敗が「$reason」のとき、merge せずに停止中にし、失敗した検査と止まった理由を記録する",
  async ({ timed, needsHuman, expected }) => {
    prepareGit();
    const checks = [
      { name: "型検査", bucket: "fail" },
      { name: "配備", bucket: "cancel" },
      { name: "遅い検査", bucket: "pending" },
    ];
    f.runner.runtime.options.agent = new ScriptedAgent({
      rules: [
        {
          match: "^#42",
          steps: [
            tool("report_ci_failed", {
              number: 42,
              checks,
              timed_out: timed,
              ...(needsHuman ? { needs_human: needsHuman } : {}),
              summary: "検査失敗",
            }),
            { end: "success" },
          ],
        },
      ],
    });
    await ready();
    await expect.poll(() => state("ready")).toBe("stopped");
    expect(f.events("ready").at(-1)?.payload).toMatchObject({
      stopReason: "ci_failed",
      detail: expected,
    });
    expect(f.events("ready").find(({ type }) => type === "ci_failed")?.payload).toEqual({
      checks,
      timedOut: timed,
      needsHuman,
      fixRound: null,
      summary: "検査失敗",
    });
    expect(f.events("ready").some(({ type }) => type === "implementation_done")).toBe(false);
  },
);

it("人への質問に回答すると実装中へ戻り、同じ worktree で続く", async () => {
  prepareGit();
  f.runner.runtime.options.agent = new ScriptedAgent({
    rules: [
      {
        match: "^#42",
        steps: [
          tool("report_needs_human", {
            number: 42,
            questions: [{ text: "色を決めてください。" }],
            summary: "色",
          }),
          { end: "success" },
        ],
      },
    ],
    fallback: [{ hold: true }],
  });
  await ready();
  const c = conversation()!;
  await expect.poll(() => state("ready")).toBe("stopped");
  expect(f.events("ready").at(-1)?.payload).toMatchObject({
    stopReason: "question",
    detail: "色を決めてください。",
  });
  await expect.poll(() => f.runner.runtime.store.get(c.id)?.runState).toBe("idle");
  expect((await send(c.id, "青を使う")).status).toBe(200);
  await expect.poll(() => state("ready")).toBe("implementing");
  expect(conversation()).toMatchObject({ id: c.id, cwd: c.cwd, worktreeId: c.worktreeId });
  expect(f.events("ready").at(-1)?.payload).toEqual({ stage: "implement" });
});

it.each(["dirty", "ahead"] as const)("完了時、%s な実装 worktree を残す", async (kind) => {
  const path = prepareGit(true);
  const head = f.git.head(path);
  const view = scriptedPr(head);
  await ready();
  const c = conversation()!;
  expect((await report("ready", "report_ready_for_merge", readyReport(head))).isError).toBe(false);
  view("MERGED");
  f.git.scriptPrHead(pr, "MERGED", head);
  const changes = join(c.cwd, "only-here.txt");
  if (kind === "ahead") f.git.commit(c.cwd, "local only", { "only-here.txt": "作業を保全" });
  else f.git.edit(c.cwd, "only-here.txt", "作業を保全");
  const result = await report("ready", "report_implementation_done", finishReport(commit));
  expect(result.isError, result.text).toBe(false);
  expect(state("ready")).toBe("done");
  expect(readFileSync(changes, "utf8")).toBe("作業を保全");
  expect(f.events("ready").at(-1)).toMatchObject({
    type: "worktree_kept",
    payload: {
      worktreeId: c.worktreeId,
      path: c.cwd,
      uncommittedFiles: kind === "dirty" ? 1 : 0,
      unpushedCommits: kind === "ahead" ? 1 : 0,
    },
  });
  expect(f.db.select().from(notifications).all()).toHaveLength(0);
});

it("GitHub を使わず、台本の Git 操作で既定ブランチへ fast-forward する", async () => {
  const path = prepareGit();
  const head = f.git.commitObject(f.git.head(path), "implementation", { "change.txt": "実装" });
  const reset = `git reset --hard ${head}`;
  const fastForward = `git -C ../../.. merge --ff-only ${head}`;
  const done = { stdout: "", stderr: "", exitCode: 0 };
  f.runner.runtime.options.agent = new ScriptedAgent(
    {
      rules: [
        {
          match: "^#42",
          steps: [
            { shell: reset },
            tool("report_ready_for_merge", readyReport(head, null)),
            { shell: fastForward },
            tool("report_implementation_done", finishReport(head, null)),
            { end: "success" },
          ],
        },
      ],
    },
    randomUUID,
    registeredCommands({
      [reset]: ({ cwd }) => {
        f.git.reset(cwd, head);
        return done;
      },
      [fastForward]: () => {
        f.git.merge(path, head);
        return done;
      },
    }),
  );
  await ready();
  await expect.poll(() => state("ready"), { timeout: 2500 }).toBe("done");
  expect(f.git.head(path)).toBe(head);
  expect(readFileSync(join(path, "change.txt"), "utf8")).toBe("実装");
  expect(
    f.events("ready").find(({ type }) => type === "implementation_done")?.payload,
  ).toMatchObject({
    prUrl: null,
    mergeCommit: head,
  });
});

it("GitHub の直接 merge は作業中の番の終わりまで待ってから記録する", async () => {
  const path = prepareGit(true);
  const head = f.git.head(path);
  const view = scriptedPr(head);
  await ready();
  const c = conversation()!;
  expect((await report("ready", "report_ready_for_merge", readyReport(head))).isError).toBe(false);
  view("MERGED");
  await notify("ready");
  expect(state("ready")).toBe("implementing");
  expect((await f.runner.runtime.stop(c.id)).isOk()).toBe(true);
  await expect.poll(() => state("ready"), { timeout: 2500 }).toBe("done");
  expect(f.events("ready").find(({ type }) => type === "implementation_done")?.payload).toEqual({
    prUrl: pr,
    mergeCommit: commit,
    summary: "GitHub で merge されました",
  });
});

it("子が完了すると親も閉じ、親を待っていた実装を始める", async () => {
  const path = prepareGit();
  const head = f.git.head(path);
  f.addIssue("parent", 41, { state: "ready" });
  f.addIssue("dependent", 43, { state: "ready" });
  f.depend("dependent", "parent");
  f.addIssue("ready", 42, { state: "ready", parentId: "parent" });
  await notify("ready");
  await expect.poll(() => state("ready")).toBe("implementing");
  await expect.poll(() => conversation()?.worktreeId).toBeTruthy();
  expect(state("parent")).toBe("ready");
  expect(state("dependent")).toBe("ready");
  expect(
    (await report("ready", "report_implementation_done", finishReport(head, null))).isError,
  ).toBe(false);
  await expect.poll(() => state("dependent")).toBe("implementing");
  expect(state("parent")).toBe("done");
  expect(f.events("parent").find(({ type }) => type === "state_changed")?.payload).toMatchObject({
    cause: "children_closed",
  });
});

it("指定した無視ファイルだけを worktree に複製する", async () => {
  const path = prepareGit();
  f.git.commit(path, "fixture", {
    ".gitignore": ".local/\n",
    ".worktreeinclude": "/.local/*\n!/.local/excluded\n/not-ignored\n/tracked\n",
    tracked: "追跡済み",
  });
  const local = join(path, ".local");
  mkdirSync(local);
  writeFileSync(join(local, "config"), "設定");
  f.git.edit(path, "tracked", "追跡ファイルの未保存変更");
  f.git.scriptIgnored(path, [".local/config"]);
  await ready();
  const cwd = conversation()!.cwd;
  expect(readFileSync(join(cwd, ".local/config"), "utf8")).toBe("設定");
  expect(readFileSync(join(cwd, "tracked"), "utf8")).toBe("追跡済み");
});

it("worktree 作成に2度失敗しても指示を配達せず、直すと最初の指示と一緒に送る", async () => {
  const path = prepareGit();
  const parent = join(path, ".claude/worktrees");
  mkdirSync(parent, { recursive: true });
  const block = join(parent, "issue-42");
  writeFileSync(block, "衝突");
  f.addIssue("ready", 42, { state: "ready" });
  await notify("ready");
  await expect.poll(() => state("ready"), { timeout: 2500 }).toBe("stopped");
  const c = conversation()!;
  expect(f.events("ready").at(-1)?.payload).toMatchObject({
    stopReason: "failed",
    cause: "worktree_failed",
    detail: expect.stringMatching(/^worktree を作れませんでした:/),
  });
  const blocked = await send(c.id, "追加の指示");
  expect(blocked.status).toBe(500);
  expect(await blocked.json()).toMatchObject({ error: { code: "worktree_failed" } });
  expect(state("ready")).toBe("stopped");
  expect(
    f.runner.runtime.store.events(c.id).filter(({ type }) => type === "user_message"),
  ).toHaveLength(0);
  unlinkSync(block);
  expect((await send(c.id, "修正して再開")).status).toBe(200);
  await expect.poll(() => state("ready")).toBe("implementing");
  expect(conversation()?.cwd).toBe(block);
  const messages = f.runner.runtime.store
    .events(c.id)
    .filter(({ type }) => type === "user_message");
  expect(messages).toHaveLength(1);
  expect(messages[0]?.payload).toMatchObject({
    origin: "developer",
    text: expect.stringMatching(/^#42[\s\S]*修正して再開$/),
  });
  expect(f.events("ready").at(-1)?.payload).toMatchObject({ reason: "worktree_retry" });
});

function seededImplementation(id: string, number: number, path: string) {
  const now = 1000000;
  f.addIssue(id, number, { state: "implementing" });
  f.db
    .insert(issueEvents)
    .values({
      issueId: id,
      seq: 1,
      type: "state_changed",
      createdAt: now,
      payload: {
        from: "ready",
        to: "implementing",
        stopReason: null,
        detail: null,
        cause: "impl_started",
      },
    })
    .run();
  const branch = `sukuna/issue-${number}`;
  const tree = {
    id: ulid(now),
    projectId: "p",
    issueId: id,
    branch,
    path: join(path, `.claude/worktrees/issue-${number}`),
    branchCreated: true,
    origin: "flow" as const,
    portSlot: 0,
  };
  f.git.addWorktree(path, tree.path, { branch, start: "main" });
  f.db.insert(worktrees).values(tree).run();
  const gitDir = worktreeGitDirectory(tree.path)!;
  const registration = worktreeRegistration(gitDir, tree.path)!.id;
  const directory = physicalDirectory(tree.path)!;
  f.db
    .insert(settings)
    .values({
      key: `implementation-worktree:${tree.id}`,
      value: { identity: { registration, directory }, cleanupPath: null },
    })
    .run();
  return tree;
}

it("再起動のとき未配達なら最初から同じ worktree を使い、作業中なら続きの指示を送る", async () => {
  const path = prepareGit();
  const existing = seededImplementation("ready", 42, path);
  await f.restart();
  await expect.poll(() => conversation()?.worktreeId, { timeout: 2500 }).toBe(existing.id);
  await expect.poll(() => conversation()?.runState).toBe("working");
  const c = conversation()!;
  expect(c.cwd).toBe(existing.path);
  await f.restart();
  await expect
    .poll(
      () =>
        f
          .events("ready")
          .some(({ payload }) => (payload as { reason?: string }).reason === "restart"),
      { timeout: 2500 },
    )
    .toBe(true);
  expect(conversation()?.worktreeId).toBe(existing.id);
  expect(conversation()?.id).toBe(c.id);
  expect(f.agent.sent.map(({ text }) => text)).toEqual([restartInstruction]);
  expect(f.db.select().from(worktrees).all()).toHaveLength(1);
});

it("片付け前に止まった完了 issue を起動後に片付ける", async () => {
  const path = prepareGit();
  const existing = seededImplementation("ready", 42, path);
  f.db.update(issues).set({ state: "done" }).where(eq(issues.id, "ready")).run();
  await f.restart();
  await expect
    .poll(() => f.events("ready").some(({ type }) => type === "worktree_removed"), {
      timeout: 2500,
    })
    .toBe(true);
  expect(existsSync(existing.path)).toBe(false);
  expect(
    f.db.select().from(worktrees).where(eq(worktrees.id, existing.id)).get()?.removedAt,
  ).not.toBeNull();
});

it("端末の終了確認が届くまで古い ID の作業場所を保持し、確認後に片付ける", async () => {
  const path = prepareGit();
  const head = f.git.head(path);
  let notified!: (value: TerminalCleanupRequest) => void;
  let confirm!: () => void;
  const request = new Promise<TerminalCleanupRequest>((resolve) => (notified = resolve));
  closeTerminal = (value) =>
    new Promise<void>((resolve) => {
      notified(value);
      confirm = resolve;
    });
  await ready();
  const c = conversation()!;
  const completion = report("ready", "report_implementation_done", finishReport(head, null));
  try {
    expect(await request).toMatchObject({ worktree_id: c.worktreeId, path: c.cwd });
    expect(state("ready")).toBe("done");
    expect(existsSync(c.cwd)).toBe(true);
    expect(f.events("ready").some(({ type }) => type === "worktree_removed")).toBe(false);
  } finally {
    confirm();
  }
  expect((await completion).isError).toBe(false);
  expect(existsSync(c.cwd)).toBe(false);
});

it("worktree の排他を別の処理が持つ間は完了した issue の worktree を残し、解放後に片付ける", async () => {
  const path = prepareGit();
  const held = seededImplementation("held", 41, path);
  seededImplementation("later", 42, path);
  for (const id of ["held", "later"])
    f.db.update(issues).set({ state: "done" }).where(eq(issues.id, id)).run();
  const removed = (id: string) => f.events(id).some(({ type }) => type === "worktree_removed");
  const lease = createWorktreeActivity(f.opened.directories.state)
    .acquire([held.id])
    ._unsafeUnwrap();
  try {
    await f.restart();
    await expect.poll(() => removed("later"), { timeout: 2500 }).toBe(true);
    expect(existsSync(held.path)).toBe(true);
    expect(removed("held")).toBe(false);
  } finally {
    lease.release();
  }
  await notify("held");
  await expect.poll(() => removed("held"), { timeout: 2500 }).toBe(true);
  expect(existsSync(held.path)).toBe(false);
});

it("画面サーバーがいなければ完了だけ記録し、接続が戻ったときに片付ける", async () => {
  const path = prepareGit();
  const head = f.git.head(path);
  await ready();
  const c = conversation()!;
  f.link.stop();
  await expect.poll(() => f.runner.changes.terminalCleanupAvailable).toBe(false);
  expect(
    (await report("ready", "report_implementation_done", finishReport(head, null))).isError,
  ).toBe(false);
  expect(state("ready")).toBe("done");
  expect(existsSync(c.cwd)).toBe(true);
  expect(f.events("ready").some(({ type }) => type === "worktree_kept")).toBe(false);
  f.link.start();
  await expect
    .poll(() => f.events("ready").some(({ type }) => type === "worktree_removed"), {
      timeout: 2500,
    })
    .toBe(true);
  expect(existsSync(c.cwd)).toBe(false);
});

it("先に完了させた PR の通知では、やり直す実装を完了にしない", async () => {
  const path = prepareGit(true);
  const head = f.git.head(path);
  scriptedPr(head, "MERGED");
  f.addIssue("ready", 42, { state: "ready", prUrl: pr });
  f.db
    .insert(issueEvents)
    .values({
      issueId: "ready",
      seq: 1,
      type: "implementation_done",
      createdAt: 900000,
      payload: { prUrl: pr, mergeCommit: commit, summary: "前の実装" },
    })
    .run();
  await notify("ready");
  await expect.poll(() => conversation()?.worktreeId, { timeout: 2000 }).toBeTruthy();
  const result = await report("ready", "report_implementation_done", finishReport(commit));
  expect(result.isError).toBe(true);
  expect(state("ready")).toBe("implementing");
  expect(f.events("ready").filter(({ type }) => type === "implementation_done")).toHaveLength(1);
});

it("実際に孫を再開すると、祖先まで戻してから祖父に依存する実装を評価する", async () => {
  prepareGit();
  f.addIssue("grandparent", 1, { state: "done", closedAt: 900000 });
  f.addIssue("parent", 2, { state: "done", parentId: "grandparent", closedAt: 900000 });
  f.addIssue("child", 3, { state: "done", parentId: "parent", closedAt: 900000 });
  f.addIssue("waiting", 4, { state: "ready" });
  f.depend("waiting", "grandparent");
  expect((await f.request("/api/issues/child/reopen", "POST")).status).toBe(200);
  await expect.poll(() => state("grandparent")).toBe("ready");
  expect(state("parent")).toBe("ready");
  expect(state("waiting")).toBe("ready");
  expect(conversation("waiting")).toBeUndefined();
  expect(f.events("grandparent").filter(({ type }) => type === "state_changed")).toHaveLength(1);
});

function replaceWorktree(project: string, path: string, protectedBranch: string, parked: string) {
  f.git.moveWorktree(path, parked);
  if (f.git.currentBranch(parked) === protectedBranch)
    f.git.checkout(parked, { detach: f.git.head(parked) });
  f.git.addWorktree(project, path, { branch: protectedBranch });
  writeFileSync(join(path, "developer-local.txt"), "この作業場所を所有する人の変更");
}

it("Git add 直後に作り直した worktree には初回の指示を渡さない", async () => {
  const project = prepareGit();
  const path = join(project, ".claude/worktrees/issue-42");
  const parked = join(project, "parked");
  let replaced = false;
  f.git.after("impl.createOwned", (_cwd: string, created: string) => {
    if (replaced || created !== path) return;
    replaced = true;
    replaceWorktree(project, path, "sukuna/issue-42", parked);
  });
  f.addIssue("ready", 42, { state: "ready" });
  await notify("ready");
  await expect.poll(() => state("ready"), { timeout: 2500 }).toBe("stopped");
  expect(conversation()?.worktreeId).toBeNull();
  expect(f.agent.sent).toHaveLength(0);
  expect(existsSync(join(path, "developer-local.txt"))).toBe(true);
});

it("以前の Git 登録でない同パス・同ブランチには再起動から配達しない", async () => {
  const project = prepareGit();
  const original = seededImplementation("ready", 42, project);
  replaceWorktree(project, original.path, original.branch, join(project, "parked"));
  await f.restart();
  await expect.poll(() => state("ready"), { timeout: 2500 }).toBe("stopped");
  expect(f.agent.sent).toHaveLength(0);
  expect(conversation()?.worktreeId).toBeNull();
  expect(existsSync(join(original.path, "developer-local.txt"))).toBe(true);
});

it("端末終了後の最後の Git 状況確認で登録が差し替わっても、新しい作業場所を消さない", async () => {
  const project = prepareGit();
  const head = f.git.head(project);
  await ready();
  const c = conversation()!;
  const parked = join(project, "parked");
  let acknowledged = false;
  closeTerminal = () => {
    acknowledged = true;
    return Promise.resolve();
  };
  let replaced = false;
  f.git.after("status", () => {
    if (!acknowledged || replaced) return;
    replaced = true;
    f.git.moveWorktree(c.cwd, parked);
    f.git.addWorktree(project, c.cwd, { branch: "developer/new", start: "main" });
    writeFileSync(join(c.cwd, "developer-local.txt"), "この作業場所を所有する人の変更");
  });
  expect(
    (await report("ready", "report_implementation_done", finishReport(head, null))).isError,
  ).toBe(false);
  expect(f.events("ready").at(-1)?.type).toBe("worktree_kept");
  expect(existsSync(parked)).toBe(true);
  expect(existsSync(join(c.cwd, "developer-local.txt"))).toBe(true);
  expect(f.git.currentBranch(c.cwd)).toBe("developer/new");
});

it("保留後に同じ場所を作り直すと再接続しても新しい worktree を残す", async () => {
  const project = prepareGit();
  const head = f.git.head(project);
  await ready();
  const c = conversation()!;
  f.link.stop();
  await expect.poll(() => f.runner.changes.terminalCleanupAvailable).toBe(false);
  expect(
    (await report("ready", "report_implementation_done", finishReport(head, null))).isError,
  ).toBe(false);
  replaceWorktree(project, c.cwd, "sukuna/issue-42", join(project, "parked"));
  f.link.start();
  await expect.poll(() => f.events("ready").at(-1)?.type, { timeout: 2500 }).toBe("worktree_kept");
  expect(existsSync(join(c.cwd, "developer-local.txt"))).toBe(true);
});

it("旧端末の終了応答を待つ間に再接続しても排他解放後に片付けを再試行する", async () => {
  const project = prepareGit();
  const head = f.git.head(project);
  let releaseOld: (() => void) | undefined;
  const requests: string[] = [];
  closeTerminal = (request) => {
    requests.push(request.request_id);
    return requests.length === 1
      ? new Promise<void>((resolve) => {
          releaseOld = resolve;
        })
      : Promise.resolve();
  };
  await ready();
  const c = conversation()!;
  const pending = report("ready", "report_implementation_done", finishReport(head, null));
  try {
    await expect.poll(() => requests.length).toBe(1);
    f.link.stop();
    await expect.poll(() => f.runner.changes.terminalCleanupAvailable).toBe(false);
    f.link.start();
    expect((await pending).isError).toBe(false);
    await expect
      .poll(() => f.events("ready").at(-1)?.type, { timeout: 2500 })
      .toBe("worktree_removed");
    expect(requests.length).toBe(2);
    expect(requests[0]).not.toBe(requests[1]);
    expect(existsSync(c.cwd)).toBe(false);
  } finally {
    releaseOld?.();
  }
});

it("用意した実装の base とブランチを照合し、前回の ready を今回に持ち越さない", async () => {
  const path = prepareGit(true);
  const head = f.git.head(path);
  const view = scriptedPr(head);
  const prior = "https://github.com/fixture/project/pull/99";
  f.addIssue("ready", 42, { state: "ready", prUrl: prior });
  for (const [seq, type, payload] of [
    [1, "ready_for_merge", { prUrl: prior, headSha: head }],
    [2, "implementation_done", { prUrl: prior, mergeCommit: commit }],
  ] as const) {
    f.db
      .insert(issueEvents)
      .values({
        issueId: "ready",
        seq,
        type,
        createdAt: 900000,
        payload,
      })
      .run();
  }
  await notify("ready");
  await expect.poll(() => conversation()?.worktreeId, { timeout: 2500 }).toBeTruthy();
  view("OPEN", { base: "release" });
  expect((await report("ready", "report_ready_for_merge", readyReport(head))).isError).toBe(true);
  view("MERGED", { base: "main", branch: "other" });
  expect((await report("ready", "report_implementation_done", finishReport(commit))).isError).toBe(
    true,
  );
  view("OPEN", { branch: "sukuna/issue-42" });
  expect((await report("ready", "report_ready_for_merge", readyReport(head))).isError).toBe(false);
  expect(f.events("ready").at(-2)?.payload).toMatchObject({
    prUrl: pr,
    worktreeId: conversation()?.worktreeId,
  });
});

it("許可済み rebase の扱いを別 PR に広げない", async () => {
  const path = prepareGit(true);
  const head = f.git.head(path);
  scriptedPr(head);
  f.runner.runtime.options.agent = new ScriptedAgent({
    rules: [
      {
        match: "^#42",
        steps: [tool("report_ready_for_merge", readyReport(head)), { end: "success" }],
      },
    ],
    fallback: [{ hold: true }],
  });
  await ready("ready", 42, true);
  const c = conversation()!;
  await expect.poll(() => f.runner.runtime.store.get(c.id)?.runState).toBe("idle");
  expect(state("ready")).toBe("stopped");
  expect(
    (await f.link.forward("POST", "/flow/issues/ready/pr/allow-merge", { head_sha: head })).status,
  ).toBe(200);
  const other = "https://github.com/fixture/project/pull/99";
  const announced = await report("ready", "report_ready_for_merge", {
    ...readyReport(head, other),
    rebased: true,
  });
  expect(announced.isError).toBe(false);
  expect(announced.text).toContain("merge 前の確認で止めました");
  expect(state("ready")).toBe("stopped");
});

it("確認を求める手元実装は既定ブランチに入っていても未許可の完了を受けない", async () => {
  const path = prepareGit();
  const head = f.git.head(path);
  await ready("ready", 42, true);
  const c = conversation()!;
  expect(
    (await report("ready", "report_implementation_done", finishReport(head, null))).isError,
  ).toBe(true);
  expect(state("ready")).toBe("implementing");
  expect(existsSync(c.cwd)).toBe(true);
});

it("同じ PR の確認済み rebase は許可を引き継ぎ、その head の完了だけを受ける", async () => {
  const path = prepareGit(true);
  const head = f.git.head(path);
  const view = scriptedPr(head);
  f.runner.runtime.options.agent = new ScriptedAgent({
    rules: [
      {
        match: "^#42",
        steps: [tool("report_ready_for_merge", readyReport(head)), { end: "success" }],
      },
    ],
    fallback: [{ hold: true }],
  });
  await ready("ready", 42, true);
  const c = conversation()!;
  await expect.poll(() => f.runner.runtime.store.get(c.id)?.runState).toBe("idle");
  expect(state("ready")).toBe("stopped");
  expect(
    (await f.link.forward("POST", "/flow/issues/ready/pr/allow-merge", { head_sha: head })).status,
  ).toBe(200);
  f.git.commit(c.cwd, "rebased head");
  const rebasedHead = f.git.head(c.cwd);
  view("OPEN", { head: rebasedHead });
  const reply = await report("ready", "report_ready_for_merge", {
    ...readyReport(rebasedHead),
    rebased: true,
  });
  expect(reply).toMatchObject({ isError: false, text: "CI を待って merge してください" });
  view("MERGED", { head });
  expect((await report("ready", "report_implementation_done", finishReport(commit))).isError).toBe(
    true,
  );
  expect(state("ready")).toBe("implementing");
  view("MERGED", { head: rebasedHead });
  expect((await report("ready", "report_implementation_done", finishReport(commit))).isError).toBe(
    false,
  );
  expect(state("ready")).toBe("done");
});

it("子の再開を処理する同じ評価で ready の祖父を仮に完了へ進めない", async () => {
  prepareGit();
  f.addIssue("grandparent", 1, { state: "ready" });
  f.addIssue("parent", 2, { state: "done", parentId: "grandparent", closedAt: 900000 });
  f.addIssue("child", 3, { state: "done", parentId: "parent", closedAt: 900000 });
  f.addIssue("waiting", 4, { state: "ready" });
  f.depend("waiting", "grandparent");
  expect((await f.request("/api/issues/child/reopen", "POST")).status).toBe(200);
  await expect.poll(() => state("parent")).toBe("ready");
  expect(state("grandparent")).toBe("ready");
  expect(f.events("grandparent")).toHaveLength(0);
  expect(state("waiting")).toBe("ready");
  expect(conversation("waiting")).toBeUndefined();
});

it.each(["amend", "rebase", "local"] as const)(
  "許可済みの差分は実際の GitHub base で確かめる (%s)",
  async (operation) => {
    const project = prepareGit(true);
    const lines = Array.from({ length: 20 }, (_, index) => `初期値 ${index}\n`);
    f.git.commit(project, "initial tracked lines", { "approved.txt": lines.join("") });
    f.git.push(project, "main");
    const main = f.git.head(project);
    const view = scriptedPr(main);
    await ready("ready", 42, true);
    const c = conversation()!;
    expect((await f.runner.runtime.stop(c.id)).isOk()).toBe(true);
    await expect.poll(() => f.runner.runtime.store.get(c.id)?.runState).toBe("stopped");
    const approvedLines = [...lines];
    approvedLines[1] = "確認する内容\n";
    f.git.commit(c.cwd, "approved", { "approved.txt": approvedLines.join("") });
    const approved = f.git.head(c.cwd);
    view("OPEN", { head: approved });
    expect((await report("ready", "report_ready_for_merge", readyReport(approved))).isError).toBe(
      false,
    );
    expect(
      (await f.link.forward("POST", "/flow/issues/ready/pr/allow-merge", { head_sha: approved }))
        .status,
    ).toBe(200);

    let baseTip = main;
    if (operation === "amend") {
      approvedLines[1] = "許可を取っていない変更\n";
      f.git.commit(c.cwd, "approved", { "approved.txt": approvedLines.join("") }, { amend: true });
    } else {
      if (operation === "local") {
        f.git.commit(project, "unrelated", { "unreviewed.txt": "origin にない変更" });
      } else {
        lines[18] = "同じファイルの無関係な上流変更\n";
        f.git.commit(project, "unrelated", { "approved.txt": lines.join("") });
      }
      if (operation === "rebase") {
        f.git.push(project, "main");
        baseTip = f.git.head(project);
      }
      f.git.rebase(c.cwd, "main");
    }

    const head = f.git.head(c.cwd);
    view("OPEN", { head, baseTip });
    const reply = await report("ready", "report_ready_for_merge", {
      ...readyReport(head),
      rebased: true,
    });
    expect(reply.isError).toBe(false);
    const readyEvent = f.events("ready").findLast(({ type }) => type === "ready_for_merge");
    if (operation === "rebase") {
      expect(state("ready")).toBe("implementing");
      expect(readyEvent?.payload).toHaveProperty("approvedReadySeq");
    } else {
      expect(state("ready")).toBe("stopped");
      expect(readyEvent?.payload).not.toHaveProperty("approvedReadySeq");
    }
  },
);

it("PR 確認中の head の変更を検出して古い ready を書かない", async () => {
  const project = prepareGit(true);
  const head = f.git.head(project);
  await ready();
  const c = conversation()!;
  scriptedPr(head, "OPEN", () => {
    f.git.commit(c.cwd, "new work during view");
  });
  expect((await report("ready", "report_ready_for_merge", readyReport(head))).isError).toBe(true);
  expect(f.events("ready").some(({ type }) => type === "ready_for_merge")).toBe(false);
  expect(f.git.head(c.cwd)).not.toBe(head);
});

it("手元の包含確認後の head の変更では古い完了を書かない", async () => {
  const project = prepareGit();
  const head = f.git.head(project);
  await ready();
  const c = conversation()!;
  let committed = false;
  f.git.after("impl.contains", (_cwd: string, _tip: string, commits: readonly string[]) => {
    if (committed || !commits.includes(head)) return;
    committed = true;
    f.git.commit(c.cwd, "new work during verification");
  });
  expect(
    (await report("ready", "report_implementation_done", finishReport(head, null))).isError,
  ).toBe(true);
  expect(state("ready")).toBe("implementing");
  expect(existsSync(c.cwd)).toBe(true);
  expect(f.git.head(c.cwd)).not.toBe(head);
});

it.each(["移動", "削除"] as const)(
  "片付けの%s直後に発生したランナー再起動で旧 cwd を処理する",
  async (boundary) => {
    const project = prepareGit();
    const head = f.git.head(project);
    await ready();
    const c = conversation()!;
    f.link.stop();
    await expect.poll(() => f.runner.changes.terminalCleanupAvailable).toBe(false);
    expect(
      (await report("ready", "report_implementation_done", finishReport(head, null))).isError,
    ).toBe(false);
    const gitDir = worktreeGitDirectory(c.cwd)!;
    const directory = physicalDirectory(c.cwd)!;
    const registration = worktreeRegistration(gitDir, c.cwd)!.id;
    const container = mkdtempSync(join(project, ".claude/worktrees/.sukuna-remove-"));
    const stage = join(container, "worktree");
    const headLock = join(gitDir, "HEAD.lock");
    writeFileSync(headLock, "");
    const otherLock = join(project, ".git/refs/heads/elsewhere.lock");
    writeFileSync(otherLock, "");
    const locks = [
      { path: headLock, key: physicalFile(headLock)! },
      { path: otherLock, key: physicalFile(otherLock)! },
    ];
    const detached = boundary === "削除";
    f.db
      .update(settings)
      .set({
        value: {
          identity: { directory, registration },
          cleanupPath: stage,
          cleanupDetached: detached,
          cleanupLocks: locks,
        },
      })
      .where(eq(settings.key, `implementation-worktree:${c.worktreeId}`))
      .run();
    renameSync(c.cwd, stage);
    if (detached) {
      const quarantined = join(container, "registration");
      renameSync(gitDir, quarantined);
      rmSync(stage, { recursive: true });
      rmSync(quarantined, { recursive: true });
    }
    f.db.update(conversations).set({ runState: "working" }).where(eq(conversations.id, c.id)).run();
    await f.restart();
    expect(existsSync(otherLock)).toBe(true);
    expect(existsSync(headLock)).toBe(false);
    if (detached) {
      expect(conversation()).toMatchObject({ cwd: project, worktreeId: null });
      expect(f.events("ready").filter(({ type }) => type === "worktree_removed")).toHaveLength(1);
    } else {
      expect(conversation()).toMatchObject({ cwd: c.cwd, worktreeId: c.worktreeId });
      expect(existsSync(c.cwd)).toBe(true);
    }
  },
);

it("中間の親の再開を排他で保存できない間は祖父とその依存側を待たせる", async () => {
  const project = prepareGit();
  f.addIssue("grandparent", 1, { state: "ready" });
  const parent = seededImplementation("parent", 2, project);
  f.db
    .update(issues)
    .set({ state: "done", parentId: "grandparent", closedAt: 900000 })
    .where(eq(issues.id, "parent"))
    .run();
  f.addIssue("child", 3, { state: "done", parentId: "parent", closedAt: 900000 });
  f.addIssue("waiting", 4, { state: "ready" });
  f.depend("waiting", "grandparent");
  f.addIssue("independent", 5, { state: "ready" });
  const held = createWorktreeActivity(f.opened.directories.state)
    .acquire([parent.id])
    ._unsafeUnwrap();
  try {
    expect((await f.request("/api/issues/child/reopen", "POST")).status).toBe(200);
    await expect.poll(() => conversation("independent")?.worktreeId).toBeTruthy();
    expect(state("parent")).toBe("done");
    expect(state("grandparent")).toBe("ready");
    expect(state("waiting")).toBe("ready");
    expect(f.events("grandparent")).toHaveLength(0);
    expect(conversation("waiting")).toBeUndefined();
  } finally {
    held.release();
  }
  await notify("child");
  await expect.poll(() => state("parent")).toBe("ready");
  expect(state("grandparent")).toBe("ready");
  expect(state("waiting")).toBe("ready");
});

it("既定ブランチが包含判定中だけ実装の head を指しても古い tip では完了しない", async () => {
  const project = prepareGit();
  const initial = f.git.head(project);
  await ready();
  const c = conversation()!;
  const head = f.git.commit(c.cwd, "only in worktree");
  let intervened = false;
  let restored = false;
  f.git.before("impl.contains", (_cwd: string, tip: string, commits: readonly string[]) => {
    if (intervened || !commits.includes(head)) return;
    expect(tip).toBe(initial);
    f.git.branch(project, "main", head);
    intervened = true;
  });
  f.git.after("impl.contains", (_cwd: string, _tip: string, commits: readonly string[]) => {
    if (!intervened || restored || !commits.includes(head)) return;
    restored = true;
    f.git.branch(project, "main", initial);
  });
  expect(
    (await report("ready", "report_implementation_done", finishReport(head, null))).isError,
  ).toBe(true);
  expect(intervened).toBe(true);
  expect(state("ready")).toBe("implementing");
  expect(f.git.head(project)).toBe(initial);
});

function initializeSubmodule(project: string, worktree: string, message: string) {
  const head = f.git.commit(worktree, message, {
    ".gitmodules":
      '[submodule "vendor/payload"]\n\tpath = vendor/payload\n\turl = ../payload\n\tignore = all\n',
    "vendor/payload": gitlink(f.git.head(project)),
  });
  f.git.merge(project, "sukuna/issue-42");
  return head;
}

it("git status に出ない初期化済みサブモジュールのファイルを片付けで保持する", async () => {
  const project = prepareGit();
  await ready();
  const c = conversation()!;
  const head = initializeSubmodule(project, c.cwd, "initialize submodule");
  writeFileSync(join(c.cwd, "vendor/payload/tracked.txt"), "base");
  const localNote = join(c.cwd, "vendor/payload/local-note.txt");
  writeFileSync(localNote, "開発者の作業");
  expect(f.git.uncommitted(c.cwd)).toEqual([]);
  expect(
    (await report("ready", "report_implementation_done", finishReport(head, null))).isError,
  ).toBe(false);
  expect(f.events("ready").at(-1)?.type).toBe("worktree_kept");
  expect(readFileSync(localNote, "utf8")).toBe("開発者の作業");
});

it.each([false, true])(
  "最初の公開ロックの前後で止まっても記録した個体だけを解除する (%s)",
  async (published) => {
    prepareGit();
    await ready();
    const c = conversation()!;
    const admin = worktreeGitDirectory(c.cwd)!;
    const directory = physicalDirectory(c.cwd)!;
    const registration = worktreeRegistration(admin, c.cwd)!.id;
    const stage = mkdtempSync(join(admin, ".sukuna-lock-"));
    const stagedPath = join(stage, "lock");
    const path = join(admin, "HEAD.lock");
    writeFileSync(stagedPath, "");
    if (published) linkSync(stagedPath, path);
    else writeFileSync(path, "別の操作が開いたロック");
    const publicKey = physicalFile(path);
    f.db
      .update(settings)
      .set({
        value: {
          identity: { directory, registration },
          cleanupPath: null,
          cleanupLocks: [{ path, stagedPath, key: physicalFile(stagedPath)! }],
        },
      })
      .where(eq(settings.key, `implementation-worktree:${c.worktreeId}`))
      .run();
    await f.restart();
    expect(existsSync(stage)).toBe(false);
    expect(physicalFile(path)).toBe(published ? null : publicKey);
    expect(conversation()).toMatchObject({ cwd: c.cwd, worktreeId: c.worktreeId });
    expect(state("ready")).toBe("implementing");
  },
);

it("隔離中断からの復旧でも初期化したサブモジュールを削除しない", async () => {
  const project = prepareGit();
  await ready();
  const c = conversation()!;
  const head = initializeSubmodule(project, c.cwd, "initialize");
  writeFileSync(join(c.cwd, "vendor/payload/local-note.txt"), "残すデータ");
  expect(f.git.uncommitted(c.cwd)).toEqual([]);
  f.link.stop();
  await expect.poll(() => f.runner.changes.terminalCleanupAvailable).toBe(false);
  expect(
    (await report("ready", "report_implementation_done", finishReport(head, null))).isError,
  ).toBe(false);
  const admin = worktreeGitDirectory(c.cwd)!;
  const directory = physicalDirectory(c.cwd)!;
  const registration = worktreeRegistration(admin, c.cwd)!.id;
  const container = mkdtempSync(join(project, ".claude/worktrees/.sukuna-remove-"));
  const stage = join(container, "worktree");
  f.db
    .update(settings)
    .set({
      value: { identity: { directory, registration }, cleanupPath: stage, cleanupDetached: true },
    })
    .where(eq(settings.key, `implementation-worktree:${c.worktreeId}`))
    .run();
  renameSync(c.cwd, stage);
  renameSync(admin, join(container, "registration"));
  await f.restart();
  expect(readFileSync(join(stage, "vendor/payload/local-note.txt"), "utf8")).toBe("残すデータ");
  expect(f.events("ready").at(-1)?.type).toBe("worktree_kept");
  expect(conversation()).toMatchObject({ cwd: project, worktreeId: null });
});

it("データのない未初期化 gitlink は正常に片付ける", async () => {
  const project = prepareGit();
  const target = f.git.head(project);
  const head = f.git.commit(project, "uninitialized gitlink", {
    ".gitmodules": `[submodule "payload"]\n\tpath = payload\n\turl = ${project}\n`,
    payload: gitlink(target),
  });
  await ready();
  const c = conversation()!;
  expect(existsSync(join(c.cwd, "payload/.git"))).toBe(false);
  expect(
    (await report("ready", "report_implementation_done", finishReport(head, null))).isError,
  ).toBe(false);
  expect(f.events("ready").at(-1)?.type).toBe("worktree_removed");
  expect(existsSync(c.cwd)).toBe(false);
});

it.each([
  { result: "報告すると次の状態へ進む", reports: true, stopReason: "merge_confirm" },
  { result: "報告なしで終わると停止中になる", reports: false, stopReason: "failed" },
])(
  "催促のあとに AI がバックグラウンドのタスクを待って番を終えても停止せず、タスクの終わりのあとの番で$result",
  async ({ reports, stopReason }) => {
    const path = prepareGit();
    const head = f.git.head(path);
    const agent = new ScriptedAgent({
      rules: [
        { match: "^#42", steps: [{ end: "success" }] },
        {
          match: "^この issue の結果を report_ready_for_merge",
          after_background: [
            { text: "テストが終わりました" },
            ...(reports ? [tool("report_ready_for_merge", readyReport(head, null))] : []),
            { end: "success" },
          ],
          steps: [{ background: "test" }, { end: "success" }],
        },
      ],
      fallback: [{ hold: true }],
    });
    f.runner.runtime.options.agent = agent;
    await ready("ready", 42, true);
    await expect.poll(() => conversation()).toMatchObject({ runState: "idle", backgroundTasks: 1 });
    expect(state("ready")).toBe("implementing");
    expect(f.events("ready").filter(({ type }) => type === "report_nudged")).toHaveLength(1);
    f.setTime(1_001_000);

    agent.finishBackground("test");

    await expect.poll(() => state("ready")).toBe("stopped");
    expect(f.events("ready").at(-1)).toMatchObject({
      createdAt: 1_001_000,
      payload: { stopReason },
    });
  },
);

it("動いているバックグラウンドのタスクを残した実装の AI は、30 分たつと報告の催促を受ける", async () => {
  prepareGit();
  f.runner.runtime.options.agent = new ScriptedAgent({
    rules: [{ match: "^#42", steps: [{ background: "server" }, { end: "success" }] }],
    fallback: [{ hold: true }],
  });
  await ready();
  await expect.poll(() => conversation()).toMatchObject({ runState: "idle", backgroundTasks: 1 });
  expect(f.events("ready").some(({ type }) => type === "report_nudged")).toBe(false);

  await f.advanceTo(1_000_000 + 30 * 60_000);

  await expect
    .poll(() => f.events("ready").filter(({ type }) => type === "report_nudged"))
    .toHaveLength(1);
  expect(conversation()?.backgroundTasks).toBe(0);
});

it("バックグラウンドのタスクの終わりを待って番を終えた実装の AI には、再起動のあとタスクが止まったことを伝える続きの指示が届く", async () => {
  prepareGit();
  f.runner.runtime.options.agent = new ScriptedAgent({
    rules: [{ match: "^#42", steps: [{ background: "test" }, { end: "success" }] }],
    fallback: [{ hold: true }],
  });
  await ready();
  await expect.poll(() => conversation()).toMatchObject({ runState: "idle", backgroundTasks: 1 });

  await f.restart();

  await expect
    .poll(() => f.agent.sent.map(({ text }) => text))
    .toEqual([
      `${restartInstruction}\n裏で動かしていた作業 (サブエージェント、Monitor、バックグラウンドのコマンド) も止まり、その結果は届きません。必要なら起動し直してください。`,
    ]);
});

it("出力が 15 分を超えて途絶えたサブエージェントだけが残った実装の AI には、反応の無い作業を書いた催促が届き、催促の後の番の終わりにも生きている作業が無ければ停止中になる", async () => {
  prepareGit();
  f.runner.runtime.options.agent = new ScriptedAgent({
    rules: [
      {
        match: "^#42",
        steps: [
          { subagent: { task: "a1", description: "レビュー", background: true } },
          { end: "success" },
        ],
      },
      { match: "^この issue の結果を report_ready_for_merge", steps: [{ end: "success" }] },
    ],
    fallback: [{ hold: true }],
  });
  await ready();
  await expect.poll(() => conversation()).toMatchObject({ runState: "idle", backgroundTasks: 1 });

  await f.advanceTo(1_000_000 + 15 * 60_000 + 1);

  await expect.poll(() => state("ready")).toBe("stopped");
  expect(
    f.runner.runtime.store
      .events(conversation()!.id)
      .findLast(({ type }) => type === "user_message")?.payload,
  ).toMatchObject({
    text: "この issue の結果を report_ready_for_merge で報告してください。人の判断が要るときは report_needs_human で報告してください\n裏の作業 (サブエージェント 1 体) から反応がありません。終わりを待たずに進めるか、止めて起動し直してください",
  });
  expect(f.events("ready").at(-1)?.payload).toMatchObject({ stopReason: "failed" });
});

it("（US-039）実装の AI に開発者が話しかけたあとでも、自動フローの番が起動した裏の作業の終わりで始まった番が報告なしで終わると、催促が届く", async () => {
  prepareGit();
  const agent = new ScriptedAgent({
    rules: [
      {
        match: "^#42",
        steps: [{ background: "implementer", type: "local_agent" }, { end: "success" }],
        after_background: [{ text: "implementer が終わりました" }, { end: "success" }],
      },
      { match: "^この wasm", steps: [{ text: "入れません" }, { end: "success" }] },
      { match: "^この issue の結果を report_ready_for_merge", steps: [{ end: "success" }] },
    ],
    fallback: [{ hold: true }],
  });
  f.runner.runtime.options.agent = agent;
  await ready();
  await expect.poll(() => conversation()).toMatchObject({ runState: "idle", backgroundTasks: 1 });
  const id = conversation()!.id;
  expect((await send(id, "この wasm はリポジトリに入れるの？")).status).toBe(200);
  await expect
    .poll(() => f.runner.runtime.store.events(id).filter(({ type }) => type === "turn_end"))
    .toHaveLength(2);

  agent.finishBackground("implementer");

  await expect
    .poll(() =>
      f.runner.runtime.store
        .events(id)
        .flatMap((event) =>
          event.type === "user_message" ? [[event.payload.origin, event.payload.text]] : [],
        ),
    )
    .toEqual([
      ["flow", expect.stringMatching(/^#42/)],
      ["developer", "この wasm はリポジトリに入れるの？"],
      [
        "flow",
        "この issue の結果を report_ready_for_merge で報告してください。人の判断が要るときは report_needs_human で報告してください",
      ],
    ]);
  expect(f.events("ready").filter(({ type }) => type === "report_nudged")).toHaveLength(1);
});
