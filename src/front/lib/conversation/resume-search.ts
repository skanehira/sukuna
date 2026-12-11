const normalize = (text: string) => text.normalize("NFKC").toLowerCase();

function match(title: string, query: string, queryChars: string[]) {
  if (title === query) return { kind: 0, span: 0, start: 0 };
  const position = title.indexOf(query);
  if (position >= 0)
    return {
      kind: position === 0 ? 1 : 2,
      span: 0,
      start: Array.from(title.slice(0, position)).length,
    };

  const latestStarts = queryChars.map(() => -1);
  let best: { kind: number; span: number; start: number } | undefined;
  for (const [end, character] of Array.from(title).entries()) {
    for (let index = queryChars.length - 1; index >= 0; index--) {
      if (character !== queryChars[index]) continue;
      const start = index === 0 ? end : latestStarts[index - 1]!;
      if (start < 0) continue;
      latestStarts[index] = start;
      const span = end - start + 1;
      if (index === queryChars.length - 1 && (!best || span < best.span)) {
        best = { kind: 3, span, start };
      }
    }
  }
  return best;
}

export function searchResumeCandidates<T extends { title: string }>(
  candidates: T[],
  input: string,
): T[] {
  const query = normalize(input.trim());
  if (!query) return candidates;
  const characters = Array.from(query);
  return candidates
    .flatMap((candidate) => {
      const quality = match(normalize(candidate.title), query, characters);
      return quality ? [{ candidate, ...quality }] : [];
    })
    .sort((a, b) => a.kind - b.kind || a.span - b.span || a.start - b.start)
    .map(({ candidate }) => candidate);
}
