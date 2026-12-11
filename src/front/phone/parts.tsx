import { useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import type { PhoneNavigation, PhoneSheet, PhoneTab } from "./routes";
import { tabUrls } from "./routes";

const clip = "min-w-0 truncate whitespace-nowrap";

export function TopBar({
  title,
  onBack,
  actions,
}: {
  title: string;
  onBack?: () => void;
  actions?: ReactNode;
}) {
  return (
    <header className="flex min-h-11 shrink-0 items-center gap-1 border-b border-line bg-surface px-1">
      {onBack ? (
        <button
          type="button"
          className="button-content h-11 min-w-11 px-2 text-accent"
          onClick={onBack}
        >
          戻る
        </button>
      ) : (
        <span className="w-2" />
      )}
      <h1 className={`${clip} flex-1 text-[15px] font-bold`}>{title}</h1>
      {actions}
    </header>
  );
}

export function LinkRow({
  url,
  sheet,
  navigation,
  first,
  second,
  unread = false,
}: {
  url: string;
  sheet?: PhoneSheet | null;
  navigation: Pick<PhoneNavigation, "open">;
  first: { title: string; aside?: string };
  second: ReactNode;
  unread?: boolean;
}) {
  const open = (event: MouseEvent) => {
    event.preventDefault();
    navigation.open(url, sheet ?? undefined);
  };
  return (
    <a
      href={url}
      onClick={open}
      className="block min-h-11 border-b border-line bg-surface px-4 py-2 text-ink no-underline active:bg-sel"
    >
      <span className="flex items-baseline gap-2">
        {unread ? <span className="shrink-0 text-[10px] text-accent">●</span> : null}
        <span className={`${clip} flex-1 text-[15px] ${unread ? "font-bold" : ""}`}>
          {first.title}
        </span>
        {first.aside ? (
          <span className="shrink-0 text-xs text-muted tabular-nums">{first.aside}</span>
        ) : null}
      </span>
      <span className="mt-0.5 flex items-baseline gap-2 text-[13px]">{second}</span>
    </a>
  );
}

export function RowStatus({ text, tone }: { text: string; tone?: "wait" | "muted" }) {
  return (
    <span className={`${clip} flex-1 ${tone === "wait" ? "text-wait" : "text-muted"}`}>{text}</span>
  );
}

export function RowProject({ name }: { name: string }) {
  return <span className="shrink-0 text-xs text-muted">{name}</span>;
}

export function Section({
  title,
  empty,
  children,
}: {
  title: string;
  empty: string;
  children: ReactNode[];
}) {
  return (
    <section aria-label={title}>
      <h2 className="border-b border-line bg-ground px-4 pt-3 pb-1 text-xs font-bold text-muted">
        {title}
      </h2>
      {children.length === 0 ? (
        <p role="note" className="border-b border-line bg-surface px-4 py-3 text-[13px] text-muted">
          {empty}
        </p>
      ) : (
        children
      )}
    </section>
  );
}

export function Sheet({
  title,
  onClose,
  closeLabel = "閉じる",
  children,
}: {
  title: string;
  onClose: () => void;
  closeLabel?: string;
  children: ReactNode;
}) {
  return (
    <div className="fixed inset-0 z-20 flex flex-col justify-end bg-ink/30" onClick={onClose}>
      <div
        role="dialog"
        aria-label={title}
        className="max-h-[80%] overflow-y-auto rounded-t-xl bg-surface pb-4"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center border-b border-line px-4">
          <h2 className="flex-1 py-3 text-[15px] font-bold">{title}</h2>
          <button
            type="button"
            className="button-content h-11 min-w-11 text-accent"
            onClick={onClose}
          >
            {closeLabel}
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function SheetButton({
  label,
  onPress,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      className="block min-h-11 w-full border-b border-line px-4 text-left text-[15px] active:bg-sel disabled:opacity-50"
      onClick={onPress}
    >
      {label}
    </button>
  );
}

export function TabBar({
  current,
  navigation,
  decisions,
}: {
  current: PhoneTab;
  navigation: Pick<PhoneNavigation, "replace">;
  decisions: number;
}) {
  const tabs: [PhoneTab, string][] = [
    ["inbox", "一覧"],
    ["projects", "プロジェクト"],
    ["search", "検索"],
  ];
  return (
    <nav aria-label="タブ" className="flex shrink-0 border-t border-line bg-surface">
      {tabs.map(([tab, label]) => (
        <button
          key={tab}
          type="button"
          aria-current={tab === current ? "page" : undefined}
          className={`button-content h-12 flex-1 gap-1 text-[13px] ${tab === current ? "font-bold text-accent" : "text-muted"}`}
          onClick={() => navigation.replace(tabUrls[tab])}
        >
          {label}
          {tab === "inbox" && decisions > 0 ? (
            <span
              aria-label={`判断待ち ${decisions} 件`}
              className="min-w-5 rounded-full bg-wait px-1.5 text-[11px] leading-4 font-bold text-surface"
            >
              {decisions}
            </span>
          ) : null}
        </button>
      ))}
    </nav>
  );
}

export const notFoundMessage = "開いた対象が見つかりません。一覧から選び直してください";

export function ScreenMessage({
  message,
  navigation,
  onReload,
}: {
  message: string;
  navigation: Pick<PhoneNavigation, "replace">;
  onReload?: () => void;
}) {
  return (
    <div className="flex flex-1 flex-col items-start gap-3 p-6">
      <p className="text-[15px]">{message}</p>
      <div className="flex gap-2">
        <button
          type="button"
          className="button-content h-11 rounded border border-line bg-surface px-4 text-accent"
          onClick={() => navigation.replace("/")}
        >
          一覧へ戻る
        </button>
        {onReload ? (
          <button
            type="button"
            className="button-content h-11 rounded border border-line bg-surface px-4 text-accent"
            onClick={onReload}
          >
            再読み込み
          </button>
        ) : null}
      </div>
    </div>
  );
}

export type Flash = {
  show(this: void, text: string): void;
  snapshot(this: void): string | null;
  subscribe(this: void, listener: () => void): () => void;
};

export function createFlash(
  schedule: (callback: () => void, ms: number) => () => void,
  ms = 3000,
): Flash {
  let text: string | null = null;
  let cancel: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((listener) => listener());
  return {
    show: (value) => {
      cancel?.();
      text = value;
      cancel = schedule(() => {
        text = null;
        cancel = null;
        emit();
      }, ms);
      emit();
    },
    snapshot: () => text,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function FlashLine({ flash }: { flash: Pick<Flash, "snapshot" | "subscribe"> }) {
  const text = useSyncExternalStore(flash.subscribe, flash.snapshot);
  return text ? (
    <p role="alert" className="relative z-[11] shrink-0 bg-ink px-4 py-2 text-[13px] text-surface">
      {text}
    </p>
  ) : null;
}

export function Footer({ children }: { children: ReactNode }) {
  return <div className="flex shrink-0 gap-2 border-t border-line bg-surface p-2">{children}</div>;
}

export const primaryButton =
  "button-content h-12 flex-1 rounded bg-accent px-3 text-[15px] font-bold text-surface disabled:opacity-50";
export const secondaryButton =
  "button-content h-12 flex-1 rounded border border-line bg-surface px-3 text-[15px] font-bold disabled:opacity-50";

export function Loading({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <>
      <TopBar title={title} onBack={onBack} />
      <p role="status" className="flex-1 p-4 text-[13px] text-muted">
        読み込んでいます
      </p>
    </>
  );
}
