import { joinDraftContent } from "../../../../shared/progress/draft";
import { inputContent, withSuffix } from "./accepted-delivery";
import { prepareAcceptance } from "./run-options";
import { sameDraftReceipt } from "../../../../shared/conversation/api";
import { err, ok, type Result } from "neverthrow";
import type {
  ConversationRuntime,
  DeliveryError,
  InputAcceptance,
  OperationError,
} from "./runtime";
import type { ProjectRunReservation, SendResult } from "../domain/conversation-store";
import type { SendInput } from "./runtime";
import { activeStates, callerInputAcceptance, conflict, InputRefused } from "./runtime";
import {
  providerFirstPromptMessage,
  staleProviderMessage,
} from "../../../../shared/conversation/provider-switch";
import { providerCommandBlocked } from "./switch-provider";
import { retractMessages } from "../domain/retract";

function retractedResend(runtime: ConversationRuntime, id: string, input: SendInput) {
  return input.clientId !== undefined && runtime.store.retractedClient(id, input.clientId)
    ? conflict(retractMessages.retracted)
    : null;
}
export function send(
  this: ConversationRuntime,
  id: string,
  input: SendInput,
  accepted?: (fresh: boolean) => void,
  projectRun?: ProjectRunReservation,
  callerCancelled?: () => boolean,
): Promise<Result<SendResult, DeliveryError>> {
  const resent = retractedResend(this, id, input);
  if (resent) return Promise.resolve(err(resent));
  if (this.releases.has(id)) {
    if (input.clientId) {
      const prior = this.store.duplicate(id, input.clientId, this.options.clock.now() - 600000);
      if (prior) {
        accepted?.(false);
        return Promise.resolve(ok(prior));
      }
    }
    return Promise.resolve(err(conflict()));
  }
  const acceptance = callerInputAcceptance(callerCancelled);
  return this.serial(
    id,
    () => sendUnlocked.call(this, id, input, acceptance, accepted, projectRun),
    callerCancelled,
  );
}
export async function sendUnlocked(
  this: ConversationRuntime,
  id: string,
  input: SendInput,
  acceptance?: InputAcceptance,
  accepted?: (fresh: boolean) => void,
  projectRun?: ProjectRunReservation,
): Promise<Result<SendResult, DeliveryError>> {
  let c = this.store.get(id);
  if (!c) return err({ code: "not_found", message: "会話が見つかりません。" });
  if (this.closing) return err(conflict());
  const resent = retractedResend(this, id, input);
  if (resent) return err(resent);
  if (input.clientId) {
    const prior = this.store.duplicate(id, input.clientId, this.options.clock.now() - 600000);
    if (prior) {
      accepted?.(false);
      return ok(prior);
    }
  }
  if (
    (input.expectedProviderRevision ?? 0) !== this.store.providerRevision(id) &&
    input.origin === "developer"
  )
    return err(conflict(staleProviderMessage));
  const change = input.restoreDraft;
  if (change) {
    const { text, images } = input;
    const previous = acceptance;
    const restored = () => this.store.cancelledInstruction(id, change.queuedId, text, images);
    const context = restored();
    const changed = conflict(
      "別の端末で書きかけが変わりました。預け直す前の書きかけを残しました。",
    );
    if (context === null) return err(changed);
    if (context)
      input = { ...input, deliveryContext: { ...context, original: inputContent(input) } };
    acceptance = {
      ...previous,
      events: previous?.events ?? [],
      check: () =>
        previous?.check?.() ??
        (sameDraftReceipt(this.store.draft(id), change.expected) &&
        JSON.stringify(context) === JSON.stringify(restored())
          ? null
          : changed),
      before: () => {
        previous?.before?.();
        this.store.writeDraft(id, change.replacement);
        this.store.clearCancelledInstruction(id);
      },
    };
  }
  if (providerCommandBlocked(this, id, input.text))
    return err(conflict(providerFirstPromptMessage));
  const allowed = await this.runOptions.allowDelivery(c, input);
  const refused = acceptance?.check?.();
  if (refused) return err(refused);
  if (allowed.isErr()) return err(allowed.error);
  c = this.store.get(id);
  if (!c) return err({ code: "not_found", message: "会話が見つかりません。" });
  if (this.closing) return err(conflict());
  const hasMessage = input.text.length > 0 || input.images.length > 0;
  if (!hasMessage && !input.stockIds?.length && this.store.queue(id).length === 0)
    return err({ code: "invalid_input", message: "入力を確認してください。" });
  if (input.stockIds?.length) {
    const batch = await this.runOptions.prepareStockBatch(c, input.stockIds);
    if (batch.isErr()) return err(batch.error);
    const original = inputContent(input);
    const formatted = joinDraftContent({ text: batch.value.text, images: [] }, original);
    const offset = formatted.text.length - original.text.length;
    const ranges = input.deliveryContext?.originalRanges ?? [{ from: 0, to: original.text.length }];
    input = {
      ...input,
      text: formatted.text,
      timelineAnchors: formatted.timeline_anchors,
      deliveryContext: {
        stockIds: batch.value.ids,
        original,
        handoffSource: input.deliveryContext?.handoffSource,
        originalRanges: ranges.map(({ from, to }) => ({ from: from + offset, to: to + offset })),
      },
    };
    const previous = acceptance;
    acceptance = {
      ...previous,
      events: previous?.events ?? [],
      check: () => previous?.check?.() ?? batch.value.check(),
      before: () => {
        previous?.before?.();
        batch.value.commit();
      },
    };
  }
  const hasStocks = Boolean(input.deliveryContext?.stockIds?.length);
  const rejection =
    input.origin === "developer"
      ? this.runOptions.rejectReviewedDesign(c, input, acceptance)
      : undefined;
  if (rejection) {
    const result = await rejection;
    if (result.isOk()) {
      if (input.restoreDraft) this.partsChanged(id, ["draft"]);
      if (hasStocks) this.partsChanged(id, ["stock"]);
      accepted?.(true);
    }
    return result;
  }
  if (activeStates.includes(c.runState) && !input.interrupt) {
    for (const imageId of input.images) {
      const image = this.options.images.read(id, imageId);
      if (image.isErr()) return err(image.error);
    }
    const queue = this.store.queue(id);
    const queuedId = this.options.id();
    const prepared = this.runOptions.prepareQueue(c, input, () => Boolean(acceptance?.check?.()), [
      queuedId,
    ]);
    if (prepared.isErr()) return err(prepared.error);
    const { suffix } = prepared.value;
    const queued = suffix ? withSuffix(input, suffix) : input;
    try {
      this.record(
        id,
        (acceptance?.events ?? []).map((event) =>
          event.type === "answer"
            ? { ...event, payload: { ...event.payload, queued_id: queuedId } }
            : event,
        ),
        () => {
          const refused = acceptance?.check?.();
          if (refused) throw new InputRefused(refused);
          acceptance?.before?.();
          prepared.value.before?.();
          this.store.enqueue({
            id: queuedId,
            conversationId: id,
            text: queued.text,
            images: input.images,
            ...(input.timelineComments === undefined
              ? {}
              : { timelineComments: input.timelineComments }),
            ...(input.timelineAnchors === undefined
              ? {}
              : { timelineAnchors: input.timelineAnchors }),
            position: (queue.at(-1)?.position ?? 0) + 1,
            deliveryContext: queued.deliveryContext,
            clientId: input.clientId ?? null,
            createdAt: this.options.clock.now(),
          });
        },
        undefined,
        () => {
          const refused = acceptance?.checkBeforeCommit?.();
          if (refused) throw new InputRefused(refused);
        },
      );
    } catch (error) {
      prepared.value.rejected?.();
      throw error;
    }
    prepared.value.committed?.();
    this.partsChanged(id, [
      "queue",
      ...(input.restoreDraft ? ["draft" as const] : []),
      ...(hasStocks ? ["stock" as const] : []),
    ]);
    accepted?.(true);
    return ok({ result: "queued", queuedId });
  }
  let preparationRefusal: OperationError | undefined;
  const prepared = await this.runOptions.prepareDelivery(c, input, "message", () => {
    const refused = acceptance?.check?.();
    if (refused) preparationRefusal = refused;
    return Boolean(refused);
  });
  if (prepared.isErr()) {
    if (prepared.error.code === "runner_unavailable" && preparationRefusal)
      return err(acceptance?.checkBeforeCommit?.() ?? preparationRefusal);
    return err(prepared.error);
  }
  const { input: instruction, committed, rejected, release, prefix, suffix } = prepared.value;
  try {
    const delivered = await this.deliver(
      id,
      {
        ...instruction,
        origin:
          instruction.interrupt && activeStates.includes(c.runState)
            ? "interrupt"
            : instruction.origin,
      },
      prepareAcceptance(prepared.value, acceptance),
      {
        interrupt: activeStates.includes(c.runState),
        projectRun,
        prefix,
        suffix,
        checkStage: "owner",
        retractable:
          (c.kind === "chat" || c.kind === "thread") &&
          input.origin === "developer" &&
          input.clientId !== undefined &&
          !input.interrupt &&
          !hasStocks,
      },
    );
    if (delivered.isOk()) {
      committed?.();
      if (input.restoreDraft) this.partsChanged(id, ["draft"]);
      if (hasStocks) this.partsChanged(id, ["stock"]);
      accepted?.(true);
    } else rejected?.();
    return delivered;
  } finally {
    release?.();
  }
}
