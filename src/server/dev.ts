import { createGithubImportDependencies } from "./modules/issue/adapter/github-import-routes";
import { createUsageDependencies } from "./modules/conversation/adapter/usage-routes";
import { createGhRunner } from "../shared/gh/gh-runner";
import { readRestoreGeneration } from "../shared/db/restore-state";
import { createSettingsDependencies } from "./modules/settings/adapter/dependencies";
import { createDesignDependencies } from "./modules/flow/adapter/design-dependencies";
import { createFlowMetricsDependencies } from "./modules/flow/adapter/flow-metrics-repository";
import { createInboxRepository, formatResetTime } from "./modules/inbox/adapter/inbox-repository";
import { createRecapDependencies } from "./modules/recap/adapter/dependencies";
import { createApp } from "./app";
import { buildId } from "./build-id";
import { createIssueDependencies } from "./modules/issue/adapter/dependencies";
import { createProjectDependencies } from "./modules/workspace/adapter/project-dependencies";
import { createWorktreeDependencies } from "./modules/workspace/adapter/worktree-dependencies";
import { createWorkspaceDependencies } from "./modules/workspace/adapter/dependencies";
import { ulid } from "ulid";
import { createStockDependencies } from "./modules/stock/adapter/dependencies";

type Runtime = typeof import("./runtime");
const apps = new WeakMap<Runtime, ReturnType<typeof createApp>>();

export default function getDevApp(runtime: Runtime) {
  let app = apps.get(runtime);
  if (!app) {
    app = createDevApp(runtime);
    apps.set(runtime, app);
  }
  return app;
}

function createDevApp({
  getPrDependencies,
  getDatabase,
  getRunnerLink,
  getWsHub,
  writeRuntimeLog,
  getProgressDependencies,
  getConversationDependencies,
  getPtySessions,
  getLifecycleDependencies,
  getImeDependencies,
}: Runtime) {
  const workspace = createWorkspaceDependencies(() => getDatabase().db);

  return createApp({
    build: buildId,
    restoreGeneration: readRestoreGeneration(getDatabase().sqlite),
    settings: createSettingsDependencies(
      () => getDatabase().db,
      getDatabase().directories,
      () => getWsHub().settingsChanged(),
      undefined,
      { runner: getRunnerLink, inboxChanged: () => getWsHub().inbox([], [], [], false) },
    ),
    workspace,
    inbox: {
      repository: createInboxRepository(() => getDatabase().db),
      resetTime: formatResetTime,
      notifications: {
        list: (limit, workspaceId) => getWsHub().listNotifications(limit, workspaceId),
        dismiss: (ids) => getWsHub().dismissNotifications(ids),
      },
    },
    pr: getPrDependencies(),
    progress: getProgressDependencies(),
    conversations: getConversationDependencies(),
    lifecycle: getLifecycleDependencies(),
    stock: createStockDependencies({
      database: getDatabase,
      workspace,
      runner: getRunnerLink,
      changed: (id, parts) =>
        getWsHub().notice({ kind: "conversation_parts", conversation_id: id, parts }),
      id: ulid,
      now: () => Date.now(),
    }),

    design: createDesignDependencies(() => getDatabase().db, getRunnerLink, writeRuntimeLog),
    usage: createUsageDependencies(getDatabase),
    flowMetrics: createFlowMetricsDependencies(() => getDatabase().db),
    githubImport: createGithubImportDependencies(
      () => getDatabase().db,
      createGhRunner(process.env.SUKUNA_GH ?? null),
      {
        log: writeRuntimeLog,
        changed: (issueId, projectId) =>
          getWsHub().notice({ kind: "issue", issue_id: issueId, project_id: projectId, seq: 0 }),
      },
    ),
    issues: createIssueDependencies(
      () => getDatabase().db,
      getRunnerLink,
      writeRuntimeLog,
      undefined,
      (issueId, projectId) =>
        getWsHub().notice({ kind: "issue", issue_id: issueId, project_id: projectId, seq: 0 }),
    ),
    projects: createProjectDependencies(getDatabase, {
      runner: getRunnerLink,
      changed: (id, membershipChanged) =>
        getWsHub().notice({ kind: "project", project_id: id }, membershipChanged),
      workspaceCreated: () => getWsHub().inbox(),
      terminals: getPtySessions,
      notifications: {
        dismissProject: (id, at) => getWsHub().projectRemoved(id, at),
        restoreProject: (id) => getWsHub().projectRestored(id),
      },
    }),
    worktrees: createWorktreeDependencies(getDatabase, {
      terminals: getPtySessions(),
      inboxChanged: (projectIds) => getWsHub().inbox([], [], projectIds, false),
    }),
    recap: createRecapDependencies(
      () => getDatabase().db,
      (id) =>
        getWsHub().notice({ kind: "conversation_parts", conversation_id: id, parts: ["recap"] }),
    ),
    ime: getImeDependencies(process.env.SUKUNA_ANTHY_DIC || null),
  });
}
