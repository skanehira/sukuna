import { z } from "zod";

export const defaultWorkspaceId = "00000000000000000000000000";
export const workspaceIdSchema = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
export const workspaceNameSchema = z
  .string()
  .refine((name) => !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(name))
  .transform((name) => name.trim())
  .refine((name) => name.length > 0 && Array.from(name).length <= 40);
export const createWorkspaceSchema = z.strictObject({ name: workspaceNameSchema });
export const workspaceSchema = z.object({
  id: workspaceIdSchema,
  name: z.string(),
  projectIds: z.array(z.string()),
});
export const workspacesSchema = z.object({ workspaces: z.array(workspaceSchema) });
export const containsSchema = z.object({ included: z.boolean() });
export const workspaceTargetSchema = z.object({
  kind: z.enum(["issue", "conversation", "terminal"]),
  target: workspaceIdSchema,
});
export const moveProjectSchema = z.strictObject({
  workspaceId: workspaceIdSchema,
  expectedWorkspaceId: workspaceIdSchema,
});
export type ProjectWorkspaceMove = z.infer<typeof moveProjectSchema>;
export type Workspace = z.infer<typeof workspaceSchema>;
export type WorkspaceTarget = z.infer<typeof workspaceTargetSchema>;
