import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { git } from "../../../../server/modules/flow/design-test-support";
import { ScriptedGh } from "../../../../shared/gh/scripted-gh";
import { createWorktreeGit } from "../../../../server/modules/workspace/adapter/git-cli";
import type { DesignReflectionPlan } from "../../../../shared/api/design";
import { createGitCli, createRunnerDesignGit } from "./git-cli";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "sukuna-compose-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function commitAll(message: string) {
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
}

it("承認した版の合成で、内容の衝突とファイルの衝突を分け、合成の結果のファイルを末尾の改行まで読む", async () => {
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "same.md"), "a\nold\nz\n");
  writeFileSync(join(root, "deleted.md"), "keep\n");
  writeFileSync(join(root, "renamed.md"), "r1\nr2\nr3\nr4\nr5\n");
  writeFileSync(join(root, "image.bin"), Buffer.from([0, 1, 98]));
  const base = commitAll("base");
  git(root, "switch", "-qc", "main-side");
  writeFileSync(join(root, "same.md"), "a\nmain\nz\n");
  git(root, "rm", "-q", "deleted.md");
  git(root, "mv", "renamed.md", "moved.md");
  writeFileSync(join(root, "image.bin"), Buffer.from([0, 2, 98]));
  const ours = commitAll("main side");
  git(root, "switch", "-q", "--detach", base);
  writeFileSync(join(root, "same.md"), "a\ndesign\nz\n");
  writeFileSync(join(root, "deleted.md"), "keep changed\n");
  git(root, "rm", "-q", "renamed.md");
  writeFileSync(join(root, "image.bin"), Buffer.from([0, 3, 98]));
  const theirs = commitAll("design side");
  const designGit = createRunnerDesignGit(createGitCli(), {
    list: async () => {
      throw new Error("一覧は使わない");
    },
  });

  const composed = (await designGit.compose(root, base, ours, theirs))._unsafeUnwrap();
  const merged = (await designGit.readFile(root, composed.tree, "same.md"))._unsafeUnwrap();
  const missing = (await designGit.readFile(root, composed.tree, "renamed.md"))._unsafeUnwrap();

  expect({ ...composed, tree: undefined, merged, missing }).toEqual({
    tree: undefined,
    conflicts: ["deleted.md", "image.bin", "moved.md", "same.md"],
    textConflicts: ["same.md"],
    fileConflicts: ["deleted.md", "image.bin", "moved.md", "renamed.md"],
    merged: `a\n<<<<<<< ${ours}\nmain\n=======\ndesign\n>>>>>>> ${theirs}\nz\n`,
    missing: null,
  });
});

it("名前を変えたファイルの同じ行の衝突は内容の衝突とし、印の名前の後ろに両側のパスが付く", async () => {
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "design.md"), "1\n2\n3\n4\nold\n6\n7\n8\n9\n");
  const base = commitAll("base");
  git(root, "switch", "-qc", "main-side");
  git(root, "mv", "design.md", "moved.md");
  writeFileSync(join(root, "moved.md"), "1\n2\n3\n4\nmain\n6\n7\n8\n9\n");
  const ours = commitAll("main side");
  git(root, "switch", "-q", "--detach", base);
  writeFileSync(join(root, "design.md"), "1\n2\n3\n4\ndesign\n6\n7\n8\n9\n");
  const theirs = commitAll("design side");
  const designGit = createRunnerDesignGit(createGitCli(), {
    list: async () => {
      throw new Error("一覧は使わない");
    },
  });

  const composed = (await designGit.compose(root, base, ours, theirs))._unsafeUnwrap();
  const merged = (await designGit.readFile(root, composed.tree, "moved.md"))._unsafeUnwrap();

  expect({ ...composed, tree: undefined, merged }).toEqual({
    tree: undefined,
    conflicts: ["moved.md"],
    textConflicts: ["moved.md"],
    fileConflicts: [],
    merged: `1\n2\n3\n4\n<<<<<<< ${ours}:moved.md\nmain\n=======\ndesign\n>>>>>>> ${theirs}:design.md\n6\n7\n8\n9\n`,
  });
});

type Runner = ReturnType<typeof createGitCli>;
const offlineGh = () =>
  new ScriptedGh({ responses: [], fallback: { stdout: "", stderr: "offline", exit_code: 1 } });

function designRepository(options: { remote?: boolean } = {}) {
  const project = join(root, "project");
  mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  writeFileSync(join(project, "design.md"), "first\nold\nlast\n");
  git(project, "add", ".");
  git(project, "commit", "-qm", "base");
  const remote = join(root, "remote.git");
  if (options.remote) {
    git(root, "init", "--bare", "-q", "-b", "main", remote);
    git(project, "remote", "add", "origin", remote);
    git(project, "push", "-q", "-u", "origin", "main");
  }
  const base = git(project, "rev-parse", "HEAD");
  writeFileSync(join(project, ".git", "info", "exclude"), ".claude/worktrees/\n");
  const path = join(project, ".claude", "worktrees", "design-42");
  git(project, "worktree", "add", "-q", "-b", "sukuna/design-42", path, "main");
  writeFileSync(join(path, "design.md"), "first\nnew\nlast\n");
  git(path, "add", ".");
  git(path, "commit", "-qm", "design");
  const head = git(path, "rev-parse", "HEAD");
  const tree = { id: "tree", path, branch: "sukuna/design-42" };
  const designProject = (usesGithub: boolean) => ({
    id: "p",
    name: "設計",
    path: project,
    defaultBranch: "main",
    usesGithub,
    designMergeMode: "direct" as const,
    flowPaused: false,
    autoStages: [],
  });
  return { project, remote, base, head, tree, designProject };
}

function hooked(hook: (args: string[]) => void | Promise<void>): Runner {
  const real = createGitCli();
  return {
    run: async (args, options) => {
      await hook(args);
      return real.run(args, options);
    },
  };
}

function reflector(runner: Runner = createGitCli()) {
  const worktrees = createWorktreeGit(runner, offlineGh());
  return createRunnerDesignGit(runner, worktrees);
}

const recovery = () => {
  const plans: unknown[] = [];
  return {
    plans,
    savePlan: (plan: unknown) => {
      plans.push(plan);
      return true;
    },
  };
};

it.each([false, true])(
  "別のブランチの参照を動かさずに手元の既定ブランチへ反映する（rebase.updateRefs: %s）",
  async (updateRefs) => {
    const r = designRepository();
    git(r.project, "config", "rebase.updateRefs", String(updateRefs));
    git(r.project, "branch", "developer-review-copy", r.head);
    writeFileSync(join(r.project, "notes.md"), "main change\n");
    git(r.project, "add", "notes.md");
    git(r.project, "commit", "-qm", "advance main");
    const previous = git(r.project, "rev-parse", "HEAD");

    const reflected = await reflector().reflect(
      r.designProject(false),
      r.tree,
      { baseCommit: r.base, headCommit: r.head },
      recovery(),
    );

    expect(reflected._unsafeUnwrap().kind).toBe("reflected");
    expect(git(r.project, "rev-parse", "main^")).toBe(previous);
    expect(git(r.project, "rev-parse", "developer-review-copy")).toBe(r.head);
    expect(git(r.project, "rev-parse", r.tree.branch)).toBe(r.head);
    expect(readFileSync(join(r.project, "design.md"), "utf8")).toBe("first\nnew\nlast\n");
    expect(git(r.project, "status", "--porcelain")).toBe("");
  },
);

it("直接の反映の失敗: 未コミットの変更で read-tree が失敗すると既定ブランチを変えない", async () => {
  const r = designRepository();
  writeFileSync(join(r.project, "notes.md"), "main change\n");
  git(r.project, "add", "notes.md");
  git(r.project, "commit", "-qm", "advance main");
  const before = git(r.project, "rev-parse", "main");
  writeFileSync(join(r.project, "design.md"), "first\nlocal uncommitted\nlast\n");

  const reflected = await reflector().reflect(
    r.designProject(false),
    r.tree,
    { baseCommit: r.base, headCommit: r.head },
    recovery(),
  );

  expect(reflected._unsafeUnwrapErr().message).toContain(
    "プロジェクトのディレクトリに、設計書と同じファイルの未コミットの変更があります",
  );
  expect(git(r.project, "rev-parse", "main")).toBe(before);
});

it("直接の反映の失敗: HEAD の場所を読んだ直後に既定ブランチを開く worktree が別ブランチへ切り替わると反映を保留する", async () => {
  const r = designRepository();
  git(r.project, "branch", "developer-lab");
  const developerBefore = git(r.project, "rev-parse", "developer-lab");
  writeFileSync(join(r.project, "notes.md"), "main change\n");
  git(r.project, "add", "notes.md");
  git(r.project, "commit", "-qm", "advance main");
  const mainBefore = git(r.project, "rev-parse", "main");
  let switched = false;
  const runner = createGitCli();
  const wrapped: Runner = {
    run: async (args, options) => {
      const result = await runner.run(args, options);
      if (!switched && args.join(" ") === "rev-parse --git-path HEAD") {
        switched = true;
        git(r.project, "switch", "-q", "developer-lab");
      }
      return result;
    },
  };

  const reflected = await reflector(wrapped).reflect(
    r.designProject(false),
    r.tree,
    { baseCommit: r.base, headCommit: r.head },
    recovery(),
  );

  expect(switched).toBe(true);
  expect(reflected.isErr()).toBe(true);
  expect(git(r.project, "rev-parse", "main")).toBe(mainBefore);
  expect(git(r.project, "rev-parse", "HEAD")).toBe(developerBefore);
  expect(git(r.project, "branch", "--show-current")).toBe("developer-lab");
  expect(git(r.project, "status", "--porcelain")).toBe("");
  expect(readFileSync(join(r.project, "design.md"), "utf8")).toBe("first\nold\nlast\n");
});

it.each(["切り替えなし", "既存の作業場所で main を開く", "別の作業場所で main を開く"] as const)(
  "直接の反映の失敗: 既定ブランチが未チェックアウトの場合に更新を保留する（%s）",
  async (scenario) => {
    const r = designRepository();
    git(r.project, "switch", "-qc", "developer");
    const mainBefore = git(r.project, "rev-parse", "main");
    const additional = join(root, "opened-main");
    let switched = false;
    const runner = createGitCli();
    const wrapped: Runner = {
      run: async (args, options) => {
        const result = await runner.run(args, options);
        if (
          !switched &&
          scenario !== "切り替えなし" &&
          args.join(" ").startsWith("worktree list")
        ) {
          switched = true;
          if (scenario === "既存の作業場所で main を開く") git(r.project, "switch", "-q", "main");
          else git(r.project, "worktree", "add", "-q", additional, "main");
        }
        return result;
      },
    };
    const reflect = (git: Runner) =>
      reflector(git).reflect(
        r.designProject(false),
        r.tree,
        { baseCommit: r.base, headCommit: r.head },
        recovery(),
      );

    const first = await reflect(wrapped);

    expect(first._unsafeUnwrapErr().message).toContain("既定ブランチを開き直して");
    expect(git(r.project, "rev-parse", "main")).toBe(mainBefore);
    expect(git(r.project, "rev-parse", "developer")).toBe(mainBefore);
    const checkout = scenario === "別の作業場所で main を開く" ? additional : r.project;
    expect(readFileSync(join(checkout, "design.md"), "utf8")).toBe("first\nold\nlast\n");
    expect(git(checkout, "status", "--porcelain")).toBe("");
    if (!switched) git(r.project, "switch", "-q", "main");

    expect((await reflect(createGitCli()))._unsafeUnwrap().kind).toBe("reflected");
    expect(readFileSync(join(checkout, "design.md"), "utf8")).toBe("first\nnew\nlast\n");
    expect(git(checkout, "status", "--porcelain")).toBe("");
  },
);

it("反映中は別ブランチへの切り替えから既定ブランチの作業場所とインデックスを守る", async () => {
  const r = designRepository();
  git(r.project, "branch", "developer-lab");
  writeFileSync(join(r.project, "notes.md"), "main change\n");
  git(r.project, "add", "notes.md");
  git(r.project, "commit", "-qm", "advance main");
  let blocked = false;

  const reflected = await reflector(
    hooked(([op]) => {
      if (op !== "read-tree") return;
      expect(() => git(r.project, "switch", "-q", "developer-lab")).toThrow();
      blocked = true;
    }),
  ).reflect(r.designProject(false), r.tree, { baseCommit: r.base, headCommit: r.head }, recovery());

  expect(reflected._unsafeUnwrap().kind).toBe("reflected");
  expect(blocked).toBe(true);
  expect(git(r.project, "branch", "--show-current")).toBe("main");
  expect(git(r.project, "status", "--porcelain")).toBe("");
  expect(readFileSync(join(r.project, "design.md"), "utf8")).toBe("first\nnew\nlast\n");
});

it.each([
  { kind: "merge driver", github: false, conflict: true },
  { kind: "標準", github: false, conflict: true },
  { kind: "ファイル属性", github: false, conflict: true },
  { kind: "既定設定", github: false, conflict: true },
  { kind: "ファイル属性", github: true, conflict: true },
  { kind: "既定設定", github: true, conflict: true },
  { kind: "ファイル属性", github: false, conflict: false },
  { kind: "既定設定", github: true, conflict: false },
] as const)(
  "$kind の合成（GitHub $github、競合 $conflict）は利用者の merge の設定を使わずに表示した設計を守る",
  async ({ kind, github, conflict }) => {
    const project = join(root, "project");
    mkdirSync(project);
    git(project, "init", "-q", "-b", "main");
    writeFileSync(join(project, ".git", "info", "exclude"), ".claude/worktrees/\n");
    if (kind === "merge driver") {
      writeFileSync(join(project, ".gitattributes"), "design.md merge=keepdefault\n");
      git(project, "config", "merge.keepdefault.driver", "true");
    }
    if (kind === "ファイル属性")
      writeFileSync(join(project, ".gitattributes"), "design.md merge=union\n");
    if (kind === "既定設定") git(project, "config", "merge.default", "union");
    const base = "header\nold\nseparator\nfooter\n";
    writeFileSync(join(project, "design.md"), base);
    git(project, "add", ".");
    git(project, "commit", "-qm", "separate changes");
    const remote = join(root, "remote.git");
    if (github) {
      git(root, "init", "--bare", "-q", "-b", "main", remote);
      git(project, "remote", "add", "origin", remote);
      git(project, "push", "-q", "-u", "origin", "main");
    }
    const baseCommit = git(project, "rev-parse", "HEAD");
    const path = join(project, ".claude", "worktrees", "design-42");
    git(project, "worktree", "add", "-q", "-b", "sukuna/design-42", path, "main");
    writeFileSync(join(path, "design.md"), base.replace("old", "approved"));
    git(path, "commit", "-qam", "approved edits");
    const head = git(path, "rev-parse", "HEAD");
    const upstream = conflict
      ? base.replace("old", "upstream")
      : base.replace("footer", "upstream footer");
    writeFileSync(join(project, "design.md"), upstream);
    git(project, "commit", "-qam", "update default branch");
    const old = git(project, "rev-parse", "HEAD");
    if (github) git(project, "push", "-q", "origin", "main");
    const target = github ? remote : project;

    const reflected = await reflector().reflect(
      {
        id: "p",
        path: project,
        defaultBranch: "main",
        usesGithub: github,
        designMergeMode: "direct",
        flowPaused: false,
        autoStages: [],
      },
      { id: "tree", path, branch: "sukuna/design-42" },
      { baseCommit, headCommit: head },
      recovery(),
    );

    expect(git(path, "rev-parse", "HEAD")).toBe(head);
    if (conflict) {
      expect(reflected._unsafeUnwrap()).toEqual({
        kind: "conflict",
        paths: ["design.md"],
        targetCommit: old,
      });
      expect(git(target, "rev-parse", "main")).toBe(old);
    } else {
      expect(reflected._unsafeUnwrap().kind).toBe("reflected");
      expect(git(target, "show", "main:design.md")).toBe(
        upstream.replace("old", "approved").trim(),
      );
    }
  },
);

it("GitHub の既定ブランチへ、進んだ先頭に作り直したコミットを push し、取り直した参照を消す", async () => {
  const r = designRepository({ remote: true });
  writeFileSync(join(r.project, "notes.md"), "remote main change\n");
  git(r.project, "add", "notes.md");
  git(r.project, "commit", "-qm", "main notes");
  git(r.project, "push", "-q", "origin", "main");
  const main = git(r.remote, "rev-parse", "refs/heads/main");
  const saved = recovery();

  const result = await reflector().reflect(
    r.designProject(true),
    r.tree,
    { baseCommit: r.base, headCommit: r.head },
    saved,
  );
  if (result.isErr()) throw new Error(result.error.message);
  const reflected = result.value;
  const again = await reflector().reflect(
    r.designProject(true),
    r.tree,
    { baseCommit: r.base, headCommit: r.head },
    { ...recovery(), plan: saved.plans[0] as DesignReflectionPlan },
  );

  expect(reflected.kind).toBe("reflected");
  const pushed = git(r.remote, "rev-parse", "refs/heads/main");
  expect(reflected).toEqual({ kind: "reflected", commit: pushed });
  expect(git(r.remote, "rev-parse", "refs/heads/main^")).toBe(main);
  expect(git(r.remote, "show", "main:design.md")).toBe("first\nnew\nlast");
  expect(git(r.remote, "show", "main:notes.md")).toBe("remote main change");
  expect(saved.plans).toEqual([expect.objectContaining({ commit: pushed })]);
  expect(again._unsafeUnwrap()).toEqual({ kind: "reflected", commit: pushed });
  expect(git(r.project, "for-each-ref", "refs/sukuna")).toBe("");
});

it("リモートが push を拒否すると、拒否の理由を添えて失敗し既定ブランチを変えない", async () => {
  const r = designRepository({ remote: true });
  writeFileSync(join(r.project, "notes.md"), "remote main change\n");
  git(r.project, "add", "notes.md");
  git(r.project, "commit", "-qm", "main notes");
  git(r.project, "push", "-q", "origin", "main");
  const main = git(r.remote, "rev-parse", "refs/heads/main");
  const hook = join(r.remote, "hooks", "pre-receive");
  writeFileSync(hook, '#!/bin/sh\nprintf "%s\\n" "branch is protected" >&2\nexit 1\n');
  chmodSync(hook, 0o755);

  const reflected = await reflector().reflect(
    r.designProject(true),
    r.tree,
    { baseCommit: r.base, headCommit: r.head },
    recovery(),
  );

  expect(reflected._unsafeUnwrapErr().message).toContain("既定ブランチへ push できませんでした");
  expect(git(r.remote, "rev-parse", "refs/heads/main")).toBe(main);
});

it("origin の push 先が複数あると、反映せずに 1 件にするよう求める", async () => {
  const r = designRepository({ remote: true });
  git(r.project, "remote", "set-url", "--add", "--push", "origin", r.remote);
  git(r.project, "remote", "set-url", "--add", "--push", "origin", join(root, "other.git"));

  expect((await reflector().pushRemote(r.project))._unsafeUnwrapErr().message).toBe(
    "origin の push 先を1件にしてください",
  );
});

it("AI が既定ブランチを merge した設計を、作り直しで既定ブランチに両方の変更が入る親 1 つのコミットにする", async () => {
  const r = designRepository();
  writeFileSync(join(r.project, "other.md"), "main change\n");
  git(r.project, "add", "other.md");
  git(r.project, "commit", "-qm", "advance main");
  const main = git(r.project, "rev-parse", "HEAD");
  git(r.tree.path, "merge", "-q", "--no-edit", "main");
  const merged = git(r.tree.path, "rev-parse", "HEAD");

  const reflected = (
    await reflector().reflect(
      r.designProject(false),
      r.tree,
      { baseCommit: main, headCommit: merged, rewrite: true },
      recovery(),
    )
  )._unsafeUnwrap();

  expect(reflected.kind).toBe("reflected");
  expect(git(r.project, "rev-list", "--parents", "-n", "1", "main").split(" ")).toEqual([
    git(r.project, "rev-parse", "main"),
    main,
  ]);
  expect(git(r.project, "show", "main:design.md")).toBe("first\nnew\nlast");
  expect(git(r.project, "show", "main:other.md")).toBe("main change");
});

it("合成した版と設計の先頭のあいだで変わったパスを読み、設計のブランチを push する", async () => {
  const r = designRepository({ remote: true });
  const designGit = reflector();
  const composed = (await designGit.compose(r.project, r.base, r.base, r.head))._unsafeUnwrap();
  writeFileSync(join(r.tree.path, "extra.md"), "extra\n");
  git(r.tree.path, "add", "extra.md");
  git(r.tree.path, "commit", "-qm", "extra");
  const head = git(r.tree.path, "rev-parse", "HEAD");

  const changed = (await designGit.changedPaths(r.project, composed.tree, head))._unsafeUnwrap();
  const pushed = await designGit.pushBranch(r.tree, head, r.remote);

  expect(changed).toEqual(["extra.md"]);
  expect(pushed.isOk()).toBe(true);
  expect(git(r.remote, "rev-parse", `refs/heads/${r.tree.branch}`)).toBe(head);
});
