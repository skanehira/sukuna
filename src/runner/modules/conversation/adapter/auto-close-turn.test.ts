import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import { ConversationRuntime } from "../usecase/runtime";
import { createImageFiles } from "./image-files";
import { ScriptedAgent } from "./scripted-agent";
import { SqliteConversationStore } from "./sqlite-conversation-store";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

it("番の終わりに自動で閉じる判定が例外を投げると、判定の書き込みだけを戻してログに残し、番の終わりは記録して会話を作業中のまま残さない", async () => {
  const home = createTempHome();
  const database = openMigratedDatabase(home);
  const root = join(home, "project");
  mkdirSync(root);
  database.sqlite
    .prepare("INSERT INTO projects (id,name,path,default_branch) VALUES ('p','test',?,'main')")
    .run(root);
  const store = new SqliteConversationStore(database.sqlite, database.directories.state);
  const logs: { message: string; error: unknown }[] = [];
  const failure = new Error("判定に失敗しました");
  let n = 0;
  const runtime = new ConversationRuntime({
    store,
    agent: new ScriptedAgent({ rules: [], fallback: [{ text: "済みました" }, { end: "success" }] }),
    images: createImageFiles(home),
    clock: { now: () => 5_000, setTimeout: () => () => {} },
    id: () => `id-${++n}`,
    uuid: () => `session-${++n}`,
    log: (_context, message, error) => {
      if (error !== undefined) logs.push({ message, error });
    },
    notice: () => {},
    autoClose: {
      closeIfDone(id, turnEndAt) {
        database.sqlite
          .prepare("UPDATE conversations SET no_question_turn_at = ?, closed_at = 1 WHERE id = ?")
          .run(turnEndAt, id);
        throw failure;
      },
    },
  });
  cleanups.push(async () => {
    await runtime.shutdown();
    database.close();
    removeTempHome(home);
  });

  const id = (
    await runtime.start({
      projectId: "p",
      cwd: root,
      kind: "chat",
      title: "会話",
      message: "始めて",
    })
  )._unsafeUnwrap().conversationId;

  await vi.waitFor(() => expect(store.get(id)?.runState).toBe("idle"));
  expect({
    logs,
    conversation: database.sqlite
      .prepare(
        "SELECT run_state AS runState, closed_at AS closedAt, no_question_turn_at AS noQuestionTurnAt FROM conversations WHERE id = ?",
      )
      .get(id),
    last: store.events(id).at(-1)?.type,
  }).toEqual({
    logs: [{ message: "会話を自動で閉じるかを判定できませんでした。", error: failure }],
    conversation: { runState: "idle", closedAt: null, noQuestionTurnAt: null },
    last: "turn_end",
  });
});
