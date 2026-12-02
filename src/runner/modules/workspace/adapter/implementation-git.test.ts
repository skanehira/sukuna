import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { ScriptedGh } from "../../../../shared/gh/scripted-gh";
import { ScriptedGit } from "../../../../test/scripted-git";
import { createImplementationGit } from "./git-cli";

const offline = () =>
  new ScriptedGh({ responses: [], fallback: { stdout: "", stderr: "offline", exit_code: 1 } });

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "sukuna-implementation-git-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it("インデックスの一覧から、サブモジュールの gitlink のパスだけを読む", async () => {
  const git = new ScriptedGit([
    {
      match: /ls-files --stage -z$/,
      stdout:
        "100644 587be6b4c3f93f93c489c0111bba5596147a26cb 0\ta.txt\0" +
        "160000 1469341ee3f27816b3427dee2982bf0402449ed9 0\tvendor/payload\0",
    },
  ]);

  const links = await createImplementationGit(git, offline()).gitlinks(
    "/repo",
    "/repo/.git/worktrees/issue-42",
    "/repo/.claude/worktrees/issue-42",
  );

  expect(links).toEqual(["vendor/payload"]);
  expect(git.calls.map(({ args }) => args)).toEqual([
    [
      "--git-dir",
      "/repo/.git/worktrees/issue-42",
      "--work-tree",
      "/repo/.claude/worktrees/issue-42",
      "ls-files",
      "--stage",
      "-z",
    ],
  ]);
});

it("worktree add の直後に同じパスへ別の worktree が作り直されると、所有を記録せずに失敗する", async () => {
  const project = join(root, "project");
  const common = join(project, ".git");
  const path = join(project, ".claude/worktrees/issue-42");
  const registration = join(common, "worktrees", "issue-42");
  mkdirSync(common, { recursive: true });
  const git = new ScriptedGit([
    { match: /^rev-parse --git-common-dir$/, stdout: `${common}\n` },
    {
      match: /^worktree add -b sukuna\/issue-42 /,
      after: () => {
        renameSync(path, join(project, "parked"));
        mkdirSync(path);
        mkdirSync(registration, { recursive: true });
        writeFileSync(join(registration, "gitdir"), `${join(path, ".git")}\n`);
        writeFileSync(join(path, ".git"), `gitdir: ${registration}\n`);
      },
    },
  ]);

  const created = await createImplementationGit(git, offline()).createOwned(
    project,
    path,
    "sukuna/issue-42",
    "main",
  );

  expect(created._unsafeUnwrapErr()).toEqual({
    message: "記録した worktree の同一性を確認できませんでした",
  });
});
