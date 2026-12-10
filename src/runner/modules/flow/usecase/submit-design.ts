import { err, ok, type Result } from "neverthrow";
import {
  designApprovalEventSchema,
  designConflict,
  designConflictWait,
  designEvents,
  designNotFound,
  designPathList,
  designSubmittedSchema,
  type DesignError,
  type DesignSubmission,
} from "../../../../shared/api/design";
import type { DesignRecord } from "../../../../shared/design/records";
import { issueToolSchemas, type IssueToolInput } from "../../../../shared/issue/schema";
import { stateChangedSchema } from "../../../../shared/issue/state";
import {
  decideConflictCarry,
  leftoverConflictMarkers,
  type ConflictCarryDecision,
} from "../domain/conflict-carry";
import type { DesignFlowDependencies } from "../domain/design-ports";
import { designInternal } from "../domain/design-ports";

export type DesignSubmitOptions = {
  reserveProject(projectId: string): { release(): void } | null;
  startCarried(id: string): void;
};

type Range = Pick<DesignSubmission, "baseCommit" | "headCommit">;
type DesignReport = Omit<IssueToolInput<"report_design">, "number">;
type Resolution = {
  decision: ConflictCarryDecision;
  paths: string[];
  conflictSeq: number;
  approvalSeq: number;
  carriedFrom: number;
  reservation: { release(): void } | null;
};

export function createSubmitDesign(deps: DesignFlowDependencies, options: DesignSubmitOptions) {
  const failed = (message: string) => err(designInternal(message));

  async function inspectResolution(
    record: DesignRecord,
    range: Range,
  ): Promise<Result<Resolution, DesignError>> {
    const waiting = designConflictWait(record.events)!;
    const history = designEvents(record.events);
    const approval = designApprovalEventSchema.safeParse(history.approval?.payload);
    const approvedEvent = approval.success
      ? record.events.findLast(
          (event) =>
            event.type === "design_submitted" &&
            designSubmittedSchema.safeParse(event.payload).data?.headCommit ===
              approval.data.headCommit,
        )
      : undefined;
    const approved = designSubmittedSchema.safeParse(approvedEvent?.payload);
    if (!approval.success || !approved.success) return err(designConflict);
    const cwd = record.project.path;
    const { targetCommit } = waiting.payload;
    const merged = await deps.git.contains(cwd, targetCommit, range.headCommit);
    if (merged.isErr()) return failed(merged.error.message);
    if (!merged.value)
      return err({
        code: "conflict",
        message: `既定ブランチ (${targetCommit.slice(0, 7)}) を取り込んでいません。git merge で取り込んでコミットしてから、もう一度 report_design で報告してください`,
      });
    const composed = await deps.git.compose(
      cwd,
      approved.data.baseCommit,
      range.baseCommit,
      approved.data.headCommit,
    );
    if (composed.isErr()) return failed(composed.error.message);
    const { tree: mergedTree, conflicts, textConflicts, fileConflicts } = composed.value;
    const read = async (revision: string, path: string) => {
      const file = await deps.git.readFile(cwd, revision, path);
      if (file.isErr()) throw new GitReadFailed(file.error.message);
      return file.value;
    };
    try {
      const marked: string[] = [];
      for (const path of conflicts) {
        const resolved = await read(range.headCommit, path);
        if (
          resolved !== null &&
          leftoverConflictMarkers(
            resolved,
            await read(approved.data.headCommit, path),
            await read(range.baseCommit, path),
          )
        )
          marked.push(path);
      }
      if (marked.length)
        return err({
          code: "conflict",
          message: `衝突の印が残っています (${designPathList(marked)})。解いてコミットしてから、もう一度 report_design で報告してください`,
        });
      const changed = await deps.git.changedPaths(cwd, mergedTree, range.headCommit);
      if (changed.isErr()) return failed(changed.error.message);
      const texts = [];
      for (const path of textConflicts)
        texts.push({
          path,
          merged: (await read(mergedTree, path)) ?? "",
          resolved: await read(range.headCommit, path),
          labels: { ours: range.baseCommit, theirs: approved.data.headCommit },
        });
      const changes = await deps.git.hasChanges(cwd, range.baseCommit, range.headCommit);
      if (changes.isErr()) return failed(changes.error.message);
      const reservation = options.reserveProject(record.project.id);
      const decision = decideConflictCarry({
        directMode: record.project.designMergeMode === "direct",
        fileConflicts,
        changedOutside: changed.value.filter((path) => !conflicts.includes(path)),
        textConflicts: texts,
        empty: !changes.value,
        reserved: reservation !== null,
      });
      return ok({
        decision,
        paths: waiting.payload.paths,
        conflictSeq: waiting.event.seq,
        approvalSeq: history.approval!.seq,
        carriedFrom: approval.data.carriedFrom ?? history.approval!.seq,
        reservation,
      });
    } catch (error) {
      if (error instanceof GitReadFailed) return failed(error.message);
      throw error;
    }
  }

  return async (
    id: string,
    conversationId: string,
    input: DesignReport,
  ): Promise<Result<ConflictCarryDecision | null, DesignError>> => {
    const record = deps.repo.read(id);
    if (!record) return err(designNotFound);
    const parsed = issueToolSchemas.report_design.safeParse({
      ...input,
      number: record.issue.number,
    });
    if (!parsed.success)
      return err({
        code: "invalid_input" as const,
        message: "修正方針と確かめたい点を確認してください",
      });
    const tree = deps.repo.findTree(id, record.project.id, record.issue.number);
    if (
      record.issue.state !== "design" ||
      record.conversation?.id !== conversationId ||
      record.conversation.worktreeId !== tree?.id ||
      !tree ||
      designEvents(record.events).pr
    )
      return err(designConflict);
    const range = await deps.git.range(record.project, tree.branch);
    if (range.isErr())
      return err(designInternal(`設計のコミットを記録できませんでした: ${range.error.message}`));
    const resolving = designConflictWait(record.events) !== undefined;
    const inspected = resolving ? await inspectResolution(record, range.value) : undefined;
    if (inspected?.isErr()) return err(inspected.error);
    const resolution = inspected?.isOk() ? inspected.value : undefined;
    try {
      const lease = deps.activity.acquire([tree.id]);
      if (lease.isErr()) return err(lease.error);
      const guard = resolution
        ? await deps.git.protectHead(record.project.path, tree.branch, range.value.headCommit)
        : undefined;
      if (guard?.isErr()) {
        lease.value.release();
        return err(designConflict);
      }
      try {
        const notices = deps.transaction((repo) => {
          const current = repo.read(id);
          if (
            !current ||
            current.issue.state !== "design" ||
            current.conversation?.id !== conversationId ||
            current.conversation.worktreeId !== tree.id ||
            designEvents(current.events).pr ||
            (designConflictWait(current.events)?.event.seq ?? null) !==
              (resolution?.conflictSeq ?? null) ||
            (resolution && designEvents(current.events).approval?.seq !== resolution.approvalSeq)
          )
            return null;
          const now = deps.clock.now();
          if (!repo.move(current, "design_submitted", now)) return null;
          const decision = resolution?.decision;
          const recorded = [
            repo.append(
              current,
              "design_submitted",
              {
                policy: parsed.data.policy,
                checks: parsed.data.checks,
                branch: tree.branch,
                ...range.value,
                rejectionReasons: answersRejection(current.events)
                  ? (parsed.data.rejection_reasons ?? null)
                  : null,
                ...(resolution && decision
                  ? {
                      resolvedConflict: {
                        paths: resolution.paths,
                        carried: decision.carried,
                        reason: decision.reason,
                        changedPaths: decision.changedPaths,
                      },
                    }
                  : {}),
              },
              now,
            ),
          ];
          if (resolution && decision?.carried)
            recorded.push(
              repo.append(
                current,
                "design_approved",
                {
                  headCommit: range.value.headCommit,
                  mode: "direct",
                  carriedFrom: resolution.carriedFrom,
                },
                now,
              ),
            );
          return recorded;
        }, lease.value);
        if (!notices) return err(designConflict);
        for (const notice of notices) deps.notices.publish(notice);
      } finally {
        lease.value.release();
        if (guard?.isOk()) await guard.value.release();
      }
    } finally {
      resolution?.reservation?.release();
    }
    const decision = resolution?.decision ?? null;
    if (decision?.carried) options.startCarried(id);
    return ok(decision);
  };
}

class GitReadFailed extends Error {}

function answersRejection(events: DesignRecord["events"]) {
  const last = (matches: (event: DesignRecord["events"][number]) => boolean) =>
    events.findLast(matches)?.seq ?? 0;
  const rejected = last(({ type }) => type === "design_rejected");
  return (
    rejected > last(({ type }) => type === "design_submitted") &&
    rejected >
      last((event) => {
        const change = stateChangedSchema.safeParse(event.payload);
        return (
          event.type === "state_changed" &&
          change.success &&
          change.data.to === "design" &&
          change.data.cause === "triage_reported"
        );
      })
  );
}
