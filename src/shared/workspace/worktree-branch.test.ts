import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, ok } from "neverthrow";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { FakeGit } from "../../test/fake-git";
import { removeWorktreeBranch } from "./worktree-branch";

let root: string;
let fake: FakeGit;
let project: { path: string; defaultBranch: string; usesGithub: boolean };
let worktree: { path: string; branch: string; branchCreated: boolean };

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "sukuna-worktree-branch-")));
  fake = new FakeGit();
  project = { path: join(root, "repo"), defaultBranch: "main", usesGithub: false };
  fake.init(project.path);
  worktree = {
    path: join(project.path, ".claude/worktrees/chat-1"),
    branch: "chat-1",
    branchCreated: true,
  };
  fake.addWorktree(project.path, worktree.path, { branch: "chat-1", start: "refs/heads/main" });
  fake.removeWorktree(worktree.path);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it.each([
  {
    label: "未 push の数を読めない",
    fail: () => fake.failNext("unpushedAt", "fatal: 数えられない"),
  },
  { label: "worktree の一覧を読めない", fail: () => fake.failNext("list", "fatal: 数えられない") },
  { label: "消す前の準備に失敗する", fail: () => {}, prepare: "fatal: 数えられない" },
])("$label ときは、ブランチを消さずに git の 1 行を添えて残す", async ({ fail, prepare }) => {
  fail();

  const outcome = await removeWorktreeBranch(fake.worktreePort(), project, worktree, {
    beforeDelete: async () => (prepare ? err({ message: prepare }) : ok(undefined)),
  });

  expect({ outcome, tip: fake.branchHead(project.path, "chat-1") }).toEqual({
    outcome: {
      removed: false,
      kept: { name: "chat-1", message: "ブランチを消せませんでした: fatal: 数えられない" },
    },
    tip: fake.branchHead(project.path, "main"),
  });
});
