import { ScriptedAgent } from "../../../../runner/modules/conversation/adapter/scripted-agent";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { designResponseSchema, designSubmittedSchema } from "../../../../shared/api/design";
import { designFixture } from "../design-test-support";
import { issueEvents, issues, stockItems } from "../../../../shared/db/schema";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

describe("設計のAPIとランナー", () => {
  const f = designFixture();
  const path = "/api/issues/issue/design";
  const approve = (headCommit: string) => f.request(`${path}/approve`, "POST", { headCommit });
  const reject = (text: string) => f.request(`${path}/reject`, "POST", { text });
  const read = async () => {
    const response = await f.request();
    expect(response.status).toBe(200);
    return designResponseSchema.parse(await response.json());
  };

  it("設計のworktreeを予約し衝突時は別名を使い、同じ会話には使い直す", async () => {
    f.git.branch(f.repository, "sukuna/design-42");
    const first = (await f.worktree())._unsafeUnwrap();
    expect(first).toMatchObject({
      branch: "sukuna/design-42-2",
      path: join(f.repository, ".claude", "worktrees", "design-42-2"),
    });
    expect((await f.worktree())._unsafeUnwrap()).toEqual(first);
    expect(f.worktrees()).toEqual([
      expect.objectContaining({
        id: first.id,
        branchCreated: true,
        origin: "flow",
        removedAt: null,
      }),
    ]);
    expect(f.runner.runtime.store.get("design")).toMatchObject({
      cwd: first.path,
      worktreeId: first.id,
      sessionId: "design-session",
    });
  });

  it("完了時のコミットと差分を返し、コミットが無ければ差分のエラーを返す", async () => {
    expect(await read()).toMatchObject({
      status: "none",
      submittedAt: null,
      headCommit: null,
      files: [],
    });
    const tree = await f.prepare();
    f.db
      .insert(stockItems)
      .values({
        id: "stock",
        conversationId: "design",
        kind: "instruction",
        state: "stocked",
        text: "確かめる",
      })
      .run();
    expect(await read()).toMatchObject({
      status: "reviewing",
      designConversationId: "design",
      policy: "在庫を先に確保する",
      checks: ["期限は30分?"],
      headCommit: tree.head,
      unsentInstructionCount: 1,
      files: [
        {
          path: "design.md",
          status: "modified",
          binary: false,
          hunks: [
            {
              oldStart: 1,
              newStart: 1,
              oldLines: 3,
              newLines: 3,
              lines: [
                { kind: "ctx", oldNo: 1, newNo: 1, text: "first" },
                { kind: "del", oldNo: 2, newNo: null, text: "old" },
                { kind: "add", oldNo: null, newNo: 2, text: "new" },
                { kind: "ctx", oldNo: 3, newNo: 3, text: "last" },
              ],
            },
          ],
        },
      ],
    });
    expect(f.events().find((event) => event.type === "design_submitted")?.payload).toMatchObject({
      baseCommit: tree.base,
      branch: tree.branch,
      headCommit: tree.head,
    });
    f.git.reset(tree.path, tree.base);
    f.git.forgetCommit(tree.head);
    expect(await read()).toMatchObject({
      files: [],
      diffError: expect.stringContaining("コミットが見つかりません"),
    });
  });

  it.each([
    { usesGithub: false, children: false },
    { usesGithub: true, children: true },
  ])(
    "直接承認で実装待ちにし GitHub $usesGithub の既定ブランチへ反映する",
    async ({ usesGithub, children }) => {
      f.options({ usesGithub });
      const tree = await f.prepare();
      if (children)
        f.db
          .insert(issues)
          .values({
            id: "child",
            projectId: "project",
            number: 43,
            title: "子",
            state: "design",
            parentId: "issue",
            createdAt: 1,
            updatedAt: 1,
          })
          .run();
      const response = await approve(tree.head);
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ status: "reflecting" });
      await expect.poll(() => f.events().at(-1)?.type).toBe("design_reflected");
      expect(f.state()).toBe("ready");
      if (children) {
        const issue = (await (await f.request("/api/issues/issue")).json()) as {
          issue: { state: string; children: unknown[] };
        };
        expect(issue.issue).toMatchObject({
          state: "ready",
          children: [expect.objectContaining({ id: "child" })],
        });
      }
      expect(
        usesGithub
          ? f.git.remoteHeadOf(f.repository, "main")
          : f.git.branchHead(f.repository, "main"),
      ).toBe(tree.head);
      expect(existsSync(tree.path)).toBe(true);
      expect(f.git.branchHead(f.repository, tree.branch)).toBe(tree.head);
      expect(f.runner.runtime.store.get("design")).toMatchObject({
        cwd: tree.path,
        worktreeId: tree.id,
        sessionId: "design-session",
      });
      expect(await read()).toMatchObject({
        status: "approved",
        reflection: { mode: "direct", reflectedCommit: tree.head },
      });
    },
  );

  it("差分が無ければPR設定でも反映せず実装待ちになる", async () => {
    f.options({ usesGithub: true, designMergeMode: "pr" });
    const tree = await f.prepare(false);
    expect((await approve(tree.head)).status).toBe(202);
    await expect.poll(() => f.events().at(-1)?.type).toBe("design_reflected");
    expect(f.git.remoteHeadOf(f.repository, "main")).toBe(tree.base);
    expect(f.git.remoteHeadOf(f.repository, tree.branch)).toBeNull();
    expect(await read()).toMatchObject({
      status: "approved",
      files: [],
      reflection: { mode: "none", prUrl: null, reflectedCommit: null },
    });
  });

  it("既定ブランチと同じ行の変更が競合すると反映を止め、設計の AI に衝突を解かせる", async () => {
    f.runner.runtime.options.agent = new ScriptedAgent({ rules: [], fallback: [{ hold: true }] });
    const tree = await f.prepare();
    const main = f.git.commit(f.repository, "advance main", {
      "design.md": "first\nincompatible\nlast\n",
    });
    expect((await approve(tree.head)).status).toBe(202);
    await expect
      .poll(() => f.events().some(({ type }) => type === "design_conflict_found"))
      .toBe(true);
    expect(await read()).toMatchObject({
      state: "design",
      status: "resolving_conflict",
      reflection: { failure: null },
      conflict: { paths: ["design.md"], carried: null, reason: null, changedPaths: [] },
    });
    expect(f.git.uncommitted(tree.path)).toEqual([]);
    expect(f.git.head(tree.path)).toBe(tree.head);
    expect(f.git.head(f.repository)).toBe(main);
  });

  it("表示後に設計ブランチが更新されると承認しない", async () => {
    const tree = await f.prepare();
    f.git.commit(tree.path, "new revision", { "design.md": "別の版\n" });
    const response = await approve(tree.head);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: {
        code: "conflict",
        message: "表示した後に設計が変わりました。読み直してから承認してください",
      },
    });
    expect(f.events().map(({ type }) => type)).toEqual(["state_changed", "design_submitted"]);
  });

  it("承認と差し戻しはランナーが無ければ503で記録しない", async () => {
    const tree = await f.prepare();
    const before = f.events();
    f.link.stop();
    for (const response of [await approve(tree.head), await reject("直してください")]) {
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: "runner_unavailable" } });
    }
    expect(f.events()).toEqual(before);
  });

  it("差し戻しの全文を元のセッションへ1回届けて設計待ちに戻す", async () => {
    const tree = await f.prepare();
    const empty = await reject("  ");
    expect(empty.status).toBe(400);
    const response = await f.link.call("POST", "/flow/issues/issue/design/reject", {
      text: "期限を設定から変えたい",
      attachment: "在庫のテストも追加する",
    });
    expect(response._unsafeUnwrap()).toEqual({ status: 202, body: { delivered_stock_ids: [] } });
    expect(f.state()).toBe("design");
    expect(f.runner.runtime.store.get("design")).toMatchObject({
      cwd: tree.path,
      sessionId: "design-session",
    });
    expect(
      f.runner.runtime.store.events("design").filter(({ type }) => type === "user_message"),
    ).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          text: "設計レビューで差し戻されました。次の指摘に沿って設計を直し、コミットしてから report_design で報告してください。報告の rejection_reasons には、それぞれの指摘をどの種類の問題と見たかを入れてください\n\n在庫のテストも追加する\n\n期限を設定から変えたい",
          origin: "developer",
        }),
      }),
    ]);
    expect(await read()).toMatchObject({
      state: "design",
      status: "designing",
      headCommit: tree.head,
    });
    expect((await reject("二度目")).status).toBe(409);
  });

  it("差し戻された設計を AI が報告し直すと、指摘を分けた理由の分類が設計の完了の記録に残る", async () => {
    const reasons = [
      { category: "requirement_missed", summary: "並べ替えが無い" },
      { category: "unclear", summary: "判断の材料が無い" },
    ] as const;
    f.runner.runtime.options.agent = new ScriptedAgent({
      rules: [
        {
          match: "^設計レビューで差し戻されました",
          steps: [
            {
              tool: "mcp__sukuna__report_design",
              input: { number: 42, policy: "直した", checks: [], rejection_reasons: reasons },
            },
            { end: "success" },
          ],
        },
      ],
      fallback: [{ end: "success" }],
    });
    const tree = (await f.worktree())._unsafeUnwrap();
    f.git.commit(tree.path, "design", { "design.md": "first\nnew\nlast\n" });
    const first = await f.runner.design.submit("issue", "design", {
      policy: "在庫を先に確保する",
      checks: [],
      rejection_reasons: [...reasons],
    });
    expect(first.isOk()).toBe(true);
    expect((await reject("並べ替えも入れてください")).status).toBe(202);
    await expect.poll(() => f.state()).toBe("design_review");
    expect(
      f
        .events()
        .filter(({ type }) => type === "design_submitted")
        .map(({ payload }) => designSubmittedSchema.parse(payload).rejectionReasons),
    ).toEqual([null, reasons]);
  });

  it.each([
    ["差し戻しの後にすでに報告し直している", "design_submitted", {}],
    [
      "差し戻しの後に精査から設計を始め直した",
      "state_changed",
      { from: "triage", to: "design", stopReason: null, detail: null, cause: "triage_reported" },
    ],
  ])("%s設計の報告では、理由の分類を写さない", async (_, type, payload) => {
    const tree = (await f.worktree())._unsafeUnwrap();
    f.git.commit(tree.path, "design", { "design.md": "first\nnew\nlast\n" });
    f.db
      .insert(issueEvents)
      .values([
        { issueId: "issue", seq: 1, type: "design_rejected", payload: {}, createdAt: 1 },
        { issueId: "issue", seq: 2, type, payload, createdAt: 2 },
      ])
      .run();
    const submitted = await f.runner.design.submit("issue", "design", {
      policy: "在庫を先に確保する",
      checks: [],
      rejection_reasons: [{ category: "scope", summary: "範囲が広い" }],
    });
    expect(submitted.isOk()).toBe(true);
    expect(designSubmittedSchema.parse(f.events().at(-1)?.payload).rejectionReasons).toBeNull();
  });

  it("差し戻しの後に停止中から設計待ちへ戻った設計の報告では、理由の分類を写す", async () => {
    const tree = (await f.worktree())._unsafeUnwrap();
    f.git.commit(tree.path, "design", { "design.md": "first\nnew\nlast\n" });
    const resumed = { from: "stopped", to: "design", stopReason: null, detail: null };
    f.db
      .insert(issueEvents)
      .values([
        { issueId: "issue", seq: 1, type: "design_rejected", payload: {}, createdAt: 1 },
        {
          issueId: "issue",
          seq: 2,
          type: "state_changed",
          payload: { ...resumed, cause: "agent_resumed" },
          createdAt: 2,
        },
      ])
      .run();
    const reasons = [{ category: "scope", summary: "範囲が広い" }] as const;
    const submitted = await f.runner.design.submit("issue", "design", {
      policy: "在庫を先に確保する",
      checks: [],
      rejection_reasons: [...reasons],
    });
    expect(submitted.isOk()).toBe(true);
    expect(designSubmittedSchema.parse(f.events().at(-1)?.payload).rejectionReasons).toEqual(
      reasons,
    );
  });

  it("理由の分類を持たない、この機能より前の設計の完了の記録からも、方針と差分を返す", async () => {
    const tree = await f.prepare();
    const record = f.events().find(({ type }) => type === "design_submitted")!;
    const { rejectionReasons: _, ...older } = record.payload as Record<string, unknown>;
    f.db
      .update(issueEvents)
      .set({ payload: older })
      .where(and(eq(issueEvents.issueId, "issue"), eq(issueEvents.seq, record.seq)))
      .run();
    expect(await read()).toMatchObject({
      status: "reviewing",
      policy: "在庫を先に確保する",
      headCommit: tree.head,
      files: [expect.objectContaining({ path: "design.md", status: "modified" })],
    });
  });

  it.each([
    { title: "在庫", pr: 1, merged: true },
    { title: "在庫 未merge", pr: 2, merged: false },
  ])(
    "PR #$pr を作って同じ会話に依頼し、merge 済みかで結果を分ける",
    async ({ title, pr, merged }) => {
      f.options({ usesGithub: true, designMergeMode: "pr" });
      f.db.update(issues).set({ title }).where(eq(issues.id, "issue")).run();
      const tree = await f.prepare();
      const response = await approve(tree.head);
      expect(response.status).toBe(202);
      await f.runner.design.drain();
      expect(f.state()).toBe("design");
      const url = `https://github.com/example/design/pull/${pr}`;
      const originLookup = {
        args: ["repo", "view", "--json", "nameWithOwner,url", "--", f.remote],
        cwd: f.repository,
      };
      expect(f.ghCalls()).toEqual([
        originLookup,
        originLookup,
        {
          args: [
            "pr",
            "create",
            "--repo",
            "github.com/example/design",
            "--base",
            "main",
            "--head",
            tree.branch,
            "--title",
            `設計: #42 ${title}`,
            "--body-file",
            "-",
          ],
          cwd: f.repository,
          stdin: "## 修正方針\n\n在庫を先に確保する\n\n## AI が確かめたい点\n\n- 期限は30分?",
        },
        {
          args: [
            "pr",
            "view",
            url,
            "--json",
            "url,state,baseRefName,headRefName,headRefOid,isCrossRepository,headRepository,mergeCommit",
          ],
          cwd: f.repository,
        },
      ]);
      expect(f.git.remoteHeadOf(f.repository, tree.branch)).toBe(tree.head);
      expect(await read()).toMatchObject({
        status: "merging_pr",
        reflection: { mode: "pr", prUrl: url },
      });
      expect(
        f.runner.runtime.store.events("design").filter(({ type }) => type === "user_message"),
      ).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({
            origin: "flow",
            text: `設計書の PR ${url} は承認済みです。CI が通るのを待ち、リポジトリで許された方法で merge してください。設計書の中身は変えないでください。merge できないときは理由を書いて終えてください`,
          }),
        }),
      ]);
      expect(f.events().at(-1)).toMatchObject({
        type: "ai_started",
        payload: { kind: "design", conversationId: "design", reason: "design_pr_merge" },
      });
      await expect.poll(() => f.runner.runtime.store.get("design")?.runState).toBe("idle");
      expect(
        (await f.runner.design.completePr("issue", "CIの失敗で止まりました\n追加の説明")).isOk(),
      ).toBe(true);
      if (merged) {
        expect(f.state()).toBe("ready");
        expect(existsSync(tree.path)).toBe(true);
        expect(await read()).toMatchObject({
          status: "approved",
          reflection: { mode: "pr", prUrl: url, reflectedCommit: "a".repeat(40) },
        });
      } else {
        expect(f.events().at(-1)).toMatchObject({
          type: "state_changed",
          payload: {
            to: "stopped",
            stopReason: "failed",
            cause: "design_pr_not_merged",
            detail: "CIの失敗で止まりました",
          },
        });
        expect(existsSync(tree.path)).toBe(true);
        expect(await read()).toMatchObject({
          state: "stopped",
          status: "merge_failed",
          reflection: { mode: "pr", prUrl: url },
        });
      }
    },
  );

  it("自動処理の一時停止中はPRを作ってもmergeの指示を保留する", async () => {
    f.options({ usesGithub: true, designMergeMode: "pr", flowPaused: true });
    const tree = await f.prepare();
    expect((await approve(tree.head)).status).toBe(202);
    await f.runner.design.drain();
    expect(await read()).toMatchObject({ status: "merging_pr" });
    expect(f.runner.runtime.store.events("design")).toEqual([]);
    expect(f.events().filter(({ type }) => type === "ai_started")).toEqual([]);
  });

  it("最初の承認が反映中は二度目の承認と差し戻しを拒否する", async () => {
    const tree = await f.prepare();
    const entered = deferred();
    const release = deferred();
    f.git.before("design.reflect", async () => {
      entered.resolve();
      await release.promise;
    });
    try {
      expect((await approve(tree.head)).status).toBe(202);
      await entered.promise;
      expect(await read()).toMatchObject({ state: "design_review", status: "reflecting" });
      expect((await approve(tree.head)).status).toBe(409);
      expect((await reject("差し戻す")).status).toBe(409);
      const direct = await f.link.call("POST", "/flow/issues/issue/design/reject", {
        text: "差し戻す",
      });
      expect(direct._unsafeUnwrap().status).toBe(409);
      expect(f.events().filter(({ type }) => type === "design_approved")).toHaveLength(1);
    } finally {
      release.resolve();
    }
    await f.runner.design.drain();
    expect(f.state()).toBe("ready");
    expect(f.runner.runtime.store.events("design")).toEqual([]);
  });

  it("設計を報告した番がまだ動いていても、承認で実行を閉じ、作業場所は残す", async () => {
    f.runner.runtime.options.agent = new ScriptedAgent({ rules: [], fallback: [{ hold: true }] });
    const tree = (await f.worktree())._unsafeUnwrap();
    expect(
      (
        await f.runner.runtime.send("design", { text: "設計を作る", images: [], origin: "flow" })
      ).isOk(),
    ).toBe(true);
    await expect.poll(() => f.runner.runtime.store.get("design")?.runState).toBe("working");
    expect((await f.submit()).isOk()).toBe(true);
    expect((await approve(f.git.head(tree.path))).status).toBe(202);
    await f.runner.design.drain();
    expect(f.runner.runtime.executions.has("design")).toBe(false);
    expect(f.runner.runtime.store.get("design")).toMatchObject({
      cwd: tree.path,
      worktreeId: tree.id,
    });
    expect(existsSync(tree.path)).toBe(true);
  });

  it("取り下げが成功すると設計のworktreeを残したことを記録する", async () => {
    const tree = await f.prepare(false);
    const response = await f.request("/api/issues/issue/withdraw", "POST");
    expect(response.status).toBe(200);
    expect(f.state()).toBe("withdrawn");
    await f.runner.design.drain();
    expect(existsSync(tree.path)).toBe(true);
    expect(f.events().at(-1)).toMatchObject({
      type: "worktree_kept",
      payload: { worktreeId: tree.id, path: tree.path },
    });
  });

  it("作業場所が汚れている場合は取り下げ後も残し、未コミットのファイルの数を記録する", async () => {
    const tree = await f.prepare(false);
    f.git.edit(tree.path, "uncommitted.md", "未コミット");
    const response = await f.request("/api/issues/issue/withdraw", "POST");
    expect(response.status).toBe(200);
    await f.runner.design.drain();
    expect(existsSync(join(tree.path, "uncommitted.md"))).toBe(true);
    expect(f.events().at(-1)).toEqual(
      expect.objectContaining({
        type: "worktree_kept",
        payload: { worktreeId: tree.id, path: tree.path, uncommittedFiles: 1, unpushedCommits: 0 },
      }),
    );
  });

  it("設計のworktreeを作れなければ会話とissueに停止を記録する", async () => {
    f.git.renameBranch(f.repository, "main", "renamed");
    const result = await f.worktree();
    expect(result.isErr()).toBe(true);
    expect(f.state()).toBe("stopped");
    expect(f.worktrees()).toEqual([expect.objectContaining({ removedAt: expect.any(Number) })]);
    expect(f.events().at(-1)).toMatchObject({
      type: "state_changed",
      payload: { to: "stopped", stopReason: "failed", cause: "worktree_failed" },
    });
    expect(f.runner.runtime.store.events("design")).toEqual([
      expect.objectContaining({
        type: "stopped",
        payload: {
          reason: "error",
          detail: expect.stringContaining("設計の worktree を作れませんでした"),
          tasks_stopped: true,
        },
      }),
    ]);
  });

  it("別オリジンからの承認は拒否する", async () => {
    const tree = await f.prepare();
    const before = f.events();
    expect(
      (
        await f.request(
          `${path}/approve`,
          "POST",
          { headCommit: tree.head },
          "https://other.example.invalid",
        )
      ).status,
    ).toBe(401);
    expect(f.events()).toEqual(before);
  });
});
