import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { git } from "../../../../server/modules/flow/design-test-support";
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
