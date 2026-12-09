import { expect, it, vi } from "vite-plus/test";
import type { ClosingSummary } from "../../../shared/lifecycle";
import { remainingRows } from "../../lib/lifecycle/remaining-rows";
import { createCloseConfirmModal } from "./CloseConfirmModal";

const nothing: ClosingSummary = {
  runState: "idle",
  remaining: {
    uncommitted: { ok: true, items: [], more: 0 },
    unpushed: { ok: true, count: 0, upstream: true },
    stock: { questions: 0, instructions: 0 },
    runningThreads: [],
  },
  git: true,
};
const remaining = (patch: Partial<ClosingSummary["remaining"]>): ClosingSummary => ({
  ...nothing,
  remaining: { ...nothing.remaining, ...patch },
});
const thread = (title: string) => ({ id: title, title, runState: "working" as const });

it("（US-076）5 つの残りがすべてある会話のモーダルには、AI の作業・未コミットの変更・未 push のコミット・未送信のストック・動いているスレッドの順に名前と値が並ぶ", () => {
  expect(
    remainingRows({
      runState: "working",
      remaining: {
        uncommitted: { ok: true, items: ["src/order/stock.ts", "src/order/api.ts"], more: 0 },
        unpushed: { ok: true, count: 1, upstream: true },
        stock: { questions: 1, instructions: 2 },
        runningThreads: [thread("定期処理の負荷は問題ない?")],
      },
      git: true,
    }),
  ).toEqual([
    ["AI の作業", "作業中です。閉じると止めます"],
    ["未コミットの変更", "2 件 (src/order/stock.ts ほか 1 件)"],
    ["未 push のコミット", "1 件"],
    ["未送信のストック", "質問 1 件、指示 2 件"],
    ["動いているスレッド", "1 件 (定期処理の負荷は問題ない?)。閉じると止めます"],
  ]);
});

it.each<{ label: string; summary: ClosingSummary; rows: [string, string][] }>([
  {
    label: "AI が判断を待っている",
    summary: { ...nothing, runState: "waiting_permission" },
    rows: [["AI の作業", "判断を待っています。閉じると止めます"]],
  },
  {
    label: "未コミットの変更が 1 件",
    summary: remaining({ uncommitted: { ok: true, items: ["src/a.ts"], more: 0 } }),
    rows: [["未コミットの変更", "1 件 (src/a.ts)"]],
  },
  {
    label: "未コミットの変更が返した 20 件より多い",
    summary: remaining({
      uncommitted: {
        ok: true,
        items: Array.from({ length: 20 }, (_, index) => `src/${index}.ts`),
        more: 3,
      },
    }),
    rows: [["未コミットの変更", "23 件 (src/0.ts ほか 22 件)"]],
  },
  {
    label: "上流のブランチが無い未 push のコミットがある",
    summary: remaining({ unpushed: { ok: true, count: 2, upstream: false } }),
    rows: [["未 push のコミット", "2 件 (上流のブランチなし)"]],
  },
  {
    label: "未送信のストックが指示だけ",
    summary: remaining({ stock: { questions: 0, instructions: 2 } }),
    rows: [["未送信のストック", "指示 2 件"]],
  },
  {
    label: "未送信のストックが質問だけ",
    summary: remaining({ stock: { questions: 3, instructions: 0 } }),
    rows: [["未送信のストック", "質問 3 件"]],
  },
  {
    label: "動いているスレッドが 2 件",
    summary: remaining({ runningThreads: [thread("負荷の確認"), thread("命名の相談")] }),
    rows: [["動いているスレッド", "2 件 (負荷の確認 ほか 1 件)。閉じると止めます"]],
  },
])("残りのモーダルの行は、$label とき $rows になる", ({ summary, rows }) => {
  expect(remainingRows(summary)).toEqual(rows);
});

it.each([
  {
    label: "未 push のコミット",
    summary: remaining({ unpushed: { ok: false, error: "fatal: bad object HEAD" } }),
    row: ["未 push のコミット", "確かめられませんでした (fatal: bad object HEAD)"],
  },
])(
  "（US-076）$label を確かめられなかったとき、モーダルにその項目と理由が出る",
  ({ summary, row }) => {
    expect(remainingRows(summary)).toEqual([row]);
  },
);

it.each<{ label: string; init: KeyboardEventInit; pressed: string[] }>([
  { label: "Y (Shift+y)", init: { key: "Y", shiftKey: true }, pressed: ["cancel"] },
  { label: "Ctrl+y", init: { key: "y", ctrlKey: true }, pressed: ["cancel"] },
  { label: "Alt+y", init: { key: "y", altKey: true }, pressed: ["cancel"] },
  { label: "IME の変換中の y", init: { key: "y", isComposing: true }, pressed: ["cancel"] },
  { label: "Shift だけ", init: { key: "Shift", shiftKey: true }, pressed: [] },
])("閉じる前の確認のモーダルで $label を押すと $pressed になる", ({ init, pressed }) => {
  const calls: string[] = [];
  const modal = createCloseConfirmModal({
    title: "在庫の相談",
    summary: remaining({ stock: { questions: 1, instructions: 0 } }),
    confirm: () => calls.push("confirm"),
    cancel: () => calls.push("cancel"),
  });
  const event = new KeyboardEvent("keydown", { ...init, cancelable: true });
  const preventDefault = vi.spyOn(event, "preventDefault");

  modal.receiveKey(event);

  expect({ calls, prevented: preventDefault.mock.calls.length }).toEqual({
    calls: pressed,
    prevented: 1,
  });
});
