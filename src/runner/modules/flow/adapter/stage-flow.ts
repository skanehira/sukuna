import { err, ok } from "neverthrow";
import type { OpenedDatabase } from "../../../../shared/db/open";
import type { Logger } from "../../../../shared/log";
import type { Conversation } from "../../conversation/domain/conversation-store";
import { activeStates, type ConversationRuntime } from "../../conversation/usecase/runtime";
import { createEvaluateProject } from "../usecase/evaluate-project";
import { createFlowGate } from "../usecase/flow-gate";
import { createMoveState } from "../usecase/move-state";
import { onConversationSignal } from "../usecase/on-conversation-signal";
import { createStageReports } from "../usecase/on-report";
import { recoverAfterRestart } from "../usecase/recover-after-restart";
import { createStageWorktreeRetry } from "../usecase/retry-stage-worktree";
import { createImplementationInstructionDelivery } from "../usecase/impl-instruction";
import { implementationOrigin, pendingImplementationFix } from "../domain/impl-history";
import { hasFlowHistory } from "../domain/evaluate";
import type { IssueNotice, IssueNoticePort } from "../domain/ports";
import { clearDependencyWithin } from "../usecase/dependency-withdrawn";
import type { createDesignFlow } from "./design-dependencies";
import { createIssueUnitOfWork } from "./issue-repository";
import type { StageRepository } from "../domain/stage-ports";
import { createImplementationFlow } from "./impl-flow";
import type { GhRunner } from "../../../../shared/gh/gh-runner";
import type { ImplementationTerminalCleanup } from "../domain/impl-ports";
import type { ImplementationGit } from "../domain/impl-ports";

const stages = { triage: "精査", design: "設計", impl: "実装" };
const stageStates = { triage: "triage", design: "design", impl: "implementing" } as const;
const stateNames = {
  draft: "下書き",
  triage: "精査待ち",
  design: "設計待ち",
  design_review: "設計レビュー",
  ready: "実装待ち",
  implementing: "実装中",
  done: "完了",
  stopped: "停止中",
  withdrawn: "取り下げ",
} as const;

export function createStageFlow(
  database: OpenedDatabase,
  repo: StageRepository,
  runtime: ConversationRuntime,
  design: ReturnType<typeof createDesignFlow>,
  allows: ReturnType<typeof createFlowGate>,
  notices: IssueNoticePort,
  log: Logger,
  gh: GhRunner,
  terminals: ImplementationTerminalCleanup,
  git?: ImplementationGit,
) {
  const move = createMoveState({
    unitOfWork: createIssueUnitOfWork(database),
    notices,
    clock: repo,
  });
  const deferredEvaluations = new Map<string, () => void>();
  const projects = new Map<string, { pending: boolean; job: Promise<void> }>();
  let closing = false;
  let recovery: Promise<void> | undefined;
  const logFailure = (error: unknown, id?: string) =>
    log({
      level: "error",
      component: "runner.flow",
      message: "issue の自動処理に失敗しました。",
      ...(id ? { issue_id: id } : {}),
      error,
    });
  const implementation = createImplementationFlow(
    database,
    repo,
    runtime,
    notices,
    allows,
    gh,
    git,
    logFailure,
    terminals,
    schedule,
    defer,
    design.cleanupFailed,
  );
  const evaluate = createEvaluateProject({
    repo,
    runtime,
    design,
    notices,
    allows,
    move,
    implementation,
  });
  function defer(projectId: string) {
    if (closing || deferredEvaluations.has(projectId)) return;
    deferredEvaluations.set(
      projectId,
      runtime.options.clock.setTimeout(() => {
        deferredEvaluations.delete(projectId);
        schedule(projectId);
      }, 250),
    );
  }
  function schedule(projectId: string) {
    if (closing) return;
    const current = projects.get(projectId);
    if (current) {
      current.pending = true;
      return;
    }
    const entry = { pending: true, job: Promise.resolve() };
    entry.job = Promise.resolve()
      .then(async () => {
        while (!closing && entry.pending) {
          entry.pending = false;
          const { selected, retry } = implementation.claim(projectId, (id, flow, data) => {
            const cleared: IssueNotice[] = [];
            const blocked = new Set<string>();
            for (const row of data.all(id)) {
              if (row.stopReason !== "dependency_withdrawn") continue;
              const result = clearDependencyWithin(flow, row.id, repo.now());
              if (result?.kind === "moved") cleared.push(result.notice);
              else if (result?.kind === "unchanged") blocked.add(row.id);
            }
            const parents = implementation.checkParentsWithin(id, flow, data);
            return {
              notices: [...cleared, ...parents.notices],
              uncertain: new Set([...blocked, ...parents.uncertain]),
            };
          });
          deferredEvaluations.get(projectId)?.();
          deferredEvaluations.delete(projectId);
          if (retry) defer(projectId);
          const order = new Set([...selected, ...repo.issues(projectId).map(({ id }) => id)]);
          for (const id of order) {
            if (closing) return;
            await evaluate(id).catch((error: unknown) => logFailure(error, id));
          }
        }
      })
      .catch((error: unknown) => logFailure(error))
      .finally(() => {
        projects.delete(projectId);
        if (entry.pending) schedule(projectId);
      });
    projects.set(projectId, entry);
  }

  function guard(c: Conversation) {
    if (!c.issueId || c.kind === "chat" || c.kind === "thread") return ok(undefined);
    const record = repo.read(c.issueId);
    if (!record || !hasFlowHistory(record.events)) return ok(undefined);
    const { issue, context } = record;
    const state = issue.state === "stopped" ? context.stoppedFrom : issue.state;
    const owner =
      state === "triage"
        ? "triage"
        : state === "design" || state === "design_review"
          ? "design"
          : state === "ready" || state === "implementing" || state === "done"
            ? "impl"
            : null;
    if (owner === c.kind) {
      if (
        c.kind === "impl" &&
        c.worktreeId &&
        issue.state !== "done" &&
        implementationOrigin(record.events) &&
        !pendingImplementationFix(record.events) &&
        !implementation.activeTree(c.projectId, c.id)
      )
        return err({
          code: "conflict" as const,
          message: "記録した実装の worktree が変わりました。",
        });
      return ok(undefined);
    }
    const hasOwner =
      owner &&
      runtime.store
        .list()
        .some((item) => item.issueId === issue.id && item.kind === owner && item.closedAt === null);
    const message =
      owner && hasOwner
        ? `この issue はいま ${stages[owner]} の会話で進んでいます`
        : `この issue はいま ${stateNames[issue.state]} なので、この会話には送れません`;
    return err({ code: "conflict" as const, message });
  }
  runtime.runOptions.registerDeliveryGuard(guard);
  runtime.runOptions.registerStartGuard((conversation, checkOwner) => {
    if (checkOwner) {
      const owner = guard(conversation);
      if (owner.isErr()) return owner.error;
    }
    if (!conversation.issueId || conversation.kind === "chat" || conversation.kind === "thread")
      return null;
    const otherActive = runtime.store
      .list()
      .some(
        (other) =>
          other.id !== conversation.id &&
          other.issueId === conversation.issueId &&
          other.kind !== "chat" &&
          other.kind !== "thread" &&
          activeStates.includes(other.runState),
      );
    return otherActive
      ? { code: "conflict", message: "この issue の別の段階で AI が動いています。" }
      : null;
  });
  runtime.runOptions.registerSdkTurnRequestGuard((conversation) => {
    if (
      !conversation.issueId ||
      (conversation.kind !== "triage" &&
        conversation.kind !== "design" &&
        conversation.kind !== "impl")
    )
      return true;
    return repo.read(conversation.issueId)?.issue.state === stageStates[conversation.kind];
  });
  const instruction = createImplementationInstructionDelivery(
    repo,
    runtime,
    implementation,
    notices,
    schedule,
  );
  const retryWorktree = createStageWorktreeRetry(repo, runtime, design, notices, implementation);
  runtime.runOptions.registerQueuePreparer(instruction.queue);
  runtime.runOptions.registerDeliveryPreparer(
    async (c, input, by, cancelled) =>
      (await instruction.prepare(c, input, by, cancelled)) ??
      retryWorktree(c, input, by, cancelled),
  );
  const unsubscribe = runtime.subscribe((signal) =>
    onConversationSignal(runtime, repo, notices, schedule, design, signal),
  );
  return {
    schedule,
    recoverBeforeConversations: implementation.recoverBeforeConversations,
    notify(this: void, input: { project_id?: string; issue_id?: string }) {
      if (input.issue_id !== undefined) {
        const issue = repo.data.get(input.issue_id);
        if (issue) {
          implementation.noteExternalMerge(issue.id);
          schedule(issue.projectId);
        }
      } else if (input.project_id !== undefined) schedule(input.project_id);
      else for (const project of repo.projects()) schedule(project.id);
    },
    reports: createStageReports(repo, notices, design, implementation.reports),
    finishWithdrawal: implementation.finishWithdrawal,
    recover: () => {
      recovery = recoverAfterRestart(
        repo,
        runtime,
        design,
        move,
        schedule,
        logFailure,
        implementation,
      ).catch(logFailure);
    },
    stop: async () => {
      closing = true;
      for (const cancel of deferredEvaluations.values()) cancel();
      deferredEvaluations.clear();
      unsubscribe();
      await Promise.all([recovery, ...[...projects.values()].map(({ job }) => job)]);
    },
  };
}
