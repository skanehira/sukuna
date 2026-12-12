import type { BufferController } from "./controller";
import { displayKeys, parseKeys } from "./keymap/notation";
export function WhichKey({ controller, prefix }: { controller: BufferController; prefix: string }) {
  if (
    !prefix.startsWith(controller.leader) ||
    !controller
      .snapshot()
      .prefixChoices.some(({ context }) => context === "normal" || context === "visual")
  )
    return null;
  const { prefixChoices } = controller.snapshot();
  const choices = new Map<string, string>();
  for (const entry of prefixChoices) {
    if (!entry.keys.startsWith(prefix)) continue;
    const key = parseKeys(entry.keys.slice(prefix.length))?.[0];
    if (!key || choices.has(key)) continue;
    const next = prefix + key;
    const exact = controller.preferredBinding(prefixChoices, next);
    if (exact?.to) {
      const label =
        "action" in exact.to
          ? controller.actions.describe(exact.to.action)?.label
          : `Vim: ${displayKeys(exact.to.keys)}`;
      if (label) choices.set(key, label);
      continue;
    }
    const group = prefixChoices.filter((item) => item.keys.startsWith(next));
    const sending = group.every(
      ({ to }) =>
        to &&
        "action" in to &&
        (to.action.startsWith("stock.send.") || to.action === "stock.publish"),
    );
    choices.set(key, sending ? "+送る" : "+操作");
  }
  return (
    <div
      aria-label="続けて押せるキー"
      className="border-t border-line bg-surface px-4 py-3 text-xs"
    >
      <div className="mb-2 font-mono font-bold text-accent">{displayKeys(prefix)}</div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-x-4 gap-y-2">
        {[...choices].map(([key, label]) => (
          <span key={key}>
            <span className="font-mono text-ink">{displayKeys(key)}</span>{" "}
            <span className="text-muted">{label}</span>
          </span>
        ))}
      </div>
    </div>
  );
}
