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
  autoClosed: (id: string, closed: AutoClosed) => void;
};

export function saveRecap(
  deps: Dependencies,
  conversation: RecapConversation,
  turn: RecapTurn,
  summary: Parameters<RecapRepository["save"]>[3],
): void {
  const { id, reflectedSeq } = conversation;
  const closed = deps.repository.save(id, reflectedSeq, turn, summary, deps.clock.now());
  if (closed) deps.autoClosed(id, closed);
}
