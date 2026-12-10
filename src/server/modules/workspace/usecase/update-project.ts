import { err, ok, type Result } from "neverthrow";
import { claudeModels } from "../../../../shared/provider";
import type { ProjectPatch, ProjectSettings } from "../../../../shared/api/project";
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
  input: ProjectPatch,
  deps: ProjectDependencies,
): Promise<Result<ProjectSettings, ProjectError>> {
  const first = deps.repository.find(id);
  if (first?.removedAt !== null) return err(projectNotFound);
  if (input.name !== undefined && !validProjectName(input.name)) return err(invalidProjectName);
  if (input.usesGithub === true) {
    const github = await deps.github.inspect(await deps.git.origin(first.path), first.path);
    if (!github.available)
      return err({
        code: "invalid_input",
        message:
          github.reason ?? "GitHub を使うには、origin に GitHub のリポジトリを指定してください。",
      });
  }
  if (!Object.keys(input).length) return ok(deps.repository.settings(first));
  const validateBranch = input.defaultBranch !== undefined || input.usesGithub !== undefined;
  for (;;) {
    const project = deps.repository.find(id);
    if (project?.removedAt !== null) return err(projectNotFound);
    const usesGithub = input.usesGithub ?? project.usesGithub;
    const defaultBranch = input.defaultBranch ?? project.defaultBranch;
    const validBranch =
      !validateBranch || (await deps.git.hasBranch(project.path, defaultBranch, usesGithub));
    const result = deps.transaction(
      (): Result<{ settings: ProjectSettings; providerChanged: boolean }, ProjectError> | null => {
        const latest = deps.repository.find(id);
        if (latest?.removedAt !== null) return err(projectNotFound);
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
          return null;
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
        deps.repository.update(id, patch);
        return ok({
          settings: deps.repository.settings(updated),
          providerChanged: provider !== latest.provider,
        });
      },
    );
    if (result === null) continue;
    if (result.isErr()) return err(result.error);
    await deps.changed(id, result.value.providerChanged);
    return ok(result.value.settings);
  }
}
