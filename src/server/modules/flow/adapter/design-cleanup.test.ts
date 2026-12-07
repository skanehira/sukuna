import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { conversations, worktrees } from "../../../../shared/db/schema";
import { designFixture } from "../design-test-support";

describe("設計の作業場所の片付け", () => {
  const f = designFixture();

  it("取り下げの片付けは登録とフォルダを外部で削除した場合に該当する作業場所だけを処理する", async () => {
    const tree = await f.prepare(false);
    const spare = join(f.home, "other-worktree");
    f.git.addWorktree(f.repository, spare, { branch: "other-branch", start: "main" });
    rmSync(spare, { recursive: true });
    f.db
      .insert(worktrees)
      .values({
        id: "other-id",
        projectId: "project",
        path: spare,
        branch: "other-branch",
        origin: "user",
      })
      .run();
    f.db
      .insert(conversations)
      .values({
        id: "other-conversation",
        projectId: "project",
        kind: "chat",
        cwd: spare,
        worktreeId: "other-id",
        lastActivityAt: 1,
      })
      .run();

    f.db
      .insert(conversations)
      .values({
        id: "same-path-different-id",
        projectId: "project",
        kind: "chat",
        cwd: tree.path,
        worktreeId: "other-id",
      })
      .run();

    f.git.removeWorktree(tree.path);

    expect((await f.request("/api/issues/issue/withdraw", "POST")).status).toBe(200);
    await f.runner.design.drain();
    await expect.poll(() => f.events().at(-1)?.type).toMatch(/^worktree_(?:kept|removed)$/);
    expect(f.state()).toBe("withdrawn");

    const listed = f.git.worktreePaths(f.repository);
    expect(listed).toContain(spare);
    expect(f.runner.runtime.store.get("other-conversation")).toMatchObject({
      cwd: spare,
      worktreeId: "other-id",
    });
    expect(f.git.branchHead(f.repository, tree.branch)).toBe(tree.head);
    expect(f.runner.runtime.store.get("same-path-different-id")).toMatchObject({
      cwd: tree.path,
      worktreeId: "other-id",
    });
    expect(existsSync(tree.path)).toBe(false);
    expect(listed).not.toContain(tree.path);
    expect(f.events().at(-1)).toMatchObject({
      type: "worktree_removed",
      payload: { worktreeId: tree.id, retainedBranch: tree.branch },
    });
    expect(f.worktrees()).toMatchObject([{ id: tree.id, removedAt: expect.any(Number) }]);
    expect(f.runner.runtime.store.get("design")).toMatchObject({
      cwd: f.repository,
      worktreeId: null,
    });
  });

  it.each(["正常", "一覧", "状態"] as const)(
    "取り下げ後の Git 確認 %s の結果を記録し、失敗だけ知らせる",
    async (failure) => {
      const tree = (await f.worktree())._unsafeUnwrap();
      if (failure === "一覧") f.git.failUntilCleared("list", "fatal: bad config line 1");
      if (failure === "状態")
        f.git.failUntilCleared("status", "fatal: not a git repository: missing-worktree-metadata");
      try {
        expect((await f.request("/api/issues/issue/withdraw", "POST")).status).toBe(200);
        await f.runner.design.drain();

        expect(f.state()).toBe("withdrawn");
        expect(existsSync(tree.path)).toBe(true);
        expect(f.events().at(-1)).toMatchObject({
          type: "worktree_kept",
          payload: { worktreeId: tree.id },
        });
        const errors = () =>
          f.changes.filter((entry) => entry.kind === "notice" && entry.level === "error");
        if (failure !== "正常") {
          await expect.poll(errors).toEqual([
            expect.objectContaining({
              issue_id: "issue",
              message: expect.stringContaining("作業場所を確認できませんでした"),
            }),
          ]);
          expect(f.errorLogs).toHaveLength(1);
        } else {
          expect(errors()).toEqual([]);
          expect(f.errorLogs).toEqual([]);
        }
      } finally {
        f.git.clearFailures();
      }
    },
  );
});
