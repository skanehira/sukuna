import { normalizeKeys, parseKeys, special } from "../../../shared/settings/key-notation";
export { normalizeKeys, parseKeys };

export function displayKeys(keys: string): string {
  return (parseKeys(keys, "stored") ?? [])
    .map((key) => {
      if (!key.startsWith("<")) return key;
      const body = key.slice(1, -1);
      const missingHyphen = /^(?:[CASM]-)+$/.test(body);
      return (body + (missingHyphen ? "-（旧形式）" : ""))
        .replace(/- $/, "-Space")
        .replace(/-\t$/, "-Tab")
        .replace(/C-/g, "Ctrl+")
        .replace(/A-/g, "Alt+")
        .replace(/M-/g, "Command+")
        .replace(/S-/g, "Shift+")
        .replace(/[^+]+$/, (base) => special[base] ?? base);
    })
    .join(" ");
}
export function eventKey(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "metaKey" | "shiftKey">,
): string | null {
  if (["Shift", "Control", "Alt", "Meta", "Dead", "Unidentified"].includes(event.key)) return null;
  if (event.ctrlKey && event.key === "[") return "<Esc>";
  const names: Record<string, string> = {
    " ": "Space",
    "<": "lt",
    Enter: "CR",
    Escape: "Esc",
    Backspace: "BS",
    Delete: "Del",
    ArrowUp: "Up",
    ArrowDown: "Down",
    ArrowLeft: "Left",
    ArrowRight: "Right",
  };
  const key = names[event.key] ?? event.key;
  const named = Array.from(key).length > 1;
  const modifier = `${event.ctrlKey ? "C-" : ""}${event.altKey ? "A-" : ""}${event.metaKey ? "M-" : ""}${event.shiftKey && named ? "S-" : ""}`;
  return normalizeKeys(modifier || named ? `<${modifier}${key}>` : key);
}
