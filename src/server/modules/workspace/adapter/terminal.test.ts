import { createWorkspaceRepository } from "./workspace-repository";
import { defaultWorkspaceId } from "../../../../shared/api/workspaces";
import { once } from "node:events";
import { accessSync, chmodSync, constants, mkdirSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { terminalOpenedSchema } from "../../../../shared/api/terminal";
import { worktreeListSchema } from "../../../../shared/api/worktree";
import { createWorktreeActivity } from "../../../../shared/workspace/sqlite-worktree-activity";
import { fakePtySpawner } from "./fake-pty";
import { runningLimit, terminalFixture } from "./terminal-test-fixture";

describe("ターミナル API と WebSocket", () => {
  const pty = fakePtySpawner();
  const f = terminalFixture(pty);

  it("HEAD は稼働中と終了後に状態を保持する端末だけ見つける", async () => {
    const id = await f.openId();
    const active = await f.request(`/api/terminals/${id}`, "HEAD");
    const otherOrigin = await fetch(`${f.baseUrl}/api/terminals/${id}`, {
      method: "HEAD",
      headers: { origin: "https://other.example.invalid" },
    });
    const terminal = f.connect(id);
    await terminal.wait((frame) => frame.type === "snapshot");
    terminal.send({ type: "input", data: "exit\r" });
    await expect.poll(() => pty.latest().written).toEqual(["exit\r"]);
    pty.latest().exit({ exitCode: 0 });
    await terminal.wait((frame) => frame.type === "exit");
    const ended = await f.request(`/api/terminals/${id}`, "HEAD");
    const missing = await f.request("/api/terminals/missing-id", "HEAD");
    expect([active.status, otherOrigin.status, ended.status, missing.status]).toEqual([
      204, 401, 204, 404,
    ]);
    expect(ended.headers.get("cache-control")).toBe("no-store");
    expect(await ended.text()).toBe("");
    expect(f.sessions.runningId(f.worktree)).toBe(null);
    const repo = createWorkspaceRepository(
      () => f.database,
      () => f.sessions,
    );
    const contains = (target: string) =>
      repo.contains(defaultWorkspaceId, { kind: "terminal", target });
    expect([contains(id), f.sessions.running()]).toEqual([true, []]);
    const restarted = await f.openId();
    expect([contains(id), contains(restarted)]).toEqual([false, true]);
    f.database.sqlite.exec("UPDATE projects SET removed_at=1");
    expect(contains(restarted)).toBe(false);
  });

  it("シェルを作業場所と環境を渡して起動し、出力を開いている画面すべてへ配信する", async () => {
    const id = await f.openId();
    const a = f.connect(id);
    const b = f.connect(id);
    await Promise.all([a.connected, b.connected]);
    await Promise.all([
      a.wait(({ type }) => type === "snapshot"),
      b.wait(({ type }) => type === "snapshot"),
    ]);

    pty.latest().emit("\r\nshared-output\r\n");

    const shared = (frame: { type: string; data?: string }) =>
      frame.type === "output" && frame.data === "\r\nshared-output\r\n";
    expect(await Promise.all([a.wait(shared), b.wait(shared)])).toEqual([
      { type: "output", data: "\r\nshared-output\r\n" },
      { type: "output", data: "\r\nshared-output\r\n" },
    ]);
    expect({
      shell: pty.latest().args.slice(-3, -1),
      env: pty.latest().env,
    }).toEqual({
      shell: ["/bin/sh", f.worktree],
      env: { HOME: f.root, PATH: "/usr/bin:/bin", SHELL: "/bin/sh", TERM: "xterm-256color" },
    });
  });

  it("全接続を閉じてから届いた出力を一度だけ snapshot に載せる", async () => {
    const id = await f.openId();
    const a = f.connect(id);
    await a.connected;
    await a.wait(({ type }) => type === "snapshot");
    const closed = once(a.socket, "close");
    a.socket.close();
    await closed;
    pty.latest().emit("\r\nterminal-reconnect\r\n$ ");
    const b = f.connect(id);
    await b.connected;
    const frame = await b.wait(({ type }) => type === "snapshot");
    expect(frame).toEqual({
      type: "snapshot",
      cols: 120,
      rows: 40,
      data: expect.stringMatching(/(?:^|\r?\n)terminal-reconnect(?:\r?\n|$)/),
    });
    expect(b.history).toEqual([frame]);
  });

  it("同時に同じ場所を要求すると同じ id を返し、会話の送信先を引き継ぐ", async () => {
    f.database.sqlite
      .prepare(
        "INSERT INTO conversations (id, project_id, kind, cwd, worktree_id) VALUES ('c', 'p', 'chat', ?, 'w')",
      )
      .run(f.worktree);
    const [a, b] = await Promise.all([f.open(), f.open({ worktreeId: null, conversationId: "c" })]);
    const responses = [a, b].sort((a, b) => b.status - a.status);
    const [created, reused] = await Promise.all(
      responses.map(async (res) => ({
        status: res.status,
        body: terminalOpenedSchema.parse(await res.json()),
      })),
    );
    expect(created).toEqual({
      status: 201,
      body: {
        id: expect.any(String),
        cwd: f.worktree,
        label: "worktree: try-2",
        conversationId: expect.toBeOneOf(["c", null]),
        reused: false,
      },
    });
    expect(reused).toEqual({
      status: 200,
      body: { ...created!.body, reused: true, conversationId: "c" },
    });
    const opening = await f.open();
    expect({ status: opening.status, body: await opening.json() }).toEqual(reused);
  });

  it.skipIf(process.getuid?.() === 0)("検索できない f.worktree の端末を開かない", async () => {
    chmodSync(f.worktree, 0o000);
    try {
      expect(() => accessSync(f.worktree, constants.X_OK)).toThrow();
      const response = await f.open();
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 500,
        body: {
          error: {
            code: "internal",
            message: "シェルを開けませんでした。設定を確かめてください。",
          },
        },
      });
    } finally {
      chmodSync(f.worktree, 0o700);
    }
  });

  it("同じディレクトリを指す別のパスで開くと実行中のシェルを引き継ぐ", async () => {
    const id = await f.openId();
    const alias = join(f.root, "worktree-link");
    symlinkSync(f.worktree, alias, "dir");
    f.database.sqlite
      .prepare(
        "INSERT INTO conversations (id, project_id, kind, cwd) VALUES ('alias', 'p', 'chat', ?)",
      )
      .run(alias);
    const opened = await f.open({ worktreeId: null, conversationId: "alias" });
    expect({ status: opened.status, body: await opened.json() }).toEqual({
      status: 200,
      body: {
        id,
        cwd: f.worktree,
        label: "worktree: worktree-link",
        conversationId: "alias",
        reused: true,
      },
    });
  });

  it.each([
    { cols: 1, rows: 40 },
    { cols: 501, rows: 40 },
    { cols: 120, rows: 0 },
    { cols: 120, rows: 201 },
  ])("範囲外の大きさを拒否する $cols × $rows", async (size) => {
    const response = await f.open(size);
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: {
        error: {
          code: "invalid_input",
          message: "端末の大きさは 2〜500 列、1〜200 行で指定してください",
        },
      },
    });
  });

  it("上限の数までは使い続けられ、上限を超える 1 個は競合を返す", async () => {
    const first = await f.openId();
    for (let n = 1; n <= runningLimit; n++) {
      const directory = join(f.root, `repo-${n}`);
      mkdirSync(directory);
      f.database.sqlite
        .prepare(
          "INSERT INTO projects (id, name, path, default_branch) VALUES (?, 'sample', ?, 'main')",
        )
        .run(`p${n}`, directory);
      const response = await f.open({ projectId: `p${n}`, worktreeId: null });
      if (n < runningLimit) {
        expect({ status: response.status, body: await response.json() }).toEqual({
          status: 201,
          body: {
            id: expect.any(String),
            cwd: directory,
            label: "プロジェクトのディレクトリ",
            conversationId: null,
            reused: false,
          },
        });
      } else {
        expect({ status: response.status, body: await response.json() }).toEqual({
          status: 409,
          body: {
            error: {
              code: "conflict",
              message:
                "ターミナルが 3 個動いています。使わないターミナルを、左のツリーの dd か exit で終えてください",
            },
          },
        });
      }
    }
    const reused = await f.open();
    expect({ status: reused.status, body: await reused.json() }).toEqual({
      status: 200,
      body: {
        id: first,
        cwd: f.worktree,
        label: "worktree: try-2",
        conversationId: null,
        reused: true,
      },
    });
  });

  it("存在しないターミナルの接続は 404 を返す", async () => {
    const denied = async (id: string) => {
      const { socket } = f.connect(id);
      return await new Promise<number | undefined>((resolve) =>
        socket.once("unexpected-response", (_request, response) => {
          response.resume();
          socket.terminate();
          resolve(response.statusCode);
        }),
      );
    };
    expect(await denied("missing")).toBe(404);
  });

  it("ターミナルはアプリを開いたオリジンから利用できる", async () => {
    const id = await f.openId();
    const origin = "http://example.invalid";
    const opening = await fetch(`${f.baseUrl}/api/terminals`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(f.input),
    });
    expect({ status: opening.status, body: await opening.json() }).toEqual({
      status: 401,
      body: {
        error: { code: "unauthorized", message: "アプリを開いた画面から接続してください。" },
      },
    });
    const { socket } = f.connect(id, { origin });
    const [, denied] = await once(socket, "unexpected-response");
    denied.resume();
    socket.terminate();
    expect(denied.statusCode).toBe(401);
    const allowed = f.connect(id);
    await allowed.connected;
    expect(await allowed.wait(({ type }) => type === "snapshot")).toEqual({
      type: "snapshot",
      cols: 120,
      rows: 40,
      data: expect.any(String),
    });
  });

  it("削除中の f.worktree では開かず、排他が解けたら開ける", async () => {
    const activity = createWorktreeActivity(f.database.directories.state);
    const lock = activity.acquire(["w"])._unsafeUnwrap();
    try {
      const response = await f.open();
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 409,
        body: {
          error: {
            code: "conflict",
            message: "worktree を削除しています。完了してから、もう一度操作してください",
          },
        },
      });
    } finally {
      lock.release();
    }
    await f.openId();
  });

  it("64 KiB を超えるマルチバイト入力を拒否し、正しい resize を受け付ける", async () => {
    const id = await f.openId();
    const client = f.connect(id);
    await client.connected;
    await client.wait(({ type }) => type === "snapshot");
    client.send({ type: "input", data: "あ".repeat(21_846) });
    expect(await client.wait(({ type }) => type === "error")).toEqual({
      type: "error",
      message: "入力は 64 KiB までです。分けて送ってください。",
    });
    client.send({ type: "resize", cols: 94, rows: 27 });
    await expect.poll(() => pty.latest().resized).toEqual([{ cols: 94, rows: 27 }]);
    expect(pty.latest().written).toEqual([]);
    pty.latest().emit("\r\n27 94\r\n");
    const next = f.connect(id);
    await next.connected;
    expect(await next.wait(({ type }) => type === "snapshot")).toEqual({
      type: "snapshot",
      cols: 94,
      rows: 27,
      data: expect.stringMatching(/27 94/),
    });
  });

  it("終了したシェルを開き直して新しい id を受け取る", async () => {
    const id = await f.openId();
    const exited = f.connect(id);
    await exited.connected;
    await exited.wait(({ type }) => type === "snapshot");
    pty.latest().exit({ exitCode: 7 });
    expect(await exited.wait(({ type }) => type === "exit")).toEqual({
      type: "exit",
      code: 7,
      signal: null,
    });
    const reopened = await f.openId();
    expect(reopened).not.toBe(id);
    const current = f.connect(reopened);
    await current.connected;
    expect(await current.wait(({ type }) => type === "snapshot")).toEqual({
      type: "snapshot",
      cols: 120,
      rows: 40,
      data: expect.any(String),
    });
  });

  it("同じパスに作り直した worktree は、新しいディレクトリで別の端末を開く", async () => {
    const id = await f.openId();
    f.git.removeWorktree(f.worktree);
    f.git.addWorktree(f.project, f.worktree, { branch: "try-2" });
    const { dev, ino } = statSync(f.worktree, { bigint: true });

    const listed = worktreeListSchema.parse(
      await (await f.request("/api/projects/p/worktrees", "GET")).json(),
    );
    const recreated = await f.openId();

    expect({
      terminals: listed.worktrees.map(({ id, terminalId }) => ({ id, terminalId })),
      sameId: recreated === id,
      opened: pty.latest().args.slice(-2),
    }).toEqual({
      terminals: [
        { id: null, terminalId: null },
        { id: "w", terminalId: null },
      ],
      sameId: false,
      opened: [f.worktree, `${dev}:${ino}`],
    });
  });
});
