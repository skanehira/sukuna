import { describe, expect, it } from "vite-plus/test";
import type { GhRunner } from "../../../../shared/gh/gh-runner";
import { ScriptedGit, type ScriptedGitResponse } from "../../../../test/scripted-git";
import { createClosingGitCli } from "../../workspace/adapter/git-cli";

const startedAt = Date.parse("2026-03-01T12:00:00Z");
const committedAt = "2026-03-01T12:01:00Z";
const committedSeconds = Date.parse(committedAt) / 1000;
const hash = "a".repeat(40);
const github = { defaultBranch: "main", usesGithub: true };
const pull = {
  number: 7,
  title: "変更",
  url: "https://github.com/example/project/pull/7",
  state: "OPEN",
  createdAt: committedAt,
};

function repository(
  overrides: {
    branch?: string;
    log?: string;
    status?: ScriptedGitResponse;
    upstream?: boolean;
    unpushed?: string;
  } = {},
) {
  return new ScriptedGit([
    { match: /^rev-parse --is-inside-work-tree$/, stdout: "true\n" },
    {
      match: /^log /,
      stdout: overrides.log ?? `${committedSeconds}\t${hash}\t確認用の変更\n`,
    },
    { match: /^symbolic-ref --short --quiet HEAD$/, stdout: `${overrides.branch ?? "topic"}\n` },
    overrides.status ?? { match: /^status /, stdout: "?? unfinished.txt\0" },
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

function recordingGh(respond: (args: string[]) => Awaited<ReturnType<GhRunner["run"]>>) {
  const calls: { args: string[]; signal?: AbortSignal }[] = [];
  const gh: GhRunner = {
    run: async (args, options) => {
      calls.push({ args, signal: options.signal });
      return respond(args);
    },
  };
  return { gh, calls };
}

describe("会話を閉じる前の Git の要約のアダプタ", () => {
  it("会話の開始より後のコミット、PR、未コミット、未 push を読み、PR は今のブランチの全状態を gh に頼む", async () => {
    const { gh, calls } = recordingGh(() => ({
      stdout: JSON.stringify([pull]),
      stderr: "",
      exitCode: 0,
    }));
    const git = repository();

    const summary = await createClosingGitCli(git, gh)("/repo", github, startedAt);

    expect({
      summary,
      log: git.calls.find(({ args }) => args[0] === "log")?.args,
      unpushed: git.calls.find(({ args }) => args[0] === "rev-list")?.args,
      gh: calls.map(({ args }) => args),
    }).toEqual({
      summary: {
        git: true,
        outputs: {
          commits: { ok: true, items: [{ hash, subject: "確認用の変更" }], more: 0 },
          prs: {
            ok: true,
            items: [{ number: 7, title: "変更", url: pull.url, state: "OPEN" }],
          },
        },
        remaining: {
          uncommitted: { ok: true, items: ["unfinished.txt"], more: 0 },
          unpushed: { ok: true, count: 1, upstream: false },
        },
      },
      log: [
        "log",
        `--since-as-filter=@${startedAt / 1000 + 1}`,
        "--format=%ct%x09%H%x09%s",
        "HEAD",
      ],
      unpushed: ["rev-list", "--count", "HEAD", "--not", "--remotes"],
      gh: [
        [
          "pr",
          "list",
          "--head",
          "topic",
          "--state",
          "all",
          "--json",
          "number,title,url,state,createdAt",
          "--limit",
          "100",
        ],
      ],
    });
  });

  it("Git の管理外では Git の 4 項目を返さない", async () => {
    const git = new ScriptedGit([
      {
        match: /^rev-parse --is-inside-work-tree$/,
        stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
        exitCode: 128,
      },
    ]);

    const summary = await createClosingGitCli(
      git,
      recordingGh(() => ({ stdout: "", stderr: "", exitCode: 1 })).gh,
    )("/home", github, startedAt);

    expect(summary).toEqual({ git: false, outputs: {}, remaining: {} });
  });

  it("既定ブランチの会話は gh を呼ばずに PR を空にする", async () => {
    const { gh, calls } = recordingGh(() => ({ stdout: "[]", stderr: "", exitCode: 0 }));

    const summary = await createClosingGitCli(repository({ branch: "main" }), gh)(
      "/repo",
      github,
      startedAt,
    );

    expect({ prs: summary.outputs.prs, calls }).toEqual({
      prs: { ok: true, items: [] },
      calls: [],
    });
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
    const { gh } = recordingGh(() => ({
      stdout: "",
      stderr: "gh が GitHub にログインしていません",
      exitCode: 1,
    }));

    const summary = await createClosingGitCli(git, gh, deadline)("/repo", github, startedAt);

    expect({ summary, aborted: timedOut?.aborted }).toEqual({
      summary: {
        git: true,
        outputs: {
          commits: { ok: true, items: [{ hash, subject: "確認用の変更" }], more: 0 },
          prs: { ok: false, error: "gh が GitHub にログインしていません" },
        },
        remaining: {
          uncommitted: { ok: false, error: "10 秒で取得を打ち切りました" },
          unpushed: { ok: true, count: 1, upstream: false },
        },
      },
      aborted: true,
    });
  });

  it("コミットは 50 件、未コミットは 20 件までを返し、上流があれば上流にないコミットを数える", async () => {
    const log = Array.from(
      { length: 51 },
      (_, index) =>
        `${startedAt / 1000 + 10 + index}\t${String(index).padStart(40, "0")}\t変更${index + 1}`,
    ).join("\n");
    const paths = Array.from(
      { length: 21 },
      (_, index) => `f-${String(index).padStart(2, "0")}.txt`,
    );
    const git = repository({
      log,
      status: { match: /^status /, stdout: paths.map((path) => `?? ${path}\0`).join("") },
      upstream: true,
      unpushed: "2\n",
    });

    const summary = await createClosingGitCli(
      git,
      recordingGh(() => ({ stdout: "[]", stderr: "", exitCode: 0 })).gh,
    )("/repo", github, startedAt);

    expect({
      commits: summary.outputs.commits,
      remaining: summary.remaining,
      unpushed: git.calls.find(({ args }) => args[0] === "rev-list")?.args,
    }).toEqual({
      commits: {
        ok: true,
        items: Array.from({ length: 50 }, (_, index) => ({
          hash: String(50 - index).padStart(40, "0"),
          subject: `変更${51 - index}`,
        })),
        more: 1,
      },
      remaining: {
        uncommitted: { ok: true, items: paths.slice(0, 20), more: 1 },
        unpushed: { ok: true, count: 2, upstream: true },
      },
      unpushed: ["rev-list", "--count", "@{u}..HEAD"],
    });
  });

  it.each([30, 31, 101])(
    "同じブランチに PR が %i 件ある場合、会話開始後の全件を返す",
    async (count) => {
      const pulls = Array.from({ length: count }, (_, i) => ({
        number: count - i,
        title: "確認" + (count - i),
        url: "https://example.test/pr/" + (count - i),
        state: "MERGED",
        createdAt: committedAt,
      }));
      const { gh, calls } = recordingGh((args) => {
        const limitOption = args.findIndex((value) => value === "--limit" || value === "-L");
        const limit = limitOption === -1 ? 30 : Number(args[limitOption + 1]);
        return { stdout: JSON.stringify(pulls.slice(0, limit)), stderr: "", exitCode: 0 };
      });

      const summary = await createClosingGitCli(repository(), gh)("/repo", github, startedAt);

      expect({
        head: calls.every(({ args }) => args.slice(0, 4).join(" ") === "pr list --head topic"),
        numbers: summary.outputs.prs?.ok && summary.outputs.prs.items.map(({ number }) => number),
      }).toEqual({ head: true, numbers: pulls.map(({ number }) => number) });
    },
  );

  it("2 回目の PR 取得が失敗すると項目の失敗を返し、取得済み 100 件だけを表示しない", async () => {
    const { gh, calls } = recordingGh((args) => {
      const limit = Number(args.at(-1));
      if (limit > 100) return { stdout: "", stderr: "次の取得に失敗", exitCode: 1 };
      const rows = Array.from({ length: 100 }, (_, index) => ({
        number: 100 - index,
        title: "変更",
        state: "CLOSED",
        url: "https://example.test/pr/" + (100 - index),
        createdAt: committedAt,
      }));
      return { stdout: JSON.stringify(rows), stderr: "", exitCode: 0 };
    });

    const summary = await createClosingGitCli(repository(), gh)("/repo", github, startedAt);

    expect({
      prs: summary.outputs.prs,
      limits: calls.map(({ args }) => Number(args.at(-1))),
      sameSignal: calls[0]?.signal instanceof AbortSignal && calls[1]?.signal === calls[0]?.signal,
    }).toEqual({
      prs: { ok: false, error: "次の取得に失敗" },
      limits: [100, 200],
      sameSignal: true,
    });
  });
});
