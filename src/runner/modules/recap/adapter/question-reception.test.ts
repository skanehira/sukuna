import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import { recapResponseSchema } from "../../../../shared/recap/api";
import type { RunnerNotice } from "../../../../shared/ipc";
import { createApp } from "../../../../server/app";
import { incomingWith } from "../../../../server/modules/identity/test-support";
import { createRecapDependencies } from "../../../../server/modules/recap/adapter/dependencies";
import { testEnvironment } from "../../../../test/directories";
import { startRunnerApp } from "../../../app";
import { ScriptedAgent } from "../../conversation/adapter/scripted-agent";

const commit = "この変更をコミットしてよいですか? (認証の修正の続きです)";
const table = "Q1. 表の書式をどれにしますか?\n- A (推奨): Markdown の表\n- B: YAML";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture() {
  const home = createTempHome();
  const database = openMigratedDatabase(home);
  const root = join(home, "project");
  mkdirSync(root);
  database.sqlite
    .prepare("INSERT INTO projects (id,name,path,default_branch) VALUES ('p','test',?,'main')")
    .run(root);
  const agent = new ScriptedAgent({
    rules: [
      {
        match: "^尋ねて",
        steps: [
          { text: "認証の修正を終えました。" },
          {
            tool: "mcp__sukuna__ask_developer",
            input: { questions: [{ text: commit }, { text: table }] },
          },
          { end: "success" },
        ],
      },
    ],
    fallback: [{ text: "対応しました。" }, { end: "success" }],
  });
  const runner = await startRunnerApp({
    database,
    agent,
    environment: testEnvironment(home),
    log: () => {},
  });
  const notices: RunnerNotice[] = [];
  runner.changes.subscribe((notice) => notices.push(notice));
  const api = createApp({
    build: "test",
    recap: createRecapDependencies(
      () => database.db,
      () => {},
    ),
  });
  cleanups.push(async () => {
    await runner.shutdown();
    database.close();
    removeTempHome(home);
  });
  return {
    agent,
    notices,
    start: async (message: string) => {
      const id = (
        await runner.runtime.start({
          projectId: "p",
          cwd: root,
          kind: "chat",
          title: "会話",
          message,
        })
      )._unsafeUnwrap().conversationId;
      await vi.waitFor(() =>
        expect(
          database.sqlite
            .prepare("SELECT run_state FROM conversations WHERE id = ? AND last_seq > 1")
            .get(id),
        ).toEqual({ run_state: "idle" }),
      );
      return id;
    },
    toolUseSeq: (id: string) =>
      (
        database.sqlite
          .prepare(
            "SELECT seq FROM conversation_events WHERE conversation_id = ? AND type = 'tool_use'",
          )
          .get(id) as { seq: number }
      ).seq,
    recap: async (id: string) =>
      recapResponseSchema.parse(
        await (
          await api.request(`/api/conversations/${id}/recap`, {}, incomingWith("127.0.0.1", 50000))
        ).json(),
      ),
  };
}

it("（US-073）AI が質問を渡すツールで判断を求めると、渡した文が要約されずに 1 件ずつ質問の一覧に加わり、直近の変化が配られる", async () => {
  const f = await fixture();

  const id = await f.start("尋ねて");

  const seq = f.toolUseSeq(id);
  expect((await f.recap(id)).questions).toEqual([
    { id: `${id}:${seq}:0`, seq, kind: "text", text: commit },
    { id: `${id}:${seq}:1`, seq, kind: "text", text: table },
  ]);
  expect(f.notices).toContainEqual({
    kind: "conversation_parts",
    conversation_id: id,
    parts: ["recap"],
  });
});
