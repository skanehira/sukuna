import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { createTimelineFilePort } from "../../conversation/adapter/timeline-file";
import { incomingWith } from "../../identity/test-support";
import { createInboxRepository } from "./inbox-repository";

let home: string;
let database: OpenedDatabase;
beforeEach(() => {
  home = createTempHome();
  database = openMigratedDatabase(home);
  mkdirSync(join(home, "timeline/sessions"), { recursive: true });
});
afterEach(() => {
  database.close();
  removeTempHome(home);
});

it("（US-078）実装中の issue のカードは、担当の会話のタイムラインのファイルから、進行中の木の割合を返す", async () => {
  database.db
    .insert(projects)
    .values({ id: "p", name: "shop-api", path: "/p", defaultBranch: "main" })
    .run();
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
  const add = (id: string, parent: string | null, status: string, weight = 1) => ({
    op: "add",
    id,
    ...(parent === null ? {} : { parent }),
    title: id,
    status,
    weight,
  });
  writeFileSync(
    join(home, "timeline/sessions/session.json"),
    JSON.stringify({
      version: 1,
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
    }),
  );
  const app = createApp({
    build: "test",
    inbox: { repository: createInboxRepository(() => database.db), resetTime: () => "" },
    progress: {
      repository: createProgressRepository(database.db),
      timeline: createTimelineFilePort({ configDir: home, sleep: async () => {} }),
    },
  });
  const body = inboxResponseSchema.parse(
    await (await app.request("/api/inbox", {}, incomingWith("127.0.0.1", 1234))).json(),
  );
  expect(
    body.columns.find((c) => c.name === "implementing")?.cards.map((c) => [c.key, c.progress]),
  ).toEqual([["issue:i", 37.5]]);
});
