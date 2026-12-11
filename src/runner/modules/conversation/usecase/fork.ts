import { err, type Result } from "neverthrow";
import { conflict, type ConversationRuntime, type DeliveryError } from "./runtime";
import { providerFirstThreadMessage } from "../../../../shared/conversation/provider-switch";
import { withConversationAdmission } from "./start";

export function fork(
  this: ConversationRuntime,
  id: string,
  input: { title: string; kind: "thread" },
  callerCancelled = () => false,
): Promise<Result<{ conversationId: string }, DeliveryError>> {
  return withConversationAdmission(this, id, "thread", callerCancelled, async (admitted) => {
    const revision = this.store.providerRevision(id);
    if (revision > 0 && !this.store.hasProviderTurn(id, revision))
      return err(conflict(providerFirstThreadMessage));
    if (admitted.sessionId === null) return err(conflict());
    await this.restoreWorktree(id);
    const snapshot = this.store.readTimelineSnapshot((reader) => {
      const parent = reader.get(id) ?? admitted;
      if (parent.sessionId === null) return null;
      return { parent, sessionId: parent.sessionId, timelineSeed: reader.timelinePlan(id) };
    });
    if (snapshot === null) return err(conflict());
    const { parent, sessionId, timelineSeed } = snapshot;
    const forked = await this.options.agent.fork(sessionId, {
      dir: parent.cwd,
      provider: parent.provider,
      ...(parent.codexImportTools && { codexImportTools: true }),
    });
    if (forked.isErr()) return err({ code: "internal", message: forked.error.message });
    return this.start({
      ...input,
      projectId: parent.projectId,
      cwd: parent.cwd,
      worktreeId: parent.worktreeId,
      removedWorktreeId: parent.removedWorktreeId ?? null,
      issueId: parent.issueId,
      parentConversationId: id,
      sessionId: forked.value.sessionId,
      codexImportTools: parent.codexImportTools,
      timelineSeed,
      callerCancelled,
    });
  });
}
