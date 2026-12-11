import { incomingWith } from "../../identity/test-support";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createApp } from "../../../app";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import {
  conversations,
  conversationEvents,
  issues,
  projects,
  settings,
} from "../../../../shared/db/schema";
import { usageWindowsKeys } from "../../../../shared/status-line";
import { newIssue } from "../../../../shared/issue/rules";
import { createUsageDependencies } from "./usage-routes";

const hour = 60 * 60 * 1000;
const now = 10 * 24 * hour;
let home: string;
let database: OpenedDatabase;
beforeEach(() => {
  home = createTempHome();
  database = openMigratedDatabase(home);
  database.db
    .insert(projects)
    .values([
      { id: "p", name: "在庫", path: home, defaultBranch: "main" },
      { id: "empty", name: "利用なし", path: home + "/empty", defaultBranch: "main" },
      {
        id: "removed",
        name: "解除済み",
        path: home + "/removed",
        defaultBranch: "main",
        removedAt: now,
      },
    ])
    .run();
});
afterEach(() => {
  database.close();
  removeTempHome(home);
});

function seedConversation(
  id: string,
  parent: string | null = null,
  issueId: string | null = null,
  projectId = "p",
) {
  database.db
    .insert(conversations)
    .values({
      id,
      projectId,
      kind: parent ? "thread" : "chat",
      issueId,
      parentConversationId: parent,
      cwd: home,
    })
    .run();
}
function turn(
  conversationId: string,
  seq: number,
  createdAt: number,
  input: number,
  cost: number | null,
) {
  database.db
    .insert(conversationEvents)
    .values({
      conversationId,
      seq,
      createdAt,
      type: "turn_end",
      payload: {
        subtype: "success",
        usage: {
          input_tokens: input,
          output_tokens: 3,
          cache_read_input_tokens: 2,
          cache_creation_input_tokens: 1,
        },
        cost_usd: cost,
        duration_ms: 40,
        permission_denials: 0,
      },
    })
    .run();
}
function request() {
  return createApp({
    build: "test",
    usage: createUsageDependencies(
      () => database,
      () => now,
    ),
  }).request("/api/usage", undefined, incomingWith("127.0.0.1", 5000));
}

it("期間の境界にある番とスレッドを元のissueに数え、累計料金の差だけを集計する", async () => {
  database.db
    .insert(issues)
    .values({ ...newIssue("i", "p", 7, 1, false), title: "在庫の整理" })
    .run();
  seedConversation("main", null, "i");
  seedConversation("thread", "main");
  seedConversation("nested", "thread");
  seedConversation("ordinary");
  seedConversation("historical", null, null, "removed");
  turn("main", 1, now - 7 * 24 * hour - 1, 101, 4);
  turn("main", 2, now - 7 * 24 * hour, 4, 5);
  turn("main", 3, now - 5 * hour - 1, 8, 7);
  turn("main", 4, now - 5 * hour, 16, 8);
  turn("thread", 1, now - hour, 24, 3);
  turn("nested", 1, now - 2 * hour, 1, 1);
  turn("ordinary", 1, now - 2 * hour, 2, 2);
  turn("historical", 1, now - 2 * hour, 48, 4);
  const response = await request();
  expect({ status: response.status, value: await response.json() }).toEqual({
    status: 200,
    value: {
      now,
      rateLimit: null,
      projects: [
        {
          projectId: "p",
          name: "在庫",
          total: { tokens5h: 67, tokens7d: 91, costUsd7d: 10 },
          issues: [
            {
              issueId: "i",
              number: 7,
              title: "在庫の整理",
              tokens5h: 59,
              tokens7d: 83,
              costUsd7d: 8,
            },
          ],
          withoutIssue: { tokens5h: 8, tokens7d: 8, costUsd7d: 2 },
        },
      ],
    },
  });
});

it("保存された超過利用と観測日時を返す", async () => {
  database.db
    .insert(settings)
    .values({
      key: "usage.rate_limit",
      value: {
        status: "rejected",
        resetsAt: now + hour,
        observedAt: now - 1,
        overageStatus: "allowed",
      },
    })
    .run();
  const response = await request();
  expect({ status: response.status, value: await response.json() }).toEqual({
    status: 200,
    value: {
      now,
      projects: [],
      rateLimit: {
        status: "rejected",
        resetsAt: now + hour,
        observedAt: now - 1,
        usingOverage: true,
      },
    },
  });
});

function windowsRequest() {
  return createApp({
    build: "test",
    usage: createUsageDependencies(
      () => database,
      () => now,
    ),
  }).request("/api/usage/windows", undefined, incomingWith("127.0.0.1", 5000));
}

it("ランナーが保存した利用枠の最後の値を返す", async () => {
  const windows = {
    fiveHour: null,
    sevenDay: { percent: 78, resetsAt: 1_796_540_400_000 },
    observedAt: now - 1,
  };
  database.db.insert(settings).values({ key: "usage.windows", value: windows }).run();
  const response = await windowsRequest();
  expect({ status: response.status, value: await response.json() }).toEqual({
    status: 200,
    value: { windows: { claude: windows, codex: null }, providers: ["claude"] },
  });
});

it("保存済みの利用枠を返し、登録を解除すると対象のプロバイダーだけを一覧から外す", async () => {
  const windows = {
    claude: {
      fiveHour: null,
      sevenDay: { percent: 78, resetsAt: 1_796_540_400_000 },
      observedAt: now - 1,
    },
    codex: {
      fiveHour: { percent: 23, resetsAt: null },
      sevenDay: null,
      observedAt: now,
    },
  };
  database.db
    .insert(settings)
    .values([
      { key: usageWindowsKeys.claude, value: windows.claude },
      { key: usageWindowsKeys.codex, value: windows.codex },
    ])
    .run();
  database.db
    .insert(projects)
    .values({
      id: "codex",
      name: "Codex",
      path: home + "/codex",
      defaultBranch: "main",
      provider: "codex",
    })
    .run();

  const joined = await windowsRequest();
  expect({ status: joined.status, value: await joined.json() }).toEqual({
    status: 200,
    value: { windows, providers: ["claude", "codex"] },
  });

  database.sqlite.prepare("UPDATE projects SET removed_at = ? WHERE id = 'codex'").run(now);
  const removed = await windowsRequest();

  expect({ status: removed.status, value: await removed.json() }).toEqual({
    status: 200,
    value: { windows, providers: ["claude"] },
  });
});

it("利用枠をまだ受け取っていなければ各プロバイダーの利用枠を null で返す", async () => {
  const response = await windowsRequest();
  expect({ status: response.status, value: await response.json() }).toEqual({
    status: 200,
    value: { windows: { claude: null, codex: null }, providers: ["claude"] },
  });
});

it("料金が null の番を挟むと、トークンには含め、料金の差は直前に料金があった番から求める", async () => {
  seedConversation("main");
  turn("main", 1, now - 8 * 24 * hour, 100, 3);
  turn("main", 2, now - hour, 5, null);
  turn("main", 3, now, 1, 4);

  const response = await request();

  const totals = { tokens5h: 18, tokens7d: 18, costUsd7d: 1 };
  expect({ status: response.status, value: await response.json() }).toEqual({
    status: 200,
    value: {
      now,
      rateLimit: null,
      projects: [{ projectId: "p", name: "在庫", total: totals, issues: [], withoutIssue: totals }],
    },
  });
});

it("同じプロバイダーに戻したあとの累計料金は切り替え前の累計との差を取らない", async () => {
  seedConversation("switched");
  turn("switched", 1, now - hour, 4, 8);
  database.db
    .insert(conversationEvents)
    .values([
      {
        conversationId: "switched",
        seq: 2,
        createdAt: now - hour,
        type: "provider_changed",
        payload: { from: "claude", to: "codex" },
      },
      {
        conversationId: "switched",
        seq: 4,
        createdAt: now - hour,
        type: "provider_changed",
        payload: { from: "codex", to: "claude" },
      },
    ])
    .run();
  turn("switched", 3, now - hour, 4, null);
  turn("switched", 5, now - hour, 4, 2);
  turn("switched", 6, now - hour, 4, 5);

  const response = await request();
  expect(await response.json()).toMatchObject({
    projects: [{ projectId: "p", total: { tokens5h: 40, tokens7d: 40, costUsd7d: 13 } }],
  });
});
