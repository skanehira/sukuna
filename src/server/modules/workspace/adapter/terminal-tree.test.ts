import { describe, expect, it } from "vite-plus/test";
import { terminalOpenedSchema } from "../../../../shared/api/terminal";
import { projectsResponseSchema } from "../../../../shared/inbox/schema";
import { fakePtySpawner } from "./fake-pty";
import { terminalFixture } from "./terminal-test-fixture";

describe("左のツリーのターミナルの行", () => {
  const pty = fakePtySpawner();
  let stopFails = false;
  const f = terminalFixture({
    spawn: pty.spawn,
    stopJobs: async (target) => {
      if (stopFails) throw new Error("停止できない");
      await pty.stopJobs(target);
    },
  });

  const treeTerminals = async () => {
    const response = await f.request("/api/projects", "GET");
    expect(response.status).toBe(200);
    return projectsResponseSchema
      .parse(await response.json())
      .projects.map(({ id, terminals }) => ({ id, terminals }));
  };
  const openAt = async (worktreeId: string | null) => {
    const response = await f.open({ worktreeId });
    return terminalOpenedSchema.parse(await response.json()).id;
  };

  it("動いているターミナルを開いた順にそのプロジェクトの下へ並べ、新しいシェルを開いたときだけ変化を知らせる", async () => {
    f.database.sqlite
      .prepare(
        "INSERT INTO projects (id, name, path, default_branch) VALUES ('q', 'other', ?, 'main')",
      )
      .run(`${f.root}/other`);
    const worktree = await openAt("w");
    const main = await openAt(null);
    expect(await openAt("w")).toBe(worktree);

    expect({ tree: await treeTerminals(), changed: f.changedProjects }).toEqual({
      tree: [
        {
          id: "p",
          terminals: [
            { id: worktree, worktreeId: "w", name: "try-2" },
            { id: main, worktreeId: null, name: "main" },
          ],
        },
        { id: "q", terminals: [] },
      ],
      changed: ["p", "p"],
    });
  });

  it("ツリーから終えるとシェルを止めて 204 を返し、行を外して変化を知らせる", async () => {
    const id = await openAt("w");
    const client = f.connect(id);
    await client.wait(({ type }) => type === "snapshot");

    const ended = await f.request(`/api/terminals/${id}`, "DELETE");

    expect({ status: ended.status, body: await ended.text() }).toEqual({ status: 204, body: "" });
    expect(await client.wait(({ type }) => type === "exit")).toEqual({
      type: "exit",
      code: 0,
      signal: 9,
    });
    expect({ tree: await treeTerminals(), changed: f.changedProjects }).toEqual({
      tree: [{ id: "p", terminals: [] }],
      changed: ["p", "p"],
    });
  });

  it("シェルが exit で終わると行を外して変化を知らせ、続けて終えても 204 を返す", async () => {
    const id = await openAt("w");
    const client = f.connect(id);
    await client.wait(({ type }) => type === "snapshot");

    pty.latest().exit({ exitCode: 0 });
    await client.wait(({ type }) => type === "exit");

    expect({ tree: await treeTerminals(), changed: f.changedProjects }).toEqual({
      tree: [{ id: "p", terminals: [] }],
      changed: ["p", "p"],
    });
    expect((await f.request(`/api/terminals/${id}`, "DELETE")).status).toBe(204);
  });

  it("プロジェクトを渡さずに開くとホームのディレクトリで開き、ツリーのホームの行に並べる", async () => {
    const response = await f.open({ projectId: null, worktreeId: null });

    const opened = terminalOpenedSchema.parse(await response.json());
    const tree = projectsResponseSchema.parse(
      await (await f.request("/api/projects", "GET")).json(),
    );
    expect({
      status: response.status,
      opened,
      projects: tree.projects.map(({ id, terminals }) => ({ id, terminals })),
      home: tree.homeTerminals,
      changed: f.changedProjects,
    }).toEqual({
      status: 201,
      opened: {
        id: expect.any(String),
        cwd: f.root,
        label: "ホームのディレクトリ",
        conversationId: null,
        reused: false,
      },
      projects: [{ id: "p", terminals: [] }],
      home: [{ id: opened.id, name: "~" }],
      changed: [null],
    });
  });

  it("プロジェクトを渡さずに worktree か会話を渡すと 400 を返す", async () => {
    const statuses = await Promise.all([
      f.open({ projectId: null, worktreeId: "w" }),
      f.open({ projectId: null, worktreeId: null, conversationId: "c" }),
    ]);

    expect(statuses.map(({ status }) => status)).toEqual([400, 400]);
  });

  it("ID の無いターミナルを終えようとすると 404 とターミナルが無いことを返す", async () => {
    const response = await f.request("/api/terminals/missing-id", "DELETE");

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 404,
      body: { error: { code: "not_found", message: "ターミナルがありません" } },
    });
  });

  it("シェルが止まったことを確かめられないと 500 と確認できなかったことを返し、行を残す", async () => {
    const id = await openAt("w");
    stopFails = true;
    try {
      const response = await f.request(`/api/terminals/${id}`, "DELETE");

      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 500,
        body: { error: { code: "internal", message: "端末の終了を確認できませんでした。" } },
      });
      expect(await treeTerminals()).toEqual([
        { id: "p", terminals: [{ id, worktreeId: "w", name: "try-2" }] },
      ]);
    } finally {
      stopFails = false;
    }
  });

  it("画面のサーバーを終えてターミナルが止まっても、ツリーの変化を知らせない", async () => {
    const id = await openAt("w");
    const client = f.connect(id);
    await client.wait(({ type }) => type === "snapshot");

    await f.sessions.close();

    expect({
      exit: await client.wait(({ type }) => type === "exit"),
      changed: f.changedProjects,
    }).toEqual({ exit: { type: "exit", code: 0, signal: 9 }, changed: ["p"] });
  });
});
