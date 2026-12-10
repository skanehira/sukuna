import { z } from "zod";
import { issueStateSchema, issueStopReasonSchema, stateChangeCauseSchema } from "./state";
import { runStateSchema } from "../events";

export const issueNumberSchema = z.number().int().positive();
export const issuePrioritySchema = z.enum(["high", "medium", "low"]);
export const issueKindSchema = z.enum(["bug", "enhancement", "refactoring", "question"]);
const title = z
  .string()
  .regex(/^[^\r\n]*$/)
  .trim()
  .max(200);
const body = z.string().trim().max(50000);
const dependencies = z
  .array(issueNumberSchema)
  .max(50)
  .transform((values) => [...new Set(values)]);
export const designRejectionCategorySchema = z.enum([
  "requirement_missed",
  "behavior_wrong",
  "inconsistent",
  "unclear",
  "scope",
  "request_changed",
  "other",
]);
const reviewFindingCount = z.number().int().min(0).max(500);
export const issueInputSchema = z.strictObject({
  title: title.optional(),
  body: body.optional(),
  parentNumber: issueNumberSchema.nullable().optional(),
  dependsOn: dependencies.optional(),
  priority: issuePrioritySchema.nullable().optional(),
  confirmBeforeMerge: z.boolean().optional(),
});
export type IssueInput = z.infer<typeof issueInputSchema>;
export const issueListSchema = z.object({
  state: z.array(issueStateSchema).optional(),
  q: z.string().optional(),
  limit: z.number().int().min(1).max(500).default(100),
  cursor: issueNumberSchema.optional(),
});
export type IssueListInput = z.infer<typeof issueListSchema>;
export const issueToolSchemas = {
  issue_get: z.strictObject({ number: issueNumberSchema }),
  issue_list: z.strictObject({
    state: z.array(issueStateSchema).optional(),
    text: z.string().optional(),
    limit: z.number().int().min(1).max(200).default(50),
  }),
  issue_create: z.strictObject({
    title: title.min(1),
    body,
    parent: issueNumberSchema.nullable().optional(),
    depends_on: dependencies.optional(),
    priority: issuePrioritySchema.optional(),
    kind: issueKindSchema.optional(),
    confirm_before_merge: z.boolean().optional(),
    designed: z.boolean().optional(),
  }),
  issue_update: z.strictObject({
    number: issueNumberSchema,
    title: title.min(1).optional(),
    body: body.optional(),
    parent: issueNumberSchema.nullable().optional(),
    depends_on: dependencies.optional(),
    priority: issuePrioritySchema.optional(),
    kind: issueKindSchema.optional(),
    confirm_before_merge: z.boolean().optional(),
  }),
  issue_comment: z.strictObject({
    number: issueNumberSchema,
    text: z.string().min(1).max(20000),
  }),
  report_triage: z.strictObject({
    number: issueNumberSchema,
    result: z.enum(["design", "parent"]),
    kind: issueKindSchema,
    urgent: z.boolean().default(false),
    score: z.number().min(0).max(1000).optional(),
    fixes: z
      .array(issueNumberSchema)
      .max(20)
      .optional()
      .describe(
        "この issue が、merge 済みの issue の変更が持ち込んだ不具合を直すものなら、その merge 済みの issue の番号。merge の前からある不具合と、後から足す要望には入れない",
      ),
    summary: z.string().min(1).max(2000),
  }),
  report_design: z.strictObject({
    number: issueNumberSchema,
    policy: z
      .string()
      .min(1)
      .max(20000)
      .refine((value) => value.trim().length > 0),
    checks: z.array(z.string().max(2000)).max(50),
    rejection_reasons: z
      .array(
        z.strictObject({
          category: designRejectionCategorySchema.describe(
            [
              "指摘の種類。",
              "requirement_missed: issue が求めたことが、設計に無い。",
              "behavior_wrong: 決めた振る舞いが、開発者の意図と違う。",
              "inconsistent: ほかの設計書・既存の実装・規約と食い違う。",
              "unclear: 書き方が分かりにくいか、判断の材料が足りない。",
              "scope: 範囲か分け方が過不足している。",
              "request_changed: 開発者が要望を足すか変えた。設計の誤りではない。",
              "other: 上のどれにも当たらない。",
            ].join(" "),
          ),
          summary: z.string().min(1).max(500).describe("指摘の要約"),
        }),
      )
      .min(1)
      .max(20)
      .optional()
      .describe(
        "差し戻された設計を直して報告し直すときに、受けた指摘をどの種類の問題と見たか。指摘ごとに 1 件入れる",
      ),
  }),
  report_needs_human: z.strictObject({
    number: issueNumberSchema,
    questions: z
      .array(
        z.strictObject({
          text: z.string().min(1).max(2000),
          options: z.array(z.string()).max(10).optional(),
        }),
      )
      .min(1)
      .max(20),
    summary: z.string().max(2000),
  }),
  report_stage: z.strictObject({
    number: issueNumberSchema,
    stage: z.enum(["review", "pr", "merge"]),
  }),
  report_review: z.strictObject({
    number: issueNumberSchema,
    round: z
      .number()
      .int()
      .min(1)
      .max(20)
      .describe("レビューの周回の番号。r1 なら 1。止まって回答を受けたあと r1 から数え直したら 1"),
    high: reviewFindingCount.describe("severity が high の指摘の件数"),
    medium: reviewFindingCount.describe("severity が medium の指摘の件数"),
    decision: reviewFindingCount.describe("severity が decision の指摘の件数"),
    preexisting: reviewFindingCount.describe("severity が preexisting の指摘の件数"),
  }),
  report_ready_for_merge: z.strictObject({
    number: issueNumberSchema,
    pr_url: z.url().optional(),
    head_sha: z.string().regex(/^[a-fA-F0-9]{40}$/),
    rebased: z.boolean().default(false),
    summary: z.string().max(2000),
  }),
  report_ci_failed: z.strictObject({
    number: issueNumberSchema,
    checks: z
      .array(
        z.strictObject({
          name: z.string().min(1),
          bucket: z.enum(["fail", "cancel", "pending"]),
          link: z.url().optional(),
        }),
      )
      .min(1)
      .max(100),
    timed_out: z.boolean(),
    needs_human: z.string().min(1).max(2000).optional(),
    summary: z.string().max(2000),
  }),
  report_implementation_done: z.strictObject({
    number: issueNumberSchema,
    pr_url: z.url().optional(),
    merge_commit: z.string().regex(/^[a-fA-F0-9]{40}$/),
    summary: z.string().max(2000),
  }),
};
export type IssueToolName = keyof typeof issueToolSchemas;
export type IssueToolInput<T extends IssueToolName> = z.input<(typeof issueToolSchemas)[T]>;
export const issueRecordSchema = z.strictObject({
  id: z.string(),
  projectId: z.string(),
  number: issueNumberSchema,
  title: z.string(),
  body: z.string(),
  kind: issueKindSchema.nullable(),
  state: issueStateSchema,
  stopReason: issueStopReasonSchema.nullable(),
  parentId: z.string().nullable(),
  priority: issuePrioritySchema.nullable(),
  designed: z.boolean(),
  confirmBeforeMerge: z.boolean(),
  prUrl: z.string().nullable(),
  githubNumber: issueNumberSchema.nullable(),
  createdConversationId: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  closedAt: z.number().int().nullable(),
});
export type IssueRecord = z.infer<typeof issueRecordSchema>;
export const issueReferenceSchema = issueRecordSchema.pick({
  id: true,
  number: true,
  title: true,
  state: true,
});
export type IssueReference = z.infer<typeof issueReferenceSchema>;
export const issueViewSchema = issueRecordSchema.omit({ parentId: true }).extend({
  stopDetail: z.string().nullable(),
  stoppedFrom: issueStateSchema.optional(),
  stopCause: stateChangeCauseSchema.optional(),
  keptWorktreePath: z.string().optional(),
  createdConversation: z
    .strictObject({ id: z.string(), title: z.string().nullable(), deleted: z.boolean() })
    .nullable(),
  parent: issueReferenceSchema.nullable(),
  children: z.array(issueReferenceSchema),
  dependsOn: z.array(issueReferenceSchema),
  dependents: z.array(issueReferenceSchema),
  conversations: z.array(
    z.strictObject({
      id: z.string(),
      kind: z.enum(["triage", "design", "impl"]),
      runState: runStateSchema,
    }),
  ),
  comments: z.array(
    z.strictObject({ at: z.number().int(), conversationId: z.string(), text: z.string() }),
  ),
});
export type IssueView = z.infer<typeof issueViewSchema>;
export const issueSummarySchema = issueViewSchema.omit({
  body: true,
  children: true,
  dependents: true,
  conversations: true,
  comments: true,
  stoppedFrom: true,
  stopCause: true,
  keptWorktreePath: true,
});
export type IssueSummary = z.infer<typeof issueSummarySchema>;
export const issueResponseSchema = z.strictObject({ issue: issueViewSchema });
export const issueListResponseSchema = z.strictObject({
  items: z.array(issueSummarySchema),
  nextCursor: z.string().nullable(),
});
