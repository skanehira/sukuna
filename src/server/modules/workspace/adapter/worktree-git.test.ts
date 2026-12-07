import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { ScriptedGh } from "../../../../shared/gh/scripted-gh";
import { ScriptedGit } from "../../../../test/scripted-git";
import { WORKTREE_CHANGED, WORKTREE_CONFLICT } from "../domain/worktree-ports";
import { createWorktreeGit } from "./git-cli";

const offline = () =>
  new ScriptedGh({ responses: [], fallback: { stdout: "", stderr: "offline", exit_code: 1 } });
const project = { id: "p", path: "/repo", defaultBranch: "main", usesGithub: false };

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "sukuna-worktree-git-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("worktree の git のアダプタ", () => {
  it("git の失敗は最初の fatal の行を worktree_failed にする", async () => {
    const git = new ScriptedGit([
      {
        match: /^worktree add/,
        stderr: "hint: retry\nfatal: add failed\nsecond line",
        exitCode: 1,
      },
    ]);

    const added = await createWorktreeGit(git, offline()).add("/repo", "/repo/t", "t", "main");

    expect(added._unsafeUnwrapErr()).toEqual({
      code: "worktree_failed",
      message: "fatal: add failed",
    });
  });

  it("新しいブランチは開始点を渡して作り、既存のブランチはそのまま開く", async () => {
    const git = new ScriptedGit([{ match: /^worktree add/ }, { match: /^worktree add/ }]);
    const port = createWorktreeGit(git, offline());

    await port.add("/repo", "/repo/a", "a", "refs/remotes/origin/main");
    await port.add("/repo", "/repo/b", "b", null);

    expect(git.calls.map(({ args }) => args)).toEqual([
      ["worktree", "add", "-b", "a", "/repo/a", "refs/remotes/origin/main"],
      ["worktree", "add", "/repo/b", "b"],
    ]);
  });

  it.each([
    {
      name: "ブランチを使う worktree がある",
      start: null,
      stderr: "fatal: 'b' is already checked out at '/repo/other'\n",
      exitCode: 128,
    },
    {
      name: "新しく作るブランチが既にある",
      start: "main",
      stderr: "Preparing worktree (new branch 'b')\nfatal: a branch named 'b' already exists\n",
      exitCode: 255,
    },
  ])("$name という git の失敗は競合にする", async ({ start, stderr, exitCode }) => {
    const git = new ScriptedGit([{ match: /^worktree add/, stderr, exitCode }]);

    const added = await createWorktreeGit(git, offline()).add("/repo", "/repo/b", "b", start);

    expect(added._unsafeUnwrapErr()).toEqual(WORKTREE_CONFLICT);
  });

  it("一覧は detached、ロックの理由、refs/heads/ を外したブランチ名を読む", async () => {
    const git = new ScriptedGit([
      {
        match: /^worktree list --porcelain -z$/,
        stdout: [
          "worktree /repo\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0",
          "worktree /repo/d\0HEAD 2222222222222222222222222222222222222222\0detached\0locked manual\0",
          "worktree /repo/l\0HEAD 3333333333333333333333333333333333333333\0branch refs/heads/heads/label\0locked\0",
          "",
        ].join("\0"),
      },
    ]);

    const listed = await createWorktreeGit(git, offline()).list("/repo");

    expect(listed._unsafeUnwrap()).toEqual([
      { path: "/repo", head: "1".repeat(40), branch: "main", locked: null },
      { path: "/repo/d", head: "2".repeat(40), branch: null, locked: "manual" },
      { path: "/repo/l", head: "3".repeat(40), branch: "heads/label", locked: "" },
    ]);
  });

  it("状態は改行を含むパスと名前の変更を 1 件ずつ数え、例は先頭 5 件に限り、status の後の HEAD で未 push を数える", async () => {
    const tree = join(root, "tree");
    mkdirSync(tree);
    const git = new ScriptedGit([
      {
        match: /^status --porcelain=v1 -z$/,
        stdout: "R  renamed\nfile.md\0README.md\0?? a\0?? b\0?? c\0?? d\0?? e\0?? f\0",
      },
      { match: /^rev-parse --verify HEAD$/, stdout: `${"b".repeat(40)}\n` },
      { match: /^symbolic-ref --quiet HEAD$/, stdout: "refs/heads/paths\n" },
      { match: /^rev-list /, stdout: `${"c".repeat(40)}\n` },
      {
        match: /^rev-parse --verify --quiet refs\/heads\/main\^\{commit\}$/,
        stdout: `${"d".repeat(40)}\n`,
      },
      { match: /^cherry /, stdout: `+ ${"c".repeat(40)}\n` },
      { match: /^rev-parse --show-object-format$/, stdout: "sha1\n" },
      {
        match: /^rev-parse --path-format=absolute --git-path objects$/,
        stdout: "/repo/.git/objects\n",
      },
      { match: /^init --bare /, stdout: "" },
      { match: /^merge-tree /, stdout: "", exitCode: 1 },
    ]);

    const status = await createWorktreeGit(git, offline()).status(project, {
      path: tree,
      head: "a".repeat(40),
      branch: "paths",
      locked: null,
    });

    expect({
      status: status._unsafeUnwrap(),
      counted: git.calls.find(({ args }) => args[0] === "rev-list"),
    }).toEqual({
      status: {
        uncommittedCount: 7,
        uncommittedSample: ["renamed\nfile.md", "a", "b", "c", "d"],
        unpushedCount: 1,
        missing: false,
        head: "b".repeat(40),
        branch: "paths",
      },
      counted: {
        args: ["rev-list", "b".repeat(40), "--not", "--remotes", "refs/heads/main"],
        cwd: "/repo",
      },
    });
  });

  it("一覧の git の失敗は空の一覧にせず、最初の fatal の行を返す", async () => {
    const git = new ScriptedGit([
      {
        match: /^worktree list --porcelain -z$/,
        stderr: "fatal: not a git repository\n",
        exitCode: 128,
      },
    ]);

    const listed = await createWorktreeGit(git, offline()).list("/repo");

    expect(listed._unsafeUnwrapErr()).toEqual({
      code: "worktree_failed",
      message: "fatal: not a git repository",
    });
  });

  it("未 push の数を数える git の失敗は 0 件にせず、状態の取得の失敗にする", async () => {
    const tree = join(root, "tree");
    mkdirSync(tree);
    const git = new ScriptedGit([
      { match: /^status --porcelain=v1 -z$/, stdout: "" },
      { match: /^rev-parse --verify HEAD$/, stdout: `${"b".repeat(40)}\n` },
      { match: /^symbolic-ref --quiet HEAD$/, stdout: "refs/heads/paths\n" },
      { match: /^rev-list /, stderr: "fatal: bad revision\n", exitCode: 128 },
    ]);

    const status = await createWorktreeGit(git, offline()).status(project, {
      path: tree,
      head: "a".repeat(40),
      branch: "paths",
      locked: null,
    });

    expect(status._unsafeUnwrapErr()).toEqual({
      code: "worktree_failed",
      message: "fatal: bad revision",
    });
  });

  it("ローカルの除外の設定に、既存の行を残して worktree の置き場所を 1 回だけ足す", async () => {
    mkdirSync(join(root, ".git/info"), { recursive: true });
    writeFileSync(join(root, ".git/info/exclude"), "other-pattern");
    const git = new ScriptedGit([
      { match: /^rev-parse --git-path info\/exclude$/, stdout: ".git/info/exclude\n" },
      { match: /^rev-parse --git-path info\/exclude$/, stdout: ".git/info/exclude\n" },
    ]);
    const port = createWorktreeGit(git, offline());

    await port.exclude(root);
    await port.exclude(root);

    expect(readFileSync(join(root, ".git/info/exclude"), "utf8")).toBe(
      "other-pattern\n.claude/worktrees/\n",
    );
  });

  it("ブランチの有無は refs/heads/ の完全な参照で確かめる", async () => {
    const git = new ScriptedGit([{ match: /^show-ref/, exitCode: 1 }]);

    const exists = await createWorktreeGit(git, offline()).branchExists("/repo", "label");

    expect({ exists: exists._unsafeUnwrap(), args: git.calls[0]!.args }).toEqual({
      exists: false,
      args: ["show-ref", "--verify", "--quiet", "refs/heads/label"],
    });
  });

  it("共通の git ディレクトリは作業場所からの相対パスを絶対パスにする", async () => {
    const git = new ScriptedGit([{ match: /^rev-parse --git-common-dir$/, stdout: ".git\n" }]);

    const common = await createWorktreeGit(git, offline()).commonDir("/repo");

    expect(common._unsafeUnwrap()).toBe("/repo/.git");
  });

  it.each([
    {
      name: "MERGED で HEAD が一致",
      stdout: '{"state":"MERGED","headRefOid":"h"}',
      exit: 0,
      heads: ["h"],
    },
    { name: "CLOSED", stdout: '{"state":"CLOSED","headRefOid":"h"}', exit: 0, heads: [] },
    { name: "壊れた JSON", stdout: "invalid json", exit: 0, heads: [] },
    { name: "gh の失敗", stdout: "", exit: 1, heads: [] },
  ])("PR の照合は $name なら $heads を返す", async ({ stdout, exit, heads }) => {
    const gh = new ScriptedGh({ responses: [], fallback: { stdout, exit_code: exit } });

    const merged = await createWorktreeGit(new ScriptedGit([]), gh).mergedPrHeads("/repo", [
      "https://github.com/test/repo/pull/1",
    ]);

    expect({ merged, args: gh.calls.map((call) => call.args) }).toEqual({
      merged: heads,
      args: [["pr", "view", "https://github.com/test/repo/pull/1", "--json", "state,headRefOid"]],
    });
  });

  describe("削除の間の参照の保護", () => {
    function protectingGit(head: string, branch: string | null) {
      return new ScriptedGit([
        { match: /^rev-parse --git-path HEAD$/, stdout: ".git/worktrees/t/HEAD\n" },
        ...(branch
          ? [
              {
                match: /^rev-parse --git-path refs\/heads\//,
                stdout: `.git/refs/heads/${branch}\n`,
              },
            ]
          : []),
        { match: /^rev-parse --verify HEAD$/, stdout: `${head}\n` },
        branch
          ? { match: /^symbolic-ref --quiet HEAD$/, stdout: `refs/heads/${branch}\n` }
          : { match: /^symbolic-ref --quiet HEAD$/, exitCode: 1 },
      ]);
    }

    it("worktree の HEAD とブランチの参照にロックのファイルを置き、解放で消す", async () => {
      const port = createWorktreeGit(protectingGit("h", "guarded"), offline());

      const held = (
        await port.protect({ ...project, path: root }, { path: root, head: "h", branch: "guarded" })
      )._unsafeUnwrap();
      const during = [
        existsSync(join(root, ".git/worktrees/t/HEAD.lock")),
        existsSync(join(root, ".git/refs/heads/guarded.lock")),
      ];
      await held.release();

      expect({
        during,
        after: [
          existsSync(join(root, ".git/worktrees/t/HEAD.lock")),
          existsSync(join(root, ".git/refs/heads/guarded.lock")),
        ],
      }).toEqual({ during: [true, true], after: [false, false] });
    });

    it("detached の worktree ではブランチの参照をロックしないので、ブランチのロックが外にあっても守れる", async () => {
      mkdirSync(join(root, ".git/refs/heads"), { recursive: true });
      writeFileSync(join(root, ".git/refs/heads/branch-locked.lock"), "external lock");
      const port = createWorktreeGit(protectingGit("h", null), offline());

      const held = await port.protect(
        { ...project, path: root },
        { path: root, head: "h", branch: null },
      );
      await held._unsafeUnwrap().release();

      expect(readFileSync(join(root, ".git/refs/heads/branch-locked.lock"), "utf8")).toBe(
        "external lock",
      );
    });

    it("ロックを置いた後の HEAD が検査のときと違えば、ロックを外して状態の変化を返す", async () => {
      const port = createWorktreeGit(protectingGit("moved", "guarded"), offline());

      const held = await port.protect(
        { ...project, path: root },
        { path: root, head: "h", branch: "guarded" },
      );

      expect({
        error: held._unsafeUnwrapErr(),
        lock: existsSync(join(root, ".git/refs/heads/guarded.lock")),
      }).toEqual({ error: WORKTREE_CHANGED, lock: false });
    });
  });
});
