import type { PathCandidates } from "../../../shared/api/project";
import type {
  CompletionAnswer,
  CompletionItem,
  CompletionSpec,
} from "../../buffer/completion-window";
import { createDirectoryListings, matchDirectoryEntries } from "../../buffer/directory-listings";

function splitPathWord(word: string): { directory: string; prefix: string } | null {
  const path = word === "" || word === "~" ? "~/" : word;
  if (!path.startsWith("/") && !path.startsWith("~/")) return null;
  const split = path.lastIndexOf("/") + 1;
  return { directory: path.slice(0, split), prefix: path.slice(split) };
}

export function pathItems(word: string, listing: PathCandidates): CompletionItem[] {
  const path = splitPathWord(word);
  if (!path || listing.repository) return [];
  return matchDirectoryEntries(listing.entries, path.prefix).map(({ name, repository }) => {
    const insert = `${path.directory}${name}/`;
    return repository
      ? { insert, label: insert, description: "Git リポジトリ" }
      : { insert, label: insert, description: "", continues: true };
  });
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createPathCompletion(
  read: (directory: string) => Promise<PathCandidates>,
): CompletionSpec {
  const listeners = new Set<() => void>();
  const lookup = createDirectoryListings(read, () => listeners.forEach((listener) => listener()));
  const query = (word: string): CompletionAnswer => {
    const path = splitPathWord(word);
    if (!path) return { kind: "items", items: [] };
    const state = lookup(path.directory);
    if (state.kind === "loading")
      return { kind: "message", text: "ディレクトリを読み込んでいます…" };
    if (state.kind === "failed")
      return {
        kind: "message",
        text: `ディレクトリの一覧を読み込めませんでした: ${reason(state.error)}`,
      };
    const { listing } = state;
    if (listing.status === "unreadable")
      return { kind: "message", text: `ディレクトリを読めません: ${path.directory}` };
    return {
      kind: "items",
      items: pathItems(word, listing),
      ...(listing.truncated
        ? { note: "項目が多いため、名前の順の先頭 5,000 件から探しています" }
        : {}),
    };
  };
  return {
    sources: [{ whole: true, name: "パス", query }],
    subscribe(changed) {
      listeners.add(changed);
      return () => {
        listeners.delete(changed);
      };
    },
  };
}
