import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  appendFileSync,
  cpSync,
  existsSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { expect, it } from "vite-plus/test";
import { migrations } from "../shared/db/migrate";
import { createTempHome, removeTempHome } from "../shared/db/test-helpers";
import { xdgDirectoriesIn, xdgVariablesIn } from "../test/directories";

it.each([
  ["SIGTERM", "src/shared/db/startup.ts"],
  ["SIGINT", "src/server/modules/issue/adapter/issue-repository.ts"],
] as const)(
  "開発用ランナーは %s で終了し、入口と依存 %s の変更を順に読み直す",
  async (signal, dependency) => {
    const sandbox = createTempHome();
    const root = fileURLToPath(new URL("../..", import.meta.url));
    cpSync(join(root, "src"), join(sandbox, "src"), { recursive: true });
    cpSync(join(root, "package.json"), join(sandbox, "package.json"));
    symlinkSync(join(root, "node_modules"), join(sandbox, "node_modules"), "dir");
    const directories = xdgDirectoriesIn(join(sandbox, "data"));
    const child = spawn(process.execPath, ["src/runner/dev.mjs"], {
      cwd: sandbox,
      env: {
        ...process.env,
        NODE_ENV: "development",
        VITEST: undefined,
        ...xdgVariablesIn(join(sandbox, "data")),
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const pid = child.pid;
    if (pid === undefined) throw new Error("ランナーを起動できませんでした");
    const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
    const messages: { component: string; message: string }[] = [];
    const changed = new EventEmitter();
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (!line.startsWith("{")) return;
      const { component, message } = JSON.parse(line) as { component: string; message: string };
      messages.push({ component, message });
      changed.emit("message");
    });
    const waitForMessages = (count: number): Promise<void> =>
      new Promise((resolve, reject) => {
        const finish = (error?: Error): void => {
          clearTimeout(timeout);
          changed.off("message", observe);
          child.off("exit", stopped);
          if (error) reject(error);
          else resolve();
        };
        const observe = (): void => {
          if (messages.length >= count) finish();
        };
        const stopped = (): void => finish(new Error(`起動中に終了しました: ${stderr}`));
        const timeout = setTimeout(
          () =>
            finish(
              new Error(`変更の反映を待てませんでした: ${JSON.stringify(messages)} ${stderr}`),
            ),
          15_000,
        );
        changed.on("message", observe);
        child.once("exit", stopped);
        observe();
      });

    try {
      await waitForMessages(1);
      expect(messages).toEqual([{ component: "runner", message: "started" }]);
      const main = join(sandbox, "src/runner/main.ts");
      const before = readFileSync(main, "utf8");
      expect(before.split('message: "started",')).toHaveLength(2);
      writeFileSync(main, before.replace('message: "started",', 'message: "entry updated",'));
      await waitForMessages(3);
      expect(messages).toEqual([
        { component: "runner", message: "started" },
        { component: "runner", message: "received SIGTERM" },
        { component: "runner", message: "entry updated" },
      ]);

      appendFileSync(
        join(sandbox, dependency),
        '\nconsole.log(JSON.stringify({ component: "fixture", message: "shared updated" }));\n',
      );
      await waitForMessages(6);
      expect(messages).toEqual([
        { component: "runner", message: "started" },
        { component: "runner", message: "received SIGTERM" },
        { component: "runner", message: "entry updated" },
        { component: "runner", message: "received SIGTERM" },
        { component: "fixture", message: "shared updated" },
        { component: "runner", message: "entry updated" },
      ]);
      process.kill(-pid, signal);
      await exited;
      expect(messages).toEqual([
        { component: "runner", message: "started" },
        { component: "runner", message: "received SIGTERM" },
        { component: "runner", message: "entry updated" },
        { component: "runner", message: "received SIGTERM" },
        { component: "fixture", message: "shared updated" },
        { component: "runner", message: "entry updated" },
        { component: "runner", message: `received ${signal}` },
      ]);
      const sqlite = new Database(join(directories.data, "sukuna.db"), { readonly: true });
      try {
        expect(sqlite.prepare("SELECT count(*) AS count FROM __drizzle_migrations").get()).toEqual({
          count: migrations.length,
        });
        expect(existsSync(join(directories.state, "db.lock"))).toBe(false);
      } finally {
        sqlite.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        process.kill(-pid, "SIGKILL");
        await exited;
      }
      lines.close();
      removeTempHome(sandbox);
    }
  },
  60_000,
);
