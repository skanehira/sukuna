import { spawn } from "node-pty";
import { accessSync, chmodSync, constants, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { worktreeListSchema } from "../../../../shared/api/worktree";
import { terminalOpenedSchema } from "../../../../shared/api/terminal";
import { activeFixtureJob } from "./terminal-test-helpers";
import { terminalFixture } from "./terminal-test-fixture";

describe("ターミナルのシェルとジョブ (本物の擬似端末)", () => {
  const f = terminalFixture({ spawn });

  it("実 worktree のログインシェルで pwd と環境を読み、開いている画面へ同じ出力を配信する", async () => {
    const id = await f.openId();
    const a = f.connect(id);
    const b = f.connect(id);
    await Promise.all([a.connected, b.connected]);
    await Promise.all([
      a.wait(({ type }) => type === "snapshot"),
      b.wait(({ type }) => type === "snapshot"),
    ]);
    let aOutput = "";
    let bOutput = "";
    a.send({
      type: "input",
      data: 'printf \'\\n\'; pwd; printf \'%s / %s / %s\\n\' "$TERM" "${SUKUNA_TEST-unset}" "$0"\r',
    });
    const commandResult = (data: string) =>
      data.replaceAll("\r", "").split("\n").includes("xterm-256color / unset / /bin/sh");
    await Promise.all([
      a.wait((f) => f.type === "output" && commandResult((aOutput += f.data))),
      b.wait((f) => f.type === "output" && commandResult((bOutput += f.data))),
    ]);
    for (const data of [aOutput, bOutput])
      expect(
        data
          .replaceAll("\r", "")
          .split("\n")
          .find((line) => line === f.worktree),
      ).toBe(f.worktree);
    const listed = worktreeListSchema.parse(
      await (await f.request("/api/projects/p/worktrees", "GET")).json(),
    );
    expect(listed.worktrees.map(({ id, terminalId }) => ({ id, terminalId }))).toEqual([
      { id: null, terminalId: null },
      { id: "w", terminalId: id },
    ]);
  });

  it("worktree の削除でシェルを終了し、接続中と再接続の両方へ終了を知らせる", async () => {
    const id = await f.openId();
    const client = f.connect(id);
    await client.connected;
    await client.wait(({ type }) => type === "snapshot");
    const deleted = await f.request("/api/worktrees/w", "DELETE");
    expect({ status: deleted.status, body: await deleted.json() }).toEqual({
      status: 200,
      body: { removedBranch: false, movedConversationIds: [] },
    });
    const exit = await client.wait(({ type }) => type === "exit");
    expect(exit).toEqual({ type: "exit", code: expect.any(Number), signal: 9 });
    const after = f.connect(id);
    await after.connected;
    expect(await after.wait(({ type }) => type === "exit")).toEqual(exit);
    expect(after.history.map(({ type }) => type)).toEqual(["snapshot", "exit"]);
    expect((await f.open()).status).toBe(404);
  });

  it("外部で消えた worktree の記録を片付けると最後のシェルも終了する", async () => {
    const client = f.connect(await f.openId());
    await client.connected;
    await client.wait(({ type }) => type === "snapshot");
    f.git.removeWorktree(f.worktree);
    const deleted = await f.request("/api/worktrees/w", "DELETE");
    expect({ status: deleted.status, body: await deleted.json() }).toEqual({
      status: 200,
      body: { removedBranch: false, movedConversationIds: [] },
    });
    expect(await client.wait(({ type }) => type === "exit")).toEqual({
      type: "exit",
      code: expect.any(Number),
      signal: 9,
    });
  });

  it.each([
    { exits: true, status: 200 },
    { exits: false, status: 500 },
  ])(
    "停止シグナルが EPERM のときに端末が終了するかで削除結果を決める ($exits)",
    async ({ exits, status }) => {
      const client = f.connect(await f.openId());
      await client.connected;
      client.send({ type: "input", data: "printf '\\n%s%s\\n' ready- to-close\r" });
      let output = "";
      await client.wait(
        (frame) => frame.type === "output" && (output += frame.data).includes("ready-to-close"),
      );

      const kill = process.kill.bind(process);
      const signal = vi.spyOn(process, "kill").mockImplementation((target, name) => {
        if (target !== -f.terminalPid || name !== "SIGSTOP") return kill(target, name);
        if (exits) kill(target, "SIGKILL");
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      });
      try {
        const deleted = await f.request("/api/worktrees/w", "DELETE");
        expect(signal).toHaveBeenCalledWith(-f.terminalPid, "SIGSTOP");
        expect(deleted.status).toBe(status);
        if (exits) {
          expect(await deleted.json()).toEqual({ removedBranch: false, movedConversationIds: [] });
          expect(await client.wait(({ type }) => type === "exit")).toEqual({
            type: "exit",
            code: expect.any(Number),
            signal: 9,
          });
          expect((await f.open()).status).toBe(404);
        } else {
          expect(await deleted.json()).toEqual({
            error: { code: "internal", message: "worktree の操作に失敗しました" },
          });
          expect(kill(f.terminalPid, 0)).toBe(true);
        }
      } finally {
        signal.mockRestore();
      }
    },
    10_000,
  );

  it.each([
    {
      mode: "前景",
      command: `/bin/sh -c 'printf "\\n%s%d\\n" job-pid: "$$"; exec /bin/sleep 20'`,
    },
    {
      mode: "バックグラウンド",
      command: `/bin/sleep 20 & printf "\\n%s%d\\n" job-pid: $!`,
    },
  ])("worktree を削除すると $mode ジョブも停止する", async ({ command }) => {
    const client = f.connect(await f.openId());
    await client.connected;
    await client.wait(({ type }) => type === "snapshot");
    client.send({ type: "input", data: command + "\r" });
    let output = "";
    let marker: RegExpMatchArray | null = null;
    await client.wait((frame) => {
      if (frame.type !== "output") return false;
      marker = (output += frame.data).match(/\r?\njob-pid:(\d+)\r?\n/);
      return marker !== null;
    });
    const pid = Number(marker![1]);
    const identity = activeFixtureJob(pid);
    expect(identity).toEqual(expect.any(String));
    try {
      const removed = await f.request("/api/worktrees/w", "DELETE");
      expect({ status: removed.status, body: await removed.json() }).toEqual({
        status: 200,
        body: { removedBranch: false, movedConversationIds: [] },
      });
      expect(await client.wait(({ type }) => type === "exit")).toEqual({
        type: "exit",
        code: expect.any(Number),
        signal: 9,
      });
      expect(activeFixtureJob(pid)).toBeNull();
    } finally {
      if (identity !== null && activeFixtureJob(pid) === identity) process.kill(pid, "SIGKILL");
    }
  });

  it.each(["削除", "終了", "開き直し"])(
    "通常 exit 後の%sで対象のジョブを残さない",
    async (action) => {
      const foreground = f.connect(await f.openId());
      const otherResponse = await f.open({ worktreeId: null });
      expect(otherResponse.status).toBe(201);
      const other = f.connect(terminalOpenedSchema.parse(await otherResponse.json()).id);
      const startJob = async (client: ReturnType<typeof f.connect>) => {
        await client.connected;
        await client.wait(({ type }) => type === "snapshot");
        client.send({
          type: "input",
          data: `/bin/sleep 20 & printf "\\n%s%d\\n" job-pid: $!\r`,
        });
        let output = "";
        let marker: RegExpMatchArray | null = null;
        await client.wait((frame) => {
          if (frame.type !== "output") return false;
          marker = (output += frame.data).match(/\r?\njob-pid:(\d+)\r?\n/);
          return marker !== null;
        });
        return Number(marker![1]);
      };
      const [job, otherJob] = await Promise.all([startJob(foreground), startJob(other)]);
      const jobIdentity = activeFixtureJob(job);
      const otherIdentity = activeFixtureJob(otherJob);
      expect([jobIdentity, otherIdentity]).toEqual([expect.any(String), expect.any(String)]);
      try {
        foreground.send({ type: "input", data: "exit 7\r" });
        expect(await foreground.wait(({ type }) => type === "exit")).toEqual({
          type: "exit",
          code: 7,
          signal: null,
        });
        if (action === "削除") {
          const removed = await f.request("/api/worktrees/w", "DELETE");
          expect({ status: removed.status, body: await removed.json() }).toEqual({
            status: 200,
            body: { removedBranch: false, movedConversationIds: [] },
          });
        } else if (action === "開き直し") {
          const reopened = f.connect(await f.openId());
          await reopened.connected;
          expect(await reopened.wait(({ type }) => type === "snapshot")).toEqual({
            type: "snapshot",
            cols: 120,
            rows: 40,
            data: expect.any(String),
          });
        }
        expect(activeFixtureJob(otherJob)).toBe(otherIdentity);
        if (action !== "削除") await f.sessions.close();
        expect(activeFixtureJob(job)).toBeNull();
        expect(activeFixtureJob(otherJob)).toBe(action === "削除" ? otherIdentity : null);
      } finally {
        if (jobIdentity && activeFixtureJob(job) === jobIdentity) process.kill(job, "SIGKILL");
      }
    },
  );

  it.each([false, true])(
    "同じパスの新しい worktree は別の端末を開く (元のシェルで cd する: %s)",
    async (moved) => {
      const id = await f.openId();
      const old = f.connect(id);
      await old.connected;
      await old.wait(({ type }) => type === "snapshot");
      if (moved) {
        let output = "";
        old.send({ type: "input", data: "cd /; printf '\\n'; pwd\r" });
        await old.wait(
          (frame) => frame.type === "output" && /\r?\n\/\r?\n/.test((output += frame.data)),
        );
      }
      const directoryIdentity = () => {
        const { dev, ino } = statSync(f.worktree, { bigint: true });
        return { dev, ino };
      };
      const original = directoryIdentity();
      f.git.removeWorktree(f.worktree);
      f.git.addWorktree(f.project, f.worktree, { branch: "try-2" });
      writeFileSync(join(f.worktree, "README"), "replacement-readme\n");
      const list = worktreeListSchema.parse(
        await (await f.request("/api/projects/p/worktrees", "GET")).json(),
      );
      expect(list.worktrees.map(({ id, terminalId }) => ({ id, terminalId }))).toEqual([
        { id: null, terminalId: null },
        { id: "w", terminalId: null },
      ]);
      expect(directoryIdentity()).not.toEqual(original);
      const recreated = await f.openId();
      expect(recreated).not.toBe(id);
      const current = f.connect(recreated);
      await current.connected;
      await current.wait(({ type }) => type === "snapshot");
      let output = "";
      current.send({ type: "input", data: "printf '\\n'; cat README\r" });
      expect(
        await current.wait(
          (frame) =>
            frame.type === "output" && /\r?\nreplacement-readme\r?\n/.test((output += frame.data)),
        ),
      ).toEqual({ type: "output", data: expect.any(String) });
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "一覧を読めず検索できる worktree を開き、既知のファイルを読める",
    async () => {
      chmodSync(f.worktree, 0o100);
      try {
        expect(() => accessSync(f.worktree, constants.R_OK)).toThrow();
        expect(() => accessSync(f.worktree, constants.X_OK)).not.toThrow();
        const client = f.connect(await f.openId());
        await client.connected;
        await client.wait(({ type }) => type === "snapshot");
        let output = "";
        client.send({ type: "input", data: "printf '\\n'; cat README; printf '\\n'\r" });
        expect(
          await client.wait(
            (frame) => frame.type === "output" && /\r?\nfixture\r?\n/.test((output += frame.data)),
          ),
        ).toEqual({ type: "output", data: expect.any(String) });
      } finally {
        chmodSync(f.worktree, 0o700);
      }
    },
  );
});
