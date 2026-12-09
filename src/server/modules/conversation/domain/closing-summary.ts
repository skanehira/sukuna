export function parseUncommittedPaths(output: string): string[] {
  const tokens = output.split("\0");
  const paths: string[] = [];
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const token = tokens[index]!;
    if (token.length < 4 || token[2] !== " ")
      throw new Error("git status の結果を読み取れませんでした");
    paths.push(token.slice(3));
    if (/[RC]/.test(token.slice(0, 2))) index += 1;
  }
  return [...new Set(paths)].sort();
}

export function parseClosingCount(output: string): number {
  const value = output.trim();
  const count = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count))
    throw new Error("git rev-list の結果を読み取れませんでした");
  return count;
}

export function limitClosingItems<T>(items: T[], limit: number) {
  return { items: items.slice(0, limit), more: Math.max(items.length - limit, 0) };
}
