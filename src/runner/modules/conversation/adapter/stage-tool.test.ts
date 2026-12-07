import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ConversationStage } from "../../../../shared/activity/stage";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import { AppToolRegistry } from "../usecase/app-tool-registry";
import { SqliteConversationStore } from "./sqlite-conversation-store";
import { registerStageTool } from "./stage-tool";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(stage: ConversationStage | null) {
  const home = createTempHome();
  const database = openMigratedDatabase(home);
  cleanups.push(() => {
    database.close();
    removeTempHome(home);
  });
  database.sqlite
    .prepare("INSERT INTO projects (id,name,path,default_branch) VALUES ('p','p','/tmp','main')")
    .run();
  database.sqlite
    .prepare(
      "INSERT INTO conversations (id,project_id,kind,cwd,stage,stage_changed_at) VALUES ('c','p','chat','/tmp',?,?)",
    )
    .run(stage, stage === null ? null : 100);
  const changed: string[] = [];
  const registry = new AppToolRegistry();
  registerStageTool(registry, {
    store: new SqliteConversationStore(database.sqlite, database.directories.state),
    now: () => 500,
    changed: (id) => changed.push(id),
  });
  const tool = registry.all("chat").find((t) => t.name === "report_conversation_stage")!;
  return {
    changed,
    registry,
    report: (stage: unknown) =>
      tool.handler({ stage }, { conversationId: "c", projectId: "p", issueId: null }),
    saved: () =>
      database.sqlite
        .prepare("SELECT stage, stage_changed_at AS changedAt FROM conversations WHERE id='c'")
        .get(),
  };
}

describe("会話の工程を知らせるツール", () => {
  it("開いている会話で、今と違う工程を知らせると、工程と受けた時刻を書いて変化を知らせる", async () => {
    const f = fixture("implement");
    expect(await f.report("review")).toEqual({ text: "記録しました", isError: false });
    expect(f.saved()).toEqual({ stage: "review", changedAt: 500 });
    expect(f.changed).toEqual(["c"]);
  });

  it.each([
    ["今と同じ工程", "implement", "implement"],
    ["空の工程に応答", null, "reply"],
  ] as const)(
    "開いている会話で%sを知らせると、何も書かずに記録しましたと返す",
    async (_case, stage, reported) => {
      const f = fixture(stage);
      expect(await f.report(reported)).toEqual({ text: "記録しました", isError: false });
      expect(f.saved()).toEqual({ stage, changedAt: stage === null ? null : 100 });
      expect(f.changed).toEqual([]);
    },
  );

  it("範囲の外の工程は受け付けず、工程を変えない", async () => {
    const f = fixture(null);
    expect(await f.report("triage")).toEqual({
      text: "stage には reply・design・implement・review・pr・ci・merge のどれかを渡してください。",
      isError: true,
    });
    expect(f.saved()).toEqual({ stage: null, changedAt: null });
    expect(f.changed).toEqual([]);
  });

  it("開発者が始めた会話には、許可の確認なしで使えるツールとして渡す", () => {
    const f = fixture(null);
    expect(f.registry.all("chat").map((t) => [t.name, t.autoAllow])).toEqual([
      ["report_conversation_stage", true],
    ]);
  });
});
