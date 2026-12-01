import type { ReactNode } from "react";
import { matchesQuery } from "./motions";

export function highlighted(text: string, query: string | null): ReactNode {
  if (!query || !matchesQuery(text, query)) return text;
  const sensitive = query !== query.toLowerCase();
  const haystack = sensitive ? text : text.toLowerCase();
  const parts: ReactNode[] = [];
  let at = 0;
  for (let found = haystack.indexOf(query); found >= 0; found = haystack.indexOf(query, at)) {
    if (found > at) parts.push(text.slice(at, found));
    parts.push(
      <mark key={found} className="bg-sel text-inherit">
        {text.slice(found, found + query.length)}
      </mark>,
    );
    at = found + query.length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}
