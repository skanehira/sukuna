import type { ClosingSummary } from "../../../shared/lifecycle";
import { isAiWorking } from "./close-flow";

export type RemainingRow = [string, string];

const unchecked = (error: string) => `確かめられませんでした (${error})`;
const withOthers = (count: number, first: string) =>
  `${count} 件 (${first}${count > 1 ? ` ほか ${count - 1} 件` : ""})`;

export function remainingRows({ runState, remaining }: ClosingSummary): RemainingRow[] {
  const { uncommitted, unpushed, stock, runningThreads } = remaining;
  const rows: RemainingRow[] = [];
  if (isAiWorking(runState))
    rows.push([
      "AI の作業",
      runState === "working"
        ? "作業中です。閉じると止めます"
        : "判断を待っています。閉じると止めます",
    ]);
  if (uncommitted && !uncommitted.ok) rows.push(["未コミットの変更", unchecked(uncommitted.error)]);
  else if (uncommitted && uncommitted.items.length > 0)
    rows.push([
      "未コミットの変更",
      withOthers(uncommitted.items.length + uncommitted.more, uncommitted.items[0]!),
    ]);
  if (unpushed && !unpushed.ok) rows.push(["未 push のコミット", unchecked(unpushed.error)]);
  else if (unpushed && unpushed.count > 0)
    rows.push([
      "未 push のコミット",
      `${unpushed.count} 件${unpushed.upstream ? "" : " (上流のブランチなし)"}`,
    ]);
  const stocked = [
    ["質問", stock.questions],
    ["指示", stock.instructions],
  ]
    .filter(([, count]) => count !== 0)
    .map(([name, count]) => `${name} ${count} 件`);
  if (stocked.length > 0) rows.push(["未送信のストック", stocked.join("、")]);
  if (runningThreads.length > 0)
    rows.push([
      "動いているスレッド",
      `${withOthers(runningThreads.length, runningThreads[0]!.title)}。閉じると止めます`,
    ]);
  return rows;
}
