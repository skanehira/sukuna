import { and, eq, sql } from "drizzle-orm";
import type { OpenedDatabase } from "./db/open";
import { settings } from "./db/schema";
import { unavailableRunnerError } from "./ipc";
import type { StockSendInput, StockSendResponse } from "./stock";

type Storage = Pick<OpenedDatabase["db"], "select" | "insert" | "update" | "delete" | "get">;
type QuestionResult = StockSendResponse["questions"][number];
type InstructionReceipt = {
  instructions: StockSendResponse["instructions"];
  closedAt: number | null;
};
type Selection = Required<Pick<StockSendInput, "kinds" | "stockIds" | "expectedProviderRevision">>;
type Operation = Selection & { attemptId: string; expiresAt: number };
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
const now = sql`unixepoch('subsec') * 1000`;
const expiresAt = (db: Storage) =>
  db.get<{ expiresAt: number }>(sql`SELECT ${now} + ${retainForMs} AS expiresAt`)!.expiresAt;

function activeSetting(db: Storage, key: string) {
  return db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.key, key), sql`json_extract(${settings.value}, '$.expiresAt') > ${now}`))
    .get()?.value;
}

export function stockSendOperation(db: Storage, operationId: string) {
  const key = scope + operationId + ":selection";
  const marker = "runner-stock-operation:" + operationId;
  return {
    read(): Operation | null | undefined {
      const saved = activeSetting(db, key) as Operation | undefined;
      if (saved) return saved;
      return db.select({ key: settings.key }).from(settings).where(eq(settings.key, marker)).get()
        ? null
        : undefined;
    },
    save(selection: Selection, attemptId: string) {
      const operation: Operation = { ...selection, attemptId, expiresAt: expiresAt(db) };
      db.insert(settings)
        .values([
          { key: marker, value: true },
          { key, value: operation },
        ])
        .run();
      return operation;
    },
    replaceAttempt(operation: Operation, attemptId: string) {
      const next = { ...operation, attemptId };
      db.update(settings).set({ value: next }).where(eq(settings.key, key)).run();
      return next;
    },
  };
}

export function stockSendReceipt(db: Storage, attemptId: string, conversationId: string) {
  const key = scope + attemptId;
  const outcomePrefix = key + ":outcome:";
  const questionKey = key + ":questions";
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
  const plan = () => activeSetting(db, key) as Plan | undefined;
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

  return {
    start(questionIds: string[]) {
      prune();
      const planExpiresAt = expiresAt(db);
      if (!insertPlan(planExpiresAt, false)) return false;
      db.insert(settings)
        .values({
          key: questionKey,
          value: { questionIds, expiresAt: planExpiresAt },
        })
        .run();
      return true;
    },
    isActive,
    isCancelled() {
      const saved = plan();
      return saved?.conversationId === conversationId && saved.cancelled;
    },
    instructions(instructions: StockSendResponse["instructions"], closedAt: number | null) {
      record("instructions", { kind: "instructions", accepted: { instructions, closedAt } });
    },
    question(accepted: QuestionResult) {
      record("question:" + accepted.stockId, { kind: "question", accepted });
    },
    complete(response: StockSendResponse) {
      record("complete", { kind: "complete", accepted: response });
    },
    settle(cancel: boolean, acknowledged?: StockSendResponse) {
      const savedPlan = plan();
      if (!savedPlan) {
        if (cancel) {
          prune();
          insertPlan(expiresAt(db), true);
        }
        return null;
      }
      if (savedPlan.conversationId !== conversationId) return null;
      if (cancel && !savedPlan.cancelled)
        db.update(settings)
          .set({ value: { ...savedPlan, cancelled: true } })
          .where(eq(settings.key, key))
          .run();
      if (acknowledged)
        db.insert(settings)
          .values({
            key: outcomePrefix + "complete",
            value: {
              kind: "complete",
              accepted: acknowledged,
              expiresAt: savedPlan.expiresAt,
            } satisfies Outcome,
          })
          .onConflictDoNothing()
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
      if (!cancel && !savedPlan.cancelled) return null;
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
