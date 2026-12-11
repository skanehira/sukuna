import { z } from "zod";
import { draftReceiptSchema } from "../conversation/api";
import { issueStateSchema, stateChangedSchema } from "../issue/state";
import { designRejectionCategorySchema } from "../issue/schema";

export const designCommitSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const designModeSchema = z.enum(["direct", "pr", "none"]);
export const designCarryReasonSchema = z.enum([
  "changed",
  "file_conflict",
  "empty",
  "mode_changed",
  "unregistering",
]);
export type DesignCarryReason = z.infer<typeof designCarryReasonSchema>;
export const designResolvedConflictSchema = z.object({
  paths: z.array(z.string()),
  carried: z.boolean(),
  reason: designCarryReasonSchema.nullable(),
  changedPaths: z.array(z.string()),
});
export const designSubmittedSchema = z.object({
  policy: z.string(),
  checks: z.array(z.string()),
  branch: z.string(),
  baseCommit: designCommitSchema,
  headCommit: designCommitSchema,
  rejectionReasons: z
    .array(z.object({ category: designRejectionCategorySchema, summary: z.string() }))
    .nullable()
    .optional(),
  resolvedConflict: designResolvedConflictSchema.optional(),
});
export const designPrTargetSchema = z.object({
  repository: z.string().regex(/^[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  base: z.string().min(1),
});
export type DesignPrTarget = z.infer<typeof designPrTargetSchema>;
export function designPrTargetFromRecordedUrl(
  prUrl: string,
  base: string,
): DesignPrTarget | undefined {
  const url = URL.parse(prUrl);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    return;
  const path = /^(\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/\d+$/.exec(url.pathname)?.[1];
  if (!path) return;
  const target = designPrTargetSchema.safeParse({ repository: `${url.host}${path}`, base });
  return target.success ? target.data : undefined;
}
export const designReflectionPlanSchema = z.object({
  targetRef: z.string(),
  remoteKey: z.string().nullable(),
  commit: designCommitSchema,
});
export type DesignReflectionPlan = z.infer<typeof designReflectionPlanSchema>;
export const designApprovalEventSchema = z.object({
  headCommit: designCommitSchema,
  mode: designModeSchema,
  prTarget: designPrTargetSchema.optional(),
  carriedFrom: z.number().int().positive().optional(),
});
export const designConflictFoundSchema = z.object({
  paths: z.array(z.string()),
  targetCommit: designCommitSchema,
  round: z.union([z.literal(1), z.literal(2)]),
});
export type DesignConflictFound = z.infer<typeof designConflictFoundSchema>;
export const designReflectedEventSchema = z.object({
  mode: designModeSchema,
  commit: designCommitSchema.nullable(),
  prUrl: z.string().nullable(),
});
export const designPrCreatedSchema = z.object({
  prUrl: z.string(),
  conversationSeq: z.number().int().nonnegative().optional(),
});
export const designFailureSchema = z.object({ message: z.string() });
export const designStatusSchema = z.enum([
  "none",
  "designing",
  "reviewing",
  "reflecting",
  "merging_pr",
  "resolving_conflict",
  "merge_failed",
  "approved",
]);
export const designFileSchema = z.object({
  path: z.string(),
  status: z.enum(["added", "modified", "deleted", "renamed"]),
  binary: z.boolean(),
  hunks: z.array(
    z.object({
      oldStart: z.number().int().nonnegative(),
      oldLines: z.number().int().nonnegative(),
      newStart: z.number().int().nonnegative(),
      newLines: z.number().int().nonnegative(),
      lines: z.array(
        z.object({
          kind: z.enum(["add", "del", "ctx"]),
          oldNo: z.number().int().positive().nullable(),
          newNo: z.number().int().positive().nullable(),
          text: z.string(),
        }),
      ),
    }),
  ),
});
export const designResponseSchema = z.object({
  issueId: z.string(),
  state: issueStateSchema,
  status: designStatusSchema,
  designConversationId: z.string().nullable(),
  submittedAt: z.number().nullable(),
  policy: z.string().nullable(),
  checks: z.array(z.string()),
  headCommit: designCommitSchema.nullable(),
  files: z.array(designFileSchema),
  diffError: z.string().optional(),
  reflection: z.object({
    mode: designModeSchema.nullable(),
    prUrl: z.string().nullable(),
    failure: z.string().nullable(),
    reflectedCommit: designCommitSchema.nullable(),
    carried: z.boolean(),
  }),
  conflict: z
    .object({
      paths: z.array(z.string()),
      carried: z.boolean().nullable(),
      reason: designCarryReasonSchema.nullable(),
      changedPaths: z.array(z.string()),
    })
    .nullable(),
  unsentInstructionCount: z.number().int().nonnegative(),
});
export const approveDesignInputSchema = z.strictObject({ headCommit: designCommitSchema });
export const rejectDesignInputSchema = z.strictObject({
  text: z.string().max(20_000),
  draft: draftReceiptSchema.nullable().optional(),
});
export const approveDesignResponseSchema = z.object({ status: z.literal("reflecting") });
export const rejectDesignResponseSchema = z.object({ deliveredStockIds: z.array(z.string()) });
export type DesignResponse = z.infer<typeof designResponseSchema>;
export type DesignFile = z.infer<typeof designFileSchema>;
export type DesignSubmission = z.infer<typeof designSubmittedSchema>;
export type DesignStatus = z.infer<typeof designStatusSchema>;

export type DesignEvent = { seq: number; type: string; payload: unknown; createdAt: number };

export function designEvents(events: DesignEvent[]) {
  const latest = (type: string) =>
    events.reduce<DesignEvent | undefined>(
      (found, event) => (event.type === type && event.seq > (found?.seq ?? -1) ? event : found),
      undefined,
    );
  const submission = latest("design_submitted");
  const approval = latest("design_approved");
  const reflected = latest("design_reflected");
  const failure = latest("design_reflect_failed");
  const pr = latest("design_pr_created");
  const rejection = latest("design_rejected");
  const plan = latest("design_reflection_prepared");
  const conflict = latest("design_conflict_found");
  const version = Math.max(submission?.seq ?? 0, rejection?.seq ?? 0);
  const currentApproval = (approval?.seq ?? 0) > version ? approval : undefined;
  const currentReflection =
    currentApproval && (reflected?.seq ?? 0) > currentApproval.seq ? reflected : undefined;
  const currentFailure =
    currentApproval && (failure?.seq ?? 0) > currentApproval.seq ? failure : undefined;
  const currentPr = currentApproval && (pr?.seq ?? 0) > currentApproval.seq ? pr : undefined;
  const currentConflict =
    currentApproval && (conflict?.seq ?? 0) > currentApproval.seq ? conflict : undefined;
  return {
    submission,
    approval: currentApproval,
    reflected: currentReflection,
    failure: currentFailure,
    pr: currentPr,
    conflict: currentConflict,
    plan: currentApproval && plan && plan.seq > currentApproval.seq ? plan : undefined,
    reflecting:
      currentApproval !== undefined &&
      !currentReflection &&
      !currentFailure &&
      !currentPr &&
      !currentConflict,
  };
}

export function submittedDesignHead(events: DesignEvent[]) {
  const submitted = designSubmittedSchema.safeParse(designEvents(events).submission?.payload);
  return submitted.success ? submitted.data.headCommit : undefined;
}

export function reflectedDesignHead(events: DesignEvent[]) {
  const history = designEvents(events);
  const reflected = designReflectedEventSchema.safeParse(history.reflected?.payload);
  const approval = designApprovalEventSchema.safeParse(history.approval?.payload);
  return reflected.success && reflected.data.mode === "direct" && approval.success
    ? approval.data.headCommit
    : undefined;
}

export function designConflictWait(events: DesignEvent[]) {
  const origin = events.findLast((event) => {
    if (event.type !== "state_changed") return false;
    const change = stateChangedSchema.safeParse(event.payload);
    return (
      change.success &&
      change.data.to === "design" &&
      change.data.from !== "stopped" &&
      change.data.cause !== "agent_resumed" &&
      change.data.cause !== "dependency_cleared"
    );
  });
  const cause = stateChangedSchema.safeParse(origin?.payload);
  if (!origin || !cause.success || cause.data.cause !== "design_conflict") return undefined;
  const found = events.findLast(
    (event) => event.type === "design_conflict_found" && event.seq > origin.seq,
  );
  const payload = designConflictFoundSchema.safeParse(found?.payload);
  return found && payload.success ? { origin, event: found, payload: payload.data } : undefined;
}

export function designPathList(paths: string[]) {
  const shown = paths.slice(0, 3).join("、");
  return paths.length > 3 ? `${shown} ほか ${paths.length - 3} 件` : shown;
}

export function designCarryRefusal(reason: DesignCarryReason, changedPaths: string[]) {
  switch (reason) {
    case "changed":
      return `衝突した箇所のほかにも変わった設計書があるため (${designPathList(changedPaths)})`;
    case "file_conflict":
      return `ファイルの削除か名前の変更がぶつかったため (${designPathList(changedPaths)})`;
    case "empty":
      return "解いた結果、設計書の変更が無くなったため";
    case "mode_changed":
      return "反映のしかたが変わったため";
    case "unregistering":
      return "プロジェクトの登録を解除しているため";
  }
}

export type DesignError = {
  code: "not_found" | "invalid_input" | "conflict" | "runner_unavailable" | "internal";
  message: string;
};
export const designNotFound = {
  code: "not_found",
  message: "issue がありません。開き直してください。",
} satisfies DesignError;
export const designConflict = {
  code: "conflict",
  message: "issue の状態が変わりました。読み直してから、もう一度操作してください。",
} satisfies DesignError;
export const designReflecting = {
  code: "conflict",
  message: "設計書を反映しています。完了してから、もう一度操作してください。",
} satisfies DesignError;
export const designStale = {
  code: "conflict",
  message: "表示した後に設計が変わりました。読み直してから承認してください",
} satisfies DesignError;
export const emptyDesignRejection = {
  code: "invalid_input",
  message: "指摘を書くか、指示をストックしてから差し戻してください",
} satisfies DesignError;
