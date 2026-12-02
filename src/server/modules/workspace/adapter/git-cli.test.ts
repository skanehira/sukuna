import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createClosingGitCli,
  createGitCli as serverGit,
  createPrGitCli,
  createProjectGit,
  createWorktreeGit,
} from "./git-cli";
import { createGitCli as runnerGit } from "../../../../runner/modules/workspace/adapter/git-cli";
describe.each([
  ["server", serverGit],
  ["runner", runnerGit],
] as const)("%s の git の土台", (_, createGit) => {
  it("実行の口を差し替えると引数と作業場所を渡す", async () => {
    const calls: unknown[] = [];
    const git = createGit({
      run: (args, opts) => {
        calls.push({ args, opts });
        return Promise.resolve({ stdout: "ok", stderr: "", exitCode: 0 });
      },
    });
    expect(await git.run(["status", "--short"], { cwd: "/repo" })).toEqual({
      stdout: "ok",
      stderr: "",
      exitCode: 0,
    });
    expect(calls).toEqual([{ args: ["status", "--short"], opts: { cwd: "/repo" } }]);
  });
  it("実物で一時リポジトリのルートを返す", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "sukuna-git-")));
    const git = createGit();
    try {
      expect((await git.run(["init", "--quiet"], { cwd: dir })).exitCode).toBe(0);
      expect(await git.run(["rev-parse", "--show-toplevel"], { cwd: dir })).toEqual({
        stdout: `${dir}\n`,
        stderr: "",
        exitCode: 0,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("画面のサーバーの git のアダプタ (本物の git)", () => {
  let root: string;
  const run = (cwd: string, args: string[], date?: string) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        ...(date
          ? { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }
          : {}),
      },
    ).trim();
  const offlineGh = { run: async () => ({ stdout: "", stderr: "offline", exitCode: 1 }) };
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "sukuna-server-git-")));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("ブランチの有無は、手元のブランチと GitHub を使うときの origin のブランチを、コミットを指す参照として確かめる", async () => {
    const remote = join(root, "remote.git");
    const project = join(root, "project");
    const publisher = join(root, "publisher");
    run(root, ["init", "-q", "--bare", "-b", "main", remote]);
    run(root, ["clone", "-q", remote, publisher]);
    run(publisher, ["commit", "-q", "--allow-empty", "-m", "base"]);
    run(publisher, ["push", "-q", "origin", "main", "main:refs/heads/remote-only"]);
    run(root, ["clone", "-q", remote, project]);
    const projectGit = createProjectGit(serverGit());

    const found = {
      local: await projectGit.hasBranch(project, "main", false),
      remoteWithGithub: await projectGit.hasBranch(project, "remote-only", true),
      remoteWithoutGithub: await projectGit.hasBranch(project, "remote-only", false),
      missing: await projectGit.hasBranch(project, "missing", true),
    };

    expect(found).toEqual({
      local: true,
      remoteWithGithub: true,
      remoteWithoutGithub: false,
      missing: false,
    });
  });

  it("fetch は origin の既定ブランチを取り込み、リモートの追跡ブランチを進める", async () => {
    const remote = join(root, "remote.git");
    const project = join(root, "project");
    const publisher = join(root, "publisher");
    run(root, ["init", "-q", "--bare", "-b", "main", remote]);
    run(root, ["clone", "-q", remote, project]);
    run(project, ["commit", "-q", "--allow-empty", "-m", "base"]);
    run(project, ["push", "-q", "origin", "main"]);
    run(root, ["clone", "-q", remote, publisher]);
    run(publisher, ["commit", "-q", "--allow-empty", "-m", "remote only"]);
    run(publisher, ["push", "-q", "origin", "main"]);

    const fetched = await createWorktreeGit(serverGit(), offlineGh).fetch(project, "main");

    expect({
      fetched: fetched.isOk(),
      tracking: run(project, ["rev-parse", "refs/remotes/origin/main"]),
    }).toEqual({ fetched: true, tracking: run(publisher, ["rev-parse", "HEAD"]) });
  });

  it("実装のブランチの差分は、既定ブランチとの分岐点からのファイルの変更を読む", async () => {
    const project = join(root, "project");
    run(root, ["init", "-q", "-b", "main", project]);
    writeFileSync(join(project, "a.txt"), "first\nsecond\n");
    run(project, ["add", "a.txt"]);
    run(project, ["commit", "-q", "-m", "base"]);
    run(project, ["switch", "-q", "-c", "impl"]);
    writeFileSync(join(project, "a.txt"), "first\nchanged\n");
    run(project, ["commit", "-q", "-am", "change"]);
    run(project, ["switch", "-q", "main"]);
    writeFileSync(join(project, "main.txt"), "main only\n");
    run(project, ["add", "main.txt"]);
    run(project, ["commit", "-q", "-m", "main only"]);

    const read = await createPrGitCli(serverGit()).read(project, "impl", "main");

    expect(read._unsafeUnwrap()).toEqual({
      branch: "impl",
      baseBranch: "main",
      headSha: run(project, ["rev-parse", "impl"]),
      files: [
        {
          path: "a.txt",
          status: "modified",
          binary: false,
          additions: 1,
          deletions: 1,
          hunks: [
            {
              oldStart: 1,
              oldLines: 2,
              newStart: 1,
              newLines: 2,
              lines: [" first", "-second", "+changed"],
            },
          ],
        },
      ],
    });
  });

  it("worktree prune はフォルダの無い worktree の登録を消す", async () => {
    const project = join(root, "project");
    const tree = join(root, "tree");
    run(root, ["init", "-q", "-b", "main", project]);
    run(project, ["commit", "-q", "--allow-empty", "-m", "base"]);
    run(project, ["worktree", "add", "-q", "-b", "tree", tree]);
    rmSync(tree, { recursive: true, force: true });
    const port = createWorktreeGit(serverGit(), offlineGh);

    const pruned = await port.prune(project);

    expect({
      pruned: pruned.isOk(),
      listed: (await port.list(project))._unsafeUnwrap().map(({ path }) => path),
    }).toEqual({ pruned: true, listed: [project] });
  });

  it.each([
    { label: "単調な履歴", clockRollback: false },
    { label: "コミッター時刻が一時的に戻った履歴", clockRollback: true },
  ])(
    "会話を閉じる前の要約は $label でも会話開始後のコミットを全件返す",
    async ({ clockRollback }) => {
      const project = join(root, "project");
      run(root, ["init", "-q", "-b", "topic", project]);
      run(project, ["commit", "-q", "--allow-empty", "-m", "確認用の変更"], "2026-03-01T12:01:00Z");
      if (clockRollback)
        run(
          project,
          ["commit", "-q", "--allow-empty", "-m", "時刻が戻った変更"],
          "2026-03-01T11:59:59Z",
        );
      run(project, ["commit", "-q", "--allow-empty", "-m", "新しい変更"], "2026-03-01T12:02:00Z");

      const summary = await createClosingGitCli(serverGit(), offlineGh)(
        project,
        { defaultBranch: "topic", usesGithub: false },
        Date.parse("2026-03-01T12:00:00Z"),
      );

      const commits = summary.outputs.commits;
      expect(commits?.ok && commits.items.map(({ subject }) => subject)).toEqual([
        "新しい変更",
        "確認用の変更",
      ]);
    },
  );

  it("会話を閉じる前の要約は、開始後のコミットを時計が戻った場合も時刻の新しい順に返す", async () => {
    const project = join(root, "project");
    run(root, ["init", "-q", "-b", "topic", project]);
    run(project, ["commit", "-q", "--allow-empty", "-m", "確認用の変更"], "2026-03-01T12:01:00Z");
    run(project, ["commit", "-q", "--allow-empty", "-m", "日時は新しい親"], "2026-03-01T12:02:00Z");
    run(
      project,
      ["commit", "-q", "--allow-empty", "-m", "日時が戻った先端"],
      "2026-03-01T12:01:30Z",
    );

    const summary = await createClosingGitCli(serverGit(), offlineGh)(
      project,
      { defaultBranch: "topic", usesGithub: false },
      Date.parse("2026-03-01T12:00:00Z"),
    );

    const commits = summary.outputs.commits;
    expect(commits?.ok && commits.items.map(({ subject }) => subject)).toEqual([
      "日時は新しい親",
      "日時が戻った先端",
      "確認用の変更",
    ]);
  });

  it("会話を閉じる前の要約は、上流があれば上流にないコミットを数える", async () => {
    const project = join(root, "project");
    run(root, ["init", "-q", "-b", "topic", project]);
    run(project, ["commit", "-q", "--allow-empty", "-m", "base"]);
    run(project, ["branch", "upstream"]);
    run(project, ["branch", "--set-upstream-to=upstream"]);
    run(project, ["commit", "-q", "--allow-empty", "-m", "変更1"]);
    run(project, ["commit", "-q", "--allow-empty", "-m", "変更2"]);

    const summary = await createClosingGitCli(serverGit(), offlineGh)(
      project,
      { defaultBranch: "topic", usesGithub: false },
      null,
    );

    expect(summary.remaining.unpushed).toEqual({ ok: true, count: 2, upstream: true });
  });
});
