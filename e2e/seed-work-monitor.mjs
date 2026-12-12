import { join } from "node:path";
import Database from "better-sqlite3";

const [home] = process.argv.slice(2);
const id = "00000000000000000000000101";
const sessionId = "e2e-work-monitor-session";
const project = join(home, "shop-api");
const database = new Database(join(home, "data", "sukuna", "sukuna.db"), { fileMustExist: true });
try {
  database
    .prepare(
      "INSERT INTO conversations (id, project_id, kind, cwd, title, session_id) VALUES (?, 'e2e-shop-api', 'chat', ?, '注文 CSV の準備', ?)",
    )
    .run(id, project, sessionId);
} finally {
  database.close();
}
