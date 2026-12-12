import type { ActionInfo } from "../../buffer/keymap/registry";
import { conversationActions } from "../conversation/keymap";

export function recapAction(
  name: string,
  label: string,
  views: string[],
  where = "会話",
): ActionInfo & { views: string[] } {
  return { name, label, group: "状況を思い出す", where, views };
}

export const recapActions = {
  jump: recapAction("recap.jump", "本文へ移る", ["recent"], "直近"),
  draft: recapAction("recap.draft", "入力の続きを書く", ["recent"], "直近"),
  stock: recapAction("recap.stock", "ストック", ["recent"], "直近"),
  threads: recapAction("recap.threads", "スレッド", ["recent"], "直近"),
  recent: recapAction("recap.recent", "直近", ["conversation", "recent"]),
};

export const recapItemActions = {
  delete: recapAction(conversationActions.deleteItem.name, "消す", ["recent"], "直近"),
};
