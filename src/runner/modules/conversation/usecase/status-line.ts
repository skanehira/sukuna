import {
  emptyConversationStatusLine,
  type ConversationStatusLine,
} from "../../../../shared/status-line";
import type { AgentOutput } from "../domain/agent-port";
import type { ConversationStore } from "../domain/conversation-store";

export type StatusLineDeps = {
  store: Pick<ConversationStore, "statusLine" | "saveStatusLine">;
  changed(id: string): void;
};
type Init = Pick<Extract<AgentOutput, { kind: "init" }>, "modelDisplayName" | "thinking" | "fast">;
type TurnEnd = Extract<AgentOutput, { kind: "turn_end" }>;
export type ContextUsage = { model: string; tokens: number };

function update(
  deps: StatusLineDeps,
  id: string,
  patch: Partial<ConversationStatusLine>,
  announce: boolean,
): void {
  const current = deps.store.statusLine(id);
  const next = { ...(current ?? emptyConversationStatusLine), ...patch };
  const changed = current === null || JSON.stringify(current) !== JSON.stringify(next);
  if (changed) deps.store.saveStatusLine(id, next);
  if (changed || announce) deps.changed(id);
}

export function recordInitStatusLine(
  deps: StatusLineDeps,
  id: string,
  init: Init,
  sessionSaved: boolean,
): void {
  update(
    deps,
    id,
    { model: init.modelDisplayName, thinking: init.thinking, fast: init.fast },
    sessionSaved,
  );
}

function contextWindow(windows: Record<string, number>, model: string): number | undefined {
  return (
    windows[model] ?? Object.entries(windows).find(([name]) => name.split("[")[0] === model)?.[1]
  );
}

export function recordTurnStatusLine(
  deps: StatusLineDeps,
  id: string,
  turn: { end: TurnEnd; context: ContextUsage | null; effort: string | null | undefined },
): void {
  const window = turn.context
    ? contextWindow(turn.end.contextWindows, turn.context.model)
    : undefined;
  update(
    deps,
    id,
    {
      apiDurationMs: turn.end.apiDurationMs,
      costUsd: turn.end.costUsd,
      ...(turn.context && window ? { contextPercent: (turn.context.tokens * 100) / window } : {}),
      fast: turn.end.fast,
      ...(turn.effort === undefined ? {} : { effort: turn.effort }),
    },
    false,
  );
}
