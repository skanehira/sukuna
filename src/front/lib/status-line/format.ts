import type { PublicStatusLine, UsageWindow, UsageWindows } from "../../../shared/status-line";

export type StatusLineInput = {
  conversation: PublicStatusLine | null;
  windows: UsageWindows | null;
  now: number;
  timeZone?: string;
};

const pad = (value: number) => String(value).padStart(2, "0");

function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds >= 3600)
    return `${Math.floor(seconds / 3600)}h${pad(Math.floor(seconds / 60) % 60)}m`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m${pad(seconds % 60)}s`;
  return `${seconds}s`;
}

const cost = (usd: number) => (usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`);

function resetTime(at: number, timeZone: string | undefined): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((value) => value.type === type)?.value ?? "";
  return `${part("month")}/${part("day")} ${part("hour")}:${part("minute")}`;
}

function usageWindow(
  label: string,
  window: UsageWindow | null,
  now: number,
  timeZone: string | undefined,
): string[] {
  if (window === null) return [];
  const reset =
    window.resetsAt !== null && window.resetsAt > now
      ? ` →${resetTime(window.resetsAt, timeZone)}`
      : "";
  return [`${label}:${Math.floor(window.percent)}%${reset}`];
}

function model(values: PublicStatusLine): string {
  const name = values.model?.split(" (")[0] ?? "";
  return [name, values.effort ?? "", values.thinking ? "think" : "", values.fast ? "fast" : ""]
    .filter((part) => part !== "")
    .join(", ");
}

export type StatusLineElement = { name: string; value: string };

export function statusLineElements({
  conversation,
  windows,
  now,
  timeZone,
}: StatusLineInput): StatusLineElement[] {
  const usage = windows
    ? [
        ...usageWindow("5h", windows.fiveHour, now, timeZone),
        ...usageWindow("7d", windows.sevenDay, now, timeZone),
      ].join(", ")
    : "";
  const elements = conversation
    ? [
        {
          name: "経過時間",
          value: conversation.apiDurationMs === null ? "" : duration(conversation.apiDurationMs),
        },
        { name: "料金", value: conversation.costUsd === null ? "" : cost(conversation.costUsd) },
        {
          name: "コンテキスト",
          value:
            conversation.contextPercent === null
              ? ""
              : `ctx:${Math.floor(conversation.contextPercent)}%`,
        },
        { name: "利用枠", value: usage },
        { name: "モデル", value: model(conversation) },
        {
          name: "セッション",
          value: conversation.sessionId === null ? "" : `sid:${conversation.sessionId.slice(0, 8)}`,
        },
      ]
    : [{ name: "利用枠", value: usage }];
  return elements.filter((element) => element.value !== "");
}

export function formatStatusLine(input: StatusLineInput): string {
  return statusLineElements(input)
    .map((element) => element.value)
    .join(" | ");
}
