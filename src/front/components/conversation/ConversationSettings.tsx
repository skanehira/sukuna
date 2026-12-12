import { useState, useSyncExternalStore } from "react";
import { providerNames, providerSchema, type Provider } from "../../../shared/provider";
import { providerHandoffLimit } from "../../../shared/conversation/provider-handoff";
import { providerFirstPromptMessage } from "../../../shared/conversation/provider-switch";
import type { ConversationStore } from "../../lib/conversation/conversation-store";
import type { BufferController, FeatureModal } from "../../buffer/controller";
import { eventKey } from "../../buffer/keymap/notation";

const heading = "会話の設定";

export function ConversationSettingsButton({
  store,
  controller,
  provider,
}: {
  store: ConversationStore;
  controller: BufferController;
  provider: Provider;
}) {
  return (
    <button
      type="button"
      aria-label="会話の設定"
      className="rounded border border-line px-2 py-1 hover:bg-ground"
      onMouseDown={(event) => event.stopPropagation()}
      onClick={() => openConversationSettings(store, controller)}
    >
      {providerNames[provider]} · 会話の設定
    </button>
  );
}

export function openConversationSettings(store: ConversationStore, controller: BufferController) {
  let dialog: HTMLElement | null = null;
  const close = () => controller.closeModal(modal);
  const modal: FeatureModal = {
    content: (
      <div
        className="absolute inset-0 z-20 flex items-start justify-center overflow-y-auto bg-ink/60 px-4 pt-[15vh]"
        onClick={(event) => {
          if (event.target === event.currentTarget) close();
        }}
      >
        <section
          role="dialog"
          aria-modal="true"
          aria-label={heading}
          tabIndex={-1}
          ref={(element) => {
            dialog = element;
            element?.focus();
          }}
          className="w-full max-w-[32rem] rounded-lg border border-line bg-surface shadow-lg outline-none"
        >
          <div className="flex items-center justify-between border-b border-line px-4 py-2">
            <h2 className="text-[15px] font-bold">{heading}</h2>
            <button type="button" className="px-2 py-1 text-sm text-accent" onClick={close}>
              閉じる
            </button>
          </div>
          <ConversationSettings store={store} />
        </section>
      </div>
    ),
    receiveKey(event) {
      if (eventKey(event) === "<Esc>") {
        event.preventDefault();
        close();
      } else if (event.key === "Tab") {
        const controls = [
          ...(dialog?.querySelectorAll<HTMLElement>("button:enabled, select:enabled") ?? []),
        ];
        if (!controls.length) return;
        const index = controls.indexOf(document.activeElement as HTMLElement);
        const step = event.shiftKey ? -1 : 1;
        const next = index < 0 ? (event.shiftKey ? controls.length - 1 : 0) : index + step;
        event.preventDefault();
        controls[(next + controls.length) % controls.length]!.focus();
      }
    },
  };
  controller.openModal(modal);
}

export function ConversationSettings({ store }: { store: ConversationStore }) {
  const { data } = useSyncExternalStore(store.subscribe, store.snapshot);
  const [choice, setChoice] = useState<{ provider: Provider; revision: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!data) return null;
  const { provider, providerSwitchBlocked } = data.conversation;
  const revision = data.conversation.providerRevision ?? 0;
  const selected = choice?.revision === revision ? choice.provider : provider;
  const different = selected !== provider;
  const save = async () => {
    if (!different || saving || providerSwitchBlocked) return;
    setSaving(true);
    setError(null);
    try {
      await store.switchProvider(selected, revision);
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : "プロバイダーを切り替えられませんでした。",
      );
    } finally {
      setSaving(false);
    }
  };
  return (
    <form
      className="flex flex-col gap-3 px-4 py-4 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="flex items-center justify-between gap-3">
        <label htmlFor="conversation-provider" className="font-bold">
          プロバイダー
        </label>
        {providerSwitchBlocked ? (
          <span id="conversation-provider">{providerNames[provider]}</span>
        ) : (
          <select
            id="conversation-provider"
            className="min-h-11 min-w-32 rounded-md border border-line bg-ground px-2 disabled:opacity-60"
            value={selected}
            disabled={saving}
            onChange={(event) => {
              setError(null);
              setChoice({ provider: providerSchema.parse(event.currentTarget.value), revision });
            }}
          >
            {providerSchema.options.map((value) => (
              <option key={value} value={value}>
                {providerNames[value]}
              </option>
            ))}
          </select>
        )}
      </div>
      {providerSwitchBlocked ? (
        <p className="text-muted">{providerSwitchBlocked}</p>
      ) : (
        <>
          {different ? (
            <div className="space-y-2 leading-relaxed text-muted">
              <p>次の指示から、選んだプロバイダーを使います。会話の履歴と作業場所は残ります。</p>
              <p>
                あなたと AI の直近の発言を、テキストで合計{" "}
                {providerHandoffLimit.toLocaleString("ja-JP")} 文字まで自動で引き継ぎます。新しい AI
                は必要に応じて、この会話の古い発言も検索できます。
              </p>
              {data.providerSwitchPreview?.handoff ? <p>{providerFirstPromptMessage}</p> : null}
              {data.providerSwitchPreview?.discardsAnswers ? (
                <p>未回答の質問は履歴に残ります。書きかけの回答は破棄します。</p>
              ) : null}
            </div>
          ) : null}
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={!different || saving}
              className="min-h-11 rounded-md bg-accent px-4 font-bold text-surface disabled:cursor-default disabled:opacity-50"
            >
              {saving ? "切り替え中…" : "切り替える"}
            </button>
          </div>
        </>
      )}
      {error ? (
        <p role="alert" className="text-wait">
          {error}
        </p>
      ) : null}
    </form>
  );
}
