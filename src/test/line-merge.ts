function rows(text: string) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function matched(base: string[], other: string[]): Map<number, number> {
  const table = Array.from({ length: base.length + 1 }, () =>
    Array.from({ length: other.length + 1 }, () => 0),
  );
  for (let i = base.length - 1; i >= 0; i--)
    for (let j = other.length - 1; j >= 0; j--)
      table[i]![j] =
        base[i] === other[j]
          ? table[i + 1]![j + 1]! + 1
          : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const pairs = new Map<number, number>();
  let i = 0;
  let j = 0;
  while (i < base.length && j < other.length) {
    if (base[i] === other[j]) {
      pairs.set(i++, j++);
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) i++;
    else j++;
  }
  return pairs;
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

export function mergeLines(
  base: string,
  ours: string,
  theirs: string,
  labels: { ours: string; theirs: string },
): { text: string; conflicted: boolean } {
  const b = rows(base);
  const o = rows(ours);
  const t = rows(theirs);
  const toOurs = matched(b, o);
  const toTheirs = matched(b, t);
  const output: string[] = [];
  let conflicted = false;
  let bi = 0;
  let oi = 0;
  let ti = 0;
  const flush = (bEnd: number, oEnd: number, tEnd: number) => {
    const bChunk = b.slice(bi, bEnd);
    const oChunk = o.slice(oi, oEnd);
    const tChunk = t.slice(ti, tEnd);
    if (same(oChunk, bChunk)) output.push(...tChunk);
    else if (same(tChunk, bChunk) || same(oChunk, tChunk)) output.push(...oChunk);
    else {
      conflicted = true;
      const line = (row: string) => (row.endsWith("\n") ? row : `${row}\n`);
      output.push(
        `<<<<<<< ${labels.ours}\n`,
        ...oChunk.map(line),
        "=======\n",
        ...tChunk.map(line),
        `>>>>>>> ${labels.theirs}\n`,
      );
    }
  };
  for (let at = 0; at < b.length; at++) {
    const oAt = toOurs.get(at);
    const tAt = toTheirs.get(at);
    if (oAt === undefined || tAt === undefined || oAt < oi || tAt < ti) continue;
    flush(at, oAt, tAt);
    output.push(b[at]!);
    bi = at + 1;
    oi = oAt + 1;
    ti = tAt + 1;
  }
  flush(b.length, o.length, t.length);
  return { text: output.join(""), conflicted };
}

export type LineChange = {
  kind: "add" | "del" | "ctx";
  oldNo: number | null;
  newNo: number | null;
  text: string;
};

export function diffLines(before: string, after: string): LineChange[] {
  const a = rows(before).map((row) => row.replace(/\n$/, ""));
  const b = rows(after).map((row) => row.replace(/\n$/, ""));
  const pairs = matched(a, b);
  const changes: LineChange[] = [];
  let ai = 0;
  let bi = 0;
  const sorted = [...pairs.entries()].sort(([x], [y]) => x - y);
  for (const [at, bt] of [...sorted, [a.length, b.length] as const]) {
    while (ai < at) changes.push({ kind: "del", oldNo: ai + 1, newNo: null, text: a[ai++]! });
    while (bi < bt) changes.push({ kind: "add", oldNo: null, newNo: bi + 1, text: b[bi++]! });
    if (at < a.length) changes.push({ kind: "ctx", oldNo: ++ai, newNo: ++bi, text: a[at]! });
  }
  return changes;
}
