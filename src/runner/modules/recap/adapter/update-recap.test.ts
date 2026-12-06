import { failWritesAsBusy } from "../../../../test/sqlite-busy";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import { recapResponseSchema } from "../../../../shared/recap/api";
import { createApp } from "../../../../server/app";
import { incomingWith } from "../../../../server/modules/identity/test-support";
import { createRecapDependencies } from "../../../../server/modules/recap/adapter/dependencies";
import { startRunnerApp } from "../../../app";
import { ScriptedAgent } from "../../conversation/adapter/scripted-agent";
import type { Clock } from "../../conversation/domain/clock";
import type { RunnerNotice } from "../../../../shared/ipc";
import { testEnvironment } from "../../../../test/directories";
import type { LogEntry } from "../../../../shared/log";
import { issueInstructions } from "../../issue/domain/issue-instructions";
import type { Origin } from "../../../../shared/events";
import type { SummaryInput } from "../domain/summarizer-port";

const none = { questions: [], answered: [] };

function deferredSummary() {
  let resolve: (value: unknown) => void = () => {};
  const promise = new Promise<unknown>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function recapLogs(logs: LogEntry[], id: string) {
  return logs.filter(
    ({ component, conversation_id }) => component === "runner.recap" && conversation_id === id,
  );
}

async function fixture(responses: unknown[], clock?: Clock) {
  const home = createTempHome();
  const database = openMigratedDatabase(home);
  const root = join(home, "project");
  const worktree = join(home, "worktree");
  mkdirSync(root);
  mkdirSync(worktree);
  database.sqlite
    .prepare("INSERT INTO projects (id,name,path,default_branch) VALUES ('p','test',?,'main')")
    .run(root);
  const environment = testEnvironment(home);
  const agent = new ScriptedAgent({
    rules: [
      {
        match: "最初",
        steps: [
          { text: "経過を確認した。" },
          { tool: "Read", input: { file_path: "spec.ts" }, result: "要約に渡さないツール結果" },
          { text: "休日は対象ですか？\n記録はいつ消しますか？" },
          { end: "success" },
        ],
      },
      { match: "停止する", steps: [{ text: "途中の調査" }, { hold: true }] },
    ],
    fallback: [{ text: "対応しました。" }, { end: "success" }],
  });
  const summarize = vi.fn(async (input: SummaryInput, signal: AbortSignal) => {
    const next = responses.shift();
    return typeof next === "function"
      ? (next as (signal: AbortSignal, input: SummaryInput) => unknown)(signal, input)
      : next;
  });
  const notices: RunnerNotice[] = [];
  const logs: LogEntry[] = [];
  const start = async () => {
    const result = await startRunnerApp({
      database,
      agent,
      environment,
      log: (record) => logs.push(record),
      summarizer: { summarize },
      clock,
    });
    result.changes.subscribe((notice) => notices.push(notice));
    return result;
  };
  let runner = await start();
  const api = createApp({
    build: "test",
    recap: createRecapDependencies(
      () => database.db,
      () => {},
    ),
  });
  const request = (id: string, suffix: string) =>
    api.request(`/api/conversations/${id}/${suffix}`, {}, incomingWith("127.0.0.1", 50000));
  return {
    database,
    root,
    worktree,
    agent,
    notices,
    summarize,
    logs,
    start: async (message?: string, cwd = root) =>
      (
        await runner.runtime.start({ projectId: "p", cwd, kind: "chat", title: "会話", message })
      )._unsafeUnwrap().conversationId,
    send: async (id: string, text: string, origin: Origin = "developer") =>
      (await runner.runtime.send(id, { text, images: [], origin }))._unsafeUnwrap(),
    stop: async (id: string) => (await runner.runtime.stop(id))._unsafeUnwrap(),
    recap: async (id: string) =>
      recapResponseSchema.parse(await (await request(id, "recap")).json()),
    reflected: (id: string) => {
      const row = database.sqlite
        .prepare("SELECT recap_seq, recap_failed_at FROM conversations WHERE id = ?")
        .get(id) as { recap_seq: number; recap_failed_at: number | null };
      return { reflectedSeq: row.recap_seq, failedAt: row.recap_failed_at };
    },
    lastTurnEnd: (id: string) =>
      (
        database.sqlite
          .prepare(
            "SELECT max(seq) AS seq FROM conversation_events WHERE conversation_id = ? AND type = 'turn_end'",
          )
          .get(id) as { seq: number | null }
      ).seq,
    stopRunner: async () => runner.shutdown(),
    restart: async () => {
      await runner.shutdown();
      runner = await start();
    },
    close: async () => {
      await runner.shutdown();
      database.close();
      removeTempHome(home);
    },
  };
}

it("US-073: AI の番が文章の質問で終わると、元の会話に入力を足さずに、その行の文がそのまま質問の一覧に加わり、回答済みと返した質問は外れる", async () => {
  const f = await fixture([
    { questions: [3, 4], answered: [] },
    (_signal: AbortSignal, input: SummaryInput) => ({
      questions: [],
      answered: [input.questions[0]?.id],
    }),
  ]);
  try {
    const id = await f.start("最初の相談", f.worktree);
    await vi.waitFor(async () => expect((await f.recap(id)).questions).toHaveLength(2));
    const added = (await f.recap(id)).questions;
    expect(added).toMatchObject([
      { seq: 5, kind: "text", text: "休日は対象ですか？" },
      { seq: 5, kind: "text", text: "記録はいつ消しますか？" },
    ]);
    expect(f.summarize.mock.calls[0]?.[0]).toEqual({
      questions: [],
      entries: [
        { number: 1, speaker: "developer", text: "最初の相談" },
        { number: 2, speaker: "assistant", text: "経過を確認した。" },
        { text: "ツール: Read(spec.ts)" },
        { number: 3, speaker: "assistant", text: "休日は対象ですか？" },
        { number: 4, speaker: "assistant", text: "記録はいつ消しますか？" },
      ],
    });
    expect({
      sent: f.agent.sent.map(({ text }) => text),
      appendSystemPrompt: f.agent.opened[0]?.appendSystemPrompt,
      additionalDirectories: f.agent.opened[0]?.additionalDirectories,
    }).toEqual({
      sent: ["最初の相談"],
      appendSystemPrompt: issueInstructions(),
      additionalDirectories: undefined,
    });
    expect(f.notices).toContainEqual({
      kind: "conversation_parts",
      conversation_id: id,
      parts: ["recap"],
    });

    await f.send(id, "預けておいた指示", "queued");
    await vi.waitFor(async () => expect((await f.recap(id)).questions).toHaveLength(1));
    expect((await f.recap(id)).questions).toEqual([added[1]]);
    expect(f.summarize.mock.calls[1]?.[0].questions).toEqual(
      added.map(({ id, text }) => ({ id, text })),
    );
  } finally {
    await f.close();
  }
});

it("停止した番も記録された終了まで反映する", async () => {
  const f = await fixture([none]);
  try {
    const id = await f.start("停止する");
    await vi.waitFor(() => expect(f.agent.sent.map(({ text }) => text)).toEqual(["停止する"]));
    await f.stop(id);
    await vi.waitFor(() => {
      const end = f.lastTurnEnd(id);
      expect(end).not.toBeNull();
      expect(f.reflected(id)).toEqual({ reflectedSeq: end, failedAt: null });
    });
  } finally {
    await f.close();
  }
});

it("形の合わない応答が 2 回続くと失敗の時刻を書き、反映の位置と質問の一覧を変えない", async () => {
  const f = await fixture([none, null, { questions: [1], answered: [] }]);
  try {
    const id = await f.start("予約を調べる");
    await vi.waitFor(() => expect(f.reflected(id).reflectedSeq).toBe(f.lastTurnEnd(id)));
    const previous = f.reflected(id).reflectedSeq;
    await f.send(id, "保存方法を調べる");
    await vi.waitFor(() =>
      expect(f.reflected(id)).toEqual({ reflectedSeq: previous, failedAt: expect.any(Number) }),
    );
    expect((await f.recap(id)).questions).toEqual([]);
    expect(f.summarize).toHaveBeenCalledTimes(3);
    const [first, retry] = f.summarize.mock.calls.slice(1).map(([input]) => input);
    expect(retry).toEqual(first);
    expect(recapLogs(f.logs, id)).toEqual([
      {
        level: "warn",
        component: "runner.recap",
        message: "会話の質問の一覧を更新できませんでした。",
        conversation_id: id,
        error: expect.any(Error),
      },
    ]);
  } finally {
    await f.close();
  }
});

it("要約の応答を待つあいだに会話が削除されると、質問の一覧の更新の失敗をログに出さない", async () => {
  const pending = deferredSummary();
  const f = await fixture([() => pending.promise]);
  try {
    const id = await f.start("削除する会話");
    await vi.waitFor(() => expect(f.summarize).toHaveBeenCalledTimes(1));
    f.database.sqlite.prepare("DELETE FROM conversations WHERE id = ?").run(id);
    pending.resolve(none);
    await new Promise((resolve) => setImmediate(resolve));
    expect(recapLogs(f.logs, id)).toEqual([]);
  } finally {
    await f.close();
  }
});

it("ランナー再起動時は失敗時刻が最後の番より古い会話の残りを番ごとに積み直す", async () => {
  const f = await fixture([none, none]);
  try {
    const resumed = await f.start();
    const failed = await f.start();
    const sqlite = f.database.sqlite;
    const insert = sqlite.prepare(
      "INSERT INTO conversation_events (conversation_id,seq,type,payload,created_at) VALUES (?,?,?,?,?)",
    );
    const text = (id: string, seq: number, value: string) =>
      insert.run(
        id,
        seq,
        "user_message",
        JSON.stringify({ text: value, images: [], origin: "developer" }),
        seq * 100,
      );
    for (const [id, failedAt] of [
      [resumed, 350],
      [failed, 700],
    ] as const) {
      sqlite
        .prepare("UPDATE conversations SET recap_failed_at = ?, last_seq = 5 WHERE id = ?")
        .run(failedAt, id);
      text(id, 1, "再起動で途切れた指示");
      text(id, 2, "再開した指示");
      insert.run(id, 3, "turn_end", "{}", 300);
      text(id, 4, "次の指示");
      insert.run(id, 5, "turn_end", "{}", 500);
    }
    await f.restart();
    await vi.waitFor(() =>
      expect(f.reflected(resumed)).toEqual({ reflectedSeq: 5, failedAt: null }),
    );
    expect(f.reflected(failed)).toEqual({ reflectedSeq: 0, failedAt: 700 });
    expect(f.summarize.mock.calls.map(([input]) => input)).toMatchObject([
      { entries: [{ text: "再起動で途切れた指示" }, { text: "再開した指示" }] },
      { entries: [{ text: "次の指示" }] },
    ]);
  } finally {
    await f.close();
  }
});

it("制限時間を過ぎた応答を破棄し、次の番の完了で未反映の番からやり直す", async () => {
  const time = new Map<number, () => void>();
  let now = 100;
  const clock: Clock = {
    now: () => now,
    setTimeout: (callback, ms) => {
      if (ms === 30_000) {
        const key = time.size + 1;
        time.set(key, callback);
        return () => {
          time.delete(key);
        };
      }
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
  };
  const pending = deferredSummary();
  const f = await fixture([() => pending.promise, none, none], clock);
  try {
    const id = await f.start("要約が遅い指示");
    await vi.waitFor(() => expect(f.summarize).toHaveBeenCalledTimes(1));
    now += 30_000;
    for (const expire of time.values()) expire();
    await vi.waitFor(() => expect(f.reflected(id)).toEqual({ reflectedSeq: 0, failedAt: now }));
    expect(f.summarize.mock.calls[0]?.[1].aborted).toBe(true);
    pending.resolve(none);
    now += 100;
    await f.send(id, "次の話題");
    await vi.waitFor(() => expect(f.reflected(id)).toEqual({ reflectedSeq: 6, failedAt: null }));
    expect(f.summarize).toHaveBeenCalledTimes(3);
    expect(f.summarize.mock.calls[1]?.[0]).toEqual(f.summarize.mock.calls[0]?.[0]);
  } finally {
    await f.close();
  }
});

function failWrites(database: OpenedDatabase) {
  const failing = failWritesAsBusy([database.sqlite]);
  return () => failing.release();
}

function holdWriteRetry() {
  let resume: (() => void | Promise<void>) | undefined;
  const clock: Clock = {
    now: Date.now,
    setTimeout: (callback, ms) => {
      if (ms === 50) {
        resume = callback;
        return () => {
          resume = undefined;
        };
      }
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
  };
  return { clock, waiting: () => resume !== undefined, resume: () => resume?.() };
}

it("別プロセスが二度の SQLite 書き込みを塞いでも、ロック解放後に失敗を記録する", async () => {
  const pending = deferredSummary();
  const retry = holdWriteRetry();
  const f = await fixture([() => pending.promise], retry.clock);
  let release: (() => void) | undefined;
  try {
    const id = await f.start("最初の番をまとめる");
    await vi.waitFor(() => expect(f.summarize).toHaveBeenCalledTimes(1));
    release = failWrites(f.database);
    pending.resolve(none);
    await vi.waitFor(() => expect(retry.waiting()).toBe(true));
    expect(f.reflected(id)).toEqual({ reflectedSeq: 0, failedAt: null });
    release();
    release = undefined;
    await retry.resume();
    await vi.waitFor(() =>
      expect(f.reflected(id)).toEqual({ reflectedSeq: 0, failedAt: expect.any(Number) }),
    );
    expect(f.notices).toContainEqual({
      kind: "conversation_parts",
      conversation_id: id,
      parts: ["recap"],
    });
  } finally {
    release?.();
    await f.close();
  }
});

it("失敗時刻の保存を待つ間に次の番が終わると、前の番から反映して古い失敗を残さない", async () => {
  const pending = deferredSummary();
  const retry = holdWriteRetry();
  const f = await fixture([() => pending.promise, none, none], retry.clock);
  let release: (() => void) | undefined;
  try {
    const id = await f.start("前の番");
    await vi.waitFor(() => expect(f.summarize).toHaveBeenCalledTimes(1));
    release = failWrites(f.database);
    pending.resolve(none);
    await vi.waitFor(() => expect(retry.waiting()).toBe(true));
    release();
    release = undefined;
    await f.send(id, "新しい番");
    await vi.waitFor(() => expect(f.reflected(id)).toEqual({ reflectedSeq: 6, failedAt: null }));
    expect(f.summarize.mock.calls.map(([input]) => input)).toMatchObject([
      { entries: [{ text: "前の番" }, { text: "対応しました。" }] },
      { entries: [{ text: "前の番" }, { text: "対応しました。" }] },
      { entries: [{ text: "新しい番" }, { text: "対応しました。" }] },
    ]);
    expect(retry.waiting()).toBe(false);
  } finally {
    release?.();
    await f.close();
  }
});

it("失敗時刻を書けずに待つ間にランナーを止めると待ちを終え、次の起動で同じ番をやり直す", async () => {
  const pending = deferredSummary();
  const retry = holdWriteRetry();
  const f = await fixture([() => pending.promise, none], retry.clock);
  let release: (() => void) | undefined;
  try {
    const id = await f.start("止める前の番");
    await vi.waitFor(() => expect(f.summarize).toHaveBeenCalledTimes(1));
    release = failWrites(f.database);
    pending.resolve(none);
    await vi.waitFor(() => expect(retry.waiting()).toBe(true));
    await f.stopRunner();
    expect(retry.waiting()).toBe(false);
    release();
    release = undefined;
    await f.restart();
    await vi.waitFor(() =>
      expect(f.reflected(id)).toEqual({ reflectedSeq: f.lastTurnEnd(id), failedAt: null }),
    );
    expect(f.summarize).toHaveBeenCalledTimes(2);
  } finally {
    release?.();
    await f.close();
  }
});
