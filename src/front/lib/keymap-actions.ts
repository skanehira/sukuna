import type { ActionInfo, KeymapEntry } from "../buffer/keymap/registry";
import { numberedConversationAction } from "./conversation/keymap";

const projectActions = new Map([
  ["settings.project-flow.toggle", "プロジェクトの自動フローを切り替える"],
  ["settings.project.remove", "プロジェクトの登録を解除する"],
  ["settings.project.github-import", "GitHub の issue を下書きとして取り込む"],
]);

export function describeDynamicAction(name: string): ActionInfo | undefined {
  const project = /^([^:]+):([a-zA-Z0-9_-]+)$/.exec(name);
  if (!project) return numberedConversationAction(name);
  const label = projectActions.get(project[1]);
  if (!label) return;
  return {
    name,
    label: `${label}（${project[2]}）`,
    where: "設定",
    views: ["settings"],
    group: "そのほか",
  };
}

export function withSavedActions(
  actions: ActionInfo[],
  entries: readonly KeymapEntry[],
): ActionInfo[] {
  const descriptions = new Map(actions.map((action) => [action.name, action]));
  for (const { to } of entries) {
    if (!to || !("action" in to)) continue;
    const info = describeDynamicAction(to.action);
    if (info) descriptions.set(info.name, info);
  }
  return [...descriptions.values()];
}
