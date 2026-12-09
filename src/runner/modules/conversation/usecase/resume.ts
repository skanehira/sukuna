import { err, ok, type Result } from "neverthrow";
import { unavailableRunnerError } from "../../../../shared/ipc";
import { ProjectRunBlocked, ProjectRunBusy, type Conversation } from "../domain/conversation-store";
import type { ConversationRuntime, DeliveryError, OperationError, SendInput } from "./runtime";
import { prepareAcceptance, type PreparedDelivery } from "./run-options";
import { conflict } from "./runtime";
import { withBackgroundTasksNote } from "../domain/background-tasks";

type ResumeSource = "developer" | "usage_limit" | "flow";
type ResumeChecks = {
  callerCancelled?: () => boolean;
  usageTimerCurrent?: () => boolean;
  onProjectBusy?: () => void;
};

function resumable(c: Conversation | null, by: ResumeSource): c is Conversation {
  if (c === null) return false;
  if (by === "usage_limit") return c.runState === "usage_limited" && c.closedAt === null;
  return (
    c.runState === "failed" ||
    c.runState === "usage_limited" ||
    (c.runState === "stopped" && c.stopReason === "restarted") ||
    (by === "developer" && stoppedByDeveloper(c))
  );
}
function stoppedByDeveloper(c: Conversation): boolean {
  return c.runState === "stopped" && c.stopReason === "user";
}
const removedProject = "プロジェクトの登録が解除されています";

export function resume(
  this: ConversationRuntime,
  id: string,
  by: ResumeSource = "developer",
  checks: ResumeChecks = {},
): Promise<Result<{ seq: number }, DeliveryError>> {
  if (checks.callerCancelled?.()) return Promise.resolve(err(unavailableRunnerError));
  if (this.releases.has(id)) return Promise.resolve(err(conflict()));
  return this.serial(
    id,
    async () => {
      const preflight = (): OperationError | null => {
        if (checks.callerCancelled?.()) return unavailableRunnerError;
        if (
          this.closing ||
          this.releases.has(id) ||
          checks.usageTimerCurrent?.() === false ||
          !resumable(this.store.get(id), by)
        )
          return conflict();
        return null;
      };
      const started = preflight();
      if (started) return err(started);
      const c = this.store.get(id);
      if (!c) return err(conflict());
      if (
        by !== "developer" &&
        ["triage", "design", "impl"].includes(c.kind) &&
        this.options.canResume
      ) {
        const allowed = await this.options.canResume(c);
        const afterGate = preflight();
        if (afterGate) return err(afterGate);
        if (!allowed) return err(conflict());
      }
      const input: SendInput = {
        text: withBackgroundTasksNote("中断したところから続けてください。", this.store.events(id)),
        images: [],
        origin: "resume",
      };
      if (by === "developer") {
        const allowed = await this.runOptions.allowDelivery(c, input);
        const afterGate = preflight();
        if (afterGate) return err(afterGate);
        if (allowed.isErr()) return err(allowed.error);
      }
      const prepared =
        by === "developer"
          ? await this.runOptions.prepareDelivery(c, input, "resume", checks.callerCancelled)
          : ok<PreparedDelivery>({ input });
      if (prepared.isErr()) return err(prepared.error);
      const { input: instruction, committed, rejected, release } = prepared.value;
      const sent = await this.deliver(
        id,
        instruction,
        prepareAcceptance(prepared.value, {
          events: [{ type: "resumed", payload: { by } }],
          check: preflight,
          checkBeforeCommit: () => (checks.callerCancelled?.() ? unavailableRunnerError : null),
        }),
        { includeQueued: false, checkStage: "owner", reopensAfterAcceptance: by === "developer" },
      )
        .catch((error: unknown) => {
          if (error instanceof ProjectRunBusy) checks.onProjectBusy?.();
          else if (error instanceof ProjectRunBlocked && stoppedByDeveloper(c))
            return err(conflict(removedProject));
          throw error;
        })
        .finally(() => release?.());
      if (sent.isOk()) committed?.();
      else rejected?.();
      if (sent.isErr()) return err(sent.error);
      return ok({ seq: sent.value.result === "delivered" ? sent.value.seq : 0 });
    },
    checks.callerCancelled,
  );
}
