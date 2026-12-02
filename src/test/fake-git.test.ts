import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { FakeGit } from "./fake-git";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "sukuna-fake-git-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("git の Port の偽物", () => {
  it("画面のサーバーの Port で作った worktree とコミットを、ランナーの Port から読める", async () => {
    const git = new FakeGit();
    const project = join(root, "project");
    git.init(project);
    const tree = join(project, ".claude/worktrees/try");
    const server = git.worktreePort();
    const runner = git.runnerDesignGit();

    const added = await server.add(project, tree, "try", "refs/heads/main");
    const commit = git.commit(tree, "design", { "design.md": "new\n" });

    expect({
      added: added.isOk(),
      head: (await runner.head(project, "refs/heads/try"))._unsafeUnwrap(),
    }).toEqual({ added: true, head: commit });
  });

  it("worktree を作ると消すまでそのディレクトリがある", async () => {
    const git = new FakeGit();
    const project = join(root, "project");
    git.init(project);
    const tree = join(project, ".claude/worktrees/try");
    const port = git.worktreePort();

    await port.add(project, tree, "try", "refs/heads/main");
    const created = existsSync(tree);
    await port.remove(project, tree);

    expect({ created, removed: existsSync(tree) }).toEqual({ created: true, removed: false });
  });

  it("台本に無い呼び出しを受けると失敗する", async () => {
    const git = new FakeGit();
    const project = join(root, "project");
    git.init(project);

    await expect(
      git.worktreePort().mergedPrHeads(project, ["https://github.com/o/r/pull/1"]),
    ).rejects.toThrow("台本に無い PR の照合です: https://github.com/o/r/pull/1");
  });
});
