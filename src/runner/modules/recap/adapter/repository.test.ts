import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import { createRunnerRecapRepository } from "./repository";

let home: string;
let database: OpenedDatabase;
beforeEach(() => {
  home = createTempHome();
  database = openMigratedDatabase(home);
  database.sqlite
    .prepare("INSERT INTO projects (id,name,path,default_branch) VALUES ('p','test','/p','main')")
    .run();
  database.sqlite
    .prepare("INSERT INTO conversations (id,project_id,kind,cwd) VALUES ('c','p','chat','/p')")
    .run();
});
afterEach(() => {
  database.close();
  removeTempHome(home);
});

it("US-073: 開発者の発言の後に前の番の文章の質問を足しても、番ごとの更新に渡す未回答の質問に入れない", () => {
  database.sqlite
    .prepare(
      "INSERT INTO conversation_events (conversation_id,seq,type,payload,created_at) VALUES ('c',3,'user_message',?,1)",
    )
    .run(JSON.stringify({ text: "次の指示", origin: "developer", images: [] }));
  const question = database.sqlite.prepare(
    "INSERT INTO questions (id,conversation_id,seq,kind,text) VALUES (?,'c',?,'text',?)",
  );
  question.run("earlier", 2, "前の番の質問");
  question.run("current", 4, "今の番の質問");

  expect(createRunnerRecapRepository(database.db).questions("c")).toEqual([
    { id: "current", text: "今の番の質問" },
  ]);
});
