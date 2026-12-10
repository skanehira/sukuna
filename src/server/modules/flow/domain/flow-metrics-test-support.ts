import {
  flowMetricsRows,
  type MetricsFixReport,
  type MetricsIssue,
  type MetricsRecord,
} from "./flow-metrics";
import type { FlowMetricsGroup } from "../../../../shared/api/flow-metrics";

export const minute = 60_000;
export const day = 86_400_000;
export type Kind = "triage" | "design" | "impl";
export type Step = { type: string; payload?: unknown; kind?: Kind; at?: number };

export const v1 = { name: "harness", version: "0.1.0", commit: "a".repeat(40), loaded: true };
export const turnPayload = (harness: object | undefined) => ({
  subtype: "success",
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  },
  cost_usd: 0,
  duration_ms: 0,
  permission_denials: 0,
  ...(harness ? { harness } : {}),
});
export const change = (
  from: string | null,
  to: string,
  cause: string,
  stopReason: string | null = null,
) => ({
  type: "state_changed",
  payload: { from, to, stopReason, detail: stopReason ? "止めた" : null, cause },
});
export const starts = {
  triage: change("draft", "triage", "confirm"),
  design: change("triage", "design", "triage_reported"),
  impl: change("ready", "implementing", "impl_started"),
};
const stopCauses: Record<string, string> = {
  question: "needs_human",
  failed: "agent_failed",
  ci_failed: "ci_failed",
  usage_limit: "agent_usage_limit",
  merge_confirm: "ready_for_merge",
  dependency_withdrawn: "dependency_withdrawn",
};
const stoppedFrom = { triage: "triage", design: "design", impl: "implementing" } as const;
export const turn = (kind: Kind, harness: object | undefined = v1): Step => ({
  kind,
  type: "turn_end",
  payload: turnPayload(harness),
});
export const begin = (kind: Kind, at?: number): Step[] => [
  { ...starts[kind], ...(at === undefined ? {} : { at }) },
  turn(kind),
];
export const stop = (kind: Kind, reason: string): Step =>
  change(stoppedFrom[kind], "stopped", stopCauses[reason]!, reason);
export const resume = (kind: Kind): Step => change("stopped", stoppedFrom[kind], "agent_resumed");
export const message = (origin: string): Step => ({
  kind: "impl",
  type: "user_message",
  payload: { text: "指示", images: [], origin },
});
export const done = (at?: number): Step[] => [
  { type: "implementation_done", payload: {}, ...(at === undefined ? {} : { at }) },
  { ...change("implementing", "done", "implementation_done"), ...(at === undefined ? {} : { at }) },
];
export const merged = (...middle: Step[]) => [...begin("impl"), ...middle, ...done()];

export function issue(steps: Step[], id = "i", number = 1, projectId = "p"): MetricsIssue {
  const events: MetricsRecord[] = [];
  const conversations = new Map<Kind, MetricsRecord[]>();
  let time = 0;
  for (const step of steps) {
    time = step.at ?? time + minute;
    const record = { type: step.type, payload: step.payload ?? {}, createdAt: time };
    if (!step.kind) {
      events.push({ ...record, seq: events.length + 1 });
      continue;
    }
    const list = conversations.get(step.kind) ?? [];
    list.push({ ...record, seq: list.length + 1 });
    conversations.set(step.kind, list);
  }
  return {
    id,
    projectId,
    number,
    events,
    conversations: [...conversations].map(([kind, records]) => ({
      id: `${id}-${kind}`,
      kind,
      events: records,
    })),
  };
}

export function rows(
  issues: MetricsIssue[],
  options: {
    now?: number;
    fixReports?: MetricsFixReport[];
    group?: FlowMetricsGroup;
    from?: number;
    to?: number;
  } = {},
) {
  return flowMetricsRows(
    { issues, fixReports: options.fixReports ?? [] },
    {
      from: options.from ?? 0,
      to: options.to ?? 1000 * day,
      now: options.now ?? 1000 * day,
      group: options.group ?? "version",
    },
  );
}
