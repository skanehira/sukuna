import { z } from "zod";
import type { AgentOutput, DiffOutput } from "../domain/agent-port";

const blockSchema = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
  id: z.string().optional(),
  name: z.string().optional(),
  input: z.unknown().optional(),
  tool_use_id: z.string().optional(),
  is_error: z.boolean().optional(),
  content: z.unknown().optional(),
});
const resultBlockSchema = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
  source: z
    .looseObject({
      type: z.string(),
      media_type: z.string().optional(),
      data: z.string().optional(),
    })
    .optional(),
});
const imageMediaTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"];
function resultContent(
  content: unknown,
): Pick<Extract<AgentOutput, { kind: "tool_result" }>, "content" | "images" | "omittedImages"> {
  if (typeof content === "string") return { content, images: [], omittedImages: 0 };
  const blocks = z.array(resultBlockSchema).safeParse(content);
  if (!blocks.success || !blocks.data.some((block) => block.type === "image"))
    return { content: JSON.stringify(content ?? ""), images: [], omittedImages: 0 };
  const images: { mediaType: string; data: Buffer }[] = [];
  let omittedImages = 0;
  for (const { type, source } of blocks.data) {
    if (type !== "image") continue;
    if (
      source?.type === "base64" &&
      source.data !== undefined &&
      imageMediaTypes.includes(source.media_type ?? "")
    )
      images.push({ mediaType: source.media_type!, data: Buffer.from(source.data, "base64") });
    else omittedImages++;
  }
  return {
    content: blocks.data
      .flatMap((block) => (block.type === "text" ? [block.text ?? ""] : []))
      .join("\n"),
    images,
    omittedImages,
  };
}
const patchSchema = z.object({
  oldStart: z.number(),
  oldLines: z.number(),
  newStart: z.number(),
  newLines: z.number(),
  lines: z.array(z.string()),
});
const diffResultSchema = z
  .looseObject({
    type: z.enum(["edit", "create", "update"]).optional(),
    filePath: z.string().optional(),
    file_path: z.string().optional(),
    content: z.string().optional(),
    structuredPatch: z.array(patchSchema).optional(),
  })
  .refine((result) => Boolean(result.filePath || result.file_path));
const initPluginsSchema = z.looseObject({
  plugins: z
    .array(z.looseObject({ name: z.string(), path: z.string(), version: z.string().optional() }))
    .catch([]),
  plugin_errors: z
    .array(z.looseObject({ message: z.string(), path: z.string().optional() }))
    .catch([]),
});
export const sdkResultDetails = z.object({
  is_error: z.boolean().optional().catch(undefined),
  errors: z.array(z.string()).optional().catch(undefined),
  result: z.string().optional().catch(undefined),
  api_error_status: z.number().nullish().catch(undefined),
});
const messageSchema = z.looseObject({
  type: z.string(),
  subtype: z.string().optional(),
  uuid: z.string().optional(),
  session_id: z.string().optional(),
  parent_tool_use_id: z.string().nullable().optional(),
  error: z.string().optional(),
  model: z.string().optional(),
  fast_mode_state: z.string().optional(),
  command_uuid: z.string().optional(),
  state: z.string().optional(),
  message: z
    .object({
      content: z.array(blockSchema),
      model: z.string().optional(),
      usage: z
        .looseObject({
          input_tokens: z.number().optional(),
          cache_creation_input_tokens: z.number().nullable().optional(),
          cache_read_input_tokens: z.number().nullable().optional(),
        })
        .optional(),
    })
    .optional(),
  event: z
    .looseObject({
      type: z.string(),
      delta: z
        .looseObject({
          type: z.string().optional(),
          text: z.string().optional(),
          thinking: z.string().optional(),
          partial_json: z.string().optional(),
        })
        .optional(),
      usage: z.looseObject({ output_tokens: z.number() }).optional(),
    })
    .optional(),
  tool_use_result: z.unknown().optional(),
  usage: z
    .union([
      z.object({
        input_tokens: z.number(),
        output_tokens: z.number(),
        cache_creation_input_tokens: z.number().optional(),
        cache_read_input_tokens: z.number().optional(),
      }),
      z.object({ total_tokens: z.number(), tool_uses: z.number(), duration_ms: z.number() }),
    ])
    .optional(),
  total_cost_usd: z.number().optional(),
  duration_ms: z.number().optional(),
  duration_api_ms: z.number().optional(),
  modelUsage: z.record(z.string(), z.looseObject({ contextWindow: z.number() })).optional(),
  permission_denials: z.array(z.unknown()).optional(),
  terminal_reason: z.string().nullable().optional(),
  rate_limit_info: z
    .looseObject({
      status: z.enum(["allowed", "allowed_warning", "rejected"]),
      resetsAt: z.number().nullable().optional(),
      overageStatus: z.string().nullable().optional(),
      errorCode: z.string().nullable().optional(),
      rateLimitType: z.string().nullable().optional(),
      utilization: z.number().nullable().optional(),
    })
    .optional(),
  task_id: z.string().optional(),
  run_id: z.string().optional(),
  tool_use_id: z.string().optional(),
  task_type: z.string().optional(),
  is_backgrounded: z.boolean().optional(),
  description: z.string().optional(),
  subagent_type: z.string().optional(),
  prompt: z.string().optional(),
  status: z.enum(["completed", "failed", "stopped"]).optional(),
  summary: z.string().optional(),
  parent_task_id: z.string().optional(),
  tasks: z
    .array(
      z.object({
        task_id: z.string(),
        task_type: z.string().optional(),
        subagent_type: z.string().optional(),
        parent_task_id: z.string().optional(),
        description: z.string().optional(),
        ambient: z.boolean().optional(),
      }),
    )
    .optional(),
});

function streamOutputs(
  event: z.infer<typeof messageSchema>["event"],
  parentToolUseId: string | null,
): AgentOutput[] {
  if (event?.type === "message_start") return [{ kind: "message_start", parentToolUseId }];
  if (event?.type === "message_delta" && event.usage)
    return [{ kind: "message_usage", outputTokens: event.usage.output_tokens, parentToolUseId }];
  if (event?.type !== "content_block_delta") return [];
  const { delta } = event;
  if (delta?.type === "text_delta")
    return [{ kind: "text_delta", text: delta.text ?? "", parentToolUseId }];
  const written =
    delta?.type === "thinking_delta"
      ? delta.thinking
      : delta?.type === "input_json_delta"
        ? delta.partial_json
        : undefined;
  return written === undefined
    ? []
    : [{ kind: "output_chars", characters: Array.from(written).length, parentToolUseId }];
}

function taskEdge(
  taskId: string,
  running: boolean,
): Extract<AgentOutput, { kind: "background_task" }> {
  return { kind: "background_task", taskId, running, toolUseId: null, parentTaskId: null };
}

export function mapSdkMessage(
  raw: unknown,
  previousTasks: ReadonlySet<string> = new Set(),
): AgentOutput[] {
  const parsed = messageSchema.safeParse(raw);
  if (!parsed.success) return [];
  const m = parsed.data;
  const parentToolUseId = m.parent_tool_use_id ?? null;
  if (m.type === "system" && m.subtype === "init") {
    const loaded = initPluginsSchema.parse(raw);
    return [
      {
        kind: "init",
        sessionId: m.session_id ?? "",
        model: m.model ?? "",
        modelDisplayName: null,
        thinking: null,
        fast: m.fast_mode_state === "on",
        plugins: loaded.plugins.map(({ name, path, version }) => ({
          name,
          path,
          version: version ?? null,
        })),
        pluginErrors: loaded.plugin_errors.map(({ path, message }) => ({
          path: path ?? null,
          message,
        })),
      },
    ];
  }
  if (m.type === "stream_event") return streamOutputs(m.event, parentToolUseId);
  if (m.type === "command_lifecycle" && m.state === "started" && m.command_uuid)
    return [{ kind: "prompt_started", uuid: m.command_uuid }];
  if (m.type === "assistant") {
    const outputs: AgentOutput[] = m.error ? [{ kind: "assistant_error", error: m.error }] : [];
    for (const [index, block] of (m.message?.content ?? []).entries()) {
      if (block.type === "text")
        outputs.push({
          kind: "assistant_text",
          uuid: `${m.uuid}:text:${index}`,
          text: block.text ?? "",
          parentToolUseId,
        });
      if (block.type === "tool_use")
        outputs.push({
          kind: "tool_use",
          uuid: `${m.uuid}:tool:${index}`,
          toolUseId: block.id ?? "",
          name: block.name ?? "",
          input: block.input,
          parentToolUseId,
        });
    }
    const usage = m.message?.usage;
    if (usage && parentToolUseId === null)
      outputs.push({
        kind: "context_usage",
        model: m.message?.model ?? "",
        tokens:
          (usage.input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0),
      });
    return outputs;
  }
  if (m.type === "user")
    return (m.message?.content ?? []).flatMap((block, index): AgentOutput[] => {
      if (block.type !== "tool_result") return [];
      let diff: DiffOutput | null = null;
      const parsedResult = diffResultSchema.safeParse(m.tool_use_result);
      const result = parsedResult.success ? parsedResult.data : null;
      if (result && (result.structuredPatch || result.type === "create")) {
        diff = {
          path: result.filePath ?? result.file_path ?? "",
          change:
            result.type === "create" ? "create" : result.type === "update" ? "update" : "edit",
          hunks:
            result.type === "create"
              ? []
              : (result.structuredPatch ?? []).map((p) => ({
                  old_start: p.oldStart,
                  old_lines: p.oldLines,
                  new_start: p.newStart,
                  new_lines: p.newLines,
                  lines: p.lines,
                })),
          ...(result.type === "create" ? { content: result.content ?? "" } : {}),
        };
      }
      return [
        {
          kind: "tool_result",
          uuid: `${m.uuid}:result:${index}`,
          toolUseId: block.tool_use_id ?? "",
          isError: block.is_error ?? false,
          ...resultContent(block.content),
          diff,
          parentToolUseId,
        },
      ];
    });
  if (m.type === "result") {
    const details = sdkResultDetails.parse(raw);
    const apiErrorStatus = details.api_error_status ?? undefined;
    const terminalReason = m.terminal_reason ?? (apiErrorStatus === undefined ? null : "api_error");
    const errorDetail =
      details.errors?.filter(Boolean).join("\n") ||
      (terminalReason === "api_error" ? details.result : undefined);
    const turnUsage = m.usage && "input_tokens" in m.usage ? m.usage : undefined;
    const localOnly =
      m.duration_api_ms === 0 &&
      m.modelUsage !== undefined &&
      Object.keys(m.modelUsage).length === 0 &&
      turnUsage?.input_tokens === 0 &&
      turnUsage.output_tokens === 0 &&
      !turnUsage.cache_creation_input_tokens &&
      !turnUsage.cache_read_input_tokens;
    return [
      {
        kind: "turn_end",
        subtype: m.subtype ?? "error_during_execution",
        ...(localOnly && { localOnly: true }),
        usage: {
          inputTokens: turnUsage?.input_tokens ?? 0,
          outputTokens: turnUsage?.output_tokens ?? 0,
          cacheCreationInputTokens: turnUsage?.cache_creation_input_tokens ?? 0,
          cacheReadInputTokens: turnUsage?.cache_read_input_tokens ?? 0,
        },
        costUsd: m.total_cost_usd ?? 0,
        durationMs: m.duration_ms ?? 0,
        apiDurationMs: m.duration_api_ms ?? 0,
        contextWindows: Object.fromEntries(
          Object.entries(m.modelUsage ?? {}).map(([model, value]) => [model, value.contextWindow]),
        ),
        fast: m.fast_mode_state === "on",
        permissionDenials: m.permission_denials?.length ?? 0,
        terminalReason,
        ...(errorDetail ? { errorDetail } : {}),
        ...(apiErrorStatus === undefined ? {} : { apiErrorStatus }),
      },
    ];
  }
  if (m.type === "rate_limit_event" && m.rate_limit_info)
    return [
      {
        kind: "rate_limit",
        status: m.rate_limit_info.status,
        resetsAt: m.rate_limit_info.resetsAt ?? null,
        overageStatus: m.rate_limit_info.overageStatus ?? null,
        errorCode: m.rate_limit_info.errorCode ?? null,
        rateLimitType: m.rate_limit_info.rateLimitType ?? null,
        utilization: m.rate_limit_info.utilization ?? null,
        raw,
      },
    ];
  if (m.type === "system" && m.subtype === "background_tasks_changed") {
    const tasks = m.tasks ?? [];
    const ids = new Set(tasks.map((t) => t.task_id));
    return [
      ...[...previousTasks].filter((id) => !ids.has(id)).map((taskId) => taskEdge(taskId, false)),
      ...[...ids].map((taskId) => taskEdge(taskId, true)),
      {
        kind: "background_tasks",
        tasks: tasks.map((t) => ({
          taskId: t.task_id,
          taskType: t.task_type ?? "",
          subagentType: t.subagent_type ?? null,
          parentTaskId: t.parent_task_id ?? null,
          description: t.description ?? "",
          ambient: t.ambient ?? false,
        })),
      },
    ];
  }
  if (
    m.type === "system" &&
    m.task_id &&
    (m.subtype === "task_progress" || m.subtype === "task_updated")
  )
    return [{ kind: "task_activity", taskId: m.task_id, parentToolUseId: null }];
  if (m.type === "tool_progress")
    return m.task_id || parentToolUseId
      ? [{ kind: "task_activity", taskId: m.task_id ?? null, parentToolUseId }]
      : [];
  if (m.type === "system" && m.task_id && m.subtype === "task_started")
    return [
      {
        ...taskEdge(m.task_id, true),
        toolUseId: m.tool_use_id ?? null,
        parentTaskId: m.parent_task_id ?? null,
      },
      ...(m.task_type === "local_agent"
        ? [
            {
              kind: "subagent_started" as const,
              uuid: m.uuid ?? "",
              taskId: m.task_id,
              runId: m.run_id ?? null,
              toolUseId: m.tool_use_id ?? null,
              background: m.is_backgrounded ?? false,
              description: m.description ?? "",
              subagentType: m.subagent_type ?? null,
              prompt: m.prompt ?? null,
            },
          ]
        : []),
    ];
  if (m.type === "system" && m.task_id && m.subtype === "task_notification") {
    const taskUsage = m.usage && "total_tokens" in m.usage ? m.usage : undefined;
    return [
      taskEdge(m.task_id, false),
      {
        kind: "subagent_ended",
        uuid: m.uuid ?? "",
        taskId: m.task_id,
        runId: m.run_id ?? null,
        status: m.status ?? "completed",
        summary: m.summary ?? "",
        usage: taskUsage
          ? {
              totalTokens: taskUsage.total_tokens,
              toolUses: taskUsage.tool_uses,
              durationMs: taskUsage.duration_ms,
            }
          : null,
      },
    ];
  }
  return [];
}
