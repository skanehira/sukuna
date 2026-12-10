import type { Clock } from "../../conversation/domain/clock";
import { saveRecap } from "./save-recap";
import type {
  AutoClosed,
  RecapConversation,
  RecapRepository,
  RecapTurn,
} from "../domain/repository";
import type { SummarizerPort } from "../domain/summarizer-port";
import type { RewritePort } from "../domain/rewrite-port";
import { applySummary, requestedRewrite, turnLines } from "../domain/turn-summary";

type Dependencies = {
  repository: RecapRepository;
  summarizer: SummarizerPort;
  rewrite: RewritePort;
  clock: Clock;
  id: () => string;
  changed: (id: string) => void;
  failure: (id: string, error: unknown) => void;
  autoClosed: (id: string, closed: AutoClosed) => void;
};

type Job = {
  through: number;
  wake?: () => void;
  done: Promise<void>;
};
const limitMs = 30_000;
const retryMs = 50;

function isSqliteLock(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return [error, error.cause].some(
    (cause) =>
      cause instanceof Error &&
      "code" in cause &&
      /^SQLITE_(BUSY|LOCKED)(_|$)/.test(String(cause.code)),
  );
}

export class RecapUpdates {
  private jobs = new Map<string, Job>();
  private shutdown = new AbortController();
  private deps: Dependencies;
  constructor(deps: Dependencies) {
    this.deps = deps;
  }

  recover(): void {
    for (const { id, endSeq } of this.deps.repository.unfinished()) this.enqueue(id, endSeq);
  }

  enqueue(id: string, endSeq: number): void {
    if (this.shutdown.signal.aborted) return;
    const current = this.jobs.get(id);
    if (current) {
      current.through = Math.max(current.through, endSeq);
      current.wake?.();
      return;
    }
    const conversation = this.deps.repository.get(id);
    if (!conversation || conversation.reflectedSeq >= endSeq) return;
    const job: Job = {
      through: endSeq,
      done: Promise.resolve()
        .then(() => this.drain(id, job))
        .catch((error: unknown) => {
          this.deps.failure(id, error);
        }),
    };
    this.jobs.set(id, job);
  }

  async stop(): Promise<void> {
    this.shutdown.abort(new Error("ランナーが終了しました。"));
    const jobs = [...this.jobs.values()];
    for (const job of jobs) job.wake?.();
    await Promise.all(jobs.map(({ done }) => done));
  }

  private async drain(id: string, job: Job): Promise<void> {
    const { repository } = this.deps;
    const owns = () => !this.shutdown.signal.aborted && this.jobs.get(id) === job;
    try {
      while (owns()) {
        const conversation = repository.get(id);
        if (!conversation) return;
        const turn = repository.nextTurn(id, conversation.reflectedSeq);
        if (!turn) return;
        if (conversation.failedAt !== null) {
          if (!(await this.writeFailure(conversation, null, job, owns)) || !owns()) continue;
          this.deps.changed(id);
        }
        const requestedThrough = job.through;
        const superseded = () => job.through > requestedThrough;
        try {
          await this.update(conversation, turn);
        } catch (error) {
          if (!owns() || this.deleted(id)) return;
          this.deps.failure(id, error);
          const marked = await this.writeFailure(
            conversation,
            () => this.deps.clock.now(),
            job,
            () => owns() && !superseded(),
          );
          if (!marked || !owns() || superseded()) continue;
          this.jobs.delete(id);
          this.deps.changed(id);
          return;
        }
        if (owns()) this.deps.changed(id);
      }
    } finally {
      if (this.jobs.get(id) === job) this.jobs.delete(id);
    }
  }

  private deleted(id: string): boolean {
    try {
      return this.deps.repository.get(id) === undefined;
    } catch {
      return false;
    }
  }

  private async writeFailure(
    conversation: RecapConversation,
    time: (() => number) | null,
    job: Job,
    current: () => boolean,
  ): Promise<boolean> {
    while (current()) {
      try {
        return this.deps.repository.fail(
          conversation.id,
          conversation.reflectedSeq,
          time?.() ?? null,
        );
      } catch (error) {
        if (!isSqliteLock(error)) throw error;
        await new Promise<void>((resolve) => {
          const cancel = this.deps.clock.setTimeout(() => job.wake?.(), retryMs);
          job.wake = () => {
            cancel();
            job.wake = undefined;
            resolve();
          };
        });
      }
    }
    return false;
  }

  private async update(conversation: RecapConversation, turn: RecapTurn): Promise<void> {
    const summary = await this.summarize(conversation, turn);
    this.shutdown.signal.throwIfAborted();
    const questions = summary.questions.map(({ sufficient, ...question }) => ({
      question: { ...question, id: this.deps.id() },
      sufficient,
    }));
    const requested = requestedRewrite(turn.events);
    const unclear = questions.filter(({ sufficient }) => !sufficient);
    if (requested === null && unclear.length)
      await this.deps.rewrite.request(
        conversation.id,
        turn.endSeq,
        unclear.map(({ question }) => question),
      );
    saveRecap(this.deps, conversation, turn, {
      questions: questions.map(({ question }) => question),
      answered: summary.answered,
      requested: requested ?? [],
    });
  }

  private async summarize(conversation: RecapConversation, turn: RecapTurn) {
    const { id, cwd } = conversation;
    const { repository, summarizer } = this.deps;
    const { entries, ...references } = turnLines(turn.events, cwd);
    const input = { questions: repository.questions(id), entries };
    const deadline = new AbortController();
    const signal = AbortSignal.any([this.shutdown.signal, deadline.signal]);
    const timeout = this.deps.clock.setTimeout(
      () => deadline.abort(new Error("会話の要約が 30 秒以内に終わりませんでした。")),
      limitMs,
    );
    let onAbort = () => {};
    try {
      const cancelled = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        signal.throwIfAborted();
        const output = await Promise.race([
          summarizer.summarize(input, signal, conversation.provider),
          cancelled,
        ]);
        signal.throwIfAborted();
        const summary = applySummary(output, input, { entries, ...references });
        if (summary) return summary;
      }
      throw new Error("会話の要約の形式または参照番号が正しくありません。");
    } finally {
      timeout();
      signal.removeEventListener("abort", onAbort);
    }
  }
}
