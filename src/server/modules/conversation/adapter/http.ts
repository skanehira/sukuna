import {
  cliSessionDetailParamsSchema,
  cliSessionListQuerySchema,
  cliSessionParamsSchema,
  openCliSessionSchema,
} from "../../../../shared/conversation/cli-session";
import { waitTaskViews } from "../../../../shared/activity/background-wait";
import { Hono } from "hono";
import type { Result } from "neverthrow";
import { z } from "zod";
import {
  editableConversationContentSchema,
  eventPageSchema,
  permissionDecisionSchema,
  saveConversationAnswersSchema,
  saveConversationDraftSchema,
  sendConversationAnswersSchema,
  startPublicConversationSchema,
  switchPublicWorkspaceSchema,
  switchConversationProviderSchema,
} from "../../../../shared/conversation/api";
import {
  emptyDraft,
  missingConversation,
  type ConversationDependencies,
  type ConversationWorktrees,
} from "../domain/ports";
import { createMessageHandler, createRetractHandler } from "./message-routes";
import { startConversation } from "../usecase/start-conversation";
import { switchWorkspace } from "../usecase/switch-workspace";
import { prepareMessageAcceptance } from "../usecase/send-message";
import { saveDraft } from "../usecase/save-draft";
import { saveAnswers, sendAnswers } from "../usecase/answers";
import { validTimelineAnchors } from "../../../../shared/progress/draft";
import { editQueue, cancelQueue } from "../usecase/edit-queue";
import { uploadImage } from "../usecase/upload-image";
import { readImage } from "../usecase/read-image";
import { resumeConversation } from "../usecase/resume";
import { providerChangeReplySchema } from "../../../../shared/ipc";
import type { Context } from "hono";
const invalid = { code: "invalid_input", message: "入力を確認してください。" };
function respond(
  c: Context,
  result: Result<unknown, { code: string; message: string }>,
  status = 200,
): Response {
  if (result.isErr())
    return c.json(
      { error: result.error },
      result.error.code === "not_found"
        ? 404
        : result.error.code === "invalid_input"
          ? 400
          : result.error.code === "runner_unavailable"
            ? 503
            : result.error.code === "internal" || result.error.code === "worktree_failed"
              ? 500
              : 409,
    );
  if (status === 204) return c.body(null, 204);
  return Response.json(result.value, { status });
}
function wire(
  c: Context,
  result: Result<{ status: number; body: unknown }, { code: string; message: string }>,
): Response {
  return result.isErr()
    ? respond(c, result)
    : Response.json(result.value.body, { status: result.value.status });
}
export function createConversationRoutes(
  deps: ConversationDependencies,
  worktrees?: ConversationWorktrees,
) {
  const app = new Hono();
  app.onError((_error, c) =>
    c.json(
      {
        error: {
          code: "internal",
          message: "会話の操作に失敗しました。もう一度操作してください。",
        },
      },
      500,
    ),
  );
  const body = async <S extends z.ZodType>(c: Context, schema: S) =>
    schema.safeParse(await c.req.json().catch(() => undefined));
  const cliPath = "/projects/:id/cli-sessions/:source";
  app.use("/projects/:id/cli-sessions/*", async (c, next) => {
    if (!deps.repository.project(c.req.param("id")!))
      return c.json(
        { error: { code: "not_found", message: "プロジェクトが見つかりません。" } },
        404,
      );
    await next();
  });
  const cliForward = async (c: Context, method: string, path: string, input?: unknown) =>
    wire(
      c,
      await deps.runner.call(method, path, input, {
        missingRouteMessage: "ランナーを更新してから、CLI の会話を探してください。",
        timeoutMs: 75_000,
      }),
    );
  const sameCliPath = ({ id, source }: { id: string; source: string }) =>
    `/projects/${encodeURIComponent(id)}/cli-sessions/${source}`;
  app.get(cliPath, async (c) => {
    const params = cliSessionParamsSchema.safeParse(c.req.param());
    const query = cliSessionListQuerySchema.safeParse(c.req.query());
    if (!params.success || !query.success) return c.json({ error: invalid }, 400);
    const cursor = query.data.cursor;
    return cliForward(
      c,
      "GET",
      sameCliPath(params.data) + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""),
    );
  });
  app.get(cliPath + "/:sessionId", async (c) => {
    const params = cliSessionDetailParamsSchema.safeParse(c.req.param());
    return params.success
      ? cliForward(
          c,
          "GET",
          `${sameCliPath(params.data)}/${encodeURIComponent(params.data.sessionId)}`,
        )
      : c.json({ error: invalid }, 400);
  });
  app.post(cliPath + "/:sessionId/open", async (c) => {
    const params = cliSessionDetailParamsSchema.safeParse(c.req.param());
    const input = await body(c, openCliSessionSchema);
    return params.success && input.success
      ? cliForward(
          c,
          "POST",
          `${sameCliPath(params.data)}/${encodeURIComponent(params.data.sessionId)}/open`,
          input.data,
        )
      : c.json({ error: invalid }, 400);
  });
  app.post("/conversations", async (c) => {
    const input = await body(c, startPublicConversationSchema);
    return input.success
      ? wire(c, await startConversation(input.data, deps, worktrees))
      : c.json({ error: invalid }, 400);
  });
  app.use("/conversations/:id/*", async (c, next) => {
    if (!deps.repository.conversation(c.req.param("id")!))
      return c.json({ error: missingConversation }, 404);
    await next();
  });
  app.put("/conversations/:id/provider", async (c) => {
    const input = await body(c, switchConversationProviderSchema);
    if (!input.success) return c.json({ error: invalid }, 400);
    const result = await deps.runner.call(
      "POST",
      `/conversations/${encodeURIComponent(c.req.param("id"))}/provider`,
      { provider: input.data.provider, expected_revision: input.data.expectedRevision },
      {
        missingRouteMessage: "ランナーを更新してから、プロバイダーを切り替えてください。",
      },
    );
    if (result.isErr() || result.value.status !== 200) return wire(c, result);
    const reply = providerChangeReplySchema.safeParse(result.value.body);
    if (!reply.success)
      return c.json(
        { error: { code: "internal", message: "プロバイダーの変更結果を確認できませんでした。" } },
        500,
      );
    deps.repository.discardSecretAnswersBefore(c.req.param("id"), reply.data.provider_revision);
    return c.json({
      provider: reply.data.provider,
      providerRevision: reply.data.provider_revision,
    });
  });
  app.put("/conversations/:id/workspace", async (c) => {
    const input = await body(c, switchPublicWorkspaceSchema);
    return input.success
      ? wire(c, await switchWorkspace(c.req.param("id"), input.data.worktreeId, deps, worktrees))
      : c.json({ error: invalid }, 400);
  });
  app.get("/conversations/:id", (c) =>
    deps.repository.readSnapshot(() => {
      const id = c.req.param("id");
      const conversation = deps.repository.conversation(id);
      if (!conversation) return c.json({ error: missingConversation }, 404);
      const request =
        conversation.runState === "waiting_permission"
          ? deps.repository.latestPermissionRequest(id)
          : undefined;
      const input = request?.payload.input as Record<string, unknown> | undefined;
      const wait = deps.repository.backgroundWait(id);
      const pending = deps.repository.pendingAnswers(id);
      return c.json({
        conversation,
        ...(conversation.providerSwitchBlocked === null
          ? {
              providerSwitchPreview: deps.repository.providerSwitchPreview(
                id,
                conversation.lastSeq,
              ),
            }
          : {}),
        draft: emptyDraft(deps.repository.draft(id)),
        queue: deps.repository.queue(id),
        pendingAnswers: pending
          ? { questionSeq: pending.questionSeq, answers: pending.answers }
          : null,
        pendingPermission: request
          ? {
              requestId: request.payload.request_id,
              seq: request.seq,
              toolName: request.payload.tool_name,
              summary:
                request.payload.title ??
                (typeof input?.command === "string"
                  ? input.command
                  : typeof input?.file_path === "string"
                    ? input.file_path
                    : ""),
            }
          : null,
        backgroundWait: wait ? { tasks: waitTaskViews(wait) } : null,
        statusLine: deps.repository.statusLine(id),
      });
    }),
  );
  app.get("/conversations/:id/commands", async (c) =>
    wire(
      c,
      await deps.runner.call(
        "GET",
        `/conversations/${encodeURIComponent(c.req.param("id"))}/commands`,
      ),
    ),
  );
  app.get("/conversations/:id/events", (c) => {
    const parsed = eventPageSchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: invalid }, 400);
    const id = c.req.param("id");
    const { after, limit } = parsed.data;
    const events = deps.repository.events(id, after, limit + 1);
    return c.json({
      events: events.slice(0, limit).map(({ seq, type, payload, createdAt }) => ({
        seq,
        type,
        payload,
        createdAt,
      })),
      lastSeq: deps.repository.conversation(id)!.lastSeq,
      hasMore: events.length > limit,
    });
  });
  app.post(
    "/conversations/:id/messages",
    createMessageHandler({
      receiptMetadata: true,
      now: () => deps.now(),
      runner: deps.runner,
      repository: {
        messageRetractable: (...args) => deps.repository.messageRetractable(...args),
        legacyMessageSeq: (...args) => deps.repository.legacyMessageSeq(...args),
        queueItem: (id, itemId) =>
          deps.repository.queue(id).find((item) => item.id === itemId) ?? null,
      },
      prepareAcceptance: (id, input) => prepareMessageAcceptance(id, input, deps),
    }),
  );
  app.post("/conversations/:id/messages/:clientMessageId/retract", createRetractHandler(deps));
  app.put("/conversations/:id/draft", async (c) => {
    const input = await body(c, saveConversationDraftSchema);
    return input.success
      ? respond(c, saveDraft(c.req.param("id"), input.data, deps))
      : c.json({ error: invalid }, 400);
  });
  app.patch("/conversations/:id/queue/:itemId", async (c) => {
    const input = await body(c, editableConversationContentSchema.refine(validTimelineAnchors));
    return input.success
      ? respond(c, editQueue(c.req.param("id"), c.req.param("itemId"), input.data, deps))
      : c.json({ error: invalid }, 400);
  });
  app.delete("/conversations/:id/queue/:itemId", (c) =>
    respond(c, cancelQueue(c.req.param("id"), c.req.param("itemId"), deps), 204),
  );
  app.put("/conversations/:id/answers", async (c) => {
    const input = await body(c, saveConversationAnswersSchema);
    return input.success
      ? respond(c, saveAnswers(c.req.param("id"), input.data, deps))
      : c.json({ error: invalid }, 400);
  });
  app.post("/conversations/:id/answers/send", async (c) => {
    const input = await body(c, sendConversationAnswersSchema);
    return input.success
      ? wire(c, await sendAnswers(c.req.param("id"), input.data, deps))
      : c.json({ error: invalid }, 400);
  });
  app.post("/conversations/:id/stop", async (c) => {
    const result = await deps.runner.call(
      "POST",
      `/conversations/${encodeURIComponent(c.req.param("id"))}/stop`,
    );
    if (result.isOk() && result.value.status === 409)
      return c.json({ error: { code: "conflict", message: "止める AI がありません" } }, 409);
    return result.isErr() || result.value.status >= 400
      ? wire(c, result)
      : c.json({ runState: "stopped" }, 202);
  });
  app.post("/conversations/:id/resume", async (c) =>
    wire(c, await resumeConversation(c.req.param("id"), deps)),
  );
  app.post("/conversations/:id/permissions/:requestId", async (c) => {
    const input = await body(c, permissionDecisionSchema);
    if (!input.success) return c.json({ error: invalid }, 400);
    const result = await deps.runner.call(
      "POST",
      `/conversations/${encodeURIComponent(c.req.param("id"))}/permissions/${encodeURIComponent(c.req.param("requestId"))}`,
      { behavior: input.data.decision },
    );
    return result.isErr() || result.value.status >= 400
      ? wire(c, result)
      : c.json({ runState: "working" }, 202);
  });
  app.post("/conversations/:id/images", async (c) =>
    respond(
      c,
      uploadImage(
        c.req.param("id"),
        c.req.header("content-type") ?? "",
        new Uint8Array(await c.req.arrayBuffer()),
        deps,
      ),
      201,
    ),
  );
  app.get("/conversations/:id/images/:imageId", (c) => {
    const image = readImage(c.req.param("id"), c.req.param("imageId"), deps);
    return image.isErr()
      ? respond(c, image)
      : new Response(image.value.data, {
          headers: {
            "content-type": image.value.mediaType,
            "cache-control": "private, max-age=31536000, immutable",
          },
        });
  });
  return app;
}
