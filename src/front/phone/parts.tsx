import type { MouseEvent, ReactNode } from "react";
import type { PhoneNavigation, PhoneTab } from "./routes";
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
        <button type="button" className="h-11 min-w-11 px-2 text-accent" onClick={onBack}>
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
  navigation,
  first,
  second,
  unread = false,
}: {
  url: string;
  navigation: Pick<PhoneNavigation, "open">;
  first: { title: string; aside?: string };
  second: ReactNode;
  unread?: boolean;
}) {
  const open = (event: MouseEvent) => {
    event.preventDefault();
    navigation.open(url);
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
  children,
}: {
  title: string;
  onClose: () => void;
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
          <button type="button" className="h-11 min-w-11 text-accent" onClick={onClose}>
            閉じる
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function SheetButton({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <button
      type="button"
      className="block min-h-11 w-full border-b border-line px-4 text-left text-[15px] active:bg-sel"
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
          className={`relative h-12 flex-1 text-[13px] ${tab === current ? "font-bold text-accent" : "text-muted"}`}
          onClick={() => navigation.replace(tabUrls[tab])}
        >
          {label}
          {tab === "inbox" && decisions > 0 ? (
            <span
              aria-label={`判断待ち ${decisions} 件`}
              className="ml-1 inline-block min-w-5 rounded-full bg-wait px-1.5 text-[11px] font-bold text-surface"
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
          className="h-11 rounded border border-line bg-surface px-4 text-accent"
          onClick={() => navigation.replace("/")}
        >
          一覧へ戻る
        </button>
        {onReload ? (
          <button
            type="button"
            className="h-11 rounded border border-line bg-surface px-4 text-accent"
            onClick={onReload}
          >
            再読み込み
          </button>
        ) : null}
      </div>
    </div>
  );
}
