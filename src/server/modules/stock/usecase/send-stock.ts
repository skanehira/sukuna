import { err, ok, type Result } from "neverthrow";
import {
  expiredStockSendMessage,
  type StockSendInput,
  type StockSendResponse,
} from "../../../../shared/stock";
import type { StockDependencies, StockError } from "../domain/ports";

type SendOutcome = {
  result: Result<StockSendResponse, StockError>;
  retry?: true;
};

export function createSendStock(deps: StockDependencies) {
  const sending = new Map<string, Promise<SendOutcome>>();
  return async (id: string, input: StockSendInput) => {
    if (input.clientRequestId === undefined) return (await attemptSend(id, input, deps)).result;
    const operationId = deps.stockSendOperationId(id, input.clientRequestId);
    const previous = sending.get(operationId);
    if (previous) {
      const outcome = await previous;
      if (!outcome.retry) return outcome.result;
    }

    let attempt = sending.get(operationId);
    if (!attempt) {
      attempt = attemptSend(id, input, deps, operationId).finally(() => {
        sending.delete(operationId);
      });
      sending.set(operationId, attempt);
    }
    return (await attempt).result;
  };
}

async function attemptSend(
  id: string,
  input: StockSendInput,
  deps: StockDependencies,
  operationId?: string,
): Promise<SendOutcome> {
  const prepared = await deps.prepareSend(id, input, operationId);
  if (prepared.isErr()) return { result: err(prepared.error) };
  const next = prepared.value;
  if (next.status === "refused") return { result: err(next.error) };
  const result = next.status === "ready" ? await deps.send(id, next.input) : null;
  if (
    result?.isErr() &&
    result.error.code !== "runner_unavailable" &&
    result.error.code !== "internal"
  )
    return { result };

  const attempt = next.status === "ready" ? next.input.attempt_id : next.attemptId;
  const reconciled = await deps.settleSend(
    id,
    attempt,
    result?.isErr() ?? false,
    result?.isOk() ? result.value : undefined,
  );
  if (reconciled.isErr()) return { result: err(reconciled.error) };
  const { recovered, reopened, stageCleared } = reconciled.value;
  if (reopened) deps.changed(id, stageCleared ? ["stage"] : []);
  if (recovered) return { result: ok(recovered) };
  if (result?.isErr()) return { result, retry: true };
  return { result: result ?? err({ code: "internal", message: expiredStockSendMessage }) };
}
