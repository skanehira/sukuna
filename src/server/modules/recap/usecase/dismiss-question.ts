import { err, ok } from "neverthrow";
import type { RecapDependencies, RecapError } from "../domain/ports";
const questionNotFound: RecapError = {
  code: "not_found",
  message: "会話か質問が見つかりません。会話を開き直してください。",
};
const choiceQuestion: RecapError = {
  code: "invalid_input",
  message: "選択式の質問は、会話で答えてください",
};
export function dismissQuestion(id: string, questionId: string, deps: RecapDependencies) {
  return deps.repository.dismissQuestion(id, questionId).andThen((outcome) => {
    if (outcome === "missing") return err(questionNotFound);
    if (outcome === "choice") return err(choiceQuestion);
    if (outcome === "dismissed") deps.changed(id);
    return ok(undefined);
  });
}
