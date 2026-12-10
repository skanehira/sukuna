import { lstat, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { err, ok } from "neverthrow";
import { z } from "zod";
import type { OpenedDatabase } from "../../../../shared/db/open";
import { releaseReservationSchema } from "../../../../shared/ipc";
import type { ClosedWorktree } from "../../../../shared/lifecycle";
import type { Logger } from "../../../../shared/log";
import { runnerUnavailable, type RunnerLink } from "../../../runner-link";
import { createClosingGitCli, createGitCli } from "../../workspace/adapter/git-cli";
import type { WorktreeDependencies } from "../../workspace/domain/worktree-ports";
import { removeClosedWorktree } from "../../workspace/usecase/remove-closed-worktree";
import {
  lifecycleConflict,
  lifecycleMissing,
  type LifecycleDependencies,
} from "../domain/lifecycle";
import { createLifecycleRepository } from "./lifecycle-repository";

const ipcError = z.object({ error: z.object({ message: z.string() }) });

export function createLifecycleDependencies(options: {
  database: () => OpenedDatabase;
  home: string;
  runner: Pick<RunnerLink, "forward">;
  worktrees: WorktreeDependencies;
  git?: LifecycleDependencies["git"];
  log: Logger;
  now: LifecycleDependencies["now"];
  withdraw: LifecycleDependencies["withdraw"];
  changed: LifecycleDependencies["changed"];
}): LifecycleDependencies {
  const running = new Map<string, Promise<unknown>>();
  const repository = createLifecycleRepository(options.database);
  const worktrees = options.worktrees;
  return {
    repository,
    worktree: {
      workspace(conversationId) {
        const current = worktrees.repository.conversationWorkspace(conversationId);
        return current.isOk() && current.value
          ? { worktreeId: current.value.worktreeId, background: current.value.liveBackground }
          : { worktreeId: null, background: false };
      },
      removeClosed: (conversationId, background) =>
        removeClosedWorktree({ kind: "closed", conversationId, background }, worktrees),
      removeDeleted: async (conversationId, { worktreeId, background }) =>
        logKeptBranch(
          options.log,
          conversationId,
          await removeClosedWorktree(
            { kind: "deleted", conversationId, worktreeId, background },
            worktrees,
          ),
        ),
    },
    git: options.git ?? createClosingGitCli(createGitCli()),
    async reserve(id, onlyIdle) {
      const path = `/conversations/${encodeURIComponent(id)}/release`;
      const response = await options.runner.forward("POST", path + "/reserve", {
        only_idle: onlyIdle,
      });
      const data: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        if (response.status === 503) return err(runnerUnavailable);
        if (response.status === 404) return err(lifecycleMissing);
        const parsed = ipcError.safeParse(data);
        if (response.status === 409)
          return err({
            ...lifecycleConflict,
            message: parsed.success ? parsed.data.error.message : lifecycleConflict.message,
          });
        return err({
          code: "internal",
          message: "会話の実行を手放せませんでした。もう一度操作してください。",
        });
      }
      const reservation = releaseReservationSchema.safeParse(data);
      if (!reservation.success) return err(runnerUnavailable);
      const { token } = reservation.data;
      return ok({
        id,
        token,
        complete: async () => {
          await options.runner.forward("POST", path + "/complete", { token });
        },
      });
    },
    async removeImages(id) {
      try {
        if (!id || id === "." || id === ".." || /[\\/]/.test(id))
          throw new Error("画像の保存先が正しくありません");
        const directory = join(options.home, "images");
        const entry = await lstat(directory);
        if (
          !entry.isDirectory() ||
          (await realpath(directory)) !== resolve(await realpath(options.home), "images")
        )
          throw new Error("画像の保存先が正しくありません");
        await rm(join(directory, id), { recursive: true, force: true });
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
          return;
        options.log({
          level: "error",
          component: "server.conversation",
          conversation_id: id,
          message: "会話の画像を削除できませんでした。",
          error,
        });
      }
    },
    withdraw: options.withdraw,
    logWithdrawalFailure: (id, error) =>
      options.log({
        level: "error",
        component: "server.conversation",
        conversation_id: id,
        message: "閉じた会話の通知を取り下げられませんでした。",
        error,
      }),
    changed: options.changed,
    now: options.now,
    async serial(id, run) {
      const previous = running.get(id);
      const task = (previous ?? Promise.resolve()).then(run, run);
      running.set(id, task);
      try {
        return await task;
      } finally {
        if (running.get(id) === task) running.delete(id);
      }
    },
  };
}

export function logKeptBranch(
  log: Logger,
  conversationId: string,
  worktree: ClosedWorktree | null,
) {
  if (worktree?.keptBranch)
    log({
      level: "info",
      component: "server.worktree",
      conversation_id: conversationId,
      message: `ブランチ ${worktree.keptBranch.name} は残しました: ${worktree.keptBranch.message}`,
    });
  return worktree;
}
