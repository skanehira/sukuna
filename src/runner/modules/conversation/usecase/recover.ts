import type { ConversationRuntime } from "./runtime";
export function recover(runtime: ConversationRuntime): void {
  runtime.store.clearReleaseReservations();
  runtime.store.recoverAccepted();
  for (const c of runtime.store.list()) {
    if (
      ["working", "waiting_answer", "waiting_permission"].includes(c.runState) ||
      (c.runState === "idle" && c.backgroundTasks > 0)
    )
      runtime.record(c.id, [
        {
          type: "stopped",
          payload: {
            reason: "restarted",
            previous_run_state: c.runState,
            ...(c.backgroundTasks > 0 ? { background_tasks: c.backgroundTasks } : {}),
          },
        },
      ]);
    if (c.backgroundTasks > 0) runtime.forgetBackgroundTasks(c.id);
    if (c.runState === "usage_limited") {
      const parent = c.parentConversationId ? runtime.store.get(c.parentConversationId) : null;
      if (parent?.closedAt == null) runtime.scheduleUsageResume(c.id);
    }
  }
}
