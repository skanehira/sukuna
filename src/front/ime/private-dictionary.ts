const encoder = new TextEncoder();

function compareBytes(left: string, right: string): number {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  for (let index = 0; index < Math.min(a.length, b.length); index++)
    if (a[index] !== b[index]) return a[index] - b[index];
  return a.length - b.length;
}

const readingOf = (line: string) => line.split(" ", 1)[0];

export function addPrivateWord(content: string, reading: string, word: string): string {
  const entry = `${reading} #T35*1000 ${word}`;
  const lines = content === "" ? [] : content.replace(/\n$/, "").split("\n");
  if (lines.includes(entry)) return content;
  const at = lines.findIndex((line) => compareBytes(readingOf(line), reading) >= 0);
  lines.splice(at < 0 ? lines.length : at, 0, entry);
  return `${lines.join("\n")}\n`;
}
