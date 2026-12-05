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
  recent: recapAction("recap.recent", "直近", ["conversation", "recent"]),
};

export const recapItemActions = {
  delete: recapAction(conversationActions.deleteItem.name, "消す", ["recent"], "直近"),
};
