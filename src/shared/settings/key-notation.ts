export const special: Record<string, string> = {
  Space: "Space",
  CR: "Enter",
  Esc: "Esc",
  Tab: "Tab",
  BS: "Backspace",
  Del: "Delete",
  Up: "↑",
  Down: "↓",
  Left: "←",
  Right: "→",
  Home: "Home",
  End: "End",
  lt: "<",
};
export function parseKeys(keys: string, usage: "new" | "stored" = "new"): string[] | null {
  if (keys.length === 0) return null;
  const tokens: string[] = [];
  for (let index = 0; index < keys.length;) {
    const char = String.fromCodePoint(keys.codePointAt(index)!);
    if (char === "<") {
      const end = keys.indexOf(">", index);
      if (end < 0) return null;
      const body = keys.slice(index + 1, end);
      const match = /^(?:(?:C|A|S|M)-)*(.+)$/.exec(body);
      const base = match?.[1];
      if (
        !base ||
        (body !== "Leader" &&
          !Object.hasOwn(special, base) &&
          !/^F(?:[1-9]|1[0-2])$/.test(base) &&
          !(usage === "stored" && /^(?:(?:C|A|S|M)-)+.?$/u.test(body)) &&
          (!/^(?:(?:C|A|S|M)-)+[^\s<>]$/u.test(body) ||
            (body.includes("S-") && !/^[a-zA-Z]$/.test(base))))
      )
        return null;
      tokens.push(keys.slice(index, end + 1));
      index = end + 1;
    } else {
      if (/\s/.test(char) || char === ">") return null;
      tokens.push(char);
      index += char.length;
    }
  }
  return tokens;
}
export function normalizeKeys(keys: string): string {
  return (parseKeys(keys) ?? [])
    .map((token) => {
      if (!token.startsWith("<")) return token;
      const parts = token.slice(1, -1).split(/-(?=.)/);
      let base = parts.pop()!;
      const modifiers = new Set(parts);
      if (base === "lt") modifiers.delete("S");
      if (base === "[" && modifiers.has("C")) return "<Esc>";
      if (modifiers.has("S") && /^[a-zA-Z]$/.test(base)) {
        base = base.toUpperCase();
        modifiers.delete("S");
      }
      const prefix = ["C", "A", "M", "S"]
        .filter((modifier) => modifiers.has(modifier))
        .map((modifier) => `${modifier}-`)
        .join("");
      return prefix || Array.from(base).length > 1 ? `<${prefix}${base}>` : base;
    })
    .join("");
}

export const defaultLeader = "<Space>";
export const leaderToken = "<Leader>";

export function validLeader(value: string): boolean {
  const key = normalizeKeys(value);
  return (
    parseKeys(key)?.length === 1 &&
    ![leaderToken, "<Esc>", "<C-w>"].includes(key) &&
    !/^[1-9]$/.test(key)
  );
}

export function validLeaderPosition(keys: string, context: string): boolean {
  if (!keys.includes(leaderToken)) return true;
  const tokens = parseKeys(keys);
  return (
    (context === "normal" || context === "visual") &&
    tokens !== null &&
    tokens.length > 1 &&
    tokens[0] === leaderToken &&
    tokens.lastIndexOf(leaderToken) === 0
  );
}

export function sourceKeys(keys: string): string {
  return normalizeKeys(keys) || keys;
}

export function expandKeys(keys: string, leader: string = defaultLeader): string {
  const expanded = keys.startsWith(leaderToken) ? leader + keys.slice(leaderToken.length) : keys;
  return sourceKeys(expanded);
}
