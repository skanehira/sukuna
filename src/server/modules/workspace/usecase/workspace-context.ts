import { err, ok, type Result } from "neverthrow";
import type { WorkspaceDependencies, WorkspaceError } from "../domain/ports";

export type WorkspaceScope = { kind: "conversation" | "project"; id: string };
export type WorkspaceRoot = { cwd: string; outside: WorkspaceError };

const texts = {
  conversation: {
    missing: "会話がありません",
    directory: (cwd: string) => `この会話の作業ディレクトリがありません (${cwd})`,
    outside: "会話のディレクトリの外のファイルは開けません",
  },
  project: {
    missing: "プロジェクトが見つかりません。",
    directory: (cwd: string) => `このプロジェクトのディレクトリがありません (${cwd})`,
    outside: "プロジェクトのディレクトリの外のファイルは開けません",
  },
};

export async function workspaceContext(
  scope: WorkspaceScope,
  deps: WorkspaceDependencies,
): Promise<Result<WorkspaceRoot, WorkspaceError>> {
  const text = texts[scope.kind];
  const found =
    scope.kind === "project"
      ? deps.repository.project(scope.id).map((project) => project && { cwd: project.path })
      : deps.repository.conversation(scope.id);
  if (found.isErr()) return err(found.error);
  if (!found.value) return err({ code: "not_found", message: text.missing });
  const { cwd } = found.value;
  const info = await deps.fs.stat(cwd);
  if ((info.isErr() && info.error.code === "not_found") || (info.isOk() && !info.value.directory))
    return err({ code: "conflict", message: text.directory(cwd) });
  if (info.isErr()) return err(info.error);
  return ok({ cwd, outside: { code: "invalid_input", message: text.outside } });
}
