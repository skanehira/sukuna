import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { join } from "node:path";

export type DictionaryLookup = { configured: string | null; candidates: readonly string[] };
export type DictionaryFile = { path: string; size: number; modified: number };
export type DictionarySearch =
  | { kind: "found"; file: DictionaryFile }
  | { kind: "missing" }
  | { kind: "unreadable" };

export function dictionaryCandidates(home: string): string[] {
  return [
    join(home, ".local/share/anthy-unicode/anthy.dic"),
    join(home, ".nix-profile/share/anthy-unicode/anthy.dic"),
    "/opt/homebrew/share/anthy-unicode/anthy.dic",
    "/usr/local/share/anthy-unicode/anthy.dic",
    "/usr/share/anthy-unicode/anthy.dic",
  ];
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function findDictionary(lookup: DictionaryLookup): Promise<DictionarySearch> {
  const paths = lookup.configured === null ? lookup.candidates : [lookup.configured];
  for (const path of paths) {
    try {
      await access(path, constants.R_OK);
      const info = await stat(path);
      return { kind: "found", file: { path, size: info.size, modified: info.mtimeMs } };
    } catch (error) {
      if (!isMissing(error)) return { kind: "unreadable" };
    }
  }
  return { kind: "missing" };
}
