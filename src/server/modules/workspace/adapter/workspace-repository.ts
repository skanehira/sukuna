import type { OpenedDatabase } from "../../../../shared/db/open";
import { defaultWorkspaceId, type Workspace } from "../../../../shared/api/workspaces";
import type { WorkspaceRepository } from "../domain/project-settings";
import type { TerminalSessionsPort } from "../domain/terminal-ports";

export function createWorkspaceRepository(
  database: () => OpenedDatabase,
  terminals?: () => Pick<TerminalSessionsPort, "projectId">,
): WorkspaceRepository {
  return {
    list() {
      const rows = database()
        .sqlite.prepare(`SELECT w.id,w.name,p.id AS projectId
          FROM workspaces w LEFT JOIN projects p ON p.workspace_id=w.id AND p.removed_at IS NULL
          ORDER BY w.id=? DESC,w.created_at,w.id,p.rowid`)
        .all(defaultWorkspaceId) as { id: string; name: string; projectId: string | null }[];
      const spaces = new Map<string, Workspace>();
      for (const { id, name, projectId } of rows) {
        const space = spaces.get(id) ?? { id, name, projectIds: [] };
        if (projectId !== null) space.projectIds.push(projectId);
        spaces.set(id, space);
      }
      return [...spaces.values()];
    },
    exists(id) {
      return !!database().sqlite.prepare("SELECT 1 FROM workspaces WHERE id=?").get(id);
    },
    create(id, name, createdAt) {
      return (
        database()
          .sqlite.prepare(
            "INSERT INTO workspaces (id,name,created_at) VALUES (?,?,?) ON CONFLICT(name) DO NOTHING",
          )
          .run(id, name, createdAt).changes === 1
      );
    },
    contains(workspaceId, { kind, target }) {
      const project = kind === "terminal" ? terminals?.().projectId(target) : target;
      if (!project) return false;
      const source =
        kind === "terminal"
          ? "?"
          : kind === "issue"
            ? "(SELECT project_id FROM issues WHERE id=?)"
            : "(SELECT project_id FROM conversations WHERE id=?)";
      return !!database()
        .sqlite.prepare(
          `SELECT 1 FROM projects WHERE workspace_id=? AND removed_at IS NULL AND id=${source}`,
        )
        .get(workspaceId, project);
    },
  };
}
