import type { ConversationDependencies } from "../domain/ports";
export function reopen(
  id: string,
  deps: Pick<ConversationDependencies, "repository" | "reopened" | "changed">,
): void {
  const { reopened, stageCleared } = deps.repository.transaction(() => deps.repository.reopen(id));
  if (reopened.length) deps.reopened(reopened);
  for (const cleared of stageCleared) deps.changed(cleared, ["stage"]);
}
