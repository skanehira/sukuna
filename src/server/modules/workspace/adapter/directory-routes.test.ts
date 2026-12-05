import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import { createApp } from "../../../app";
import { incomingWith } from "../../identity/test-support";
import type { WorkspaceDependencies } from "../domain/ports";
import { createWorkspaceDependencies } from "./dependencies";
import { createIgnoreCheck } from "./git-cli";

let databaseHome: string;
let database: OpenedDatabase;
let root: string;
let cwd: string;
let other: string;
let home: string;

beforeEach(() => {
  databaseHome = createTempHome();
  database = openMigratedDatabase(databaseHome);
  root = realpathSync(mkdtempSync(join(tmpdir(), "sukuna-directory-")));
  cwd = join(root, "repo");
  other = join(root, "other");
  home = join(root, "home");
  for (const directory of [
    join(cwd, "node_modules"),
    join(cwd, "src", "build"),
    join(other, "dist"),
    join(home, "docs"),
  ])
    mkdirSync(directory, { recursive: true });
  for (const repository of [cwd, other])
    execFileSync("git", ["init", "--quiet"], { cwd: repository });
  writeFileSync(join(cwd, ".gitignore"), "node_modules/\n/build\n");
  writeFileSync(join(cwd, "README.md"), "readme\n");
  writeFileSync(join(other, ".gitignore"), "dist/\n");
  writeFileSync(join(other, "notes.md"), "outside secret\n");
  writeFileSync(join(home, "memo.txt"), "memo\n");
  symlinkSync(join(home, "docs"), join(home, "link-dir"));
  symlinkSync(join(home, "memo.txt"), join(home, "link-file"));
  symlinkSync(join(home, "nothing"), join(home, "link-broken"));
  database.sqlite
    .prepare(
      "INSERT INTO projects (id, name, path, default_branch) VALUES ('p', 'test', ?, 'main')",
    )
    .run(cwd);
  database.sqlite
    .prepare("INSERT INTO conversations (id, project_id, kind, cwd) VALUES ('c', 'p', 'chat', ?)")
    .run(cwd);
});

afterEach(() => {
  database.close();
  removeTempHome(databaseHome);
  rmSync(root, { recursive: true, force: true });
});

async function request(
  path: string,
  override: (deps: WorkspaceDependencies) => WorkspaceDependencies = (deps) => deps,
  wait?: (ms: number, signal: AbortSignal) => Promise<void>,
) {
  const app = createApp({
    build: "test",
    workspace: override(createWorkspaceDependencies(() => database.db, undefined, { home, wait })),
  });
  const response = await app.request(path, undefined, incomingWith("127.0.0.1", 50000));
  return { status: response.status, body: await response.json() };
}
const directory = (path: string, id = "c") =>
  request(`/api/conversations/${id}/directory?path=${encodeURIComponent(path)}`);
const listed = (entries: [string, boolean][]) => ({
  status: 200,
  body: {
    entries: entries.map(([name, isDirectory]) => ({ name, directory: isDirectory })),
    truncated: false,
    status: "listed",
  },
});
const empty = (status: "missing" | "unreadable") => ({
  status: 200,
  body: { entries: [], truncated: false, status },
});

it.each([
  {
    name: "./ は作業ディレクトリを読み、.gitignore に書いたディレクトリと .git を除く",
    path: () => "./",
    entries: [
      [".gitignore", false],
      ["README.md", false],
      ["src", true],
    ] as [string, boolean][],
  },
  {
    name: "作業ディレクトリを絶対パスで指しても、.gitignore に書いたディレクトリと .git を除く",
    path: () => `${cwd}/`,
    entries: [
      [".gitignore", false],
      ["README.md", false],
      ["src", true],
    ] as [string, boolean][],
  },
  {
    name: "作業ディレクトリの下のディレクトリでは、作業ディレクトリからのパスで .gitignore を当てる",
    path: () => "./src/",
    entries: [["build", true]] as [string, boolean][],
  },
  {
    name: "../ は作業ディレクトリの 1 つ上を読む",
    path: () => "../",
    entries: [
      ["home", true],
      ["other", true],
      ["repo", true],
    ] as [string, boolean][],
  },
  {
    name: "作業ディレクトリの外の別の git のリポジトリでは、.gitignore に書いたディレクトリも .git も返す",
    path: () => `${other}/`,
    entries: [
      [".git", true],
      [".gitignore", false],
      ["dist", true],
      ["notes.md", false],
    ] as [string, boolean][],
  },
  {
    name: "~/ はホームディレクトリを読み、ディレクトリを指すリンクだけを directory にする",
    path: () => "~/",
    entries: [
      ["docs", true],
      ["link-broken", false],
      ["link-dir", true],
      ["link-file", false],
      ["memo.txt", false],
    ] as [string, boolean][],
  },
])("$name", async ({ path, entries }) => {
  expect(await directory(path())).toEqual(listed(entries));
});

it("git の判定が失敗したときは、.git だけを除き、.gitignore に書いたディレクトリも返す", async () => {
  const failing = createIgnoreCheck({
    run: async () => ({
      stdout: "node_modules\0",
      stderr: "fatal: index file corrupt",
      exitCode: 128,
    }),
  });
  expect(
    await request(`/api/conversations/c/directory?path=${encodeURIComponent("./")}`, (deps) => ({
      ...deps,
      ignore: failing,
    })),
  ).toEqual(
    listed([
      [".gitignore", false],
      ["node_modules", true],
      ["README.md", false],
      ["src", true],
    ]),
  );
});

it("探すディレクトリが無ければ、200 で missing を返す", async () => {
  expect(await directory(`${root}/nothing/`)).toEqual(empty("missing"));
});

it("読む権限の無いディレクトリは、200 で unreadable を返す", async () => {
  const locked = join(root, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o000);
  try {
    expect(await directory(`${locked}/`)).toEqual(empty("unreadable"));
  } finally {
    chmodSync(locked, 0o755);
  }
});

it("一覧を読んでから .gitignore で除くまでを 3 秒で終えられないときは、unreadable を返す", async () => {
  const waits: number[] = [];
  let startIgnore = () => {};
  const ignoreStarted = new Promise<void>((resolve) => {
    startIgnore = resolve;
  });
  const response = await request(
    `/api/conversations/c/directory?path=${encodeURIComponent("./")}`,
    (deps) => ({
      ...deps,
      ignore: {
        ignored: () => {
          startIgnore();
          return new Promise(() => {});
        },
      },
    }),
    async (ms) => {
      waits.push(ms);
      await ignoreStarted;
    },
  );
  expect({ response, waits }).toEqual({ response: empty("unreadable"), waits: [3000] });
});

it.each([
  {
    name: "形の違うパス",
    id: "c",
    path: "src/",
    status: 400,
    error: {
      code: "invalid_input",
      message: "パスは /、~/、./、../ のどれかで始まり、/ で終わる形で指定してください。",
    },
  },
  {
    name: "無い会話",
    id: "missing",
    path: "/",
    status: 404,
    error: { code: "not_found", message: "会話がありません" },
  },
])("$name には $status を返す", async ({ id, path, status, error }) => {
  expect(await directory(path, id)).toEqual({ status, body: { error } });
});

it("作業ディレクトリが無い会話では、./ は 409 を返し、絶対パスは読める", async () => {
  rmSync(cwd, { recursive: true, force: true });
  expect([await directory("./"), await directory(`${home}/docs/`)]).toEqual([
    {
      status: 409,
      body: {
        error: { code: "conflict", message: `この会話の作業ディレクトリがありません (${cwd})` },
      },
    },
    listed([]),
  ]);
});

it("作業ディレクトリの外のファイルの中身は、ファイルの API では 400 で拒む", async () => {
  expect(
    await request(
      `/api/conversations/c/files/content?path=${encodeURIComponent(join(other, "notes.md"))}`,
    ),
  ).toEqual({
    status: 400,
    body: {
      error: { code: "invalid_input", message: "会話のディレクトリの外のファイルは開けません" },
    },
  });
});
