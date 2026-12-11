import { messageRetractionWindowMs } from "../../../../shared/conversation/api";
import { startsAssistantResponse, type StoredEvent } from "../../../../shared/events";

export type UserMessageRecord = Extract<StoredEvent, { type: "user_message" }>;
export type RetractRecord = NonNullable<UserMessageRecord["payload"]["retract"]>;
export type RetractJudgement =
  | { kind: "missing" }
  | { kind: "refused"; message: string }
  | { kind: "retractable"; message: UserMessageRecord; retract: RetractRecord };

export const retractMessages = {
  notRetractable: "この発言は取り消せません",
  expired: "取り消せる時間を過ぎました",
  responded: "AI が応答を始めたので、取り消せません",
  respondedWhileStopping: "AI が応答を始めたので、取り消せません。AI を止めました",
  refusedRebuild: "取り消せませんでした。発言は AI に届いたまま、AI を止めました",
  retracted: "この発言は取り消しました",
} as const;

function retractedSeqs(events: readonly StoredEvent[]): Set<number> {
  return new Set(
    events.flatMap((event) => (event.type === "retracted" ? [event.payload.seq] : [])),
  );
}

export function responseStarted(events: readonly StoredEvent[], seq: number): boolean {
  return events.some((event) => event.seq > seq && startsAssistantResponse(event.type));
}

export function judgeRetract(
  events: readonly StoredEvent[],
  clientId: string,
  now: number,
  seq?: number,
): RetractJudgement {
  const retracted = retractedSeqs(events);
  const message = events.findLast(
    (event): event is UserMessageRecord =>
      event.type === "user_message" &&
      (seq === undefined || event.seq === seq) &&
      (event.payload.client_ids ?? []).includes(clientId),
  );
  if (!message || retracted.has(message.seq)) return { kind: "missing" };
  if (events.some((event) => event.type === "provider_changed" && event.seq > message.seq))
    return { kind: "refused", message: retractMessages.notRetractable };
  const retract = message.payload.retract;
  if (!retract) return { kind: "refused", message: retractMessages.notRetractable };
  const receipt = message.payload.client_receipts?.find((entry) => entry.client_id === clientId);
  if (now - (receipt?.received_at ?? message.createdAt) > messageRetractionWindowMs)
    return { kind: "refused", message: retractMessages.expired };
  if (responseStarted(events, message.seq))
    return { kind: "refused", message: retractMessages.responded };
  return { kind: "retractable", message, retract };
}
