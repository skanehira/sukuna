import { err, ok, type Result } from "neverthrow";
import type { Workspace, WorkspaceTarget } from "../../../../shared/api/workspaces";
import type { ProjectDependencies, ProjectError } from "../domain/project-settings";

export const workspaceNotFound: ProjectError = {
  code: "not_found",
  message: "ワークスペースが見つかりません。選び直してください。",
};
export function createWorkspace(
  name: string,
  deps: ProjectDependencies,
): Result<Workspace, ProjectError> {
  const id = deps.id();
  if (!deps.workspaces.create(id, name, deps.now()))
    return err({ code: "conflict", message: "この名前は使用中です。" });
  deps.workspaceCreated();
  return ok({ id, name, projectIds: [] });
}
export function containsTarget(
  id: string,
  target: WorkspaceTarget,
  deps: ProjectDependencies,
): Result<{ included: boolean }, ProjectError> {
  if (!deps.workspaces.exists(id)) return err(workspaceNotFound);
  return ok({ included: deps.workspaces.contains(id, target) });
}
