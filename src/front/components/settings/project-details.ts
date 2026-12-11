import { useCallback } from "react";
import useSWR, { type Cache, unstable_serialize, useSWRConfig } from "swr";
import type { ProjectPatchRequest, ProjectSettings } from "../../../shared/api/project";
import {
  ProjectSettingsRequestError,
  type ProjectSettingsApi,
} from "../../lib/project-settings-api";

type ProjectDetails =
  | { project: ProjectSettings; revision: number }
  | { project: null; revision: number; missingMessage: string }
  | { project?: undefined; revision: number; error: unknown };

const projectKey = (id: string) => ["project-settings", id] as const;
type PendingRefresh = { wait: Promise<void>; release: () => void };
const refreshes = new WeakMap<Cache, Map<string, PendingRefresh>>();

export function useProjectDetails(api: ProjectSettingsApi, id: string | undefined) {
  const { cache, mutate } = useSWRConfig();
  const { data } = useSWR<ProjectDetails>(id ? projectKey(id) : null, null);
  const currentDetails = useCallback(
    (id: string): ProjectDetails | undefined => cache.get(unstable_serialize(projectKey(id)))?.data,
    [cache],
  );
  const apply = useCallback(
    async (id: string, incoming: ProjectDetails) => {
      await mutate<ProjectDetails>(
        projectKey(id),
        (current) => (current && current.revision > incoming.revision ? current : incoming),
        { revalidate: false },
      );
    },
    [mutate],
  );

  const refresh = useCallback(
    async (id: string) => {
      const byProject = refreshes.get(cache) ?? new Map<string, PendingRefresh>();
      refreshes.set(cache, byProject);
      const previous = byProject.get(id);
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const pending = { wait, release };
      byProject.set(id, pending);
      previous?.release();

      const currentAtStart = currentDetails(id);
      try {
        const project = await api.get(id);
        await apply(id, { project, revision: project.settingsRevision });
      } catch (error) {
        if (error instanceof ProjectSettingsRequestError && error.status === 404) {
          if (error.settingsRevision !== undefined || currentDetails(id) === currentAtStart)
            await apply(id, {
              project: null,
              revision: error.settingsRevision ?? currentAtStart?.revision ?? -1,
              missingMessage: error.message,
            });
        } else if (!currentDetails(id)) {
          await apply(id, { revision: -1, error });
        }
      } finally {
        if (byProject.get(id) === pending) byProject.delete(id);
        pending.release();
      }
    },
    [api, apply, cache, currentDetails],
  );

  const update = useCallback(
    async (id: string, request: ProjectPatchRequest) => {
      const { expectedProvider } = request;
      if (expectedProvider !== undefined) {
        const byProject = refreshes.get(cache);
        for (let pending = byProject?.get(id); pending; pending = byProject?.get(id))
          await pending.wait;
        if (currentDetails(id)?.project?.provider !== expectedProvider) return;
      }
      let saved: ProjectSettings;
      try {
        saved = await api.update(id, request);
      } catch (error) {
        if (
          expectedProvider !== undefined &&
          error instanceof ProjectSettingsRequestError &&
          error.status === 409
        )
          await refresh(id);
        throw error;
      }
      await apply(id, { project: saved, revision: saved.settingsRevision });
      await refresh(id);
    },
    [api, apply, cache, currentDetails, refresh],
  );

  return {
    data,
    error: data && "error" in data ? data.error : undefined,
    refresh,
    update,
  };
}
