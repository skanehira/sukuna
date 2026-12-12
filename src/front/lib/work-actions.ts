import { consultationBodySeparator, consultationMarker } from "../../shared/progress/draft";
import type { ActionInfo } from "../buffer/keymap/registry";
import type { MessageResult } from "./conversation/types";

export const timelineActions = {
  task: {
    name: "timeline.task",
    label: "タスクの詳細を開く",
    group: "そのほか",
    where: "タイムライン",
    views: ["timeline"],
  },
  continue: {
    name: "timeline.continue",
    label: "続きを依頼する",
    group: "そのほか",
    where: "タイムライン",
    views: ["timeline"],
  },
  consult: {
    name: "timeline.consult",
    label: "このタスクについて相談する",
    group: "そのほか",
    where: "タスクの詳細",
    views: ["timeline-task"],
  },
  open: { name: "timeline.open", label: "タイムラインを開く", where: "共通", group: "そのほか" },
  next: {
    name: "timeline.next",
    label: "次のタスクの木を出す",
    where: "タイムライン",
    group: "そのほか",
    views: ["timeline"],
  },
  prev: {
    name: "timeline.prev",
    label: "前のタスクの木を出す",
    where: "タイムライン",
    group: "そのほか",
    views: ["timeline"],
  },
} satisfies Record<string, ActionInfo>;

export function consultationPrefix(id: string, title: string): string {
  return `${consultationMarker}${id}「${title}${consultationBodySeparator}`.replace(/\r\n?/g, "\n");
}

export async function continueWork(
  title: string,
  send: (text: string) => Promise<MessageResult>,
): Promise<void> {
  await send(`タイムラインのタスクツリー「${title}」の作業を続けてください。`);
}
