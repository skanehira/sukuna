import { useSyncExternalStore, type ReactNode } from "react";
import useSWR from "swr";
import { formatElapsed } from "../../../shared/inbox/elapsed";
import { compareInboxRows } from "../../../shared/inbox/order";
import type { ColumnName, InboxCard, InboxResponse } from "../../../shared/inbox/schema";
import type { IssueState } from "../../../shared/issue/state";
import {
  cardStatus,
  implementingWell,
  threadAnswersPrefix,
} from "../../components/board/inbox-board";
import type { InboxStore } from "../../lib/inbox-store";
import type { SearchResult } from "../../lib/lifecycle/api";
import { openTarget } from "../open-target";
import {
  LinkRow,
  notFoundMessage,
  RowProject,
  RowStatus,
  ScreenMessage,
  Section,
  TopBar,
} from "../parts";
import type { PhoneNavigation } from "../routes";

type Listed = { card: InboxCard; column: ColumnName };
const sectionTitles = { decision: "判断待ち", instruction: "指示待ち", working: "作業中" } as const;
const stageHeadings: [ColumnName, string][] = [
  ["prepare", "精査・設計"],
  ["waiting", "実装待ち"],
  ["implementing", "実装中"],
  ["draft", "下書き"],
];
export const issueStates: Record<IssueState, string> = {
  draft: "下書き",
  triage: "精査待ち",
  design: "設計待ち",
  design_review: "設計レビュー",
  ready: "実装待ち",
  implementing: "実装中",
  stopped: "停止中",
  done: "完了",
  withdrawn: "取り下げ",
};

export function inboxSections(data: InboxResponse | null) {
  const listed = (data?.columns ?? []).flatMap((column) =>
    column.cards.map((card) => ({ card, column: column.name })),
  );
  const section = (name: keyof typeof sectionTitles) =>
    listed
      .filter(({ card }) => card.section === name)
      .sort((a, b) => compareInboxRows(a.card, b.card));
  return {
    listed,
    decision: section("decision"),
    instruction: section("instruction"),
    working: section("working"),
  };
}

function rowStatus(
  card: InboxCard,
  column: ColumnName,
  now: number,
): { text: string; tone: "wait" | "muted" } {
  const unresponsive = column === "implementing" && card.waitingAlive === false;
  const tone = card.section === "decision" || unresponsive ? "wait" : "muted";
  if (column !== "implementing") return { text: cardStatus(card, column, now), tone };
  if (unresponsive) return { text: threadAnswersPrefix(card) + card.status, tone };
  const well = implementingWell(card, now);
  const text = well.progress === null ? well.sentence : `${well.progress} · ${well.sentence}`;
  return { text: threadAnswersPrefix(card) + text, tone };
}

function CardRow({
  listed: { card, column },
  now,
  navigation,
  showProject,
}: {
  listed: Listed;
  now: number;
  navigation: Pick<PhoneNavigation, "open">;
  showProject: boolean;
}) {
  return (
    <LinkRow
      {...openTarget(card)}
      navigation={navigation}
      unread={card.unread}
      first={{ title: card.title, aside: formatElapsed(card.lastActivityAt, { now: () => now }) }}
      second={
        <>
          <RowStatus {...rowStatus(card, column, now)} />
          {showProject ? <RowProject name={card.project.name} /> : null}
        </>
      }
    />
  );
}

function Sections({
  data,
  now,
  navigation,
  showProject,
}: {
  data: InboxResponse | null;
  now: number;
  navigation: Pick<PhoneNavigation, "open">;
  showProject: boolean;
}) {
  const sections = inboxSections(data);
  return (["decision", "instruction", "working"] as const).map((name) => (
    <Section key={name} title={sectionTitles[name]} empty={`${sectionTitles[name]}はありません`}>
      {sections[name].map((listed) => (
        <CardRow
          key={listed.card.key}
          listed={listed}
          now={now}
          navigation={navigation}
          showProject={showProject}
        />
      ))}
    </Section>
  ));
}

function ListingState({
  loading,
  error,
  navigation,
  onReload,
}: {
  loading: boolean;
  error: { code: string; message: string } | null;
  navigation: Pick<PhoneNavigation, "replace">;
  onReload: () => void;
}) {
  if (error)
    return (
      <ScreenMessage
        message={error.code === "not_found" ? notFoundMessage : error.message}
        navigation={navigation}
        onReload={onReload}
      />
    );
  return loading ? (
    <p role="status" className="p-4 text-[13px] text-muted">
      読み込んでいます
    </p>
  ) : null;
}

export function InboxScreen({
  inbox,
  navigation,
  actions,
}: {
  inbox: Pick<InboxStore, "inbox">;
  navigation: PhoneNavigation;
  actions?: ReactNode;
}) {
  const state = useSyncExternalStore(inbox.inbox.subscribe, inbox.inbox.snapshot);
  return (
    <>
      <TopBar title="一覧" actions={actions} />
      <main className="flex-1 overflow-y-auto">
        {state.data ? (
          <Sections data={state.data} now={state.now} navigation={navigation} showProject />
        ) : (
          <ListingState
            loading={state.loading}
            error={state.error}
            navigation={navigation}
            onReload={() => void inbox.inbox.refresh()}
          />
        )}
      </main>
    </>
  );
}

export function ProjectsScreen({
  inbox,
  navigation,
  actions,
}: {
  inbox: Pick<InboxStore, "projects">;
  navigation: PhoneNavigation;
  actions?: ReactNode;
}) {
  const state = useSyncExternalStore(inbox.projects.subscribe, inbox.projects.snapshot);
  return (
    <>
      <TopBar title="プロジェクト" actions={actions} />
      <main className="flex-1 overflow-y-auto">
        {state.data ? (
          state.data.projects.map((project) => (
            <LinkRow
              key={project.id}
              url={`/projects/${encodeURIComponent(project.id)}`}
              navigation={navigation}
              first={{
                title: project.name,
                ...(project.counts.decision > 0
                  ? { aside: `判断待ち ${project.counts.decision}` }
                  : {}),
              }}
              second={
                <RowStatus
                  text={`会話 ${project.conversations.length} 件 · issue ${project.issues.length} 件${project.flowPaused ? " · 自動の処理は止めている" : ""}`}
                />
              }
            />
          ))
        ) : (
          <ListingState
            loading={state.loading}
            error={state.error}
            navigation={navigation}
            onReload={() => void inbox.projects.refresh()}
          />
        )}
      </main>
    </>
  );
}

export function ProjectScreen({
  inbox,
  id,
  navigation,
  actions,
}: {
  inbox: Pick<InboxStore, "board" | "projects">;
  id: string;
  navigation: PhoneNavigation;
  actions?: ReactNode;
}) {
  const board = inbox.board(id);
  const state = useSyncExternalStore(board.subscribe, board.snapshot);
  const projects = useSyncExternalStore(inbox.projects.subscribe, inbox.projects.snapshot);
  const name = projects.data?.projects.find((project) => project.id === id)?.name ?? "プロジェクト";
  const { listed } = inboxSections(state.data);
  const empty = listed.every(({ column }) => column === "done");
  return (
    <>
      <TopBar title={name} onBack={navigation.back} actions={actions} />
      <main className="flex-1 overflow-y-auto">
        {!state.data ? (
          <ListingState
            loading={state.loading}
            error={state.error}
            navigation={navigation}
            onReload={() => void board.refresh()}
          />
        ) : empty ? (
          <p className="p-4 text-[13px] text-muted">
            会話も issue もありません。右上の + で会話を始めます。
          </p>
        ) : (
          <>
            <Sections
              data={state.data}
              now={state.now}
              navigation={navigation}
              showProject={false}
            />
            {stageHeadings.map(([column, title]) => {
              const rows = listed.filter(
                (item) => item.column === column && item.card.section === null,
              );
              return rows.length ? (
                <Section key={column} title={title} empty="">
                  {rows.map((item) => (
                    <CardRow
                      key={item.card.key}
                      listed={item}
                      now={state.now}
                      navigation={navigation}
                      showProject={false}
                    />
                  ))}
                </Section>
              ) : null;
            })}
          </>
        )}
      </main>
    </>
  );
}

function searchKind(result: SearchResult): string {
  if (result.type === "issue") return `#${result.number} · ${issueStates[result.state]}`;
  if (result.kind === "thread") return "スレッド";
  return result.closedAt === null ? "会話" : "会話 · 閉じた";
}

function searchUrl(result: SearchResult): string {
  if (result.type === "issue") return `/issues/${encodeURIComponent(result.id)}`;
  if (result.kind === "thread")
    return `/conversations/${encodeURIComponent(result.parentId)}?thread=${encodeURIComponent(result.id)}`;
  return `/conversations/${encodeURIComponent(result.id)}`;
}

function SearchResults({
  query,
  search,
  projectName,
  navigation,
  now,
}: {
  query: string;
  search: (query: string) => Promise<{ results: SearchResult[] }>;
  projectName: (id: string) => string;
  navigation: PhoneNavigation;
  now: () => number;
}) {
  const { data, error } = useSWR(["phone-search", query], () => search(query));
  if (error) return <p className="p-4 text-[13px] text-wait">{(error as Error).message}</p>;
  if (!data) return null;
  if (data.results.length === 0)
    return <p className="p-4 text-[13px] text-muted">「{query}」を含む issue と会話はありません</p>;
  return data.results.map((result) => (
    <LinkRow
      key={`${result.type}:${result.id}`}
      url={searchUrl(result)}
      navigation={navigation}
      first={{ title: result.title, aside: formatElapsed(result.lastActivityAt, { now }) }}
      second={
        <>
          <RowStatus text={searchKind(result)} />
          <RowProject name={projectName(result.projectId)} />
        </>
      }
    />
  ));
}

export function SearchScreen({
  query,
  search,
  inbox,
  navigation,
  now,
}: {
  query: string;
  search: (query: string) => Promise<{ results: SearchResult[] }>;
  inbox: Pick<InboxStore, "projects">;
  navigation: PhoneNavigation;
  now: () => number;
}) {
  const projects = useSyncExternalStore(inbox.projects.subscribe, inbox.projects.snapshot);
  const projectName = (id: string) =>
    projects.data?.projects.find((project) => project.id === id)?.name ?? "";
  const term = query.trim();
  return (
    <>
      <TopBar title="検索" />
      <div className="shrink-0 border-b border-line bg-surface p-2">
        <input
          type="search"
          aria-label="探す語"
          defaultValue={query}
          className="h-11 w-full rounded border border-line px-3 text-base"
          onChange={(event) =>
            navigation.replace(
              event.target.value
                ? `/search?${new URLSearchParams({ q: event.target.value })}`
                : "/search",
            )
          }
        />
      </div>
      <main className="flex-1 overflow-y-auto">
        {term ? (
          <SearchResults
            query={term}
            search={search}
            projectName={projectName}
            navigation={navigation}
            now={now}
          />
        ) : (
          <p className="p-4 text-[13px] text-muted">
            issue の番号・題名・本文と、会話の題名から探します
          </p>
        )}
      </main>
    </>
  );
}
