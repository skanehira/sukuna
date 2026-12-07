import { relative } from "node:path";
import { err, ok, type Result } from "neverthrow";
import type { ConversationDirectory } from "../../../../shared/conversation/api";
import {
  containsPath,
  orderDirectoryEntries,
  parseDirectoryPath,
  resolveDirectoryQuery,
} from "../domain/directory-entries";
import type { DirectoryItem, WorkspaceDependencies, WorkspaceError } from "../domain/ports";
import { workspaceContext } from "./workspace-context";

const unreadable: ConversationDirectory = { entries: [], truncated: false, status: "unreadable" };

async function withoutIgnored(
  target: string,
  cwd: string,
  entries: DirectoryItem[],
  deps: WorkspaceDependencies,
  signal: AbortSignal,
): Promise<DirectoryItem[]> {
  const [realTarget, realCwd] = await Promise.all([
    deps.fs.realpath(target),
    deps.fs.realpath(cwd),
  ]);
  if (realTarget.isErr() || realCwd.isErr() || !containsPath(realCwd.value, realTarget.value))
    return entries;
  const visible = entries.filter((entry) => entry.name !== ".git");
  const base = relative(realCwd.value, realTarget.value);
  const pathOf = (entry: DirectoryItem) => (base ? `${base}/${entry.name}` : entry.name);
  const ignored = await deps.ignore.ignored(realCwd.value, visible.map(pathOf), signal);
  return visible.filter((entry) => !ignored.has(pathOf(entry)));
}

function conversationCwd(
  id: string,
  deps: WorkspaceDependencies,
): Result<{ cwd: string }, WorkspaceError> {
  const conversation = deps.repository.conversation(id);
  if (conversation.isErr()) return err(conversation.error);
  if (!conversation.value) return err({ code: "not_found", message: "会話がありません" });
  return ok(conversation.value);
}

export async function listDirectory(
  id: string,
  path: string,
  deps: WorkspaceDependencies,
): Promise<Result<ConversationDirectory, WorkspaceError>> {
  const query = parseDirectoryPath(path);
  if (query.isErr()) return err(query.error);
  const context =
    query.value.base === "cwd"
      ? await workspaceContext({ kind: "conversation", id }, deps)
      : conversationCwd(id, deps);
  if (context.isErr()) return err(context.error);
  const { cwd } = context.value;
  const target = resolveDirectoryQuery(query.value, { home: deps.directories.home, cwd });
  return ok(
    await deps.directories.withinLimit(async (signal): Promise<ConversationDirectory> => {
      const listing = await deps.directories.read(target);
      if (listing.kind !== "listed") return { entries: [], truncated: false, status: listing.kind };
      const entries = await withoutIgnored(target, cwd, listing.entries, deps, signal);
      return { ...orderDirectoryEntries(entries), status: "listed" };
    }, unreadable),
  );
}
