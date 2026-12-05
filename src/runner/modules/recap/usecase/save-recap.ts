import type { RecapDelta } from "../domain/turn-summary";
import type {
  AutoClosed,
  RecapConversation,
  RecapRepository,
  RecapTurn,
} from "../domain/repository";
import type { Clock } from "../../conversation/domain/clock";

type Dependencies = {
  repository: Pick<RecapRepository, "save">;
  clock: Pick<Clock, "now">;
  id: () => string;
  autoClosed: (id: string, closed: AutoClosed) => void;
};

export function saveRecap(
  deps: Dependencies,
  conversation: RecapConversation,
  turn: RecapTurn,
  summary: RecapDelta,
): void {
  const { id, reflectedSeq } = conversation;
  const closed = deps.repository.save(
    id,
    reflectedSeq,
    turn,
    {
      ...summary,
      questions: summary.questions.map((question) => ({ ...question, id: deps.id() })),
    },
    deps.clock.now(),
  );
  if (closed) deps.autoClosed(id, closed);
}
