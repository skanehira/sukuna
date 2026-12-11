import { useState } from "react";
import useSWR from "swr";
import type { FileContentResponse, FilesResponse } from "../../../shared/files";
import type { ProgressResponse } from "../../../shared/progress/schema";
import { sizeLabel } from "../../lib/files/display";
import { buildFileTree, visibleFileTree } from "../../lib/files/tree";
import { percent, taskRows, taskStates } from "../../lib/timeline-lines";
import type { ServerMessage } from "../../../shared/ws";
import { useLifecycleData, type LifecycleFeed } from "../../components/lifecycle/use-lifecycle";
import type { ProgressApi } from "../../lib/conversation/work-monitor";
import { Loading, ScreenMessage, TopBar } from "../parts";
import { quoteLineAttribute, type QuoteLines } from "../quote";
import type { FileScope, PhoneNavigation } from "../routes";
import {
  SelectionBar,
  StockPromptSheet,
  usePhoneStock,
  type PhoneSelection,
  type PhoneStockServices,
} from "../stock";

export type PhoneFilesApi = {
  list(this: void, id: string): Promise<FilesResponse>;
  content(this: void, id: string, path: string): Promise<FileContentResponse>;
};
const reason = (error: unknown) =>
  error instanceof Error ? error.message : "読み込めませんでした";

export function UnavailableScreen({ navigation }: { navigation: PhoneNavigation }) {
  return (
    <>
      <TopBar title="開けない画面" onBack={navigation.back} />
      <ScreenMessage
        message="この画面はスマホでは開けません。PC で開いてください"
        navigation={navigation}
      />
    </>
  );
}

function timelineRows(data: ProgressResponse["timeline"]) {
  const tree =
    data?.trees.find((item) => item.id === data.defaultTreeId) ?? data?.trees.at(-1) ?? null;
  return data && tree ? taskRows(data, tree.id) : [];
}

const noTimelineFeed: LifecycleFeed = () => () => {};
const timelineChanged = (message: ServerMessage) =>
  (message.type === "event" && message.payload.type === "provider_changed") ||
  (message.type === "changed" && message.payload.parts?.includes("timeline") === true);

export function TimelineScreen({
  target,
  progress,
  subscribe = noTimelineFeed,
  navigation,
}: {
  target: { kind: "conversation" | "issue"; id: string };
  progress: ProgressApi | undefined;
  subscribe?: LifecycleFeed;
  navigation: PhoneNavigation;
}) {
  const { data, error } = useLifecycleData(
    progress ? ["phone-timeline", target.kind, target.id] : null,
    () => progress!(target),
    target.kind === "conversation" ? subscribe : noTimelineFeed,
    `${target.kind}:${target.id}`,
    timelineChanged,
  );
  if (error) return <ScreenMessage message={reason(error)} navigation={navigation} />;
  if (!data) return <Loading title="タイムライン" onBack={navigation.back} />;
  const rows = timelineRows(data.timeline);
  return (
    <>
      <TopBar title="タイムライン" onBack={navigation.back} />
      <main className="flex-1 overflow-y-auto">
        {data.readError ? <p className="p-4 text-[13px] text-wait">{data.readError}</p> : null}
        {rows.length === 0 ? (
          <p className="p-4 text-[13px] text-muted">
            タスクの木はまだありません。AI が計画を立てると、ここに出ます。
          </p>
        ) : (
          <ul aria-label="タスクの木">
            {rows.map(({ task, depth }) => {
              const state = taskStates[task.status];
              return (
                <li
                  key={task.id}
                  className="flex min-h-11 items-center gap-2 border-b border-line pr-4 text-[14px]"
                  style={{ paddingLeft: 16 + depth * 16 }}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {state.mark} {task.title.split(/\r?\n/, 1)[0]}
                  </span>
                  <span className="text-xs font-bold">{state.label}</span>
                  <span className="w-14 text-right font-mono text-xs text-muted">
                    {percent(task.completed)}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </main>
    </>
  );
}

const scopeUrl = ({ collection, id }: FileScope, view: string) =>
  `/${collection}/${encodeURIComponent(id)}/${view}`;

export function FilesScreen({
  scope,
  query,
  files,
  navigation,
}: {
  scope: FileScope;
  query: string;
  files: PhoneFilesApi;
  navigation: PhoneNavigation;
}) {
  const { data, error } = useSWR(["phone-files", scope.collection, scope.id], () =>
    files.list(scope.id),
  );
  const term = query.trim().toLowerCase();
  const paths = (data?.files ?? []).filter((path) =>
    (path.split("/").at(-1) ?? path).toLowerCase().includes(term),
  );
  const tree = buildFileTree(paths);
  const rows = visibleFileTree(
    tree,
    new Set(
      paths.flatMap((path) =>
        path
          .split("/")
          .slice(0, -1)
          .map((_, index, parts) => parts.slice(0, index + 1).join("/")),
      ),
    ),
  );
  return (
    <>
      <TopBar title="ファイル" onBack={navigation.back} />
      <div className="shrink-0 border-b border-line bg-surface p-2">
        <input
          type="search"
          aria-label="ファイルの名前"
          defaultValue={query}
          className="h-11 w-full rounded border border-line px-3 text-base"
          onChange={(event) =>
            navigation.replace(
              `${scopeUrl(scope, "files")}${event.target.value ? `?${new URLSearchParams({ q: event.target.value })}` : ""}`,
            )
          }
        />
      </div>
      <main className="flex-1 overflow-y-auto font-mono text-[13px]">
        {error ? <p className="p-4 text-wait">{reason(error)}</p> : null}
        {!data && !error ? (
          <p role="status" className="p-4 text-muted">
            読み込んでいます
          </p>
        ) : null}
        {rows.map((row) =>
          row.folder ? (
            <p
              key={row.path}
              className="flex min-h-11 items-center border-b border-line text-muted"
              style={{ paddingLeft: 16 + row.depth * 16 }}
            >
              {row.name}/
            </p>
          ) : (
            <a
              key={row.path}
              href={`${scopeUrl(scope, "file")}?${new URLSearchParams({ path: row.path })}`}
              className="flex min-h-11 items-center border-b border-line text-ink no-underline active:bg-sel"
              style={{ paddingLeft: 16 + row.depth * 16 }}
              onClick={(event) => {
                event.preventDefault();
                navigation.open(event.currentTarget.getAttribute("href")!);
              }}
            >
              {row.name}
            </a>
          ),
        )}
        {data?.truncated ? (
          <p className="p-4 text-muted">ファイルが多いため、一部だけを出しています</p>
        ) : null}
      </main>
    </>
  );
}

export function FileScreen({
  scope,
  path,
  line,
  files,
  stock,
  selection,
  notify,
  navigation,
}: {
  scope: FileScope;
  path: string;
  line: number | null;
  files: PhoneFilesApi;
  stock: PhoneStockServices;
  selection: PhoneSelection;
  notify: (text: string) => void;
  navigation: PhoneNavigation;
}) {
  const conversation = scope.collection === "conversations" ? scope.id : null;
  const { session, host, tracker } = usePhoneStock(
    conversation,
    { stock, selection },
    notify,
    navigation,
  );
  const [scrolled, setScrolled] = useState(false);
  const { data, error } = useSWR(["phone-file", scope.collection, scope.id, path], () =>
    files.content(scope.id, path),
  );
  const name = path.split("/").at(-1) ?? path;
  if (error) return <ScreenMessage message={reason(error)} navigation={navigation} />;
  if (!data) return <Loading title={name} onBack={navigation.back} />;
  const texts = data.kind === "text" ? data.content.split(/\r\n?|\n/) : [];
  const lines: QuoteLines = {
    source: { kind: "file", path, positions: texts.map((_, index) => ({ line: index + 1 })) },
    texts,
    mode: "char",
  };
  return (
    <>
      <TopBar title={name} onBack={navigation.back} />
      <main className="flex-1 overflow-auto" onClick={tracker.clearOnTap}>
        {data.kind !== "text" ? (
          <p className="p-4 text-[13px]">
            {data.kind === "binary"
              ? `文字として読めないため表示できません (大きさ ${sizeLabel(data.size)})`
              : `表示できません (大きさ ${sizeLabel(data.size)}、上限 1 MB)`}
          </p>
        ) : (
          <div ref={tracker.area(() => lines)} className="w-max min-w-full font-mono text-[13px]">
            {texts.map((text, index) => (
              <div
                key={index}
                data-line-number={index + 1}
                className="flex"
                ref={
                  line === index + 1 && !scrolled
                    ? (element) => {
                        element?.scrollIntoView?.({ block: "start" });
                        setScrolled(true);
                      }
                    : undefined
                }
              >
                <span className="w-12 shrink-0 pr-2 text-right text-muted select-none">
                  {index + 1}
                </span>
                <div className="whitespace-pre" {...{ [quoteLineAttribute]: index }}>
                  <span data-col={0}>{text}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </main>
      <SelectionBar
        tracker={tracker}
        onCompose={session ? (kind, quote) => session.compose(kind, path, quote) : null}
      />
      <StockPromptSheet host={host} onStocked={tracker.clear} />
    </>
  );
}
