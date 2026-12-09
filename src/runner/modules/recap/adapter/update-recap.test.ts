import { failWritesAsBusy } from "../../../../test/sqlite-busy";
import { harnessInstructions } from "../../settings/domain/harness-instructions";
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
import { questionGuidance } from "../domain/question-guidance";
import { stageInstructions } from "../../conversation/domain/stage-instructions";
import type { Origin } from "../../../../shared/events";
import type { RuntimeSignal } from "../../conversation/usecase/runtime";
import type { SummaryInput } from "../domain/summarizer-port";
import { rewriteRequest } from "../domain/question-guidance";
import type Database from "better-sqlite3";

const none = { questions: [], answered: [] };
const range = (start: number, end: number, sufficient: boolean) => ({ start, end, sufficient });
const unclear = "残る論点は 2 つです。\n- 表の書式\n- 保存先";
const unclearSummary = { questions: [range(3, 3, false), range(4, 4, false)], answered: [] };
const rewritten =
  "Q1. 表の書式をどれにしますか? (設計の件)\n- A (推奨): Markdown の表\n\nQ2. 保存先はどこにしますか? (設計の件)\n- A (推奨): SQLite";
const grouped = "Q1. 表の書式をどれにしますか?\n- A (推奨): Markdown の表\n- B: YAML";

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
      {
        match: "書き直した質問だけを返してください",
        steps: [{ text: rewritten }, { end: "success" }],
      },
      { match: "論点を整理して", steps: [{ text: unclear }, { end: "success" }] },
      { match: "表の書式を決めたい", steps: [{ text: grouped }, { end: "success" }] },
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
    subscribe: (listener: (signal: RuntimeSignal) => void) => runner.runtime.subscribe(listener),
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

it("US-073: AI の番が、何を決めるか分かる文章の質問で終わると、元の会話に入力を足さずに、その行の文がそのまま質問の一覧に加わり、回答済みと返した質問は外れる", async () => {
  const f = await fixture([
    { questions: [range(3, 3, true), range(4, 4, true)], answered: [] },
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
      appendSystemPrompt: `${issueInstructions(null)}\n\n${questionGuidance()}\n\n${stageInstructions({ kind: "chat" })}\n\n${harnessInstructions(null)}`,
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

function questionRows(database: OpenedDatabase, id: string) {
  return database.sqlite
    .prepare(
      "SELECT id, text, answered FROM questions WHERE conversation_id = ? AND kind = 'text' ORDER BY rowid",
    )
    .all(id) as { id: string; text: string; answered: number }[];
}

function rewriteRequests(database: OpenedDatabase, id: string) {
  return (
    database.sqlite
      .prepare(
        "SELECT payload FROM conversation_events WHERE conversation_id = ? AND type = 'user_message' AND payload ->> 'origin' = 'question_rewrite' ORDER BY seq",
      )
      .all(id) as { payload: string }[]
  ).map(({ payload }) => JSON.parse(payload) as Record<string, unknown>);
}

it("US-073: AI が判断を求めて書いた複数行のまとまりは、要約されずに改行でつながった 1 件の質問として並ぶ", async () => {
  const f = await fixture([{ questions: [range(2, 4, true)], answered: [] }]);
  try {
    const id = await f.start("表の書式を決めたい");
    await vi.waitFor(async () => expect((await f.recap(id)).questions).toHaveLength(1));
    expect((await f.recap(id)).questions).toEqual([
      { id: expect.any(String), seq: 2, kind: "text", text: grouped },
    ]);
  } finally {
    await f.close();
  }
});

it("US-073: 開発者が始めた会話で、何を決めるのか分からない質問で番が終わると、AI に書き直しが 1 回だけ頼まれ、書き直した質問が元の質問と入れ替わる", async () => {
  const f = await fixture([
    unclearSummary,
    { questions: [range(1, 2, false), range(4, 5, false)], answered: [] },
  ]);
  const reflectedAtRequest: number[] = [];
  const unsubscribe = f.subscribe((signal) => {
    if (
      signal.type === "event" &&
      signal.event.type === "user_message" &&
      signal.event.payload.origin === "question_rewrite"
    )
      reflectedAtRequest.push(f.reflected(signal.conversationId).reflectedSeq);
  });
  try {
    const id = await f.start("論点を整理して");
    await vi.waitFor(() => expect(f.summarize).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(f.reflected(id).reflectedSeq).toBe(f.lastTurnEnd(id)));
    const [first, second] = questionRows(f.database, id);
    expect({
      reflectedAtRequest,
      sent: f.agent.sent.map(({ text }) => text),
      requests: rewriteRequests(f.database, id),
      rewriteTurn: f.summarize.mock.calls[1]?.[0].entries,
      questions: questionRows(f.database, id),
      recap: (await f.recap(id)).questions.map(({ text }) => text),
    }).toEqual({
      reflectedAtRequest: [0],
      sent: ["論点を整理して", rewriteRequest(["- 表の書式", "- 保存先"])],
      requests: [
        {
          text: rewriteRequest(["- 表の書式", "- 保存先"]),
          images: [],
          origin: "question_rewrite",
          client_ids: [],
          queued_ids: [],
          client_receipts: [],
          question_ids: [first?.id, second?.id],
        },
      ],
      rewriteTurn: rewritten
        .split("\n")
        .map((text, index) => ({ number: index + 1, speaker: "assistant", text })),
      questions: [
        { id: first?.id, text: "- 表の書式", answered: 1 },
        { id: second?.id, text: "- 保存先", answered: 1 },
        { id: expect.any(String), text: rewritten.split("\n\n")[0], answered: 0 },
        { id: expect.any(String), text: rewritten.split("\n\n")[1], answered: 0 },
      ],
      recap: rewritten.split("\n\n"),
    });
  } finally {
    unsubscribe();
    await f.close();
  }
});

it("書き直した番から拾えた質問が頼んだ数より少ないと、元の質問を残して拾えた質問を足す", async () => {
  const f = await fixture([unclearSummary, { questions: [range(1, 2, true)], answered: [] }]);
  try {
    const id = await f.start("論点を整理して");
    await vi.waitFor(() => expect(f.summarize).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(f.reflected(id).reflectedSeq).toBe(f.lastTurnEnd(id)));
    expect((await f.recap(id)).questions.map(({ text }) => text)).toEqual([
      "- 表の書式",
      "- 保存先",
      rewritten.split("\n\n")[0],
    ]);
  } finally {
    await f.close();
  }
});

it("書き直しを頼んだ質問を書き直しが届く前にすべて判断済みにすると、書き直した質問を足さない", async () => {
  const pending = deferredSummary();
  const f = await fixture([unclearSummary, () => pending.promise]);
  try {
    const id = await f.start("論点を整理して");
    await vi.waitFor(() => expect(f.summarize).toHaveBeenCalledTimes(2));
    f.database.sqlite
      .prepare("UPDATE questions SET answered = 1 WHERE conversation_id = ?")
      .run(id);
    pending.resolve({ questions: [range(1, 2, true), range(4, 5, true)], answered: [] });
    await vi.waitFor(() => expect(f.reflected(id).reflectedSeq).toBe(f.lastTurnEnd(id)));
    expect(questionRows(f.database, id).map(({ text }) => text)).toEqual([
      "- 表の書式",
      "- 保存先",
    ]);
  } finally {
    await f.close();
  }
});

it.each([
  { name: "条件をすべて満たす", requested: true, setup: () => {} },
  {
    name: "前の番の未回答の文章の質問が残っている",
    requested: true,
    setup: (sqlite: Database.Database, id: string) =>
      sqlite
        .prepare(
          "INSERT INTO questions (id, conversation_id, seq, kind, text, answered) VALUES ('older', ?, 1, 'text', '前の質問', 0)",
        )
        .run(id),
  },
  {
    name: "回答済みの選択式の質問がある",
    requested: true,
    setup: (sqlite: Database.Database, id: string) =>
      sqlite
        .prepare(
          "INSERT INTO questions (id, conversation_id, seq, kind, text, answered) VALUES ('answered', ?, 1, 'choice', 'どちらにしますか?', 1)",
        )
        .run(id),
  },
  {
    name: "会話が開発者の始めた会話ではない",
    requested: false,
    setup: (sqlite: Database.Database, id: string) =>
      sqlite.prepare("UPDATE conversations SET kind = 'triage' WHERE id = ?").run(id),
  },
  {
    name: "会話を閉じている",
    requested: false,
    setup: (sqlite: Database.Database, id: string) =>
      sqlite.prepare("UPDATE conversations SET closed_at = 1 WHERE id = ?").run(id),
  },
  {
    name: "反映する番より後に別の番の終わりがある",
    requested: false,
    setup: (sqlite: Database.Database, id: string) => {
      const { payload } = sqlite
        .prepare(
          "SELECT payload FROM conversation_events WHERE conversation_id = ? AND type = 'turn_end'",
        )
        .get(id) as { payload: string };
      appendEvent(sqlite, id, "turn_end", JSON.parse(payload));
    },
  },
  {
    name: "反映する番が成功で終わっていない",
    requested: false,
    setup: (sqlite: Database.Database, id: string) =>
      sqlite
        .prepare(
          "UPDATE conversation_events SET payload = json_set(payload, '$.subtype', 'error_during_execution') WHERE conversation_id = ? AND type = 'turn_end'",
        )
        .run(id),
  },
  {
    name: "反映する番の終わりより後に発言がある",
    requested: false,
    setup: (sqlite: Database.Database, id: string) =>
      appendEvent(sqlite, id, "user_message", { text: "次", images: [], origin: "queued" }),
  },
  {
    name: "会話が止まっている",
    requested: false,
    setup: (sqlite: Database.Database, id: string) =>
      sqlite.prepare("UPDATE conversations SET run_state = 'stopped' WHERE id = ?").run(id),
  },
  {
    name: "届く前の指示がある",
    requested: false,
    setup: (sqlite: Database.Database, id: string) =>
      sqlite
        .prepare(
          "INSERT INTO queued_instructions (id, conversation_id, text, position, created_at) VALUES ('queued', ?, '次の指示', 1, 1)",
        )
        .run(id),
  },
  {
    name: "判断待ちの選択式の質問がある",
    requested: false,
    setup: (sqlite: Database.Database, id: string) =>
      sqlite
        .prepare(
          "INSERT INTO questions (id, conversation_id, seq, kind, text, answered) VALUES ('choice', ?, 1, 'choice', 'どちらにしますか?', 0)",
        )
        .run(id),
  },
  {
    name: "終わっていない裏のタスクがある",
    requested: false,
    setup: (sqlite: Database.Database, id: string) =>
      sqlite.prepare("UPDATE conversations SET background_tasks = 1 WHERE id = ?").run(id),
  },
  {
    name: "裏の作業の終わりを待っている",
    requested: false,
    setup: (sqlite: Database.Database, id: string) =>
      sqlite.prepare("UPDATE conversations SET background_wait = ? WHERE id = ?").run(
        JSON.stringify({
          tasks: [{ kind: "monitor", alive: true, started_at: 1, last_activity_at: null }],
        }),
        id,
      ),
  },
])(
  "番の終わりに「$name」とき、足りない質問の書き直しを頼むか: $requested",
  async ({ requested, setup }) => {
    const pending = deferredSummary();
    const f = await fixture([() => pending.promise, none]);
    try {
      const id = await f.start("論点を整理して");
      await vi.waitFor(() => expect(f.summarize).toHaveBeenCalledTimes(1));
      const turnEnd = f.lastTurnEnd(id) ?? 0;
      setup(f.database.sqlite, id);
      pending.resolve(unclearSummary);
      await vi.waitFor(() => expect(f.reflected(id).reflectedSeq).toBeGreaterThanOrEqual(turnEnd));
      if (requested)
        await vi.waitFor(() => expect(f.reflected(id).reflectedSeq).toBe(f.lastTurnEnd(id)));
      expect({
        sent: f.agent.sent.map(({ text }) => text),
        questions: questionRows(f.database, id)
          .filter(({ id }) => id !== "older")
          .slice(0, 2)
          .map(({ text }) => text),
      }).toEqual({
        sent: requested
          ? ["論点を整理して", rewriteRequest(["- 表の書式", "- 保存先"])]
          : ["論点を整理して"],
        questions: ["- 表の書式", "- 保存先"],
      });
    } finally {
      await f.close();
    }
  },
);

function appendEvent(sqlite: Database.Database, id: string, type: string, payload: unknown) {
  const { seq } = sqlite
    .prepare("SELECT last_seq + 1 AS seq FROM conversations WHERE id = ?")
    .get(id) as { seq: number };
  sqlite
    .prepare(
      "INSERT INTO conversation_events (conversation_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(id, seq, type, JSON.stringify(payload), seq);
  sqlite.prepare("UPDATE conversations SET last_seq = ? WHERE id = ?").run(seq, id);
}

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
  const f = await fixture([none, null, { questions: [range(1, 1, true)], answered: [] }]);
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
