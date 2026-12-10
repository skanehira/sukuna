import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import { SqliteConversationStore } from "../../conversation/adapter/sqlite-conversation-store";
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

  const store = new SqliteConversationStore(database.sqlite, database.directories.state);
  expect(createRunnerRecapRepository(database.db, store).questions("c")).toEqual([
    { id: "current", text: "今の番の質問" },
  ]);
});

it("文章の質問のあとに送った発言を取り消すと、その質問は未回答の質問に残る", () => {
  const event = database.sqlite.prepare(
    "INSERT INTO conversation_events (conversation_id,seq,type,payload,created_at) VALUES ('c',?,?,?,1)",
  );
  database.sqlite
    .prepare("INSERT INTO questions (id,conversation_id,seq,kind,text) VALUES (?,'c',?,'text',?)")
    .run("asked", 1, "どちらにしますか");
  event.run(2, "user_message", JSON.stringify({ text: "A で", origin: "developer", images: [] }));
  event.run(3, "retracted", JSON.stringify({ seq: 2, client_id: "reply" }));

  const store = new SqliteConversationStore(database.sqlite, database.directories.state);
  expect(createRunnerRecapRepository(database.db, store).questions("c")).toEqual([
    { id: "asked", text: "どちらにしますか" },
  ]);
});

it("取り消した返事を送り直すと、ほかの会話の取り消しに関わらず、文章の質問は答え済みになる", () => {
  database.sqlite
    .prepare("INSERT INTO conversations (id,project_id,kind,cwd) VALUES ('d','p','chat','/p')")
    .run();
  const event = database.sqlite.prepare(
    "INSERT INTO conversation_events (conversation_id,seq,type,payload,created_at) VALUES (?,?,?,?,1)",
  );
  database.sqlite
    .prepare("INSERT INTO questions (id,conversation_id,seq,kind,text) VALUES (?,'c',?,'text',?)")
    .run("asked", 1, "どちらにしますか");
  const reply = JSON.stringify({ text: "A で", origin: "developer", images: [] });
  event.run("c", 2, "user_message", reply);
  event.run("c", 3, "retracted", JSON.stringify({ seq: 2, client_id: "reply" }));
  event.run("c", 4, "user_message", reply);
  event.run("d", 1, "retracted", JSON.stringify({ seq: 4, client_id: "other" }));

  const store = new SqliteConversationStore(database.sqlite, database.directories.state);
  expect(createRunnerRecapRepository(database.db, store).questions("c")).toEqual([]);
});

it("書き直しを頼んだ質問が保存されていないときは、書き直した番の質問を足す", () => {
  database.sqlite
    .prepare(
      "INSERT INTO conversation_events (conversation_id,seq,type,payload,created_at) VALUES ('c',1,'turn_end','{}',1)",
    )
    .run();
  const repository = createRunnerRecapRepository(
    database.db,
    new SqliteConversationStore(database.sqlite, database.directories.state),
  );

  repository.save(
    "c",
    0,
    { startSeq: 1, endSeq: 1, events: [] },
    {
      questions: [{ id: "rewritten", seq: 1, text: "Q1. 表の書式をどれにしますか?" }],
      answered: [],
      requested: ["lost"],
    },
    2,
  );

  expect(
    database.sqlite
      .prepare("SELECT id, text, answered FROM questions WHERE conversation_id='c'")
      .all(),
  ).toEqual([{ id: "rewritten", text: "Q1. 表の書式をどれにしますか?", answered: 0 }]);
});

function closableConversation() {
  database.sqlite
    .prepare(
      "INSERT INTO issues (id,project_id,number,title,body,state,created_conversation_id,created_at,updated_at) VALUES ('i','p',1,'題名','','triage','c',5,5)",
    )
    .run();
  const repository = createRunnerRecapRepository(
    database.db,
    new SqliteConversationStore(database.sqlite, database.directories.state),
  );
  const columns = database.sqlite.prepare(
    "SELECT closed_at AS closedAt, no_question_turn_at AS noQuestionTurnAt FROM conversations WHERE id='c'",
  );
  return {
    turnEnds(...times: number[]) {
      const event = database.sqlite.prepare(
        "INSERT INTO conversation_events (conversation_id,seq,type,payload,created_at) VALUES ('c',?,'turn_end','{}',?)",
      );
      times.forEach((at, index) => event.run(index + 1, at));
      database.sqlite.prepare("UPDATE conversations SET last_seq=? WHERE id='c'").run(times.length);
    },
    save: (reflectedSeq: number, endSeq: number, createdAt: number, now: number) =>
      repository.save(
        "c",
        reflectedSeq,
        {
          startSeq: endSeq,
          endSeq,
          events: [{ seq: endSeq, type: "turn_end", payload: {}, createdAt }],
        },
        { questions: [], answered: [], requested: [] },
        now,
      ),
    columns: () => columns.get(),
  };
}

it("US-084: issue を作った会話で、反映した番の後に別の番が終わっていれば閉じず、最後の番を反映したときに閉じる", () => {
  const conversation = closableConversation();
  conversation.turnEnds(11, 21);

  expect(conversation.save(0, 1, 11, 30)).toBeNull();
  expect(conversation.columns()).toEqual({ closedAt: null, noQuestionTurnAt: null });

  expect(conversation.save(1, 2, 21, 40)).toEqual({
    closedAt: 40,
    seq: 3,
    runState: "idle",
    projectId: "p",
    issueId: null,
    threads: [],
  });
  expect(conversation.columns()).toEqual({ closedAt: 40, noQuestionTurnAt: 21 });
});

const threadTurnEnd =
  "INSERT INTO conversation_events (conversation_id,seq,type,payload,created_at) VALUES ('t',1,'turn_end','{}',1)";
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
    name: "スレッドの最後の番が反映されていない",
    setup: `${thread("", "")}; ${threadTurnEnd}`,
    closes: false,
    records: true,
  },
  {
    name: "スレッドの最後の番の反映に失敗している",
    setup: `${thread(",recap_failed_at", ",1")}; ${threadTurnEnd}`,
    closes: true,
    records: true,
  },
  {
    name: "スレッドの前の番の反映に失敗し、最後の番が反映されていない",
    setup: `${thread(",recap_failed_at,last_seq", ",2,2")}; ${threadTurnEnd}; INSERT INTO conversation_events (conversation_id,seq,type,payload,created_at) VALUES ('t',2,'turn_end','{}',5)`,
    closes: false,
    records: true,
  },
  {
    name: "スレッドに判断待ちの質問がある",
    setup: `${thread("", "")}; INSERT INTO questions (id,conversation_id,seq,kind,text) VALUES ('tq','t',1,'text','どうしますか？')`,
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
  "US-084: issue を作った会話の最後の番を反映するとき、$name なら、閉じるのは $closes で、質問なしの番の時刻を書くのは $records",
  ({ setup, closes, records }) => {
    const conversation = closableConversation();
    conversation.turnEnds(11);
    database.sqlite.exec(setup);

    conversation.save(0, 1, 11, 30);

    expect(conversation.columns()).toEqual({
      closedAt: closes ? 30 : null,
      noQuestionTurnAt: records ? 11 : null,
    });
  },
);
