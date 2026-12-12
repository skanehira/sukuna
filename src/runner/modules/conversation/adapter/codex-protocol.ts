import { z } from "zod";

const id = z.string();
const nullableText = z.string().nullish();
const thread = z.object({ threadId: id });
const itemId = z.object({ id });
const rpcId = z.union([z.number(), z.string()]);
const jsonObject = z.record(z.string(), z.unknown());
const fileChange = z.object({
  path: z.string(),
  kind: z.discriminatedUnion("type", [
    z.object({ type: z.literal("add") }),
    z.object({ type: z.literal("delete") }),
    z.object({ type: z.literal("update"), move_path: nullableText }),
  ]),
  diff: z.string(),
});

export const codexItem = z.discriminatedUnion("type", [
  itemId.extend({ type: z.literal("agentMessage"), text: z.string() }),
  itemId.extend({
    type: z.literal("commandExecution"),
    command: z.string(),
    aggregatedOutput: nullableText,
    exitCode: z.number().nullish(),
    status: z.string(),
  }),
  itemId.extend({
    type: z.literal("fileChange"),
    changes: z.array(fileChange),
    status: z.string(),
  }),
  itemId.extend({
    type: z.literal("mcpToolCall"),
    server: z.string(),
    tool: z.string(),
    arguments: z.unknown(),
    status: z.string(),
    result: z
      .object({ content: z.array(z.unknown()), structuredContent: z.unknown().optional() })
      .nullish(),
    error: z.object({ message: z.string() }).nullish(),
  }),
  itemId.extend({
    type: z.literal("dynamicToolCall"),
    tool: z.string(),
    arguments: z.unknown(),
    status: z.string(),
    success: z.boolean().nullish(),
    contentItems: z.array(jsonObject).nullish(),
  }),
  itemId.extend({ type: z.literal("webSearch"), query: z.string() }),
  itemId.extend({
    type: z.literal("collabAgentToolCall"),
    tool: z.string(),
    status: z.string(),
    receiverThreadIds: z.array(z.string()),
    prompt: nullableText,
    agentsStates: z.record(z.string(), z.object({ status: z.string() })).optional(),
  }),
  itemId.extend({ type: z.literal("subAgentActivity"), kind: z.string(), agentThreadId: id }),
]);

const tokenCounts = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cachedInputTokens: z.number(),
  cacheWriteInputTokens: z.number().default(0),
});

const error = z.object({
  message: z.string(),
  codexErrorInfo: z.unknown().optional(),
  additionalDetails: z.string().nullish().catch(undefined),
});
const rateWindow = z.looseObject({
  windowDurationMins: z.number().nullable(),
  usedPercent: z.number(),
  resetsAt: z.number().nullish(),
});
const rateLimits = z.looseObject({
  primary: rateWindow.nullish(),
  secondary: rateWindow.nullish(),
  rateLimitReachedType: nullableText,
});
const notification = z.discriminatedUnion("method", [
  z.object({ method: z.literal("turn/started"), params: thread.extend({ turn: itemId }) }),
  z.object({
    method: z.literal("turn/completed"),
    params: thread.extend({
      turn: itemId.extend({
        status: z.string(),
        durationMs: z.number().nullish(),
        error: error.nullish(),
      }),
    }),
  }),
  z.object({
    method: z.literal("item/agentMessage/delta"),
    params: thread.extend({ delta: z.string() }),
  }),
  z.object({ method: z.literal("item/started"), params: thread.extend({ item: codexItem }) }),
  z.object({ method: z.literal("item/completed"), params: thread.extend({ item: codexItem }) }),
  z.object({
    method: z.literal("thread/tokenUsage/updated"),
    params: thread.extend({
      turnId: id,
      tokenUsage: z.object({
        total: tokenCounts,
        last: tokenCounts,
        modelContextWindow: z.number().nullish(),
      }),
    }),
  }),
  z.object({
    method: z.literal("error"),
    params: thread.extend({ error, willRetry: z.boolean() }),
  }),
  z.object({
    method: z.literal("account/rateLimits/updated"),
    params: z.object({ rateLimits: rateLimits.nullable() }),
  }),
]);
const request = z.discriminatedUnion("method", [
  z.object({
    method: z.literal("item/tool/requestUserInput"),
    params: thread.extend({
      questions: z.array(
        z.object({
          id,
          question: z.string(),
          header: z.string(),
          isSecret: z.boolean().default(false),
          options: z.array(z.object({ label: z.string(), description: z.string() })).nullable(),
        }),
      ),
    }),
  }),
  z.object({
    method: z.literal("item/commandExecution/requestApproval"),
    params: thread.extend({ command: nullableText, cwd: nullableText, reason: nullableText }),
  }),
  z.object({
    method: z.literal("item/fileChange/requestApproval"),
    params: thread.extend({ itemId: id, reason: nullableText, grantRoot: nullableText }),
  }),
  z.object({
    method: z.literal("item/permissions/requestApproval"),
    params: thread.safeExtend({ permissions: jsonObject, reason: nullableText }).passthrough(),
  }),
  z.object({
    method: z.literal("mcpServer/elicitation/request"),
    params: thread.extend({ serverName: z.string(), _meta: jsonObject.nullish() }),
  }),
  z.object({
    method: z.literal("item/tool/call"),
    params: thread.extend({ tool: z.string(), arguments: z.unknown() }),
  }),
]);

const page = <T extends z.ZodType>(entry: T) =>
  z.object({ data: z.array(entry), nextCursor: z.string().nullable() });

const cliPage = <T extends z.ZodType>(entry: T) =>
  page(entry).extend({ nextCursor: z.string().nullable().default(null) });

export const codexProtocol = {
  frame: z
    .object({
      id: rpcId.optional(),
      method: z.string().optional(),
      params: z.unknown().optional(),
      result: z.unknown().optional(),
      error: z
        .object({ message: z.string(), code: z.number(), data: z.unknown().optional() })
        .optional(),
    })
    .refine((frame) => frame.method !== undefined || frame.id !== undefined),
  notification,
  request,
  models: page(
    z.object({
      id,
      model: z.string(),
      displayName: z.string(),
      isDefault: z.boolean(),
      supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
    }),
  ),
  turns: page(itemId),
  cliThreads: cliPage(
    itemId.extend({
      source: z.unknown(),
      originator: nullableText,
      name: nullableText,
      preview: z.string(),
      cwd: z.string(),
      createdAt: z.number().int().nonnegative().optional(),
      updatedAt: z.number().int().nonnegative(),
    }),
  ),
  cliTurns: cliPage(z.object({ items: z.array(z.looseObject({ type: z.string() })) })),
  terminals: page(z.object({ processId: id })),
  threadId: z.object({ thread: itemId }),
  open: z.object({ thread: itemId, model: z.string(), reasoningEffort: nullableText }),
  turnId: z.object({ turn: itemId }),
  skills: z.object({
    data: z.array(
      z.object({
        skills: z.array(
          z.object({
            name: z.string(),
            description: z.string(),
            enabled: z.boolean(),
            path: z.string(),
          }),
        ),
        errors: z.array(z.object({ path: z.string(), message: z.string() })),
      }),
    ),
  }),
  account: z.object({ requiresOpenaiAuth: z.boolean(), account: z.unknown().nullable() }),
  rateLimits: z.object({ rateLimits: rateLimits.nullable() }),
};

export type CodexNotification = z.infer<typeof notification>;
export type CodexItem = z.infer<typeof codexItem>;
export type CodexFileChange = z.infer<typeof fileChange>;
export type CodexRateLimits = z.infer<typeof rateLimits> | null;
export type CodexTokens = z.infer<typeof tokenCounts>;
