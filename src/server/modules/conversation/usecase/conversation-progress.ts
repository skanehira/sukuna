import { err, ok, type Result } from "neverthrow";
import { lastActionInTurn } from "../../../../shared/activity/last-action";
import { resolveStage, type ActivityEvent } from "../../../../shared/activity/stage";
import type { ProgressResponse, Timeline } from "../../../../shared/progress/schema";
import type {
  ProgressConversation,
  ProgressDependencies,
  ProgressError,
  ProgressEvent,
} from "../domain/progress-port";
import { replayTimeline } from "../../../../shared/progress/timeline-replay";
import { buildTimelineComments } from "./timeline-comments";

export async function conversationProgress(
  id: string,
  deps: ProgressDependencies,
): Promise<Result<ProgressResponse, ProgressError>> {
  const conversation = deps.repository.findConversation(id);
  if (conversation.isErr()) return err(conversation.error);
  if (conversation.value === null)
    return err({ code: "not_found", message: "会話が見つかりません。開き直してください。" });
  const events = deps.repository.conversationEvents(id);
  if (events.isErr()) return err(events.error);
  return ok(await assembleProgress(conversation.value, events.value, deps));
}

export async function assembleProgress(
  conversation: ProgressConversation,
  events: readonly ProgressEvent[],
  deps: ProgressDependencies,
  issue?: { state: string; events: readonly ActivityEvent[] },
): Promise<ProgressResponse> {
  const { turnStartedAt, ...action } = lastActionInTurn(events, conversation.cwd);
  const stage = resolveStage({
    issueState: issue?.state ?? null,
    events: issue?.events ?? [],
    turnStartedAt,
    conversation: { stage: conversation.stage, changedAt: conversation.stageChangedAt },
  });
  const read = deps.repository.readTimelineSnapshot((reader) => reader.timeline(conversation.id));
  const timeline = read.isOk() ? replayTimeline(read.value) : null;
  if (timeline !== null) {
    Object.assign(
      timeline,
      buildTimelineComments(
        [
          ...timeline.tasks,
          ...timeline.history.map(({ taskId, title }) => ({ id: taskId, title })),
        ],
        timeline.comments,
        events,
      ),
    );
  }
  return {
    conversationId: conversation.id,
    activity: conversation.runState === "working" ? { ...stage, ...action } : null,
    timeline,
    readError: read.isErr() ? read.error.message : null,
  };
}

export type TreeProgress = { progress: number; task: string | null; startedAt: number | null };

export function treeProgress(
  ids: readonly string[],
  deps: ProgressDependencies,
): Map<string, TreeProgress> {
  const plans = deps.repository.readTimelineSnapshot((reader) => reader.timelinePlans(ids));
  const progress = new Map<string, TreeProgress>();
  if (plans.isErr()) return progress;
  for (const [id, journal] of plans.value) {
    const timeline = replayTimeline({ journal });
    const tree = timeline.trees.find((t) => t.id === timeline.defaultTreeId);
    if (tree === undefined) continue;
    progress.set(id, {
      progress: tree.completed * 100,
      task: activeLeafTask(timeline.tasks, tree.id),
      startedAt: tree.startedAt,
    });
  }
  return progress;
}

function activeLeafTask(tasks: Timeline["tasks"], treeId: string): string | null {
  const inTree = new Set([treeId]);
  const parents = new Set(tasks.flatMap((task) => (task.parent === null ? [] : [task.parent])));
  for (const task of tasks) {
    if (task.parent === null || !inTree.has(task.parent)) continue;
    inTree.add(task.id);
  }
  return (
    tasks.find(
      (task) => inTree.has(task.id) && !parents.has(task.id) && task.status === "in_progress",
    )?.title ?? null
  );
}
