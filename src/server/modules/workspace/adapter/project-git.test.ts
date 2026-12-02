import { describe, expect, it } from "vite-plus/test";
import { ScriptedGit } from "../../../../test/scripted-git";
import { createProjectGit } from "./git-cli";

describe("プロジェクトの git のアダプタ", () => {
  it("リポジトリの外では、指定したパスを添えてリポジトリではないと返す", async () => {
    const git = new ScriptedGit([
      {
        match: /^rev-parse --show-toplevel$/,
        stderr: "fatal: not a git repository",
        exitCode: 128,
      },
    ]);

    const located = await createProjectGit(git).locate("/home/user");

    expect(located._unsafeUnwrapErr()).toEqual({
      code: "not_a_repository",
      message: "Git のリポジトリではありません: /home/user。リポジトリのパスを指定してください",
    });
  });

  it("別の作業場所では、worktree の一覧の先頭をリポジトリ本体として返す", async () => {
    const git = new ScriptedGit([
      { match: /^rev-parse --show-toplevel$/, stdout: "/home/user/separate\n" },
      {
        match: /^rev-parse --path-format=absolute --git-dir$/,
        stdout: "/home/user/shop/.git/worktrees/separate\n",
      },
      {
        match: /^rev-parse --path-format=absolute --git-common-dir$/,
        stdout: "/home/user/shop/.git\n",
      },
      {
        match: /^worktree list --porcelain -z$/,
        stdout:
          "worktree /home/user/shop\0HEAD abc\0branch refs/heads/main\0\0worktree /home/user/separate\0HEAD abc\0branch refs/heads/feature\0\0",
      },
    ]);

    const located = await createProjectGit(git).locate("/home/user/separate/src");

    expect(located._unsafeUnwrap()).toEqual({
      path: "/home/user/separate",
      repositoryPath: "/home/user/shop",
    });
  });

  it("GitHub を使うときは、実在する origin/HEAD の指すブランチを既定にする", async () => {
    const git = new ScriptedGit([
      {
        match: /^symbolic-ref --quiet refs\/remotes\/origin\/HEAD$/,
        stdout: "refs/remotes/origin/trunk\n",
      },
      { match: /^show-ref --verify --quiet refs\/remotes\/origin\/trunk$/ },
      {
        match: /^rev-parse --verify --quiet refs\/remotes\/origin\/trunk\^\{commit\}$/,
        stdout: "abc\n",
      },
    ]);

    const branch = await createProjectGit(git).defaultBranch("/repo", true);

    expect(branch._unsafeUnwrap()).toBe("trunk");
  });

  it("origin/HEAD が消えた参照を指すときは、本体のローカルの HEAD を既定にする", async () => {
    const git = new ScriptedGit([
      {
        match: /^symbolic-ref --quiet refs\/remotes\/origin\/HEAD$/,
        stdout: "refs/remotes/origin/old\n",
      },
      { match: /^show-ref --verify --quiet refs\/remotes\/origin\/old$/, exitCode: 1 },
      { match: /^symbolic-ref --quiet HEAD$/, stdout: "refs/heads/main\n" },
    ]);

    const branch = await createProjectGit(git).defaultBranch("/repo", true);

    expect(branch._unsafeUnwrap()).toBe("main");
  });

  it("GitHub を使わないときは origin/HEAD を読まずにローカルの HEAD を既定にする", async () => {
    const git = new ScriptedGit([
      { match: /^symbolic-ref --quiet HEAD$/, stdout: "refs/heads/main\n" },
    ]);

    const branch = await createProjectGit(git).defaultBranch("/repo", false);

    expect({ branch: branch._unsafeUnwrap(), calls: git.calls.length }).toEqual({
      branch: "main",
      calls: 1,
    });
  });

  it("GitHub を使わないときは、origin にだけあるブランチを手元に無いとする", async () => {
    const git = new ScriptedGit([
      { match: /^show-ref --verify --quiet refs\/heads\/release$/, exitCode: 1 },
    ]);

    expect(await createProjectGit(git).hasBranch("/repo", "release", false)).toBe(false);
  });

  it("GitHub を使うときは、origin のブランチも手元にあるとする", async () => {
    const git = new ScriptedGit([
      { match: /^show-ref --verify --quiet refs\/heads\/release$/, exitCode: 1 },
      { match: /^show-ref --verify --quiet refs\/remotes\/origin\/release$/ },
      {
        match: /^rev-parse --verify --quiet refs\/remotes\/origin\/release\^\{commit\}$/,
        stdout: "abc\n",
      },
    ]);

    expect(await createProjectGit(git).hasBranch("/repo", "release", true)).toBe(true);
  });

  it("コミットを指さないブランチ名を手元に無いとする", async () => {
    const git = new ScriptedGit([
      { match: /^show-ref --verify --quiet refs\/heads\/main\^\{commit\}$/, exitCode: 1 },
    ]);

    expect(await createProjectGit(git).hasBranch("/repo", "main^{commit}", false)).toBe(false);
  });

  it("origin の URL を末尾の改行を除いて返す", async () => {
    const git = new ScriptedGit([
      { match: /^remote get-url origin$/, stdout: "git@github.com:example/shop.git\n" },
    ]);

    expect(await createProjectGit(git).origin("/repo")).toBe("git@github.com:example/shop.git");
  });
});
