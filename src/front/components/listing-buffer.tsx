import { useRef } from "react";
// oxlint-disable-next-line no-restricted-imports -- 外部ライブラリとの同期: CodeMirror の行を dispatch で書き換える
import { useEffect } from "react";
import { Buffer, type BufferHandle } from "../buffer/Buffer";
import { ItemWindow } from "../items/ItemWindow";
import type { BufferController } from "../buffer/controller";
import type { BufferMarks } from "../buffer/marks";
import type { ColumnDef, FieldValue, LineInfo } from "../buffer/line";
import type { BufferSide } from "../buffer/theme";

type WindowProps = {
  lines: LineInfo[];
  columns?: ColumnDef[];
  side: BufferSide;
  viewName: string;
  posKey: string;
  ready: boolean;
  marks?: BufferMarks;
};

function ListingCodeBuffer({
  initialPosition,
  ...props
}: WindowProps & { initialPosition?: { line: number; column: number } }) {
  const { lines, ready } = props;
  const handle = useRef<BufferHandle | null>(null);
  const placed = useRef(false);
  useEffect(() => {
    const position = !placed.current ? initialPosition : undefined;
    if (position) placed.current = true;
    handle.current?.replaceAll(lines, { ready, position });
  }, [initialPosition, lines, ready]);
  return (
    <Buffer
      {...props}
      onReady={(value) => {
        handle.current = value;
      }}
    />
  );
}

export function ListingBuffer({
  lines,
  columns,
  side,
  viewName,
  posKey,
  controller,
  status = "",
  ready = true,
  marks,
  initialPosition,
  buffer = false,
  onFieldSave,
}: {
  lines: LineInfo[];
  columns?: ColumnDef[];
  side: BufferSide;
  viewName: string;
  posKey: string;
  controller?: BufferController;
  status?: string;
  ready?: boolean;
  marks?: BufferMarks;
  initialPosition?: { line: number; column: number };
  buffer?: boolean;
  onFieldSave?: (name: string, value: FieldValue) => Promise<void>;
}) {
  useEffect(() => {
    const remove = status
      .split("|")
      .filter(Boolean)
      .map((text, index) => controller?.registerStatusItem(`inbox:${index}`, text));
    return () => remove.forEach((fn) => fn?.());
  }, [controller, status]);
  const props = { lines, columns, side, viewName, posKey, ready, marks };
  return buffer ? (
    <ListingCodeBuffer {...props} initialPosition={initialPosition} />
  ) : (
    <ItemWindow {...props} onFieldSave={onFieldSave} onReady={() => {}} />
  );
}
