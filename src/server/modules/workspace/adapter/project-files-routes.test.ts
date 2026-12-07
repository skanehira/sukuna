import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "neverthrow";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import { createApp } from "../../../app";
import { incomingWith } from "../../identity/test-support";
import type { SearchPort } from "../domain/ports";
import { createWorkspaceDependencies } from "./dependencies";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("プロジェクトの範囲のファイル API", () => {
  let home: string;
  let root: string;
  let repository: string;
  let worktree: string;
  let database: OpenedDatabase;
  let searched: string[];

  beforeEach(() => {
    home = createTempHome();
    database = openMigratedDatabase(home);
    root = mkdtempSync(join(tmpdir(), "sukuna-project-files-"));
    repository = join(root, "repo");
    worktree = join(root, "worktree");
    mkdirSync(join(repository, "docs"), { recursive: true });
    mkdirSync(worktree);
    writeFileSync(join(repository, "docs/DESIGN.md"), "# 設計\n");
    writeFileSync(join(repository, "docs/flow.png"), PNG);
    writeFileSync(join(worktree, "docs.md"), "worktree\n");
    writeFileSync(join(root, "outside.txt"), "outside\n");
    database.sqlite
      .prepare(
        "INSERT INTO projects (id, name, path, default_branch) VALUES ('p', 'shop-api', ?, 'main')",
      )
      .run(repository);
    database.sqlite
      .prepare("INSERT INTO conversations (id, project_id, kind, cwd) VALUES ('p', 'p', 'chat', ?)")
      .run(worktree);
    searched = [];
  });

  afterEach(() => {
    database.close();
    removeTempHome(home);
    rmSync(root, { recursive: true, force: true });
  });

  function request(path: string, search: Partial<SearchPort> = {}) {
    const workspace = createWorkspaceDependencies(() => database.db);
    const app = createApp({
      build: "test",
      workspace: {
        ...workspace,
        search: {
          files: async (cwd) => {
            searched.push(cwd);
            return ok(["docs/DESIGN.md", "docs/flow.png"]);
          },
          content: async (cwd) => {
            searched.push(cwd);
            return ok({
              matches: [{ path: "docs/DESIGN.md", line: 1, col: 2, text: "# 設計" }],
              truncated: false,
              timedOut: false,
            });
          },
          ...search,
        },
      },
    });
    return app.request(
      path,
      { headers: { referer: "http://localhost/projects/p/file" } },
      incomingWith("127.0.0.1", 50000),
    );
  }

  it("ツリーの一覧は、プロジェクトのディレクトリのファイルを返し、AI が変えたファイルは空にする", async () => {
    database.sqlite
      .prepare(
        "INSERT INTO conversation_events (conversation_id, seq, type, payload, created_at) VALUES ('p', 1, 'diff', ?, 1)",
      )
      .run(
        JSON.stringify({
          tool_use_id: "t",
          path: "docs/DESIGN.md",
          change: "edit",
          hunks: [],
          truncated: false,
        }),
      );

    const response = await request("/api/projects/p/files");

    expect({ status: response.status, body: await response.json(), searched }).toEqual({
      status: 200,
      body: { files: ["docs/DESIGN.md", "docs/flow.png"], truncated: false, changed: [] },
      searched: [repository],
    });
  });

  it("（US-067）プロジェクトの画面で語を入力して中身を検索すると、そのプロジェクトのディレクトリで一致した行が並ぶ", async () => {
    const response = await request("/api/projects/p/search?mode=content&q=%E8%A8%AD%E8%A8%88");

    expect({ status: response.status, body: await response.json(), searched }).toEqual({
      status: 200,
      body: {
        mode: "content",
        query: "設計",
        matches: [{ path: "docs/DESIGN.md", line: 1, col: 2, text: "# 設計" }],
        truncated: false,
        timedOut: false,
      },
      searched: [repository],
    });
  });

  it("相対パスの画像は、プロジェクトのディレクトリから読む", async () => {
    const response = await request("/api/projects/p/files/image?path=docs%2Fflow.png");

    expect({
      status: response.status,
      type: response.headers.get("content-type"),
      body: new Uint8Array(await response.arrayBuffer()),
    }).toEqual({ status: 200, type: "image/png", body: PNG });
  });

  it("ディレクトリの外を指すパスは、プロジェクトの文で拒む", async () => {
    const response = await request("/api/projects/p/files/content?path=..%2Foutside.txt");

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: {
        error: {
          code: "invalid_input",
          message: "プロジェクトのディレクトリの外のファイルは開けません",
        },
      },
    });
  });

  it("解除したプロジェクトは 404 を返す", async () => {
    database.sqlite
      .prepare(
        "INSERT INTO projects (id, name, path, default_branch, removed_at) VALUES ('removed', 'old', ?, 'main', 1)",
      )
      .run(worktree);

    const response = await request("/api/projects/removed/files");

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 404,
      body: { error: { code: "not_found", message: "プロジェクトが見つかりません。" } },
    });
  });

  it("（US-066）プロジェクトのディレクトリが無いとき、プロジェクトの画面でファイルツリーを開くと、ディレクトリが無いことが表示される", async () => {
    rmSync(repository, { recursive: true, force: true });

    const response = await request("/api/projects/p/files");

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 409,
      body: {
        error: {
          code: "conflict",
          message: `このプロジェクトのディレクトリがありません (${repository})`,
        },
      },
    });
  });
});
