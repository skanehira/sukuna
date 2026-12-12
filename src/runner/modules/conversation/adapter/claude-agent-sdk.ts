import { claudeModelList } from "../../../../shared/provider";
import {
  query,
  forkSession,
  getSessionInfo,
  getSessionMessages,
  listSessions,
  createSdkMcpServer,
  resolveSettings,
  tool,
  type HookCallback,
  type HookJSONOutput,
  type McpServerStatus,
  type McpSdkServerConfigWithInstance,
  type ModelInfo,
  type Options,
  type SDKControlGetUsageResponse,
  type SDKUserMessage,
  type SlashCommand,
} from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { err, ok } from "neverthrow";
import { AsyncQueue } from "../../../../shared/async-queue";
import type {
  AgentOutput,
  AgentPort,
  AgentSession,
  Command,
  OpenParams,
  CompleteParams,
  UsageWindowAnswer,
} from "../domain/agent-port";
import type { Clock } from "../domain/clock";
import { classifyStop, type RateLimit } from "../domain/stop-reason";
import { systemClock } from "./system-clock";
import { mapSdkMessage, sdkResultDetails } from "./sdk-message-mapping";
import type { CliMessage } from "../../../../shared/conversation/cli-session";
import {
  CliForkOutcomeUnknown,
  CliHistoryNotFound,
  type CliHistoryPort,
} from "../usecase/cli-history-port";
import { isTimelineTool } from "./timeline-tools";
import { historyInstructions } from "../domain/history-instructions";
import { historyToolSchema } from "./history-tools";

export interface QueryLike extends AsyncIterable<unknown> {
  interrupt(): Promise<unknown>;
  stopTask(id: string): Promise<void>;
  supportedCommands(): Promise<SlashCommand[]>;
  initializationResult?(): Promise<unknown>;
  mcpServerStatus?(): Promise<McpServerStatus[]>;
  supportedModels?(): Promise<ModelInfo[]>;
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(opts?: {
    skipBehaviors?: boolean;
  }): Promise<SDKControlGetUsageResponse>;
  close(): void;
}
export type SdkApi = {
  query(params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): QueryLike;
  forkSession(id: string, options?: { dir: string }): Promise<{ sessionId: string }>;
  getSessionInfo?: typeof getSessionInfo;
  getSessionMessages?: typeof getSessionMessages;
  listSessions?: typeof listSessions;
  resolveSettings?(options: { cwd: string; settingSources?: Options["settingSources"] }): Promise<{
    effective: { alwaysThinkingEnabled?: boolean; enabledPlugins?: Record<string, unknown> };
  }>;
};
export type AgentWarning = (
  context: { conversationId: string; issueId: string | null },
  message: string,
  error: unknown,
) => void;
type RateLimitWindow = { utilization: number | null; resets_at: string | null } | null | undefined;
const commandsTimeoutMs = 30_000;
const timelineStartupTimeoutMs = 10_000;
const builtInPlanTools = ["TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"];
const pluginPresent = (server: McpServerStatus) =>
  server.status !== "disabled" &&
  (server.name === "plugin:timeline:timeline" ||
    (server.name === "timeline" && server.source === "plugin"));

const usageTimeoutMs = 10_000;
const usageWindow = (window: RateLimitWindow): UsageWindowAnswer => {
  if (!window) return null;
  const resetsAt = window.resets_at === null ? NaN : Date.parse(window.resets_at);
  return { percent: window.utilization, resetsAt: Number.isNaN(resetsAt) ? null : resetsAt };
};
const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;
const harnessOptions = (harness: { path: string } | undefined) =>
  harness
    ? {
        plugins: [{ type: "local" as const, path: harness.path }],
        enabledPlugins: { "harness@harness": false },
      }
    : null;
const toCommands = (listed: SlashCommand[]): Command[] =>
  listed.map(({ name, description }) => ({ name, description }));
const questions = z.array(
  z.object({
    question: z.string(),
    header: z.string(),
    options: z.array(z.object({ label: z.string(), description: z.string() })),
    multiSelect: z.boolean().default(false),
  }),
);

function validateHistoryCalls({ instance }: McpSdkServerConfigWithInstance) {
  const connect = instance.connect.bind(instance);
  instance.connect = async (transport) => {
    await connect(transport);
    const receive = transport.onmessage!;
    transport.onmessage = (message, extra) => {
      if (!("method" in message) || message.method !== "tools/call" || !("id" in message))
        return receive(message, extra);
      const params = message.params;
      const schema = typeof params?.name === "string" && historyToolSchema(params.name);
      if (!schema) return receive(message, extra);
      const parsed = schema.safeParse(params.arguments === undefined ? {} : params.arguments);
      if (parsed.success)
        return receive({ ...message, params: { ...params, arguments: parsed.data } }, extra);
      const text = parsed.error.issues[0]!.message;
      const result = { isError: true, content: [{ type: "text", text }] };
      void transport
        .send({ jsonrpc: "2.0", id: message.id, result })
        .catch((error) => transport.onerror?.(error));
    };
  };
}

const cliPageSize = 100;
const historyMessage = z.object({ content: z.union([z.string(), z.array(z.unknown())]) });
const historyText = z.object({ type: z.literal("text"), text: z.string() });
const internalUserText =
  /^<(?:local-command-(?:stdout|stderr|caveat)|command-name|command-message|command-args|system-reminder|task-notification|teammate-message)(?:>|\s)/;

export class ClaudeAgentSdk implements AgentPort {
  private sdk: SdkApi;
  private spawnProcess: Options["spawnClaudeCodeProcess"];
  private clock: Clock;
  private warn: AgentWarning;
  constructor(
    sdk: SdkApi = {
      query,
      forkSession,
      resolveSettings,
      getSessionInfo,
      getSessionMessages,
      listSessions,
    },
    spawnProcess?: Options["spawnClaudeCodeProcess"],
    clock: Clock = systemClock,
    warn: AgentWarning = () => {},
  ) {
    this.sdk = sdk;
    this.spawnProcess = spawnProcess;
    this.clock = clock;
    this.warn = warn;
  }
  private async withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
    let cancel = () => {};
    const timedOut = new Promise<never>((_resolve, reject) => {
      cancel = this.clock.setTimeout(() => reject(new Error(message)), ms);
    });
    try {
      return await Promise.race([work, timedOut]);
    } finally {
      cancel();
    }
  }
  private async displayName(
    run: QueryLike,
    model: string,
    context: Parameters<AgentWarning>[0],
  ): Promise<string | null> {
    try {
      if (!run.supportedModels) throw new Error("モデルの一覧を返す関数がありません。");
      const row = (await run.supportedModels()).find(
        (value) => value.value !== "default" && (value.resolvedModel ?? value.value) === model,
      );
      return row?.displayName ?? model;
    } catch (error) {
      this.warn(context, "モデルの一覧を読めませんでした。", error);
      return null;
    }
  }
  private async thinking(
    cwd: string,
    context: Parameters<AgentWarning>[0],
  ): Promise<boolean | null> {
    try {
      if (!this.sdk.resolveSettings) throw new Error("設定を読む関数がありません。");
      const { effective } = await this.sdk.resolveSettings({ cwd });
      return effective.alwaysThinkingEnabled !== false;
    } catch (error) {
      this.warn(context, "Claude Code の設定を読めませんでした。", error);
      return null;
    }
  }
  private async timelineSettings(cwd: string): Promise<Record<string, false>> {
    if (!this.sdk.resolveSettings) throw new Error("Claude Code の設定を確認できません。");
    const { effective } = await this.sdk.resolveSettings({ cwd });
    return Object.fromEntries(
      ["timeline@claude-timeline", ...Object.keys(effective.enabledPlugins ?? {})]
        .filter((name) => /^timeline@.+/.test(name))
        .map((name) => [name, false as const]),
    );
  }
  private async verifyTimelineSettings(run: QueryLike) {
    if (!run.mcpServerStatus) throw new Error("Claude Code の MCP サーバーを確認できません。");
    if ((await run.mcpServerStatus()).some(pluginPresent))
      throw new Error("端末用のタイムラインプラグインが Claude Code の実行に残っています。");
  }
  supportsTimelineReminders() {
    return true;
  }
  open(params: OpenParams): AgentSession {
    const input = new AsyncQueue<SDKUserMessage>();
    const additionalContexts = new Map<string, string>();
    const tasks = new Set<string>();
    let activeTasks: string[] = [];
    const efforts: AgentOutput[] = [];
    const context = {
      conversationId: params.context.conversationId,
      issueId: params.context.issueId,
    };
    const server = createSdkMcpServer({
      name: "sukuna",
      tools: params.appTools.map((appTool) => {
        const handler = async (value: unknown) => {
          const result = await appTool.handler(value, params.context);
          return {
            content: [{ type: "text" as const, text: result.text }],
            isError: result.isError,
          };
        };
        return {
          ...tool(appTool.name, appTool.description, appTool.input, handler, {
            alwaysLoad: appTool.alwaysLoad,
          }),
          inputSchema: historyToolSchema(appTool.name) ?? z.strictObject(appTool.input),
          handler,
        };
      }),
    });
    validateHistoryCalls(server);
    const harness = harnessOptions(params.harness);
    let resumeHistory =
      params.resume && params.appTools.some(({ name }) => name === "history_read")
        ? historyInstructions
        : undefined;
    const timeline = params.appTools.some(({ name }) => isTimelineTool(name));
    const hook: HookCallback = async (event) => {
      if (
        event.agent_id !== undefined ||
        (event.hook_event_name !== "PostToolUse" && event.hook_event_name !== "PostToolUseFailure")
      )
        return {};
      const additionalContext = params.timeline?.toolFinished({
        name: event.tool_name,
        callId: event.tool_use_id,
        succeeded: event.hook_event_name === "PostToolUse",
      });
      return additionalContext === undefined
        ? {}
        : ({
            hookSpecificOutput: { hookEventName: event.hook_event_name, additionalContext },
          } satisfies HookJSONOutput);
    };
    const start = (disabled: Record<string, false> = {}) =>
      this.sdk.query({
        prompt: input,
        options: {
          cwd: params.cwd,
          ...(timeline ? { disallowedTools: builtInPlanTools } : {}),
          ...(harness ? { plugins: harness.plugins } : {}),
          ...(params.additionalDirectories
            ? { additionalDirectories: params.additionalDirectories }
            : {}),
          ...(params.resume ? { resume: params.sessionId } : { sessionId: params.sessionId }),
          ...(params.resumeAt
            ? {
                resumeSessionAt: params.resumeAt.sessionAt,
                resumeDropsTurn: params.resumeAt.dropsTurn,
              }
            : {}),
          ...(params.model === null ? {} : { model: params.model }),
          permissionMode: params.permissionMode,
          allowDangerouslySkipPermissions: params.permissionMode === "bypassPermissions",
          includePartialMessages: true,
          forwardSubagentText: true,
          systemPrompt: {
            type: "preset",
            preset: "claude_code",
            append: params.appendSystemPrompt,
          },
          settings: {
            cleanupPeriodDays: 36500,
            ...(harness || timeline
              ? { enabledPlugins: { ...harness?.enabledPlugins, ...disabled } }
              : {}),
          },
          mcpServers: { sukuna: server },
          hooks: {
            UserPromptSubmit: [
              {
                hooks: [
                  async (event) => {
                    if (
                      event.hook_event_name !== "UserPromptSubmit" ||
                      event.agent_id !== undefined ||
                      (event.source !== undefined &&
                        event.source !== "sdk" &&
                        event.source !== "user")
                    )
                      return {};
                    const prompt = event.prompt.trim();
                    const additionalContext = [additionalContexts.get(prompt), resumeHistory]
                      .filter(Boolean)
                      .join("\n\n");
                    resumeHistory = undefined;
                    additionalContexts.delete(prompt);
                    return additionalContext
                      ? {
                          hookSpecificOutput: {
                            hookEventName: "UserPromptSubmit",
                            additionalContext,
                          },
                        }
                      : {};
                  },
                ],
              },
            ],
            ...(timeline && params.timeline
              ? { PostToolUse: [{ hooks: [hook] }], PostToolUseFailure: [{ hooks: [hook] }] }
              : {}),
            Stop: [
              {
                hooks: [
                  (hookInput) => {
                    if (hookInput.agent_id === undefined)
                      efforts.push({ kind: "effort", level: hookInput.effort?.level ?? null });
                    return Promise.resolve({});
                  },
                ],
              },
            ],
          },
          allowedTools: params.appTools
            .filter((appTool) => appTool.autoAllow)
            .map((appTool) => `mcp__sukuna__${appTool.name}`),
          spawnClaudeCodeProcess: this.spawnProcess,
          canUseTool: async (name, value, options) => {
            const agent = options.agentID === undefined ? {} : { fromSubagent: true };
            if (name === "AskUserQuestion") {
              const raw = questions.parse(value.questions);
              try {
                const answers = await params.onQuestion({
                  requestId: options.requestId,
                  questions: raw.map((q) => ({
                    question: q.question,
                    header: q.header,
                    options: q.options,
                    multi_select: q.multiSelect,
                  })),
                  ...agent,
                });
                return { behavior: "allow", updatedInput: { ...value, answers } };
              } catch (error) {
                return {
                  behavior: "deny",
                  message: error instanceof Error ? error.message : "開発者が割り込んだ",
                };
              }
            }
            const result = await params.onPermission({
              requestId: options.requestId,
              toolName: name,
              input: value,
              ...(options.title === undefined ? {} : { title: options.title }),
              ...(options.decisionReason === undefined ? {} : { reason: options.decisionReason }),
              ...(options.blockedPath === undefined ? {} : { blockedPath: options.blockedPath }),
              ...agent,
            });
            return result.behavior === "allow"
              ? { behavior: "allow", updatedInput: value }
              : result;
          },
        },
      });
    let run: QueryLike | undefined = timeline ? undefined : start();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      input.close();
      run?.close();
    };
    const target = async () => {
      if (run) return run;
      const disabled = await this.timelineSettings(params.cwd);
      if (closed) throw new Error("Claude Code の実行は終了しました。");
      run = start(disabled);
      await this.verifyTimelineSettings(run);
      return run;
    };
    const ready = timeline
      ? this.withTimeout(
          target(),
          timelineStartupTimeoutMs,
          "Claude Code の設定の確認に 10 秒かかりました。",
        ).catch((error: unknown) => {
          close();
          throw error;
        })
      : Promise.resolve(run!);
    void ready.catch(() => {});
    const displayName = (query: QueryLike, model: string) =>
      this.displayName(query, model, context);
    const thinking = () => this.thinking(params.cwd, context);
    return {
      output: {
        async *[Symbol.asyncIterator]() {
          const query = await ready;
          for await (const raw of query) {
            yield* efforts.splice(0);
            for (const mapped of mapSdkMessage(raw, tasks)) {
              const output: AgentOutput =
                mapped.kind === "init"
                  ? {
                      ...mapped,
                      ...(await Promise.all([displayName(query, mapped.model), thinking()]).then(
                        ([modelDisplayName, enabled]) => ({ modelDisplayName, thinking: enabled }),
                      )),
                    }
                  : mapped;
              if (output.kind === "message_start" && output.parentToolUseId === null)
                params.timeline?.requestStarted();
              if (output.kind === "background_task") {
                if (output.running) tasks.add(output.taskId);
                else tasks.delete(output.taskId);
              }
              if (output.kind === "background_tasks")
                activeTasks = output.tasks
                  .filter((task) => !task.ambient)
                  .map((task) => task.taskId);
              yield output;
            }
          }
        },
      },
      send: (message) => {
        const send = () => {
          const prompt = message.text.trim();
          if (message.additionalContext) additionalContexts.set(prompt, message.additionalContext);
          else additionalContexts.delete(prompt);
          input.push({
            type: "user",
            message: {
              role: "user",
              content: [
                { type: "text", text: message.text },
                ...message.images.map((img) => ({
                  type: "image" as const,
                  source: {
                    type: "base64" as const,
                    media_type: img.mediaType as
                      | "image/png"
                      | "image/jpeg"
                      | "image/gif"
                      | "image/webp",
                    data: img.data.toString("base64"),
                  },
                })),
              ],
            },
            parent_tool_use_id: null,
            session_id: params.sessionId,
            origin: { kind: "human" },
            ...(message.uuid === undefined ? {} : { uuid: message.uuid }),
          } as SDKUserMessage);
        };
        if (timeline) void ready.then(send, () => {});
        else send();
      },
      initialized: async () => {
        try {
          const run = await ready;
          if (!run.initializationResult) throw new Error("初期化の結果を返す関数がありません。");
          await run.initializationResult();
          return ok(undefined);
        } catch (error) {
          return err({ message: errorMessage(error, "AI の実行を開けませんでした。") });
        }
      },
      interrupt: async () => {
        const run = await ready;
        await run.interrupt();
        await Promise.all([...tasks].map((id) => run.stopTask(id)));
        tasks.clear();
      },
      stopBackgroundTasks: async () => {
        const run = await ready;
        await Promise.all(activeTasks.map((id) => run.stopTask(id)));
      },
      commands: async () => toCommands(await (await ready).supportedCommands()),
      usageWindows: async () => {
        try {
          const run = await ready;
          if (!run.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET)
            throw new Error("利用量を問い合わせる関数がありません。");
          const answer = await this.withTimeout(
            run.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
            usageTimeoutMs,
            "10 秒たっても届きませんでした",
          );
          return ok({
            available: answer.rate_limits_available,
            fiveHour: usageWindow(answer.rate_limits?.five_hour),
            sevenDay: usageWindow(answer.rate_limits?.seven_day),
          });
        } catch (error) {
          return err({ message: errorMessage(error, "利用量を問い合わせられませんでした。") });
        }
      },
      close,
    };
  }
  async models() {
    return ok(claudeModelList);
  }
  async commands(params: { cwd: string; harness?: { path: string } }) {
    const input = new AsyncQueue<SDKUserMessage>();
    const harness = harnessOptions(params.harness);
    let run: QueryLike | undefined;
    let closed = false;
    try {
      const start = async () => {
        const disabled = this.sdk.resolveSettings
          ? await this.timelineSettings(params.cwd)
          : undefined;
        if (closed) throw new Error("Claude Code の実行は終了しました。");
        run = this.sdk.query({
          prompt: input,
          options: {
            cwd: params.cwd,
            ...(harness ? { plugins: harness.plugins } : {}),
            ...(disabled || harness
              ? { settings: { enabledPlugins: { ...harness?.enabledPlugins, ...disabled } } }
              : {}),
            permissionMode: "bypassPermissions",
            allowDangerouslySkipPermissions: true,
            spawnClaudeCodeProcess: this.spawnProcess,
          },
        });
        if (disabled) await this.verifyTimelineSettings(run);
        return run;
      };
      const query = this.sdk.resolveSettings
        ? await this.withTimeout(
            start(),
            timelineStartupTimeoutMs,
            "Claude Code の設定の確認に 10 秒かかりました。",
          )
        : await start();
      const listed = await this.withTimeout(
        query.supportedCommands(),
        commandsTimeoutMs,
        "30 秒たっても届きませんでした",
      );
      return ok(toCommands(listed));
    } catch (error) {
      return err({
        message: error instanceof Error ? error.message : "スキルの一覧を取れませんでした。",
      });
    } finally {
      closed = true;
      input.close();
      run?.close();
    }
  }
  readonly cliHistory: CliHistoryPort = {
    list: async (cursor) => {
      const offset = cursor === undefined ? 0 : Number(cursor);
      if (!Number.isSafeInteger(offset) || offset < 0 || !this.sdk.listSessions)
        throw new Error("Claude Code の履歴一覧を取得できませんでした。");
      const page = await this.sdk.listSessions({
        includeProgrammatic: false,
        limit: cliPageSize,
        offset,
      });
      return {
        sessions: page.flatMap(({ sessionId, summary, createdAt, lastModified, cwd, archived }) =>
          !archived && cwd
            ? [
                {
                  id: sessionId,
                  title: summary,
                  lastActivityAt: lastModified,
                  cwd,
                  ...(createdAt === undefined
                    ? {}
                    : { startedAt: { unixMilliseconds: createdAt } }),
                },
              ]
            : [],
        ),
        nextCursor: page.length === cliPageSize ? String(offset + cliPageSize) : null,
      };
    },
    messages: async (session) => {
      const location = await this.cliLocation(session.id, session.cwd);
      if (!this.sdk.getSessionMessages)
        throw new Error("Claude Code の履歴を取得できませんでした。");
      const entries = await this.sdk.getSessionMessages(session.id, location);
      if (!entries.length) await this.cliLocation(session.id, session.cwd);
      return entries.flatMap<CliMessage>((entry) => {
        const { type, message, parent_tool_use_id, parent_agent_id } = entry;
        if (
          type === "system" ||
          parent_tool_use_id ||
          parent_agent_id ||
          ("is_meta" in entry && entry.is_meta === true)
        )
          return [];
        const parsed = historyMessage.safeParse(message);
        if (!parsed.success) return [];
        const { content } = parsed.data;
        const text =
          typeof content === "string"
            ? content
            : content
                .flatMap((part) => {
                  const parsed = historyText.safeParse(part);
                  return parsed.success ? [parsed.data.text] : [];
                })
                .join("\n");
        return text.trim() && !(type === "user" && internalUserText.test(text.trimStart()))
          ? [{ role: type, text }]
          : [];
      });
    },
    fork: async (session, _cwd, recordFork) => {
      const location = await this.cliLocation(session.id, session.cwd);
      const { sessionId } = await this.sdk.forkSession(session.id, location).catch((error) => {
        const missing = location
          ? `Session ${session.id} not found in project directory for ${location.dir}`
          : `Session ${session.id} not found`;
        if (error instanceof Error && error.message === missing) throw new CliHistoryNotFound();
        throw new CliForkOutcomeUnknown(undefined, { cause: error });
      });
      recordFork(sessionId);
      return sessionId;
    },
  };

  private async cliLocation(id: string, cwd: string) {
    if (!this.sdk.getSessionInfo) throw new Error("Claude Code の履歴を取得できませんでした。");
    if (await this.sdk.getSessionInfo(id, { dir: cwd })) return { dir: cwd };
    if (await this.sdk.getSessionInfo(id)) return undefined;
    throw new CliHistoryNotFound();
  }

  async fork(sessionId: string, { dir }: { dir: string }) {
    try {
      return ok(await this.sdk.forkSession(sessionId, { dir }));
    } catch {
      return this.forkAnywhere(sessionId);
    }
  }
  private async forkAnywhere(sessionId: string) {
    try {
      return ok(await this.sdk.forkSession(sessionId));
    } catch (error) {
      return err({
        message: error instanceof Error ? error.message : "会話の分岐に失敗しました。",
      });
    }
  }
  async complete(params: CompleteParams): ReturnType<AgentPort["complete"]> {
    let run: QueryLike | undefined;
    let text = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let rate: RateLimit | null = null;
    let assistantError: string | null = null;
    const controller = new AbortController();
    const abort = () => controller.abort(params.signal?.reason);
    params.signal?.addEventListener("abort", abort, { once: true });
    try {
      params.signal?.throwIfAborted();
      run = this.sdk.query({
        prompt: params.prompt,
        options: {
          model: "haiku",
          systemPrompt: params.system,
          title: params.title,
          tools: [],
          settingSources: [],
          persistSession: false,
          maxTurns: 1,
          effort: "low",
          sessionId: randomUUID(),
          ...(params.signal ? { abortController: controller } : {}),
          spawnClaudeCodeProcess: this.spawnProcess,
        },
      });
      for await (const raw of run)
        for (const output of mapSdkMessage(raw)) {
          if (output.kind === "assistant_text") text = output.text;
          if (output.kind === "rate_limit") rate = output;
          if (output.kind === "assistant_error") assistantError = output.error;
          if (output.kind === "turn_end") {
            const { stopped } = classifyStop(output, rate, assistantError, null);
            const limited =
              stopped?.reason === "usage_limit" ||
              stopped?.reason === "credits_required" ||
              (rate === null && assistantError === "rate_limit");
            const { data: result } = sdkResultDetails.safeParse(raw);
            if (output.subtype !== "success" || result?.is_error || stopped || limited) {
              return err({
                message: result?.errors?.length
                  ? result.errors.join("\n")
                  : "AI の要約に失敗しました。",
                ...(params.signal?.aborted ? {} : { kind: limited ? "usage_limit" : "execution" }),
              });
            }
            inputTokens = output.usage.inputTokens;
            outputTokens = output.usage.outputTokens;
          }
        }
      return ok({ text, inputTokens, outputTokens });
    } catch (error) {
      return err({
        message: error instanceof Error ? error.message : "AI の要約に失敗しました。",
        ...(params.signal?.aborted ? {} : { kind: "connection" }),
      });
    } finally {
      params.signal?.removeEventListener("abort", abort);
      run?.close();
    }
  }
}
