import { Fragment, useLayoutEffect, useRef, type KeyboardEvent } from "react";
import {
  expandKeys,
  leaderToken,
  normalizeKeys,
  parseKeys,
  validLeader,
} from "../../../shared/settings/key-notation";
import { displayKeys, eventKey } from "../../buffer/keymap/notation";
import type { KeymapRow } from "./keymap-fields";

export function Sequence({
  keys,
  leader,
  preview,
}: {
  keys: string[];
  leader: string;
  preview?: boolean;
}) {
  return (
    <span className="km-keys" aria-label={preview ? "保存前のプレビュー" : undefined}>
      {keys.length === 0 ? <span className="km-muted">未割り当て</span> : null}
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

export type KeyDraft = {
  keys: string[];
  recording?: { index: number; input: string };
  error?: string;
};

type RecorderProps = {
  row?: KeymapRow;
  leader: string;
  draft: KeyDraft;
  onChange: (draft: KeyDraft) => void;
  busy: boolean;
  sent: boolean;
  onSave: () => void;
  onCancel: () => void;
};

export function KeyRecorder({
  row,
  leader,
  draft,
  onChange,
  busy,
  sent,
  onSave,
  onCancel,
}: RecorderProps) {
  const { keys, recording, error } = draft;
  const target = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  const slot = recording?.index;
  useLayoutEffect(() => {
    (target.current ?? editor.current?.querySelector("button"))?.focus();
  }, [slot, keys.length]);

  const canLink = (key: string) => {
    if (row?.context !== "normal" && row?.context !== "visual") return false;
    const actual = expandKeys(key, leader);
    return actual.startsWith(leader) && actual !== leader && !!normalizeKeys(key);
  };
  const link = (key: string, follow: boolean) =>
    (follow ? leaderToken : leader) + expandKeys(key, leader).slice(leader.length);

  const update = (next: string[], recording?: KeyDraft["recording"]) => {
    if (!busy) onChange({ keys: next, recording, error: undefined });
  };
  const begin = (index: number) => {
    update(keys, { index, input: "" });
    target.current?.focus();
  };
  const replace = (index: number, key: string) => {
    const next = [...keys];
    next[index] = key;
    update(next);
  };
  const complete = () => {
    if (!recording) return;
    const { index, input } = recording;
    if (!row && parseKeys(input)?.length !== 1) {
      onChange({ ...draft, error: "プレフィックスは 1 打で指定してください" });
      return;
    }
    if (!row && !validLeader(input)) {
      onChange({ ...draft, error: `この場面では使えないキーです: ${displayKeys(input)}` });
      return;
    }
    if (!input) {
      onChange({ ...draft, error: "キーを押してください" });
      return;
    }
    const follow = canLink(input) && (!keys[index] || keys[index].startsWith(leaderToken));
    replace(index, follow ? link(input, true) : input);
  };
  const capture = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (
      !recording ||
      event.repeat ||
      event.currentTarget.ownerDocument.activeElement !== event.currentTarget
    )
      return;
    const token = eventKey(event);
    if (token === "<Esc>") end.current?.focus();
    else if (token) update(keys, { ...recording, input: recording.input + token });
    else if (token === "") onChange({ ...draft, error: "このキーは記録できません" });
  };
  const allowEsc =
    row?.context === "prompt-ime" ||
    (row?.context === "image-modal" && row.action === "image.close") ||
    (row?.context === "prompt-images" && row.action === "prompt.image.leave");
  return (
    <div ref={editor}>
      {recording ? (
        <>
          <div
            className="km-row km-record"
            ref={target}
            tabIndex={-1}
            role="group"
            aria-label={(row?.label ?? "プレフィックス") + "のキーを記録"}
            onKeyDown={capture}
          >
            <strong>記録中</strong>
            {recording.input ? (
              <Sequence keys={[recording.input]} leader={leader} />
            ) : (
              <span>{row ? "キーを押してください" : "キーを 1 打押してください"}</span>
            )}
            <small>Esc で終了ボタンへ</small>
          </div>
          <div className="km-row">
            <button className="km-btn km-apply" ref={end} onClick={complete}>
              記録を終了
            </button>
            <button className="km-btn" onClick={() => begin(recording.index)}>
              やり直す
            </button>
            {allowEsc ? (
              <button
                className="km-btn"
                onClick={() => {
                  update(keys, { ...recording, input: recording.input + "<Esc>" });
                  target.current?.focus();
                }}
              >
                Esc を追加
              </button>
            ) : null}
            <button className="km-cancel" onClick={onCancel}>
              キャンセル
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="km-muted">保存前のプレビュー</p>
          {keys.map((key, index) => (
            <div key={index} className="km-row" role="group" aria-label={`割り当て ${index + 1}`}>
              <Sequence keys={[key]} leader={leader} />
              {canLink(key) ? (
                <label className="km-link">
                  <input
                    type="checkbox"
                    checked={key.startsWith(leaderToken)}
                    disabled={busy}
                    onChange={(event) => replace(index, link(key, event.target.checked))}
                  />
                  プレフィックスに連動
                </label>
              ) : null}
              <button className="km-btn" aria-disabled={busy} onClick={() => begin(index)}>
                記録し直す
              </button>
              {row ? (
                <button
                  className="km-cancel"
                  aria-disabled={busy}
                  onClick={() => update(keys.filter((_, i) => i !== index))}
                >
                  解除
                </button>
              ) : null}
            </div>
          ))}
          <div className="km-row">
            {row ? (
              <button className="km-btn" aria-disabled={busy} onClick={() => begin(keys.length)}>
                割り当てを追加
              </button>
            ) : null}
            <button className="km-btn km-apply" aria-disabled={busy} onClick={onSave}>
              保存
            </button>
            <button className="km-cancel" aria-disabled={sent} onClick={onCancel}>
              キャンセル
            </button>
          </div>
        </>
      )}
      {error ? (
        <p className="km-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
