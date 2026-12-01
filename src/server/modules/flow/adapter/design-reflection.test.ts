import { describe, expect, it } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { designFixture } from "../design-test-support";
import { ScriptedAgent } from "../../../../runner/modules/conversation/adapter/scripted-agent";
import { designResponseSchema } from "../../../../shared/api/design";
import { conversations } from "../../../../shared/db/schema";

describe("直接反映で確かめた版の内容を保つ", () => {
  const f = designFixture({ fakeGit: true });
  const commit = (cwd: string, file: string, contents: string, message: string) =>
    f.git.commit(cwd, message, { [file]: contents });
  const approveReviewed = async (headCommit: string, reviewed: string) => {
    const get = await f.request();
    expect(get.status).toBe(200);
    const design = designResponseSchema.parse(await get.json());
    expect(design.headCommit).toBe(headCommit);
    expect(
      design.files.find((file) => file.path === "design.md")?.hunks.flatMap((h) => h.lines),
    ).toContainEqual({
      kind: "add",
      newNo: 2,
      oldNo: null,
      text: reviewed,
    });
    expect(
      (await f.request("/api/issues/issue/design/approve", "POST", { headCommit })).status,
    ).toBe(202);
    await f.runner.design.drain();
    expect(f.events().at(-1)?.type).toBe("worktree_kept");
    expect(f.state()).toBe("ready");
  };
  const mainFile = (path: string) => f.git.fileAt(f.repository, "main", path);

  it.each([false, true])(
    "merge 中に加えた承認内容を保持する (既定ブランチが進んだ: %s)",
    async (mainAdvances) => {
      const tree = (await f.worktree())._unsafeUnwrap();
      const reference = f.git.commitObject(f.git.head(f.repository), "research notes", {
        "facts.md": "reference\n",
      });
      f.git.branch(f.repository, "research-notes", reference);
      commit(tree.path, "scope.md", "overview\n", "add design scope");
      expect(f.git.merge(tree.path, reference).commit).not.toBeNull();
      const approvedHead = commit(
        tree.path,
        "design.md",
        "first\nreviewed merge refinement\nlast\n",
        "merge notes and refine design",
      );
      expect((await f.submit()).isOk()).toBe(true);
      if (mainAdvances) commit(f.repository, "main.md", "unrelated main change\n", "advance main");
      await approveReviewed(approvedHead, "reviewed merge refinement");
      expect(mainFile("scope.md")).toBe("overview\n");
      expect(mainFile("facts.md")).toBe("reference\n");
      expect(mainFile("design.md")).toBe("first\nreviewed merge refinement\nlast\n");
    },
  );

  it.each([false, true])(
    "取り消された承認内容も既定ブランチへ入れる (取り消しあり: %s)",
    async (appliedThenReverted) => {
      const tree = await f.prepare();
      if (appliedThenReverted) {
        commit(f.repository, "main.md", "unrelated main change\n", "advance main");
        commit(f.repository, "design.md", "first\nnew\nlast\n", "cherry-pick design");
        commit(f.repository, "design.md", "first\nold\nlast\n", "revert design");
        expect(mainFile("design.md")).toBe("first\nold\nlast\n");
      }
      await approveReviewed(tree.head, "new");
      expect(mainFile("design.md")).toBe("first\nnew\nlast\n");
    },
  );

  it.each([false, true])(
    "未コミットの変更を片付けた後は同じ版を再承認できる（既定に別の変更あり: %s）",
    async (advance) => {
      const tree = await f.prepare();
      if (advance) commit(f.repository, "notes.md", "separate main change\n", "main notes");
      const originalMain = f.git.head(f.repository);
      f.git.edit(f.repository, "design.md", "first\nlocal uncommitted\nlast\n");
      const first = await f.request("/api/issues/issue/design/approve", "POST", {
        headCommit: tree.head,
      });
      expect(first.status).toBe(202);
      await f.runner.design.drain();
      expect(f.state()).toBe("design_review");
      expect(f.git.head(f.repository)).toBe(originalMain);
      const displayed = designResponseSchema.parse(await (await f.request()).json());
      expect(displayed.reflection.failure).toContain("未コミットの変更");
      expect(displayed.headCommit).toBe(tree.head);
      expect(f.git.head(tree.path)).toBe(tree.head);
      f.git.restore(f.repository, "design.md");
      const retry = await f.request("/api/issues/issue/design/approve", "POST", {
        headCommit: displayed.headCommit,
      });
      expect(retry.status).toBe(202);
      await f.runner.design.drain();
      expect(f.state()).toBe("ready");
    },
  );

  it("リモートが push を拒否した後、拒否の原因を解消すると同じ版を再承認できる", async () => {
    f.options({ usesGithub: true });
    const tree = await f.prepare();
    commit(f.repository, "notes.md", "separate remote main change\n", "main notes");
    f.git.push(f.repository, "main");
    const main = f.git.remoteHeadOf(f.repository, "main");
    f.git.failNext(
      "design.reflect",
      "既定ブランチへ push できませんでした: remote: branch is protected。反映のしかたを PR にすると入れられます",
    );
    const response = await f.request("/api/issues/issue/design/approve", "POST", {
      headCommit: tree.head,
    });
    expect(response.status).toBe(202);
    await f.runner.design.drain();
    expect(f.state()).toBe("design_review");
    expect(f.git.remoteHeadOf(f.repository, "main")).toBe(main);
    const displayed = designResponseSchema.parse(await (await f.request()).json());
    expect(displayed.reflection.failure).toContain("既定ブランチへ push できませんでした");
    expect(displayed.headCommit).toBe(tree.head);
    expect(f.git.head(tree.path)).toBe(tree.head);
    const retry = await f.request("/api/issues/issue/design/approve", "POST", {
      headCommit: displayed.headCommit,
    });
    expect(retry.status).toBe(202);
    await f.runner.design.drain();
    expect(f.state()).toBe("ready");
  });

  it("別のブランチの参照を動かさずに反映する", async () => {
    const tree = await f.prepare();
    f.git.branch(f.repository, "developer-review-copy", tree.head);
    const previous = commit(f.repository, "notes.md", "main change\n", "advance main");
    expect(
      (await f.request("/api/issues/issue/design/approve", "POST", { headCommit: tree.head }))
        .status,
    ).toBe(202);
    await f.runner.design.drain();

    expect(f.state()).toBe("ready");
    expect(f.git.parent(f.git.branchHead(f.repository, "main")!)).toBe(previous);
    expect(f.git.branchHead(f.repository, "developer-review-copy")).toBe(tree.head);
    expect(f.git.branchHead(f.repository, tree.branch)).toBe(tree.head);
    expect(readFileSync(join(f.repository, "notes.md"), "utf8")).toBe("main change\n");
    expect(readFileSync(join(f.repository, "design.md"), "utf8")).toBe("first\nnew\nlast\n");
    expect(f.git.uncommitted(f.repository)).toEqual([]);
  });

  it("既定ブランチの作業場所が確認後に切り替わると反映を保留する", async () => {
    const tree = await f.prepare();
    const developerBefore = f.git.branch(f.repository, "developer-lab");
    const mainBefore = commit(f.repository, "notes.md", "main change\n", "advance main");
    let switched = false;
    f.git.before("design.reflect", () => {
      if (switched) return;
      switched = true;
      f.git.checkout(f.repository, { branch: "developer-lab" });
    });
    expect(
      (await f.request("/api/issues/issue/design/approve", "POST", { headCommit: tree.head }))
        .status,
    ).toBe(202);
    await f.runner.design.drain();

    expect(switched).toBe(true);
    expect(f.state()).toBe("design_review");
    expect(f.git.branchHead(f.repository, "main")).toBe(mainBefore);
    expect(f.git.head(f.repository)).toBe(developerBefore);
    expect(f.git.currentBranch(f.repository)).toBe("developer-lab");
    expect(f.git.uncommitted(f.repository)).toEqual([]);
    expect(readFileSync(join(f.repository, "design.md"), "utf8")).toBe("first\nold\nlast\n");
  });

  it("既定ブランチが未チェックアウトの場合に更新を保留する（切り替えなし）", async () => {
    const tree = await f.prepare();
    f.git.checkout(f.repository, { branch: "developer" });
    const mainBefore = f.git.branchHead(f.repository, "main");
    const approve = () =>
      f.request("/api/issues/issue/design/approve", "POST", { headCommit: tree.head });

    expect((await approve()).status).toBe(202);
    await f.runner.design.drain();

    expect(f.state()).toBe("design_review");
    const status = designResponseSchema.parse(await (await f.request()).json());
    expect(status.reflection.failure).toContain("既定ブランチを開き直して");
    expect(f.git.branchHead(f.repository, "main")).toBe(mainBefore);
    expect(f.git.branchHead(f.repository, "developer")).toBe(mainBefore);
    expect(readFileSync(join(f.repository, "design.md"), "utf8")).toBe("first\nold\nlast\n");
    expect(f.git.uncommitted(f.repository)).toEqual([]);
    f.git.checkout(f.repository, { branch: "main" });

    expect((await approve()).status).toBe(202);
    await f.runner.design.drain();
    expect(f.state()).toBe("ready");
    expect(readFileSync(join(f.repository, "design.md"), "utf8")).toBe("first\nnew\nlast\n");
    expect(f.git.uncommitted(f.repository)).toEqual([]);
  });

  it.each([
    { github: false, conflict: true },
    { github: true, conflict: true },
    { github: false, conflict: false },
    { github: true, conflict: false },
  ])(
    "既定ブランチとの合成（GitHub $github、競合 $conflict）で表示した設計を守る",
    async ({ github, conflict }) => {
      f.runner.runtime.options.agent = new ScriptedAgent({ rules: [], fallback: [{ hold: true }] });
      const base = "header\nold\nseparator\nfooter\n";
      commit(f.repository, "design.md", base, "separate changes");
      if (github) {
        f.git.push(f.repository, "main");
        f.options({ usesGithub: true });
      }
      const tree = (await f.worktree())._unsafeUnwrap();
      const head = commit(
        tree.path,
        "design.md",
        base.replace("old", "approved"),
        "approved edits",
      );
      expect((await f.submit()).isOk()).toBe(true);
      const upstream = conflict
        ? base.replace("old", "upstream")
        : base.replace("footer", "upstream footer");
      const old = commit(f.repository, "design.md", upstream, "update default branch");
      if (github) f.git.push(f.repository, "main");

      expect(
        (await f.request("/api/issues/issue/design/approve", "POST", { headCommit: head })).status,
      ).toBe(202);
      await f.runner.design.drain();

      const target = () =>
        github
          ? f.git.remoteHeadOf(f.repository, "main")!
          : f.git.branchHead(f.repository, "main")!;
      expect(f.git.head(tree.path)).toBe(head);
      if (conflict) {
        expect(f.state()).toBe("design");
        expect(target()).toBe(old);
        expect(f.events().find(({ type }) => type === "design_conflict_found")?.payload).toEqual({
          paths: ["design.md"],
          targetCommit: old,
          round: 1,
        });
        expect(f.runner.runtime.store.events("design")).toContainEqual(
          expect.objectContaining({
            type: "user_message",
            payload: expect.objectContaining({
              origin: "flow",
              text: expect.stringMatching(/^承認された設計を既定ブランチへ反映しようとしたところ/),
            }),
          }),
        );
      } else {
        expect(f.state()).toBe("ready");
        expect(f.git.fileAt(f.repository, target(), "design.md")).toBe(
          upstream.replace("old", "approved"),
        );
      }
    },
  );

  it("設計の会話が複数ある issue の反映に失敗すると、いちばん新しい設計の会話をお知らせに付ける", async () => {
    f.db
      .insert(conversations)
      .values({
        id: "archived-design",
        projectId: "project",
        issueId: "issue",
        sessionId: "archived-design-session",
        kind: "design",
        cwd: f.repository,
        closedAt: 1,
      })
      .run();
    const base = "header\nold\nfooter\n";
    commit(f.repository, "design.md", base, "separate changes");
    const tree = (await f.worktree())._unsafeUnwrap();
    const head = commit(tree.path, "design.md", base.replace("old", "approved"), "approved");
    expect((await f.submit()).isOk()).toBe(true);
    f.git.edit(f.repository, "design.md", base.replace("old", "local uncommitted"));

    expect(
      (await f.request("/api/issues/issue/design/approve", "POST", { headCommit: head })).status,
    ).toBe(202);
    await f.runner.design.drain();

    expect(f.events().at(-1)?.type).toBe("design_reflect_failed");
    await expect
      .poll(() => f.changes)
      .toContainEqual(
        expect.objectContaining({ kind: "notice", level: "error", conversation_id: "design" }),
      );
  });
});
