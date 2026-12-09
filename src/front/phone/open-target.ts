import type { InboxRow } from "../../shared/inbox/schema";

export type OpenTarget = { url: string; sheet: "threads" | null };
export type OpenableRow = Pick<InboxRow, "kind" | "id"> & { reason: InboxRow["reason"] | null };

export function openTarget({ kind, id, reason }: OpenableRow): OpenTarget {
  const target = (url: string, sheet: OpenTarget["sheet"] = null) => ({ url, sheet });
  if (kind === "conversation") {
    const conversation = `/conversations/${encodeURIComponent(id)}`;
    if (reason === "thread") return target(conversation, "threads");
    return target(reason === "working" ? `${conversation}?tail=1` : conversation);
  }
  const issue = `/issues/${encodeURIComponent(id)}`;
  if (reason === "design_review") return target(`${issue}/design`);
  if (reason === "merge_confirm") return target(`${issue}/diff`);
  if (reason === "thread") return target(`${issue}/conversation`, "threads");
  return target(reason === "working" ? `${issue}?tail=1` : issue);
}
