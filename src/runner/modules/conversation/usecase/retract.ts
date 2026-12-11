import { err, ok, type Result } from "neverthrow";
import type { ConversationDraft } from "../../../../shared/conversation/api";
import { joinDraftContent } from "../../../../shared/progress/draft";
import {
  judgeRetract,
  responseStarted,
  retractMessages,
  type RetractRecord,
  type UserMessageRecord,
} from "../domain/retract";
import { conflict, type ConversationRuntime, type OperationError } from "./runtime";

const imageIdOf = (path: string) => path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");

export function retract(
  this: ConversationRuntime,
  id: string,
  clientId: string,
  callerCancelled?: () => boolean,
  seq?: number,
): Promise<Result<{ draft: ConversationDraft | null }, OperationError>> {
  return this.serial(
    id,
    async () => {
      if (!this.store.get(id)) return err({ code: "not_found", message: "会話が見つかりません。" });
      const judged = judgeRetract(this.store.events(id), clientId, this.options.clock.now(), seq);
      if (judged.kind === "missing")
        return err({ code: "not_found", message: "取り消す発言がありません。" });
      if (judged.kind === "refused") return err(conflict(judged.message));
      const { message, retract: record } = judged;
      const running = this.executions.get(id);
      if (running?.turnActive && running.startSeq === message.seq) {
        running.retracting = message.seq;
        await this.waitPromptStarted(running, record.sdk_uuid);
        await this.interrupt(id, "user");
      }
      const events = this.store.events(id);
      if (responseStarted(events, message.seq))
        return err(conflict(retractMessages.respondedWhileStopping));
      try {
        const latest = events.find(
          (event) => event.type === "user_message" && event.seq === message.seq,
        );
        const rebuild =
          latest?.type === "user_message" ? (latest.payload.retract ?? record) : record;
        return await rebuildAndRecord(this, id, clientId, message, rebuild);
      } catch (error) {
        this.record(id, [{ type: "stopped", payload: { reason: "user" } }]);
        throw error;
      }
    },
    callerCancelled,
  );
}

async function rebuildAndRecord(
  runtime: ConversationRuntime,
  id: string,
  clientId: string,
  message: UserMessageRecord,
  record: RetractRecord,
): Promise<Result<{ draft: ConversationDraft | null }, OperationError>> {
  const current = runtime.executions.get(id);
  if (current) await runtime.closeExecution(id, current);
  const c = runtime.store.get(id);
  if (!c) return err({ code: "not_found", message: "会話が見つかりません。" });
  if (!record.first && record.resume_at !== null) {
    const rebuilt = runtime.openExecution(c, {
      sessionAt: record.resume_at,
      ...(record.turn_id === undefined ? {} : { turnId: record.turn_id }),
      dropsTurn: record.sdk_uuid,
    });
    const initialized = (await rebuilt.session.initialized?.()) ?? ok(undefined);
    if (initialized.isErr()) {
      await runtime.closeExecution(id, rebuilt);
      runtime.openExecution(c, null);
      runtime.record(id, [{ type: "stopped", payload: { reason: "user" } }]);
      return err(conflict(retractMessages.refusedRebuild));
    }
  }
  runtime.record(
    id,
    [{ type: "retracted", payload: { seq: message.seq, client_id: clientId } }],
    () => {
      if (record.first) runtime.store.forgetSession(id, runtime.store.providerRevision(id) > 0);
      restoreDraft(runtime, id, message, clientId);
    },
  );
  const restored = runtime.store.get(id);
  if (restored?.runState === "usage_limited") runtime.scheduleUsageResume(id);
  runtime.partsChanged(id, ["draft"]);
  return ok({ draft: runtime.store.draft(id) });
}

function restoreDraft(
  runtime: ConversationRuntime,
  id: string,
  message: UserMessageRecord,
  clientId: string,
) {
  const previous = runtime.store.draft(id);
  runtime.store.writeDraft(id, {
    ...joinDraftContent(previous ?? { text: "", images: [] }, {
      text: message.payload.text,
      images: message.payload.images.map(({ path }) => imageIdOf(path)),
    }),
    updatedAt: runtime.options.clock.now(),
    updatedBy: previous?.updatedBy ?? clientId,
  });
}
