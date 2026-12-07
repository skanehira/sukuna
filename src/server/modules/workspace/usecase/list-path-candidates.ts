import { err, ok, type Result } from "neverthrow";
import type { PathCandidates } from "../../../../shared/api/project";
import { parsePathDirectory, pathCandidates } from "../domain/path-candidates";
import type { ProjectDependencies, ProjectError } from "../domain/project-settings";

export async function listPathCandidates(
  directory: string,
  deps: Pick<ProjectDependencies, "readDirectory">,
): Promise<Result<PathCandidates, ProjectError>> {
  const parsed = parsePathDirectory(directory);
  if (parsed.isErr()) return err(parsed.error);
  return ok(pathCandidates(await deps.readDirectory(parsed.value)));
}
