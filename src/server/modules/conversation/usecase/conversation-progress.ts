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
import { replayTimeline } from "../domain/timeline/replay";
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
  const read =
    conversation.sessionId === null
      ? { file: null, readError: null }
      : await deps.timeline.read(conversation.sessionId);
  const timeline = read.file === null ? null : replayTimeline(read.file);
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
    readError: read.readError,
  };
}

export type TreeProgress = { progress: number; task: string | null; startedAt: number | null };

export async function treeProgress(
  id: string,
  deps: ProgressDependencies,
): Promise<TreeProgress | null> {
  const conversation = deps.repository.findConversation(id);
  if (conversation.isErr() || conversation.value?.sessionId == null) return null;
  const read = await deps.timeline.read(conversation.value.sessionId);
  if (read.readError !== null || read.file === null) return null;
  const timeline = replayTimeline(read.file);
  const tree = timeline.trees.find((t) => t.id === timeline.defaultTreeId);
  if (tree === undefined) return null;
  return {
    progress: tree.completed * 100,
    task: activeLeafTask(timeline.tasks, tree.id),
    startedAt: tree.startedAt,
  };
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
