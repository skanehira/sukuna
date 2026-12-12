import {
  importMcpName,
  isSessionMcpTool,
  timelineMcpName,
  timelineMcpTokenKey,
  type TimelineMcp,
} from "./timeline-mcp";
import { isAbsolute, relative, resolve } from "node:path";
import { err, ok } from "neverthrow";
import { z } from "zod";
import { AsyncQueue } from "../../../../shared/async-queue";
import type { UsageWindows } from "../../../../shared/status-line";
import type {
  AgentOutput,
  AgentPort,
  AgentSession,
  AppTool,
  CompleteError,
  CompleteParams,
  OpenParams,
  PermissionRequest,
} from "../domain/agent-port";
import type { Clock } from "../domain/clock";
import {
  CodexAccountLimits,
  codexLimitFailure,
  codexLoginError,
  CodexOutput,
  codexTokenUsage,
  codexToolPrefix,
} from "./codex-mapping";
import { codexProtocol, type CodexFileChange, type CodexNotification } from "./codex-protocol";
import {
  CodexRpcResponseError,
  codexDeadline,
  codexErrorMessage,
  deadlineError,
  type CodexConnection,
  type CodexRpcEvents,
  type SpawnCodex,
} from "./codex-rpc";
import type { CliMessage } from "../../../../shared/conversation/cli-session";
import {
  CliForkOutcomeUnknown,
  CliHistoryNotFound,
  type CliHistoryPort,
  type CliHistoryStart,
} from "../usecase/cli-history-port";
import { systemClock } from "./system-clock";

const unrestricted = z.unknown();
const codexUserText = z.array(z.object({ type: z.string(), text: z.string().optional() }));
const missingCodexThread = (error: unknown) =>
  error instanceof CodexRpcResponseError &&
  /(?:no (?:rollout|thread)|thread.*not found|unknown thread)/i.test(error.message);
const defaultTimeout = 30_000;
const modelTimeout = 8_000;
const stopTimeout = 5_000;
const permissionSettings = {
  bypassPermissions: { approvalPolicy: "never", sandbox: "danger-full-access" },
  acceptEdits: { approvalPolicy: "untrusted", sandbox: "workspace-write" },
  default: { approvalPolicy: "untrusted", sandbox: "read-only" },
  plan: { approvalPolicy: "untrusted", sandbox: "read-only" },
} as const;
const titleConfig = {
  project_doc_max_bytes: 0,
  "skills.include_instructions": false,
  include_permissions_instructions: false,
  include_apps_instructions: false,
  include_collaboration_mode_instructions: false,
  include_environment_context: false,
  ...Object.fromEntries(
    [
      "hooks",
      "shell_tool",
      "unified_exec",
      "apps",
      "plugins",
      "memories",
      "multi_agent",
      "image_generation",
      "goals",
      "computer_use",
      "browser_use",
    ].map((feature) => [`features.${feature}`, false]),
  ),
  web_search: "disabled",
  mcp_servers: {},
};

const appToolPattern = /mcp__sukuna__([a-zA-Z0-9_]+)/g;
const modelText = (text: string, useImportMcp = false) =>
  text.replace(appToolPattern, (_match, name: string) => {
    if (isSessionMcpTool(name)) return `mcp__${timelineMcpName}__${name}`;
    return useImportMcp ? `mcp__${importMcpName}__${name}` : `${codexToolPrefix}${name}`;
  });
const trust = (cwd: string) => ({ projects: { [cwd]: { trust_level: "trusted" } } });
const errorResult = (error: unknown) => err({ message: codexErrorMessage(error) });
const ignoredRequest: CodexRpcEvents["request"] = async () => {
  throw new Error("この実行ではアプリからの応答を使えません。");
};
const isWithin = (directory: string, path: string) => {
  const suffix = relative(resolve(directory), resolve(path));
  return (
    suffix !== ".." &&
    !suffix.startsWith("../") &&
    !suffix.startsWith("..\\") &&
    !isAbsolute(suffix)
  );
};

type HarnessIdentity = { name: string; version: string | null };
type CodexOptions = {
  spawn: SpawnCodex;
  stateDir: string;
  timelineMcp?: TimelineMcp;
  tools(): AppTool[];
  harnessIdentity(path: string): HarnessIdentity;
  canonicalPath?(path: string): string;
  warn(context: OpenParams["context"] | undefined, message: string, error: unknown): void;
  clock?: Clock;
  previousDuration?(conversationId: string): number;
  previousUsageWindows?(): UsageWindows | null;
};
type Send = Parameters<AgentSession["send"]>[0];
type SessionNotification = Exclude<CodexNotification, { method: "account/rateLimits/updated" }>;
type UsageUpdate = ReturnType<CodexAccountLimits["update"]>;
type PendingTurn = {
  events: SessionNotification[];
  uuid: Send["uuid"];
  known: Promise<void>;
  started: Promise<string | undefined>;
  resolveKnown(): void;
  resolveStarted(id?: string): void;
};

function pendingTurn(uuid: Send["uuid"]): PendingTurn {
  let resolveKnown!: () => void;
  let resolveStarted!: (id?: string) => void;
  const known = new Promise<void>((resolve) => {
    resolveKnown = resolve;
  });
  const started = new Promise<string | undefined>((resolve) => {
    resolveStarted = resolve;
  });
  return { events: [], uuid, known, started, resolveKnown, resolveStarted };
}

async function initialize(rpc: CodexConnection): Promise<void> {
  await rpc.request(
    "initialize",
    {
      clientInfo: { name: "sukuna", title: "Sukuna", version: "0.0.0" },
      capabilities: { experimentalApi: true },
    },
    unrestricted,
  );
  rpc.notify("initialized");
}
async function requireAccount(rpc: CodexConnection): Promise<void> {
  const account = await rpc.request("account/read", { refreshToken: false }, codexProtocol.account);
  if (account.requiresOpenaiAuth && account.account === null) throw new Error(codexLoginError);
}
async function* pages<T>(
  rpc: CodexConnection,
  method: string,
  params: object,
  schema: z.ZodType<{ data: T[]; nextCursor: string | null }>,
) {
  let cursor: string | null = null;
  do {
    const page: { data: T[]; nextCursor: string | null } = await rpc.request(
      method,
      { ...params, cursor },
      schema,
    );
    yield* page.data;
    cursor = page.nextCursor;
  } while (cursor !== null);
}
async function collect<T>(entries: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = [];
  for await (const entry of entries) collected.push(entry);
  return collected;
}
const readModels = (rpc: CodexConnection) =>
  collect(pages(rpc, "model/list", {}, codexProtocol.models));
const readSkills = (rpc: CodexConnection, cwd: string) =>
  rpc.request("skills/list", { cwds: [cwd] }, codexProtocol.skills);
const addSkills = (rpc: CodexConnection, path: string) =>
  rpc.request("skills/extraRoots/set", { extraRoots: [path] }, unrestricted);
const commandsFrom = (listed: Awaited<ReturnType<typeof readSkills>>) =>
  listed.data.flatMap(({ skills }) =>
    skills.filter(({ enabled }) => enabled).map(({ name, description }) => ({ name, description })),
  );
const toolResult = (text: string, success: boolean) => ({
  contentItems: [{ type: "inputText", text }],
  success,
});
const textInput = (text: string) => ({ type: "text", text, text_elements: [] });

function codexHistoryStart(id: string, createdAt: number | undefined): CliHistoryStart | undefined {
  if (createdAt === undefined) return undefined;
  const uuid = /^([\da-f]{8})-([\da-f]{4})-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.exec(id);
  if (!uuid) return { unixSeconds: createdAt };
  const milliseconds = Number.parseInt(`${uuid[1]}${uuid[2]}`, 16);
  return Math.floor(milliseconds / 1000) <= createdAt
    ? { unixMilliseconds: milliseconds }
    : { unixSeconds: createdAt };
}

export class CodexAppServer implements AgentPort {
  private readonly clock: Clock;
  private limits?: CodexAccountLimits;
  private readonly live = new Map<string, CodexConnection>();
  private readonly harnessFlags = new Map<string, Promise<string[]>>();

  private options: CodexOptions;

  constructor(options: CodexOptions) {
    this.options = options;
    this.clock = options.clock ?? systemClock;
  }

  private async short<T>(
    cwd: string,
    ms: number,
    operation: (rpc: CodexConnection) => Promise<T>,
    opts?: {
      flags?: string[];
      signal?: AbortSignal;
      events?: Pick<CodexRpcEvents, "notification" | "closed">;
      warn?: CodexRpcEvents["warn"];
      waitForClose?: boolean;
    },
  ): Promise<T> {
    const signal = opts?.signal;
    signal?.throwIfAborted();
    const rpc = this.options.spawn(cwd, opts?.flags ?? [], {
      notification: opts?.events?.notification ?? (() => {}),
      closed: opts?.events?.closed ?? (() => {}),
      request: ignoredRequest,
      warn: opts?.warn ?? ((message, error) => this.options.warn(undefined, message, error)),
    });
    let rejectAbort: (reason: unknown) => void = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const abort = () => {
      rejectAbort(signal?.reason);
      void rpc.close();
    };
    signal?.addEventListener("abort", abort, { once: true });
    const run = async () => {
      await initialize(rpc);
      return operation(rpc);
    };
    try {
      if (signal?.aborted) abort();
      return await codexDeadline(this.clock, ms, Promise.race([aborted, run()]));
    } finally {
      signal?.removeEventListener("abort", abort);
      if (opts?.waitForClose) await rpc.close();
      else void rpc.close();
    }
  }

  private disabledSkills(cwd: string, path: string, identity: HarnessIdentity): Promise<string[]> {
    const withinVersion = (skillPath: string) =>
      isWithin(
        this.options.canonicalPath?.(path) ?? path,
        this.options.canonicalPath?.(skillPath) ?? skillPath,
      );
    const remembered = this.harnessFlags.get(path);
    if (remembered) return remembered;
    const load = this.short(cwd, defaultTimeout, async (rpc) => {
      await addSkills(rpc, path);
      const { data } = await readSkills(rpc, cwd);
      const paths = new Set(
        data.flatMap(({ skills }) =>
          skills
            .filter(
              (skill) =>
                skill.enabled &&
                skill.name.startsWith(`${identity.name}:`) &&
                !withinVersion(skill.path),
            )
            .map((skill) => skill.path),
        ),
      );
      if (!paths.size) return [];
      for (const { skills } of data) {
        for (const skill of skills) if (!skill.enabled) paths.add(skill.path);
      }
      return [
        "-c",
        `skills.config=[${[...paths].map((skill) => `{path=${JSON.stringify(skill)},enabled=false}`).join(",")}]`,
      ];
    }).catch((error: unknown) => {
      this.harnessFlags.delete(path);
      throw error;
    });
    this.harnessFlags.set(path, load);
    return load;
  }

  open(params: OpenParams): AgentSession {
    this.limits ??= new CodexAccountLimits(this.options.previousUsageWindows?.() ?? null);
    return new CodexSession(
      params,
      this.options,
      this.clock,
      this.limits,
      (path, identity) => this.disabledSkills(params.cwd, path, identity),
      (id, rpc) => {
        if (rpc) this.live.set(id, rpc);
        else this.live.delete(id);
      },
    );
  }

  async models(): ReturnType<AgentPort["models"]> {
    try {
      const models = await this.short(this.options.stateDir, modelTimeout, readModels);
      return ok(models.map(({ id, displayName, isDefault }) => ({ id, displayName, isDefault })));
    } catch (error) {
      return errorResult(error);
    }
  }

  async commands(params: Parameters<AgentPort["commands"]>[0]): ReturnType<AgentPort["commands"]> {
    const { cwd, harness } = params;
    try {
      const load = async () => {
        const flags = harness
          ? await this.disabledSkills(cwd, harness.path, this.options.harnessIdentity(harness.path))
          : [];
        return this.short(
          cwd,
          defaultTimeout,
          async (rpc) => {
            if (harness) await addSkills(rpc, harness.path);
            return commandsFrom(await readSkills(rpc, cwd));
          },
          { flags },
        );
      };
      return ok(await load());
    } catch (error) {
      return errorResult(error);
    }
  }

  readonly cliHistory: CliHistoryPort = {
    list: (cursor) =>
      this.short(this.options.stateDir, defaultTimeout, async (rpc) => {
        await requireAccount(rpc);
        const { data, nextCursor } = await rpc.request(
          "thread/list",
          {
            cursor: cursor ?? null,
            sourceKinds: ["cli", "vscode"],
            currentAccountOnly: true,
            archived: false,
          },
          codexProtocol.cliThreads,
        );
        return {
          sessions: data.flatMap(
            ({ source, originator, id, cwd, name, preview, createdAt, updatedAt }) => {
              if (source !== "cli" && (source !== "vscode" || originator !== "codex-tui"))
                return [];
              const startedAt = codexHistoryStart(id, createdAt);
              return [
                {
                  id,
                  cwd,
                  title: name ?? preview,
                  lastActivityAt: updatedAt * 1000,
                  ...(startedAt === undefined ? {} : { startedAt }),
                },
              ];
            },
          ),
          nextCursor,
        };
      }),
    messages: async (session) => {
      try {
        return await this.short(this.options.stateDir, defaultTimeout, async (rpc) => {
          const messages: CliMessage[] = [];
          for await (const turn of pages(
            rpc,
            "thread/turns/list",
            {
              threadId: session.id,
              sortDirection: "asc",
              itemsView: "full",
            },
            codexProtocol.cliTurns,
          )) {
            for (const item of turn.items) {
              if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim())
                messages.push({ role: "assistant", text: item.text });
              if (item.type === "userMessage") {
                const content = codexUserText.safeParse(item.content);
                const text = content.success
                  ? content.data
                      .filter((part) => part.type === "text" && typeof part.text === "string")
                      .map((part) => part.text)
                      .join("\n")
                  : "";
                if (text.trim()) messages.push({ role: "user", text });
              }
            }
          }
          return messages;
        });
      } catch (error) {
        if (missingCodexThread(error)) throw new CliHistoryNotFound(undefined, { cause: error });
        throw error;
      }
    },
    fork: async (session, cwd, recordFork) => {
      let requested = false;
      let received = false;
      try {
        return await this.short(
          cwd,
          defaultTimeout,
          async (rpc) => {
            requested = true;
            const { thread } = await rpc.request(
              "thread/fork",
              {
                threadId: session.id,
                cwd,
                config: trust(cwd),
                excludeTurns: true,
              },
              codexProtocol.threadId,
            );
            received = true;
            recordFork(thread.id);
            return thread.id;
          },
          { waitForClose: true },
        );
      } catch (error) {
        if (received) throw error;
        if (missingCodexThread(error)) throw new CliHistoryNotFound(undefined, { cause: error });
        if (requested && !(error instanceof CodexRpcResponseError))
          throw new CliForkOutcomeUnknown(undefined, { cause: error });
        throw error;
      }
    },
  };

  async fork(
    sessionId: string,
    { dir, codexImportTools }: Parameters<AgentPort["fork"]>[1],
  ): ReturnType<AgentPort["fork"]> {
    const fork = (rpc: CodexConnection) =>
      rpc.request(
        "thread/fork",
        { threadId: sessionId, cwd: dir, config: trust(dir), excludeTurns: true },
        codexProtocol.threadId,
      );
    try {
      const live = codexImportTools ? undefined : this.live.get(sessionId);
      const { thread } = live
        ? await codexDeadline(this.clock, defaultTimeout, fork(live))
        : await this.short(dir, defaultTimeout, fork, { waitForClose: codexImportTools });
      return ok({ sessionId: thread.id });
    } catch (error) {
      return errorResult(error);
    }
  }

  async complete(params: CompleteParams): ReturnType<AgentPort["complete"]> {
    const { stateDir: cwd } = this.options;
    let finish: ((error?: CompleteError) => void) | undefined;
    let threadId: string | undefined;
    let text = "";
    let inputTokens = 0;
    let outputTokens = 0;
    const notification = (method: string, params: unknown) => {
      const event = codexProtocol.notification.safeParse({ method, params });
      if (
        !event.success ||
        !("threadId" in event.data.params) ||
        event.data.params.threadId !== threadId
      )
        return;
      switch (event.data.method) {
        case "item/completed":
          if (event.data.params.item.type === "agentMessage") text = event.data.params.item.text;
          break;
        case "thread/tokenUsage/updated": {
          const usage = codexTokenUsage(event.data.params.tokenUsage.total);
          inputTokens = usage.inputTokens;
          outputTokens = usage.outputTokens;
          break;
        }
        case "turn/completed": {
          const turn = event.data.params.turn;
          finish?.(
            turn.status === "completed"
              ? undefined
              : {
                  message: turn.error?.message ?? "Codex の番が終わりませんでした。",
                  kind: codexLimitFailure(turn.error?.codexErrorInfo) ? "usage_limit" : "execution",
                },
          );
          break;
        }
      }
    };
    try {
      return await this.short(
        cwd,
        defaultTimeout,
        async (rpc) => {
          const model = (await readModels(rpc)).find((entry) => entry.isDefault);
          const { thread } = await rpc.request(
            "thread/start",
            {
              cwd,
              ephemeral: true,
              sandbox: "read-only",
              approvalPolicy: "never",
              baseInstructions: params.system,
              developerInstructions:
                "処理する資料は最後のユーザーメッセージの本文だけです。端末の指示文や作業環境の説明は資料に含めません。",
              config: titleConfig,
              ...(model ? { model: model.id } : {}),
            },
            codexProtocol.threadId,
          );
          threadId = thread.id;
          const completed = new Promise<CompleteError | undefined>((resolve) => {
            finish = resolve;
          });
          const [failure] = await Promise.all([
            completed,
            rpc.request(
              "turn/start",
              {
                threadId,
                input: [textInput(modelText(params.prompt))],
                effort: model?.supportedReasoningEfforts[0]?.reasoningEffort,
              },
              codexProtocol.turnId,
            ),
          ]);
          return failure ? err(failure) : ok({ text, inputTokens, outputTokens });
        },
        {
          signal: params.signal,
          events: {
            notification,
            closed: (error) => finish?.({ message: codexErrorMessage(error), kind: "connection" }),
          },
          ...(params.purpose === "timeline_report" ? { warn: () => {} } : {}),
        },
      );
    } catch (error) {
      if (params.signal?.aborted) return errorResult(params.signal.reason);
      return err({
        message: codexErrorMessage(error),
        kind: error instanceof CodexRpcResponseError ? "request_rejected" : "connection",
      });
    }
  }
}

class CodexSession implements AgentSession {
  private queue = new AsyncQueue<AgentOutput>();
  private readonly ready: Promise<void>;
  private rpc?: CodexConnection;
  private threadId?: string;
  private mapper?: CodexOutput;
  private openingEvents: (SessionNotification | UsageUpdate)[] = [];
  private lastRate?: UsageUpdate["rate"];
  private subagentTurns = new Map<string, string>();
  private subagentThreads = new Set<string>();
  private openingSpawns: { threadId: string; children: string[] }[] = [];
  private fileChanges = new Map<string, CodexFileChange[]>();
  private liveSkills?: Promise<ReturnType<typeof commandsFrom>>;
  private turnId?: string;
  private outputTurnId?: string;
  private seenMainTurns = new Set<string>();
  private pendingStart?: PendingTurn;
  private pendingDeliveries = new Set<PendingTurn>();
  private deliveries = Promise.resolve();
  private closed = false;
  private timelineConfig?: ReturnType<TimelineMcp["open"]>;
  private importConfig?: ReturnType<TimelineMcp["open"]>;
  private failure?: Error;
  readonly output = this.outputs();

  private params: OpenParams;
  private options: CodexOptions;
  private clock: Clock;
  private limits: CodexAccountLimits;
  private disabledSkills: (path: string, identity: HarnessIdentity) => Promise<string[]>;
  private registerLive: (id: string, rpc?: CodexConnection) => void;

  constructor(
    params: OpenParams,
    options: CodexOptions,
    clock: Clock,
    limits: CodexAccountLimits,
    disabledSkills: (path: string, identity: HarnessIdentity) => Promise<string[]>,
    registerLive: (id: string, rpc?: CodexConnection) => void,
  ) {
    this.params = params;
    this.options = options;
    this.clock = clock;
    this.limits = limits;
    this.disabledSkills = disabledSkills;
    this.registerLive = registerLive;
    this.ready = codexDeadline(this.clock, defaultTimeout, this.openThread()).catch(
      (error: unknown) => {
        throw new Error(this.errorMessage(error));
      },
    );
    void this.ready.catch((error: unknown) => this.fail(error));
  }

  private async *outputs() {
    yield* this.queue;
    if (this.failure) throw this.failure;
  }

  private errorMessage(error: unknown) {
    let message = codexErrorMessage(error);
    for (const config of [this.timelineConfig, this.importConfig]) {
      const token = config?.env[timelineMcpTokenKey];
      if (token) message = message.replaceAll(token, "<masked>");
    }
    return message;
  }

  private warn(message: string, error: unknown) {
    this.options.warn(this.params.context, message, this.errorMessage(error));
  }

  private async openThread(): Promise<void> {
    const { params } = this;
    const { cwd, harness } = params;
    let flags: string[] = [];
    let identity: HarnessIdentity | undefined;
    let harnessError: string | undefined;
    if (harness) {
      try {
        const plugin = this.options.harnessIdentity(harness.path);
        flags = await this.disabledSkills(harness.path, plugin);
        identity = plugin;
      } catch (error) {
        harnessError = codexErrorMessage(error);
      }
    }
    if (this.closed) return;
    const rpc = this.options.spawn(cwd, flags, {
      notification: (method, params) => this.notification(method, params),
      request: (id, method, params) => this.answer(String(id), method, params),
      closed: (error) => this.fail(error),
      warn: (message, error) => this.warn(message, error),
    });
    this.rpc = rpc;
    await initialize(rpc);
    if (this.closed) return;
    if (harness && identity) {
      try {
        await addSkills(rpc, harness.path);
      } catch (error) {
        identity = undefined;
        harnessError = codexErrorMessage(error);
      }
    }
    if (this.closed) return;
    const timeline = this.options.timelineMcp?.open(params);
    this.timelineConfig = timeline;
    const imported =
      params.resume && params.codexImportTools
        ? this.options.timelineMcp?.open(params, importMcpName)
        : undefined;
    this.importConfig = imported;
    const mcp = {
      ...(timeline && { [timelineMcpName]: timeline }),
      ...(imported && { [importMcpName]: imported }),
    };
    const settings = {
      cwd,
      ...(params.model === null ? {} : { model: params.model }),
      ...permissionSettings[params.permissionMode],
      developerInstructions: modelText(params.appendSystemPrompt, !!imported),
      config: {
        ...trust(cwd),
        features: { default_mode_request_user_input: true },
        ...((timeline || imported) && { mcp_servers: mcp }),
      },
      ...(params.additionalDirectories?.length
        ? { runtimeWorkspaceRoots: [cwd, ...params.additionalDirectories] }
        : {}),
    };
    const opened = params.resume
      ? await rpc.request(
          "thread/resume",
          { ...settings, threadId: params.sessionId, excludeTurns: true },
          codexProtocol.open,
        )
      : await rpc.request(
          "thread/start",
          {
            ...settings,
            dynamicTools: this.options
              .tools()
              .filter(({ name }) => !isSessionMcpTool(name))
              .map((tool) => ({
                type: "function",
                name: `${codexToolPrefix}${tool.name}`,
                description: tool.description,
                inputSchema: z.toJSONSchema(z.strictObject(tool.input), {
                  target: "draft-7",
                  io: "input",
                  unrepresentable: "any",
                }),
              })),
          },
          codexProtocol.open,
        );
    if (this.closed) return;
    this.threadId = opened.thread.id;
    for (const { threadId, children } of this.openingSpawns.splice(0))
      this.trackSpawnedThreads(threadId, children);
    if (params.resumeAt?.turnId) {
      for await (const turn of pages(
        rpc,
        "thread/turns/list",
        { threadId: this.threadId },
        codexProtocol.turns,
      )) {
        if (turn.id !== params.resumeAt.turnId) continue;
        await rpc.request(
          "thread/revert",
          { threadId: this.threadId, beforeTurnId: turn.id },
          unrestricted,
        );
        break;
      }
    }
    await requireAccount(rpc);
    const models = await codexDeadline(this.clock, modelTimeout, readModels(rpc)).catch(
      (error: unknown) => {
        this.warn("Codex のモデルの一覧を読めませんでした。", error);
        return null;
      },
    );
    if (params.model && models && !models.some((model) => model.id === params.model))
      throw new Error(`Codex のモデルが見つかりません: ${params.model}`);
    let loaded = false;
    if (harness && identity) {
      try {
        const skills = await codexDeadline(this.clock, modelTimeout, readSkills(rpc, cwd));
        this.liveSkills = Promise.resolve(commandsFrom(skills));
        const withinVersion = (skillPath: string) =>
          isWithin(
            this.options.canonicalPath?.(harness.path) ?? harness.path,
            this.options.canonicalPath?.(skillPath) ?? skillPath,
          );
        loaded = skills.data.some((entry) =>
          entry.skills.some((skill) => skill.enabled && withinVersion(skill.path)),
        );
        harnessError ??= skills.data
          .flatMap((entry) => entry.errors)
          .find((error) => withinVersion(error.path))?.message;
      } catch (error) {
        harnessError = codexErrorMessage(error);
      }
    }
    if (this.closed) return;
    const pluginErrors =
      harness && !loaded
        ? [
            {
              path: harness.path,
              message: harnessError ?? "版のディレクトリからスキルを読み込めませんでした。",
            },
          ]
        : [];
    const plugin = harness && identity && loaded ? [{ ...identity, path: harness.path }] : [];
    this.mapper = new CodexOutput(
      opened.model,
      this.options.previousDuration?.(params.context.conversationId) ?? 0,
      this.limits,
      (name) => this.importTool(name),
    );
    this.registerLive(this.threadId, rpc);
    this.queue.push({
      kind: "init",
      sessionId: this.threadId,
      model: opened.model,
      modelDisplayName:
        models?.find((model) => model.id === opened.model || model.model === opened.model)
          ?.displayName ?? null,
      thinking: null,
      fast: false,
      plugins: plugin,
      pluginErrors,
    });
    this.queue.push({ kind: "effort", level: opened.reasoningEffort ?? null });
    for (const event of this.openingEvents.splice(0)) {
      if ("windows" in event) this.emitUsage(event);
      else this.emit(event);
    }
  }

  async initialized() {
    try {
      await this.ready;
      if (this.closed) throw this.failure ?? new Error("Codex の実行は終了しました。");
      return ok(undefined);
    } catch (error) {
      return errorResult(error);
    }
  }

  private notification(method: string, params: unknown) {
    if (this.closed) return;
    const result = codexProtocol.notification.safeParse({ method, params });
    if (!result.success) return;
    const event = result.data;
    if (event.method === "account/rateLimits/updated") {
      if (event.params.rateLimits === null) return;
      const update = this.limits.update(event.params.rateLimits);
      if (this.mapper) this.emitUsage(update);
      else this.openingEvents.push(update);
      return;
    }
    if (event.method === "item/started" && event.params.item.type === "fileChange")
      this.fileChanges.set(
        `${event.params.threadId}:${event.params.item.id}`,
        event.params.item.changes,
      );
    if (event.method === "item/completed") {
      const { threadId, item } = event.params;
      if (item.type === "fileChange") this.fileChanges.delete(`${threadId}:${item.id}`);
      if (
        item.type === "collabAgentToolCall" &&
        item.tool === "spawnAgent" &&
        item.status !== "failed"
      )
        this.trackSpawnedThreads(threadId, item.receiverThreadIds);
    }
    this.trackActiveTurns(event);
    const pending = this.pendingStart;
    if (pending) {
      if (
        (event.method === "turn/started" || event.method === "turn/completed") &&
        event.params.threadId === this.threadId &&
        this.seenMainTurns.has(event.params.turn.id)
      ) {
        if (event.method === "turn/completed") this.emit(event);
        return;
      }
      pending.events.push(event);
      if (event.method === "turn/started" && event.params.threadId === this.threadId)
        this.confirmStart(pending, event.params.turn.id);
    } else if (this.mapper) this.emit(event);
    else if (event.method === "thread/tokenUsage/updated") this.openingEvents.push(event);
  }

  private emitUsage({ windows, rate }: UsageUpdate) {
    this.queue.push(windows);
    if (!this.limits.isCurrent(windows.observation)) return;
    const previous = this.lastRate;
    this.lastRate = rate;
    if (
      !previous ||
      previous.status !== rate.status ||
      previous.resetsAt !== rate.resetsAt ||
      previous.errorCode !== rate.errorCode
    )
      this.queue.push(rate);
  }

  private trackSpawnedThreads(threadId: string, children: string[]) {
    if (!this.threadId) this.openingSpawns.push({ threadId, children });
    else if (threadId === this.threadId) for (const id of children) this.subagentThreads.add(id);
  }

  private trackActiveTurns(event: SessionNotification) {
    if (event.method !== "turn/started" && event.method !== "turn/completed") return;
    const { threadId, turn } = event.params;
    if (!this.threadId) return;
    if (threadId !== this.threadId) {
      this.subagentThreads.add(threadId);
      if (event.method === "turn/started") {
        this.subagentTurns.set(threadId, turn.id);
        this.pendingStart?.resolveKnown();
      } else if (this.subagentTurns.get(threadId) === turn.id) {
        this.subagentTurns.delete(threadId);
      }
    } else if (event.method === "turn/started" && !this.seenMainTurns.has(turn.id)) {
      this.turnId = turn.id;
    } else if (event.method === "turn/completed" && this.turnId === turn.id) {
      this.turnId = undefined;
    }
  }

  private confirmStart(pending: PendingTurn, turnId: string) {
    this.pendingStart = undefined;
    if (pending.uuid !== undefined)
      this.queue.push({ kind: "prompt_started", uuid: pending.uuid, turnId });
    this.turnId = turnId;
    this.outputTurnId = turnId;
    this.seenMainTurns.add(turnId);
    pending.resolveStarted(turnId);
    pending.resolveKnown();
    for (const event of pending.events) {
      if (event.method === "turn/completed" && event.params.turn.id !== turnId) continue;
      this.emit(event);
    }
  }

  private emit(event: SessionNotification) {
    const mapper = this.mapper;
    if (!mapper || ("threadId" in event.params && event.params.threadId !== this.threadId)) return;
    if (event.method === "turn/started" || event.method === "turn/completed") {
      const { turn } = event.params;
      if (this.outputTurnId !== turn.id && this.seenMainTurns.has(turn.id)) return;
      if (event.method === "turn/completed" && this.outputTurnId && this.outputTurnId !== turn.id)
        return;
      this.seenMainTurns.add(turn.id);
      if (event.method === "turn/started") this.outputTurnId = turn.id;
      else if (event.params.turn.error?.codexErrorInfo === "unauthorized") {
        this.fail(new Error(codexLoginError));
        return;
      }
    }
    for (const output of mapper.map(event, this.outputTurnId))
      this.queue.push(
        "errorDetail" in output && output.errorDetail
          ? { ...output, errorDetail: this.errorMessage(output.errorDetail) }
          : output,
      );
    if (event.method === "turn/completed" && this.outputTurnId === event.params.turn.id) {
      this.outputTurnId = undefined;
      this.turnId = undefined;
    }
  }

  private importTool(name: string) {
    return (
      !!this.importConfig &&
      !isSessionMcpTool(name) &&
      this.params.appTools.some((tool) => tool.name === name)
    );
  }

  private async answer(id: string, method: string, params: unknown): Promise<unknown> {
    if (this.closed) throw new Error("Codex の実行は終了しました。");
    const request = codexProtocol.request.parse({ method, params });
    const fromSubagent = this.threadId !== request.params.threadId;
    const permit = async (permission: Omit<PermissionRequest, "requestId" | "fromSubagent">) => {
      const choice = await this.params.onPermission({ ...permission, requestId: id, fromSubagent });
      if (choice.behavior === "deny") this.mapper?.recordDenial();
      return choice.behavior === "allow";
    };
    const decision = (allowed: boolean) => ({ decision: allowed ? "accept" : "decline" });
    switch (request.method) {
      case "item/tool/requestUserInput": {
        const questions = request.params.questions;
        const secret = questions.flatMap((question, index) => (question.isSecret ? [index] : []));
        const answers = await this.params.onQuestion({
          requestId: id,
          fromSubagent,
          answerKey: "index",
          questions: questions.map(({ question, header, options }) => ({
            question,
            header,
            options: options ?? [],
            multi_select: false,
          })),
          ...(secret.length ? { secret } : {}),
        });
        return {
          answers: Object.fromEntries(
            questions.map(({ id }, index) => {
              const answer = answers[String(index)];
              return [id, { answers: answer === undefined ? [] : [answer] }];
            }),
          ),
        };
      }
      case "item/commandExecution/requestApproval":
        return decision(
          await permit({
            toolName: "Bash",
            input: { command: request.params.command, cwd: request.params.cwd },
            reason: request.params.reason ?? undefined,
          }),
        );
      case "item/fileChange/requestApproval":
        return decision(
          this.params.permissionMode === "acceptEdits" ||
            (await permit({
              toolName: "Edit",
              input:
                this.fileChanges.get(`${request.params.threadId}:${request.params.itemId}`) ?? [],
              reason: request.params.reason ?? undefined,
              blockedPath: request.params.grantRoot ?? undefined,
            })),
        );
      case "item/permissions/requestApproval": {
        const allowed = await permit({
          toolName: "Permissions",
          input: request.params,
          reason: request.params.reason ?? undefined,
        });
        return { permissions: allowed ? request.params.permissions : {}, scope: "turn" };
      }
      case "mcpServer/elicitation/request": {
        const { _meta, serverName } = request.params;
        const tool = _meta?.tool_name;
        const allowed =
          _meta?.codex_approval_kind === "mcp_tool_call" &&
          typeof tool === "string" &&
          ((serverName === timelineMcpName && isSessionMcpTool(tool)) ||
            (serverName === importMcpName && this.importTool(tool)) ||
            (await permit({
              toolName: `mcp__${serverName}__${tool}`,
              input: _meta.tool_params,
            })));
        return { action: allowed ? "accept" : "decline", content: null, _meta: null };
      }
      case "item/tool/call": {
        const { tool, arguments: input } = request.params;
        const name = tool.startsWith(codexToolPrefix) ? tool.slice(codexToolPrefix.length) : tool;
        const registered = this.params.appTools.find((entry) => entry.name === name);
        if (!registered || isSessionMcpTool(name) || !tool.startsWith(codexToolPrefix))
          return toolResult(`このツールはこの会話では使えません: ${name}`, false);
        const validated = z.strictObject(registered.input).safeParse(input);
        if (!validated.success) return toolResult(validated.error.message, false);
        try {
          const result = await registered.handler(input, this.params.context);
          return toolResult(result.text, !result.isError);
        } catch (error) {
          return toolResult(codexErrorMessage(error), false);
        }
      }
    }
  }

  private listedCommands() {
    const rpc = this.rpc;
    if (!rpc || this.closed) return Promise.resolve([]);
    this.liveSkills ??= codexDeadline(this.clock, defaultTimeout, readSkills(rpc, this.params.cwd))
      .then(commandsFrom)
      .catch((error: unknown) => {
        this.liveSkills = undefined;
        throw error;
      });
    return this.liveSkills;
  }

  async commands() {
    await this.ready;
    if (this.closed) throw this.failure ?? new Error("Codex の実行は終了しました。");
    const commands = await this.listedCommands();
    if (this.closed) throw this.failure ?? new Error("Codex の実行は終了しました。");
    return commands;
  }

  private async input(msg: Send) {
    const start = msg.instructionOffset ?? 0;
    let text = msg.text.slice(0, start) + modelText(msg.text.slice(start), !!this.importConfig);
    const slash = /^\/([^\s]+)/.exec(text);
    if (slash) {
      const skills = await this.listedCommands().catch((error: unknown) => {
        this.warn("Codex のスキルの一覧を読めませんでした。", error);
        return [];
      });
      if (skills.some((command) => command.name === slash[1])) text = `$${text.slice(1)}`;
    }
    return [
      ...(text ? [textInput(text)] : []),
      ...(msg.additionalContext ? [textInput(msg.additionalContext)] : []),
      ...msg.images.map(({ data, mediaType }) => ({
        type: "image",
        url: `data:${mediaType};base64,${data.toString("base64")}`,
      })),
    ];
  }

  send(msg: Send): void {
    const pending = pendingTurn(msg.uuid);
    this.pendingDeliveries.add(pending);
    this.deliveries = this.deliveries
      .then(async () => {
        await this.ready;
        const { rpc, threadId } = this;
        if (!rpc || !threadId || this.closed) return;
        const input = await this.input(msg);
        if (this.closed) return;
        const expectedTurnId = this.turnId;
        if (expectedTurnId) {
          this.seenMainTurns.add(expectedTurnId);
          try {
            await rpc.request("turn/steer", { threadId, input, expectedTurnId }, unrestricted);
            return;
          } catch (error) {
            if (
              !/no (?:currently )?active turn|turn is not (?:running|active)/i.test(
                codexErrorMessage(error),
              )
            )
              throw error;
            if (this.turnId === expectedTurnId) this.turnId = undefined;
          }
        }
        this.pendingStart = pending;
        const reply = rpc
          .request("turn/start", { threadId, input }, codexProtocol.turnId)
          .then(({ turn }) => {
            if (this.closed || this.pendingStart !== pending) return;
            this.confirmStart(pending, turn.id);
          });
        try {
          await Promise.race([pending.started, reply]);
        } finally {
          if (this.pendingStart === pending) {
            this.pendingStart = undefined;
            if (!this.closed) for (const event of pending.events) this.emit(event);
          }
        }
      })
      .finally(() => {
        this.pendingDeliveries.delete(pending);
        pending.resolveStarted();
        pending.resolveKnown();
      })
      .catch((error: unknown) => this.fail(error));
  }

  async usageWindows() {
    try {
      await this.ready;
      if (!this.rpc || this.closed) throw new Error("Codex の実行は終了しました。");
      const observed = codexProtocol.rateLimits.transform(({ rateLimits }) =>
        this.limits.read(rateLimits),
      );
      return ok(await this.rpc.request("account/rateLimits/read", undefined, observed, 10_000));
    } catch (error) {
      return errorResult(error);
    }
  }

  hasActiveWork(): boolean {
    return (
      this.turnId !== undefined || this.pendingDeliveries.size > 0 || this.subagentTurns.size > 0
    );
  }

  async backgroundTerminals() {
    const read = async () => {
      await this.ready;
      const { rpc, threadId } = this;
      if (!rpc || !threadId || this.closed) throw new Error("Codex の実行は終了しました。");
      const checked = new Set<string>();
      const deadline = this.clock.now() + modelTimeout;
      while (!this.closed && this.clock.now() < deadline) {
        const targets = [threadId, ...this.subagentThreads].filter((id) => !checked.has(id));
        if (!targets.length) return false;
        const terminals = await Promise.all(
          targets.map((id) =>
            collect(
              pages(
                rpc,
                "thread/backgroundTerminals/list",
                { threadId: id },
                codexProtocol.terminals,
              ),
            ),
          ),
        );
        if (terminals.some((list) => list.length > 0)) return true;
        targets.forEach((id) => checked.add(id));
      }
      throw deadlineError(modelTimeout);
    };
    try {
      return ok(await codexDeadline(this.clock, modelTimeout, read()));
    } catch (error) {
      return errorResult(error);
    }
  }

  private async terminateTerminals(rpc: CodexConnection, ids: string[]) {
    const results = await Promise.allSettled(
      ids.map(async (threadId) => {
        const terminals = await collect(
          pages(rpc, "thread/backgroundTerminals/list", { threadId }, codexProtocol.terminals),
        );
        await Promise.all(
          terminals.map(({ processId }) =>
            rpc.request(
              "thread/backgroundTerminals/terminate",
              { threadId, processId },
              unrestricted,
            ),
          ),
        );
      }),
    );
    for (const result of results)
      if (result.status === "rejected")
        this.warn("Codex のバックグラウンド端末を停止できませんでした。", result.reason);
  }

  private async stop(includeMain: boolean) {
    const deliveries = [...this.pendingDeliveries];
    await this.ready;
    const { rpc, threadId } = this;
    if (!rpc || !threadId || this.closed) return;
    const [pending] = deliveries;
    const mainTurn = this.turnId;
    const deadline = this.clock.now() + stopTimeout;
    let accepting = true;
    let missedDeadline = false;
    const interrupt = (id: string, turnId: string) => {
      if (!accepting || this.closed) return;
      if (this.clock.now() >= deadline) {
        missedDeadline = true;
        return;
      }
      return rpc.request("turn/interrupt", { threadId: id, turnId }, unrestricted);
    };
    const background = async () => {
      if (!this.subagentTurns.size && !mainTurn && pending) await pending.known;
      await Promise.all([...this.subagentTurns].map(async ([id, turnId]) => interrupt(id, turnId)));
    };
    const interrupted = new Set<string>();
    const main = async (id?: string) => {
      if (!id || id !== this.turnId || interrupted.has(id)) return;
      const request = interrupt(threadId, id);
      if (!request) return;
      interrupted.add(id);
      await request;
    };
    const turns = [background()];
    if (includeMain)
      turns.push(main(mainTurn), ...deliveries.map(({ started }) => started.then(main)));
    let results: PromiseSettledResult<void>[];
    try {
      results = await codexDeadline(this.clock, stopTimeout, Promise.allSettled(turns));
    } finally {
      accepting = false;
      await codexDeadline(
        this.clock,
        stopTimeout,
        this.terminateTerminals(rpc, [threadId, ...this.subagentThreads]),
      );
    }
    if (missedDeadline) throw deadlineError(stopTimeout);
    const error = results.find((result) => result.status === "rejected");
    if (error) throw error.reason;
  }

  interrupt() {
    return this.stop(true);
  }

  stopBackgroundTasks() {
    return this.stop(false);
  }

  private fail(error: unknown) {
    if (this.closed) return;
    if (this.turnId && this.mapper && codexErrorMessage(error) !== codexLoginError) {
      for (const output of this.mapper.finish({ id: this.turnId, status: "failed" }))
        this.queue.push(output);
    } else {
      this.failure = new Error(this.errorMessage(error));
    }
    this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.timelineConfig) this.options.timelineMcp?.close(this.timelineConfig);
    if (this.importConfig) this.options.timelineMcp?.close(this.importConfig);
    this.pendingStart?.resolveStarted();
    this.pendingStart?.resolveKnown();
    if (this.threadId) this.registerLive(this.threadId);
    const { rpc, threadId } = this;
    if (!rpc) {
      this.queue.close();
      return;
    }
    const terminals = threadId
      ? codexDeadline(
          this.clock,
          stopTimeout,
          this.terminateTerminals(rpc, [threadId, ...this.subagentThreads]),
        )
      : Promise.resolve();
    void terminals
      .catch((error: unknown) =>
        this.warn("Codex のバックグラウンド端末の停止が終わりませんでした。", error),
      )
      .then(() => rpc.close())
      .finally(() => this.queue.close());
  }
}
