import { closedMessage } from "./closing-worktree";
import { fc } from "@fast-check/vitest";
import { expect, it } from "vite-plus/test";
import type { RunState } from "../../../shared/events";
import type { ClosedWorktree, ClosingSummary } from "../../../shared/lifecycle";
import {
  stepCloseFlow,
  type CloseFlowEffect,
  type CloseFlowEvent,
  type CloseFlowState,
  type CloseTarget,
} from "./close-flow";

type Kind = "待機" | "確かめ中" | "確認中" | "閉じ中";
type EventName =
  | "開く"
  | "開き直す"
  | "閉じる"
  | "要求を送る"
  | "応答が届く"
  | "失敗が届く"
  | "外から更新が届く"
  | "ほかの画面へ移る"
  | "履歴で戻る"
  | "時間が過ぎる"
  | "大きさが変わる"
  | "画面が隠れる"
  | "削除される";
type Model = {
  kind: Kind;
  target: CloseTarget | null;
  summary: ClosingSummary | null;
  request: number | null;
  next: number;
};
type Params = {
  target: CloseTarget;
  summary: ClosingSummary;
  modalAvailable: boolean;
  worktree: ClosedWorktree | null;
  status: number | null;
  message: string;
};
type Expected = { model: Model; effects: CloseFlowEffect<CloseTarget>[] };
type Real = { state: CloseFlowState<CloseTarget> };

const kinds: readonly Kind[] = ["待機", "確かめ中", "確認中", "閉じ中"];
const eventNames: readonly EventName[] = [
  "開く",
  "開き直す",
  "閉じる",
  "要求を送る",
  "応答が届く",
  "失敗が届く",
  "外から更新が届く",
  "ほかの画面へ移る",
  "履歴で戻る",
  "時間が過ぎる",
  "大きさが変わる",
  "画面が隠れる",
  "削除される",
];
const unreachable = new Set(["待機|開き直す"]);

const checking = "残っているものを確かめています (Esc でやめる)";
const closing = "会話を閉じています";
const conflict =
  "会話の状態が変わったので、閉じませんでした。もう一度閉じる操作をすると、残りを確かめ直します";
const missing = "会話が見つかりません。ほかのタブで削除されたかもしれません";

const working = (state: RunState) =>
  state === "working" || state === "waiting_answer" || state === "waiting_permission";
function remains({ runState, remaining }: ClosingSummary) {
  const { uncommitted, unpushed, stock, runningThreads } = remaining;
  return (
    working(runState) ||
    (uncommitted !== undefined &&
      (!uncommitted.ok || uncommitted.items.length + uncommitted.more > 0)) ||
    (unpushed !== undefined && (!unpushed.ok || unpushed.count > 0)) ||
    stock.questions + stock.instructions > 0 ||
    runningThreads.length > 0
  );
}
function closedNotice(title: string, worktree: ClosedWorktree | null) {
  switch (worktree?.result) {
    case "removed":
      return `会話: ${title} を閉じ、worktree ${worktree.name} を消しました。Space b の一覧から開き直せます`;
    case "blocked":
      return `会話: ${title} を閉じました。worktree ${worktree.name} は残しました: ${worktree.message}`;
    case "unknown":
      return `会話: ${title} を閉じました。worktree ${worktree.name} を消せるか確かめられなかったので残しました`;
    default:
      return `会話: ${title} を閉じました。Space b の一覧から開き直せます`;
  }
}

const unchanged = (model: Model): Expected => ({ model, effects: [] });
const toIdle = (model: Model, effects: CloseFlowEffect<CloseTarget>[]): Expected => ({
  model: { kind: "待機", target: null, summary: null, request: null, next: model.next },
  effects,
});
function startCheck(model: Model, target: CloseTarget): Expected {
  return {
    model: { kind: "確かめ中", target, summary: null, request: model.next, next: model.next + 1 },
    effects: [
      { kind: "check", id: target.id, request: model.next },
      { kind: "holdKeys" },
      { kind: "notify", message: checking, level: "info" },
    ],
  };
}
function sendClose(
  model: Model,
  stopIfWorking: boolean,
  before: CloseFlowEffect<CloseTarget>[],
  after: CloseFlowEffect<CloseTarget>[],
): Expected {
  const target = model.target!;
  return {
    model: { kind: "閉じ中", target, summary: null, request: model.next, next: model.next + 1 },
    effects: [
      ...before,
      { kind: "close", id: target.id, stopIfWorking, request: model.next },
      { kind: "notify", message: closing, level: "info" },
      ...after,
    ],
  };
}
const leaveScreen = (model: Model): Expected =>
  model.kind === "確かめ中"
    ? toIdle(model, [{ kind: "releaseKeys", deliver: false }, { kind: "clearMessage" }])
    : model.kind === "確認中"
      ? toIdle(model, [{ kind: "closeModal", restore: false }])
      : model.kind === "閉じ中"
        ? toIdle(model, [{ kind: "clearMessage" }])
        : unchanged(model);
const failure = (model: Model, status: number | null, message: string): Expected =>
  model.kind === "確かめ中"
    ? toIdle(model, [
        { kind: "releaseKeys", deliver: false },
        { kind: "notify", message: status === 404 ? missing : message, level: "error" },
      ])
    : model.kind === "閉じ中"
      ? toIdle(model, [
          {
            kind: "notify",
            message: status === 404 ? missing : status === 409 ? conflict : message,
            level: "error",
          },
        ])
      : unchanged(model);

const otherTarget = (model: Model, { target }: Params): CloseTarget =>
  target.id === model.target?.id ? { ...target, id: target.id + "-other" } : target;

const table: Record<EventName, (model: Model, params: Params) => Expected> = {
  開く: (model, params) =>
    model.kind === "待機" || model.kind === "閉じ中"
      ? startCheck(model, otherTarget(model, params))
      : unchanged(model),
  開き直す: (model) =>
    model.kind === "閉じ中"
      ? { model, effects: [{ kind: "notify", message: closing, level: "info" }] }
      : unchanged(model),
  閉じる: (model) =>
    model.kind === "確かめ中"
      ? toIdle(model, [{ kind: "releaseKeys", deliver: false }, { kind: "clearMessage" }])
      : model.kind === "確認中"
        ? toIdle(model, [{ kind: "closeModal", restore: true }])
        : unchanged(model),
  要求を送る: (model) =>
    model.kind === "確認中"
      ? sendClose(
          model,
          working(model.summary!.runState),
          [{ kind: "closeModal", restore: true }],
          [],
        )
      : unchanged(model),
  応答が届く: (model, { summary, modalAvailable, worktree }) => {
    if (model.kind === "確かめ中") {
      if (!remains(summary))
        return sendClose(model, false, [], [{ kind: "releaseKeys", deliver: true }]);
      if (!modalAvailable)
        return toIdle(model, [
          { kind: "releaseKeys", deliver: false },
          { kind: "notify", message: "残っているものがあるので、閉じませんでした", level: "info" },
        ]);
      return {
        model: { ...model, kind: "確認中", summary, request: null },
        effects: [
          { kind: "releaseKeys", deliver: false },
          { kind: "clearMessage" },
          { kind: "openModal", target: model.target!, summary },
        ],
      };
    }
    if (model.kind === "閉じ中")
      return toIdle(model, [
        {
          kind: "finish",
          target: model.target!,
          worktree,
        },
      ]);
    return unchanged(model);
  },
  失敗が届く: (model, { status, message }) => failure(model, status, message),
  外から更新が届く: unchanged,
  ほかの画面へ移る: leaveScreen,
  履歴で戻る: leaveScreen,
  時間が過ぎる: unchanged,
  大きさが変わる: unchanged,
  画面が隠れる: unchanged,
  削除される: (model, { message }) => failure(model, 404, message),
};

function eventFor(name: EventName, model: Model, params: Params): CloseFlowEvent<CloseTarget> {
  switch (name) {
    case "開く":
      return { type: "open", target: otherTarget(model, params) };
    case "開き直す":
      return { type: "open", target: { ...model.target!, title: params.target.title } };
    case "閉じる":
      return { type: "cancel" };
    case "要求を送る":
      return { type: "confirm" };
    case "応答が届く":
      return model.kind === "閉じ中" || (model.kind !== "確かめ中" && params.modalAvailable)
        ? { type: "closed", worktree: params.worktree }
        : { type: "checked", summary: params.summary, modalAvailable: params.modalAvailable };
    case "失敗が届く":
      return { type: "failed", status: params.status, message: params.message };
    case "削除される":
      return { type: "failed", status: 404, message: params.message };
    case "外から更新が届く":
      return { type: "external" };
    case "ほかの画面へ移る":
      return { type: "navigate" };
    case "履歴で戻る":
      return { type: "history" };
    case "時間が過ぎる":
      return { type: "tick" };
    case "大きさが変わる":
      return { type: "resize" };
    case "画面が隠れる":
      return { type: "hidden" };
  }
}

function realState(model: Model): CloseFlowState<CloseTarget> {
  switch (model.kind) {
    case "待機":
      return { kind: "idle", next: model.next };
    case "確かめ中":
      return { kind: "checking", target: model.target!, request: model.request!, next: model.next };
    case "確認中":
      return {
        kind: "confirming",
        target: model.target!,
        summary: model.summary!,
        next: model.next,
      };
    case "閉じ中":
      return { kind: "closing", target: model.target!, request: model.request!, next: model.next };
  }
}

const runStates = fc.constantFrom<RunState>(
  "idle",
  "working",
  "waiting_answer",
  "waiting_permission",
  "stopped",
  "failed",
);
const remainingKinds = ["ai", "uncommitted", "unpushed", "stock", "threads"] as const;
type RemainingKind = (typeof remainingKinds)[number];
const failedCheck = fc.record({ ok: fc.constant(false as const), error: fc.constant("打ち切り") });
const summaryOf = (kept: readonly RemainingKind[]): fc.Arbitrary<ClosingSummary> => {
  const has = (kind: RemainingKind) => kept.includes(kind);
  return fc.record({
    runState: has("ai")
      ? fc.constantFrom<RunState>("working", "waiting_answer", "waiting_permission")
      : fc.constantFrom<RunState>("idle", "stopped", "failed"),
    remaining: fc.record(
      {
        uncommitted: has("uncommitted")
          ? fc.oneof(
              fc.record({
                ok: fc.constant(true as const),
                items: fc.array(fc.constantFrom("src/a.ts", "src/b.ts"), {
                  minLength: 1,
                  maxLength: 2,
                }),
                more: fc.nat(1),
              }),
              failedCheck,
            )
          : fc.constant({ ok: true as const, items: [], more: 0 }),
        unpushed: has("unpushed")
          ? fc.oneof(
              fc.record({
                ok: fc.constant(true as const),
                count: fc.integer({ min: 1, max: 2 }),
                upstream: fc.boolean(),
              }),
              failedCheck,
            )
          : fc.record({
              ok: fc.constant(true as const),
              count: fc.constant(0),
              upstream: fc.boolean(),
            }),
        stock: has("stock")
          ? fc
              .record({ questions: fc.nat(1), instructions: fc.nat(1) })
              .filter(({ questions, instructions }) => questions + instructions > 0)
          : fc.constant({ questions: 0, instructions: 0 }),
        runningThreads: has("threads")
          ? fc.array(
              fc.record({
                id: fc.constant("t1"),
                title: fc.constant("スレッド"),
                runState: runStates,
              }),
              { minLength: 1, maxLength: 2 },
            )
          : fc.constant([]),
      },
      {
        requiredKeys: [
          "stock",
          "runningThreads",
          ...(has("uncommitted") ? (["uncommitted"] as const) : []),
          ...(has("unpushed") ? (["unpushed"] as const) : []),
        ],
      },
    ),
    git: fc.boolean(),
  });
};
const summaries: fc.Arbitrary<ClosingSummary> = fc
  .oneof(
    { arbitrary: fc.constant<RemainingKind[]>([]), weight: 1 },
    { arbitrary: fc.constantFrom(...remainingKinds).map((kind) => [kind]), weight: 3 },
    { arbitrary: fc.subarray([...remainingKinds]), weight: 1 },
  )
  .chain(summaryOf);
const targets = fc.record({
  id: fc.constantFrom("c1", "c2", "c3"),
  title: fc.constantFrom("在庫の相談", "(題名なし)"),
});
const worktrees: fc.Arbitrary<ClosedWorktree | null> = fc.option(
  fc.record({
    name: fc.constant("chat-1"),
    result: fc.constantFrom("removed", "shared", "blocked", "unknown"),
    message: fc.option(fc.constant("未コミットの変更があるため消していません")),
    keptBranch: fc.constant(null),
  }),
);
const params: fc.Arbitrary<Params> = fc.record({
  target: targets,
  summary: summaries,
  modalAvailable: fc.boolean(),
  worktree: worktrees,
  status: fc.constantFrom(409, 503, null),
  message: fc.constantFrom("ランナーにつながりません", "会話が見つかりません。"),
});

const checkedBranches = ["残り無し", "残りあり", "モーダルを開けない"] as const;
function visitedPair(model: Model, name: EventName, { summary, modalAvailable }: Params): string {
  const pair = `${model.kind}|${name}`;
  if (pair !== "確かめ中|応答が届く") return pair;
  if (!remains(summary)) return `${pair}|残り無し`;
  return `${pair}|${modalAvailable ? "残りあり" : "モーダルを開けない"}`;
}

class EventCommand implements fc.Command<Model, Real> {
  private readonly name: EventName;
  private readonly params: Params;
  private readonly visited: Set<string>;
  constructor(name: EventName, params: Params, visited: Set<string>) {
    this.name = name;
    this.params = params;
    this.visited = visited;
  }
  check(model: Readonly<Model>): boolean {
    return !unreachable.has(`${model.kind}|${this.name}`);
  }
  run(model: Model, real: Real): void {
    const event = eventFor(this.name, model, this.params);
    const expected = table[this.name](model, this.params);
    const actual = stepCloseFlow(real.state, event);
    expect(actual).toEqual({ state: realState(expected.model), effects: expected.effects });
    for (const effect of actual.effects) {
      if (effect.kind === "finish")
        expect(closedMessage(effect.target.title, effect.worktree)).toBe(
          closedNotice(model.target!.title, this.params.worktree),
        );
    }
    this.visited.add(visitedPair(model, this.name, this.params));
    Object.assign(model, expected.model);
    real.state = actual.state;
  }
  toString(): string {
    return `${this.name} ${JSON.stringify(this.params)}`;
  }
}

function startingModel(kind: Kind, setup: Params): Model {
  switch (kind) {
    case "待機":
      return { kind, target: null, summary: null, request: null, next: 1 };
    case "確認中":
      return { kind, target: setup.target, summary: setup.summary, request: null, next: 3 };
    default:
      return { kind, target: setup.target, summary: null, request: 2, next: 3 };
  }
}

it("閉じる前の確認の遷移は、状態機械の表のすべての組で表の結果を返す", () => {
  const visited = new Set<string>();
  const commands = eventNames.map((name) =>
    params.map((value) => new EventCommand(name, value, visited)),
  );
  fc.assert(
    fc.property(
      fc.constantFrom(...kinds),
      params,
      fc.commands(commands, { maxCommands: 20 }),
      (kind, setup, sequence) => {
        const model = startingModel(kind, setup);
        fc.modelRun(() => ({ model, real: { state: realState(model) } }), sequence);
      },
    ),
    { numRuns: 2000 },
  );
  const pairs = kinds.flatMap((kind) =>
    eventNames.flatMap((name) =>
      kind === "確かめ中" && name === "応答が届く"
        ? checkedBranches.map((branch) => `${kind}|${name}|${branch}`)
        : [`${kind}|${name}`],
    ),
  );
  expect(pairs.filter((pair) => !visited.has(pair) && !unreachable.has(pair))).toEqual([]);
});
