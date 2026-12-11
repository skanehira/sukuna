import { once } from "node:events";
import { expect, it } from "vite-plus/test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ChildProcesses } from "./child-processes";
it("記録した PID のうち Claude の子だけを止め、生き残りは強制終了して記録を空にする", async () => {
  const home = mkdtempSync(join(tmpdir(), "sukuna-children-"));
  mkdirSync(join(home, "runner"));
  writeFileSync(join(home, "runner/children"), "101\n102\n103\n");
  const signals: unknown[] = [];
  const living = new Set([101, 102]);
  const manager = new ChildProcesses(home, {
    command: (pid) =>
      Promise.resolve(
        living.has(pid)
          ? pid === 101
            ? ["node", "/sdk/claude-agent-sdk/cli.js", "--session-id", "test"]
            : ["node", "unrelated.js", "--label", "claude"]
          : [],
      ),
    kill: (pid, signal) => {
      signals.push({ pid, signal });
      if (signal === "SIGKILL") living.delete(pid);
    },
    wait: () => Promise.resolve(),
  });
  try {
    await manager.cleanup();
    expect(signals).toEqual([
      { pid: 101, signal: "SIGTERM" },
      { pid: 101, signal: "SIGKILL" },
    ]);
    expect(readFileSync(join(home, "runner/children"), "utf8")).toBe("");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("別のランナーが記録した生きた子プロセスを次の起動で停止する", async () => {
  const home = mkdtempSync(join(tmpdir(), "sukuna-real-child-"));
  mkdirSync(join(home, "claude-agent-sdk"));
  const fixturePath = join(home, "claude-agent-sdk/cli.js");
  writeFileSync(fixturePath, "setInterval(() => {}, 60000)");
  const first = new ChildProcesses(home);
  const child = first.spawn({
    command: process.execPath,
    args: [fixturePath],
    cwd: home,
    env: process.env,
    signal: new AbortController().signal,
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const pid = child.pid;
  if (pid === undefined) throw new Error("子プロセスなし");
  try {
    await once(child, "spawn");
    const second = new ChildProcesses(home, {
      kill: (target, signal) => {
        process.kill(target, signal);
      },
      wait: () => exited,
    });
    await second.cleanup();
    await exited;
    expect({
      signal: child.signalCode,
      recorded: readFileSync(join(home, "runner/children"), "utf8"),
    }).toEqual({ signal: "SIGTERM", recorded: "" });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    rmSync(home, { recursive: true, force: true });
  }
});

it("再起動の後始末は記録された Codex の app-server を対象にする", async () => {
  const directory = mkdtempSync(join(tmpdir(), "sukuna-codex-children-"));
  const signals: unknown[] = [];
  const command = ["/opt/install with spaces/codex", "app-server"];
  const commands = new Map([
    [
      81,
      [
        "/opt/codex",
        "-c",
        'skills.config=[{path="/local/skill with spaces.md",enabled=false}]',
        "app-server",
      ],
    ],
    [82, ["/opt/codex", "exec", "app-server"]],
    [83, command],
    [84, ["/opt/codex", "-c", 'instructions=" app-server "', "exec", "app-server"]],
    [85, command],
  ]);
  const manager = new ChildProcesses(directory, {
    command: async (pid) => commands.get(pid) ?? [],
    kill: (pid, signal) => {
      signals.push({ pid, signal });
      if (signal === "SIGTERM" && pid === 81) commands.delete(pid);
      if (signal === "SIGTERM" && pid === 85) commands.set(pid, ["/opt/codex", "exec"]);
    },
    wait: async () => {},
  });
  try {
    writeFileSync(join(directory, "runner", "children"), "81\n82\n83\n84\n85\n");
    expect(await manager.cleanup()).toEqual([81, 83, 85]);
    expect(signals).toEqual([
      { pid: 81, signal: "SIGTERM" },
      { pid: 83, signal: "SIGTERM" },
      { pid: 85, signal: "SIGTERM" },
      { pid: 83, signal: "SIGKILL" },
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("OS の引数から空白を含む実行パスの app-server を見つける", async () => {
  const home = mkdtempSync(join(tmpdir(), "sukuna codex child "));
  const binary = join(home, "codex");
  symlinkSync(process.execPath, binary);
  writeFileSync(join(home, "app-server"), "setInterval(() => {}, 60000)");
  const child = new ChildProcesses(home).spawn({
    command: binary,
    args: ["app-server"],
    cwd: home,
  });
  const exited = once(child, "exit");
  const closed = once(child, "close");
  try {
    await once(child, "spawn");
    const manager = new ChildProcesses(home, {
      wait: async () => {
        await exited;
      },
    });
    expect(await manager.cleanup()).toEqual([child.pid]);
    expect(await exited).toEqual([null, "SIGTERM"]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    await closed;
    rmSync(home, { recursive: true, force: true });
  }
});
