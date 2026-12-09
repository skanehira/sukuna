import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createHarnessGit } from "./harness-git";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "sukuna-harness-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Sukuna test",
      "-c",
      "user.email=harness@example.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

function commitPlugin(source: string, version: string) {
  mkdirSync(join(source, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(source, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "harness", version }),
  );
  git(source, "add", "-A");
  git(source, "commit", "-qm", version);
  return git(source, "rev-parse", "HEAD");
}

it("2 回目からの取得は、取得元を読み、fetch で足されたコミットを取得元の HEAD のブランチの先頭として読む", async () => {
  const source = join(root, "source");
  mkdirSync(source);
  git(source, "init", "-q", "-b", "trunk");
  commitPlugin(source, "0.1.0");
  const harness = createHarnessGit();
  const mirror = join(root, "state", "harness", "repo.git");
  (await harness.cloneMirror(source, mirror))._unsafeUnwrap();
  const second = commitPlugin(source, "0.2.0");

  expect((await harness.remoteUrl(mirror))._unsafeUnwrap()).toBe(source);
  (await harness.fetch(mirror))._unsafeUnwrap();
  const branch = (await harness.headBranch(mirror))._unsafeUnwrap();
  expect(branch).toBe("trunk");
  expect((await harness.branchCommit(mirror, branch!))._unsafeUnwrap()).toBe(second);
  const destination = join(root, "state", "harness", "versions", `${second}.tmp-1`);
  (await harness.archive(mirror, second, destination))._unsafeUnwrap();
  expect(readFileSync(join(destination, ".claude-plugin", "plugin.json"), "utf8")).toBe(
    JSON.stringify({ name: "harness", version: "0.2.0" }),
  );
});

it("取得元は url.<base>.insteadOf の書き換えをせず、clone したときの値のまま読む", async () => {
  const source = join(root, "source");
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  commitPlugin(source, "0.1.0");
  const harness = createHarnessGit();
  const mirror = join(root, "repo.git");
  (await harness.cloneMirror(source, mirror))._unsafeUnwrap();
  git(mirror, "config", `url.file://${root}/.insteadOf`, `${root}/`);

  expect((await harness.remoteUrl(mirror))._unsafeUnwrap()).toBe(source);
});

it("取得できない取得元の clone は、git の出力の 1 行目を理由にして失敗する", async () => {
  const missing = join(root, "missing");
  const result = await createHarnessGit().cloneMirror(missing, join(root, "repo.git"));

  expect(result._unsafeUnwrapErr()).toEqual({
    message: `fatal: repository '${missing}' does not exist`,
  });
});

it("1 つのコマンドが期限までに終わらなければ、止めて失敗にする", async () => {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => sockets.add(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const result = await createHarnessGit(new AbortController().signal, 200).cloneMirror(
      `http://127.0.0.1:${port}/harness.git`,
      join(root, "repo.git"),
    );

    expect(result._unsafeUnwrapErr()).toEqual({ message: "The operation was aborted" });
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

it("展開先に書けなければ、tar の失敗を失敗にする", async () => {
  const source = join(root, "source");
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  const commit = commitPlugin(source, "0.1.0");
  const harness = createHarnessGit();
  const mirror = join(root, "repo.git");
  (await harness.cloneMirror(source, mirror))._unsafeUnwrap();
  const destination = join(root, "versions", `${commit}.tmp-1`);
  mkdirSync(destination, { recursive: true });
  chmodSync(destination, 0o500);
  try {
    expect(() => writeFileSync(join(destination, "probe"), "")).toThrow();

    const result = await harness.archive(mirror, commit, destination);

    expect(result.isErr()).toBe(true);
  } finally {
    chmodSync(destination, 0o700);
  }
});
