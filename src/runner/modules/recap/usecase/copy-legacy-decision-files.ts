import type { DecisionFileStore, RecapError } from "../../../../shared/recap/ports";
import type { RecapRepository } from "../domain/repository";

export async function copyLegacyDecisionFiles(deps: {
  repository: Pick<RecapRepository, "copyTargets">;
  files: Pick<DecisionFileStore, "copyLegacy">;
  failure: (id: string, error: RecapError) => void;
  next: () => Promise<void>;
  signal: AbortSignal;
}): Promise<void> {
  for (const { id, path } of deps.repository.copyTargets()) {
    await deps.next();
    if (deps.signal.aborted) return;
    const copied = deps.files.copyLegacy({ conversationId: id, projectPath: path });
    if (copied.isErr()) deps.failure(id, copied.error);
  }
}
