import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

const script = fileURLToPath(new URL("./mutation-changed.sh", import.meta.url));
const base = "1111111111111111111111111111111111111111";

describe("変えた行だけに変異テストを流すスクリプト", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;

  const diff = (text: string, exitCode = 0) => {
    writeFileSync(join(root, "diff.txt"), text);
    writeFileSync(join(root, "exit.txt"), String(exitCode));
  };
  const run = (ref: string) => spawnSync("sh", [script, ref], { cwd: root, env, encoding: "utf8" });
  const gitArgs = () => readFileSync(join(root, "git-args.txt"), "utf8");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sukuna-mutation-changed-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "vp"), '#!/bin/sh\necho "vp $*"\n');
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${join(root, "git-args.txt")}'\ncode=$(cat '${join(root, "exit.txt")}')\nif [ "$code" != 0 ]; then echo "fatal: bad revision" >&2; exit "$code"; fi\ncat '${join(root, "diff.txt")}'\n`,
    );
    chmodSync(join(bin, "vp"), 0o755);
    chmodSync(join(bin, "git"), 0o755);
    env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("変えた行と足したファイルの行の範囲を渡し、テストのファイルは渡さない", () => {
    diff(
      [
        "diff --git a/src/a.test.ts b/src/a.test.ts",
        "index 0000001..0000002 100644",
        "--- a/src/a.test.ts",
        "+++ b/src/a.test.ts",
        "@@ -1 +1 @@",
        "-t1",
        "+t2",
        "diff --git a/src/a.ts b/src/a.ts",
        "index 0000003..0000004 100644",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -2,2 +2,2 @@",
        "-l2",
        "-l3",
        "+x2",
        "+x3",
        "diff --git a/src/b.ts b/src/b.ts",
        "new file mode 100644",
        "index 0000000..0000005",
        "--- /dev/null",
        "+++ b/src/b.ts",
        "@@ -0,0 +1,2 @@",
        "+b1",
        "+b2",
        "",
      ].join("\n"),
    );

    const result = run(base);

    expect({ status: result.status, stdout: result.stdout }).toEqual({
      status: 0,
      stdout:
        "変異テストの対象: src/a.ts:2-3,src/b.ts:1-2\nvp run mutation --mutate src/a.ts:2-3,src/b.ts:1-2\n",
    });
  });

  it("利用者の git の設定に左右されない差分を、基準からの src のソースに限って頼む", () => {
    diff("");

    run(base);

    expect(gitArgs()).toBe(
      `diff -U0 --no-color --no-ext-diff --src-prefix=a/ --dst-prefix=b/ --diff-filter=AMR ${base}...HEAD -- src/*.ts src/*.tsx\n`,
    );
  });

  it("1 行だけ変えたときもその行を渡す", () => {
    diff(
      [
        "diff --git a/src/a.ts b/src/a.ts",
        "index 0000003..0000004 100644",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -4 +4 @@",
        "-l4",
        "+x4",
        "",
      ].join("\n"),
    );

    const result = run(base);

    expect({ status: result.status, stdout: result.stdout }).toEqual({
      status: 0,
      stdout: "変異テストの対象: src/a.ts:4-4\nvp run mutation --mutate src/a.ts:4-4\n",
    });
  });

  it("行を消しただけでテストしか足していなければ、変異テストを流さずに終わる", () => {
    diff(
      [
        "diff --git a/src/a.test.ts b/src/a.test.ts",
        "--- a/src/a.test.ts",
        "+++ b/src/a.test.ts",
        "@@ -1 +1 @@",
        "-t1",
        "+t2",
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -4 +3,0 @@",
        "-l4",
        "",
      ].join("\n"),
    );

    const result = run(base);

    expect({ status: result.status, stdout: result.stdout }).toEqual({
      status: 0,
      stdout: `変異テストの対象になる行は変わっていない (${base}...HEAD)\n`,
    });
  });

  it("基準の ref を解決できなければ、変異テストを流さずに失敗する", () => {
    diff("", 128);

    const result = run("origin/nonexistent");

    expect({ failed: result.status !== 0, stdout: result.stdout }).toEqual({
      failed: true,
      stdout: "",
    });
  });
});
