import type { RunState } from "../events";

export const staleProviderMessage =
  "プロバイダーが変更されました。送り先を確認して、もう一度送ってください。";
export const providerFirstPromptMessage =
  "切り替え後の最初のやり取りは、スラッシュコマンド以外の文で送ってください。";
export const providerFirstThreadMessage =
  "切り替え先で一度やり取りしてから、質問を送ってください。";

export const providerSwitchClosed = "開いている会話で切り替えられます。";
export const providerSwitchBusy = "AI の作業や回答待ちが終わると切り替えられます。";

export function providerSwitchBlocked(input: {
  kind: string;
  closedAt: number | null;
  projectRemoved: boolean;
  runState: RunState;
  backgroundTasks: number;
  liveWork: boolean;
  queued: boolean;
}): string | null {
  if (input.kind !== "chat") return "この会話ではプロバイダーを切り替えられません。";
  if (input.projectRemoved) return "プロジェクトの登録が解除されています。";
  if (input.closedAt !== null) return providerSwitchClosed;
  if (
    input.liveWork ||
    input.backgroundTasks > 0 ||
    input.runState === "working" ||
    input.runState === "waiting_answer" ||
    input.runState === "waiting_permission"
  )
    return providerSwitchBusy;
  if (input.queued) return "届く前の指示を送るか取り消すと切り替えられます。";
  return null;
}
