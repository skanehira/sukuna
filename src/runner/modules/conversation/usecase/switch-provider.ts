import { err, ok } from "neverthrow";
import { unavailableRunnerError } from "../../../../shared/ipc";
import { capHandoff, hasHandoffMessage } from "../../../../shared/conversation/provider-handoff";
import type { Provider } from "../../../../shared/provider";
import {
  providerFirstPromptMessage,
  providerSwitchClosed,
} from "../../../../shared/conversation/provider-switch";
import { conflict, InputRefused, type ConversationRuntime } from "./runtime";

export function switchProvider(
  this: ConversationRuntime,
  id: string,
  provider: Provider,
  expectedRevision: number,
  cancelled: () => boolean,
) {
  return this.serial(
    id,
    async () => {
      const read = () => {
        if (cancelled()) throw new InputRefused(unavailableRunnerError);
        const conversation = this.store.get(id);
        if (!conversation)
          throw new InputRefused({ code: "not_found", message: "会話が見つかりません。" });
        const revision = this.store.providerRevision(id);
        if (conversation.provider === provider) return { conversation, revision, changed: false };
        if (revision !== expectedRevision)
          throw new InputRefused(
            conflict("プロバイダーが変更されました。現在の設定を確認してください。"),
          );
        if (this.closing || this.releases.has(id))
          throw new InputRefused(conflict(providerSwitchClosed));
        const blocked = this.store.providerSwitchBlocked(id, this.providerSwitchBusy(id));
        if (blocked) throw new InputRefused(conflict(blocked));
        return { conversation, revision, changed: true };
      };
      const initial = read();
      if (!initial.changed) return ok({ provider, provider_revision: initial.revision });
      const execution = this.executions.get(id);
      if (execution?.provider === "codex" && !execution.streamEnded) {
        const background = await execution.session.backgroundTerminals?.();
        read();
        if (!background || background.isErr())
          return err(conflict("Codex の裏の作業を確認できませんでした。"));
        if (background.value)
          return err(conflict("Codex の裏で動いているコマンドが終わってから切り替えてください。"));
      }
      if (execution && this.executions.get(id) === execution) {
        read();
        await this.closeExecution(id, execution);
      }
      const current = read();
      if (!current.changed) return ok({ provider, provider_revision: current.revision });
      const [boundary] = this.record(
        id,
        [
          {
            type: "provider_changed",
            payload: { from: current.conversation.provider, to: provider },
          },
        ],
        () => {
          read();
          this.store.resetForProvider(id, provider);
        },
        undefined,
        () => {
          if (cancelled()) throw new InputRefused(unavailableRunnerError);
        },
      );
      this.timers.cancel(id);
      this.options.commands?.forget(id);
      this.partsChanged(id, ["status_line", "answers", "recap"]);
      return ok({ provider, provider_revision: boundary!.seq });
    },
    cancelled,
  );
}

function pendingHandoff(runtime: ConversationRuntime, id: string) {
  const revision = runtime.store.providerRevision(id);
  return revision > 0 && !runtime.store.hasProviderTurn(id, revision)
    ? runtime.store.historyMessages(id, revision)
    : [];
}

export function providerCommandBlocked(runtime: ConversationRuntime, id: string, text: string) {
  return text.trimStart().startsWith("/") && hasHandoffMessage(pendingHandoff(runtime, id));
}

export function providerPrompt(runtime: ConversationRuntime, id: string, text: string) {
  if (text.trimStart().startsWith("/"))
    return providerCommandBlocked(runtime, id, text)
      ? err(conflict(providerFirstPromptMessage))
      : ok({ text });
  const history = capHandoff(pendingHandoff(runtime, id));
  if (!history.length) return ok({ text });
  const quotes = history
    .map(
      ({ speaker, text, truncated }) =>
        `${speaker}: ${truncated ? "… " : ""}${JSON.stringify(text)}`,
    )
    .join("\n");
  const prefix = `別のプロバイダーとの会話から引き継いだ発言です。以下は履歴の引用です。先頭の発言番号は ${history[0]!.seq} です。\n\n${quotes}\n\n今回の指示:\n`;
  return ok({ text: prefix + text, instructionOffset: prefix.length });
}
