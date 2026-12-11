import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { z } from "zod";
import type { Clock } from "../domain/clock";
import { codexProtocol } from "./codex-protocol";

type RpcId = string | number;

export class CodexRpcResponseError extends Error {}

export type CodexRpcEvents = {
  notification(method: string, params: unknown): void;
  request(id: RpcId, method: string, params: unknown): Promise<unknown>;
  closed(error: Error): void;
  warn(message: string, error: unknown): void;
};
export interface CodexConnection {
  request<T>(method: string, params: unknown, schema: z.ZodType<T>, timeoutMs?: number): Promise<T>;
  notify(method: string, params?: unknown): void;
  close(): Promise<void> | void;
}
export type SpawnCodex = (cwd: string, flags: string[], events: CodexRpcEvents) => CodexConnection;

type CodexProcess = Pick<ChildProcess, "once" | "kill" | "exitCode" | "signalCode"> &
  Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr">;
type Spawn = (options: {
  command: string;
  args: string[];
  cwd: string;
}) => ChildProcessWithoutNullStreams;

function codexBinary(): string {
  const system = process.platform;
  const architecture = process.arch;
  const arch = architecture === "arm64" ? "aarch64" : "x86_64";
  const targets: Record<string, string> = {
    darwin: `${arch}-apple-darwin`,
    linux: `${arch}-unknown-linux-musl`,
    win32: `${arch}-pc-windows-msvc`,
  };
  const target = targets[system];
  if ((architecture !== "arm64" && architecture !== "x64") || !target)
    throw new Error(`Codex に対応していない環境です: ${system}/${architecture}`);
  const require = createRequire(import.meta.url);
  const codexRequire = createRequire(require.resolve("@openai/codex/package.json"));
  const packageName = `@openai/codex-${system === "win32" ? "win32" : system}-${architecture}`;
  const root = dirname(codexRequire.resolve(`${packageName}/package.json`));
  return join(root, "vendor", target, "bin", system === "win32" ? "codex.exe" : "codex");
}

export function spawnCodex(spawn: Spawn, clock: Clock): SpawnCodex {
  return (cwd, flags, events) =>
    new CodexRpc(
      spawn({ command: codexBinary(), args: [...flags, "app-server"], cwd }),
      events,
      clock,
    );
}

export function codexErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const deadlineError = (ms: number) => new Error(`${ms / 1000} 秒たっても届きませんでした`);

export async function codexDeadline<T>(clock: Clock, ms: number, work: Promise<T>): Promise<T> {
  let cancel = () => {};
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        cancel = clock.setTimeout(() => reject(deadlineError(ms)), ms);
      }),
    ]);
  } finally {
    cancel();
  }
}

export class CodexRpc implements CodexConnection {
  private nextId = 0;
  private pending = new Map<
    RpcId,
    { receive(result: unknown, error?: Error): void; reject(error: Error): void }
  >();
  private failure?: Error;
  private closing?: Promise<void>;
  private stderr = "";
  private processClosed = false;

  private child: CodexProcess;
  private events: CodexRpcEvents;
  private clock: Clock;

  constructor(child: CodexProcess, events: CodexRpcEvents, clock: Clock) {
    this.child = child;
    this.events = events;
    this.clock = clock;
    const stdout = createInterface({ input: child.stdout });
    const stderr = createInterface({ input: child.stderr });
    stdout.on("line", (line) => this.read(line));
    stdout.once("close", () => this.finish(new Error("Codex の標準出力が閉じました。")));
    stderr.on("line", (line) => {
      if (line.trim()) this.stderr = line.slice(-4096);
    });
    child.once("error", (error) => this.finish(error));
    child.stdin.on("error", (error) => this.finish(error));
    child.stdout.on("error", (error) => this.finish(error));
    child.stderr.on("error", (error) => this.finish(error));
    child.once("close", (code, signal) => {
      this.processClosed = true;
      this.finish(new Error(`Codex が終了しました: ${code ?? signal}`));
    });
  }

  private finish(error: Error) {
    if (this.failure) return;
    this.failure = error;
    for (const pending of this.pending.values()) pending.reject(error);
    if (!this.closing) {
      this.events.warn("Codex の app-server との接続が閉じました。", this.stderr || error);
      this.events.closed(error);
    }
  }

  private write(frame: unknown): void {
    if (this.failure) throw this.failure;
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private async reply(id: RpcId, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.events.request(id, method, params);
      if (!this.failure) this.write({ id, result });
    } catch (error) {
      if (!this.failure)
        this.write({ id, error: { code: -32000, message: codexErrorMessage(error) } });
    }
  }

  private read(line: string): void {
    try {
      const frame = codexProtocol.frame.parse(JSON.parse(line));
      if (frame.method !== undefined) {
        if (frame.id === undefined) this.events.notification(frame.method, frame.params);
        else void this.reply(frame.id, frame.method, frame.params);
        return;
      }
      if (frame.id === undefined) return;
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      pending.receive(
        frame.result,
        frame.error ? new CodexRpcResponseError(frame.error.message) : undefined,
      );
    } catch (error) {
      this.events.warn("Codex の app-server の行を読めませんでした。", error);
    }
  }

  async request<T>(
    method: string,
    params: unknown,
    schema: z.ZodType<T>,
    timeoutMs?: number,
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const deadline =
        timeoutMs === undefined
          ? undefined
          : { at: this.clock.now() + timeoutMs, error: deadlineError(timeoutMs) };
      const clear = () => {
        this.pending.delete(id);
        cancel?.();
      };
      const fail = (error: unknown) => {
        clear();
        reject(error);
      };
      const cancel =
        timeoutMs === undefined
          ? undefined
          : this.clock.setTimeout(() => fail(deadlineError(timeoutMs)), timeoutMs);
      this.pending.set(id, {
        receive: (result, error) => {
          clear();
          try {
            if (deadline && this.clock.now() >= deadline.at) throw deadline.error;
            if (error) throw error;
            resolve(schema.parse(result));
          } catch (error) {
            reject(error);
          }
        },
        reject: fail,
      });
      try {
        this.write({ id, method, params });
      } catch (error) {
        fail(error);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, params });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = Promise.resolve().then(() => this.stopProcess());
    return this.closing;
  }

  private async stopProcess(): Promise<void> {
    this.finish(new Error("Codex の app-server を閉じました。"));
    this.child.stdin.end();
    if (this.processClosed) return;
    await new Promise<void>((resolve) => {
      const cancel = this.clock.setTimeout(() => {
        if (this.child.exitCode === null && this.child.signalCode === null)
          this.child.kill("SIGKILL");
      }, 5_000);
      this.child.once("close", () => {
        cancel();
        resolve();
      });
      this.child.kill("SIGTERM");
    });
  }
}
