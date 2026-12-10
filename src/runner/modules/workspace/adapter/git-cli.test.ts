import {
  chmodSync,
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
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { git } from "../../../../server/modules/flow/design-test-support";
import { ScriptedGh } from "../../../../shared/gh/scripted-gh";
import { ScriptedGit } from "../../../../test/scripted-git";
import { createWorktreeGit } from "../../../../server/modules/workspace/adapter/git-cli";
import { designStale, type DesignReflectionPlan } from "../../../../shared/api/design";
import { createGitCli, createImplementationGit, createRunnerDesignGit } from "./git-cli";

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

it.each([true])(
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

it.each(["切り替えなし", "別の作業場所で main を開く"] as const)(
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
          git(r.project, "worktree", "add", "-q", additional, "main");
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

// cross-product: src/runner/modules/workspace/adapter/git-cli.ts:272 と :369 が、GitHub の有無で分かれた経路ごとに衝突を読む
it.each([
  { kind: "merge driver", github: false, conflict: true },
  { kind: "ファイル属性", github: false, conflict: true },
  { kind: "既定設定", github: false, conflict: true },
  { kind: "ファイル属性", github: true, conflict: true },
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
  git(r.tree.path, "merge", "-q", "--no-ff", "--no-commit", "main");
  writeFileSync(join(r.tree.path, "design.md"), "first\nnew merged edit\nlast\n");
  git(r.tree.path, "add", "design.md");
  git(r.tree.path, "commit", "-q", "--no-edit");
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
  expect(git(r.project, "show", "main:design.md")).toBe("first\nnew merged edit\nlast");
  expect(git(r.project, "show", "main:other.md")).toBe("main change");
});

it.each([false, true])(
  "merge のコミットの中で足した承認内容を既定ブランチへ入れる (既定ブランチが進んだ: %s)",
  async (mainAdvances) => {
    const r = designRepository();
    git(r.project, "switch", "-q", "-c", "research-notes");
    writeFileSync(join(r.project, "facts.md"), "reference\n");
    git(r.project, "add", "facts.md");
    git(r.project, "commit", "-qm", "research notes");
    const reference = git(r.project, "rev-parse", "HEAD");
    git(r.project, "switch", "-q", "main");
    git(r.tree.path, "merge", "-q", "--no-ff", "--no-commit", reference);
    writeFileSync(join(r.tree.path, "design.md"), "first\nreviewed merge refinement\nlast\n");
    git(r.tree.path, "add", "design.md");
    git(r.tree.path, "commit", "-q", "--no-edit");
    const approved = git(r.tree.path, "rev-parse", "HEAD");
    if (mainAdvances) {
      writeFileSync(join(r.project, "main.md"), "unrelated main change\n");
      git(r.project, "add", "main.md");
      git(r.project, "commit", "-qm", "advance main");
    }

    const reflected = await reflector().reflect(
      r.designProject(false),
      r.tree,
      { baseCommit: r.base, headCommit: approved },
      recovery(),
    );

    expect(reflected._unsafeUnwrap().kind).toBe("reflected");
    expect(git(r.project, "show", "main:facts.md")).toBe("reference");
    expect(git(r.project, "show", "main:design.md")).toBe("first\nreviewed merge refinement\nlast");
  },
);

it("衝突を解いた merge のコミットを承認した版は、解いた内容のまま進んだ既定ブランチへ入れる", async () => {
  const r = designRepository();
  git(r.project, "switch", "-q", "-c", "research-notes");
  writeFileSync(join(r.project, "design.md"), "first\nnotes\nlast\n");
  git(r.project, "commit", "-qam", "research notes");
  const notes = git(r.project, "rev-parse", "HEAD");
  git(r.project, "switch", "-q", "main");
  expect(() => git(r.tree.path, "merge", "-q", "--no-ff", "--no-commit", notes)).toThrow();
  writeFileSync(join(r.tree.path, "design.md"), "first\nresolved\nlast\n");
  git(r.tree.path, "add", "design.md");
  git(r.tree.path, "commit", "-q", "--no-edit");
  const approved = git(r.tree.path, "rev-parse", "HEAD");
  writeFileSync(join(r.project, "main.md"), "unrelated main change\n");
  git(r.project, "add", "main.md");
  git(r.project, "commit", "-qm", "advance main");

  const reflected = await reflector().reflect(
    r.designProject(false),
    r.tree,
    { baseCommit: r.base, headCommit: approved },
    recovery(),
  );

  expect(reflected._unsafeUnwrap().kind).toBe("reflected");
  expect(git(r.project, "show", "main:design.md")).toBe("first\nresolved\nlast");
  expect(git(r.project, "show", "main:main.md")).toBe("unrelated main change");
});

it("合成した木が既定ブランチの木と同じなら、由来を確かめられないので反映しない", async () => {
  const [tip, approved, base, tree] = ["1", "2", "3", "4"].map((c) => c.repeat(40));
  const runner = new ScriptedGit([
    {
      match: /^rev-parse --verify --end-of-options refs\/heads\/main\^\{commit\}$/,
      stdout: `${tip}\n`,
    },
    { match: /^merge-base --is-ancestor /, exitCode: 1 },
    { match: /^symbolic-ref --quiet HEAD$/, stdout: "refs/heads/sukuna/design-42\n" },
    {
      match: /^rev-parse --verify --end-of-options refs\/heads\/sukuna\/design-42\^\{commit\}$/,
      stdout: `${approved}\n`,
    },
    { match: /^rev-parse --show-object-format$/, stdout: "sha1\n" },
    {
      match: /^rev-parse --path-format=absolute --git-path objects$/,
      stdout: "/repo/.git/objects\n",
    },
    { match: /^init --bare /, stdout: "" },
    { match: /^merge-tree --write-tree /, stdout: `${tree}\0` },
    {
      match: new RegExp(`^rev-parse --verify --end-of-options ${tip}\\^\\{tree\\}$`),
      stdout: `${tree}\n`,
    },
  ]);
  const design = {
    id: "p",
    name: "設計",
    path: "/repo",
    defaultBranch: "main",
    usesGithub: false,
    designMergeMode: "direct" as const,
    flowPaused: false,
    autoStages: [],
  };

  const reflected = await reflector(runner).reflect(
    design,
    { id: "tree", path: "/repo/.claude/worktrees/design-42", branch: "sukuna/design-42" },
    { baseCommit: base, headCommit: approved },
    recovery(),
  );

  expect(reflected._unsafeUnwrapErr().message).toContain("承認した版の反映を確認できない");
  expect(runner.calls.some(({ args }) => args.includes("commit-tree"))).toBe(false);
});

it("差分の確かめで git が変更ありの終了コードを返すと、変更ありと読む", async () => {
  const runner = new ScriptedGit([
    { match: /^diff --quiet --no-ext-diff --no-textconv base head --$/, exitCode: 1 },
  ]);

  expect((await reflector(runner).hasChanges("/repo", "base", "head"))._unsafeUnwrap()).toBe(true);
});

it("変わったパスは、NUL で区切られたすべてのパスを読む", async () => {
  const runner = new ScriptedGit([
    {
      match: /^diff-tree -r -z --name-only --no-renames --no-ext-diff --no-textconv tree head --$/,
      stdout: "design.md\0docs/other.md\0",
    },
  ]);

  expect((await reflector(runner).changedPaths("/repo", "tree", "head"))._unsafeUnwrap()).toEqual([
    "design.md",
    "docs/other.md",
  ]);
});

it("承認のあいだ設計のブランチを守る処理は、先頭が承認した版から進んでいれば断る", async () => {
  const r = designRepository();
  writeFileSync(join(r.tree.path, "later.md"), "later\n");
  git(r.tree.path, "add", "later.md");
  git(r.tree.path, "commit", "-qm", "later");

  const protectedHead = await reflector().protectHead(r.project, r.tree.branch, r.head);

  expect(protectedHead._unsafeUnwrapErr().message).toBe(designStale.message);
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

function implementationRepository() {
  const project = join(root, "project");
  mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  git(project, "commit", "--allow-empty", "-qm", "base");
  return { project, head: git(project, "rev-parse", "HEAD") };
}

const noLocks = { planned: () => {}, released: () => {} };

function publishedRepository() {
  const { project } = implementationRepository();
  const remote = join(root, "remote.git");
  git(root, "init", "--bare", "-q", "-b", "main", remote);
  git(project, "remote", "add", "origin", remote);
  git(project, "push", "-q", "-u", "origin", "main", "main:refs/heads/sukuna/issue-43");
  return { project, remote };
}

it("GitHub に同じ名前のブランチがあるかは、手元の追跡ブランチではなく origin に問い合わせて読む", async () => {
  const { project, remote } = publishedRepository();
  git(project, "push", "-q", "-u", "origin", "main:refs/heads/sukuna/issue-42");
  git(remote, "update-ref", "-d", "refs/heads/sukuna/issue-42");
  const implementation = createImplementationGit(createGitCli(), offlineGh());

  const removed = await implementation.originHasBranch(project, "sukuna/issue-42");
  const remaining = await implementation.originHasBranch(project, "sukuna/issue-43");

  expect({
    tracking: git(project, "rev-parse", "--verify", "refs/remotes/origin/sukuna/issue-42") !== "",
    removed: removed._unsafeUnwrap(),
    remaining: remaining._unsafeUnwrap(),
  }).toEqual({ tracking: true, removed: false, remaining: true });
});

it("打ち切りの指定がすでに打ち切られていれば、origin のブランチを読まずに失敗を返す", async () => {
  const { project } = publishedRepository();
  const implementation = createImplementationGit(createGitCli(), offlineGh(), () =>
    AbortSignal.abort(),
  );

  const listed = await implementation.originHasBranch(project, "sukuna/issue-43");

  expect(listed.isErr()).toBe(true);
});

it("include は .worktreeinclude に合い .gitignore で無視されたファイルだけを worktree に複製する", async () => {
  const { project } = implementationRepository();
  writeFileSync(join(project, ".gitignore"), ".local/\n");
  writeFileSync(
    join(project, ".worktreeinclude"),
    "/.local/*\n!/.local/excluded\n/not-ignored\n/tracked\n",
  );
  writeFileSync(join(project, "tracked"), "追跡済み");
  git(project, "add", ".gitignore", ".worktreeinclude", "tracked");
  git(project, "commit", "-qm", "fixture");
  mkdirSync(join(project, ".local"));
  writeFileSync(join(project, ".local/config"), "設定");
  writeFileSync(join(project, ".local/excluded"), "除外");
  writeFileSync(join(project, "tracked"), "追跡ファイルの未保存変更");
  writeFileSync(join(project, "not-ignored"), "無視していない");
  const implementation = createImplementationGit(createGitCli(), offlineGh());
  const path = join(root, "issue-42");
  const identity = (
    await implementation.createOwned(project, path, "sukuna/issue-42", "main")
  )._unsafeUnwrap();

  const included = await implementation.include(project, path, identity);

  expect(included.isOk()).toBe(true);
  expect({
    config: readFileSync(join(path, ".local/config"), "utf8"),
    tracked: readFileSync(join(path, "tracked"), "utf8"),
    excluded: existsSync(join(path, ".local/excluded")),
    notIgnored: existsSync(join(path, "not-ignored")),
  }).toEqual({ config: "設定", tracked: "追跡済み", excluded: false, notIgnored: false });
});

it("所有する worktree を git の worktree move で別の場所へ動かす", async () => {
  const { project } = implementationRepository();
  const implementation = createImplementationGit(createGitCli(), offlineGh());
  const path = join(root, "issue-42");
  const moved = join(root, "parked");
  (await implementation.createOwned(project, path, "sukuna/issue-42", "main"))._unsafeUnwrap();

  const result = await implementation.moveOwned(project, path, moved);

  const listed = git(project, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "));
  expect({ result, listed }).toEqual({
    result: true,
    listed: [`worktree ${project}`, `worktree ${moved}`],
  });
});

it("片付けの隔離先は git の worktree の一覧に出ず、worktree move の対象にならない", async () => {
  const { project, head } = implementationRepository();
  const developer = join(project, "developer");
  git(project, "worktree", "add", "-q", "-b", "developer/new", developer, "main");
  const protectedFile = join(developer, "local-only.txt");
  writeFileSync(protectedFile, "開発者の変更");
  const path = join(project, ".claude/worktrees/issue-42");
  let checked = false;
  const implementation = createImplementationGit(
    hooked((args) => {
      const flag = args.indexOf("--work-tree");
      if (flag === -1 || !args.includes("status")) return;
      const hidden = args[flag + 1]!;
      const listing = git(project, "worktree", "list", "--porcelain");
      expect(listing).toContain(`worktree ${path}\n`);
      expect(listing).not.toContain(`worktree ${hidden}\n`);
      expect(() => git(project, "worktree", "move", hidden, join(project, "stolen"))).toThrow();
      checked = true;
    }),
    offlineGh(),
  );
  const identity = (
    await implementation.createOwned(project, path, "sukuna/issue-42", "main")
  )._unsafeUnwrap();

  const removed = await implementation.removeOwned(
    project,
    path,
    identity,
    null,
    { head, branch: "sukuna/issue-42" },
    () => {},
    noLocks,
  );

  expect(removed.isOk()).toBe(true);
  expect(checked).toBe(true);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(protectedFile)).toBe(true);
  expect(git(project, "worktree", "list", "--porcelain")).not.toContain(`worktree ${path}\n`);
  expect(git(project, "branch", "--list", "sukuna/issue-42")).toBe("sukuna/issue-42");
});

it("許可した差分を新しい基準に当てた結果が今の先頭と同じときだけ、同じ変更とみなす", async () => {
  const { project } = implementationRepository();
  writeFileSync(join(project, "approved.txt"), "1\n2\n3\n4\n5\n6\n");
  git(project, "add", "approved.txt");
  git(project, "commit", "-qm", "lines");
  const base = git(project, "rev-parse", "HEAD");
  git(project, "switch", "-qc", "work");
  writeFileSync(join(project, "approved.txt"), "1\n確認した内容\n3\n4\n5\n6\n");
  git(project, "commit", "-qam", "approved");
  const approved = git(project, "rev-parse", "HEAD");
  git(project, "switch", "-q", "main");
  writeFileSync(join(project, "approved.txt"), "1\n2\n3\n4\n5\n上流の変更\n");
  git(project, "commit", "-qam", "upstream");
  const nextBase = git(project, "rev-parse", "HEAD");
  git(project, "switch", "-q", "work");
  git(project, "rebase", "-q", "main");
  const rebased = git(project, "rev-parse", "HEAD");
  writeFileSync(join(project, "approved.txt"), "1\n許可していない内容\n3\n4\n5\n上流の変更\n");
  git(project, "commit", "-q", "--amend", "-a", "--no-edit");
  const amended = git(project, "rev-parse", "HEAD");
  const implementation = createImplementationGit(createGitCli(), offlineGh());
  const previous = { base, head: approved };

  const same = {
    rebased: await implementation.sameChange(project, previous, { base: nextBase, head: rebased }),
    amended: await implementation.sameChange(project, previous, { base: nextBase, head: amended }),
  };

  expect(same).toEqual({ rebased: true, amended: false });
});

it("実装のブランチの先頭を守る間は、そのブランチの参照を更新できず、先頭が期待と違えばロックを残さずに失敗する", async () => {
  const { project, head } = implementationRepository();
  git(project, "branch", "sukuna/issue-42");
  git(project, "commit", "--allow-empty", "-qm", "next");
  const next = git(project, "rev-parse", "HEAD");
  const lock = join(project, ".git/refs/heads/sukuna/issue-42.lock");
  const implementation = createImplementationGit(createGitCli(), offlineGh());

  const stale = await implementation.protectTip(project, "sukuna/issue-42", next, noLocks);
  const staleLock = existsSync(lock);
  const held = (
    await implementation.protectTip(project, "sukuna/issue-42", head, noLocks)
  )._unsafeUnwrap();
  const update = () => git(project, "update-ref", "refs/heads/sukuna/issue-42", next, head);
  expect(update).toThrow();
  await held.release();

  expect({ stale: stale.isErr(), staleLock, lockAfterRelease: existsSync(lock) }).toEqual({
    stale: true,
    staleLock: false,
    lockAfterRelease: false,
  });
  update();
  expect(git(project, "rev-parse", "refs/heads/sukuna/issue-42")).toBe(next);
});
