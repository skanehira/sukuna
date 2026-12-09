import { inArray } from "drizzle-orm";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { OpenedDatabase } from "../../../../shared/db/open";
import { settings } from "../../../../shared/db/schema";
import type { HarnessState } from "../../../../shared/settings/harness";
import type { HarnessFiles, HarnessSettings } from "../usecase/harness";

export function createHarnessFiles(state: string): HarnessFiles {
  return {
    root: join(state, "harness"),
    exists: (path) => existsSync(path),
    remove: (path) => rmSync(path, { recursive: true, force: true }),
    rename: (from, to) => {
      mkdirSync(dirname(to), { recursive: true });
      renameSync(from, to);
    },
    list: (directory) => {
      try {
        return readdirSync(directory);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
      }
    },
    read: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
      }
    },
  };
}

export function createHarnessSettings(db: OpenedDatabase["db"]): HarnessSettings {
  const read = () =>
    new Map(
      db
        .select()
        .from(settings)
        .where(inArray(settings.key, ["harness_repository", "harness_state"]))
        .all()
        .map(({ key, value }) => [key, value]),
    );
  return {
    repository: () => {
      const value = read().get("harness_repository");
      return typeof value === "string" ? value : null;
    },
    state: () => read().get("harness_state"),
    write: (value: HarnessState) => {
      db.insert(settings)
        .values({ key: "harness_state", value })
        .onConflictDoUpdate({ target: settings.key, set: { value } })
        .run();
    },
  };
}

export function sameRealPath(a: string, b: string): boolean {
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  return real(a) === real(b);
}
