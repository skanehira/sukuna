import { z } from "zod";

export const conversationStatusLineSchema = z.object({
  model: z.string().nullable(),
  effort: z.string().nullable(),
  thinking: z.boolean().nullable(),
  fast: z.boolean().nullable(),
  apiDurationMs: z.number().nullable(),
  costUsd: z.number().nullable(),
  contextPercent: z.number().nullable(),
});
export type ConversationStatusLine = z.infer<typeof conversationStatusLineSchema>;
export const emptyConversationStatusLine: ConversationStatusLine = {
  model: null,
  effort: null,
  thinking: null,
  fast: null,
  apiDurationMs: null,
  costUsd: null,
  contextPercent: null,
};
export const publicStatusLineSchema = conversationStatusLineSchema.extend({
  sessionId: z.string().nullable(),
});
export type PublicStatusLine = z.infer<typeof publicStatusLineSchema>;

const usageWindowSchema = z.object({ percent: z.number(), resetsAt: z.number().nullable() });
export type UsageWindow = z.infer<typeof usageWindowSchema>;
export const usageWindowsSchema = z.object({
  fiveHour: usageWindowSchema.nullable(),
  sevenDay: usageWindowSchema.nullable(),
  observedAt: z.number(),
});
export type UsageWindows = z.infer<typeof usageWindowsSchema>;
export const usageWindowsResponseSchema = z.object({ windows: usageWindowsSchema.nullable() });
