import Database from "better-sqlite3";
import { afterEach, expect, it } from "vite-plus/test";
import { failWritesAsBusy } from "./sqlite-busy";

const opened: Database.Database[] = [];
const releases: (() => void)[] = [];
afterEach(() => {
  for (const release of releases.splice(0)) release();
  for (const database of opened.splice(0)) database.close();
});

function openTable() {
  const database = new Database(":memory:");
  opened.push(database);
  database.exec("CREATE TABLE items(name TEXT)");
  return database;
}

function failWrites(...args: Parameters<typeof failWritesAsBusy>) {
  const failing = failWritesAsBusy(...args);
  releases.push(() => failing.release());
  return failing;
}

function thrownBy(action: () => unknown) {
  try {
    action();
  } catch (error) {
    return {
      sqliteError: error instanceof Database.SqliteError,
      code: (error as { code?: unknown }).code,
      message: (error as Error).message,
    };
  }
  throw new Error("例外が投げられませんでした");
}

const busy = { sqliteError: true, code: "SQLITE_BUSY", message: "database is locked" };
const names = (database: Database.Database) =>
  database.prepare("SELECT name FROM items ORDER BY rowid").pluck().all();

it("対象の接続の書き込みの文は SQLITE_BUSY で失敗し、読む文と対象でない接続は通り、release の後は書き込める", () => {
  const target = openTable();
  const other = openTable();
  target.prepare("INSERT INTO items VALUES ('前')").run();
  const failing = failWrites([target]);

  expect(thrownBy(() => target.prepare("INSERT INTO items VALUES ('run')").run())).toEqual(busy);
  expect(
    thrownBy(() => target.prepare("INSERT INTO items VALUES ('get') RETURNING name").get()),
  ).toEqual(busy);
  expect(
    thrownBy(() => target.prepare("INSERT INTO items VALUES ('all') RETURNING name").all()),
  ).toEqual(busy);
  expect(names(target)).toEqual(["前"]);
  other.prepare("INSERT INTO items VALUES ('別の接続')").run();
  expect(names(other)).toEqual(["別の接続"]);

  failing.release();
  target.prepare("INSERT INTO items VALUES ('後')").run();
  expect(names(target)).toEqual(["前", "後"]);
});

it("immediate のトランザクションは始めで SQLITE_BUSY になり、ふつうのトランザクションは最初の書き込みで失敗して終わる", () => {
  const target = openTable();
  failWrites([target]);
  const entered: string[] = [];

  expect(
    thrownBy(() =>
      target
        .transaction(() => {
          entered.push("immediate");
        })
        .immediate(),
    ),
  ).toEqual(busy);
  expect(
    thrownBy(() =>
      target.transaction(() => {
        entered.push("default");
        target.prepare("INSERT INTO items VALUES ('途中')").run();
      })(),
    ),
  ).toEqual(busy);

  expect(entered).toEqual(["default"]);
  expect(target.inTransaction).toBe(false);
});

it("対象の接続の exec は SQLITE_BUSY で失敗する", () => {
  const target = openTable();
  failWrites([target]);

  expect(thrownBy(() => target.exec("INSERT INTO items VALUES ('exec')"))).toEqual(busy);
  expect(names(target)).toEqual([]);
});

it("失敗したときに呼ぶ処理は、失敗を投げた後に、失敗の回数だけ呼ばれる", async () => {
  const target = openTable();
  const calls: string[] = [];
  let resolveSecond = () => {};
  const second = new Promise<void>((resolve) => {
    resolveSecond = resolve;
  });
  failWrites([target], () => {
    calls.push("failed");
    if (calls.length === 2) resolveSecond();
  });

  expect(thrownBy(() => target.exec("INSERT INTO items VALUES ('1')"))).toEqual(busy);
  expect(thrownBy(() => target.prepare("INSERT INTO items VALUES ('2')").run())).toEqual(busy);
  expect(calls).toEqual([]);
  await second;

  expect(calls).toEqual(["failed", "failed"]);
});

it("有効なものがあるうちは次を有効にできず、release の後は有効にでき、前のものを再び release しても新しいものは外れない", () => {
  const target = openTable();
  const failing = failWrites([target]);

  expect(() => failWritesAsBusy([target])).toThrow(
    new Error("書き込みの失敗はすでに有効です。先に release() を呼んでください"),
  );
  failing.release();
  failWrites([target]);
  failing.release();

  expect(thrownBy(() => target.exec("INSERT INTO items VALUES ('再び')"))).toEqual(busy);
});
