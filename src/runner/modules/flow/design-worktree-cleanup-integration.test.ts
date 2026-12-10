import { realpathSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vite-plus/test";
import { createApp } from "../../../server/app";
import { createDesignDependencies } from "../../../server/modules/flow/adapter/design-dependencies";
import { incomingWith } from "../../../server/modules/identity/test-support";
import { issueFixture } from "../../../server/modules/issue/test-support";
import { designResponseSchema, designSubmittedSchema } from "../../../shared/api/design";
import { issues, projects, settings, worktrees } from "../../../shared/db/schema";
import {
  physicalDirectory,
  worktreeGitDirectory,
  worktreeRegistration,
} from "../../../shared/workspace/git-registration";
import { ScriptedGh } from "../../../shared/gh/scripted-gh";

const commitDesign =
  "printf '予約を記録する\n' > design.md && git add design.md && git -c user.name='Test' -c user.email='test@example.test' -c commit.gpgsign=false commit -qm design";
const squashDesignPr = "gh pr merge --squash --delete-branch";
const designUrl = "https://github.com/fixture/project/pull/7";
const implUrl = "https://github.com/fixture/project/pull/8";

const f = issueFixture(
  {
    rules: [
      {
        match: "^#42「予約の設計」を精査してください。",
        steps: [
          {
            tool: "mcp__sukuna__report_triage",
            input: { number: 42, result: "design", kind: "enhancement", summary: "設計へ進む" },
          },
          { end: "success" },
        ],
      },
      {
        match: "^#42「予約の設計」を設計してください。",
        steps: [
          { shell: commitDesign },
          {
            tool: "mcp__sukuna__report_design",
            input: { number: 42, policy: "予約を記録する", checks: [] },
          },
          { end: "success" },
        ],
      },
      {
        match: "^設計書の PR ",
        steps: [{ shell: squashDesignPr }, { end: "success" }],
      },
    ],
    fallback: [{ hold: true }],
  },
  {
    autoFlow: true,
    autoStages: ["triage", "design", "impl"],
    terminalCleanup: () => () => Promise.resolve(),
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
        { match: "^pr create ", stdout: `${designUrl}\n`, exit_code: 0 },
      ],
      fallback: { exit_code: 1, stdout: "", stderr: "想定していない試験コマンド" },
    },
    commands: (git) => ({
      [commitDesign]: ({ cwd }) => {
        git.commit(cwd, "design", { "design.md": "予約を記録する\n" });
        return { stdout: "", stderr: "", exitCode: 0 };
      },
      [squashDesignPr]: () => {
        const project = join(realpathSync(f.home), "repo");
        git.commit(project, "設計 (#7)", { "design.md": "予約を記録する\n" });
        git.push(project, "main");
        git.pushCommit(project, "sukuna/design-42", null);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    }),
  },
);
vi.setConfig({ testTimeout: 30_000 });

function prepareRepository(designMergeMode: "direct" | "pr") {
  const project = join(realpathSync(f.home), "repo");
  f.git.init(project, { message: "base" });
  const usesGithub = designMergeMode === "pr";
  if (usesGithub) f.git.addRemote(project, join(realpathSync(f.home), "remote.git"));
  f.db
    .update(projects)
    .set({ path: project, usesGithub, designMergeMode })
    .where(eq(projects.id, "p"))
    .run();
  return project;
}

function scriptPullRequests(designHead: () => string, implHead: () => string) {
  let implState = "OPEN";
  let designViews = 0;
  const runner = f.runner.gh;
  const fallback = runner.run.bind(runner);
  runner.run = (args, options) => {
    if (args[0] !== "pr" || args[1] !== "view") return fallback(args, options);
    const design = args[2] === designUrl;
    const head = design ? designHead() : implHead();
    const state = design ? (designViews++ === 0 ? "OPEN" : "MERGED") : implState;
    return new ScriptedGh({
      responses: [],
      fallback: {
        exit_code: 0,
        stderr: "",
        stdout: JSON.stringify({
          state,
          url: args[2],
          baseRefName: "main",
          baseRefOid: head,
          headRefName: design ? "sukuna/design-42" : "sukuna/issue-42",
          headRefOid: head,
          isCrossRepository: false,
          headRepository: { nameWithOwner: "fixture/project" },
          mergeCommit: state === "MERGED" ? { oid: (design ? "c" : "d").repeat(40) } : null,
        }),
      },
    }).run(args, options);
  };
  return () => {
    implState = "MERGED";
  };
}

const state = () => f.db.select().from(issues).where(eq(issues.id, "issue")).get()?.state;
const conversation = (kind: "design" | "impl") =>
  f.runner.runtime.store.list().find((row) => row.issueId === "issue" && row.kind === kind);
const cleanupEvents = () =>
  f
    .events("issue")
    .filter(({ type }) => type === "worktree_kept" || type === "worktree_removed")
    .map(({ type, payload }) => ({ type, payload }));
const submission = () =>
  designSubmittedSchema.parse(
    f.events("issue").find(({ type }) => type === "design_submitted")?.payload,
  );

async function report(name: string, input: Record<string, unknown>) {
  const c = conversation("impl")!;
  const definition = f.runner.runtime.tools.all("impl").find((entry) => entry.name === name)!;
  return definition.handler(input, {
    conversationId: c.id,
    projectId: c.projectId,
    issueId: "issue",
  });
}

it.each(["direct", "pr"] as const)(
  "（US-037）設計を反映 (%s) した issue が完了すると、設計の worktree と設計のブランチが消え、設計の差分は読める",
  async (mode) => {
    const project = prepareRepository(mode);
    const mergeImplementation = scriptPullRequests(
      () => submission().headCommit,
      () => f.git.head(conversation("impl")!.cwd),
    );
    f.addIssue("issue", 42, { title: "予約の設計", state: "draft" });
    expect((await f.request("/api/issues/issue/confirm", "POST")).status).toBe(200);
    await expect.poll(state).toBe("design_review");
    await expect.poll(() => conversation("design")?.runState).toBe("idle");
    const design = conversation("design")!;
    const designTree = design.cwd;
    const { headCommit, branch } = submission();
    if (mode === "direct") f.git.commit(project, "advance", { "other.md": "main\n" });
    if (mode === "pr") f.git.scriptPrHead(designUrl, "MERGED", headCommit);

    const approval = await f.link.call("POST", "/flow/issues/issue/design/approve", {
      head_commit: headCommit,
    });
    expect(approval._unsafeUnwrap().status).toBe(202);
    await expect.poll(() => conversation("impl")?.worktreeId).toBeTruthy();

    expect({
      reflectedWithNewCommit:
        mode === "direct" ? f.git.branchHead(project, "main") !== headCommit : true,
      cleanup: cleanupEvents(),
    }).toEqual({ reflectedWithNewCommit: true, cleanup: [] });

    const implHead = f.git.head(conversation("impl")!.cwd);
    if (mode === "pr") {
      f.git.scriptPrHead(implUrl, "MERGED", implHead);
      const ready = await report("report_ready_for_merge", {
        number: 42,
        head_sha: implHead,
        pr_url: implUrl,
        summary: "検証済み",
      });
      expect(ready.isError).toBe(false);
      mergeImplementation();
    }
    const done = await report("report_implementation_done", {
      number: 42,
      merge_commit: mode === "pr" ? "d".repeat(40) : implHead,
      ...(mode === "pr" ? { pr_url: implUrl } : {}),
      summary: "完了",
    });
    expect(done.isError).toBe(false);

    await expect
      .poll(() =>
        cleanupEvents().filter(({ payload }) => (payload as { path: string }).path === designTree),
      )
      .toEqual([
        {
          type: "worktree_removed",
          payload: { worktreeId: design.worktreeId, path: designTree },
        },
      ]);
    expect({
      listed: f.git.worktreePaths(project).includes(designTree),
      branch: f.git.branchHead(project, branch),
      designRef: f.git.ref(project, "refs/sukuna/design/issue"),
      conversation: f.runner.runtime.store.get(design.id),
    }).toEqual({
      listed: false,
      branch: null,
      designRef: headCommit,
      conversation: expect.objectContaining({ cwd: project, worktreeId: null }),
    });
    const designView = await createApp({
      build: "test",
      design: createDesignDependencies(
        () => f.db,
        () => f.link,
        () => {},
        f.git.serverDesignPort(),
      ),
    }).request("/api/issues/issue/design", {}, incomingWith("127.0.0.1", 5000));
    expect({
      status: designView.status,
      files: designResponseSchema.parse(await designView.json()).files.map(({ path }) => path),
    }).toEqual({ status: 200, files: ["design.md"] });
  },
);

function seedDesignTree(issueId: string, number: number, project: string) {
  const branch = `sukuna/design-${number}`;
  const tree = {
    id: `design-tree-${number}`,
    projectId: "p",
    issueId,
    branch,
    path: join(project, `.claude/worktrees/design-${number}`),
    branchCreated: true,
    origin: "flow" as const,
  };
  f.git.addWorktree(project, tree.path, { branch, start: "main" });
  f.db.insert(worktrees).values(tree).run();
  const registration = worktreeRegistration(worktreeGitDirectory(tree.path)!, tree.path)!.id;
  f.db
    .insert(settings)
    .values({
      key: `implementation-worktree:${tree.id}`,
      value: {
        identity: { registration, directory: physicalDirectory(tree.path)! },
        cleanupPath: null,
      },
    })
    .run();
  return tree;
}

it("親が完了したときに外で消えていた設計の worktree の、設計のブランチに未 push のコミットがあれば、ブランチを残して記録する", async () => {
  const project = prepareRepository("direct");
  f.addIssue("parent", 41, { state: "ready" });
  const tree = seedDesignTree("parent", 41, project);
  const head = f.git.commit(tree.path, "未 push の設計", { "design.md": "書きかけ\n" });
  f.git.removeWorktree(tree.path);
  f.addIssue("issue", 42, { state: "ready", parentId: "parent" });
  const notified = await f.link.forward("POST", "/flow/notify", { issue_id: "issue" });
  expect(notified.status).toBe(200);
  await expect.poll(() => conversation("impl")?.worktreeId).toBeTruthy();

  const done = await report("report_implementation_done", {
    number: 42,
    merge_commit: f.git.head(conversation("impl")!.cwd),
    summary: "完了",
  });
  expect(done.isError).toBe(false);

  await expect
    .poll(() =>
      f
        .events("parent")
        .filter(({ type }) => type === "worktree_kept" || type === "worktree_removed")
        .map(({ type, payload }) => ({ type, payload })),
    )
    .toEqual([
      {
        type: "worktree_removed",
        payload: { worktreeId: tree.id, path: tree.path, retainedBranch: tree.branch },
      },
    ]);
  expect(f.git.branchHead(project, tree.branch)).toBe(head);
});

it("子がすべて完了して親が完了すると、親の設計の worktree も片付ける", async () => {
  const project = prepareRepository("direct");
  f.addIssue("parent", 41, { state: "ready" });
  const tree = seedDesignTree("parent", 41, project);
  f.addIssue("issue", 42, { state: "ready", parentId: "parent" });
  const notified = await f.link.forward("POST", "/flow/notify", { issue_id: "issue" });
  expect(notified.status).toBe(200);
  await expect.poll(() => conversation("impl")?.worktreeId).toBeTruthy();

  const done = await report("report_implementation_done", {
    number: 42,
    merge_commit: f.git.head(conversation("impl")!.cwd),
    summary: "完了",
  });
  expect(done.isError).toBe(false);

  await expect
    .poll(() =>
      f
        .events("parent")
        .filter(({ type }) => type === "worktree_kept" || type === "worktree_removed")
        .map(({ type, payload }) => ({ type, payload })),
    )
    .toEqual([
      {
        type: "worktree_removed",
        payload: { worktreeId: tree.id, path: tree.path },
      },
    ]);
  expect(f.git.worktreePaths(project).includes(tree.path)).toBe(false);
  expect(f.git.branchHead(project, tree.branch)).toBeNull();
});

it("完了のときに画面のサーバーがいなければ、設計の worktree を端末の確認待ちとして 1 回だけ記録して残し、接続が戻ると片付ける", async () => {
  const project = prepareRepository("direct");
  f.addIssue("issue", 42, { state: "ready" });
  const tree = seedDesignTree("issue", 42, project);
  const notified = await f.link.forward("POST", "/flow/notify", { issue_id: "issue" });
  expect(notified.status).toBe(200);
  await expect.poll(() => conversation("impl")?.worktreeId).toBeTruthy();
  f.link.stop();
  await expect.poll(() => f.runner.changes.terminalCleanupAvailable).toBe(false);

  const done = await report("report_implementation_done", {
    number: 42,
    merge_commit: f.git.head(conversation("impl")!.cwd),
    summary: "完了",
  });
  expect(done.isError).toBe(false);
  const designEvents = () =>
    cleanupEvents().filter(({ payload }) => (payload as { path: string }).path === tree.path);
  expect(designEvents()).toEqual([
    {
      type: "worktree_kept",
      payload: {
        worktreeId: tree.id,
        path: tree.path,
        uncommittedFiles: 0,
        unpushedCommits: 0,
        awaitingTerminal: true,
      },
    },
  ]);

  const checked = f.git.calls.length;
  await f.restart();
  await expect
    .poll(() =>
      f.git.calls
        .slice(checked)
        .some(({ method, args }) => method === "impl.directoryKey" && args[0] === tree.path),
    )
    .toBe(true);

  f.link.start();
  await expect.poll(() => designEvents().at(-1)?.type).toBe("worktree_removed");
  expect({
    events: designEvents().map(({ type }) => type),
    listed: f.git.worktreePaths(project).includes(tree.path),
  }).toEqual({ events: ["worktree_kept", "worktree_removed"], listed: false });
});

it("完了のとき、未コミットの変更がある設計の worktree は消さずに残したことを記録する", async () => {
  const project = prepareRepository("direct");
  f.addIssue("issue", 42, { state: "ready" });
  const tree = seedDesignTree("issue", 42, project);
  f.git.edit(tree.path, "uncommitted.md", "未コミット");
  const notified = await f.link.forward("POST", "/flow/notify", { issue_id: "issue" });
  expect(notified.status).toBe(200);
  await expect.poll(() => conversation("impl")?.worktreeId).toBeTruthy();

  const done = await report("report_implementation_done", {
    number: 42,
    merge_commit: f.git.head(conversation("impl")!.cwd),
    summary: "完了",
  });
  expect(done.isError).toBe(false);

  await expect
    .poll(() =>
      cleanupEvents().filter(({ payload }) => (payload as { path: string }).path === tree.path),
    )
    .toEqual([
      {
        type: "worktree_kept",
        payload: { worktreeId: tree.id, path: tree.path, uncommittedFiles: 1, unpushedCommits: 0 },
      },
    ]);
  expect(f.git.uncommitted(tree.path)).toEqual(["uncommitted.md"]);
});
