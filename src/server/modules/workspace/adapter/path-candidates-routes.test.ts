import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import { createTempHome, removeTempHome } from "../../../../shared/db/test-helpers";
import { createApp } from "../../../app";
import { incomingWith } from "../../identity/test-support";
import { createProjectDependencies } from "./project-dependencies";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function homeTree() {
  const home = realpathSync(createTempHome());
  cleanups.push(() => removeTempHome(home));
  for (const directory of [
    "src/shop-api/.git",
    "src/shop-notes",
    "src/shop-web",
    "src/wt-feature",
    "src/target",
    ".config",
    "locked",
    "Mail",
  ])
    mkdirSync(join(home, directory), { recursive: true });
  writeFileSync(join(home, "src/shop.txt"), "file\n");
  writeFileSync(join(home, "src/wt-feature/.git"), "gitdir: /elsewhere\n");
  writeFileSync(join(home, "notes.txt"), "file\n");
  symlinkSync(join(home, "src/target"), join(home, "src/link-dir"));
  symlinkSync(join(home, "src/shop.txt"), join(home, "src/link-file"));
  symlinkSync(join(home, "src/missing"), join(home, "src/link-broken"));
  return home;
}

type Reader = Parameters<typeof createProjectDependencies>[1]["directories"];
function routes(
  home: string,
  options: { directories?: Reader; wait?: (ms: number) => Promise<void> } = {},
) {
  const app = createApp({
    build: "test",
    projects: createProjectDependencies(
      () => {
        throw new Error("候補の問い合わせはデータベースを開かない");
      },
      {
        runner: () => ({ forward: async () => Response.json({}) }),
        changed: () => {},
        home,
        ...options,
      },
    ),
  });
  return async (query: string) => {
    const response = await app.request(
      `/api/path-candidates${query}`,
      {},
      incomingWith("127.0.0.1", 1234),
    );
    return { status: response.status, body: await response.json() };
  };
}

const listed = (entries: { name: string; repository: boolean }[], repository = false) => ({
  status: 200,
  body: { entries, truncated: false, status: "listed", repository },
});
const empty = (status: "missing" | "unreadable") => ({
  status: 200,
  body: { entries: [], truncated: false, status, repository: false },
});
const directory = (path: string) => `?directory=${encodeURIComponent(path)}`;

it("~/ なら、ホームディレクトリの直下のディレクトリを . で始まるものも含めて大文字と小文字を区別しない名前の順に返す", async () => {
  const request = routes(homeTree());
  expect(await request(directory("~/"))).toEqual(
    listed([
      { name: ".config", repository: false },
      { name: "locked", repository: false },
      { name: "Mail", repository: false },
      { name: "src", repository: false },
    ]),
  );
});

it("直下のディレクトリとディレクトリを指すリンクだけを返し、直下に .git のディレクトリがあるものを Git のリポジトリとし、.git がファイルの worktree はリポジトリとしない", async () => {
  const request = routes(homeTree());
  expect(await request(directory("~/src/"))).toEqual(
    listed([
      { name: "link-dir", repository: false },
      { name: "shop-api", repository: true },
      { name: "shop-notes", repository: false },
      { name: "shop-web", repository: false },
      { name: "target", repository: false },
      { name: "wt-feature", repository: false },
    ]),
  );
});

it("/ で始まる探すディレクトリ自身の直下に .git のディレクトリがあれば、最上位の repository を真にする", async () => {
  const home = homeTree();
  const request = routes(home);
  expect(await request(directory(`${home}/src/shop-api/`))).toEqual(
    listed([{ name: ".git", repository: false }], true),
  );
});

it.each([
  ["探すディレクトリが無い", "~/nothing/"],
  ["探すディレクトリがディレクトリでない", "~/notes.txt/"],
])("%sときは、200 で missing を返す", async (_case, path) => {
  const request = routes(homeTree());
  expect(await request(directory(path))).toEqual(empty("missing"));
});

it("読む権限の無いディレクトリは、200 で unreadable を返す", async () => {
  const home = homeTree();
  chmodSync(join(home, "locked"), 0o000);
  cleanups.push(() => chmodSync(join(home, "locked"), 0o755));
  const request = routes(home);
  expect(await request(directory("~/locked/"))).toEqual(empty("unreadable"));
});

it("一覧を読んだ後の確かめまでを 3 秒で終えられないときは、unreadable を返す", async () => {
  const waits: number[] = [];
  let startStat = () => {};
  const statStarted = new Promise<void>((resolve) => {
    startStat = resolve;
  });
  const request = routes(homeTree(), {
    directories: {
      readdir: (path) => readdir(path, { withFileTypes: true }),
      stat: () => {
        startStat();
        return new Promise(() => {});
      },
    },
    wait: async (ms) => {
      waits.push(ms);
      await statStarted;
    },
  });
  expect({ response: await request(directory("~/src/")), waits }).toEqual({
    response: empty("unreadable"),
    waits: [3000],
  });
});

it("探すディレクトリが / で終わらないときは 400 を返す", async () => {
  const request = routes(homeTree());
  expect(await request(directory("~/src"))).toEqual({
    status: 400,
    body: {
      error: {
        code: "invalid_input",
        message: "パスは / または ~/ で始まり、/ で終わる形で指定してください。",
      },
    },
  });
});
