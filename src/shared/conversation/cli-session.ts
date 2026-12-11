import { z } from "zod";
import { providerSchema } from "../provider";

export const cliSessionParamsSchema = z.object({
  id: z.string().min(1),
  source: providerSchema,
});
export const cliSessionDetailParamsSchema = cliSessionParamsSchema.extend({
  sessionId: z.string().min(1),
});
export const cliSessionListQuerySchema = z.object({ cursor: z.string().min(1).optional() });
export const cliSessionSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  lastActivityAt: z.number().int().nonnegative(),
});
export const cliSessionListSchema = z.object({
  sessions: z.array(cliSessionSchema),
  nextCursor: z.string().min(1).nullable(),
});
export const cliMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string(),
});
export const cliSessionHistorySchema = z.object({ messages: z.array(cliMessageSchema) });
export const cliWorkspaceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("project") }),
  z.strictObject({ kind: z.literal("worktree"), worktreeId: z.string().min(1) }),
]);
export const openCliSessionSchema = z.strictObject({
  workspace: cliWorkspaceSchema.optional(),
  retryUnknownAttemptId: z.string().min(1).optional(),
});
export const openedCliSessionSchema = z.object({ conversationId: z.string().min(1) });
export const cliOpenConflictSchema = z.discriminatedUnion("reason", [
  z.object({ reason: z.literal("workspace_required") }),
  z.object({ reason: z.literal("fork_outcome_unknown"), attemptId: z.string().min(1) }),
]);
export const cliWorkspaceRequiredMessage = "引き継ぎに使う作業場所を選んでください。";

export type CliSession = z.infer<typeof cliSessionSchema>;
export type CliMessage = z.infer<typeof cliMessageSchema>;
export type CliWorkspace = z.infer<typeof cliWorkspaceSchema>;
export type OpenCliSession = z.infer<typeof openCliSessionSchema>;
export type CliOpenConflict = z.infer<typeof cliOpenConflictSchema>;
