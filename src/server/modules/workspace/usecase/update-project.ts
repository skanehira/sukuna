import { err, ok, type Result } from "neverthrow";
import type { ProjectWorkspaceMove } from "../../../../shared/api/workspaces";
import { workspaceNotFound } from "./workspaces";
import { claudeModels } from "../../../../shared/provider";
import type { ProjectPatchRequest, ProjectSettings } from "../../../../shared/api/project";
import {
  invalidProjectName,
  projectNameTaken,
  projectNotFound,
  validProjectName,
  type ProjectDependencies,
  type ProjectError,
} from "../domain/project-settings";

export async function updateProject(
  id: string,
  { expectedProvider, ...input }: ProjectPatchRequest,
  deps: ProjectDependencies,
): Promise<Result<ProjectSettings, ProjectError>> {
  const first = deps.repository.find(id);
  if (first?.removedAt !== null) return err(projectNotFound);
  let inputError: ProjectError | undefined;
  if (input.name !== undefined && !validProjectName(input.name)) {
    inputError = invalidProjectName;
  } else if (input.usesGithub === true) {
    const github = await deps.github.inspect(await deps.git.origin(first.path), first.path);
    if (!github.available)
      inputError = {
        code: "invalid_input",
        message:
          github.reason ?? "GitHub を使うには、origin に GitHub のリポジトリを指定してください。",
      };
  }
  const hasUpdate = Object.keys(input).length > 0;
  if (!hasUpdate && expectedProvider === undefined) return ok(deps.repository.settings(first));
  const validateBranch =
    !inputError && (input.defaultBranch !== undefined || input.usesGithub !== undefined);
  let providerSupport: Result<void, ProjectError> | undefined;
  for (;;) {
    const project = deps.repository.find(id);
    if (project?.removedAt !== null) return err(projectNotFound);
    const usesGithub = input.usesGithub ?? project.usesGithub;
    const defaultBranch = input.defaultBranch ?? project.defaultBranch;
    const validBranch =
      !validateBranch || (await deps.git.hasBranch(project.path, defaultBranch, usesGithub));
    const result = deps.transaction(
      (): Result<ProjectSettings, ProjectError> | "retry_branch" | "verify_runner" => {
        const latest = deps.repository.find(id);
        if (latest?.removedAt !== null) return err(projectNotFound);
        if (expectedProvider !== undefined && expectedProvider !== latest.provider)
          return err({
            code: "conflict",
            message: "プロバイダーが変更されました。モデルを選び直してください。",
          });
        if (inputError) return err(inputError);
        const provider = input.provider ?? latest.provider;
        if (input.model !== undefined && input.model !== null) {
          const valid =
            provider === "claude"
              ? claudeModels.some((model) => model === input.model)
              : /^[A-Za-z0-9._:-]{1,100}$/.test(input.model);
          if (!valid)
            return err({
              code: "invalid_input",
              message:
                provider === "claude"
                  ? "モデルは opus、sonnet、haiku、または未指定を表す null から選んでください。"
                  : "Codex のモデルの ID は英数字、ピリオド、アンダースコア、コロン、ハイフンで 1〜100 字にしてください。",
            });
        }
        const patch =
          provider !== latest.provider && input.model === undefined
            ? { ...input, model: null }
            : input;
        const updated = { ...latest, ...patch };
        if (
          validateBranch &&
          (updated.usesGithub !== usesGithub || updated.defaultBranch !== defaultBranch)
        )
          return "retry_branch";
        if (input.name !== undefined && deps.repository.nameTaken(input.name, id))
          return err(projectNameTaken);
        if (!updated.usesGithub && updated.designMergeMode === "pr")
          return err({
            code: "invalid_input",
            message: "設計書を PR で反映するには、GitHub を使う設定にしてください。",
          });
        if (!validBranch)
          return err({
            code: "invalid_input",
            message: usesGithub
              ? "指定された既定ブランチが手元にも origin にもありません。"
              : "指定された既定ブランチが手元にありません。",
          });
        if (provider === "codex" && latest.provider !== provider) {
          if (providerSupport === undefined) return "verify_runner";
          if (providerSupport.isErr()) return err(providerSupport.error);
        }
        const saved = hasUpdate ? deps.repository.update(id, patch) : latest;
        return ok(deps.repository.settings(saved));
      },
    );
    if (result === "retry_branch") continue;
    if (result === "verify_runner") {
      providerSupport = await deps.verifyProviderSupport();
      continue;
    }
    if (result.isErr()) return err(result.error);
    if (hasUpdate) await deps.changed(id, false);
    return result;
  }
}

export async function moveProject(
  id: string,
  { workspaceId, expectedWorkspaceId }: ProjectWorkspaceMove,
  deps: ProjectDependencies,
) {
  const result = deps.transaction((): Result<ProjectSettings, ProjectError> => {
    const current = deps.repository.find(id);
    if (current?.removedAt !== null) return err(projectNotFound);
    if (!deps.workspaces.exists(workspaceId)) return err(workspaceNotFound);
    if (current.workspaceId !== expectedWorkspaceId)
      return err({ code: "conflict", message: "所属が変更されました。選び直してください。" });
    return ok(deps.repository.settings(deps.repository.update(id, { workspaceId })));
  });
  if (result.isOk())
    await deps.changed(id, workspaceId === expectedWorkspaceId ? false : undefined);
  return result;
}
