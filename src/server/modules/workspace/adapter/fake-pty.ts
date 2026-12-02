import type { IPty, spawn } from "node-pty";

type Listener<T> = (value: T) => void;

export class FakePty {
  readonly written: string[] = [];
  readonly resized: { cols: number; rows: number }[] = [];
  private dataListeners = new Set<Listener<string>>();
  private exitListeners = new Set<Listener<{ exitCode: number; signal?: number }>>();
  private exited = false;
  readonly args: string[];
  readonly env: Record<string, string | undefined>;
  readonly pid: number;
  constructor(args: string[], env: Record<string, string | undefined>, pid: number) {
    this.args = args;
    this.env = env;
    this.pid = pid;
  }
  onData(listener: Listener<string>) {
    this.dataListeners.add(listener);
    return { dispose: () => this.dataListeners.delete(listener) };
  }
  onExit(listener: Listener<{ exitCode: number; signal?: number }>) {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  }
  pause() {}
  resume() {}
  write(data: string) {
    this.written.push(data);
  }
  resize(cols: number, rows: number) {
    this.resized.push({ cols, rows });
  }
  kill() {
    this.exit({ exitCode: 0, signal: 9 });
  }
  emit(data: string) {
    for (const listener of this.dataListeners) listener(data);
  }
  exit(event: { exitCode: number; signal?: number }) {
    if (this.exited) return;
    this.exited = true;
    for (const listener of this.exitListeners) listener(event);
  }
}

export function fakePtySpawner() {
  const spawned: FakePty[] = [];
  let pid = 100_000;
  return {
    spawned,
    spawn: ((
      _file: string,
      args: string[] | string,
      options?: { env?: Record<string, string | undefined> },
    ) => {
      const pty = new FakePty(typeof args === "string" ? [args] : args, options?.env ?? {}, ++pid);
      spawned.push(pty);
      return pty as unknown as IPty;
    }) as typeof spawn,
    stopJobs: async (pty: Pick<IPty, "pid">) => {
      spawned.find((candidate) => candidate.pid === pty.pid)?.kill();
    },
    latest(): FakePty {
      const pty = spawned.at(-1);
      if (!pty) throw new Error("偽物の擬似端末がまだありません");
      return pty;
    },
  };
}
