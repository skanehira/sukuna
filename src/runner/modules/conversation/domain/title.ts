const titleLength = 40;
const quotePairs = ["「」", "『』", '""', "''", "“”", "‘’", "``"];

function head(text: string, length: number): string {
  return Array.from(text).slice(0, length).join("");
}

export function provisionalTitle(text: string): string {
  return head(text.split(/\r?\n/)[0]!, titleLength);
}

function unquote(text: string): string {
  const characters = Array.from(text);
  const wrapped =
    characters.length >= 2 &&
    quotePairs.some((pair) => pair === `${characters[0]}${characters.at(-1)}`);
  return wrapped ? characters.slice(1, -1).join("").trim() : text;
}

export function summaryTitle(reply: string): string | null {
  const line = reply
    .split(/[\r\n\u2028\u2029]/)
    .map((part) => part.trim())
    .find((part) => part !== "");
  if (line === undefined) return null;
  const title = head(unquote(line.replace(/[。.]$/, "")), titleLength);
  return title === "" ? null : title;
}
