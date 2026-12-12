import { useRef } from "react";
import type { FieldDef } from "../buffer/line";
import { highlighted } from "./highlighted";
import type { FieldEdit, ItemModel } from "./item-model";

function TextInput({
  model,
  edit,
  field,
}: {
  model: ItemModel;
  edit: FieldEdit & { kind: "text" };
  field: FieldDef;
}) {
  const opened = useRef(false);
  return (
    <span className="inline-flex items-baseline gap-1">
      <input
        name={field.name}
        aria-label={field.label}
        className="min-w-[4rem] rounded-md border border-line bg-surface px-1 text-ink outline-2 outline-offset-2 outline-accent"
        size={Math.max(4, edit.draft.length + 2)}
        value={edit.draft}
        readOnly={edit.saving}
        ref={(input) => {
          if (input && !opened.current && !input.closest("[inert]")) {
            opened.current = true;
            if (!edit.background) input.focus();
            input.setSelectionRange(
              edit.selection?.start ?? input.value.length,
              edit.selection?.end ?? input.value.length,
            );
          }
        }}
        onChange={(event) => model.setDraft(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") {
            event.preventDefault();
            void model.submitText();
          } else if (event.key === "Escape" || (event.ctrlKey && event.key === "[")) {
            event.preventDefault();
            model.closeEdit();
          }
        }}
        onBlur={(event) => {
          if (event.currentTarget.closest("[inert]")) return;
          if (model.edit === edit && !edit.saving) model.closeEdit();
        }}
      />
      {field.type === "number" && field.unit ? <span>{field.unit}</span> : null}
    </span>
  );
}

function Options({
  model,
  edit,
  field,
}: {
  model: ItemModel;
  edit: FieldEdit & { kind: "choice" };
  field: FieldDef;
}) {
  const value = model.fieldValue(field);
  return (
    <div
      role="menu"
      aria-label={`${field.label}の選択肢`}
      className="mt-1 mr-4 ml-2 rounded-md border border-line bg-surface"
    >
      {(field.options ?? []).map((option, index) => {
        const chosen = Array.isArray(value)
          ? value.includes(option.value)
          : String(value) === option.value;
        return (
          <div
            key={option.value}
            role={field.type === "multi" ? "menuitemcheckbox" : "menuitemradio"}
            aria-checked={chosen}
            data-cursor={edit.cursor === index ? "" : undefined}
            className={`flex items-center gap-2 rounded-md px-2 ${edit.cursor === index ? "bg-sel" : ""}`}
            onMouseDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
              model.choose(index);
            }}
          >
            <span className="w-[1.4rem] shrink-0 rounded border border-line text-center font-mono text-[11px] text-muted">
              {index + 1}
            </span>
            <span className={`text-[13px] font-medium ${chosen ? "text-accent" : ""}`}>
              {field.type === "multi" ? `${chosen ? "[x]" : "[ ]"} ${option.label}` : option.label}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function FieldRow({
  model,
  field,
  index,
  cursor,
  active,
  labelWidth,
  query,
}: {
  model: ItemModel;
  field: FieldDef;
  index: number;
  cursor: boolean;
  active: boolean;
  labelWidth: string | null;
  query: string | null;
}) {
  const edit = model.edit?.index === index ? model.edit : null;
  const boxed = field.editable && cursor && active;
  return (
    <>
      <div className="item-text flex items-baseline">
        <span
          className="shrink-0 overflow-hidden text-ellipsis whitespace-pre text-muted"
          style={labelWidth ? { width: labelWidth } : undefined}
        >
          {highlighted(field.label, query)}
        </span>
        {"  "}
        <span className="ml-2 min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
          {edit?.kind === "text" ? (
            <TextInput model={model} edit={edit} field={field} />
          ) : (
            <span
              className={`${field.editable ? "text-ink" : "text-muted"} ${boxed ? "rounded-md border border-line bg-surface px-1" : ""}`}
            >
              {highlighted(model.display(field), query)}
            </span>
          )}
          {field.note ? <span className="text-muted">{`  ${field.note}`}</span> : null}
        </span>
      </div>
      {edit?.kind === "choice" ? <Options model={model} edit={edit} field={field} /> : null}
    </>
  );
}
