import { startRunnerApp } from "../../../../runner/app";
import { ScriptedAgent } from "../../../../runner/modules/conversation/adapter/scripted-agent";
import { testEnvironment } from "../../../../test/directories";
import { progressResponseSchema } from "../../../../shared/progress/schema";
import { seedTimelineImport } from "../../../../shared/progress/test-helpers";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { conversations, issues, projects } from "../../../../shared/db/schema";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import { inboxResponseSchema } from "../../../../shared/inbox/schema";
import { createApp } from "../../../app";
import { createProgressRepository } from "../../conversation/adapter/progress-repository";
import { incomingWith } from "../../identity/test-support";
import { createInboxRepository } from "./inbox-repository";

let home: string;
let database: OpenedDatabase;
beforeEach(() => {
  home = createTempHome();
  database = openMigratedDatabase(home);
  database.db
    .insert(projects)
    .values({ id: "p", name: "shop-api", path: "/p", defaultBranch: "main" })
    .run();
});
afterEach(() => {
  database.close();
  removeTempHome(home);
});

const add = (id: string, parent: string | null, status: string, weight = 1) => ({
  op: "add",
  id,
  ...(parent === null ? {} : { parent }),
  title: id,
  status,
  weight,
});
function writeTimeline(id: string) {
  seedTimelineImport(database.db, id, {
    journal: [
      {
        at: 1,
        toolUseId: "t1",
        ops: [
          add("done-tree", null, "completed"),
          add("tree", null, "in_progress"),
          add("a", "tree", "completed", 3),
          add("b", "tree", "in_progress", 5),
        ],
      },
    ],
    reports: [],
  });
}
function boardApp() {
  return createApp({
    build: "test",
    inbox: { repository: createInboxRepository(() => database.db), resetTime: () => "" },
    progress: {
      repository: createProgressRepository(database.db, database.sqlite),
    },
  });
}

async function implementingCards() {
  const app = boardApp();
  const body = inboxResponseSchema.parse(
    await (await app.request("/api/inbox", {}, incomingWith("127.0.0.1", 1234))).json(),
  );
  return body.columns
    .find((c) => c.name === "implementing")
    ?.cards.map((c) => [c.key, c.sign, c.progress, c.tree]);
}

it("（US-078）実装中の issue のカードは、担当の会話の保存したタイムラインから、進行中の木の割合と、進行中のタスクの題名と木を足した時刻を返す", async () => {
  database.db
    .insert(issues)
    .values({
      id: "i",
      projectId: "p",
      number: 43,
      title: "注文 CSV",
      state: "implementing",
      createdAt: 10,
      updatedAt: 10,
    })
    .run();
  database.db
    .insert(conversations)
    .values({
      id: "impl",
      projectId: "p",
      kind: "impl",
      issueId: "i",
      cwd: "/p",
      sessionId: "session",
      runState: "working",
    })
    .run();
  writeTimeline("impl");
  expect(await implementingCards()).toEqual([
    ["issue:i", "working", 37.5, { task: "b", startedAt: 1 }],
  ]);
});

it("（US-002）issue を作らずに会話で実装を頼み、AI が実装を始めたことを知らせると、その会話のカードは実装中のカラムに作業中として出て、タイムラインの木の割合を返す", async () => {
  database.db
    .insert(conversations)
    .values({
      id: "chat",
      projectId: "p",
      kind: "chat",
      cwd: "/p",
      sessionId: "session",
      runState: "working",
      stage: "implement",
      stageChangedAt: 10,
    })
    .run();
  writeTimeline("chat");
  expect(await implementingCards()).toEqual([
    ["conversation:chat", "working", 37.5, { task: "b", startedAt: 1 }],
  ]);
});

it("移行済みの計画の更新前後で、一覧と同じ会話の進捗が一致する", async () => {
  const agent = new ScriptedAgent({
    rules: [
      {
        match: "^更新$",
        steps: [
          {
            tool: "mcp__sukuna__timeline_tasks",
            input: { ops: [{ op: "update", id: "b", done: [4, 5] }] },
          },
          { hold: true },
        ],
      },
    ],
  });
  const runner = await startRunnerApp({
    database,
    agent,
    environment: testEnvironment(home),
    log: () => {},
  });
  try {
    const id = "migrated-implementation";
    database.db
      .insert(issues)
      .values({
        id: "migration-issue",
        projectId: "p",
        number: 44,
        title: "注文 CSV",
        state: "implementing",
        createdAt: 10,
        updatedAt: 10,
      })
      .run();
    database.db
      .insert(conversations)
      .values({
        id,
        projectId: "p",
        issueId: "migration-issue",
        kind: "impl",
        cwd: "/p",
        sessionId: "session",
        runState: "idle",
      })
      .run();
    writeTimeline(id);
    const percentages = async () => {
      const response = await boardApp().request(
        `/api/conversations/${id}/progress`,
        {},
        incomingWith("127.0.0.1", 1234),
      );
      const { timeline } = progressResponseSchema.parse(await response.json());
      return [
        (await implementingCards())?.find(([key]) => key === "issue:migration-issue")?.[2],
        (timeline?.trees.find(({ id }) => id === "tree")?.completed ?? -1) * 100,
      ];
    };
    expect(await percentages()).toEqual([37.5, 37.5]);
    (
      await runner.runtime.send(id, { text: "更新", images: [], origin: "developer" })
    )._unsafeUnwrap();
    await expect.poll(percentages).toEqual([87.5, 87.5]);
  } finally {
    await runner.shutdown();
  }
});
