import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { err, ok, Result } from "neverthrow";
import { parseDecisionFile } from "./decision-file";
import { createDecisionFileLock } from "./decision-file-lock";
import type {
  DecisionFileLock,
  DecisionFileStore,
  DecisionFileTarget,
  DecisionSnapshot,
  RecapError,
} from "./ports";

type FileIO = {
  read(path: string): string | null;
  write(path: string, content: string): void;
  rename(from: string, to: string): void;
  remove(path: string): void;
  temporary(path: string): string;
};
const hasCode = (error: unknown, code: string) =>
  error instanceof Error && "code" in error && error.code === code;
const nodeIO: FileIO = {
  read: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch (error) {
      if (hasCode(error, "ENOENT")) return null;
      throw error;
    }
  },
  write: (path, content) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, content, { flag: "wx" });
  },
  rename: renameSync,
  remove: (path) => rmSync(path, { force: true }),
  temporary: (path) => `${path}.${randomUUID()}.tmp`,
};
const decisionFilePath = (id: string) => `decisions/${id}.md`;
const legacyDecisionFilePath = (id: string) => `docs/decisions/${id}.md`;
export const decisionFileHash = (content: string) =>
  createHash("sha256").update(content).digest("hex");
function snapshot(path: string, content: string | null, legacy: boolean): DecisionSnapshot {
  return {
    path,
    exists: content !== null,
    hash: content === null ? null : decisionFileHash(content),
    content: content ?? "",
    items: parseDecisionFile(content ?? ""),
    legacy,
  };
}
const unreadable = (path: string): RecapError => ({
  code: "internal",
  message: `決まったことのファイルを読めませんでした (${path})。パスとアクセス権を確認してください。`,
});
const notCopied = (path: string): RecapError => ({
  code: "internal",
  message: `以前の置き場所の決まったことのファイル (${path}) を新しい置き場所へ写せませんでした。少し待ってから、もう一度操作してください。`,
});
const deleted: RecapError = {
  code: "not_found",
  message: "会話が見つかりません。会話を開き直してください。",
};
type CopyState = "deleted" | "present" | "copied" | "absent";

export function createDecisionFileStore(options: {
  directory: string;
  exists: (conversationId: string) => boolean;
  io?: FileIO;
  lock?: DecisionFileLock;
}): DecisionFileStore {
  const { directory, exists, io = nodeIO, lock = createDecisionFileLock() } = options;
  const dataPath = (id: string) => join(directory, decisionFilePath(id));
  const legacyPath = ({ projectPath, conversationId }: DecisionFileTarget) =>
    join(projectPath, legacyDecisionFilePath(conversationId));
  const validId = (id: string) => /^[^/\\]+$/.test(id) && id !== "." && id !== "..";
  const readAt = (path: string, read: () => string | null) =>
    Result.fromThrowable(read, () => unreadable(path))();
  const readData = (id: string) => {
    const path = dataPath(id);
    return readAt(path, () => io.read(path));
  };
  const readLegacy = (target: DecisionFileTarget) => {
    const path = legacyPath(target);
    return readAt(path, () => {
      try {
        return io.read(path);
      } catch (error) {
        if (hasCode(error, "ENOTDIR")) return null;
        throw error;
      }
    });
  };
  function locate(target: DecisionFileTarget) {
    if (!validId(target.conversationId)) return err(unreadable(dataPath(target.conversationId)));
    return readData(target.conversationId).andThen((data) =>
      data === null
        ? readLegacy(target).map((legacy) => ({ data, legacy }))
        : ok({ data, legacy: null }),
    );
  }
  function replace(path: string, content: string) {
    const temporary = io.temporary(path);
    try {
      io.write(temporary, content);
      io.rename(temporary, path);
    } finally {
      io.remove(temporary);
    }
  }
  function copyInLock(target: DecisionFileTarget): Result<CopyState, RecapError> {
    if (!exists(target.conversationId)) return ok("deleted");
    return readData(target.conversationId).andThen((data) => {
      if (data !== null) return ok("present" as const);
      return readLegacy(target).andThen((legacy) => {
        if (legacy === null) return ok("absent" as const);
        return Result.fromThrowable(
          () => replace(dataPath(target.conversationId), legacy),
          () => notCopied(legacyPath(target)),
        )().map(() => "copied" as const);
      });
    });
  }
  function read(target: DecisionFileTarget, { copy }: { copy: boolean }) {
    const id = target.conversationId;
    return locate(target).map(({ data, legacy }) => {
      if (data !== null) return snapshot(dataPath(id), data, false);
      if (legacy === null) return snapshot(dataPath(id), null, false);
      const fallback = snapshot(legacyPath(target), legacy, true);
      if (!copy) return fallback;
      const copied = lock.run(directory, decisionFilePath(id), () =>
        copyInLock(target).andThen((state) => (state === "deleted" ? ok(null) : readData(id))),
      );
      return copied.isErr() || copied.value === null
        ? fallback
        : snapshot(dataPath(id), copied.value, false);
    });
  }
  return {
    read,
    copyLegacy: (target) =>
      locate(target).andThen(({ data, legacy }) =>
        data !== null || legacy === null
          ? ok(false)
          : lock
              .run(directory, decisionFilePath(target.conversationId), () => copyInLock(target))
              .map((state) => state === "copied"),
      ),
    remove: (id) => {
      if (!validId(id)) return err(unreadable(dataPath(id)));
      return lock.run(directory, decisionFilePath(id), () =>
        Result.fromThrowable(
          () => io.remove(dataPath(id)),
          (): RecapError => ({
            code: "internal",
            message: `決まったことのファイルを消せませんでした (${dataPath(id)})。パスとアクセス権を確認してください。`,
          }),
        )(),
      );
    },
    update: (target, title, transform, baseHash) => {
      const id = target.conversationId;
      const located = locate(target);
      if (located.isErr()) return err(located.error);
      const copying = located.value.data === null && located.value.legacy !== null;
      const path = dataPath(id);
      let entered = false;
      return lock
        .run(directory, decisionFilePath(id), () => {
          entered = true;
          const state = copyInLock(target);
          if (state.isErr()) return err(state.error);
          if (state.value === "deleted") return err(deleted);
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const current = readData(id).map((content) => snapshot(path, content, false));
            if (current.isErr()) return err(current.error);
            if (baseHash !== undefined && current.value.hash !== baseHash)
              return err({
                code: "conflict",
                message:
                  "決まったことのファイルが変わりました。読み直して、もう一度保存してください。",
              });
            const original = current.value.content;
            const source = current.value.exists
              ? original
              : `# 決まったこと: ${title.replace(/[\r\n]/g, " ")}\n\n- 種別: 決定台帳\n- 会話: ${id}\n\n`;
            const replacement = transform(source, current.value.hash);
            const content = typeof replacement === "string" ? replacement : replacement.content;
            if (
              content === original ||
              (!current.value.exists && parseDecisionFile(content).length === 0)
            )
              return current;
            const temporary = io.temporary(path);
            const write = Result.fromThrowable(
              () => {
                io.write(temporary, content);
                if (typeof replacement !== "string") replacement.prepare();
                const latest = readData(id).map((content) => snapshot(path, content, false));
                if (latest.isErr() || latest.value.hash !== current.value.hash) {
                  if (typeof replacement !== "string") replacement.cancel();
                  return latest.isErr() ? err(latest.error) : ok(false);
                }
                io.rename(temporary, path);
                return ok(true);
              },
              (): RecapError => ({
                code: "internal",
                message: `決まったことのファイルを保存できませんでした (${path})。パスとアクセス権を確認してください。`,
              }),
            )().andThen((result) => result);
            const cleanup = Result.fromThrowable(
              () => io.remove(temporary),
              (): RecapError => ({
                code: "internal",
                message: `一時ファイルを削除できませんでした (${temporary})。アクセス権を確認してください。`,
              }),
            )();
            if (write.isErr()) return err(write.error);
            if (cleanup.isErr()) return err(cleanup.error);
            if (write.value) return ok(snapshot(path, content, false));
          }
          return err({
            code: "conflict",
            message:
              "決まったことのファイルの変更が続いています。読み直して、もう一度保存してください。",
          });
        })
        .mapErr((error) => (copying && !entered ? notCopied(legacyPath(target)) : error));
    },
  };
}
