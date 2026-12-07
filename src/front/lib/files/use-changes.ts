import useSWR from "swr";
import type { FilesApi } from "./api";

export function useFileChanges(api: FilesApi, id: string, enabled = true) {
  return useSWR(enabled ? ["file-changes", id] : null, () => api.changes(id), {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
  });
}
