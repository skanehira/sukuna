import type { CandidateWindowModel } from "./session";

const rowHeight = 24;
const visibleRows = 10;

function reveal(row: HTMLElement, index: number): void {
  const list = row.parentElement;
  if (!list) return;
  const top = index * rowHeight;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (top + rowHeight > list.scrollTop + rowHeight * visibleRows)
    list.scrollTop = top + rowHeight - rowHeight * visibleRows;
}

export function CandidateWindow({
  model,
  keys,
  place,
  pick,
}: {
  model: CandidateWindowModel;
  keys: string;
  place: (element: HTMLDivElement | null) => void;
  pick: (index: number) => void;
}) {
  const { candidates, selected } = model;
  return (
    <div
      ref={place}
      aria-label="日本語入力の候補のウィンドウ"
      className="absolute bottom-full z-20 mb-px rounded-lg border border-line bg-raised shadow-lg"
    >
      <div
        role="listbox"
        aria-label="日本語入力の候補"
        className="overflow-y-auto"
        style={{ maxHeight: rowHeight * visibleRows }}
      >
        {candidates.map((candidate, index) => (
          <div
            key={`${index}:${candidate}`}
            role="option"
            aria-selected={index === selected}
            ref={
              index === selected
                ? (row) => {
                    if (row) reveal(row, index);
                  }
                : undefined
            }
            className={`flex h-6 cursor-pointer items-center gap-3 px-3 ${index === selected ? "bg-sel" : ""}`}
            onMouseDown={(event) => {
              event.preventDefault();
              pick(index);
            }}
          >
            <span className="w-5 shrink-0 text-right font-mono text-[13px] text-muted">
              {index + 1}
            </span>
            <span
              className={`min-w-0 truncate text-[13px] ${index === selected ? "text-accent" : "text-ink"}`}
            >
              {candidate}
            </span>
          </div>
        ))}
      </div>
      <div className="flex justify-between gap-4 px-3 py-1 text-xs text-muted">
        <span>
          {selected === null ? `${candidates.length} 件` : `${selected + 1} / ${candidates.length}`}
        </span>
        <span className="shrink-0">{keys}</span>
      </div>
    </div>
  );
}
