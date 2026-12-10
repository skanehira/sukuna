import { z } from "zod";
import { issueStopReasonSchema } from "../issue/state";
import { designRejectionCategorySchema } from "../issue/schema";

const unixMilliseconds = z
  .string()
  .regex(/^\d{1,15}$/)
  .transform(Number);
export const flowMetricsGroupSchema = z.enum(["version", "commit"]);
export type FlowMetricsGroup = z.infer<typeof flowMetricsGroupSchema>;
export const flowMetricsQuerySchema = z.object({
  from: unixMilliseconds.optional(),
  to: unixMilliseconds.optional(),
  project: z.string().optional(),
  group: flowMetricsGroupSchema.default("version"),
});
export type FlowMetricsQuery = z.infer<typeof flowMetricsQuerySchema>;

const ratioSchema = z.object({
  numerator: z.number().int(),
  denominator: z.number().int(),
  value: z.number().nullable(),
});
const averageSchema = z.object({
  total: z.number().int(),
  count: z.number().int(),
  value: z.number().nullable(),
});
export type FlowMetricsRatio = z.infer<typeof ratioSchema>;
export type FlowMetricsAverage = z.infer<typeof averageSchema>;
const stopsSchema = z.record(issueStopReasonSchema, z.number().int());
const stageSchema = z.object({
  attempts: z.number().int(),
  parked: z.number().int(),
  nudged: z.number().int(),
  stops: stopsSchema,
});
export const flowMetricsRejectionReasonKeys = [
  ...designRejectionCategorySchema.options,
  "unclassified",
] as const;
export type FlowMetricsRejectionReason = (typeof flowMetricsRejectionReasonKeys)[number];
export const flowMetricsRowSchema = z.object({
  harness: z
    .object({
      name: z.string(),
      version: z.string().nullable(),
      commits: z.array(z.string()),
    })
    .nullable(),
  pairs: z.object({
    autonomy: z.object({ mergedWithoutIntervention: ratioSchema, rework: ratioSchema }),
    designQuality: z.object({ rejection: ratioSchema, mergeConfirmRevision: ratioSchema }),
    stopping: z.object({ parked: ratioSchema, nudged: ratioSchema }),
    review: z.object({ rounds: averageSchema, firstRoundHigh: averageSchema }),
  }),
  stages: z.object({
    triage: stageSchema,
    design: stageSchema.extend({
      submissions: z.number().int(),
      rejections: z.number().int(),
      rejectionReasons: z.record(z.enum(flowMetricsRejectionReasonKeys), z.number().int()),
    }),
    impl: stageSchema.extend({
      finished: z.number().int(),
      merged: z.number().int(),
      mergedWithoutIntervention: z.number().int(),
      reworked: z.number().int(),
      reworkPending: z.number().int(),
      mergeConfirmStopped: z.number().int(),
      mergeConfirmRevised: z.number().int(),
      reviewed: z.number().int(),
      mergedWithoutReview: z.number().int(),
    }),
  }),
});
export type FlowMetricsRow = z.infer<typeof flowMetricsRowSchema>;
export const flowMetricsResponseSchema = z.object({
  from: z.number().int(),
  to: z.number().int(),
  now: z.number().int(),
  group: flowMetricsGroupSchema,
  reworkWindowDays: z.number().int(),
  rows: z.array(flowMetricsRowSchema),
});
export type FlowMetricsResponse = z.infer<typeof flowMetricsResponseSchema>;
