import { z } from "zod";

export const providerSchema = z.enum(["claude", "codex"]);
export const providerRevisionSchema = z.number().int().nonnegative();
export type Provider = z.infer<typeof providerSchema>;

export const providerNames: Record<Provider, string> = { claude: "Claude Code", codex: "Codex" };
export const claudeModels = ["opus", "sonnet", "haiku"] as const;

export const claudeModelList = claudeModels.map((id) => ({
  id,
  displayName: id,
  isDefault: false,
}));

export const modelInfoSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  isDefault: z.boolean(),
});
export type ModelInfo = z.infer<typeof modelInfoSchema>;
export const providerModelsSchema = z.object({ models: z.array(modelInfoSchema) });
