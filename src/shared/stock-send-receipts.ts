import { and, eq, sql } from "drizzle-orm";
import type { OpenedDatabase } from "./db/open";
import { settings } from "./db/schema";
import { isRetryableStockSendAttempt, unavailableRunnerError } from "./ipc";
import type { StockSendInput, StockSendResponse } from "./stock";

type Storage = Pick<OpenedDatabase["db"], "select" | "insert" | "update" | "delete" | "get">;
type QuestionResult = StockSendResponse["questions"][number];
type InstructionReceipt = {
  instructions: StockSendResponse["instructions"];
  closedAt: number | null;
};
type Selection = Required<Pick<StockSendInput, "kinds" | "stockIds" | "expectedProviderRevision">>;
type Plan = {
  conversationId: string;
  cancelled: boolean;
  expiresAt: number;
};
type Outcome = (
  | { kind: "instructions"; accepted: InstructionReceipt }
  | { kind: "question"; accepted: QuestionResult }
  | { kind: "complete"; accepted: StockSendResponse }
) & { expiresAt: number };

const scope = "runner-stock-send:";
const retainForMs = 60_000;

export function stockSendReceipt(db: Storage, attemptId: string, conversationId: string) {
  const key = scope + attemptId;
  const outcomePrefix = key + ":outcome:";
  const questionKey = key + ":questions";
  const selectionKey = key + ":selection";
  const operationKey = "runner-stock-operation:" + attemptId;
  const now = sql`unixepoch('subsec') * 1000`;
  const prune = () =>
    db
      .delete(settings)
      .where(
        and(
          sql`${settings.key} GLOB ${scope + "*"}`,
          sql`json_extract(${settings.value}, '$.expiresAt') <= ${now}`,
        ),
      )
      .run();
  const expiresAt = () =>
    db.get<{ expiresAt: number }>(sql`SELECT ${now} + ${retainForMs} AS expiresAt`)!.expiresAt;
  const value = (key: string) =>
    db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get()?.value;
  const activeValue = (key: string) =>
    db
      .select({ value: settings.value })
      .from(settings)
      .where(
        and(eq(settings.key, key), sql`json_extract(${settings.value}, '$.expiresAt') > ${now}`),
      )
      .get()?.value;
  const plan = () => activeValue(key) as Plan | undefined;
  const selection = () => activeValue(selectionKey) as Selection | undefined;
  const selectionExpired = () =>
    isRetryableStockSendAttempt(attemptId) &&
    ((value(key) !== undefined && plan() === undefined) ||
      (value(operationKey) !== undefined && selection() === undefined));
  const insertPlan = (planExpiresAt: number, cancelled: boolean) =>
    db
      .insert(settings)
      .values({
        key,
        value: { conversationId, cancelled, expiresAt: planExpiresAt } satisfies Plan,
      })
      .onConflictDoNothing()
      .run().changes === 1;
  const isActive = () => {
    const value = plan();
    return value?.conversationId === conversationId && !value.cancelled;
  };
  const record = (
    suffix: string,
    value:
      | Omit<Extract<Outcome, { kind: "instructions" }>, "expiresAt">
      | Omit<Extract<Outcome, { kind: "question" }>, "expiresAt">
      | Omit<Extract<Outcome, { kind: "complete" }>, "expiresAt">,
  ) => {
    const active = plan();
    if (active?.conversationId !== conversationId || active.cancelled)
      throw new Error("ストック送信の受付が終わりました。");
    db.insert(settings)
      .values({
        key: outcomePrefix + suffix,
        value: { ...value, expiresAt: active.expiresAt } satisfies Outcome,
      })
      .run();
  };

  const outcomes = sql`${settings.key} GLOB ${outcomePrefix + "*"}`;
  const readOutcomes = () =>
    db.select({ value: settings.value }).from(settings).where(outcomes).all();
  const hasAcceptedOutcome = () =>
    readOutcomes().some(({ value }) => {
      const result = value as Outcome;
      return result.kind !== "question" || result.accepted.ok;
    });

  return {
    selectStock(select: () => Selection): Selection | null {
      if (selectionExpired()) return null;
      const saved = selection();
      if (saved) return saved;
      const selected = select();
      db.insert(settings)
        .values([
          { key: operationKey, value: conversationId },
          { key: selectionKey, value: { ...selected, expiresAt: expiresAt() } },
        ])
        .run();
      return selected;
    },
    selectionExpired,
    start(questionIds: string[]) {
      if (selectionExpired()) return false;
      prune();
      const planExpiresAt = expiresAt();
      if (!insertPlan(planExpiresAt, false)) {
        const previous = plan();
        if (
          !isRetryableStockSendAttempt(attemptId) ||
          previous?.conversationId !== conversationId ||
          !previous.cancelled ||
          hasAcceptedOutcome()
        )
          return false;
        db.update(settings)
          .set({
            value: { conversationId, cancelled: false, expiresAt: planExpiresAt } satisfies Plan,
          })
          .where(eq(settings.key, key))
          .run();
        db.delete(settings).where(eq(settings.key, questionKey)).run();
        db.delete(settings).where(outcomes).run();
      }
      db.insert(settings)
        .values({
          key: questionKey,
          value: { questionIds, expiresAt: planExpiresAt },
        })
        .run();
      return true;
    },
    isActive,
    instructions(instructions: StockSendResponse["instructions"], closedAt: number | null) {
      record("instructions", { kind: "instructions", accepted: { instructions, closedAt } });
    },
    question(accepted: QuestionResult) {
      record("question:" + accepted.stockId, { kind: "question", accepted });
    },
    complete(response: StockSendResponse) {
      record("complete", { kind: "complete", accepted: response });
    },
    settle(cancel: boolean) {
      const savedPlan = plan();
      if (!savedPlan) {
        if (cancel && !selectionExpired()) {
          prune();
          insertPlan(expiresAt(), true);
        }
        return null;
      }
      if (savedPlan.conversationId !== conversationId) return null;
      if (cancel && !savedPlan.cancelled)
        db.update(settings)
          .set({ value: { ...savedPlan, cancelled: true } })
          .where(eq(settings.key, key))
          .run();
      const results = readOutcomes();
      let instructions: InstructionReceipt = {
        instructions: { count: 0, delivery: null },
        closedAt: null,
      };
      const questions = new Map<string, QuestionResult>();
      let complete: StockSendResponse | undefined;
      for (const { value } of results) {
        const result = value as Outcome;
        if (result.kind === "instructions") instructions = result.accepted;
        else if (result.kind === "question")
          questions.set(result.accepted.stockId, result.accepted);
        else complete = result.accepted;
      }
      if (complete) return { closedAt: instructions.closedAt, response: complete };
      if (
        instructions.instructions.count === 0 &&
        ![...questions.values()].some((entry) => entry.ok)
      )
        return null;
      const savedQuestions = db
        .select({ value: settings.value })
        .from(settings)
        .where(eq(settings.key, questionKey))
        .get()?.value as { questionIds: string[] };
      return {
        closedAt: instructions.closedAt,
        response: {
          instructions: instructions.instructions,
          questions: savedQuestions.questionIds.map(
            (stockId) =>
              questions.get(stockId) ?? {
                stockId,
                ok: false as const,
                error: {
                  code: "fork_failed" as const,
                  message: `スレッドを始められませんでした。${unavailableRunnerError.message}`,
                },
              },
          ),
        } satisfies StockSendResponse,
      };
    },
  };
}

export type StockSendReceipt = ReturnType<typeof stockSendReceipt>;
