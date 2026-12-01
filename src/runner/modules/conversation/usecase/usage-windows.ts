import { err } from "neverthrow";
import type { UsageWindow, UsageWindows } from "../../../../shared/status-line";
import type { AgentSession, UsageWindowAnswer } from "../domain/agent-port";
import type { Clock } from "../domain/clock";
import type { ConversationStore } from "../domain/conversation-store";

export const USAGE_QUERY_INTERVAL_MS = 60_000;
export type UsageWindowsDeps = {
  store: Pick<ConversationStore, "usageWindows" | "saveUsageWindows">;
  clock: Pick<Clock, "now">;
  changed(windows: UsageWindows): void;
};
export type UsageWindowsChange = { fiveHour?: UsageWindow | null; sevenDay?: UsageWindow | null };

export function updateUsageWindows(deps: UsageWindowsDeps, change: UsageWindowsChange): void {
  const current = deps.store.usageWindows();
  const fiveHour = change.fiveHour === undefined ? (current?.fiveHour ?? null) : change.fiveHour;
  const sevenDay = change.sevenDay === undefined ? (current?.sevenDay ?? null) : change.sevenDay;
  if (
    current &&
    JSON.stringify([current.fiveHour, current.sevenDay]) === JSON.stringify([fiveHour, sevenDay])
  )
    return;
  const next = { fiveHour, sevenDay, observedAt: deps.clock.now() };
  deps.store.saveUsageWindows(next);
  deps.changed(next);
}

const answeredWindow = (window: UsageWindowAnswer): UsageWindow | null | undefined => {
  if (window === null) return null;
  if (window.percent === null) return undefined;
  return { percent: window.percent, resetsAt: window.resetsAt };
};

export class UsageWindowsQuery {
  private deps: UsageWindowsDeps;
  private lastQueriedAt: number | null = null;
  constructor(deps: UsageWindowsDeps) {
    this.deps = deps;
  }
  async afterTurn(
    session: Pick<AgentSession, "usageWindows">,
    warn: (message: string, error: unknown) => void,
  ): Promise<void> {
    const now = this.deps.clock.now();
    if (this.lastQueriedAt !== null && now - this.lastQueriedAt < USAGE_QUERY_INTERVAL_MS) return;
    this.lastQueriedAt = now;
    const result = await session
      .usageWindows()
      .catch((error: unknown) =>
        err({ message: error instanceof Error ? error.message : String(error) }),
      );
    if (result.isErr()) {
      warn("利用量を問い合わせられませんでした。", result.error.message);
      return;
    }
    if (!result.value.available) return;
    updateUsageWindows(this.deps, {
      fiveHour: answeredWindow(result.value.fiveHour),
      sevenDay: answeredWindow(result.value.sevenDay),
    });
  }
}
