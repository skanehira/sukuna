import { describe, expect, it } from "vite-plus/test";
import { ScriptedGit } from "./scripted-git";

describe("git の実行器の偽物", () => {
  it("合う応答を上から順に 1 回ずつ返し、前後の処理を呼び、受けた呼び出しを覚える", async () => {
    const events: string[] = [];
    const git = new ScriptedGit([
      {
        match: /^worktree list/,
        stdout: "first\n",
        before: () => {
          events.push("before");
        },
        after: () => {
          events.push("after");
        },
      },
      { match: /^worktree list/, stdout: "second\n" },
      { match: /^status/, stderr: "fatal: broken\n", exitCode: 128 },
    ]);

    const first = await git.run(["worktree", "list", "--porcelain"], { cwd: "/repo" });
    const second = await git.run(["worktree", "list", "--porcelain"], { cwd: "/repo" });
    const failed = await git.run(["status"], { cwd: "/repo/tree", stdin: "input" });

    expect({ first, second, failed, events, calls: git.calls }).toEqual({
      first: { stdout: "first\n", stderr: "", exitCode: 0 },
      second: { stdout: "second\n", stderr: "", exitCode: 0 },
      failed: { stdout: "", stderr: "fatal: broken\n", exitCode: 128 },
      events: ["before", "after"],
      calls: [
        { args: ["worktree", "list", "--porcelain"], cwd: "/repo" },
        { args: ["worktree", "list", "--porcelain"], cwd: "/repo" },
        { args: ["status"], cwd: "/repo/tree", stdin: "input" },
      ],
    });
  });

  it("合う応答が残っていない呼び出しを受けると失敗する", async () => {
    const git = new ScriptedGit([{ match: /^status/, stdout: "" }]);
    await git.run(["status"], { cwd: "/repo" });

    expect(() => git.run(["status"], { cwd: "/repo" })).toThrow(
      "台本に無い git の呼び出しです: status (/repo)",
    );
  });
});
