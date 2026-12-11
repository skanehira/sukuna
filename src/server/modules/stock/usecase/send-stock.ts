import { err, ok } from "neverthrow";
import type { StockSendInput } from "../../../../shared/stock";
import type { StockDependencies } from "../domain/ports";

export async function sendStock(id: string, input: StockSendInput, deps: StockDependencies) {
  const attempt = deps.stockSendAttempt(id, input.clientRequestId);
  const prepared = await deps.prepareSend(id, input, attempt);
  if (prepared.isErr()) return err(prepared.error);
  const next = prepared.value;
  const result = next.status === "ready" ? await deps.send(id, next.input) : err(next.error);
  if (
    next.status === "ready" &&
    result.isErr() &&
    result.error.code !== "runner_unavailable" &&
    result.error.code !== "internal"
  )
    return result;

  const reconciled = await deps.settleSend(id, attempt, next.status === "ready" && result.isErr());
  if (reconciled.isErr()) return err(reconciled.error);
  const { recovered, reopened, stageCleared } = reconciled.value;
  if (reopened) deps.changed(id, stageCleared ? ["stage"] : []);
  return result.isErr() && recovered ? ok(recovered) : result;
}
