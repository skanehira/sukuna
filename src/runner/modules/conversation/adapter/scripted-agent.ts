import { claudeModelList, type Provider } from "../../../../shared/provider";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { err, ok, type Result } from "neverthrow";
import {
  agentScriptSchema,
  type AgentScript,
  type subagentEndSchema,
} from "../../../../shared/agent-script";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type AgentScriptSteps = ReturnType<typeof agentScriptSchema.parse>["rules"][number]["steps"];
type SubagentSpec = Extract<AgentScriptSteps[number], { subagent: unknown }>["subagent"];
export type SubagentEnd = z.input<typeof subagentEndSchema>;
import { AsyncQueue } from "../../../../shared/async-queue";
import { runCommand, type CommandResult } from "../../../../shared/command";
import type {
  AgentError,
  AgentPort,
  AgentSession,
  Command,
  AgentOutput,
  OpenParams,
  CompleteParams,
  UsageWindowsAnswer,
} from "../domain/agent-port";

export type ShellCommand = (
  command: string,
  opts: { cwd: string; signal: AbortSignal },
) => Promise<CommandResult>;
const runShell: ShellCommand = (command, opts) => runCommand("/bin/sh", ["-c", command], opts);

export function turnEnd(subtype: string): Extract<AgentOutput, { kind: "turn_end" }> {
  return {
    kind: "turn_end",
    subtype,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    },
    costUsd: 0,
    durationMs: 0,
    apiDurationMs: 0,
    contextWindows: {},
    fast: false,
    permissionDenials: 0,
    terminalReason: null,
  };
}
const fakeSession = { model: "fake", modelDisplayName: null, thinking: null, fast: false };
export const noUsageWindows = (): Promise<Result<UsageWindowsAnswer, AgentError>> =>
  Promise.resolve(ok({ available: false, fiveHour: null, sevenDay: null }));
export function initOutput(sessionId: string): Extract<AgentOutput, { kind: "init" }> {
  return { kind: "init", sessionId, ...fakeSession, plugins: [], pluginErrors: [] };
}
function loadedPlugins(
  harness: OpenParams["harness"],
  load: "fail" | undefined,
): Pick<Extract<AgentOutput, { kind: "init" }>, "plugins" | "pluginErrors"> {
  if (!harness) return { plugins: [], pluginErrors: [] };
  if (load === "fail")
    return {
      plugins: [],
      pluginErrors: [{ path: harness.path, message: "読み込みに失敗しました" }],
    };
  const plugin = z
    .object({ name: z.string(), version: z.string().optional() })
    .parse(JSON.parse(readFileSync(join(harness.path, ".claude-plugin", "plugin.json"), "utf8")));
  return {
    plugins: [{ name: plugin.name, path: harness.path, version: plugin.version ?? null }],
    pluginErrors: [],
  };
}
export class ScriptedAgent implements AgentPort {
  readonly opened: OpenParams[] = [];
  readonly receivedAnswers: { requestId: string; answers: Record<string, string> }[] = [];
  readonly refusedQuestions: { requestId: string; message: string }[] = [];
  readonly permissionDecisions: {
    requestId: string;
    decision: import("../domain/agent-port").PermissionDecision;
  }[] = [];
  readonly sent: { sessionId: string; text: string; additionalContext?: string }[] = [];
  readonly stoppedTasks: string[] = [];
  private finishers = new Set<(taskId: string) => boolean>();
  private progressors = new Set<(taskId: string) => boolean>();
  private subagentFinishers = new Set<
    (task: string, end: z.output<typeof subagentEndSchema>) => boolean
  >();
  private subagents = new Map<string, { launchId: string; runs: number }>();
  private script: ReturnType<typeof agentScriptSchema.parse>;
  private uuid: () => string;
  private shell: ShellCommand;
  constructor(
    script: AgentScript,
    uuid: () => string = randomUUID,
    shell: ShellCommand = runShell,
  ) {
    this.uuid = uuid;
    this.shell = shell;
    this.script = agentScriptSchema.parse(script);
  }
  fork(_sessionId: string, _opts: { dir: string }) {
    return Promise.resolve(ok({ sessionId: this.uuid() }));
  }
  progressBackground(taskId: string): void {
    for (const progress of this.progressors) if (progress(taskId)) return;
    throw new Error(`バックグラウンドのタスク ${taskId} がありません。`);
  }
  finishBackground(taskId: string): void {
    for (const finish of this.finishers) if (finish(taskId)) return;
    throw new Error(`バックグラウンドのタスク ${taskId} がありません。`);
  }
  finishSubagent(task: string, end: SubagentEnd): void {
    const parsed = { summary: "", notify: true, ...end };
    for (const finish of this.subagentFinishers) if (finish(task, parsed)) return;
    throw new Error(`動作中のサブエージェント ${task} がありません。`);
  }
  complete(params: CompleteParams) {
    const completion = this.script.completions.find(
      (c) => c.purpose === params.purpose && new RegExp(c.match).test(params.prompt),
    );
    return Promise.resolve(ok({ text: completion?.text ?? "", inputTokens: 0, outputTokens: 0 }));
  }
  private usageWindows(): Result<UsageWindowsAnswer, AgentError> {
    const answer = this.script.usage_windows;
    if (answer === "fail") return err({ message: "利用量の問い合わせに失敗しました。" });
    return ok(answer ?? { available: false, fiveHour: null, sevenDay: null });
  }
  async models(provider: Provider) {
    return ok(provider === "claude" ? claudeModelList : this.script.models);
  }
  commands(_params: { cwd: string }): Promise<Result<Command[], AgentError>> {
    return Promise.resolve(ok(this.script.commands));
  }
  open(params: OpenParams): AgentSession {
    this.opened.push(params);
    const output = new AsyncQueue<AgentOutput>();
    const codex = params.provider === "codex";
    const session = this.script.sessions?.[params.provider] ?? this.script.session ?? fakeSession;
    const pushInit = () =>
      output.push({
        kind: "init",
        sessionId: params.sessionId,
        ...session,
        ...loadedPlugins(params.harness, this.script.plugin_load),
      });
    pushInit();
    let turnsStarted = 0;
    const rebuildRefused =
      params.resumeAt !== undefined && this.script.resume_drops_turn === "refuse";
    if (params.resumeAt && !rebuildRefused) output.push(turnEnd("success"));
    let cancelled = false;
    let release: (() => void) | null = null;
    let running = Promise.resolve();
    let playing = false;
    let turnOpen = false;
    let playingSteps: AgentScriptSteps = [];
    const afterTurn: AgentScriptSteps[] = [];
    let turnAbort = new AbortController();
    type Steps = AgentScriptSteps;
    type Task = {
      ambient: boolean;
      after: Steps | undefined;
      taskType: string;
      parentTaskId: string | null;
    };
    const tasks = new Map<string, Task>();
    const edge = (
      taskId: string,
      running: boolean,
    ): Extract<AgentOutput, { kind: "background_task" }> => ({
      kind: "background_task",
      taskId,
      running,
      toolUseId: null,
      parentTaskId: null,
    });
    const emitTasks = () =>
      output.push({
        kind: "background_tasks",
        tasks: [...tasks].map(([taskId, task]) => ({
          taskId,
          taskType: task.taskType,
          subagentType: null,
          parentTaskId: task.parentTaskId,
          description: "",
          ambient: task.ambient,
        })),
      });
    const addTask = (taskId: string, task: Task, toolUseId: string | null) => {
      tasks.set(taskId, task);
      output.push({ ...edge(taskId, true), toolUseId, parentTaskId: task.parentTaskId });
      emitTasks();
    };
    const stopTasks = () => {
      if (!tasks.size) return;
      for (const taskId of tasks.keys()) {
        output.push(edge(taskId, false));
        this.stoppedTasks.push(taskId);
      }
      tasks.clear();
      emitTasks();
    };
    const emitText = (text: string) => {
      output.push({ kind: "text_delta", text, parentToolUseId: null });
      output.push({ kind: "assistant_text", uuid: this.uuid(), text, parentToolUseId: null });
    };
    const pendingSubagents = new Map<string, (end: z.output<typeof subagentEndSchema>) => void>();
    const subagentFinisher = (task: string, end: z.output<typeof subagentEndSchema>) => {
      const finish = pendingSubagents.get(task);
      if (!finish) return false;
      pendingSubagents.delete(task);
      finish(end);
      return true;
    };
    this.subagentFinishers.add(subagentFinisher);
    const launchResult = (id: string, isError: boolean, content: string, parent: string | null) =>
      output.push({
        kind: "tool_result",
        uuid: this.uuid(),
        toolUseId: id,
        isError,
        content,
        images: [],
        omittedImages: 0,
        diff: null,
        parentToolUseId: parent,
      });
    const playSubagent = async (
      spec: SubagentSpec,
      parent: string | null,
      parentTask: string | null,
    ): Promise<void> => {
      const id = this.uuid();
      const known = this.subagents.get(spec.task);
      const launchId = spec.via === "SendMessage" && known ? known.launchId : id;
      const run = (known?.runs ?? 0) + 1;
      this.subagents.set(spec.task, { launchId, runs: run });
      output.push({
        kind: "tool_use",
        uuid: this.uuid(),
        toolUseId: id,
        name: spec.via,
        input:
          spec.via === "Agent"
            ? { description: spec.description, prompt: spec.prompt ?? "" }
            : { to: spec.task, message: spec.prompt ?? "" },
        parentToolUseId: parent,
      });
      if (spec.background)
        addTask(
          spec.task,
          { ambient: false, after: undefined, taskType: "local_agent", parentTaskId: parentTask },
          id,
        );
      const runId = `${spec.task}-${run}`;
      output.push({
        kind: "subagent_started",
        uuid: this.uuid(),
        taskId: spec.task,
        runId,
        toolUseId: id,
        background: spec.background,
        description: spec.description,
        subagentType: null,
        prompt: spec.prompt,
      });
      for (const step of spec.steps) {
        if (cancelled) break;
        if ("subagent" in step) await playSubagent(step.subagent, launchId, spec.task);
        else if ("background" in step)
          addTask(
            step.background,
            {
              ambient: step.ambient,
              after: undefined,
              taskType: step.type,
              parentTaskId: spec.task,
            },
            null,
          );
        else if ("text" in step)
          output.push({
            kind: "assistant_text",
            uuid: this.uuid(),
            text: step.text,
            parentToolUseId: launchId,
          });
        else {
          const toolId = this.uuid();
          output.push({
            kind: "tool_use",
            uuid: this.uuid(),
            toolUseId: toolId,
            name: step.tool,
            input: step.input,
            parentToolUseId: launchId,
          });
          output.push({
            kind: "tool_result",
            uuid: this.uuid(),
            toolUseId: toolId,
            isError: false,
            content: step.result,
            images: [],
            omittedImages: 0,
            diff: step.diff ?? null,
            parentToolUseId: launchId,
          });
        }
      }
      const finish = (end: z.output<typeof subagentEndSchema>) => {
        if (end.notify)
          output.push({
            kind: "subagent_ended",
            uuid: this.uuid(),
            taskId: spec.task,
            runId,
            status: end.status,
            summary: end.summary,
            usage: null,
          });
        launchResult(id, end.status !== "completed", end.summary, parent);
        if (spec.background && tasks.delete(spec.task)) {
          output.push(edge(spec.task, false));
          emitTasks();
        }
      };
      if (spec.end) finish(spec.end);
      else if (spec.background) pendingSubagents.set(spec.task, finish);
      else if (!cancelled) {
        const signal = turnAbort.signal;
        await new Promise<void>((resolve) => {
          const stop = () => {
            pendingSubagents.delete(spec.task);
            launchResult(id, true, "サブエージェントを止めました", parent);
            resolve();
          };
          signal.addEventListener("abort", stop, { once: true });
          pendingSubagents.set(spec.task, (end) => {
            signal.removeEventListener("abort", stop);
            finish(end);
            resolve();
          });
        });
      }
    };
    const play = async (steps: Steps, after: Steps | undefined) => {
      let ended = false;
      for (const step of steps) {
        if (cancelled) break;
        if ("text" in step) {
          output.push({ kind: "message_start", parentToolUseId: null });
          output.push({ kind: "text_delta", text: step.text, parentToolUseId: null });
          output.push({
            kind: "message_usage",
            outputTokens: step.usage ?? Math.ceil(Array.from(step.text).length / 4),
            parentToolUseId: null,
          });
          output.push({
            kind: "assistant_text",
            uuid: this.uuid(),
            text: step.text,
            parentToolUseId: null,
          });
        }
        if ("stream" in step) {
          const { prefix, count, interval_ms: interval } = step.stream;
          for (let index = 1; index <= count; index++) {
            await wait(interval, undefined, { signal: turnAbort.signal });
            emitText(prefix + index);
          }
        }
        if ("tool" in step || "shell" in step) {
          const id = this.uuid();
          const name = "shell" in step ? "Bash" : step.tool;
          const input = "shell" in step ? { command: step.shell } : step.input;
          output.push({
            kind: "tool_use",
            uuid: this.uuid(),
            toolUseId: id,
            name,
            input,
            parentToolUseId: null,
          });
          let content = "";
          let isError = false;
          if ("shell" in step) {
            const result = await this.shell(step.shell, {
              cwd: params.cwd,
              signal: turnAbort.signal,
            });
            content = result.stdout + result.stderr;
            isError = result.exitCode !== 0;
          } else if (name.startsWith("mcp__sukuna__")) {
            const tool = params.appTools.find((t) => t.name === name.slice("mcp__sukuna__".length));
            if (!tool) {
              content = "ツールが登録されていません。";
              isError = true;
            } else {
              const result = await tool.handler(input, params.context);
              content = result.text;
              isError = result.isError;
            }
          } else content = step.result;
          output.push({
            kind: "tool_result",
            uuid: this.uuid(),
            toolUseId: id,
            isError,
            content,
            images:
              "images" in step
                ? step.images.map((image) => ({
                    mediaType: image.media_type,
                    data: Buffer.from(image.data, "base64"),
                  }))
                : [],
            omittedImages: 0,
            diff: "diff" in step ? (step.diff ?? null) : null,
            parentToolUseId: null,
          });
          if ("shell" in step && step.required && isError) {
            endTurnWithError();
            return;
          }
        }
        if ("ask" in step) {
          const requestId = this.uuid();
          try {
            this.receivedAnswers.push({
              requestId,
              answers: await params.onQuestion({ requestId, questions: step.ask }),
            });
          } catch (error) {
            this.refusedQuestions.push({
              requestId,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if ("permission" in step) {
          const requestId = this.uuid();
          this.permissionDecisions.push({
            requestId,
            decision: await params.onPermission({
              requestId,
              toolName: step.permission.tool_name,
              input: step.permission.input,
            }),
          });
        }
        if ("hold" in step && !cancelled)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        if ("rate_limit" in step)
          output.push({
            kind: "rate_limit",
            ...step.rate_limit,
            resetsAt: step.rate_limit.resetsAt ?? null,
            overageStatus: step.rate_limit.overageStatus ?? null,
            errorCode: step.rate_limit.errorCode ?? null,
            rateLimitType: step.rate_limit.rateLimitType ?? null,
            utilization: step.rate_limit.utilization ?? null,
            raw: { rate_limit_info: step.rate_limit },
          });
        if ("subagent" in step) await playSubagent(step.subagent, null, null);
        if ("background" in step)
          addTask(
            step.background,
            { ambient: step.ambient, after, taskType: step.type, parentTaskId: null },
            null,
          );
        if ("end" in step) {
          const values = step.values;
          if (values) {
            output.push({
              kind: "context_usage",
              model: session.model,
              tokens: values.contextTokens,
            });
            output.push({ kind: "effort", level: values.effort });
          }
          output.push({
            ...turnEnd(step.end),
            ...(values
              ? {
                  apiDurationMs: values.apiDurationMs,
                  costUsd: values.costUsd,
                  contextWindows: { [session.model]: values.contextWindow },
                }
              : {}),
            ...(codex ? { costUsd: null } : {}),
            terminalReason: step.terminal_reason ?? null,
          });
          turnOpen = false;
          ended = true;
          break;
        }
      }
      if (cancelled && !ended) endTurnWithError();
    };
    const endTurnWithError = () => {
      const end = turnEnd("error_during_execution");
      output.push(codex ? { ...end, costUsd: null } : end);
      turnOpen = false;
    };
    const startTurn = (steps: Steps, after: Steps | undefined, prompt?: string) => {
      if (turnsStarted++ > 0) pushInit();
      if (prompt !== undefined)
        output.push({
          kind: "prompt_started",
          uuid: prompt,
          ...(codex ? { turnId: this.uuid() } : {}),
        });
      cancelled = false;
      turnOpen = true;
      turnAbort = new AbortController();
      playing = true;
      playingSteps = [...steps];
      running = play(playingSteps, after)
        .catch(endTurnWithError)
        .finally(() => {
          playing = false;
          if (cancelled) afterTurn.length = 0;
          const next = afterTurn.shift();
          if (next) startTurn(next, undefined);
        });
    };
    const finisher = (taskId: string) => {
      const task = tasks.get(taskId);
      if (!task) return false;
      tasks.delete(taskId);
      output.push(edge(taskId, false));
      emitTasks();
      if (task.after && playing) afterTurn.push(task.after);
      else if (task.after) startTurn(task.after, undefined);
      return true;
    };
    this.finishers.add(finisher);
    const progressor = (taskId: string) => {
      if (!tasks.has(taskId)) return false;
      output.push({ kind: "task_activity", taskId, parentToolUseId: null });
      return true;
    };
    this.progressors.add(progressor);
    return {
      output,
      send: ({ text, uuid, additionalContext }) => {
        this.sent.push({
          sessionId: params.sessionId,
          text,
          ...(additionalContext && { additionalContext }),
        });
        const rule = this.script.rules.find(
          (r) =>
            (r.provider === undefined || r.provider === params.provider) &&
            new RegExp(r.match).test(text),
        );
        if (playing) {
          const inserted = (rule?.steps ?? this.script.fallback ?? []).filter(
            (step) => !("end" in step),
          );
          const end = playingSteps.findIndex((step) => "end" in step);
          playingSteps.splice(end < 0 ? playingSteps.length : end, 0, ...inserted);
          return;
        }
        startTurn(
          rule?.steps ?? this.script.fallback ?? [{ end: "success" }],
          rule?.after_background,
          uuid,
        );
      },
      backgroundTerminals: () => Promise.resolve(ok(false)),
      initialized: () =>
        Promise.resolve(
          rebuildRefused
            ? err({
                message: `Resume rejected by --resume-drops-turn: ${params.resumeAt!.dropsTurn}`,
              })
            : ok(undefined),
        ),
      interrupt: async () => {
        cancelled = true;
        turnAbort.abort();
        release?.();
        await running;
        if (turnOpen) endTurnWithError();
        stopTasks();
      },
      stopBackgroundTasks: () => {
        stopTasks();
        return Promise.resolve();
      },
      commands: () => Promise.resolve(this.script.commands),
      usageWindows: () => Promise.resolve(this.usageWindows()),
      close: () => {
        this.finishers.delete(finisher);
        this.progressors.delete(progressor);
        this.subagentFinishers.delete(subagentFinisher);
        cancelled = true;
        turnAbort.abort();
        release?.();
        output.close();
      },
    };
  }
}
