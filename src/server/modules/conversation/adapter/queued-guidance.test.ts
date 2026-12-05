import { afterEach, expect, it } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import type { QueueDeliveryContext } from "../../../../shared/conversation/api";
import { createConversationDependencies } from "./dependencies";
import { cancelQueue, editQueue } from "../usecase/edit-queue";

const guidance =
  "merge の前に report_ready_for_merge を呼び直し、返ってきた文に従ってください。報告を断られたら merge せず、report_needs_human で報告してください。";
const developer = "祝日の色を直す";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

type QueueRow = {
  id: string;
  text: string;
  images?: string[];
  stockItemId?: string;
  deliveryContext?: QueueDeliveryContext;
};

function queueOf(rows: QueueRow[]) {
  const home = createTempHome();
  const database = openMigratedDatabase(home);
  cleanups.push(() => {
    database.close();
    removeTempHome(home);
  });
  database.sqlite
    .prepare(
      "INSERT INTO projects (id, name, path, default_branch) VALUES ('p', '会計', ?, 'main')",
    )
    .run(home);
  database.sqlite
    .prepare(
      "INSERT INTO conversations (id, project_id, kind, cwd, run_state) VALUES ('c', 'p', 'impl', ?, 'working')",
    )
    .run(home);
  for (const [index, row] of rows.entries())
    database.sqlite
      .prepare(
        "INSERT INTO queued_instructions (id, conversation_id, text, images, position, created_at, stock_item_id, delivery_context) VALUES (?, 'c', ?, ?, ?, 1, ?, ?)",
      )
      .run(
        row.id,
        row.text,
        JSON.stringify(row.images ?? []),
        index + 1,
        row.stockItemId ?? null,
        row.deliveryContext ? JSON.stringify(row.deliveryContext) : null,
      );
  return createConversationDependencies({
    sqlite: database.sqlite,
    home,
    runner: { call: () => Promise.reject(new Error("ランナーは呼ばない")) },
    id: () => "id",
    now: () => 2_000,
    changed: () => {},
    reopened: () => {},
  });
}

function guidedQueue() {
  return queueOf([
    {
      id: "q",
      text: `${developer}\n\n${guidance}`,
      images: ["image-1"],
      deliveryContext: {
        original: { text: developer, images: ["image-1"] },
        originalRanges: [{ from: 0, to: developer.length }],
      } satisfies QueueDeliveryContext,
    },
  ]);
}

function stockGuidedQueue() {
  return queueOf([
    { id: "s1", text: "> 休日の色\n\n祝日の色を直す", stockItemId: "stock-1" },
    { id: "s2", text: "> 休日の色\n\n週末の色を直す", stockItemId: "stock-2" },
    {
      id: "g",
      text: guidance,
      deliveryContext: {
        originalRanges: [],
        guidanceFor: ["s1", "s2"],
      } satisfies QueueDeliveryContext,
    },
  ]);
}

const queuedIds = (deps: ReturnType<typeof queueOf>) =>
  deps.repository.queue("c").map(({ id }) => id);

it("報告し直す案内を付けて預けた指示の開発者の本文を直すと、案内を保ったまま開発者の本文だけが替わる", () => {
  const deps = guidedQueue();
  const edited = "祝日と週末の色を直す";

  const result = editQueue("c", "q", { text: `${edited}\n\n${guidance}`, images: [] }, deps);

  expect(result._unsafeUnwrap().queueItem).toEqual({
    id: "q",
    text: `${edited}\n\n${guidance}`,
    images: [],
    position: 1,
    stockItemId: null,
    clientId: null,
    createdAt: 1,
    deliveryContext: {
      original: { text: edited, images: [] },
      originalRanges: [{ from: 0, to: edited.length }],
    },
  });
});

it("報告し直す案内を付けて預けた指示の案内を書き換えると、直さずに断る", () => {
  const deps = guidedQueue();

  const result = editQueue("c", "q", { text: `${developer}\n\n案内を消した`, images: [] }, deps);

  expect(result._unsafeUnwrapErr()).toEqual({
    code: "conflict",
    message: "差し戻しの前置きとストックの引用を残し、本文を編集してください。",
  });
  expect(deps.repository.queue("c")[0]?.text).toBe(`${developer}\n\n${guidance}`);
});

it("報告し直す案内を付けて預けた指示を取り消すと、書きかけには開発者の本文と画像だけが戻る", () => {
  const deps = guidedQueue();

  cancelQueue("c", "q", deps)._unsafeUnwrap();

  expect(queuedIds(deps)).toEqual([]);
  expect(deps.repository.draft("c")).toEqual({
    text: developer,
    images: ["image-1"],
    updatedAt: 2_000,
    updatedBy: "",
  });
});

it("ストックの後ろに預けた案内だけの指示は、直そうとすると断り、取り消しても書きかけに何も戻さない", () => {
  const deps = stockGuidedQueue();

  const edited = editQueue("c", "g", { text: "案内を書き換えた", images: [] }, deps);
  cancelQueue("c", "g", deps)._unsafeUnwrap();

  expect(edited._unsafeUnwrapErr()).toEqual({
    code: "conflict",
    message: "差し戻しの前置きとストックの引用を残し、本文を編集してください。",
  });
  expect(queuedIds(deps)).toEqual(["s1", "s2"]);
  expect(deps.repository.draft("c")).toBeNull();
});

it("案内付きで預けたストックの指示をすべて取り消すと、案内だけの指示も列から消える", () => {
  const deps = stockGuidedQueue();

  cancelQueue("c", "s1", deps)._unsafeUnwrap();
  cancelQueue("c", "s2", deps)._unsafeUnwrap();

  expect(queuedIds(deps)).toEqual([]);
});

it("案内付きで預けたストックの指示を一部だけ取り消すと、案内だけの指示は残りのストックの後ろに残る", () => {
  const deps = stockGuidedQueue();

  cancelQueue("c", "s1", deps)._unsafeUnwrap();

  expect(queuedIds(deps)).toEqual(["s2", "g"]);
});
