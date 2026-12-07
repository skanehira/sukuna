export type OrderedRow = {
  id: string;
  priority: "high" | "medium" | "low" | null;
};
const ranks = { high: 0, medium: 1, low: 2 };
export function priorityRank(priority: OrderedRow["priority"]): number {
  return ranks[priority ?? "medium"];
}
export function compareInboxRows(a: OrderedRow, b: OrderedRow): number {
  return (
    priorityRank(a.priority) - priorityRank(b.priority) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  );
}
export function compareUrgentCards(
  a: OrderedRow & { section: string | null },
  b: OrderedRow & { section: string | null },
): number {
  return (
    Number(a.section === "instruction") - Number(b.section === "instruction") ||
    compareInboxRows(a, b)
  );
}
export function compareClosedCards(
  a: { id: string; closedAt: number | null },
  b: { id: string; closedAt: number | null },
): number {
  return (b.closedAt ?? 0) - (a.closedAt ?? 0) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}
