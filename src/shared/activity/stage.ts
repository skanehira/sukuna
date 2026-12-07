export const STAGE_LABELS = {
  reply: "応答",
  triage: "精査",
  design: "設計",
  implement: "実装",
  review: "レビュー",
  pr: "PR",
  ci: "CI 待ち",
  merge: "merge",
} as const;
export type Stage = keyof typeof STAGE_LABELS;
export type ActivityEvent = { type: string; payload: unknown; createdAt: number };
export const conversationStages = [
  "reply",
  "design",
  "implement",
  "review",
  "pr",
  "ci",
  "merge",
] as const;
export type ConversationStage = (typeof conversationStages)[number];
export type StageCategory = "reply" | "design" | "implement";
export type ConversationStageRecord = {
  stage: ConversationStage | null;
  changedAt: number | null;
};

export function stageCategory(stage: ConversationStage | null): StageCategory {
  if (stage === null || stage === "reply") return "reply";
  return stage === "design" ? "design" : "implement";
}

export function resolveStage(input: {
  issueState: string | null;
  events: readonly ActivityEvent[];
  turnStartedAt: number;
  conversation?: ConversationStageRecord;
}): { stage: Stage; stageLabel: string; stageStartedAt: number } {
  const { issueState, events, turnStartedAt, conversation } = input;
  const changes = events.filter((event) => event.type === "state_changed");
  const entered = changes.findLast((event) => objectOf(event.payload).to === issueState);
  const enteredAt = entered?.createdAt ?? turnStartedAt;
  let stage: Stage = "reply";
  let stageStartedAt = turnStartedAt;
  if (conversation?.stage && conversation.stage !== "reply" && conversation.changedAt !== null) {
    stage = conversation.stage;
    stageStartedAt = conversation.changedAt;
  } else if (issueState === "triage" || issueState === "design") {
    stage = issueState;
    stageStartedAt = enteredAt;
  } else if (issueState === "implementing") {
    const last = events.findLast(
      (event) =>
        event.type === "stage_changed" && isImplementationStage(objectOf(event.payload).stage),
    );
    const value = objectOf(last?.payload).stage;
    stage = isImplementationStage(value) ? value : "implement";
    stageStartedAt = Math.max(enteredAt, last?.createdAt ?? 0);
  }
  return { stage, stageLabel: STAGE_LABELS[stage], stageStartedAt };
}

function isImplementationStage(
  value: unknown,
): value is "implement" | "review" | "pr" | "ci" | "merge" {
  return (
    value === "implement" ||
    value === "review" ||
    value === "pr" ||
    value === "ci" ||
    value === "merge"
  );
}

export function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export function formatStageElapsed(startedAt: number, clock: { now(): number }): string {
  const minutes = Math.max(0, Math.floor((clock.now() - startedAt) / 60000));
  if (minutes === 0) return "1分未満";
  if (minutes < 60) return `${minutes}分`;
  return `${Math.floor(minutes / 60)}時間${minutes % 60}分`;
}

export function formatTurnElapsed(startedAt: number, clock: { now(): number }): string {
  const seconds = Math.max(0, Math.floor((clock.now() - startedAt) / 1000));
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}分${seconds % 60}秒`;
  return `${Math.floor(minutes / 60)}時間${minutes % 60}分`;
}

export function formatOutputTokens(tokens: number): string {
  if (tokens < 1000) return `${tokens}`;
  const [unit, suffix] = tokens < 1_000_000 ? [100, "k"] : [100_000, "M"];
  const tenths = Math.floor(tokens / unit);
  return `${Math.floor(tenths / 10)}.${tenths % 10}${suffix}`;
}
