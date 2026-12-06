import { conflict, type ConversationRuntime } from "../../conversation/usecase/runtime";
import { rewriteRequest } from "../domain/question-guidance";
import type { RewritePort } from "../domain/rewrite-port";

function rewritable(
  runtime: ConversationRuntime,
  pendingChoices: (id: string) => number,
  id: string,
  turnEndSeq: number,
): boolean {
  const conversation = runtime.store.get(id);
  const [end, ...after] = runtime.store.events(id).filter(({ seq }) => seq >= turnEndSeq);
  return (
    conversation?.kind === "chat" &&
    conversation.closedAt === null &&
    end?.type === "turn_end" &&
    end.payload.subtype === "success" &&
    !after.some(({ type }) => type === "turn_end" || type === "user_message") &&
    conversation.runState === "idle" &&
    runtime.store.queue(id).length === 0 &&
    pendingChoices(id) === 0 &&
    conversation.backgroundTasks === 0 &&
    runtime.store.backgroundWait(id) === null
  );
}

export function createRewriteRequest(
  runtime: ConversationRuntime,
  pendingChoices: (id: string) => number,
): RewritePort {
  return {
    async request(id, turnEndSeq, questions) {
      await runtime.serial(id, () =>
        runtime.deliver(
          id,
          {
            text: rewriteRequest(questions.map(({ text }) => text)),
            images: [],
            origin: "question_rewrite",
            questionIds: questions.map(({ id }) => id),
          },
          {
            events: [],
            check: () => (rewritable(runtime, pendingChoices, id, turnEndSeq) ? null : conflict()),
          },
          { recordOpeningFailure: false },
        ),
      );
    },
  };
}
