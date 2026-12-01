import type { FieldDef, FieldValue } from "../buffer/line";

const FULL_WIDTH_ZERO = "０".charCodeAt(0);

export function halfWidthDigits(text: string): string {
  return text.replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - FULL_WIDTH_ZERO));
}

export type FieldRead = { ok: true; value: FieldValue } | { ok: false; message: string };

export function readNumber(field: FieldDef, text: string): FieldRead {
  const normalized = halfWidthDigits(text).trim();
  const value = /^-?\d+$/.test(normalized) ? Number(normalized) : Number.NaN;
  const min = field.min ?? Number.MIN_SAFE_INTEGER;
  const max = field.max ?? Number.MAX_SAFE_INTEGER;
  if (Number.isSafeInteger(value) && value >= min && value <= max) return { ok: true, value };
  return {
    ok: false,
    message: `${field.label}に書ける値: ${field.min ?? ""}〜${field.max ?? ""} の整数`,
  };
}

export function readText(field: FieldDef, text: string): FieldRead {
  if (!field.allowEmpty && text.trim() === "")
    return { ok: false, message: `${field.label}は空にできません` };
  return { ok: true, value: text };
}

export function stepNumber(value: number, delta: number, min?: number, max?: number): number {
  const next = value + delta;
  return Math.min(max ?? next, Math.max(min ?? next, next));
}

export function stepChoice(field: FieldDef, value: FieldValue, delta: number): string {
  const options = field.options ?? [];
  const index = options.findIndex((option) => option.value === String(value));
  if (index < 0) return String(value);
  const next = Math.min(options.length - 1, Math.max(0, index + delta));
  return options[next]?.value ?? String(value);
}

export function stepField(field: FieldDef, value: FieldValue, delta: number): FieldValue {
  if (field.type === "number") return stepNumber(Number(value), delta, field.min, field.max);
  return stepChoice(field, value, delta);
}

const emptyOr = (field: FieldDef, text: string) =>
  text === "" && field.emptyLabel !== undefined ? field.emptyLabel : text;

const TOGGLE_LABELS = { true: "オン", false: "オフ" };

export function displayValue(field: FieldDef, value: FieldValue = field.value): string {
  const label = (key: string) => field.options?.find((option) => option.value === key)?.label;
  switch (field.type) {
    case "number":
      return field.unit ? `${String(value)} ${field.unit}` : String(value);
    case "choice":
      return label(String(value)) ?? emptyOr(field, String(value));
    case "multi": {
      const chosen = Array.isArray(value) ? value : [];
      const names = (field.options ?? [])
        .filter((option) => chosen.includes(option.value))
        .map((option) => option.label);
      return names.length === 0 ? "なし" : names.join(" / ");
    }
    case "toggle": {
      const key = value === true ? "true" : "false";
      return label(key) ?? TOGGLE_LABELS[key];
    }
    case "text":
      return emptyOr(field, String(value));
  }
}

export function fieldText(field: FieldDef, value: FieldValue = field.value): string {
  return `${field.label}  ${displayValue(field, value)}`;
}
