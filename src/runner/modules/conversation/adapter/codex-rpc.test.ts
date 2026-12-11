import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { z } from "zod";
import { expect, it, vi } from "vite-plus/test";
import { CodexRpc } from "./codex-rpc";

function transport() {
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const writes: unknown[] = [];
  child.stdin.on("data", (chunk) => writes.push(JSON.parse(chunk.toString())));
  const closed = vi.fn();
  const warn = vi.fn();
  const rpc = new CodexRpc(
    child,
    { closed, warn, notification: () => {}, request: async () => ({}) },
    {
      now: () => 0,
      setTimeout: () => () => {},
    },
  );
  const deliver = (frame: unknown) => child.stdout.write(`${JSON.stringify(frame)}\n`);
  return { child, writes, closed, warn, rpc, deliver };
}

it("応答の順番が逆でも要求の ID で結び、知らない ID と重複を読み飛ばす", async () => {
  const { rpc, deliver, writes, child, warn } = transport();
  const model = rpc.request("model/list", {}, z.string());
  const stop = rpc.request("turn/interrupt", {}, z.string());
  deliver({ id: 4, result: "unrelated" });
  deliver({ id: 1, result: "interrupted" });
  deliver({ id: 1, result: "duplicate" });

  expect(writes).toEqual([
    { id: 0, method: "model/list", params: {} },
    { id: 1, method: "turn/interrupt", params: {} },
  ]);
  await expect(stop).resolves.toBe("interrupted");
  deliver({ id: 0, result: "model" });
  await expect(model).resolves.toBe("model");
  expect(warn).not.toHaveBeenCalled();
  child.emit("close", 0, null);
});

it("壊れた行を警告して読み飛ばし、接続が切れたら待っている要求を失敗にする", async () => {
  const { child, rpc, closed, warn } = transport();
  const first = rpc.request("model/list", {}, z.string());
  const second = rpc.request("account/read", {}, z.string());
  child.stdout.write("{broken\n");
  child.stderr.write("final stderr\n");
  child.emit("close", 1, null);

  await expect(first).rejects.toThrow("Codex が終了しました: 1");
  await expect(second).rejects.toThrow("Codex が終了しました: 1");
  expect(warn.mock.calls).toMatchObject([
    ["Codex の app-server の行を読めませんでした。", expect.any(Error)],
    ["Codex の app-server との接続が閉じました。", "final stderr"],
  ]);
  expect(closed).toHaveBeenCalledTimes(1);
});
