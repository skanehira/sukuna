import { describe, expect, it } from "vite-plus/test";
import { ScriptedGit, type ScriptedGitResponse } from "../../../../test/scripted-git";
import { createClosingGitCli } from "../../workspace/adapter/git-cli";

const hash = "a".repeat(40);

function repository(
  overrides: {
    remote?: string;
    remoteResponse?: ScriptedGitResponse;
    status?: ScriptedGitResponse;
    upstream?: boolean;
    unpushed?: string;
  } = {},
) {
  return new ScriptedGit([
    { match: /^rev-parse --is-inside-work-tree$/, stdout: "true\n" },
    overrides.status ?? { match: /^status /, stdout: "?? unfinished.txt\0" },
    overrides.remoteResponse ?? { match: /^remote$/, stdout: overrides.remote ?? "origin\n" },
    { match: /^rev-parse --verify --quiet HEAD$/, stdout: `${hash}\n` },
    overrides.upstream
      ? { match: /^rev-parse --verify --quiet @\{u\}$/, stdout: `${"b".repeat(40)}\n` }
      : {
          match: /^rev-parse --verify --quiet @\{u\}$/,
          stderr: "fatal: no upstream configured for branch 'topic'\n",
          exitCode: 128,
        },
    { match: /^rev-list --count /, stdout: overrides.unpushed ?? "1\n" },
  ]);
}

describe("会話を閉じる前の Git の残りのアダプタ", () => {
  it("未コミットと、上流のブランチが無ければリモートに無いコミットの数を読む", async () => {
    const git = repository();

    const summary = await createClosingGitCli(git)("/repo");

    expect({
      summary,
      unpushed: git.calls.find(({ args }) => args[0] === "rev-list")?.args,
    }).toEqual({
      summary: {
        git: true,
        remaining: {
          uncommitted: { ok: true, items: ["unfinished.txt"], more: 0 },
          unpushed: { ok: true, count: 1, upstream: false },
        },
      },
      unpushed: ["rev-list", "--count", "HEAD", "--not", "--remotes"],
    });
  });

  it("リモートが 1 つも無いリポジトリでは未 push を返さない", async () => {
    const git = repository({ remote: "" });

    const summary = await createClosingGitCli(git)("/repo");

    expect(summary).toEqual({
      git: true,
      remaining: { uncommitted: { ok: true, items: ["unfinished.txt"], more: 0 } },
    });
  });

  it("リモートの一覧を読めなければ、未 push を確かめられなかった項目にし、git の出力の 1 行目を理由にする", async () => {
    const git = repository({
      remoteResponse: {
        match: /^remote$/,
        stderr: "fatal: bad config line 3\n続き\n",
        exitCode: 128,
      },
    });

    const summary = await createClosingGitCli(git)("/repo");

    expect(summary).toEqual({
      git: true,
      remaining: {
        uncommitted: { ok: true, items: ["unfinished.txt"], more: 0 },
        unpushed: { ok: false, error: "fatal: bad config line 3" },
      },
    });
  });

  it("Git の管理外では Git の 2 項目を返さない", async () => {
    const git = new ScriptedGit([
      {
        match: /^rev-parse --is-inside-work-tree$/,
        stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
        exitCode: 128,
      },
    ]);

    const summary = await createClosingGitCli(git)("/home");

    expect(summary).toEqual({ git: false, remaining: {} });
  });

  it("Git の取得が締切を越えた項目だけを失敗にし、ほかの項目を返す", async () => {
    let timedOut: AbortSignal | undefined;
    const controllers = new Map<AbortSignal, AbortController>();
    const deadline = () => {
      const controller = new AbortController();
      controllers.set(controller.signal, controller);
      return controller.signal;
    };
    const git = repository();
    const run = git.run.bind(git);
    git.run = (args, opts) => {
      if (args[0] !== "status") return run(args, opts);
      timedOut = opts.signal;
      controllers.get(timedOut!)!.abort();
      return new Promise(() => {});
    };

    const summary = await createClosingGitCli(git, deadline)("/repo");

    expect({ summary, aborted: timedOut?.aborted }).toEqual({
      summary: {
        git: true,
        remaining: {
          uncommitted: { ok: false, error: "10 秒で取得を打ち切りました" },
          unpushed: { ok: true, count: 1, upstream: false },
        },
      },
      aborted: true,
    });
  });

  it("未コミットは 20 件までを返し、上流があれば上流にないコミットを数える", async () => {
    const paths = Array.from(
      { length: 21 },
      (_, index) => `f-${String(index).padStart(2, "0")}.txt`,
    );
    const git = repository({
      status: { match: /^status /, stdout: paths.map((path) => `?? ${path}\0`).join("") },
      upstream: true,
      unpushed: "2\n",
    });

    const summary = await createClosingGitCli(git)("/repo");

    expect({
      remaining: summary.remaining,
      unpushed: git.calls.find(({ args }) => args[0] === "rev-list")?.args,
    }).toEqual({
      remaining: {
        uncommitted: { ok: true, items: paths.slice(0, 20), more: 1 },
        unpushed: { ok: true, count: 2, upstream: true },
      },
      unpushed: ["rev-list", "--count", "@{u}..HEAD"],
    });
  });
});
