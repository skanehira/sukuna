import { deliveredMessageSeqSchema } from "../../../../shared/conversation/api";
import type { Context } from "hono";
import {
  cliSessionDetailParamsSchema,
  cliSessionListQuerySchema,
  cliSessionParamsSchema,
  openCliSessionSchema,
} from "../../../../shared/conversation/cli-session";
import type { CliSessionImports } from "../usecase/import-cli-session";
import { answersChanged } from "../../../../shared/conversation/answers";
import { withConversationAdmission } from "../usecase/start";
import { providerSchema } from "../../../../shared/provider";
import { Hono } from "hono";
import type { Result } from "neverthrow";
import { z } from "zod";
import {
  allowMergeIpcSchema,
  harnessRefreshInput,
  harnessRefreshErrors,
  answerSchema,
  switchProviderIpcSchema,
  checkedAnswerSchema,
  completeReleaseSchema,
  forkConversationSchema,
  permissionSchema,
  reserveReleaseSchema,
  sendStockIpcSchema,
  type StockSendIpcInput,
  runnerCallerCancelled,
  sendMessageSchema,
  startConversationSchema,
  workspaceSchema,
} from "../../../../shared/ipc";
import {
  proposeThreadFinish,
  threadFinishRefusal,
} from "../../stock/usecase/propose-thread-finish";
import type { StockSendResponse } from "../../../../shared/stock";
import { stopProject } from "../../flow/usecase/stop-project";
import type { Harness } from "../../settings/usecase/harness";
import type { Logger } from "../../../../shared/log";
import type { ConversationRuntime, DeliveryError, OperationError } from "../usecase/runtime";

function wireResult(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [
      key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
      v,
    ]),
  );
}
export type IpcExtensions = {
  cliImports?: Pick<CliSessionImports, "list" | "messages" | "open">;
  flow?: Hono;
  refreshHarness?: () => void;
  refreshHarnessAndWait?: Harness["refreshAndWait"];
  sendStock?: (
    id: string,
    input: StockSendIpcInput,
    cancelled: () => boolean,
  ) => Promise<Result<StockSendResponse, DeliveryError>>;
  allowMerge?: (
    id: string,
    headSha: string,
  ) => Promise<Result<{ state: "implementing" }, OperationError>>;
  workspace?: (
    id: string,
    input: z.infer<typeof workspaceSchema>,
    cancelled: () => boolean,
  ) => Promise<Result<{ cwd: string }, OperationError>>;
};
export function createIpcRoutes(
  runtime: ConversationRuntime,
  log: Logger,
  health = { pid: process.pid, started_at: Date.now(), version: "0.0.0" },
  extensions: IpcExtensions = {},
): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    log({ level: "info", component: "runner.ipc", message: `${c.req.method} ${c.req.path}` });
    if (runtime.closing) {
      log({ level: "info", component: "runner.ipc", message: "操作結果: 503" });
      return c.json(
        {
          error: {
            code: "runner_unavailable",
            message:
              "AI を動かすプロセスにつながりません。少し待ってから、もう一度操作してください。",
          },
        },
        503,
      );
    }
    await next();
    log({ level: "info", component: "runner.ipc", message: `操作結果: ${c.res.status}` });
  });
  app.onError((error, c) => {
    log({ level: "error", component: "runner.ipc", message: "会話の操作に失敗しました。", error });
    return c.json(
      {
        error: {
          code: "internal",
          message: "会話の操作に失敗しました。もう一度操作してください。",
        },
      },
      500,
    );
  });
  const route = <S extends z.ZodType>(
    path: string,
    schema: S,
    operation: (
      id: string,
      input: z.infer<S>,
      params: Record<string, string>,
      callerCancelled: () => boolean,
    ) => Promise<Result<unknown, DeliveryError | typeof answersChanged>>,
  ) => {
    app.post(path, async (c) => {
      const body = await c.req.json().catch(() => undefined);
      const parsed = schema.safeParse(body);
      if (!parsed.success)
        return c.json(
          { error: { code: "invalid_input", message: "入力を確認してください。" } },
          400,
        );
      const result = await operation(
        c.req.param("id") ?? "",
        parsed.data,
        c.req.param(),
        runnerCallerCancelled(c.req.raw, () => runtime.options.clock.now()),
      );
      return result.isErr()
        ? c.json(
            { error: result.error },
            result.error.code === "conflict" || result.error.code === answersChanged.code
              ? 409
              : result.error.code === "not_found"
                ? 404
                : result.error.code === "invalid_input"
                  ? 400
                  : result.error.code === "runner_unavailable"
                    ? 503
                    : 500,
          )
        : c.json(wireResult(result.value));
    });
  };
  const cli = extensions.cliImports;
  if (cli) {
    const path = "/projects/:id/cli-sessions/:source";
    const invalidInput = (c: Context) =>
      c.json({ error: { code: "invalid_input", message: "入力を確認してください。" } }, 400);
    const result = (c: Context, value: Result<unknown, { code: string; message: string }>) =>
      value.isOk()
        ? c.json(value.value)
        : c.json(
            { error: value.error },
            value.error.code === "not_found" ? 404 : value.error.code === "conflict" ? 409 : 500,
          );
    app.get(path, async (c) => {
      const params = cliSessionParamsSchema.safeParse(c.req.param());
      const query = cliSessionListQuerySchema.safeParse(c.req.query());
      if (!params.success || !query.success) return invalidInput(c);
      return result(c, await cli.list(params.data.id, params.data.source, query.data.cursor));
    });
    app.get(path + "/:sessionId", async (c) => {
      const params = cliSessionDetailParamsSchema.safeParse(c.req.param());
      if (!params.success) return invalidInput(c);
      const { id, source, sessionId } = params.data;
      return result(c, await cli.messages(id, source, sessionId));
    });
    app.post(path + "/:sessionId/open", async (c) => {
      const params = cliSessionDetailParamsSchema.safeParse(c.req.param());
      const input = openCliSessionSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!params.success || !input.success) return invalidInput(c);
      const { id, source, sessionId } = params.data;
      return result(c, await cli.open(id, source, sessionId, input.data));
    });
  }
  const empty = z.preprocess((input) => (input === undefined ? {} : input), z.object({}));
  route("/conversations", startConversationSchema, (_id, p, _params, callerCancelled) => {
    const input = {
      projectId: p.project_id,
      kind: p.kind,
      cwd: p.cwd,
      title: p.title,
      message: p.message,
      worktreeId: p.worktree_id,
      issueId: p.issue_id,
      parentConversationId: p.parent_conversation_id,
    };
    return input.kind === "thread" && input.parentConversationId
      ? withConversationAdmission(
          runtime,
          input.parentConversationId,
          "thread",
          callerCancelled,
          () => runtime.start({ ...input, callerCancelled }),
        )
      : runtime.start(input);
  });
  const sendStock = extensions.sendStock;
  if (sendStock)
    route("/conversations/:id/stock/send", sendStockIpcSchema, (id, input, _p, cancelled) =>
      sendStock(id, input, cancelled),
    );
  route("/conversations/:id/finish/propose", empty, (id, _p, _params, cancelled) =>
    proposeThreadFinish(runtime, id, cancelled),
  );
  route("/conversations/:id/provider", switchProviderIpcSchema, (id, p, _params, cancelled) =>
    runtime.switchProvider(id, p.provider, p.expected_revision, cancelled),
  );
  route("/conversations/:id/messages", sendMessageSchema, async (id, p, _params, cancelled) => {
    let duplicate = false;
    const result = await runtime.send(
      id,
      {
        text: p.text,
        images: p.images,
        interrupt: p.interrupt,
        clientId: p.client_id,
        expectedProviderRevision: p.expected_provider_revision,
        origin: p.origin,
        timelineComments: p.timeline_comments,
        timelineAnchors: p.timeline_anchors,
        restoreDraft: p.restore_draft,
        stockIds: p.stock_ids,
      },
      (fresh) => {
        duplicate = !fresh;
      },
      undefined,
      cancelled,
    );
    return p.receipt_metadata ? result.map((value) => ({ ...value, duplicate })) : result;
  });
  route("/conversations/:id/messages/:clientId/retract", empty, (id, _p, params, cancelled) =>
    runtime.retract(id, params.clientId ?? "", cancelled),
  );
  route(
    "/conversations/:id/messages/:clientId/retract-record",
    z.object({ seq: deliveredMessageSeqSchema }),
    (id, input, params, cancelled) =>
      runtime.retract(id, params.clientId ?? "", cancelled, input.seq),
  );
  route("/conversations/:id/queue/deliver", empty, (id, _p, _params, cancelled) =>
    runtime.deliverQueue(id, cancelled),
  );
  route("/conversations/:id/stop", empty, (id, _p, _params, cancelled) =>
    runtime.stop(id, undefined, undefined, cancelled),
  );
  route("/conversations/:id/resume", empty, (id, _p, _params, cancelled) =>
    runtime.resume(id, "developer", { callerCancelled: cancelled }),
  );
  route("/conversations/:id/fork", forkConversationSchema, (id, p, _params, callerCancelled) =>
    runtime.fork(id, p, callerCancelled),
  );
  route("/conversations/:id/answers", answerSchema, (id, p, _params, cancelled) =>
    runtime.answer(id, p.request_id, p.answers, cancelled, p.question_seq, p.draft_revision),
  );
  route("/conversations/:id/answers/checked", checkedAnswerSchema, (id, p, _params, cancelled) =>
    runtime.answer(id, p.request_id, p.answers, cancelled, p.question_seq, p.draft_revision),
  );
  route("/conversations/:id/permissions/:requestId", permissionSchema, (id, p, params, cancelled) =>
    runtime.permission(
      id,
      params.requestId ?? "",
      p.behavior === "allow"
        ? { behavior: "allow" }
        : { behavior: "deny", message: p.message ?? "" },
      cancelled,
    ),
  );
  route("/conversations/:id/release", empty, (id, _p, _params, cancelled) =>
    runtime.release(id, cancelled),
  );
  route(
    "/conversations/:id/release/reserve",
    reserveReleaseSchema,
    (id, input, _p, callerCancelled) =>
      runtime.releases.reserve(id, {
        callerCancelled,
        onlyIdle: input.only_idle,
        beforeRelease: input.idle_only ? () => threadFinishRefusal(runtime, id) : undefined,
      }),
  );
  route("/conversations/:id/release/complete", completeReleaseSchema, (id, p) =>
    Promise.resolve(runtime.releases.complete(id, p.token).map(() => ({}))),
  );
  app.get("/conversations/:id/commands", async (c) => {
    const result = await runtime.commands(c.req.param("id"));
    if (result.isOk()) return c.json(result.value);
    return c.json({ error: result.error }, result.error.code === "not_found" ? 404 : 500);
  });
  app.get("/providers/:provider/models", async (c) => {
    const parsed = providerSchema.safeParse(c.req.param("provider"));
    if (!parsed.success)
      return c.json(
        { error: { code: "not_found", message: "プロバイダーが見つかりません。" } },
        404,
      );
    const result = await runtime.options.agent.models(parsed.data);
    if (result.isOk()) return c.json({ models: result.value });
    return c.json(
      {
        error: {
          code: "models_failed",
          message: `Codex のモデルの一覧を読めませんでした: ${result.error.message}`,
        },
      },
      502,
    );
  });
  const workspace = extensions.workspace;
  if (workspace)
    route("/conversations/:id/workspace", workspaceSchema, (id, p, _params, callerCancelled) =>
      workspace(id, p, callerCancelled),
    );
  if (extensions.allowMerge) {
    const allowMerge = extensions.allowMerge;
    route("/flow/issues/:id/pr/allow-merge", allowMergeIpcSchema, (id, p) =>
      allowMerge(id, p.head_sha),
    );
  }
  route("/flow/projects/:id/stop", empty, (id, _body, _params, callerCancelled) =>
    stopProject(runtime, id, callerCancelled),
  );
  if (extensions.flow) app.route("/flow", extensions.flow);
  const refreshHarness = extensions.refreshHarness;
  if (refreshHarness)
    app.post("/harness/refresh", (c) => {
      refreshHarness();
      return c.body(null, 204);
    });
  const refreshAndWait = extensions.refreshHarnessAndWait;
  if (refreshAndWait)
    app.post("/harness/refresh-and-wait", async (c) => {
      const input = harnessRefreshInput.safeParse(await c.req.json().catch(() => null));
      if (!input.success) return c.json({ error: harnessRefreshErrors.invalid_input }, 400);
      const result = await refreshAndWait(input.data.repository);
      if (result.isOk()) return c.json({ harness: result.value });
      const status = { conflict: 409, runner_unavailable: 503, internal: 500 } as const;
      return c.json({ error: harnessRefreshErrors[result.error] }, status[result.error]);
    });
  app.get("/health", (c) => c.json(health));
  return app;
}
