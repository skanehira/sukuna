import type { ReactNode } from "react";
import type { PartMarker } from "../buffer/line";
import { matchesQuery } from "./motions";

function matchRanges(text: string, query: string | null): [number, number][] {
  if (!query || !matchesQuery(text, query)) return [];
  const sensitive = query !== query.toLowerCase();
  const haystack = sensitive ? text : text.toLowerCase();
  const ranges: [number, number][] = [];
  for (
    let found = haystack.indexOf(query);
    found >= 0;
    found = haystack.indexOf(query, found + query.length)
  )
    ranges.push([found, found + query.length]);
  return ranges;
}

export function partMarker(text: string, query: string | null): PartMarker {
  const ranges = matchRanges(text, query);
  return (part, at) => {
    const end = at + part.length;
    const parts: ReactNode[] = [];
    let from = at;
    for (const [start, stop] of ranges) {
      const left = Math.max(start, at);
      const right = Math.min(stop, end);
      if (left >= right) continue;
      if (left > from) parts.push(text.slice(from, left));
      parts.push(
        <mark key={left} className="bg-sel text-inherit">
          {text.slice(left, right)}
        </mark>,
      );
      from = right;
    }
    if (parts.length === 0) return part;
    if (from < end) parts.push(text.slice(from, end));
    return parts;
  };
}

export function highlighted(text: string, query: string | null): ReactNode {
  return partMarker(text, query)(text, 0);
}
