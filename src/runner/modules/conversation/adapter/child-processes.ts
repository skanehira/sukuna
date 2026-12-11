import { spawn, type SpawnOptions } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { runCommand } from "../../../../shared/command";
const darwinCommand = String.raw`
  my ($ctl_kern, $kern_procargs2, $sysctl) = (1, 49, 202);
  my $mib = pack("i*", $ctl_kern, $kern_procargs2, shift);
  my $size = pack("J", 0);
  exit 1 if syscall($sysctl, $mib, 3, 0, $size, 0, 0);
  my $bytes = "\0" x unpack("J", $size);
  exit 1 if syscall($sysctl, $mib, 3, $bytes, $size, 0, 0);
  my $count = unpack("i", $bytes);
  exit 1 unless $count > 0;
  my $args = substr($bytes, 4);
  $args =~ s/^[^\0]*\0+//;
  my @argv;
  while (@argv < $count && $args =~ /\G([^\0]*)\0/g) {
    push @argv, $1;
  }
  exit 1 unless @argv == $count;
  print join("\0", @argv);
`;

async function processCommand(pid: number): Promise<string[]> {
  if (process.platform === "linux") {
    const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    return cmdline ? cmdline.replace(/\0$/, "").split("\0") : [];
  }
  if (process.platform === "darwin") {
    const result = await runCommand("/usr/bin/perl", ["-e", darwinCommand, String(pid)], {
      cwd: "/",
    });
    return result.exitCode === 0 ? result.stdout.split("\0") : [];
  }
  const result = await runCommand("ps", ["-p", String(pid), "-o", "command="], { cwd: "/" });
  return result.stdout.trim().split(/\s+/);
}

type ProcessOperations = {
  command(pid: number): Promise<string[]>;
  kill(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
  wait(ms: number): Promise<void>;
};
const processes: ProcessOperations = {
  command: processCommand,
  kill: (pid, signal) => {
    try {
      process.kill(pid, signal);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  },
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
function isClaudeCommand(args: string[]): boolean {
  return args
    .slice(0, 2)
    .some(
      (part) =>
        /(?:^|\/)claude$/.test(part) ||
        /\/claude\/versions\/[^/]+$/.test(part) ||
        /\/claude-agent-sdk\/cli\.(?:js|mjs)$/.test(part),
    );
}

function isManagedCommand(args: string[]): boolean {
  if (isClaudeCommand(args)) return true;
  if (!/^codex(?:\.exe)?$/.test(basename(args[0] ?? ""))) return false;
  let index = 1;
  while (args[index] === "-c" || args[index] === "--config") index += 2;
  return args[index] === "app-server";
}

type ChildSpawnOptions = Pick<SpawnOptions, "cwd" | "env" | "signal"> & {
  command: string;
  args: string[];
};

export class ChildProcesses {
  private path: string;
  private pids = new Set<number>();
  private operations: ProcessOperations;
  constructor(home: string, operations: Partial<ProcessOperations> = {}) {
    this.operations = { ...processes, ...operations };
    mkdirSync(join(home, "runner"), { recursive: true });
    this.path = join(home, "runner/children");
  }
  spawn = (options: ChildSpawnOptions) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (child.pid !== undefined) {
      const pid = child.pid;
      this.pids.add(pid);
      this.save();
      child.once("close", () => {
        this.pids.delete(pid);
        this.save();
      });
    }
    return child;
  };
  private save(): void {
    writeFileSync(this.path, [...this.pids].map((pid) => `${pid}\n`).join(""), { mode: 0o600 });
  }
  async cleanup(): Promise<number[]> {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") raw = "";
      else throw error;
    }
    const pids = raw
      .split("\n")
      .filter((s) => /^\d+$/.test(s))
      .map(Number)
      .filter((pid) => pid > 0);
    const targets = new Map<number, string[]>();
    for (const pid of pids) {
      const command = await this.operations.command(pid);
      if (isManagedCommand(command)) {
        this.operations.kill(pid, "SIGTERM");
        targets.set(pid, command);
      }
    }
    if (targets.size) {
      await this.operations.wait(5000);
      for (const [pid, original] of targets) {
        const command = await this.operations.command(pid);
        if (
          isManagedCommand(command) &&
          command.length === original.length &&
          command.every((arg, index) => arg === original[index])
        )
          this.operations.kill(pid, "SIGKILL");
      }
    }
    this.pids.clear();
    this.save();
    return [...targets.keys()];
  }
}
