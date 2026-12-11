import { claudeModelList } from "../../../../shared/provider";
import {
  query,
  forkSession,
  createSdkMcpServer,
  resolveSettings,
  tool,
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
import { systemClock } from "./system-clock";
import { mapSdkMessage } from "./sdk-message-mapping";
export interface QueryLike extends AsyncIterable<unknown> {
  interrupt(): Promise<unknown>;
  stopTask(id: string): Promise<void>;
  supportedCommands(): Promise<SlashCommand[]>;
  initializationResult?(): Promise<unknown>;
  supportedModels?(): Promise<ModelInfo[]>;
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(opts?: {
    skipBehaviors?: boolean;
  }): Promise<SDKControlGetUsageResponse>;
  close(): void;
}
export type SdkApi = {
  query(params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): QueryLike;
  forkSession(id: string, options?: { dir: string }): Promise<{ sessionId: string }>;
  resolveSettings?(options: {
    cwd: string;
  }): Promise<{ effective: { alwaysThinkingEnabled?: boolean } }>;
};
export type AgentWarning = (
  context: { conversationId: string; issueId: string | null },
  message: string,
  error: unknown,
) => void;
type RateLimitWindow = { utilization: number | null; resets_at: string | null } | null | undefined;
const commandsTimeoutMs = 30_000;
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
export class ClaudeAgentSdk implements AgentPort {
  private sdk: SdkApi;
  private spawnProcess: Options["spawnClaudeCodeProcess"];
  private clock: Clock;
  private warn: AgentWarning;
  constructor(
    sdk: SdkApi = { query, forkSession, resolveSettings },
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
  open(params: OpenParams): AgentSession {
    const input = new AsyncQueue<SDKUserMessage>();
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
          inputSchema: z.strictObject(appTool.input),
          handler,
        };
      }),
    });
    const harness = harnessOptions(params.harness);
    const run = this.sdk.query({
      prompt: input,
      options: {
        cwd: params.cwd,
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
        systemPrompt: { type: "preset", preset: "claude_code", append: params.appendSystemPrompt },
        settings: {
          cleanupPeriodDays: 36500,
          ...(harness ? { enabledPlugins: harness.enabledPlugins } : {}),
        },
        mcpServers: { sukuna: server },
        hooks: {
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
          return result.behavior === "allow" ? { behavior: "allow", updatedInput: value } : result;
        },
      },
    });
    const displayName = (model: string) => this.displayName(run, model, context);
    const thinking = () => this.thinking(params.cwd, context);
    return {
      output: {
        async *[Symbol.asyncIterator]() {
          for await (const raw of run) {
            yield* efforts.splice(0);
            for (const mapped of mapSdkMessage(raw, tasks)) {
              const output: AgentOutput =
                mapped.kind === "init"
                  ? {
                      ...mapped,
                      ...(await Promise.all([displayName(mapped.model), thinking()]).then(
                        ([modelDisplayName, enabled]) => ({ modelDisplayName, thinking: enabled }),
                      )),
                    }
                  : mapped;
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
      send: (message) =>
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
        } as SDKUserMessage),
      initialized: async () => {
        try {
          if (!run.initializationResult) throw new Error("初期化の結果を返す関数がありません。");
          await run.initializationResult();
          return ok(undefined);
        } catch (error) {
          return err({ message: errorMessage(error, "AI の実行を開けませんでした。") });
        }
      },
      interrupt: async () => {
        await run.interrupt();
        await Promise.all([...tasks].map((id) => run.stopTask(id)));
        tasks.clear();
      },
      stopBackgroundTasks: async () => {
        await Promise.all(activeTasks.map((id) => run.stopTask(id)));
      },
      commands: async () => toCommands(await run.supportedCommands()),
      usageWindows: async () => {
        try {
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
      close: () => {
        input.close();
        run.close();
      },
    };
  }
  async models() {
    return ok(claudeModelList);
  }
  async commands(params: { cwd: string; harness?: { path: string } }) {
    const input = new AsyncQueue<SDKUserMessage>();
    const harness = harnessOptions(params.harness);
    let run: QueryLike | undefined;
    let cancelTimer = () => {};
    try {
      run = this.sdk.query({
        prompt: input,
        options: {
          cwd: params.cwd,
          ...(harness
            ? { plugins: harness.plugins, settings: { enabledPlugins: harness.enabledPlugins } }
            : {}),
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
          spawnClaudeCodeProcess: this.spawnProcess,
        },
      });
      const timedOut = new Promise<never>((_resolve, reject) => {
        cancelTimer = this.clock.setTimeout(
          () => reject(new Error("30 秒たっても届きませんでした")),
          commandsTimeoutMs,
        );
      });
      const listed = await Promise.race([run.supportedCommands(), timedOut]);
      return ok(toCommands(listed));
    } catch (error) {
      return err({
        message: error instanceof Error ? error.message : "スキルの一覧を取れませんでした。",
      });
    } finally {
      cancelTimer();
      input.close();
      run?.close();
    }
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
  async complete(params: CompleteParams) {
    let run: QueryLike | undefined;
    let text = "";
    let inputTokens = 0;
    let outputTokens = 0;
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
          if (output.kind === "turn_end") {
            if (output.subtype !== "success") {
              const failure = z.object({ errors: z.array(z.string()).optional() }).safeParse(raw);
              return err({
                message:
                  failure.success && failure.data.errors?.length
                    ? failure.data.errors.join("\n")
                    : "AI の要約に失敗しました。",
              });
            }
            inputTokens = output.usage.inputTokens;
            outputTokens = output.usage.outputTokens;
          }
        }
      return ok({ text, inputTokens, outputTokens });
    } catch (error) {
      return err({ message: error instanceof Error ? error.message : "AI の要約に失敗しました。" });
    } finally {
      params.signal?.removeEventListener("abort", abort);
      run?.close();
    }
  }
}
