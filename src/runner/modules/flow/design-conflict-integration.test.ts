import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vite-plus/test";
import { createApp } from "../../../server/app";
import { createDesignDependencies } from "../../../server/modules/flow/adapter/design-dependencies";
import { incomingWith } from "../../../server/modules/identity/test-support";
import { issueFixture } from "../../../server/modules/issue/test-support";
import { designResponseSchema, designSubmittedSchema } from "../../../shared/api/design";
import { objectOf } from "../../../shared/activity/stage";
import { projects, settings } from "../../../shared/db/schema";
import type { AgentScript } from "../../../shared/agent-script";
import { ScriptedAgent } from "../conversation/adapter/scripted-agent";
import { conflictInstruction } from "./domain/instructions";
import { registeredCommands, type RegisteredCommand } from "../../../test/registered-commands";

const f = issueFixture(
  { rules: [], fallback: [{ hold: true }] },
  {
    autoFlow: true,
    autoStages: ["triage", "design"],
    fakeGit: true,
  },
);
const done = { stdout: "", stderr: "", exitCode: 0 };

const commitCommand =
  "git -c user.name='Test' -c user.email='test@example.test' -c commit.gpgsign=false";
const repository = () => join(f.home, "repo");
const designRule = {
  match: "^#42.*設計",
  steps: [
    {
      shell: `printf 'first\\ndesign\\nlast\\n' > design.md && git add design.md && ${commitCommand} commit -qm design`,
    },
    { tool: "mcp__sukuna__report_design", input: { number: 42, policy: "設計", checks: [] } },
    { end: "success" },
  ],
};
const triageRule = {
  match: "^#42.*精査",
  steps: [
    {
      tool: "mcp__sukuna__report_triage",
      input: { number: 42, result: "design", kind: "enhancement", summary: "設計へ" },
    },
    { end: "success" },
  ],
};
vi.setConfig({ testTimeout: 30_000 });
const flowWait = { timeout: 15_000 };
const conflictMatch = "^承認された設計を既定ブランチへ反映しようとしたところ";
const report = {
  tool: "mcp__sukuna__report_design",
  input: { number: 42, policy: "設計\n既定ブランチの行を残して設計の行を足した", checks: [] },
};

function mergeDefault(usesGithub: boolean) {
  const source = usesGithub ? "origin/main" : "main";
  return `${usesGithub ? "git fetch -q origin main && " : ""}${commitCommand} merge --no-edit ${source} >/dev/null 2>&1; printf 'first\\n%s\\ndesign\\nlast\\n' "$(git show ${source}:design.md | sed -n 2p)" > design.md && git add design.md && ${commitCommand} commit -qm resolve`;
}

const rewriteOutside = `${commitCommand} merge --no-edit main >/dev/null 2>&1; printf 'first edited\\nmain\\ndesign\\nlast\\n' > design.md && git add design.md && ${commitCommand} commit -qm resolve`;
const addOther = `${mergeDefault(false)} && printf 'other\\n' > other.md && git add other.md && ${commitCommand} commit -qm other`;
const keepRemoved = `${commitCommand} merge --no-edit main >/dev/null 2>&1; git add design.md && ${commitCommand} commit -qm resolve`;
const leftover = `${commitCommand} merge --no-edit main >/dev/null 2>&1; git add design.md && ${commitCommand} commit -qm leftover`;
const askFirst = `${commitCommand} merge --no-edit main >/dev/null 2>&1; git status --short`;
const advanceAgain = `printf 'first\\nmain-next\\nlast\\n' > design.md && ${commitCommand} commit -qam main-next`;

type Rule = AgentScript["rules"][number];

const mainLine = (_cwd: string, source: string) =>
  f.git.fileAt(repository(), source, "design.md")?.split("\n")[1] ?? "";
const resolveWith =
  (source: string, contents: (cwd: string) => Record<string, string | null>): RegisteredCommand =>
  ({ cwd }) => {
    if (source === "origin/main") f.git.fetch(repository(), "main");
    f.git.merge(cwd, source);
    f.git.commit(cwd, "resolve", contents(cwd));
    return done;
  };
const commands = (): Record<string, RegisteredCommand> => {
  let round = 1;
  return {
    [designRule.steps[0]!.shell!]: ({ cwd }) => {
      f.git.commit(cwd, "design", { "design.md": "first\ndesign\nlast\n" });
      return done;
    },
    ...Object.fromEntries(
      [false, true].map((usesGithub) => {
        const source = usesGithub ? "origin/main" : "main";
        return [
          mergeDefault(usesGithub),
          resolveWith(source, (cwd) => ({
            "design.md": `first\n${mainLine(cwd, source)}\ndesign\nlast\n`,
          })),
        ];
      }),
    ),
    [rewriteOutside]: resolveWith("main", () => ({
      "design.md": "first edited\nmain\ndesign\nlast\n",
    })),
    [addOther]: resolveWith("main", (cwd) => ({
      "design.md": `first\n${mainLine(cwd, "main")}\ndesign\nlast\n`,
      "other.md": "other\n",
    })),
    [keepRemoved]: resolveWith("main", () => ({})),
    [leftover]: resolveWith("main", () => ({})),
    [askFirst]: ({ cwd }) => {
      f.git.merge(cwd, "main");
      return { stdout: "UU design.md\n", stderr: "", exitCode: 0 };
    },
    [advanceAgain]: () => {
      round += 1;
      f.git.commit(repository(), `main-${round}`, {
        "design.md": `first\nmain-${round}\nlast\n`,
      });
      return done;
    },
  };
};

function setup(conflictSteps: Rule["steps"], usesGithub = false, extra: Rule[] = []) {
  const path = repository();
  f.git.init(path, { files: { "design.md": "first\nold\nlast\n" }, message: "base" });
  if (usesGithub) f.git.addRemote(path, join(f.home, "remote.git"));
  f.db
    .update(projects)
    .set({ path, usesGithub, designMergeMode: "direct" })
    .where(eq(projects.id, "p"))
    .run();
  f.runner.runtime.options.agent = new ScriptedAgent(
    {
      rules: [triageRule, designRule, { match: conflictMatch, steps: conflictSteps }, ...extra],
      fallback: [{ hold: true }],
    },
    randomUUID,
    registeredCommands(commands()),
  );
}

const app = () =>
  createApp({
    build: "test",
    design: createDesignDependencies(
      () => f.db,
      () => f.link,
      () => {},
      f.git.serverDesignPort(),
    ),
  });
const design = async () =>
  designResponseSchema.parse(
    await (await app().request("/api/issues/i/design", {}, incomingWith("127.0.0.1", 5000))).json(),
  );
const state = () => f.events("i").findLast(({ type }) => type === "state_changed")?.payload;
const issueState = async () => (await design()).state;
const submission = () =>
  designSubmittedSchema.parse(
    f.events("i").findLast(({ type }) => type === "design_submitted")?.payload,
  );
const designConversation = () =>
  f.runner.runtime.store.list().find((c) => c.issueId === "i" && c.kind === "design")!;
const messages = () =>
  f.runner.runtime.store
    .events(designConversation().id)
    .filter((event) => event.type === "user_message");
const toolResults = () =>
  f.runner.runtime.store
    .events(designConversation().id)
    .flatMap((event) => (event.type === "tool_result" ? [event.payload.content] : []));

function advanceDefault(line: string, usesGithub = false) {
  const path = repository();
  const head = f.git.commit(path, line, { "design.md": `first\n${line}\nlast\n` });
  if (usesGithub) f.git.push(path, "main");
  return head;
}

async function approveConflicting(usesGithub = false) {
  f.addIssue("i", 42, { title: "在庫", state: "draft" });
  expect((await f.request("/api/issues/i/confirm", "POST")).status).toBe(200);
  await expect.poll(issueState, flowWait).toBe("design_review");
  const target = advanceDefault("main", usesGithub);
  const approved = submission().headCommit;
  expect((await f.runner.design.approve("i", approved)).isOk()).toBe(true);
  return { target, approved };
}

it.each([false, true])(
  "直接入れる設定で既定ブランチとぶつかると、AI が取り込んで解いた版を承認し直さずに反映する (GitHub: %s)",
  async (usesGithub) => {
    setup([{ shell: mergeDefault(usesGithub) }, report, { end: "success" }], usesGithub);
    const { target } = await approveConflicting(usesGithub);

    await expect.poll(issueState, flowWait).toBe("ready");

    const events = f.events("i");
    const developerApproval = events.find(({ type }) => type === "design_approved")!;
    expect(events.find(({ type }) => type === "design_conflict_found")?.payload).toEqual({
      paths: ["design.md"],
      targetCommit: target,
      round: 1,
    });
    expect(
      events.find(
        ({ type, payload }) =>
          type === "state_changed" && objectOf(payload).cause === "design_conflict",
      )?.payload,
    ).toEqual({
      from: "design_review",
      to: "design",
      stopReason: null,
      detail: null,
      cause: "design_conflict",
    });
    expect(messages().at(-1)?.payload).toMatchObject({
      origin: "flow",
      text: conflictInstruction({ defaultBranch: "main", usesGithub }, ["design.md"]),
    });
    expect(events.findLast(({ type }) => type === "ai_started")?.payload).toEqual({
      kind: "design",
      conversationId: designConversation().id,
      reason: "design_conflict",
    });
    expect(events.findLast(({ type }) => type === "design_approved")?.payload).toEqual({
      headCommit: submission().headCommit,
      mode: "direct",
      carriedFrom: developerApproval.seq,
    });
    const reflected = usesGithub
      ? f.git.remoteHeadOf(repository(), "main")!
      : f.git.branchHead(repository(), "main")!;
    expect(f.git.fileAt(repository(), reflected, "design.md")).toBe("first\nmain\ndesign\nlast\n");
    expect(f.git.commits.get(reflected)?.parents).toEqual([target]);
    expect((await design()).reflection).toMatchObject({ carried: true });
  },
);

it("一時停止中にぶつかると衝突を解く指示を送らず、解除の後の評価が送って反映を続ける", async () => {
  setup([{ shell: mergeDefault(false) }, report, { end: "success" }]);
  f.addIssue("i", 42, { title: "在庫", state: "draft" });
  expect((await f.request("/api/issues/i/confirm", "POST")).status).toBe(200);
  await expect.poll(issueState, flowWait).toBe("design_review");
  advanceDefault("main");
  f.db.insert(settings).values({ key: "flow_paused", value: true }).run();
  expect((await f.runner.design.approve("i", submission().headCommit)).isOk()).toBe(true);
  await f.runner.design.drain();
  const sentBefore = messages().length;
  expect({ status: (await design()).status, started: f.events("i").at(-1)?.type }).toEqual({
    status: "resolving_conflict",
    started: "design_conflict_found",
  });

  f.db.update(settings).set({ value: false }).where(eq(settings.key, "flow_paused")).run();
  expect((await f.link.forward("POST", "/flow/notify", { issue_id: "i" })).status).toBe(200);

  await expect.poll(issueState, flowWait).toBe("ready");
  expect(messages()[sentBefore]?.payload).toMatchObject({
    origin: "flow",
    text: conflictInstruction({ defaultBranch: "main", usesGithub: false }, ["design.md"]),
  });
});

it.each([
  {
    kind: "衝突した箇所のほかも書き換える",
    shell: rewriteOutside,
    changedPaths: ["design.md"],
  },
  {
    kind: "衝突しなかった設計書を足す",
    shell: addOther,
    changedPaths: ["other.md"],
  },
])("AI が $kind と、引き継がずに設計レビューへ戻す", async ({ shell, changedPaths }) => {
  setup([{ shell }, report, { end: "success" }]);
  const { target } = await approveConflicting();

  await expect.poll(() => submission().resolvedConflict, flowWait).toBeDefined();

  const response = await design();
  expect({ state: response.state, status: response.status, conflict: response.conflict }).toEqual({
    state: "design_review",
    status: "reviewing",
    conflict: { paths: ["design.md"], carried: false, reason: "changed", changedPaths },
  });
  expect(f.git.branchHead(repository(), "main")).toBe(target);
  expect(toolResults()).toContain(
    `衝突した箇所のほかにも変わった設計書があるため (${changedPaths[0]})、設計レビューにしました。番を終えてください`,
  );
});

it("既定ブランチが消した設計書を AI が残して解くと、ファイルの衝突として引き継がずに設計レビューへ戻す", async () => {
  setup([
    {
      shell: keepRemoved,
    },
    report,
    { end: "success" },
  ]);
  f.addIssue("i", 42, { title: "在庫", state: "draft" });
  expect((await f.request("/api/issues/i/confirm", "POST")).status).toBe(200);
  await expect.poll(issueState, flowWait).toBe("design_review");
  const target = f.git.commit(repository(), "remove design", { "design.md": null });
  expect((await f.runner.design.approve("i", submission().headCommit)).isOk()).toBe(true);

  await expect.poll(() => submission().resolvedConflict, flowWait).toBeDefined();

  const response = await design();
  expect({ state: response.state, status: response.status, conflict: response.conflict }).toEqual({
    state: "design_review",
    status: "reviewing",
    conflict: {
      paths: ["design.md"],
      carried: false,
      reason: "file_conflict",
      changedPaths: ["design.md"],
    },
  });
  expect(f.git.branchHead(repository(), "main")).toBe(target);
});

it("衝突の解消待ちのあいだに反映のしかたが PR に変わると、引き継がずに設計レビューへ戻す", async () => {
  setup([{ shell: mergeDefault(false) }, report, { end: "success" }]);
  f.addIssue("i", 42, { title: "在庫", state: "draft" });
  expect((await f.request("/api/issues/i/confirm", "POST")).status).toBe(200);
  await expect.poll(issueState, flowWait).toBe("design_review");
  const target = advanceDefault("main");
  f.db.insert(settings).values({ key: "flow_paused", value: true }).run();
  expect((await f.runner.design.approve("i", submission().headCommit)).isOk()).toBe(true);
  await f.runner.design.drain();
  f.db.update(projects).set({ designMergeMode: "pr" }).where(eq(projects.id, "p")).run();
  f.db.update(settings).set({ value: false }).where(eq(settings.key, "flow_paused")).run();
  expect((await f.link.forward("POST", "/flow/notify", { issue_id: "i" })).status).toBe(200);

  await expect.poll(() => submission().resolvedConflict, flowWait).toBeDefined();

  const response = await design();
  expect({ state: response.state, status: response.status, conflict: response.conflict }).toEqual({
    state: "design_review",
    status: "reviewing",
    conflict: { paths: ["design.md"], carried: false, reason: "mode_changed", changedPaths: [] },
  });
  expect(f.git.branchHead(repository(), "main")).toBe(target);
});

it("どちらを残すか AI が尋ねて止まり、答えると衝突の解消が続いて反映される", async () => {
  setup(
    [
      { shell: askFirst },
      {
        tool: "mcp__sukuna__report_needs_human",
        input: {
          number: 42,
          questions: [{ text: "どちらの行を残しますか?", options: ["両方"] }],
          summary: "",
        },
      },
      { end: "success" },
    ],
    false,
    [
      {
        match: "^両方残してください",
        steps: [{ shell: mergeDefault(false) }, report, { end: "success" }],
      },
    ],
  );
  await approveConflicting();
  await expect.poll(issueState, flowWait).toBe("stopped");
  expect({ status: (await design()).status, stop: state() }).toEqual({
    status: "resolving_conflict",
    stop: {
      from: "design",
      to: "stopped",
      stopReason: "question",
      detail: "どちらの行を残しますか?",
      cause: "needs_human",
    },
  });

  const sent = await f.link.forward("POST", `/conversations/${designConversation().id}/messages`, {
    text: "両方残してください",
    origin: "developer",
    images: [],
    interrupt: false,
    client_id: "dev-answer",
  });
  expect(sent.status).toBe(200);

  await expect.poll(issueState, flowWait).toBe("ready");
  expect(f.git.fileAt(repository(), "main", "design.md")).toBe("first\nmain\ndesign\nlast\n");
});

it("AI が衝突を 2 回解いた後もぶつかると、反映を止めて理由を出し設計レビューのままにする", async () => {
  setup([{ shell: mergeDefault(false) }, report, { shell: advanceAgain }, { end: "success" }]);
  await approveConflicting();

  await expect
    .poll(async () => (await design()).reflection.failure, flowWait)
    .toBe(
      "AI が衝突を 2 回解いた後も、既定ブランチの変更と設計書の変更がぶつかりました (design.md)。もう一度承認するか、差し戻してください",
    );

  expect(
    f
      .events("i")
      .filter(({ type }) => type === "design_conflict_found")
      .map(({ payload }) => objectOf(payload).round),
  ).toEqual([1, 2]);
  expect(await issueState()).toBe("design_review");
  expect(f.git.fileAt(repository(), "main", "design.md")).toBe("first\nmain-3\nlast\n");

  await f.runner.design.drain();
  f.db.insert(settings).values({ key: "flow_paused", value: true }).run();
  expect((await f.runner.design.approve("i", submission().headCommit)).isOk()).toBe(true);
  await f.runner.design.drain();

  expect({
    rounds: f
      .events("i")
      .filter(({ type }) => type === "design_conflict_found")
      .map(({ payload }) => objectOf(payload).round),
    status: (await design()).status,
  }).toEqual({ rounds: [1, 2, 1], status: "resolving_conflict" });
});

it.each([
  {
    kind: "既定ブランチを取り込まずに報告した",
    steps: [report, { end: "success" }],
    reply: (target: string) =>
      `既定ブランチ (${target.slice(0, 7)}) を取り込んでいません。git merge で取り込んでコミットしてから、もう一度 report_design で報告してください`,
  },
  {
    kind: "衝突の印を残して報告した",
    steps: [{ shell: leftover }, report, { end: "success" }],
    reply: () =>
      "衝突の印が残っています (design.md)。解いてコミットしてから、もう一度 report_design で報告してください",
  },
])("$kind ときは、報告を受け付けず衝突の解消待ちのまま残す", async ({ steps, reply }) => {
  setup(steps);
  const { target } = await approveConflicting();

  await expect.poll(toolResults, flowWait).toContain(reply(target));

  const response = await design();
  expect({ state: response.state, status: response.status }).toEqual({
    state: "design",
    status: "resolving_conflict",
  });
  expect(f.events("i").filter(({ type }) => type === "design_submitted")).toHaveLength(1);
});

it("設計書と同じファイルに未コミットの変更があると反映に失敗し、理由を出して設計レビューのままにする", async () => {
  setup([{ end: "success" }]);
  f.addIssue("i", 42, { title: "在庫", state: "draft" });
  expect((await f.request("/api/issues/i/confirm", "POST")).status).toBe(200);
  await expect.poll(issueState, flowWait).toBe("design_review");
  f.git.edit(repository(), "design.md", "first\nlocal\nlast\n");

  expect((await f.runner.design.approve("i", submission().headCommit)).isOk()).toBe(true);
  await f.runner.design.drain();

  const response = await design();
  expect({ state: response.state, failure: response.reflection.failure }).toEqual({
    state: "design_review",
    failure:
      "プロジェクトのディレクトリに、設計書と同じファイルの未コミットの変更があります。片付けてから、もう一度承認してください",
  });
  await expect
    .poll(() => f.notices, flowWait)
    .toContainEqual(
      expect.objectContaining({
        kind: "notice",
        level: "error",
        issue_id: "i",
        conversation_id: designConversation().id,
      }),
    );
});
