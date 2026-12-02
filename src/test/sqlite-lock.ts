import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

const holder = `
const { parentPort, workerData } = require("node:worker_threads");
const Database = require(workerData.modulePath);
const db = new Database(workerData.file);
db.exec("BEGIN IMMEDIATE");
let done = false;
const finish = () => {
  if (done) return;
  done = true;
  db.exec("ROLLBACK");
  db.close();
  parentPort.close();
};
if (workerData.releaseAfterMs !== null) setTimeout(finish, workerData.releaseAfterMs);
parentPort.once("message", finish);
parentPort.postMessage("locked");
`;

export function holdSqliteLock(file: string, releaseAfterMs: number | null = null) {
  const worker = new Worker(holder, {
    eval: true,
    workerData: {
      modulePath: createRequire(import.meta.url).resolve("better-sqlite3"),
      file,
      releaseAfterMs,
    },
  });
  const released = new Promise<number>((resolve) => worker.once("exit", resolve));
  const locked = new Promise<void>((resolve, reject) => {
    worker.once("message", () => resolve());
    worker.once("error", reject);
    void released.then((code) =>
      reject(new Error(`SQLite のロックを取る前に Worker が終わりました: ${code}`)),
    );
  });
  void locked.catch(() => undefined);
  return {
    locked,
    released,
    async release() {
      worker.postMessage("release");
      await released;
    },
  };
}
