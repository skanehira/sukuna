import { WsHub } from "../server/ws-hub";
import { createApp } from "../server/app";
import { incomingWith } from "../server/modules/identity/test-support";
import { createInboxRepository } from "../server/modules/inbox/adapter/inbox-repository";
import { createSettingsDependencies } from "../server/modules/settings/adapter/dependencies";
import { createProjectDependencies } from "../server/modules/workspace/adapter/project-dependencies";
import { createWorktreeDependencies } from "../server/modules/workspace/adapter/worktree-dependencies";
import { createUsageDependencies } from "../server/modules/conversation/adapter/usage-routes";
import { createPtySessions } from "../server/modules/workspace/adapter/pty-session";
import { fakePtySpawner } from "../server/modules/workspace/adapter/fake-pty";
import { WorkspaceClock } from "../server/modules/workspace/adapter/worktree-conversation-test-support";
import { startRunnerApp } from "../runner/app";
import { ScriptedAgent } from "../runner/modules/conversation/adapter/scripted-agent";
import { createTempHome, openMigratedDatabase, removeTempHome } from "../shared/db/test-helpers";
import { defaultWorkspaceId } from "../shared/api/workspaces";
import { testEnvironment } from "./directories";
import { FakeGit } from "./fake-git";

export function workspaceFixture() {
  const home = createTempHome();
  const database = openMigratedDatabase(home);
  const { sqlite } = database;
  const work = defaultWorkspaceId;
  const personal = "00000000000000000000000001";
  const other = "00000000000000000000000002";
  const clock = new WorkspaceClock();
  const pty = fakePtySpawner();
  const sessions = createPtySessions(pty);
  const git = new FakeGit();
  const inbox = { repository: createInboxRepository(() => database.db), resetTime: () => "" };
  const hub = new WsHub(sqlite, { inbox, now: clock.now, id: () => "notice" });
  const app = createApp({
    build: __SUKUNA_BUILD_ID__,
    usage: createUsageDependencies(() => database, clock.now),
    settings: createSettingsDependencies(
      () => database.db,
      database.directories,
      () => {},
    ),
    projects: createProjectDependencies(() => database, {
      runner: () => ({ forward: async () => Response.json({}) }),
      git: git.projectPort(),
      terminals: () => sessions,
      changed: () => {},
    }),
    worktrees: createWorktreeDependencies(() => database, {
      terminals: sessions,
      git: git.worktreePort(),
      home,
      inboxChanged: () => {},
    }),
    inbox: {
      ...inbox,
      notifications: {
        list: (limit, scope) => hub.listNotifications(limit, scope),
        dismiss: (ids) => hub.dismissNotifications(ids),
      },
    },
  });
  sqlite
    .prepare("INSERT INTO workspaces VALUES (?, '個人', 10), (?, '別の所属', 20)")
    .run(personal, other);
  const project = sqlite.prepare(
    "INSERT INTO projects(id,name,path,default_branch,workspace_id) VALUES(?,?,?,'main',?)",
  );
  project.run("p", "予約", home, work);
  project.run("q", "注文", home + "/orders", personal);
  let runner: Awaited<ReturnType<typeof startRunnerApp>> | undefined;
  return {
    work,
    personal,
    other,
    hub,
    request: (path: string, init?: RequestInit) =>
      app.request(path, init, incomingWith("127.0.0.1", 1)),
    move(id: string, destination: string) {
      sqlite.prepare("UPDATE projects SET workspace_id = ? WHERE id = ?").run(destination, id);
    },
    setKeymap() {
      sqlite.prepare("INSERT INTO settings(key,value) VALUES ('keymap',?)").run(
        JSON.stringify({
          version: 1,
          entries: [{ context: "normal", keys: "<Space>m", to: null }],
        }),
      );
    },
    seedUsage() {
      sqlite.exec(
        "INSERT INTO conversations(id,project_id,kind,cwd,title) VALUES('chat','q','chat','/','作業')",
      );
      sqlite
        .prepare(
          "INSERT INTO conversation_events(conversation_id,seq,type,created_at,payload) VALUES('chat',1,'turn_end',?,?)",
        )
        .run(
          clock.now(),
          JSON.stringify({
            subtype: "success",
            usage: {
              input_tokens: 1,
              output_tokens: 2,
              cache_read_input_tokens: 3,
              cache_creation_input_tokens: 4,
            },
            cost_usd: 1,
            duration_ms: 10,
            permission_denials: 0,
          }),
        );
    },
    async startWork() {
      runner = await startRunnerApp({
        database,
        clock,
        environment: testEnvironment(home),
        log: () => {},
        agent: new ScriptedAgent({ rules: [], fallback: [{ text: "作業中" }, { hold: true }] }),
      });
      const { conversationId } = (
        await runner.runtime.start({
          projectId: "p",
          kind: "impl",
          cwd: home,
          title: "処理中",
          message: "作業",
        })
      )._unsafeUnwrap();
      sqlite
        .prepare(
          "INSERT INTO drafts(conversation_id,text,updated_at,updated_by) VALUES (?,'下書き',1,'pc')",
        )
        .run(conversationId);
      sqlite
        .prepare(
          "INSERT INTO notifications(id,target_kind,target_id,reason,title,body,created_at) VALUES('n','conversation',?,'alert_info','連絡','本文',1)",
        )
        .run(conversationId);
      const terminal = sessions
        .open(
          { projectId: "p", worktreeId: null, name: "作業端末", path: home, label: "作業端末" },
          { cols: 80, rows: 24, conversationId: null },
        )
        ._unsafeUnwrap();
      return {
        terminal: terminal.id,
        read: () => ({
          record: sqlite
            .prepare(
              "SELECT d.text, c.last_seq > c.last_read_seq AS unread, n.dismissed_at FROM conversations c JOIN drafts d ON d.conversation_id=c.id JOIN notifications n ON n.target_id=c.id WHERE c.id=?",
            )
            .get(conversationId),
          state: runner?.runtime.store.get(conversationId)?.runState,
          terminal: sessions.runningId(home),
        }),
      };
    },
    async close() {
      await sessions.close();
      await runner?.shutdown();
      database.close();
      removeTempHome(home);
    },
  };
}
