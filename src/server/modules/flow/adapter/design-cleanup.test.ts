import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { conversations, worktrees } from "../../../../shared/db/schema";
import { designFixture } from "../design-test-support";

describe("設計の作業場所の片付け", () => {
  const f = designFixture({ fakeGit: true });
  const approve = (headCommit: string) =>
    f.request("/api/issues/issue/design/approve", "POST", { headCommit });

  it.each([
    "まだ登録とフォルダがある",
    "登録とフォルダを外部で削除",
    "フォルダのみ消失",
    "同じパスを別ブランチで再利用",
  ] as const)("%s の場合に該当する作業場所だけを処理する", async (scenario) => {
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

    const replaced = scenario === "同じパスを別ブランチで再利用";
    if (scenario === "登録とフォルダを外部で削除" || replaced) f.git.removeWorktree(tree.path);
    if (scenario === "フォルダのみ消失") rmSync(tree.path, { recursive: true });
    if (replaced)
      f.git.addWorktree(f.repository, tree.path, {
        branch: "developer-replacement",
        start: "main",
      });

    expect((await approve(tree.head)).status).toBe(202);
    await f.runner.design.drain();

    expect(f.state()).toBe("ready");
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
    if (scenario !== "登録とフォルダを外部で削除") {
      expect(existsSync(tree.path)).toBe(scenario !== "フォルダのみ消失");
      expect(listed).toContain(tree.path);
      if (replaced) expect(f.git.currentBranch(tree.path)).toBe("developer-replacement");
      expect(f.events().at(-1)).toMatchObject({
        type: "worktree_kept",
        payload: { worktreeId: tree.id },
      });
      expect(f.worktrees()).toMatchObject([{ id: tree.id, removedAt: null }]);
    } else {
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
    }
  });

  it.each(["更新", "別のworktreeで開く"] as const)(
    "片付け後に設計ブランチを%s操作を守る",
    async (action) => {
      const tree = await f.prepare();
      const developer = f.git.commitObject(f.git.head(f.repository), "developer notes", {
        "notes.md": "reviewer work\n",
      });
      f.git.branch(f.repository, "developer-change", developer);

      expect((await approve(tree.head)).status).toBe(202);
      await f.runner.design.drain();
      f.git.removeWorktree(tree.path);

      if (action === "更新") {
        f.git.branch(f.repository, tree.branch, developer);
        expect(f.git.branchHead(f.repository, tree.branch)).toBe(developer);
      } else {
        const other = join(f.home, "reused-design");
        f.git.addWorktree(f.repository, other, { branch: tree.branch });
        expect(f.git.head(other)).toBe(tree.head);
      }
      expect(f.events().at(-1)).toMatchObject({
        type: "worktree_kept",
        payload: { worktreeId: tree.id },
      });
      expect(existsSync(tree.path)).toBe(false);
    },
  );

  it("Git 一覧の取得直後に同じパスを差し替えても新しい作業場所を保つ", async () => {
    const tree = await f.prepare(false);
    let replaced = false;
    f.git.after("list", () => {
      if (replaced) return;
      replaced = true;
      f.git.removeWorktree(tree.path);
      f.git.addWorktree(f.repository, tree.path, {
        branch: "developer-replacement",
        start: "main",
      });
      writeFileSync(join(f.repository, ".git", "info", "exclude"), "local-scratch.txt\n");
      writeFileSync(join(tree.path, "local-scratch.txt"), "未追跡の開発者の作業");
    });

    expect((await approve(tree.head)).status).toBe(202);
    await f.runner.design.drain();

    expect(replaced).toBe(true);
    expect(f.state()).toBe("ready");
    expect(f.git.currentBranch(tree.path)).toBe("developer-replacement");
    expect(existsSync(join(tree.path, "local-scratch.txt"))).toBe(true);
    expect(f.events().at(-1)).toMatchObject({
      type: "worktree_kept",
      payload: { worktreeId: tree.id },
    });
  });

  it.each(["正常", "一覧", "状態", "未反映数"] as const)(
    "取り下げ後の Git 確認 %s の結果を記録し、失敗だけ知らせる",
    async (failure) => {
      const tree = (await f.worktree())._unsafeUnwrap();
      if (failure === "一覧") f.git.failUntilCleared("list", "fatal: bad config line 1");
      if (failure === "状態")
        f.git.failUntilCleared("status", "fatal: not a git repository: missing-worktree-metadata");
      if (failure === "未反映数")
        f.git.failUntilCleared("status", "fatal: bad revision 'refs/heads/main'");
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
