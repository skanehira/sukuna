import type { z } from "zod";
import type { putDecisionsSchema } from "../../../../shared/recap/api";
import { replaceDecisionItems } from "../../../../shared/recap/decision-file";
import type { DecisionSnapshot } from "../../../../shared/recap/ports";
import type { RecapContext, RecapDependencies } from "../domain/ports";
import { getContext } from "./context";
const response = (file: DecisionSnapshot, context: RecapContext) => ({
  path: file.path,
  exists: file.exists,
  hash: file.hash,
  items: file.items,
  legacy: file.legacy,
  state: context.recap.state,
});
export function getDecisions(id: string, deps: RecapDependencies) {
  return getContext(id, deps).andThen((context) =>
    deps.files
      .read({ conversationId: id, projectPath: context.projectPath }, { copy: false })
      .map((file) => response(file, context)),
  );
}
export function putDecisions(
  id: string,
  input: z.infer<typeof putDecisionsSchema>,
  deps: RecapDependencies,
) {
  return getContext(id, deps).andThen((context) =>
    deps.files
      .update(
        { conversationId: id, projectPath: context.projectPath },
        context.title,
        (content) => replaceDecisionItems(content, input.items),
        input.baseHash,
      )
      .map((file) => {
        deps.changed(id);
        return response(file, context);
      }),
  );
}
