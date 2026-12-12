import { objectOf } from "../../../../shared/activity/stage";
import { importMcpName, timelineMcpName } from "./timeline-mcp";
import { isTimelineTool } from "./timeline-tools";
import type { UsageWindow, UsageWindows } from "../../../../shared/status-line";
import type {
  AgentOutput,
  BackgroundTaskEntry,
  DiffOutput,
  TokenUsage,
  UsageWindowsAnswer,
} from "../domain/agent-port";
import type {
  CodexFileChange,
  CodexItem,
  CodexNotification,
  CodexRateLimits,
  CodexTokens,
} from "./codex-protocol";

export const codexToolPrefix = "sukuna__";
export const appToolPrefix = "mcp__sukuna__";
export const codexLoginError = "認証に失敗しました。この Mac の Codex にログインし直してください";
const creditsErrors = new Set([
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
]);
const creditLimits = new Set([
  "workspace_owner_credits_depleted",
  "workspace_member_credits_depleted",
]);

function codexErrorDetail(error: NonNullable<Turn["error"]>): string {
  const { message, additionalDetails, codexErrorInfo } = error;
  const [variant, fields] = Object.entries(objectOf(codexErrorInfo))[0] ?? [];
  const code = typeof codexErrorInfo === "string" ? codexErrorInfo : variant;
  const { httpStatusCode } = objectOf(fields);
  const classification =
    typeof httpStatusCode === "number" ? `${code} (HTTP ${httpStatusCode})` : code;
  return [...new Set([message, additionalDetails, classification].filter(Boolean))].join("\n");
}

function hunks(diff: string): DiffOutput["hunks"] {
  const result: DiffOutput["hunks"] = [];
  let current: DiffOutput["hunks"][number] | undefined;
  for (const line of diff.replace(/\n$/, "").split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      current = {
        old_start: Number(header[1]),
        old_lines: Number(header[2] ?? 1),
        new_start: Number(header[3]),
        new_lines: Number(header[4] ?? 1),
        lines: [],
      };
      result.push(current);
    } else if (/^[ +\\-]/.test(line)) {
      current?.lines.push(line);
    }
  }
  return result;
}

type ToolUse = Extract<AgentOutput, { kind: "tool_use" }>;
type ToolResult = Extract<AgentOutput, { kind: "tool_result" }>;
function used(toolUseId: string, name: string, input: unknown): ToolUse {
  return {
    kind: "tool_use",
    uuid: `${toolUseId}:tool`,
    toolUseId,
    name,
    input,
    parentToolUseId: null,
  };
}
function result(
  toolUseId: string,
  content: string,
  isError = false,
  diff: DiffOutput | null = null,
  images: ToolResult["images"] = [],
): ToolResult {
  return {
    kind: "tool_result",
    uuid: `${toolUseId}:result`,
    toolUseId,
    content,
    isError,
    diff,
    images,
    omittedImages: 0,
    parentToolUseId: null,
  };
}

function fileTool(
  id: string,
  change: CodexFileChange,
  started: boolean,
  failed: boolean,
): AgentOutput {
  const file_path = change.path;
  switch (change.kind.type) {
    case "add":
      return started
        ? used(id, "Write", { file_path, content: change.diff })
        : result(
            id,
            "",
            failed,
            failed ? null : { path: file_path, change: "create", hunks: [], content: change.diff },
          );
    case "update":
      return started
        ? used(id, "Edit", {
            file_path,
            ...(change.kind.move_path ? { new_path: change.kind.move_path } : {}),
          })
        : result(
            id,
            "",
            failed,
            failed ? null : { path: file_path, change: "update", hunks: hunks(change.diff) },
          );
    case "delete":
      return started ? used(id, "Delete", { file_path }) : result(id, "", failed);
  }
}

function toolContent(items: unknown[]): { text: string; images: ToolResult["images"] } {
  const texts: string[] = [];
  const images: ToolResult["images"] = [];
  for (const item of items) {
    if (!(item && typeof item === "object" && "type" in item)) continue;
    if (
      (item.type === "text" || item.type === "inputText") &&
      "text" in item &&
      typeof item.text === "string"
    )
      texts.push(item.text);
    if (
      item.type === "image" &&
      "mimeType" in item &&
      "data" in item &&
      typeof item.mimeType === "string" &&
      typeof item.data === "string"
    )
      images.push({ mediaType: item.mimeType, data: Buffer.from(item.data, "base64") });
    if (item.type === "inputImage" && "imageUrl" in item && typeof item.imageUrl === "string") {
      const url = /^data:([^;]+);base64,(.+)$/.exec(item.imageUrl);
      if (url) images.push({ mediaType: url[1], data: Buffer.from(url[2], "base64") });
    }
  }
  return { text: texts.join("\n"), images };
}

function mapItem(
  item: CodexItem,
  started: boolean,
  importTool: (name: string) => boolean,
): AgentOutput[] {
  switch (item.type) {
    case "agentMessage":
      return started
        ? []
        : [
            {
              kind: "assistant_text",
              uuid: `${item.id}:text`,
              text: item.text,
              parentToolUseId: null,
            },
          ];
    case "commandExecution":
      return [
        started
          ? used(item.id, "Bash", { command: item.command })
          : result(
              item.id,
              item.aggregatedOutput ?? "",
              (item.exitCode ?? 0) !== 0 || item.status === "failed" || item.status === "declined",
            ),
      ];
    case "fileChange":
      return item.changes.map((change, index) =>
        fileTool(`${item.id}:${index}`, change, started, item.status !== "completed"),
      );
    case "webSearch":
      return [started ? used(item.id, "WebSearch", { query: item.query }) : result(item.id, "")];
    case "dynamicToolCall": {
      const name = item.tool.startsWith(codexToolPrefix)
        ? `${appToolPrefix}${item.tool.slice(codexToolPrefix.length)}`
        : item.tool;
      if (started) return [used(item.id, name, item.arguments)];
      const { text, images } = toolContent(item.contentItems ?? []);
      return [
        result(item.id, text, item.success === false || item.status === "failed", null, images),
      ];
    }
    case "mcpToolCall": {
      const appMcp =
        (item.server === timelineMcpName && isTimelineTool(item.tool)) ||
        (item.server === importMcpName && importTool(item.tool));
      const name = appMcp ? `${appToolPrefix}${item.tool}` : `mcp__${item.server}__${item.tool}`;
      if (started) return [used(item.id, name, item.arguments)];
      const accepted = item.result?.structuredContent;
      const failed =
        item.status === "failed" ||
        item.error != null ||
        (appMcp && (item.status !== "completed" || objectOf(accepted).sukunaAccepted !== true));
      const { text, images } = toolContent(item.result?.content ?? []);
      return [
        result(
          item.id,
          item.error?.message ?? (text || JSON.stringify(item.result?.structuredContent) || ""),
          failed,
          null,
          images,
        ),
      ];
    }
    default:
      return [];
  }
}

const knownWindows = (limits: CodexRateLimits) =>
  [limits?.primary, limits?.secondary].flatMap((window) =>
    window && (window.windowDurationMins === 300 || window.windowDurationMins === 10080)
      ? [window]
      : [],
  );

export function codexUsageWindows(limits: CodexRateLimits): UsageWindowsAnswer {
  const windows = knownWindows(limits);
  const lookup = (minutes: number) => {
    const window = windows.find((entry) => entry.windowDurationMins === minutes);
    return window
      ? {
          percent: window.usedPercent,
          resetsAt: window.resetsAt == null ? null : window.resetsAt * 1000,
        }
      : null;
  };
  return { available: limits !== null, fiveHour: lookup(300), sevenDay: lookup(10080) };
}

type Rate = Extract<AgentOutput, { kind: "rate_limit" }>;
function rateLimit(
  limits: CodexRateLimits,
  raw: CodexRateLimits,
  failure?: "usage" | "credits",
): Rate {
  const windows = knownWindows(limits);
  const reached = limits?.rateLimitReachedType;
  const errorCode =
    failure === "credits" || creditLimits.has(reached ?? "") ? "credits_required" : null;
  const max = windows.reduce<(typeof windows)[number] | undefined>(
    (largest, window) => (!largest || window.usedPercent > largest.usedPercent ? window : largest),
    undefined,
  );
  const resets = windows.flatMap((window) =>
    window.usedPercent >= 100 && window.resetsAt != null ? [window.resetsAt] : [],
  );
  return {
    kind: "rate_limit",
    status:
      failure || reached
        ? "rejected"
        : (max?.usedPercent ?? 0) >= 75
          ? "allowed_warning"
          : "allowed",
    resetsAt:
      failure === "usage" ? (resets.length ? Math.min(...resets) : null) : (max?.resetsAt ?? null),
    errorCode,
    raw,
    rateLimitType: null,
    utilization: null,
    overageStatus: null,
  };
}

export class CodexAccountLimits {
  private limits: CodexRateLimits = null;
  private raw: CodexRateLimits = null;
  private observation = 0;

  constructor(previous: UsageWindows | null) {
    if (!previous) return;
    const restore = (window: UsageWindow | null, minutes: number) =>
      window && {
        usedPercent: window.percent,
        windowDurationMins: minutes,
        resetsAt: window.resetsAt === null ? null : window.resetsAt / 1000,
      };
    this.limits = {
      primary: restore(previous.fiveHour, 300),
      secondary: restore(previous.sevenDay, 10080),
    };
  }

  read(limits: CodexRateLimits): UsageWindowsAnswer {
    if (limits === null) return codexUsageWindows(limits);
    this.limits = limits;
    this.raw = limits;
    return { ...codexUsageWindows(limits), observation: ++this.observation };
  }

  update(limits: NonNullable<CodexRateLimits>) {
    const previous = knownWindows(this.limits);
    const incoming = knownWindows(limits);
    const merge = (minutes: number) => {
      const old = previous.find((window) => window.windowDurationMins === minutes);
      const update = incoming.find((window) => window.windowDurationMins === minutes);
      return update ? { ...update, resetsAt: update.resetsAt ?? old?.resetsAt } : old;
    };
    this.limits = {
      primary: merge(300),
      secondary: merge(10080),
      rateLimitReachedType:
        limits.rateLimitReachedType === undefined
          ? this.limits?.rateLimitReachedType
          : limits.rateLimitReachedType,
    };
    this.raw = limits;
    const { fiveHour, sevenDay } = codexUsageWindows(this.limits);
    return {
      windows: {
        kind: "usage_windows" as const,
        fiveHour,
        sevenDay,
        observation: ++this.observation,
      },
      rate: this.rate(),
    };
  }

  isCurrent(observation: number) {
    return observation === this.observation;
  }

  rate(failure?: "usage" | "credits") {
    return rateLimit(this.limits, this.raw, failure);
  }
}

const zeroTokens: CodexTokens = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
};
const difference = (total: CodexTokens, base: CodexTokens): CodexTokens => ({
  inputTokens: total.inputTokens - base.inputTokens,
  cachedInputTokens: total.cachedInputTokens - base.cachedInputTokens,
  cacheWriteInputTokens: total.cacheWriteInputTokens - base.cacheWriteInputTokens,
  outputTokens: total.outputTokens - base.outputTokens,
});
export const codexTokenUsage = (tokens: CodexTokens): TokenUsage => ({
  inputTokens: Math.max(0, tokens.inputTokens - tokens.cachedInputTokens),
  outputTokens: Math.max(0, tokens.outputTokens),
  cacheCreationInputTokens: Math.max(0, tokens.cacheWriteInputTokens),
  cacheReadInputTokens: Math.max(0, tokens.cachedInputTokens),
});

type Turn = Extract<CodexNotification, { method: "turn/completed" }>["params"]["turn"];

export function codexLimitFailure(reason: unknown) {
  if (reason === "usageLimitExceeded") return "usage";
  if (typeof reason === "string" && creditsErrors.has(reason)) return "credits";
}
type SubagentStatus = Extract<AgentOutput, { kind: "subagent_ended" }>["status"];
const lastStatus = (status: string | undefined): SubagentStatus | undefined => {
  switch (status) {
    case "completed":
    case "shutdown":
      return "completed";
    case "interrupted":
      return "stopped";
    case "errored":
    case "failed":
    case "notFound":
      return "failed";
    default:
      return undefined;
  }
};

export class CodexOutput {
  private total?: CodexTokens;
  private baseline?: CodexTokens;
  private turnTokens?: CodexTokens;
  private contextWindow: number | null = null;

  private tasks = new Map<string, BackgroundTaskEntry>();
  private finishedTasks = new Set<string>();
  private denials = 0;

  private model: string;
  private duration: number;
  private limits: CodexAccountLimits;

  private readonly importTool: (name: string) => boolean;
  constructor(
    model: string,
    duration: number,
    limits: CodexAccountLimits,
    importTool: (name: string) => boolean = () => false,
  ) {
    this.importTool = importTool;
    this.model = model;
    this.duration = duration;
    this.limits = limits;
  }

  recordDenial(): void {
    this.denials++;
  }

  private background(): AgentOutput {
    return { kind: "background_tasks", tasks: [...this.tasks.values()] };
  }

  private finishTasks(ids: string[], itemId: string, status: SubagentStatus): AgentOutput[] {
    const ended: AgentOutput[] = [];
    for (const taskId of ids) {
      if (!this.tasks.delete(taskId)) continue;
      this.finishedTasks.add(taskId);
      ended.push({
        kind: "subagent_ended",
        uuid: `${itemId}:${taskId}:ended`,
        taskId,
        runId: null,
        status,
        summary: "",
        usage: null,
      });
    }
    return ended.length ? [...ended, this.background()] : [];
  }

  private collaboration(
    item: Extract<CodexItem, { type: "collabAgentToolCall" }>,
    started: boolean,
  ): AgentOutput[] {
    if (item.tool === "spawnAgent") {
      if (started) return [used(item.id, "Agent", { prompt: item.prompt })];
      const output: AgentOutput[] = [
        result(item.id, item.receiverThreadIds.join("\n"), item.status === "failed"),
      ];
      if (item.status === "failed") return output;
      const description = (item.prompt ?? "").split("\n", 1)[0].slice(0, 40);
      for (const taskId of item.receiverThreadIds) {
        if (this.tasks.has(taskId) || this.finishedTasks.has(taskId)) continue;
        this.tasks.set(taskId, {
          taskId,
          taskType: "local_agent",
          subagentType: null,
          parentTaskId: null,
          description,
          ambient: false,
        });
        output.push({
          kind: "subagent_started",
          uuid: `${item.id}:${taskId}:started`,
          taskId,
          runId: null,
          toolUseId: item.id,
          background: true,
          description,
          subagentType: null,
          prompt: item.prompt ?? null,
        });
      }
      output.push(this.background());
      return output;
    }
    if (started || item.status !== "completed") return [];
    if (item.tool === "closeAgent")
      return this.finishTasks(item.receiverThreadIds, item.id, "completed");
    if (item.tool === "wait") {
      const finished = item.receiverThreadIds.filter(
        (taskId) => lastStatus(item.agentsStates?.[taskId]?.status) !== undefined,
      );
      return this.finishTasks(finished, item.id, "completed");
    }
    return [];
  }

  finish(turn: Turn): AgentOutput[] {
    const reason = turn.error?.codexErrorInfo;
    const failure = codexLimitFailure(reason);
    const apiError =
      turn.status === "failed" && !failure && reason !== "unauthorized" ? turn.error : null;
    const durationMs = turn.durationMs ?? 0;
    this.duration += durationMs;
    const usage = this.turnTokens
      ? difference(this.turnTokens, this.baseline ?? zeroTokens)
      : zeroTokens;
    const end: AgentOutput = {
      kind: "turn_end",
      subtype: turn.status === "completed" ? "success" : "error_during_execution",
      usage: codexTokenUsage(usage),
      costUsd: null,
      durationMs,
      apiDurationMs: this.duration,
      contextWindows: this.contextWindow === null ? {} : { [this.model]: this.contextWindow },
      fast: false,
      permissionDenials: this.denials,
      terminalReason: apiError ? "api_error" : null,
      ...(apiError ? { errorDetail: codexErrorDetail(apiError) } : {}),
    };
    this.denials = 0;
    return failure ? [this.limits.rate(failure), end] : [end];
  }

  map(
    event: Exclude<CodexNotification, { method: "account/rateLimits/updated" }>,
    activeTurn: string | undefined,
  ): AgentOutput[] {
    switch (event.method) {
      case "turn/started":
        this.baseline = this.total;
        this.turnTokens = undefined;
        return [{ kind: "message_start", parentToolUseId: null }];
      case "item/agentMessage/delta":
        return [{ kind: "text_delta", text: event.params.delta, parentToolUseId: null }];
      case "item/started":
      case "item/completed": {
        const started = event.method === "item/started";
        const { item } = event.params;
        if (item.type === "collabAgentToolCall") return this.collaboration(item, started);
        if (item.type === "subAgentActivity") {
          const status = lastStatus(item.kind);
          return status ? this.finishTasks([item.agentThreadId], item.id, status) : [];
        }
        return mapItem(item, started, this.importTool);
      }
      case "thread/tokenUsage/updated": {
        const { tokenUsage, turnId } = event.params;
        this.total = tokenUsage.total;
        this.contextWindow = tokenUsage.modelContextWindow ?? null;
        if (activeTurn !== turnId) return [];
        this.baseline ??= difference(tokenUsage.total, tokenUsage.last);
        this.turnTokens = tokenUsage.total;
        return [{ kind: "context_usage", model: this.model, tokens: tokenUsage.last.inputTokens }];
      }
      case "error":
        if (event.params.willRetry || event.params.error.codexErrorInfo === "unauthorized")
          return [];
        return [
          {
            kind: "assistant_error",
            error: event.params.error.message,
            errorDetail: codexErrorDetail(event.params.error),
          },
        ];
      case "turn/completed":
        return this.finish(event.params.turn);
    }
  }
}
