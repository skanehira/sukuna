import { useSyncExternalStore } from "react";
import { formatStageElapsed } from "../../../shared/activity/stage";
import { formatElapsed } from "../../../shared/inbox/elapsed";
import type { CardSign, ColumnName, InboxCard, InboxResponse } from "../../../shared/inbox/schema";
import { MarkdownInline } from "../../items/MarkdownBlock";
import { WorkingMark, type MotionPreference, type Schedule } from "../working-line";
import type { BoardColumnView, BoardItem } from "./Board";

export const columnLabels: Record<ColumnName, string> = {
  draft: "下書き",
  urgent: "要対応",
  reply: "応答",
  prepare: "精査・設計",
  waiting: "実装待ち",
  implementing: "実装中",
  done: "完了",
};
export const signMarks: Record<Exclude<CardSign, "working">, string> = {
  decision: "?",
  instruction: "›",
  waiting: "○",
  done: "✓",
  withdrawn: "✕",
  draft: "~",
};
export const signWords: Record<CardSign, string> = {
  decision: "判断待ち",
  instruction: "指示待ち",
  working: "作業中",
  waiting: "待ち",
  done: "完了",
  withdrawn: "取り下げ",
  draft: "下書き",
};
const signTones: Record<CardSign, { sign: string; well: string; text: string }> = {
  decision: {
    sign: "text-wait",
    well: "bg-[color-mix(in_srgb,var(--color-wait)_9%,white)]",
    text: "font-medium",
  },
  instruction: {
    sign: "text-accent",
    well: "bg-[color-mix(in_srgb,var(--color-accent)_8%,white)]",
    text: "font-medium",
  },
  working: {
    sign: "text-doing",
    well: "bg-[color-mix(in_srgb,var(--color-doing)_9%,white)]",
    text: "",
  },
  waiting: { sign: "text-muted", well: "", text: "text-muted" },
  done: { sign: "text-done", well: "", text: "text-done" },
  withdrawn: { sign: "text-muted", well: "", text: "text-muted" },
  draft: { sign: "text-muted", well: "", text: "text-muted" },
};
const percent = (value: number) => `${value.toFixed(2)}%`;
const footTones: Record<ImplementingWell["footTone"], string> = {
  tool: "font-mono text-[11.5px]",
  muted: "",
  wait: "text-wait",
};
const clipStyle = { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } as const;
const clock = (now: number) => ({ now: () => now });

export type CardEnvironment = {
  now: number;
  showProject: boolean;
  colorOf(projectId: string): string;
  motion: MotionPreference;
  schedule: Schedule;
};

const stageText = (activity: NonNullable<InboxCard["activity"]>, now: number) =>
  `${activity.stageLabel} ${formatStageElapsed(activity.stageStartedAt, clock(now))}`;

export function threadAnswersPrefix(card: InboxCard): string {
  return card.threadAnswers > 0 ? `スレッドの回答 ${card.threadAnswers} 件 · ` : "";
}

export type ImplementingWell = {
  sentence: string;
  progress: string | null;
  foot: string;
  footTone: "tool" | "muted" | "wait";
};

export function implementingWell(card: InboxCard, now: number): ImplementingWell {
  const busy = card.reason === "working" || card.reason === "background_waiting";
  const stage = busy && card.activity ? stageText(card.activity, now) : null;
  const startedAt = card.tree?.startedAt ?? null;
  return {
    sentence: busy ? (card.tree?.task ?? stage ?? card.status) : card.status,
    progress:
      card.progress === null
        ? null
        : startedAt === null
          ? percent(card.progress)
          : `${percent(card.progress)} · ${formatStageElapsed(startedAt, clock(now))}`,
    foot:
      card.reason === "working"
        ? (card.activity?.lastAction ?? "")
        : card.reason === "background_waiting"
          ? card.status
          : "",
    footTone: card.reason === "working" ? "tool" : card.waitingAlive === false ? "wait" : "muted",
  };
}

export function cardStatus(card: InboxCard, column: ColumnName, now: number): string {
  const activity = card.reason === "working" ? card.activity : null;
  let status = card.status;
  if (column === "done")
    status = `${card.sign === "withdrawn" ? "取り下げ" : "完了"} ${formatElapsed(card.closedAt ?? 0, clock(now))}`;
  else if (column === "draft")
    status = `下書き · ${formatElapsed(card.lastActivityAt, clock(now))}`;
  else if (column === "implementing") status = implementingWell(card, now).sentence;
  else if (activity) status = `${stageText(activity, now)} · ${activity.lastAction}`;
  return threadAnswersPrefix(card) + status;
}

function cardFoot(card: InboxCard, column: ColumnName, now: number): string {
  if (column === "urgent")
    return [signWords[card.sign], card.stage, formatElapsed(card.lastActivityAt, clock(now))]
      .filter(Boolean)
      .join(" ");
  if (column === "waiting" && card.children)
    return `子 ${card.children.closed}/${card.children.total} 完了`;
  if (column === "implementing") return implementingWell(card, now).foot;
  if (column === "done" && card.keptWorktree)
    return `worktree を残しました: ${card.keptWorktree.path}`;
  return "";
}

export function cardUrl(card: InboxCard, column: ColumnName): string {
  const id = encodeURIComponent(card.id);
  if (card.kind === "conversation")
    return `/conversations/${id}${card.sign === "working" ? "?tail=1" : ""}`;
  if (card.sign === "draft") return `/issues/${id}/edit`;
  return `/issues/${id}${card.sign === "working" && column !== "urgent" ? "?tail=1" : ""}`;
}

function SignMark({
  sign,
  motion,
  schedule,
}: { sign: CardSign } & Pick<CardEnvironment, "motion" | "schedule">) {
  const still = useSyncExternalStore(motion.subscribe, motion.snapshot);
  return sign === "working" ? <WorkingMark still={still} schedule={schedule} /> : signMarks[sign];
}

function CardContent({
  card,
  column,
  env,
}: {
  card: InboxCard;
  column: ColumnName;
  env: CardEnvironment;
}) {
  const tone = signTones[card.sign];
  const status = cardStatus(card, column, env.now);
  const foot = cardFoot(card, column, env.now);
  const well = column === "implementing" ? implementingWell(card, env.now) : null;
  const bar =
    column === "implementing" && card.progress !== null
      ? card.progress
      : column === "waiting" && card.children
        ? (card.children.closed / card.children.total) * 100
        : null;
  const priority =
    card.priority === "high" ? (
      <span className="font-bold text-wait">優先度 高</span>
    ) : card.priority === "low" ? (
      <span>優先度 低</span>
    ) : null;
  return (
    <>
      <div
        className={`text-[14px] leading-[21px] [overflow-wrap:anywhere] ${card.unread ? "font-bold" : "font-medium"}`}
      >
        {card.unread ? (
          <span aria-label="未読" className="mr-1.5 align-[2px] text-[9px] text-accent">
            ●
          </span>
        ) : null}
        <MarkdownInline source={card.title} />
      </div>
      {priority || env.showProject ? (
        <div className="mt-[3px] flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] leading-[18px] text-muted">
          {priority}
          {env.showProject ? (
            <span className="text-ink">
              <span
                aria-hidden="true"
                className="mr-[5px] inline-block h-[7px] w-[7px] rounded-[2px] align-[-1px]"
                style={{ background: env.colorOf(card.project.id) }}
              />
              {card.project.name}
            </span>
          ) : null}
        </div>
      ) : null}
      <div className={`-mx-1 mt-2 rounded px-1.5 pt-1 pb-[5px] ${tone.well}`}>
        <div className={`flex min-w-0 items-baseline gap-[7px] ${tone.text}`}>
          <span
            role="img"
            aria-label={signWords[card.sign]}
            className={`w-[1em] flex-none text-center font-mono font-bold ${tone.sign}`}
          >
            <SignMark sign={card.sign} motion={env.motion} schedule={env.schedule} />
          </span>
          <span className="min-w-0" style={clipStyle} title={status}>
            {status}
          </span>
        </div>
        {well?.progress ? (
          <div
            className="mt-0.5 ml-[calc(1em+7px)] text-[12px] leading-[18px] text-muted"
            style={clipStyle}
            title={well.progress}
          >
            {well.progress}
          </div>
        ) : null}
        {bar === null ? null : (
          <div
            role="progressbar"
            aria-label="進捗"
            aria-valuenow={bar}
            aria-valuemin={0}
            aria-valuemax={100}
            className="mt-[5px] mb-px ml-[calc(1em+7px)] h-[3px] overflow-hidden rounded-sm bg-[color-mix(in_srgb,currentColor_18%,white)]"
          >
            <span
              className={`block h-full ${column === "implementing" ? "bg-doing" : "bg-muted"}`}
              style={{ width: `${bar}%` }}
            />
          </div>
        )}
      </div>
      {foot || column === "urgent" ? (
        <div className="mt-1.5 flex items-baseline gap-2.5 text-[12px] leading-[18px] text-muted">
          <span
            className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${well ? footTones[well.footTone] : ""}`}
          >
            {column === "urgent" ? (
              <>
                <span className={tone.sign}>{signWords[card.sign]}</span> {card.stage}
              </>
            ) : (
              foot
            )}
          </span>
          {column === "urgent" ? (
            <span className="flex-none whitespace-nowrap">
              {formatElapsed(card.lastActivityAt, clock(env.now))}
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export function cardItem(card: InboxCard, column: ColumnName, env: CardEnvironment): BoardItem {
  const status = cardStatus(card, column, env.now);
  const foot = cardFoot(card, column, env.now);
  const progress = column === "implementing" ? implementingWell(card, env.now).progress : null;
  return {
    line: {
      kind: "row",
      id: card.key,
      text: `${card.title}  ${status}`,
      target: { url: cardUrl(card, column) },
    },
    copy: [card.title, status, progress, foot].filter(Boolean).join("\n"),
    dashed: card.sign === "withdrawn" || card.sign === "draft",
    content: <CardContent card={card} column={column} env={env} />,
  };
}

export function actionItem(id: string, text: string, action: string): BoardItem {
  return {
    line: { kind: "row", id, text, action },
    copy: text,
    dashed: true,
    content: <div className="text-muted">{text}</div>,
  };
}

export function boardColumns(
  data: InboxResponse,
  env: CardEnvironment,
  extras: { start?: BoardItem } = {},
): BoardColumnView[] {
  return data.columns.map(({ name, total, cards }) => {
    const items = cards.map((card) => cardItem(card, name, env));
    if (name === "done" && total > cards.length)
      items.push(
        actionItem("expand:done", `ほか ${total - cards.length} 件を表示する`, "board.expand"),
      );
    if (name === "reply" && extras.start) items.push(extras.start);
    return {
      name,
      label: columnLabels[name],
      count: total,
      hot: name === "urgent" && total > 0,
      empty: name === "reply" && extras.start ? null : `${columnLabels[name]}はありません`,
      items,
    };
  });
}
