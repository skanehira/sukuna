function receivedOffsets(confirmed: string, partial: string) {
  if (confirmed.startsWith(partial)) return (from: number) => from;
  const earliest = new Uint32Array(partial.length);
  let offset = 0;
  for (let i = 0; i < partial.length; i++) {
    const found = confirmed.indexOf(partial[i], offset);
    if (found < 0) return;
    earliest[i] = found;
    offset = found + 1;
  }

  const latest = new Uint32Array(partial.length);
  offset = confirmed.length;
  for (let i = partial.length - 1; i >= 0; i--) {
    offset = confirmed.lastIndexOf(partial[i], offset - 1);
    latest[i] = offset;
  }

  return (from: number, to = from) => {
    if (from === partial.length) return earliest[from - 1] + 1;
    const end = Math.max(from + 1, to);
    const locate = (start: number, stop: number) => {
      const found = confirmed.indexOf(partial.slice(start, stop), earliest[start]);
      if (found >= 0 && found + stop - start <= latest[stop - 1] + 1) return found + from - start;
    };
    const first = from === 0 ? 0 : partial.lastIndexOf("\n", from - 1) + 1;
    const next = partial.indexOf("\n", end);
    const last = next < 0 ? partial.length : next;
    return locate(first, last) ?? locate(from, last) ?? locate(first, end) ?? locate(from, end);
  };
}

type Source = { text: string; from: number };

export function matchReceivedText(partial: Source, confirmed: Source) {
  const locate = receivedOffsets(confirmed.text, partial.text);
  if (!locate) return;
  return (from: number, to = from) => {
    if (from < partial.from || to > partial.from + partial.text.length) return;
    const offset = locate(from - partial.from, to - partial.from);
    if (offset !== undefined) return confirmed.from + offset;
  };
}
