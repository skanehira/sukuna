import type { ColumnDef, FieldValue, LineInfo } from "../../buffer/line";
import { ItemWindow } from "../../items/ItemWindow";

export function SettingsBuffer({
  view,
  lines,
  columns,
  side = "main",
  startLine,
  onFieldSave,
}: {
  view: "help" | "settings" | "backups";
  side?: "main" | "right";
  lines: LineInfo[];
  columns: ColumnDef[];
  startLine?: number;
  onFieldSave?: (name: string, value: FieldValue) => Promise<void>;
}) {
  return (
    <ItemWindow
      side={side}
      viewName={view}
      lines={lines}
      columns={columns}
      startLine={startLine}
      missingCursorTarget={view === "settings" ? "settings.flow" : undefined}
      onFieldSave={onFieldSave}
      onReady={() => {}}
    />
  );
}
