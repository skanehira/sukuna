import { serve } from "@hono/node-server";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IPty, spawn } from "node-pty";
import { afterEach, beforeEach, expect } from "vite-plus/test";
import { WebSocket } from "ws";
import {
  terminalOpenedSchema,
  terminalOutputFrameSchema,
  type OpenTerminalInput,
  type TerminalOutputFrame,
} from "../../../../shared/api/terminal";
import { openMigratedDatabase } from "../../../../shared/db/test-helpers";
import { FakeGit } from "../../../../test/fake-git";
import { createApp } from "../../../app";
import { createInboxRepository, formatResetTime } from "../../inbox/adapter/inbox-repository";
import { createUpgradeHandler } from "../../../runtime";
import { createPtySessions, type StopTerminalJobs } from "./pty-session";
import { createWorktreeDependencies } from "./worktree-dependencies";

export function nextMatching<T>(
  history: T[],
  subscribe: (listener: (value: T) => void) => () => void,
  predicate: (value: T) => boolean,
) {
  const found = history.find(predicate);
  if (found !== undefined) return Promise.resolve(found);
  return new Promise<T>((resolve) => {
    const unsubscribe = subscribe((value) => {
      if (!predicate(value)) return;
      unsubscribe();
      resolve(value);
    });
  });
}

export const runningLimit = 3;

export function terminalFixture(pty: { spawn: typeof spawn; stopJobs?: StopTerminalJobs }) {
  const f = {
    root: "",
    project: "",
    worktree: "",
    home: "",
    git: new FakeGit(),
    database: undefined as unknown as ReturnType<typeof openMigratedDatabase>,
    sessions: undefined as unknown as ReturnType<typeof createPtySessions>,
    baseUrl: "",
    terminalPid: 0,
    spawnPty: pty.spawn,
    rawOutput: [] as string[],
    changedProjects: [] as (string | null)[],
    rawListeners: new Set<(data: string) => void>(),
    clients: [] as WebSocket[],
    input: {
      projectId: "p",
      worktreeId: "w",
      conversationId: null,
      cols: 120,
      rows: 40,
    } as OpenTerminalInput,
    request(path: string, method: string, body?: unknown) {
      return fetch(`${f.baseUrl}${path}`, {
        method,
        ...(body
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      });
    },
    open(overrides: Partial<OpenTerminalInput> = {}) {
      return f.request("/api/terminals", "POST", { ...f.input, ...overrides });
    },
    async openId() {
      const response = await f.open();
      expect(response.status).toBe(201);
      const body = terminalOpenedSchema.parse(await response.json());
      expect(body).toEqual({
        id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
        cwd: f.worktree,
        label: "worktree: try-2",
        conversationId: null,
        reused: false,
      });
      return body.id;
    },
    connect(id: string, headers?: Record<string, string>) {
      const socket = new WebSocket(`${f.baseUrl.replace("http:", "ws:")}/ws/terminals/${id}`, {
        headers: { origin: f.baseUrl, ...headers },
      });
      f.clients.push(socket);
      const history: TerminalOutputFrame[] = [];
      const listeners = new Set<(frame: TerminalOutputFrame) => void>();
      socket.on("message", (contents) => {
        const buffer = Array.isArray(contents)
          ? Buffer.concat(contents)
          : contents instanceof ArrayBuffer
            ? Buffer.from(contents)
            : contents;
        const frame = terminalOutputFrameSchema.parse(JSON.parse(buffer.toString()));
        history.push(frame);
        for (const listener of listeners) listener(frame);
      });
      const connected = once(socket, "open");
      void connected.catch(() => undefined);
      return {
        socket,
        connected,
        history,
        send: (frame: unknown) => socket.send(JSON.stringify(frame)),
        wait: (predicate: (frame: TerminalOutputFrame) => boolean) =>
          nextMatching(
            history,
            (listener) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            predicate,
          ),
      };
    },
  };
  let server: ReturnType<typeof serve>;

  beforeEach(async () => {
    f.root = realpathSync(mkdtempSync(join(tmpdir(), "sukuna-terminal-")));
    f.home = join(f.root, "app");
    f.project = join(f.root, "repo");
    f.worktree = join(f.project, ".claude/worktrees/try-2");
    f.git = new FakeGit();
    f.git.init(f.project, { files: { README: "fixture" } });
    f.git.addWorktree(f.project, f.worktree, { branch: "try-2", start: "refs/heads/main" });
    mkdirSync(f.home);
    f.database = openMigratedDatabase(f.home);
    f.database.sqlite
      .prepare(
        "INSERT INTO projects (id, name, path, default_branch) VALUES ('p', 'sample', ?, 'main')",
      )
      .run(f.project);
    f.database.sqlite
      .prepare(
        "INSERT INTO worktrees (id, project_id, path, branch, origin) VALUES ('w', 'p', ?, 'try-2', 'user')",
      )
      .run(f.worktree);
    f.clients = [];
    f.rawOutput = [];
    f.changedProjects = [];
    f.rawListeners = new Set();
    f.spawnPty = pty.spawn;
    f.sessions = createPtySessions({
      env: {
        HOME: f.root,
        PATH: "/usr/bin:/bin",
        SHELL: "/bin/sh",
        SUKUNA_TEST: "private-fixture",
      },
      maxRunning: runningLimit,
      changed: (projectId) => f.changedProjects.push(projectId),
      ...(pty.stopJobs ? { stopJobs: pty.stopJobs } : {}),
      spawn: (...args) => {
        const spawned: IPty = f.spawnPty(...args);
        f.terminalPid = spawned.pid;
        spawned.onData((data) => {
          f.rawOutput.push(data);
          for (const listener of f.rawListeners) listener(data);
        });
        return spawned;
      },
    });
    const app = createApp({
      build: "terminal-test",
      inbox: { repository: createInboxRepository(() => f.database.db), resetTime: formatResetTime },
      worktrees: createWorktreeDependencies(() => f.database, {
        git: f.git.worktreePort(),
        terminals: f.sessions,
        home: f.root,
        inboxChanged: () => {},
      }),
    });
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await once(server, "listening");
    f.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("upgrade", createUpgradeHandler({ terminals: f.sessions }));
  });

  afterEach(async () => {
    for (const client of f.clients ?? []) client.terminate();
    await f.sessions?.close();
    if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    f.database?.close();
    if (f.root) rmSync(f.root, { recursive: true, force: true });
  });

  return f;
}
