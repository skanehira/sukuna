import { useSyncExternalStore } from "react";
import type { PublicStatusLine, UsageWindows } from "../../../shared/status-line";
import { usageWindowsSchema } from "../../../shared/status-line";
import type { ServerMessage } from "../../../shared/ws";
import { formatStatusLine } from "./format";

export type StatusLineValues = {
  conversation: PublicStatusLine | null;
  windows: UsageWindows | null;
  now: number;
};
export type StatusLineSource = {
  subscribe(this: void, listener: () => void): () => void;
  snapshot(this: void): StatusLineValues;
  timeZone?: string;
};

const longestTimerDelayMs = 2 ** 31 - 1;

function nextReset(windows: UsageWindows | null, now: number): number | null {
  const upcoming = [windows?.fiveHour?.resetsAt, windows?.sevenDay?.resetsAt].filter(
    (at): at is number => typeof at === "number" && at > now,
  );
  return upcoming.length === 0 ? null : Math.min(...upcoming);
}

export function createStatusLineSource(deps: {
  conversation: {
    subscribe(this: void, listener: () => void): () => void;
    snapshot(this: void): PublicStatusLine | null;
  };
  subscribeApp(this: void, receive: (message?: ServerMessage) => void): () => void;
  fetchWindows(this: void): Promise<UsageWindows | null>;
  now(this: void): number;
  schedule(this: void, run: () => void, ms: number): () => void;
  timeZone?: string;
}): StatusLineSource & { start(this: void): () => void } {
  const listeners = new Set<() => void>();
  let windows: UsageWindows | null = null;
  let now = deps.now();
  let values: StatusLineValues = { conversation: null, windows: null, now };
  let cancelTimer = () => {};
  const refresh = () => {
    cancelTimer();
    now = deps.now();
    const at = nextReset(windows, now);
    if (at !== null) cancelTimer = deps.schedule(refresh, Math.min(at - now, longestTimerDelayMs));
    listeners.forEach((listener) => listener());
  };
  const setWindows = (next: UsageWindows | null) => {
    windows = next;
    refresh();
  };
  const read = () => {
    void deps.fetchWindows().then(setWindows, () => {});
  };
  return {
    ...(deps.timeZone === undefined ? {} : { timeZone: deps.timeZone }),
    subscribe(listener) {
      listeners.add(listener);
      const stop = deps.conversation.subscribe(listener);
      return () => {
        listeners.delete(listener);
        stop();
      };
    },
    snapshot() {
      const conversation = deps.conversation.snapshot();
      if (values.conversation !== conversation || values.windows !== windows || values.now !== now)
        values = { conversation, windows, now };
      return values;
    },
    start() {
      const stop = deps.subscribeApp((message) => {
        if (!message) read();
        else if (message.type === "usage_windows") {
          const parsed = usageWindowsSchema.safeParse(message.payload);
          if (parsed.success) setWindows(parsed.data);
        }
      });
      read();
      return () => {
        cancelTimer();
        stop();
      };
    },
  };
}

const noValues: StatusLineValues = { conversation: null, windows: null, now: 0 };
const none: StatusLineSource = {
  subscribe: () => () => {},
  snapshot: () => noValues,
};

export function useStatusLine(source: StatusLineSource = none): string {
  const values = useSyncExternalStore(source.subscribe, source.snapshot, source.snapshot);
  return formatStatusLine({
    ...values,
    ...(source.timeZone === undefined ? {} : { timeZone: source.timeZone }),
  });
}
