import { objectOf } from "../activity/stage";
import { taskOpSchema, timelineEntrySchema, type Timeline, type TimelineEntry } from "./schema";
import { TaskTree, type Task } from "./timeline-tree";

export const timelineWriteTool = "mcp__sukuna__timeline_tasks";
const legacyNames = new Set(["mcp__timeline__timeline_tasks", "timeline_tasks"]);

export function isTimelineWrite(name: unknown): boolean {
  return name === timelineWriteTool || (typeof name === "string" && legacyNames.has(name));
}

export type TimelineEvent = { seq: number; type: string; payload: unknown; createdAt: number };

export function parseTimelineOps(ops: unknown) {
  return Array.isArray(ops)
    ? ops.flatMap((input) => {
        const op = taskOpSchema.safeParse(input);
        return op.success ? [op.data] : [];
      })
    : [];
}

function parseJournal(raw: unknown): TimelineEntry[] {
  return Array.isArray(raw)
    ? raw.flatMap((value) => {
        const entry = timelineEntrySchema.safeParse(value);
        if (!entry.success) return [];
        const ops = parseTimelineOps(entry.data.ops);
        return ops.length ? [{ ...entry.data, ops }] : [];
      })
    : [];
}

export function timelineJournal(
  events: readonly TimelineEvent[],
  imported?: unknown,
  seed?: unknown,
): TimelineEntry[] {
  const imports = parseJournal(imported).toSorted((a, b) => a.at - b.at);
  const inherited = parseJournal(seed);
  const calls = new Map<string, TimelineEvent>();
  const results = new Map<string, number>();
  const agents = new Map<string, Set<string>>();
  for (const event of events) {
    const payload = objectOf(event.payload);
    const id = payload.tool_use_id;
    if (event.type === "subagent_started" && typeof payload.task_id === "string") {
      for (const key of [payload.agent_tool_use_id, id]) {
        if (typeof key !== "string") continue;
        const matches = agents.get(key) ?? new Set<string>();
        matches.add(payload.task_id);
        agents.set(key, matches);
      }
    } else if (typeof id === "string") {
      if (event.type === "tool_use" && isTimelineWrite(payload.name) && !calls.has(id))
        calls.set(id, event);
      if (event.type === "tool_result" && payload.is_error === false && !results.has(id))
        results.set(id, event.seq);
    }
  }

  const legacy: { seq: number; entry: TimelineEntry }[] = [];
  const current: typeof legacy = [];
  for (const [toolUseId, call] of calls) {
    const resultSeq = results.get(toolUseId);
    if (resultSeq === undefined) continue;
    const payload = objectOf(call.payload);
    const ops = parseTimelineOps(objectOf(payload.input).ops);
    if (!ops.length) continue;
    const parent = payload.parent_tool_use_id;
    const matches = typeof parent === "string" ? agents.get(parent) : undefined;
    const agentId = matches?.size === 1 ? [...matches][0] : undefined;
    const entry = { at: call.createdAt, toolUseId, ops, ...(agentId !== undefined && { agentId }) };
    if (payload.name === timelineWriteTool) current.push({ seq: resultSeq, entry });
    else legacy.push({ seq: call.seq, entry });
  }
  const ordered = (records: typeof current) =>
    records.toSorted((a, b) => a.seq - b.seq).map(({ entry }) => entry);
  return [...inherited, ...(imports.length ? imports : ordered(legacy)), ...ordered(current)];
}

export function replayTimeline(data: {
  journal: readonly TimelineEntry[];
  reports?: Timeline["reports"];
  comments?: Timeline["comments"];
}): Timeline {
  const tree = new TaskTree();
  const history: Timeline["history"] = [];
  const started = new Map<string, number>();
  for (const entry of data.journal) {
    for (const op of entry.ops) {
      for (const { task, before: old, was, now } of tree.apply(op)) {
        if (old === undefined) started.set(task.id, entry.at);
        history.push({
          at: entry.at,
          taskId: task.id,
          title: task.title,
          from: old?.status ?? null,
          to: now.status,
          weight: task.weight,
          completedBefore: was?.parts.completed ?? 0,
          completedAfter: now.parts.completed,
          description: task.id === op.id ? (op.description ?? null) : null,
          note: task.id === op.id ? (op.note ?? null) : null,
          agentId: entry.agentId ?? null,
        });
      }
    }
  }
  const tasks = tree.tasks();
  const ordered: Task[] = [];
  const children = new Map<string | null, Task[]>();
  for (const task of tasks) {
    const siblings = children.get(task.parent) ?? [];
    siblings.push(task);
    children.set(task.parent, siblings);
  }
  const pending = (children.get(null) ?? []).toReversed();
  while (pending.length) {
    const task = pending.pop()!;
    ordered.push(task);
    pending.push(...(children.get(task.id) ?? []).toReversed());
  }
  const trees = tasks
    .filter((task) => task.parent === null)
    .map((task) => {
      const measure = tree.measure(task.id);
      return {
        id: task.id,
        title: task.title,
        ...measure,
        completed: measure.parts.completed,
        startedAt: started.get(task.id) || null,
      };
    });
  return {
    defaultTreeId:
      trees.find((tree) => tree.status === "in_progress")?.id ?? trees.at(-1)?.id ?? null,
    trees,
    tasks: ordered.map((task) => {
      const measure = tree.measure(task.id);
      const group = children.has(task.id);
      const units = group
        ? [measure.leaves.completed, measure.leaves.total]
        : (task.done ?? [task.status === "completed" ? 1 : 0, 1]);
      return { ...task, completed: measure.parts.completed, units: `${units[0]} / ${units[1]}` };
    }),
    history: history.reverse(),
    reports: (data.reports ?? []).toSorted((a, b) => b.at - a.at),
    comments: (data.comments ?? []).toSorted((a, b) => a.at - b.at),
    unresolvedComments: [],
  };
}
