import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { ok, type Result } from "neverthrow";
import { agentScriptSchema, type AgentScript } from "../../../../shared/agent-script";

type AgentScriptSteps = ReturnType<typeof agentScriptSchema.parse>["rules"][number]["steps"];
import { AsyncQueue } from "../../../../shared/async-queue";
import { runCommand } from "../../../../shared/command";
import type {
  AgentError,
  AgentPort,
  AgentSession,
  Command,
  AgentOutput,
  OpenParams,
  CompleteParams,
} from "../domain/agent-port";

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
    permissionDenials: 0,
    terminalReason: null,
  };
}
export class ScriptedAgent implements AgentPort {
  readonly opened: OpenParams[] = [];
  readonly receivedAnswers: { requestId: string; answers: Record<string, string> }[] = [];
  readonly permissionDecisions: {
    requestId: string;
    decision: import("../domain/agent-port").PermissionDecision;
  }[] = [];
  readonly sent: { sessionId: string; text: string }[] = [];
  readonly stoppedTasks: string[] = [];
  private finishers = new Set<(taskId: string) => boolean>();
  private script: ReturnType<typeof agentScriptSchema.parse>;
  private uuid: () => string;
  constructor(script: AgentScript, uuid: () => string = randomUUID) {
    this.uuid = uuid;
    this.script = agentScriptSchema.parse(script);
  }
  fork(_sessionId: string, _opts: { dir: string }) {
    return Promise.resolve(ok({ sessionId: this.uuid() }));
  }
  finishBackground(taskId: string): void {
    for (const finish of this.finishers) if (finish(taskId)) return;
    throw new Error(`バックグラウンドのタスク ${taskId} がありません。`);
  }
  complete(params: CompleteParams) {
    const completion = this.script.completions.find(
      (c) => c.purpose === params.purpose && new RegExp(c.match).test(params.prompt),
    );
    return Promise.resolve(ok({ text: completion?.text ?? "", inputTokens: 0, outputTokens: 0 }));
  }
  commands(_params: { cwd: string }): Promise<Result<Command[], AgentError>> {
    return Promise.resolve(ok(this.script.commands));
  }
  open(params: OpenParams): AgentSession {
    this.opened.push(params);
    const output = new AsyncQueue<AgentOutput>();
    output.push({ kind: "init", sessionId: params.sessionId });
    let cancelled = false;
    let release: (() => void) | null = null;
    let running = Promise.resolve();
    let playing = false;
    const afterTurn: AgentScriptSteps[] = [];
    let turnAbort = new AbortController();
    type Steps = AgentScriptSteps;
    const tasks = new Map<string, { ambient: boolean; after: Steps | undefined }>();
    const emitTasks = () =>
      output.push({
        kind: "background_tasks",
        tasks: [...tasks].map(([taskId, { ambient }]) => ({ taskId, ambient })),
      });
    const stopTasks = () => {
      if (!tasks.size) return;
      for (const taskId of tasks.keys()) {
        output.push({ kind: "background_task", taskId, running: false });
        this.stoppedTasks.push(taskId);
      }
      tasks.clear();
      emitTasks();
    };
    const emitText = (text: string) => {
      output.push({ kind: "text_delta", text, parentToolUseId: null });
      output.push({ kind: "assistant_text", uuid: this.uuid(), text, parentToolUseId: null });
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
            const result = await runCommand("/bin/sh", ["-c", step.shell], {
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
        }
        if ("ask" in step) {
          const requestId = this.uuid();
          this.receivedAnswers.push({
            requestId,
            answers: await params.onQuestion({ requestId, questions: step.ask }),
          });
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
            raw: { rate_limit_info: step.rate_limit },
          });
        if ("background" in step) {
          tasks.set(step.background, { ambient: step.ambient, after });
          output.push({ kind: "background_task", taskId: step.background, running: true });
          emitTasks();
        }
        if ("end" in step) {
          output.push({ ...turnEnd(step.end), terminalReason: step.terminal_reason ?? null });
          ended = true;
          break;
        }
      }
      if (cancelled && !ended) output.push(turnEnd("error_during_execution"));
    };
    const startTurn = (steps: Steps, after: Steps | undefined) => {
      cancelled = false;
      turnAbort = new AbortController();
      playing = true;
      running = play(steps, after)
        .catch(() => {
          output.push(turnEnd("error_during_execution"));
        })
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
      output.push({ kind: "background_task", taskId, running: false });
      emitTasks();
      if (task.after && playing) afterTurn.push(task.after);
      else if (task.after) startTurn(task.after, undefined);
      return true;
    };
    this.finishers.add(finisher);
    return {
      output,
      send: ({ text }) => {
        this.sent.push({ sessionId: params.sessionId, text });
        const rule = this.script.rules.find((r) => new RegExp(r.match).test(text));
        startTurn(
          rule?.steps ?? this.script.fallback ?? [{ end: "success" }],
          rule?.after_background,
        );
      },
      interrupt: async () => {
        cancelled = true;
        turnAbort.abort();
        release?.();
        await running;
        stopTasks();
      },
      stopBackgroundTasks: () => {
        stopTasks();
        return Promise.resolve();
      },
      commands: () => Promise.resolve(this.script.commands),
      close: () => {
        this.finishers.delete(finisher);
        cancelled = true;
        turnAbort.abort();
        release?.();
        output.close();
      },
    };
  }
}
