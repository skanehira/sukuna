import { formatProgress } from "./timeline-tree";
import type { Timeline } from "./schema";

const omitted = "（残りの行を省略しました）";
const bytes = (text: string) => new TextEncoder().encode(text).length;

export function formatTimelinePlan(timeline: Timeline, limit: number) {
  if (!timeline.tasks.length) return "計画はまだありません。";
  const selected = timeline.defaultTreeId;
  const tasks = new Map<string | null, typeof timeline.tasks>();
  for (const task of timeline.tasks) {
    const siblings = tasks.get(task.parent) ?? [];
    siblings.push(task);
    tasks.set(task.parent, siblings);
  }
  const roots = (tasks.get(null) ?? []).toSorted(
    (a, b) => Number(b.id === selected) - Number(a.id === selected),
  );
  const pending = roots.toReversed().map((task) => ({ task, depth: 0 }));
  const lines: { text: string; size: number }[] = [];
  let size = 0;
  while (pending.length) {
    const { task, depth } = pending.pop()!;
    const line = `${"  ".repeat(depth)}- ${JSON.stringify(task.title)} (ID ${JSON.stringify(task.id)}) ${task.status} ${formatProgress(task.completed)}`;
    const lineSize = bytes(line) + Number(lines.length > 0);
    if (size + lineSize > limit) {
      while (lines.length && size + 1 + bytes(omitted) > limit) size -= lines.pop()!.size;
      return [...lines.map(({ text }) => text), omitted].join("\n");
    }
    size += lineSize;
    lines.push({ text: line, size: lineSize });
    for (const child of (tasks.get(task.id) ?? []).toReversed()) {
      pending.push({ task: child, depth: depth + 1 });
    }
  }
  return lines.map(({ text }) => text).join("\n");
}
