import { cliMessageSchema, cliSessionSchema } from "./conversation/cli-session";
import { modelInfoSchema, providerSchema } from "./provider";
import { z } from "zod";
import { hunkSchema, questionsSchema } from "./events";
const textStepSchema = z.object({
  text: z.string(),
  usage: z.number().int().nonnegative().optional(),
});
const toolStepSchema = z.object({
  tool: z.string(),
  input: z.unknown(),
  result: z.string().default(""),
  diff: z
    .object({
      path: z.string(),
      change: z.enum(["edit", "create", "update"]),
      hunks: z.array(hunkSchema),
      content: z.string().optional(),
    })
    .optional(),
  images: z.array(z.object({ media_type: z.string(), data: z.string() })).default([]),
});
export const subagentEndSchema = z.object({
  status: z.enum(["completed", "failed", "stopped"]),
  summary: z.string().default(""),
  notify: z.boolean().default(true),
});
const backgroundStepSchema = z.object({
  background: z.string(),
  ambient: z.boolean().default(false),
  type: z.string().default("local_bash"),
});
const subagentStepSchema = z.object({
  subagent: z.object({
    task: z.string(),
    description: z.string().default(""),
    prompt: z.string().nullable().default(null),
    via: z.enum(["Agent", "SendMessage"]).default("Agent"),
    background: z.boolean().default(false),
    get steps() {
      return z
        .array(z.union([textStepSchema, toolStepSchema, backgroundStepSchema, subagentStepSchema]))
        .default([]);
    },
    end: subagentEndSchema.optional(),
  }),
});
const stepSchema = z.union([
  textStepSchema,
  z.object({
    stream: z.object({
      prefix: z.string(),
      count: z.number().int().positive(),
      interval_ms: z.number().int().positive(),
    }),
  }),
  toolStepSchema,
  z.object({ shell: z.string(), required: z.boolean().optional() }),
  z.object({ ask: questionsSchema }),
  z.object({ permission: z.object({ tool_name: z.string(), input: z.unknown() }) }),
  z.object({ hold: z.literal(true) }),
  z.object({
    rate_limit: z.object({
      status: z.enum(["allowed", "allowed_warning", "rejected"]),
      resetsAt: z.number().nullable().optional(),
      overageStatus: z.string().nullable().optional(),
      errorCode: z.string().nullable().optional(),
      rateLimitType: z.string().nullable().optional(),
      utilization: z.number().nullable().optional(),
    }),
  }),
  z.object({
    end: z.string(),
    terminal_reason: z.string().optional(),
    values: z
      .object({
        apiDurationMs: z.number(),
        costUsd: z.number().nullable(),
        contextTokens: z.number(),
        contextWindow: z.number(),
        effort: z.string().nullable(),
      })
      .optional(),
  }),
  backgroundStepSchema,
  subagentStepSchema,
]);
const usageWindowSchema = z
  .object({ percent: z.number().nullable(), resetsAt: z.number().nullable() })
  .nullable();
const sessionSchema = z.object({
  model: z.string(),
  modelDisplayName: z.string().nullable(),
  thinking: z.boolean().nullable(),
  fast: z.boolean(),
});

export const agentScriptSchema = z.object({
  models: z.array(modelInfoSchema).default([]),
  cli_sessions: z
    .array(
      cliSessionSchema.extend({
        provider: providerSchema,
        cwd: z.string(),
        messages: z.array(cliMessageSchema),
      }),
    )
    .default([]),
  session: sessionSchema.optional(),
  sessions: z
    .object({
      claude: sessionSchema.optional(),
      codex: sessionSchema.optional(),
    })
    .optional(),
  plugin_load: z.literal("fail").optional(),
  usage_windows: z
    .union([
      z.literal("fail"),
      z.object({
        available: z.boolean(),
        fiveHour: usageWindowSchema,
        sevenDay: usageWindowSchema,
      }),
    ])
    .optional(),
  resume_drops_turn: z.literal("refuse").optional(),
  rules: z.array(
    z.object({
      match: z.string(),
      provider: providerSchema.optional(),
      steps: z.array(stepSchema),
      after_background: z.array(stepSchema).optional(),
    }),
  ),
  fallback: z.array(stepSchema).optional(),
  completions: z
    .array(z.object({ purpose: z.string(), match: z.string(), text: z.string() }))
    .default([]),
  commands: z.array(z.object({ name: z.string(), description: z.string() })).default([]),
});
export type AgentScript = z.input<typeof agentScriptSchema>;
