import type { ConversationEvent } from "../events";

export type RecordedEvent = ConversationEvent & { seq: number; createdAt: number };
type Of<E extends RecordedEvent, T extends ConversationEvent["type"]> = Extract<E, { type: T }>;
export type SubagentStatus = "unknown" | "running" | "completed" | "failed" | "stopped";
export type SubagentRun<E extends RecordedEvent = RecordedEvent> = {
  start: E;
  started: Of<E, "subagent_started"> | null;
  end: Of<E, "subagent_ended"> | null;
  result: Of<E, "tool_result"> | null;
  records: E[];
  status: SubagentStatus;
};
export type Subagent<E extends RecordedEvent = RecordedEvent> = {
  id: string;
  launch: Of<E, "tool_use"> | null;
  parent: string | null;
  depth: number;
  description: string;
  subagentType: string | null;
  runs: SubagentRun<E>[];
  status: SubagentStatus;
  toolUses: number;
  startedAt: number;
  startSeq: number;
};

export function isLaunchTool(name: string): boolean {
  return name === "Agent" || name === "Task";
}

export class SubagentOwners {
  private tools = new Map<string, string | null>();
  owner(event: ConversationEvent): string | null {
    switch (event.type) {
      case "assistant_text":
        return event.payload.parent_tool_use_id;
      case "tool_use":
        this.tools.set(event.payload.tool_use_id, event.payload.parent_tool_use_id);
        return event.payload.parent_tool_use_id;
      case "tool_result":
      case "diff":
        return (
          event.payload.parent_tool_use_id ?? this.tools.get(event.payload.tool_use_id) ?? null
        );
      case "subagent_started":
      case "subagent_ended":
        return event.payload.agent_tool_use_id;
      default:
        return null;
    }
  }
}

export function isSubagentRecord(event: ConversationEvent, owner: string | null): boolean {
  return owner !== null || event.type === "subagent_started" || event.type === "subagent_ended";
}

export function recordOwners(events: readonly RecordedEvent[]): Map<number, string | null> {
  const owners = new SubagentOwners();
  return new Map(events.map((event) => [event.seq, owners.owner(event)]));
}

function stopsTasks(event: RecordedEvent): boolean {
  if (event.type === "stopped")
    return (
      event.payload.tasks_stopped === true ||
      event.payload.reason === "user" ||
      event.payload.reason === "restarted"
    );
  return event.type === "user_message" && event.payload.origin === "interrupt";
}
function isMainOutput(event: RecordedEvent): boolean {
  return (
    (event.type === "assistant_text" || event.type === "tool_use") &&
    event.payload.parent_tool_use_id === null
  );
}
function stoppedAfterFailure(events: readonly RecordedEvent[], resultSeq: number): boolean {
  const next = events.find(
    (event) => event.seq > resultSeq && (isMainOutput(event) || stopsTasks(event)),
  );
  return next !== undefined && stopsTasks(next);
}

function runStatus<E extends RecordedEvent>(
  run: Omit<SubagentRun<E>, "status">,
  events: readonly E[],
): SubagentStatus {
  if (!run.started) return "unknown";
  if (run.end) return run.end.payload.status;
  if (!run.started.payload.background && run.result) {
    if (!run.result.payload.is_error) return "completed";
    return stoppedAfterFailure(events, run.result.seq) ? "stopped" : "failed";
  }
  return events.some((event) => event.seq > run.start.seq && stopsTasks(event))
    ? "stopped"
    : "running";
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}
function firstTaskLine(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  for (const line of value.split(/\r\n?|\n/)) {
    const text = line.trim();
    if (text && !/^(?:export\s+)?[A-Z_][A-Z0-9_]*=/.test(text)) return text;
  }
}
function inputOf(launch: { payload: { input: unknown } } | null): Record<string, unknown> {
  const input = launch?.payload.input;
  return input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
}

export function collectSubagents<E extends RecordedEvent>(events: readonly E[]): Subagent<E>[] {
  const owners = recordOwners(events);
  const members = new Map<string, E[]>();
  for (const event of events) {
    const owner = owners.get(event.seq);
    if (owner === null || owner === undefined) continue;
    const records = members.get(owner);
    if (records) records.push(event);
    else members.set(owner, [event]);
  }
  const launches = new Map<string, Of<E, "tool_use">>();
  const results = new Map<string, Of<E, "tool_result">>();
  for (const event of events) {
    if (event.type === "tool_use" && isLaunchTool(event.payload.name))
      launches.set(event.payload.tool_use_id, event as Of<E, "tool_use">);
    if (event.type === "tool_result" && !results.has(event.payload.tool_use_id))
      results.set(event.payload.tool_use_id, event as Of<E, "tool_result">);
  }
  const agents = [...members].map(([id, records]): Omit<Subagent<E>, "depth"> => {
    const launch = launches.get(id) ?? null;
    const starts = records.filter(
      (event): event is Of<E, "subagent_started"> => event.type === "subagent_started",
    );
    const ends = records.filter(
      (event): event is Of<E, "subagent_ended"> => event.type === "subagent_ended",
    );
    const body = records.filter(
      (event) => event.type !== "subagent_started" && event.type !== "subagent_ended",
    );
    const heads: E[] = starts.length ? starts : [launch ?? records[0]];
    const runs = heads.map((start, index): SubagentRun<E> => {
      const next = heads[index + 1]?.seq ?? Infinity;
      const from = index === 0 ? -Infinity : start.seq;
      const inRange = (event: E) => event.seq >= from && event.seq < next;
      const started =
        start.type === "subagent_started" ? (start as Of<E, "subagent_started">) : null;
      const runId = started?.payload.run_id ?? null;
      const end =
        started === null
          ? null
          : ((runId !== null ? ends.find((event) => event.payload.run_id === runId) : undefined) ??
            ends.find(
              (event) =>
                inRange(event) &&
                event.seq > start.seq &&
                (runId === null || event.payload.run_id === null),
            ) ??
            null);
      const startedBy = started?.payload.tool_use_id ?? null;
      const run = {
        start,
        started,
        end,
        result: startedBy === null ? null : (results.get(startedBy) ?? null),
        records: body.filter(inRange),
      };
      return { ...run, status: runStatus(run, events) };
    });
    const input = inputOf(launch);
    return {
      id,
      launch,
      parent: launch ? (owners.get(launch.seq) ?? null) : null,
      description:
        firstTaskLine(input.description) ??
        firstTaskLine(starts[0]?.payload.description) ??
        firstTaskLine(starts[0]?.payload.prompt) ??
        firstTaskLine(input.prompt) ??
        "(説明なし)",
      subagentType: starts[0]?.payload.subagent_type ?? nonEmpty(input.subagent_type),
      runs,
      status: runs.at(-1)!.status,
      toolUses: body.filter((event) => event.type === "tool_use").length,
      startedAt: heads[0].createdAt,
      startSeq: heads[0].seq,
    };
  });
  const children = new Map<string | null, Omit<Subagent<E>, "depth">[]>();
  for (const agent of agents) {
    children.set(agent.parent, [...(children.get(agent.parent) ?? []), agent]);
  }
  const ordered: Subagent<E>[] = [];
  const placed = new Set<string>();
  const place = (parent: string | null, depth: number) => {
    for (const agent of (children.get(parent) ?? []).toSorted((a, b) => a.startSeq - b.startSeq)) {
      if (placed.has(agent.id)) continue;
      placed.add(agent.id);
      ordered.push({ ...agent, depth });
      place(agent.id, depth + 1);
    }
  };
  place(null, 0);
  for (const agent of agents.toSorted((a, b) => a.startSeq - b.startSeq))
    if (!placed.has(agent.id)) {
      placed.add(agent.id);
      ordered.push({ ...agent, parent: null, depth: 0 });
      place(agent.id, 1);
    }
  return ordered;
}
