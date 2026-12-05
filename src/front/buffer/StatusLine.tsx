import type { ReactNode } from "react";
import type { BufferSnapshot } from "./controller";
const colors = {
  NORMAL: "bg-muted",
  INSERT: "bg-done",
  REPLACE: "bg-done",
  VISUAL: "bg-accent",
  "VISUAL LINE": "bg-accent",
  "VISUAL BLOCK": "bg-accent",
  COMMAND: "bg-ink",
  TERMINAL: "bg-doing",
  IMAGE: "bg-accent",
};
export function StatusLine({
  state,
  disconnected = false,
  text,
  working,
}: {
  state: BufferSnapshot;
  disconnected?: boolean;
  text: string;
  working?: ReactNode;
}) {
  return (
    <div
      role="status"
      className="flex h-7 shrink-0 items-center gap-4 overflow-hidden border-t border-line bg-ground px-2 text-xs"
    >
      <span
        className={`shrink-0 rounded font-mono px-2 font-bold text-ground ${colors[state.mode]}`}
      >
        {state.mode}
      </span>
      {working}
      {disconnected ? <span className="shrink-0 font-bold text-wait">つながりません</span> : null}
      {text ? (
        <span className="min-w-0 flex-1 truncate whitespace-nowrap font-mono text-ink">{text}</span>
      ) : null}
    </div>
  );
}
