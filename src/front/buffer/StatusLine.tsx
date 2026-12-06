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
  const mode = state.modalInsert ? "INSERT" : state.mode;
  return (
    <div
      role="status"
      className="flex h-7 shrink-0 items-center gap-4 overflow-hidden border-t border-line bg-ground px-2 text-xs"
    >
      <span className={`shrink-0 rounded font-mono px-2 font-bold text-ground ${colors[mode]}`}>
        {mode === "INSERT" && !state.modalInsert && state.active === "prompt" && state.ime !== "off"
          ? `INSERT ${state.ime === "ascii" ? "A" : "あ"}`
          : mode}
      </span>
      {disconnected ? <span className="shrink-0 font-bold text-wait">つながりません</span> : null}
      {text ? (
        <span className="min-w-0 truncate whitespace-nowrap font-mono text-ink">{text}</span>
      ) : null}
      {working}
    </div>
  );
}
