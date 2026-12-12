import {
  Fragment,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import {
  defaultLeader,
  expandKeys,
  leaderToken,
  normalizeKeys,
  parseKeys,
  validLeader,
} from "../../../shared/settings/key-notation";
import type { BufferController } from "../../buffer/controller";
import { displayKeys, eventKey } from "../../buffer/keymap/notation";
import type { KeymapConfig, KeymapEntry } from "../../buffer/keymap/registry";
import type { SettingsStore } from "../../lib/settings-store";
import {
  contextNames,
  fieldKeys,
  keymapFields,
  planChange,
  type KeymapChange,
  type KeymapRow,
} from "./keymap-fields";
import "./keymap.css";

type Scene = KeymapEntry["context"];
const scenes = Object.keys(contextNames) as Scene[];
const prefixName = "プレフィックス";
const resetName = "初期化";

function Sequence({ keys, leader }: { keys: string[]; leader: string }) {
  if (!keys.length) return <span className="km-muted">未割り当て</span>;
  return (
    <span className="km-keys">
      {keys.map((key, i) => (
        <Fragment key={i}>
          {i > 0 ? <small>または</small> : null}
          <span>
            {(parseKeys(key, "stored") ?? []).map((token, j) => (
              <Fragment key={j}>
                {j > 0 ? <small aria-label="次に">→</small> : null}
                <kbd className={token === leaderToken ? "km-lead" : ""}>
                  {displayKeys(expandKeys(token, leader)) || token}
                </kbd>
              </Fragment>
            ))}
          </span>
        </Fragment>
      ))}
    </span>
  );
}

type Edit = {
  name: string;
  base: KeymapConfig;
  value: string;
  index: number;
  ask?: { message: string; approved: string[] };
  error?: string;
};

type Props = { controller: BufferController; store: SettingsStore; back: () => void };

export function KeymapSettings({ controller, store, back }: Props) {
  const config = useSyncExternalStore(store.subscribe, store.snapshot)!.keymap;
  const actions = controller.actions;
  const descriptions = useSyncExternalStore(actions.subscribe, actions.snapshot);
  const { rows, count } = useMemo(
    () => keymapFields(config, actions),
    [config, actions, descriptions],
  );
  const [scene, setScene] = useState<Scene>("normal");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Edit | null>(null);
  const [saving, setSaving] = useState<"loading" | "sent" | null>(null);
  const sent = saving === "sent";
  const [notice, setNotice] = useState("");
  const host = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLInputElement>(null);
  const resume = useRef<string | null>("");
  const pending = useRef<{ sent: boolean } | null>(null);
  const current = config.leader ?? defaultLeader;
  const leader =
    editing?.name === prefixName && validLeader(editing.value.trim())
      ? normalizeKeys(editing.value.trim())
      : current;
  const needle = query.trim().toLowerCase();
  const visible = rows.filter(
    (row) =>
      row.context === scene &&
      [
        row.label,
        row.keys.join(" "),
        ...row.keys.map((key) => displayKeys(expandKeys(key, current))),
      ].some((text) => text.toLowerCase().includes(needle)),
  );
  const row = rows.find((item) => item.context === scene && item.action === editing?.name);
  if (editing && editing.index >= 0) {
    const index = row && visible.indexOf(row);
    if (row && index !== undefined && index !== editing.index) {
      if (index >= 0) visible.splice(index, 1);
      visible.splice(editing.index, 0, row);
    }
  }

  const attach = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element) return;
      host.current = element;
      const unregister = controller.registerWindow("main", {
        name: "キーの割り当て",
        view: "keymap",
        temporary: true,
        posKey: "keymap",
        url: controller.options.url ?? "/settings?section=keymap",
        opening: controller.screenOpening(),
        contains: (target) => target instanceof Node && element.contains(target),
        focus: () => {
          if (!element.contains(element.ownerDocument.activeElement)) {
            (
              element.querySelector<HTMLElement>(
                '[role="alertdialog"] button, .km-editor input, .km-entry button:enabled',
              ) ?? search.current
            )?.focus();
          }
        },
        lines: () => [],
        position: () => ({ line: 0, column: 0, topLine: 0 }),
        place() {},
        scrollCursor() {},
      });
      return () => {
        pending.current = null;
        host.current = null;
        unregister();
      };
    },
    [controller],
  );
  const buttons = () =>
    Array.from(host.current?.querySelectorAll<HTMLButtonElement>("[data-action]") ?? []);
  const focusRow = (name?: string) => {
    const items = buttons();
    (items.find((button) => button.dataset.action === name) ?? items[1] ?? search.current)?.focus();
  };
  const name = editing?.name;
  const question = editing?.ask;
  useLayoutEffect(() => {
    if (controller.snapshot().active !== "main") return;
    const mode = name && !question ? "INSERT" : "NORMAL";
    if (controller.snapshot().mode !== mode) controller.update({ mode });
    if (question)
      host.current?.querySelector<HTMLButtonElement>('[role="alertdialog"] button')?.focus();
    else if (name) {
      const input = editor.current;
      input?.focus();
      input?.setSelectionRange(input.value.length, input.value.length);
    } else if (resume.current !== null) focusRow(resume.current);
    resume.current = null;
  }, [controller, name, question, scene, query]);

  const start = (row?: KeymapRow) => {
    setNotice("");
    setEditing({
      name: row?.action ?? prefixName,
      index: row ? visible.indexOf(row) : -1,
      value: row ? row.keys.join(" ") : current,
      base: config,
    });
  };
  const reset = (base: KeymapConfig) => {
    const plan = planChange(base, { kind: "reset" }, actions);
    if (plan.kind === "confirm")
      setEditing({ name: resetName, index: -1, value: "", base, ask: plan });
  };
  const finish = (restore = true) => {
    resume.current = restore ? (name ?? "") : null;
    pending.current = null;
    setSaving(null);
    setEditing(null);
  };
  const cancel = (restore = true) => {
    if (!pending.current?.sent) finish(restore);
  };
  const save = async () => {
    if (!editing || pending.current) return;
    const change: KeymapChange =
      editing.name === prefixName
        ? { kind: "leader", value: editing.value }
        : editing.name === resetName
          ? { kind: "reset" }
          : { kind: "action", action: editing.name, value: editing.value, context: scene };
    const attempt = { sent: false };
    pending.current = attempt;
    const active = () => pending.current === attempt;
    setSaving("loading");
    try {
      const result = await controller.saveKeymap(
        change,
        editing.base,
        editing.ask?.approved,
        active,
        (sending) => {
          attempt.sent = sending;
          if (active()) setSaving(sending ? "sent" : "loading");
        },
      );
      if (!active()) return;
      if (result.kind === "confirm") setEditing({ ...editing, ask: result });
      else if (result.kind === "error")
        setEditing({ ...editing, ask: undefined, error: result.message });
      else if (result.kind === "stale" && change.kind === "reset") reset(store.snapshot()!.keymap);
      else {
        if (result.kind === "stale") setNotice(result.message);
        finish();
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "キーの割り当てを保存できませんでした。";
      if (!active()) {
        if (attempt.sent) controller.notify(message, "error");
        return;
      }
      if (change.kind === "reset") {
        setNotice(message);
        finish();
      } else setEditing({ ...editing, ask: undefined, error: message });
    } finally {
      if (active()) {
        pending.current = null;
        setSaving(null);
      }
    }
  };
  const choose = (next: Scene) => {
    resume.current = "";
    setScene(next);
    setQuery("");
    setNotice("");
    if (next === scene && !query) focusRow();
  };
  const clearKeys = () => {
    const { prefix, number, prefixChoices } = controller.snapshot();
    if (prefix || number || prefixChoices.length)
      controller.update({ prefix: "", number: "", prefixChoices: [] });
  };
  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const key = eventKey(event);
    const stop = () => {
      clearKeys();
      event.preventDefault();
      event.stopPropagation();
    };
    if (editing) {
      if (key === "<Esc>") {
        stop();
        cancel();
      } else if (question) {
        if (key === "y" || key === "n") {
          stop();
          if (key === "y") void save();
          else cancel();
        }
      } else if (event.target === editor.current && key === "<CR>") {
        stop();
        void save();
      }
      return;
    }
    if (event.target === search.current) {
      if (key === "<Esc>") {
        stop();
        if (!query) focusRow();
        else {
          setQuery("");
          resume.current = "";
        }
      } else if (key === "<CR>" || key === "<Down>") {
        stop();
        focusRow();
      }
      return;
    }
    if (key === "-") {
      stop();
      back();
      return;
    }
    if (key === "/") {
      stop();
      search.current?.focus();
      return;
    }
    if (key === "h" || key === "<Left>" || key === "l" || key === "<Right>") {
      stop();
      const step = key === "h" || key === "<Left>" ? -1 : 1;
      choose(scenes[(scenes.indexOf(scene) + step + scenes.length) % scenes.length]);
      return;
    }
    const items = buttons();
    const index = items.findIndex((item) => item === event.target);
    if (key === "j" || key === "<Down>" || key === "k" || key === "<Up>") {
      stop();
      const step = key === "j" || key === "<Down>" ? 1 : -1;
      items[Math.max(0, Math.min(items.length - 1, index < 0 ? 1 : index + step))]?.focus();
    } else if (index >= 0 && (key === "i" || key === "a" || key === "<CR>")) {
      stop();
      start(visible[index - 1]);
    } else if (!key) return;
    else if (key === "<Tab>" || key === "<S-Tab>" || key === "<CR>" || key === "<Space>")
      clearKeys();
    else
      controller.receiveItemKey(event.nativeEvent, "main", "keymap", {
        visual: () => false,
        exitVisual() {},
        escape() {},
        builtin: () => false,
        openField: () => false,
        editField: () => false,
        stepField: () => false,
        search: () => false,
        endSearch() {},
      });
  };

  const field = editing ? (
    <div
      className="km-editor"
      onBlur={(event) => {
        if (sent || event.currentTarget.contains(event.relatedTarget)) return;
        if (event.relatedTarget || event.currentTarget.ownerDocument.hasFocus()) cancel(false);
      }}
    >
      {question ? (
        <div className="km-row" role="alertdialog" aria-label="確認">
          <strong>{question.message}</strong>
          <button className="km-btn km-apply" aria-disabled={sent} onClick={() => void save()}>
            はい (y)
          </button>
          <button className="km-btn" aria-disabled={sent} onClick={() => cancel()}>
            いいえ (n)
          </button>
        </div>
      ) : (
        <>
          <div className="km-row">
            <input
              ref={editor}
              aria-label={`${row?.label ?? prefixName}の設定値`}
              spellCheck={false}
              value={editing.value}
              readOnly={!!saving}
              aria-invalid={!!editing.error}
              onChange={(event) =>
                setEditing({ ...editing, value: event.target.value, error: undefined })
              }
            />
            <button className="km-btn km-apply" aria-disabled={sent} onClick={() => void save()}>
              保存
            </button>
            <button className="km-cancel" aria-disabled={sent} onClick={() => cancel()}>
              キャンセル
            </button>
          </div>
          {editing.error ? (
            <p className="km-error" role="alert">
              {editing.error}
            </p>
          ) : null}
          <p className="km-muted">
            {name === prefixName
              ? "1 打を指定します。例　<Space>　,　<C-b>"
              : (scene === "normal" || scene === "visual"
                  ? "<Leader> は共通のキー、<Space> は常に Space。 "
                  : "") + "複数の割り当ては空白で区切り、空欄で解除します。"}
          </p>
        </>
      )}
    </div>
  ) : null;
  return (
    <section
      onClickCapture={clearKeys}
      aria-label="設定 / キーの割り当て"
      className="@container flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <h2 className="flex h-9 shrink-0 items-center gap-3 pl-4 text-sm font-bold">
        <button className="font-medium text-muted hover:underline" aria-label="設定" onClick={back}>
          ‹ 設定
        </button>
        <span className="font-normal text-muted">/</span>キーの割り当て
        <span className="km-shortcuts ml-auto pr-2 text-xs font-medium whitespace-nowrap text-muted">
          h / l　場面の切り替え　　j / k　移動　　Enter　編集
        </span>
      </h2>
      <div
        className="km"
        ref={attach}
        onKeyDown={keydown}
        onFocus={() => {
          clearKeys();
          if (controller.snapshot().active !== "main") controller.focus("main");
        }}
      >
        <div className="km-prefix">
          <div className="km-row">
            <strong>共通のプレフィックス</strong>
            <Sequence keys={[leaderToken]} leader={leader} />
            {name !== prefixName ? (
              <button
                className="km-btn"
                data-action={prefixName}
                disabled={!!editing}
                onClick={() => start()}
              >
                変更
              </button>
            ) : null}
          </div>
          <div className="km-row km-example">
            <small>青いキーが連動します</small>
            <code className="km-code">{"<Leader>n"}</code>＝
            <Sequence keys={["<Leader>n"]} leader={leader} />
          </div>
          {name === prefixName ? field : null}
        </div>
        <div className="km-tabs" role="tablist" aria-label="使う場面">
          {scenes.map((item) => (
            <button
              role="tab"
              key={item}
              disabled={!!editing}
              aria-selected={scene === item}
              onClick={() => choose(item)}
            >
              {contextNames[item]}
            </button>
          ))}
        </div>
        <div className="km-row km-tools">
          <label className="km-search">
            <svg
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <circle cx="10.5" cy="10.5" r="7" />
              <path d="m16 16 5 5" />
            </svg>
            <input
              ref={search}
              type="search"
              aria-label="操作名かキーで検索"
              placeholder="操作名かキーで検索"
              disabled={!!editing}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <kbd>/</kbd>
          </label>
          <small className="ml-auto" role="status">
            変更した項目　{count} 件
          </small>
          <button className="km-btn" disabled={!!editing || !count} onClick={() => reset(config)}>
            すべて既定に戻す
          </button>
        </div>
        {name === resetName ? field : null}
        {notice ? (
          <p className="km-error" role="alert">
            {notice}
          </p>
        ) : null}
        <div className="km-grid km-head">
          <span>操作</span>
          <span>実際に押すキー</span>
          <span>設定値（Vim 記法）</span>
        </div>
        {visible.map((row) => {
          const active = editing?.name === row.action;
          const keys = active ? fieldKeys(editing.value) : row.keys;
          const content = (
            <>
              <span className="km-label">
                {row.label}
                {row.changed ? <small>変更済み</small> : null}
              </span>
              <Sequence keys={keys} leader={leader} />
              <span className={active ? "km-muted" : "km-code"}>
                {active ? "保存前のプレビュー" : keys.join(" ") || "—"}
              </span>
              <span className="km-edit">{active ? "編集中" : "編集"}</span>
            </>
          );
          return (
            <div key={row.action} className={active ? "km-entry km-active" : "km-entry"}>
              {active ? (
                <>
                  <div className="km-grid">{content}</div>
                  {field}
                </>
              ) : (
                <button
                  disabled={!!editing}
                  className="km-grid"
                  aria-label={row.label + "を編集"}
                  data-action={row.action}
                  onClick={() => start(row)}
                >
                  {content}
                </button>
              )}
            </div>
          );
        })}
        {!visible.length ? (
          <p className="km-empty">
            「{contextNames[scene]}」に一致する操作がありません。検索する文字を変えてください。
          </p>
        ) : null}
      </div>
    </section>
  );
}
