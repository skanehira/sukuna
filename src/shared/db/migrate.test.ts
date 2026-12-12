import type Database from "better-sqlite3";
import { describe, expect, it } from "vite-plus/test";
import { applyMigrations, migrations, type Migration } from "./migrate";
import { openDatabase } from "./open";
import { createTempHome, openMigratedDatabase, removeTempHome, tableNames } from "./test-helpers";
import { directoriesIn } from "../../test/directories";

function countMigrations(sqlite: Database.Database): number {
  const row = sqlite.prepare("SELECT COUNT(*) AS count FROM __drizzle_migrations").get() as {
    count: number;
  };
  return row.count;
}

describe("マイグレーション", () => {
  it("登録済みと解除済みの両方を、解除時刻とパスを保ってデフォルトへ移す", () => {
    const home = createTempHome();
    const opened = openDatabase(directoriesIn(home));
    const { sqlite } = opened;
    try {
      const at = migrations.findIndex(({ tag }) => tag.startsWith("0019_"));
      applyMigrations(sqlite, migrations.slice(0, at))._unsafeUnwrap();
      sqlite.exec(
        "INSERT INTO projects (id,name,path,default_branch,removed_at) VALUES ('a','a','/a','main',NULL), ('b','b','/b','main',1)",
      );
      applyMigrations(sqlite, migrations)._unsafeUnwrap();
      const workspace = { id: "00000000000000000000000000", name: "デフォルト" };
      expect(sqlite.prepare("SELECT id,name FROM workspaces").all()).toEqual([workspace]);
      expect(
        sqlite.prepare("SELECT id,path,removed_at,workspace_id FROM projects ORDER BY id").all(),
      ).toEqual([
        { id: "a", path: "/a", removed_at: null, workspace_id: workspace.id },
        { id: "b", path: "/b", removed_at: 1, workspace_id: workspace.id },
      ]);
    } finally {
      opened.close();
      removeTempHome(home);
    }
  });
  it("SQLiteが解析できない深さのツール入力があっても索引を追加し、その入力を保存できる", () => {
    const home = createTempHome();
    const opened = openDatabase(directoriesIn(home));
    const payload = `{"tool_use_id":"deep","name":"Read","input":${"[".repeat(1100)}0${"]".repeat(1100)}}`;
    try {
      const queryIndexes = migrations.findIndex(({ tag }) => tag === "0017_query_indexes");
      expect(queryIndexes).toBeGreaterThan(0);
      applyMigrations(opened.sqlite, migrations.slice(0, queryIndexes))._unsafeUnwrap();
      opened.sqlite.exec(
        "INSERT INTO conversations (id, project_id, kind, cwd) VALUES ('c', 'p', 'chat', '/work')",
      );
      const insert = opened.sqlite.prepare(
        "INSERT INTO conversation_events (conversation_id, seq, type, payload, created_at) VALUES ('c', ?, 'tool_use', ?, 10)",
      );
      insert.run(1, payload);

      applyMigrations(opened.sqlite, migrations)._unsafeUnwrap();
      insert.run(2, payload);

      expect(
        opened.sqlite.prepare("SELECT seq, payload FROM conversation_events ORDER BY seq").all(),
      ).toEqual([
        { seq: 1, payload },
        { seq: 2, payload },
      ]);
    } finally {
      opened.close();
      removeTempHome(home);
    }
  });

  it("構造化コメントの列を足しても既存のキューと会話イベントをそのまま読める", () => {
    const home = createTempHome();
    const opened = openDatabase(directoriesIn(home));
    try {
      expect(applyMigrations(opened.sqlite, migrations.slice(0, 1)).isOk()).toBe(true);
      opened.sqlite.exec(
        "INSERT INTO conversations (id, project_id, kind, cwd) VALUES ('c', 'p', 'chat', '/work')",
      );
      opened.sqlite.exec(
        "INSERT INTO queued_instructions (id, conversation_id, text, images, position, client_id, created_at) VALUES ('q', 'c', '旧入力', '[\"image\"]', 1, 'client', 10)",
      );
      opened.sqlite
        .prepare(
          "INSERT INTO conversation_events (conversation_id, seq, type, payload, created_at) VALUES ('c', 1, 'user_message', ?, 10)",
        )
        .run(JSON.stringify({ text: "旧発言", images: [], origin: "developer" }));
      expect(applyMigrations(opened.sqlite, migrations).isOk()).toBe(true);
      expect(
        opened.sqlite
          .prepare(
            "SELECT id, conversation_id, text, images, position, client_id, created_at, timeline_comments FROM queued_instructions",
          )
          .all(),
      ).toEqual([
        {
          id: "q",
          conversation_id: "c",
          text: "旧入力",
          images: '["image"]',
          position: 1,
          client_id: "client",
          created_at: 10,
          timeline_comments: null,
        },
      ]);
      expect(opened.sqlite.prepare("SELECT payload FROM conversation_events").all()).toEqual([
        { payload: JSON.stringify({ text: "旧発言", images: [], origin: "developer" }) },
      ]);
    } finally {
      opened.close();
      removeTempHome(home);
    }
  });
  it("相談の範囲を保存する列を追加しても、以前の下書きと預けた相談コメントを保つ", () => {
    const home = createTempHome();
    const opened = openDatabase(directoriesIn(home));
    const comments = JSON.stringify([{ task_id: "task", text: "相談本文" }]);
    try {
      expect(applyMigrations(opened.sqlite, migrations.slice(0, 2)).isOk()).toBe(true);
      opened.sqlite.exec(
        "INSERT INTO conversations (id, project_id, kind, cwd) VALUES ('c', 'p', 'chat', '/work')",
      );
      opened.sqlite
        .prepare(
          "INSERT INTO drafts (conversation_id, text, images, updated_at, updated_by) VALUES ('c', '下書き', ?, 20, 'tab')",
        )
        .run(JSON.stringify(["image"]));
      opened.sqlite
        .prepare(
          "INSERT INTO queued_instructions (id, conversation_id, text, images, position, client_id, created_at, timeline_comments) VALUES ('q', 'c', '相談の指示', '[]', 1, 'client', 21, ?)",
        )
        .run(comments);
      expect(applyMigrations(opened.sqlite, migrations).isOk()).toBe(true);
      expect(
        opened.sqlite
          .prepare("SELECT text, images, updated_at, updated_by, timeline_anchors FROM drafts")
          .all(),
      ).toEqual([
        {
          text: "下書き",
          images: '["image"]',
          updated_at: 20,
          updated_by: "tab",
          timeline_anchors: null,
        },
      ]);
      expect(
        opened.sqlite
          .prepare("SELECT text, timeline_comments, timeline_anchors FROM queued_instructions")
          .all(),
      ).toEqual([{ text: "相談の指示", timeline_comments: comments, timeline_anchors: null }]);
    } finally {
      opened.close();
      removeTempHome(home);
    }
  });

  it("複数のストック対応を追加しても既存の単数の対応を保つ", () => {
    const home = createTempHome();
    const opened = openDatabase(directoriesIn(home));
    try {
      const deliveryContext = migrations.findIndex(({ statements }) =>
        statements.some((statement) => statement.includes("ADD `delivery_context`")),
      );
      expect(deliveryContext).toBeGreaterThan(0);
      expect(applyMigrations(opened.sqlite, migrations.slice(0, deliveryContext)).isOk()).toBe(
        true,
      );
      opened.sqlite.exec(
        "INSERT INTO conversations (id, project_id, kind, cwd) VALUES ('c','p','chat','/work');" +
          "INSERT INTO queued_instructions (id, conversation_id, text, position, stock_item_id, created_at) VALUES ('q','c','確認する',1,'stock',10)",
      );
      expect(applyMigrations(opened.sqlite, migrations).isOk()).toBe(true);
      expect(
        opened.sqlite
          .prepare("SELECT text, stock_item_id, delivery_context FROM queued_instructions")
          .get(),
      ).toEqual({
        text: "確認する",
        stock_item_id: "stock",
        delivery_context: null,
      });
    } finally {
      opened.close();
      removeTempHome(home);
    }
  });

  it("質問なしの番の時刻の列を足すと、既存の会話には最後の番の終わりの時刻が入る", () => {
    const home = createTempHome();
    const opened = openDatabase(directoriesIn(home));
    try {
      const before = migrations.findIndex(({ tag }) => tag.startsWith("0008_"));
      expect(before).toBeGreaterThan(0);
      expect(applyMigrations(opened.sqlite, migrations.slice(0, before)).isOk()).toBe(true);
      const record = opened.sqlite.prepare(
        "INSERT INTO conversation_events (conversation_id, seq, type, payload, created_at) VALUES (?, ?, ?, '{}', ?)",
      );
      opened.sqlite.exec(
        "INSERT INTO conversations (id, project_id, kind, cwd) VALUES ('ended','p','chat','/work'), ('silent','p','chat','/work')",
      );
      record.run("ended", 1, "turn_end", 10);
      record.run("ended", 2, "turn_end", 30);
      record.run("ended", 3, "assistant_text", 40);
      record.run("silent", 1, "user_message", 50);
      expect(applyMigrations(opened.sqlite, migrations).isOk()).toBe(true);
      expect(
        opened.sqlite
          .prepare("SELECT id, no_question_turn_at FROM conversations ORDER BY id")
          .all(),
      ).toEqual([
        { id: "ended", no_question_turn_at: 30 },
        { id: "silent", no_question_turn_at: null },
      ]);
    } finally {
      opened.close();
      removeTempHome(home);
    }
  });

  it("当て済みのデータベースにもう一度当てても、何も変わらない", () => {
    const home = createTempHome();
    const opened = openMigratedDatabase(home);

    try {
      opened.sqlite
        .prepare("INSERT INTO projects (id, name, path, default_branch) VALUES (?, ?, ?, ?)")
        .run("p1", "プロジェクト", "/repo", "main");
      const before = {
        tables: tableNames(opened.sqlite),
        migrations: countMigrations(opened.sqlite),
      };

      const result = applyMigrations(opened.sqlite, migrations);

      expect(result.isOk()).toBe(true);
      expect({
        tables: tableNames(opened.sqlite),
        migrations: countMigrations(opened.sqlite),
      }).toEqual(before);
      expect(opened.sqlite.prepare("SELECT COUNT(*) AS count FROM projects").get()).toEqual({
        count: 1,
      });
    } finally {
      opened.close();
      removeTempHome(home);
    }
  });

  it("わざと失敗するマイグレーションを当てると、ロールバックされる", () => {
    const home = createTempHome();
    const opened = openDatabase(directoriesIn(home));
    const broken: Migration[] = [
      {
        tag: "0000_broken",
        when: 1,
        statements: ["CREATE TABLE broken (id text)", "CREATE TABLE broken (id text)"],
        hash: "broken",
      },
    ];

    try {
      const result = applyMigrations(opened.sqlite, broken);

      expect(result.isErr()).toBe(true);
      expect(tableNames(opened.sqlite)).toEqual([]);
      expect(
        opened.sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
          )
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      opened.close();
      removeTempHome(home);
    }
  });
});

it("プロバイダーの列を足すと既存のプロジェクトと会話が Claude Code になり、保存済みモデルを保つ", () => {
  const home = createTempHome();
  const opened = openDatabase(directoriesIn(home));
  try {
    const providerMigration = migrations.findIndex(({ statements }) =>
      statements.some((statement) => statement.includes("ADD `provider`")),
    );
    expect(providerMigration).toBeGreaterThan(0);
    applyMigrations(opened.sqlite, migrations.slice(0, providerMigration))._unsafeUnwrap();
    opened.sqlite.exec(
      "INSERT INTO projects (id, name, path, default_branch, model) VALUES ('p', 'old', '/work', 'main', 'sonnet')",
    );
    opened.sqlite.exec(
      "INSERT INTO conversations (id, project_id, kind, cwd) VALUES ('c', 'p', 'chat', '/work')",
    );

    applyMigrations(opened.sqlite, migrations)._unsafeUnwrap();

    expect(
      opened.sqlite
        .prepare("SELECT provider, model, settings_revision FROM projects WHERE id = 'p'")
        .get(),
    ).toEqual({
      provider: "claude",
      model: "sonnet",
      settings_revision: 0,
    });
    expect(
      opened.sqlite.prepare("SELECT provider FROM conversations WHERE id = 'c'").get(),
    ).toEqual({ provider: "claude" });
  } finally {
    opened.close();
    removeTempHome(home);
  }
});

it("回答下書きに版を追加しても、保存済みの通常の回答を保つ", () => {
  const home = createTempHome();
  const opened = openDatabase(directoriesIn(home));
  try {
    const draftRevision = migrations.findIndex(({ statements }) =>
      statements.some((statement) =>
        statement.includes("ALTER TABLE `pending_answers` ADD `revision`"),
      ),
    );
    expect(draftRevision).toBeGreaterThan(0);
    applyMigrations(opened.sqlite, migrations.slice(0, draftRevision))._unsafeUnwrap();
    opened.sqlite.exec(
      "INSERT INTO conversations (id, project_id, kind, cwd) VALUES ('c','p','chat','/work')",
    );
    const ordinary = JSON.stringify({ "0": { choices: ["A"], text: null } });
    opened.sqlite
      .prepare(
        "INSERT INTO pending_answers (conversation_id, question_seq, answers, updated_at) VALUES ('c',1,?,123)",
      )
      .run(ordinary);

    applyMigrations(opened.sqlite, migrations)._unsafeUnwrap();
    expect(
      opened.sqlite.prepare("SELECT answers, updated_at, revision FROM pending_answers").get(),
    ).toEqual({ answers: ordinary, updated_at: 123, revision: 0 });
  } finally {
    opened.close();
    removeTempHome(home);
  }
});
