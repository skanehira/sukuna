import { parseRoute } from "../routes";

export type FileRange = { kind: "conversation" | "project"; id: string };

export const projectFileViews: ReadonlySet<string> = new Set(["file", "grep", "files"]);

export function fileRange(url: string): FileRange | null {
  const route = parseRoute(url);
  if (!route.id) return null;
  if (route.kind === "conversation") return { kind: "conversation", id: route.id };
  if (route.kind === "project" && (!route.view || projectFileViews.has(route.view)))
    return { kind: "project", id: route.id };
  return null;
}
