import type { Handler } from "hono";
import { z } from "zod";
import {
  deliveredMessageSequenceHeader,
  deliveredMessageRetractableHeader,
  deliveredMessageSeqSchema,
  sendConversationMessageSchema,
} from "../../../../shared/conversation/api";
import { hasUnlocatedEdits, unlocatedConsultationNotice } from "../../../../shared/progress/draft";
import type { MessageDependencies } from "../domain/message-port";

const resultSchema = z.discriminatedUnion("result", [
  z.object({ result: z.literal("delivered"), seq: z.number(), duplicate: z.boolean().optional() }),
  z.object({
    result: z.literal("queued"),
    queued_id: z.string(),
    duplicate: z.boolean().optional(),
  }),
]);

export function createMessageHandler(deps: MessageDependencies): Handler {
  return async (c) => {
    const parsed = sendConversationMessageSchema.safeParse(
      await c.req.json().catch(() => undefined),
    );
    const id = c.req.param("id")!;
    if (!parsed.success)
      return c.json({ error: { code: "invalid_input", message: "入力を確認してください。" } }, 400);
    const input = parsed.data;
    if (hasUnlocatedEdits(input))
      return c.json({ error: { code: "conflict", message: unlocatedConsultationNotice } }, 409);
    const accept = deps.prepareAcceptance?.(id, input);
    const result = await deps.runner.call(
      "POST",
      `/conversations/${encodeURIComponent(id)}/messages`,
      {
        ...(input.expectedProviderRevision === undefined
          ? {}
          : { expected_provider_revision: input.expectedProviderRevision }),
        ...(deps.receiptMetadata ? { receipt_metadata: true } : {}),
        ...(input.restoreDraft === undefined ? {} : { restore_draft: input.restoreDraft }),
        ...(input.stockIds === undefined ? {} : { stock_ids: input.stockIds }),
        text: input.text,
        images: input.images,
        interrupt: input.mode === "interrupt",
        client_id: input.clientMessageId,
        origin: "developer",
        ...(input.timeline_comments === undefined
          ? {}
          : { timeline_comments: input.timeline_comments }),
        ...(input.timeline_anchors === undefined
          ? {}
          : { timeline_anchors: input.timeline_anchors }),
      },
    );
    if (result.isErr()) return c.json({ error: result.error }, 503);
    if (result.value.status >= 400)
      return Response.json(result.value.body, { status: result.value.status });
    const delivered = resultSchema.safeParse(result.value.body);
    if (!delivered.success)
      return c.json(
        {
          error: {
            code: "internal",
            message: "指示の受付結果を取得できませんでした。もう一度操作してください。",
          },
        },
        500,
      );
    accept?.(delivered.data.duplicate ?? false);
    if (delivered.data.result === "delivered") {
      const seq = delivered.data.seq;
      c.header(deliveredMessageSequenceHeader, String(seq));
      c.header(
        deliveredMessageRetractableHeader,
        String(deps.repository.messageRetractable(id, input.clientMessageId, seq, deps.now())),
      );
    }
    return c.json(
      {
        result: delivered.data.result,
        queueItem:
          delivered.data.result === "queued"
            ? deps.repository.queueItem(id, delivered.data.queued_id)
            : null,
      },
      202,
    );
  };
}

const missingExactRetraction = "ランナーが発言番号を指定する取り消しに対応していません。";

export function createRetractHandler(
  deps: Pick<MessageDependencies, "runner"> & {
    repository: Pick<MessageDependencies["repository"], "legacyMessageSeq">;
  },
): Handler {
  return async (c) => {
    const id = c.req.param("id")!;
    const clientId = c.req.param("clientMessageId")!;
    const path = `/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(clientId)}`;
    const input = deliveredMessageSeqSchema.optional().safeParse(c.req.query("seq"));
    if (!input.success)
      return c.json({ error: { code: "invalid_input", message: "入力を確認してください。" } }, 400);
    const seq = input.data;
    const legacy = () => deps.runner.call("POST", `${path}/retract`);
    let result =
      seq === undefined
        ? await legacy()
        : await deps.runner.call(
            "POST",
            `${path}/retract-record`,
            { seq },
            {
              missingRouteMessage: missingExactRetraction,
            },
          );
    if (
      seq !== undefined &&
      (result.isErr()
        ? result.error.message === missingExactRetraction
        : result.value.status === 503 &&
          z
            .object({ error: z.object({ message: z.literal(missingExactRetraction) }) })
            .safeParse(result.value.body).success)
    ) {
      if (deps.repository.legacyMessageSeq(id, clientId) !== seq)
        return c.json({ error: { code: "conflict", message: "この発言は取り消せません" } }, 409);
      result = await legacy();
    }
    if (result.isErr()) return c.json({ error: result.error }, 503);
    return Response.json(result.value.body, { status: result.value.status });
  };
}
