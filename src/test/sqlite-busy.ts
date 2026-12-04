import Database from "better-sqlite3";
import { setImmediate } from "node:timers";

type StatementMethod = (this: Database.Statement, ...parameters: unknown[]) => unknown;
type StatementMethods = Record<"run" | "get" | "all", StatementMethod>;
type DatabaseExec = (this: Database.Database, source: string) => Database.Database;

const statementPrototype = statementPrototypeOf();
const databasePrototype = Database.prototype as { exec: DatabaseExec };
const activeMarker = Symbol.for("sukuna.failWritesAsBusy");
const statementMethodNames = ["run", "get", "all"] as const;

function statementPrototypeOf(): StatementMethods & Record<symbol, unknown> {
  const database = new Database(":memory:");
  try {
    return Object.getPrototypeOf(database.prepare("SELECT 1")) as StatementMethods &
      Record<symbol, unknown>;
  } finally {
    database.close();
  }
}

export function failWritesAsBusy(databases: readonly Database.Database[], failed?: () => void) {
  if (Object.hasOwn(statementPrototype, activeMarker))
    throw new Error("書き込みの失敗はすでに有効です。先に release() を呼んでください");
  const targets = new Set(databases);
  const fail = (): never => {
    if (failed) setImmediate(failed);
    throw new Database.SqliteError("database is locked", "SQLITE_BUSY");
  };
  const originalStatement: StatementMethods = {
    run: statementPrototype.run,
    get: statementPrototype.get,
    all: statementPrototype.all,
  };
  const originalExec = databasePrototype.exec;
  for (const name of statementMethodNames) {
    const original = originalStatement[name];
    statementPrototype[name] = function (this: Database.Statement, ...parameters: unknown[]) {
      if (!this.readonly && targets.has(this.database)) fail();
      return original.apply(this, parameters);
    };
  }
  databasePrototype.exec = function (this: Database.Database, source: string) {
    if (targets.has(this)) fail();
    return originalExec.call(this, source);
  };
  statementPrototype[activeMarker] = true;
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      Object.assign(statementPrototype, originalStatement);
      databasePrototype.exec = originalExec;
      delete statementPrototype[activeMarker];
    },
  };
}
