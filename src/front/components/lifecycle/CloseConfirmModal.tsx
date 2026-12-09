import type { FeatureModal } from "../../buffer/controller";
import type { ClosingSummary } from "../../../shared/lifecycle";
import { isAiWorking } from "../../lib/lifecycle/close-flow";

type Row = [string, string];

const unchecked = (error: string) => `確かめられませんでした (${error})`;
const withOthers = (count: number, first: string) =>
  `${count} 件 (${first}${count > 1 ? ` ほか ${count - 1} 件` : ""})`;

export function remainingRows({ runState, remaining }: ClosingSummary): Row[] {
  const { uncommitted, unpushed, stock, runningThreads } = remaining;
  const rows: Row[] = [];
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

const passed = ["Shift", "Control", "Alt"];

export function createCloseConfirmModal({
  title,
  summary,
  confirm,
  cancel,
}: {
  title: string;
  summary: ClosingSummary;
  confirm: () => void;
  cancel: () => void;
}): FeatureModal {
  return {
    content: (
      <CloseConfirm
        title={title}
        rows={remainingRows(summary)}
        stops={isAiWorking(summary.runState)}
        cancel={cancel}
      />
    ),
    receiveKey(event) {
      event.preventDefault();
      if (passed.includes(event.key)) return;
      if (event.key === "y" && !event.ctrlKey && !event.altKey && !event.isComposing) confirm();
      else cancel();
    },
  };
}

function CloseConfirm({
  title,
  rows,
  stops,
  cancel,
}: {
  title: string;
  rows: Row[];
  stops: boolean;
  cancel: () => void;
}) {
  return (
    <div
      role="dialog"
      aria-label="会話を閉じますか?"
      tabIndex={-1}
      ref={(element) => {
        if (element && document.activeElement !== element) element.focus();
      }}
      className="absolute inset-x-0 top-0 bottom-7 z-20 bg-ink/60 outline-none"
      onClick={(event) => {
        if (event.target === event.currentTarget) cancel();
      }}
    >
      <div className="absolute top-[20%] left-1/2 flex w-[32rem] max-w-[calc(100%-2rem)] -translate-x-1/2 flex-col gap-3 rounded-lg border border-line bg-surface p-4 shadow-lg">
        <p className="flex items-baseline justify-between text-[13px] font-bold">
          会話を閉じますか?
          <span className="text-[12px] font-normal text-muted">
            {[
              ["y", stops ? "AI を止めて閉じる" : "閉じる"],
              ["n", "やめる"],
            ].map(([key, label]) => (
              <span key={key} className="ml-4">
                <span className="font-mono">{key}</span> {label}
              </span>
            ))}
          </span>
        </p>
        <p className="text-[13px]">会話: {title} に、残っているものがあります。</p>
        <div className="flex flex-col text-[13px]">
          {rows.map(([name, value]) => (
            <p key={name} className="flex gap-3 leading-6">
              <span className="w-[9rem] shrink-0 text-muted">{name}</span>
              <span className="min-w-0 truncate">{value}</span>
            </p>
          ))}
        </div>
        <p className="text-[12px] text-muted">
          閉じても、会話の内容と未送信のストックは残ります。続きを送ると再開します。
        </p>
      </div>
    </div>
  );
}
