import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import { createAutoCloseStore } from "./auto-close-store";
import { SqliteConversationStore } from "./sqlite-conversation-store";

let home: string;
let database: OpenedDatabase;
beforeEach(() => {
  home = createTempHome();
  database = openMigratedDatabase(home);
  database.sqlite.exec(`
    INSERT INTO projects (id,name,path,default_branch) VALUES ('p','test','/p','main');
    INSERT INTO conversations (id,project_id,kind,cwd,last_seq) VALUES ('c','p','chat','/p',1);
    INSERT INTO conversation_events (conversation_id,seq,type,payload,created_at) VALUES ('c',1,'turn_end','{}',11);
    INSERT INTO issues (id,project_id,number,title,body,state,created_conversation_id,created_at,updated_at) VALUES ('i','p',1,'題名','','triage','c',5,5);
  `);
});
afterEach(() => {
  database.close();
  removeTempHome(home);
});

function closeIfDone(now: number) {
  const store = new SqliteConversationStore(database.sqlite, database.directories.state);
  return store.transaction(() =>
    createAutoCloseStore(database.db, store).closeIfDone("c", 11, now),
  );
}
const columns = () =>
  database.sqlite
    .prepare(
      "SELECT closed_at AS closedAt, no_question_turn_at AS noQuestionTurnAt FROM conversations WHERE id='c'",
    )
    .get();

it("US-084: issue を作った会話の番が判断待ちの質問なしで終わると、閉じた時刻と記録 auto_closed を書き、閉じた会話を返す", () => {
  const closed = closeIfDone(30);

  expect({
    closed,
    columns: columns(),
    recorded: database.sqlite
      .prepare(
        "SELECT seq, type, payload, created_at AS createdAt FROM conversation_events WHERE conversation_id='c' AND seq=2",
      )
      .get(),
  }).toEqual({
    closed: { closedAt: 30, seq: 2, runState: "idle", projectId: "p", issueId: null, threads: [] },
    columns: { closedAt: 30, noQuestionTurnAt: 11 },
    recorded: { seq: 2, type: "auto_closed", payload: '{"issues":[1]}', createdAt: 30 },
  });
});

const thread = (columns: string, values: string) =>
  `INSERT INTO conversations (id,project_id,kind,parent_conversation_id,cwd${columns}) VALUES ('t','p','thread','c','/p'${values})`;
it.each([
  {
    name: "届く前の指示がある",
    setup:
      "INSERT INTO queued_instructions (id,conversation_id,text,position,created_at) VALUES ('q','c','次',1,1)",
    closes: false,
    records: false,
  },
  {
    name: "裏のタスクの数が残る",
    setup: "UPDATE conversations SET background_tasks=1 WHERE id='c'",
    closes: false,
    records: false,
  },
  {
    name: "待っている内訳がある",
    setup: `UPDATE conversations SET background_wait='{"tasks":[]}' WHERE id='c'`,
    closes: false,
    records: false,
  },
  {
    name: "スレッドに判断待ちの質問がある",
    setup: `${thread("", "")}; INSERT INTO questions (id,conversation_id,seq,kind,text) VALUES ('tq','t',1,'choice','どうしますか？')`,
    closes: false,
    records: true,
  },
  {
    name: "スレッドの裏のタスクの数が残る",
    setup: thread(",background_tasks", ",1"),
    closes: false,
    records: true,
  },
  {
    name: "スレッドの待っている内訳がある",
    setup: thread(",background_wait", `,'{"tasks":[]}'`),
    closes: false,
    records: true,
  },
  {
    name: "作業中のスレッドが閉じている",
    setup: thread(",run_state,closed_at", ",'working',3"),
    closes: true,
    records: true,
  },
])(
  "US-084: issue を作った会話の番の終わりに、$name なら、閉じるのは $closes で、質問なしの番の時刻を書くのは $records",
  ({ setup, closes, records }) => {
    database.sqlite.exec(setup);

    closeIfDone(30);

    expect(columns()).toEqual({
      closedAt: closes ? 30 : null,
      noQuestionTurnAt: records ? 11 : null,
    });
  },
);
