import type { CommandInfo } from "../../buffer/commands";
import type { ActionInfo, KeymapEntry } from "../../buffer/keymap/registry";

type ScopedAction = ActionInfo & { views: string[] };

export function conversationAction(
  name: string,
  label: string,
  group: ActionInfo["group"] = "会話",
): ScopedAction {
  return { name, label, group, where: "会話", views: ["conversation"] };
}

export function numberedConversationAction(name: string): ActionInfo | undefined {
  const diff = /^conversation\.diff\.([1-9]\d*)$/.exec(name);
  if (diff && Number.isSafeInteger(Number(diff[1])))
    return conversationAction(name, `記録 ${diff[1]} の差分を開く`);
  const answer = /^conversation\.answer\.(0|[1-9]\d*)$/.exec(name);
  const choice = /^conversation\.choice\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(name);
  if (!answer && !choice) return;
  const index = Number(answer?.[1] ?? choice?.[1]) + 1;
  const option = Number(choice?.[2] ?? 0) + 1;
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(option)) return;
  const label = choice ? `質問 ${index} の選択肢 ${option} を選ぶ` : `質問 ${index} に文章で答える`;
  return {
    ...conversationAction(name, label),
    where: "会話・スレッド",
    views: ["conversation", "stock-thread"],
  };
}

export function withNumberedActions(
  actions: ActionInfo[],
  entries: readonly KeymapEntry[],
): ActionInfo[] {
  const descriptions = new Map(actions.map((action) => [action.name, action]));
  for (const { to } of entries) {
    if (!to || !("action" in to)) continue;
    const info = numberedConversationAction(to.action);
    if (info) descriptions.set(info.name, info);
  }
  return [...descriptions.values()];
}

export const conversationActions = {
  allow: conversationAction("conversation.permission.allow", "許可する"),
  deny: conversationAction("conversation.permission.deny", "拒否する"),
  settings: conversationAction("conversation.settings", "会話の設定"),
  stop: conversationAction("agent.stop", "AI を止める"),
  resume: conversationAction("conversation.resume", "再開する"),
  sendQueue: conversationAction("conversation.queue.send", "届く前の指示を送る"),
  deleteItem: conversationAction("item.delete", "預けた指示を取り消す", "質問と指示"),
  editItem: conversationAction("item.edit", "預けた指示を直す", "質問と指示"),
  undoItem: conversationAction("item.undo", "預けた指示を戻す・送った発言を取り消す", "質問と指示"),
  sendAnswers: conversationAction("conversation.answers.send", "回答をまとめて送る"),
  confirmAnswers: conversationAction("conversation.answers.confirm", "回答を送る"),
  answered: conversationAction("conversation.answered", "送った回答"),
  expandDiff: conversationAction("diff.expand", "差分を開く"),
  collapseDiff: conversationAction("diff.collapse", "差分を畳む"),
};

export const timelineStopAction: ScopedAction = {
  ...conversationActions.stop,
  where: "会話・タイムライン・タスクの詳細",
  views: ["conversation", "timeline", "timeline-task"],
};

const itemLabels: Record<string, string> = {
  [conversationActions.deleteItem.name]: "選んだ項目を消す",
  [conversationActions.editItem.name]: "選んだ項目を直す",
  [conversationActions.undoItem.name]: "消した項目を戻す",
};

export const stockQuoteViews = [
  "conversation",
  "file",
  "markdown-file",
  "issue-design",
  "issue-diff",
];
export const stockUndoViews = ["stock-list", ...stockQuoteViews];

const sharedItems = [
  { names: ["item.delete", "item.edit"], where: "ボード", views: ["inbox", "project"] },
  {
    names: ["item.delete"],
    where: "ツリー・通知・worktree",
    views: ["tree", "notifications", "worktree"],
  },
  {
    names: ["item.delete", "item.edit", "item.undo"],
    where: "ストック・ファイル・設計・差分",
    views: stockUndoViews,
  },
  {
    names: ["diff.expand", "diff.collapse"],
    where: "設計・差分",
    views: ["issue-design", "issue-diff"],
  },
  { names: ["agent.stop"], where: "issue", views: ["issue", "issue-design", "issue-diff"] },
];

export function conversationActionHelp(
  additionalItems: ScopedAction[],
  timeline = false,
  threads = false,
): ActionInfo[] {
  return Object.values(conversationActions).map((action) => {
    const main = timeline && action === conversationActions.stop ? timelineStopAction : action;
    const places = [
      main,
      ...(threads ? [{ where: "スレッド", views: ["stock-thread"] }] : []),
      ...sharedItems.filter((item) => item.names.includes(action.name)),
      ...additionalItems.filter((item) => item.name === action.name),
    ];
    return {
      ...action,
      label: additionalItems.length ? (itemLabels[action.name] ?? action.label) : action.label,
      where: places.map((place) => place.where).join("・"),
      views: [...new Set(places.flatMap((place) => place.views))],
    };
  });
}

export const conversationCommands = {
  stop: { name: "stop", label: "AI を止める", where: "会話" },
  images: { name: "images", label: "画像を外す", where: "会話" },
} satisfies Record<string, CommandInfo>;
