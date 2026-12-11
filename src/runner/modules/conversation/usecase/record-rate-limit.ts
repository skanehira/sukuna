import type { UsageWindowsAnswer } from "../domain/agent-port";
import type { Provider } from "../../../../shared/provider";
import type { ConversationStore } from "../domain/conversation-store";
import type { RateLimit } from "../domain/stop-reason";
import { answeredWindow, updateUsageWindows, type UsageWindowsDeps } from "./usage-windows";
export function recordRateLimit(store: ConversationStore, rate: RateLimit, now: number): void {
  store.saveRateLimit({
    status: rate.status,
    resetsAt: rate.resetsAt === null ? null : rate.resetsAt * 1000,
    overageStatus: rate.overageStatus,
    observedAt: now,
  });
}
const windowKeys = { five_hour: "fiveHour", seven_day: "sevenDay" } as const;
export function recordRateLimitWindow(
  deps: UsageWindowsDeps,
  provider: Provider,
  rate: { rateLimitType: string | null; utilization: number | null; resetsAt: number | null },
): void {
  const key =
    rate.rateLimitType === "five_hour" || rate.rateLimitType === "seven_day"
      ? windowKeys[rate.rateLimitType]
      : null;
  if (key === null || rate.utilization === null) return;
  updateUsageWindows(deps, provider, {
    [key]: {
      percent: rate.utilization * 100,
      resetsAt:
        rate.resetsAt === null
          ? (deps.store.usageWindows(provider)?.[key]?.resetsAt ?? null)
          : rate.resetsAt * 1000,
    },
  });
}

export function recordUsageWindowsEvent(
  deps: UsageWindowsDeps,
  provider: Provider,
  windows: Omit<UsageWindowsAnswer, "available">,
): void {
  updateUsageWindows(
    deps,
    provider,
    {
      fiveHour: answeredWindow(windows.fiveHour),
      sevenDay: answeredWindow(windows.sevenDay),
    },
    windows.observation,
  );
}
