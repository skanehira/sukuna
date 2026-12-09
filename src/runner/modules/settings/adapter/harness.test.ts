import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import { settings } from "../../../../shared/db/schema";
import type { HarnessState } from "../../../../shared/settings/harness";
import { ManualClock } from "../../../../test/manual-clock";
import { createHarnessFiles, createHarnessSettings } from "./harness-files";
import { FakeHarnessGit } from "./harness-test-support";
import { createHarness } from "../usecase/harness";

const minute = 60_000;
const commitA = "a".repeat(40);
const commitB = "b".repeat(40);

let home: string;
let database: OpenedDatabase;
afterEach(() => {
  database?.close();
  if (home) removeTempHome(home);
});

function setup(
  repository: string | null,
  state?: HarnessState,
  failure: (error: unknown) => void = (error) => {
    throw error;
  },
) {
  home = createTempHome();
  database = openMigratedDatabase(home);
  const put = (key: string, value: unknown) =>
    database.db
      .insert(settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: settings.key, set: { value } })
      .run();
  if (repository !== null) put("harness_repository", repository);
  if (state) put("harness_state", state);
  const git = new FakeHarnessGit();
  const clock = new ManualClock(1_000);
  const store = createHarnessSettings(database.db);
  const writes: HarnessState[] = [];
  const changes: string[] = [];
  let uuid = 0;
  const files = createHarnessFiles(join(home, "state"));
  const harness = createHarness({
    git,
    files,
    settings: {
      ...store,
      write: (value) => {
        writes.push(value);
        store.write(value);
      },
    },
    clock,
    uuid: () => `u${++uuid}`,
    home: "/home/me",
    changed: () => changes.push("harness"),
    currentChanged: () => changes.push("current"),
    failure,
  });
  const versions = () => readdirSync(join(files.root, "versions")).sort();
  return { git, clock, harness, writes, changes, put, store, root: files.root, versions };
}

const source = "https://github.com/me/harness.git";

describe("ハーネスの取得", () => {
  it("取得に失敗すると、理由を失敗の状態に書き、同じリポジトリで前に取得した版を使い続ける", async () => {
    const t = setup("me/harness");
    t.git.plugin(source, commitA, { name: "harness", version: "0.1.0" });
    t.harness.start();
    await t.harness.idle();

    t.git.sources.get(source)!.failure = "fatal: unable to access 'https://github.com/'";
    t.clock.time += 5 * minute;
    t.harness.refresh();
    await t.harness.idle();

    const current = {
      name: "harness",
      version: "0.1.0",
      commit: commitA,
      path: join(t.root, "versions", commitA),
      preparedAt: 1_000,
    };
    expect(t.store.state()).toEqual({
      repository: "me/harness",
      status: "failed",
      current,
      error: { message: "fatal: unable to access 'https://github.com/'", at: 1_000 + 5 * minute },
    });
    const lease = t.harness.borrow();
    expect(lease?.current).toEqual(current);
    expect(existsSync(join(t.root, "repo.git"))).toBe(false);
  });

  it("前に取得した版が無いまま失敗すると、版の無い失敗を書き、版を貸さない", async () => {
    const t = setup("me/harness");
    t.harness.start();
    await t.harness.idle();

    expect(t.writes).toEqual([
      { repository: "me/harness", status: "preparing", current: null, error: null },
      {
        repository: "me/harness",
        status: "failed",
        current: null,
        error: { message: `fatal: repository '${source}' does not exist`, at: 1_000 },
      },
    ]);
    expect(t.harness.borrow()).toBeNull();
  });

  it("同じ理由の失敗が続くあいだは書き直さず、失敗し始めた時刻を残す", async () => {
    const t = setup("me/harness");
    t.harness.start();
    await t.harness.idle();
    const written = t.writes.length;
    const notices = t.changes.length;

    await t.clock.advance(10 * minute);
    await t.harness.idle();

    expect(t.git.calls).toEqual([`clone ${source}`, `clone ${source}`]);
    expect(t.writes.length).toBe(written);
    expect(t.changes.length).toBe(notices);
  });

  it("新しい版を取得しても、借りている版のディレクトリは返すまで残し、次に借りると新しい版を渡す", async () => {
    const t = setup("me/harness");
    t.git.plugin(source, commitA, { name: "harness", version: "0.1.0" });
    t.harness.start();
    await t.harness.idle();
    const running = t.harness.borrow()!;

    t.git.plugin(source, commitB, { name: "harness", version: "0.2.0" });
    t.clock.time += minute;
    t.harness.refresh();
    await t.harness.idle();

    expect(running.current.commit).toBe(commitA);
    expect(t.versions()).toEqual([commitA, commitB]);
    const next = t.harness.borrow()!;
    expect(next.current).toEqual({
      name: "harness",
      version: "0.2.0",
      commit: commitB,
      path: join(t.root, "versions", commitB),
      preparedAt: 1_000 + minute,
    });
    expect(t.changes.filter((change) => change === "current")).toEqual(["current", "current"]);

    running.release();
    await t.harness.idle();
    expect(t.versions()).toEqual([commitB]);
  });

  it("止めると、途中の取得の結果を書かずに終える", async () => {
    const t = setup("me/harness");
    t.git.plugin(source, commitA, { name: "harness", version: "0.1.0" });
    t.git.hold();
    t.harness.start();
    await t.git.entered;

    const stopping = t.harness.stop();
    t.git.releaseHold();
    await stopping;

    expect(t.writes).toEqual([
      { repository: "me/harness", status: "preparing", current: null, error: null },
    ]);
  });

  it("中身の変わらない取得では書き直さず、版を使い始めた時刻を残す", async () => {
    const t = setup("me/harness");
    t.git.plugin(source, commitA, { name: "harness", version: "0.1.0" });
    t.harness.start();
    await t.harness.idle();
    const written = t.writes.length;

    t.clock.time += 5 * minute;
    t.harness.refresh();
    await t.harness.idle();

    expect(t.writes.length).toBe(written);
    expect(t.harness.borrow()?.current.preparedAt).toBe(1_000);
  });

  it("前の取得の終わりからちょうど 10 分で次を取得する", async () => {
    const t = setup("me/harness");
    t.git.plugin(source, commitA, { name: "harness", version: null });
    t.harness.start();
    await t.harness.idle();
    expect(t.git.calls).toEqual([`clone ${source}`]);

    await t.clock.advance(10 * minute - 1);
    expect(t.git.calls).toEqual([`clone ${source}`]);
    await t.clock.advance(1);
    await t.harness.idle();
    expect(t.git.calls).toEqual([`clone ${source}`, "remote url", "fetch"]);
  });

  it("取得の途中に来たきっかけは、終わってから 1 回だけ取得する", async () => {
    const t = setup("me/harness");
    t.git.plugin(source, commitA, { name: "harness", version: "0.1.0" });
    t.git.hold();
    t.harness.start();
    await t.git.entered;
    t.harness.refresh();
    t.harness.refresh();
    t.git.releaseHold();
    await t.harness.idle();

    expect(t.git.calls).toEqual([`clone ${source}`, "remote url", "fetch"]);
  });

  it("取得元を替えると、前の clone を消して新しい取得元から clone し、新しい版ができるまで版を貸さない", async () => {
    const t = setup("me/harness");
    t.git.plugin(source, commitA, { name: "harness", version: "0.1.0" });
    t.git.plugin("/home/me/fork", commitB, { name: "fork", version: "1.0.0" });
    t.harness.start();
    await t.harness.idle();

    t.put("harness_repository", "~/fork");
    expect(t.harness.borrow()).toBeNull();
    t.git.hold();
    t.harness.refresh();
    await t.git.entered;
    expect(t.store.state()).toEqual({
      repository: "~/fork",
      status: "preparing",
      current: null,
      error: null,
    });
    t.git.releaseHold();
    await t.harness.idle();

    expect(t.git.calls.slice(1)).toEqual(["remote url", "clone /home/me/fork"]);
    expect(t.harness.borrow()?.current.name).toBe("fork");
    expect(t.versions()).toEqual([commitB]);
  });

  it("設定を外すと、版を無しにして none を書き、版を貸さない", async () => {
    const t = setup("me/harness");
    t.git.plugin(source, commitA, { name: "harness", version: "0.1.0" });
    t.harness.start();
    await t.harness.idle();

    database.sqlite.prepare("DELETE FROM settings WHERE key = 'harness_repository'").run();
    t.harness.refresh();
    await t.harness.idle();

    expect(t.store.state()).toEqual({
      repository: null,
      status: "none",
      current: null,
      error: null,
    });
    expect(t.harness.borrow()).toBeNull();
    expect(t.versions()).toEqual([]);
  });

  it.each([
    [
      "取得元の HEAD がブランチを指さない",
      { branch: null },
      "取得元の HEAD がブランチを指していません",
    ],
    ["plugin.json が無い", { files: {} }, ".claude-plugin/plugin.json を読めません"],
    [
      "plugin.json の name が空",
      { files: { ".claude-plugin/plugin.json": JSON.stringify({ name: "" }) } },
      ".claude-plugin/plugin.json を読めません",
    ],
  ])("%s ときは失敗の理由を書く", async (_label, patch, message) => {
    const t = setup("me/harness");
    t.git.plugin(source, commitA, { name: "harness" });
    Object.assign(t.git.sources.get(source)!, patch);
    t.harness.start();
    await t.harness.idle();

    expect(t.store.state()).toEqual({
      repository: "me/harness",
      status: "failed",
      current: null,
      error: { message, at: 1_000 },
    });
  });

  it("取得の途中のファイルの操作が例外を投げると、失敗の状態に理由を書き、例外をログに出す", async () => {
    const failures: unknown[] = [];
    const t = setup("me/harness", undefined, (error) => failures.push(error));
    t.git.plugin(source, commitA, { name: "harness" });
    t.git.sources.get(source)!.files = { ".claude-plugin/plugin.json/x": "{}" };
    t.harness.start();
    await t.harness.idle();

    expect(t.store.state()).toEqual({
      repository: "me/harness",
      status: "failed",
      current: null,
      error: { message: ".claude-plugin/plugin.json を読めません", at: 1_000 },
    });
    expect(failures.map((error) => (error as NodeJS.ErrnoException).code)).toEqual(["EISDIR"]);
  });

  it("取得元を clone する途中で例外が投げられると、失敗の状態に例外の文の 1 行目を書き、例外をログに出す", async () => {
    const failures: unknown[] = [];
    const t = setup("me/harness", undefined, (error) => failures.push(error));
    t.git.cloneMirror = async () => {
      throw new Error("EACCES: permission denied, mkdir x\nsecond");
    };
    t.harness.start();
    await t.harness.idle();

    expect(t.store.state()).toEqual({
      repository: "me/harness",
      status: "failed",
      current: null,
      error: { message: "EACCES: permission denied, mkdir x", at: 1_000 },
    });
    expect(failures).toHaveLength(1);
  });

  it("版を展開する途中で例外が投げられると、失敗の状態に例外の文の 1 行目を書き、例外をログに出す", async () => {
    const failures: unknown[] = [];
    const t = setup("me/harness", undefined, (error) => failures.push(error));
    t.git.plugin(source, commitA, { name: "harness" });
    t.git.archive = async () => {
      throw new Error("ENOSPC: no space left on device, mkdir x\nsecond");
    };
    t.harness.start();
    await t.harness.idle();

    expect(t.store.state()).toEqual({
      repository: "me/harness",
      status: "failed",
      current: null,
      error: { message: "ENOSPC: no space left on device, mkdir x", at: 1_000 },
    });
    expect(failures).toHaveLength(1);
  });

  it("起動すると、同じリポジトリの現在の版を取得を待たずに貸し、ほかの版と展開の途中のディレクトリを消す", async () => {
    const t = setup("me/harness");
    const saved = {
      name: "harness",
      version: "0.1.0",
      commit: commitA,
      path: join(t.root, "versions", commitA),
      preparedAt: 500,
    };
    t.put("harness_state", {
      repository: "me/harness",
      status: "ready",
      current: saved,
      error: null,
    });
    for (const name of [commitA, commitB, `${commitB}.tmp-x`])
      mkdirSync(join(t.root, "versions", name), { recursive: true });

    t.harness.start();

    expect(t.harness.borrow()?.current).toEqual(saved);
    await t.harness.idle();
    expect(t.versions()).toEqual([commitA]);
  });
});
