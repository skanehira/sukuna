import { z } from "zod";
import { issueStateSchema, issueStopReasonSchema } from "../issue/state";
import { progressResponseSchema } from "../progress/schema";

export const sectionNames = ["decision", "instruction", "working"] as const;
export const reasonSchema = z.enum([
  "working",
  "question",
  "permission",
  "failed",
  "usage_limited",
  "summarizing",
  "turn_ended",
  "stopped_by_user",
  "restarted",
  "thread",
  "design_review",
  "flow_waiting",
  "background_waiting",
  "background_finished",
  "usage_limit",
  "ci_failed",
  "merge_confirm",
  "dependency_withdrawn",
]);
const projectSchema = z.strictObject({ id: z.string(), name: z.string() });
export const inboxRowSchema = z.strictObject({
  key: z.string(),
  kind: z.enum(["issue", "conversation"]),
  id: z.string(),
  project: projectSchema,
  title: z.string(),
  section: z.enum(sectionNames),
  reason: reasonSchema,
  status: z.string(),
  notice: z.string(),
  unread: z.boolean(),
  priority: z.enum(["high", "medium", "low"]).nullable(),
  lastActivityAt: z.number(),
  threadAnswers: z.number(),
  activity: progressResponseSchema.shape.activity,
  waitingAlive: z.boolean().nullable(),
  issue: z
    .strictObject({
      number: z.number(),
      state: issueStateSchema,
      stopReason: issueStopReasonSchema.nullable(),
    })
    .nullable(),
});
export const columnNames = [
  "draft",
  "urgent",
  "reply",
  "prepare",
  "waiting",
  "implementing",
  "done",
] as const;
export const signNames = [
  "decision",
  "instruction",
  "working",
  "waiting",
  "done",
  "withdrawn",
  "draft",
] as const;
const signSchema = z.enum(signNames);
export const inboxCardSchema = z.strictObject({
  key: z.string(),
  kind: z.enum(["issue", "conversation"]),
  id: z.string(),
  project: projectSchema,
  title: z.string(),
  sign: signSchema,
  section: z.enum(sectionNames).nullable(),
  reason: reasonSchema.nullable(),
  status: z.string(),
  notice: z.string(),
  stage: z.string().nullable(),
  unread: z.boolean(),
  priority: z.enum(["high", "medium", "low"]).nullable(),
  lastActivityAt: z.number(),
  closedAt: z.number().nullable(),
  threadAnswers: z.number(),
  activity: progressResponseSchema.shape.activity,
  progress: z.number().nullable(),
  tree: z
    .strictObject({ task: z.string().nullable(), startedAt: z.number().nullable() })
    .nullable(),
  waitingAlive: inboxRowSchema.shape.waitingAlive,
  children: z.strictObject({ closed: z.number(), total: z.number() }).nullable(),
  keptWorktree: z.strictObject({ id: z.string(), path: z.string() }).nullable(),
  issue: inboxRowSchema.shape.issue,
});
export const inboxResponseSchema = z.strictObject({
  columns: z.array(
    z.strictObject({
      name: z.enum(columnNames),
      total: z.number(),
      cards: z.array(inboxCardSchema),
    }),
  ),
});
const treeItem = { sign: signSchema, unread: z.boolean() };
export const projectsResponseSchema = z.strictObject({
  urgent: z.array(
    z.strictObject({
      key: z.string(),
      kind: z.enum(["issue", "conversation"]),
      id: z.string(),
      project: projectSchema,
      title: z.string(),
      ...treeItem,
      issue: z.strictObject({ number: z.number(), state: issueStateSchema }).nullable(),
    }),
  ),
  projects: z.array(
    projectSchema.extend({
      flowPaused: z.boolean(),
      counts: z.strictObject({
        decision: z.number(),
        instruction: z.number(),
        working: z.number(),
      }),
      conversations: z.array(z.strictObject({ id: z.string(), title: z.string(), ...treeItem })),
      issues: z.array(
        z.strictObject({
          id: z.string(),
          number: z.number(),
          title: z.string(),
          state: issueStateSchema,
          ...treeItem,
        }),
      ),
      terminals: z.array(
        z.strictObject({ id: z.string(), worktreeId: z.string().nullable(), name: z.string() }),
      ),
    }),
  ),
  homeTerminals: z.array(z.strictObject({ id: z.string(), name: z.string() })),
});
export type InboxRow = z.infer<typeof inboxRowSchema>;
export type InboxResponse = z.infer<typeof inboxResponseSchema>;
export type ProjectsResponse = z.infer<typeof projectsResponseSchema>;
export type InboxCard = z.infer<typeof inboxCardSchema>;
export type ColumnName = (typeof columnNames)[number];
export type CardSign = (typeof signNames)[number];
export type RowPlacement = Pick<InboxRow, "section" | "reason">;
