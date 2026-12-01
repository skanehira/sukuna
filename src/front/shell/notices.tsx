import { useSyncExternalStore } from "react";

export type NoticeSnapshot = {
  error: string | null;
  info: string | null;
  errorUrl?: string;
  infoUrl?: string;
  result?: string;
  update?: string;
};
export type TimerPort = { schedule(callback: () => void, ms: number): () => void };
export type NoticePort = ReturnType<typeof createNotices>;

export function createNotices(timer: TimerPort) {
  let state: NoticeSnapshot = { error: null, info: null };
  let cancel: (() => void) | undefined;
  let cancelError: (() => void) | undefined;
  let visible = true;
  const listeners = new Set<() => void>();
  const update = (next: NoticeSnapshot) => {
    state = next;
    listeners.forEach((listener) => listener());
  };
  const stopError = () => {
    cancelError?.();
    cancelError = undefined;
  };
  const dismiss = (kind: "error" | "info" | "result" | "update") => {
    if (kind === "error") stopError();
    const next = { ...state };
    if (kind === "result" || kind === "update") {
      delete next[kind];
    } else {
      next[kind] = null;
      delete next[`${kind}Url`];
    }
    update(next);
  };
  const expireError = () => {
    stopError();
    if (!visible || state.error === null) return;
    cancelError = timer.schedule(() => dismiss("error"), 10_000);
  };
  return {
    snapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify: (message: string, kind: "error" | "info" = "info", url?: string) => {
      const next = { ...state, [kind]: message };
      if (url === undefined) delete next[`${kind}Url`];
      else next[`${kind}Url`] = url;
      update(next);
      if (kind === "error") expireError();
      if (kind === "info") {
        cancel?.();
        cancel = timer.schedule(() => {
          const { infoUrl: _, ...rest } = state;
          update({ ...rest, info: null });
        }, 4000);
      }
    },
    replaceInfoWithResult(previous: string, message: string, kind: "info" | "error") {
      const info = state.info === previous ? null : state.info;
      if (info === null) cancel?.();
      const next = { ...state, info };
      if (info === null) delete next.infoUrl;
      if (kind === "error") {
        next.error = message;
        delete next.errorUrl;
        delete next.result;
      } else {
        next.result = message;
      }
      update(next);
      if (kind === "error") expireError();
    },
    showUpdate: (message: string) => update({ ...state, update: message }),
    dismiss,
    visibility: (next: boolean) => {
      visible = next;
      expireError();
    },
    dismissError: () => {
      stopError();
      update({
        error: null,
        info: state.info,
        ...(state.infoUrl === undefined ? {} : { infoUrl: state.infoUrl }),
      });
    },
    dispose: () => {
      cancel?.();
      stopError();
    },
  };
}

const TONES = {
  alert: "border-wait/30 text-wait",
  status: "border-line text-ink",
};

function Notice({
  role,
  label,
  text,
  url,
  open,
  dismiss,
}: {
  role: keyof typeof TONES;
  label: string;
  text: string;
  url?: string;
  open: ((url: string) => void) | undefined;
  dismiss: () => void;
}) {
  const className = `rounded-md border bg-surface px-4 py-3 shadow-lg break-words ${TONES[role]}`;
  if (url !== undefined && open) {
    return (
      <div role={role} aria-label={label} className={className}>
        <button
          type="button"
          className="pointer-events-auto cursor-pointer text-left underline decoration-dotted underline-offset-2"
          onClick={() => open(url)}
        >
          {text}
        </button>
      </div>
    );
  }
  return (
    <div
      role={role}
      aria-label={label}
      className={`pointer-events-auto cursor-pointer ${className}`}
      onMouseDown={(event) => event.preventDefault()}
      onClick={dismiss}
    >
      {text}
    </div>
  );
}

export function Notices({ notices, open }: { notices: NoticePort; open?: (url: string) => void }) {
  const state = useSyncExternalStore(notices.subscribe, notices.snapshot);
  return (
    <div className="pointer-events-none absolute bottom-9 right-2 z-20 flex max-w-[calc(100%-1rem)] flex-col gap-2 text-[13px]">
      {state.update !== undefined ? (
        <Notice
          role="alert"
          label="アプリの更新"
          text={state.update}
          open={open}
          dismiss={() => notices.dismiss("update")}
        />
      ) : null}
      {state.error !== null ? (
        <Notice
          role="alert"
          label="エラーのお知らせ"
          text={state.error}
          url={state.errorUrl}
          open={open}
          dismiss={() => notices.dismiss("error")}
        />
      ) : null}
      {state.result !== undefined ? (
        <Notice
          role="status"
          label="操作の結果"
          text={state.result}
          open={open}
          dismiss={() => notices.dismiss("result")}
        />
      ) : null}
      {state.info !== null ? (
        <Notice
          role="status"
          label="お知らせ"
          text={state.info}
          url={state.infoUrl}
          open={open}
          dismiss={() => notices.dismiss("info")}
        />
      ) : null}
    </div>
  );
}
