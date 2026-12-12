import { foldOpen } from "../../lib/files/markdown-fold";
import { useMemo, useState, useSyncExternalStore } from "react";
import useSWR, { useSWRConfig } from "swr";
import type { DesignResponse } from "../../../shared/api/design";
import type { PrCheck, PrFile, PrResponse } from "../../../shared/api/pr";
import type { IssueView } from "../../../shared/issue/schema";
import type { LineInfo } from "../../buffer/line";
import { cardStatus } from "../../components/board/inbox-board";
import { stockMarks, type StockMark } from "../../lib/stock/marks";
import { designSource, type PrPosition } from "../../lib/stock/quote";
import type { StockSession } from "../../lib/stock/session";
import { designLines, designSubmission } from "../../pages/issue/design-lines";
import { assignedIssueConversation } from "../../pages/issue/issue-head-lines";
import { IssueApiError } from "../../pages/issue/issue-api";
import { useViewerScope } from "../images";
import { Markdown, FoldHeading, useFoldStates, type OpenImages } from "../Markdown";
import {
  Footer,
  Loading,
  notFoundMessage,
  primaryButton,
  ScreenMessage,
  secondaryButton,
  Sheet,
  TopBar,
} from "../parts";
import type { PhoneServices } from "../PhoneApp";
import { quoteLineAttribute, type QuoteLines } from "../quote";
import { issueScreen, type IssuePage } from "../routes";
import { SelectionBar, StockPromptSheet, usePhoneStock, type SelectionTracker } from "../stock";
import { ConversationScreen } from "./ConversationScreen";
import { IssueNewScreen } from "./CreateScreens";
import { issueStates } from "./ListScreens";
import { UnavailableScreen } from "./ReadScreens";

const unchanged = () => 0;
const reason = (error: unknown) => (error instanceof Error ? error.message : "操作に失敗しました");
const issueTitle = (issue: IssueView) => `#${issue.number} ${issue.title}`;
const diffTone: Record<string, string> = { add: "bg-add", del: "bg-del" };

function inboxStatus(issue: IssueView, services: PhoneServices): string | null {
  const state = services.inbox.inbox.snapshot();
  for (const column of state.data?.columns ?? [])
    for (const card of column.cards)
      if (card.kind === "issue" && card.id === issue.id)
        return cardStatus(card, column.name, state.now);
  return null;
}

function quoteMarks(stock: StockSession | null, quote: QuoteLines) {
  const state = stock?.snapshot();
  return state
    ? stockMarks(quote.source, quote.texts, state.items, state.draft?.quote)
    : new Map<number, StockMark>();
}

function DiffRow({
  line,
  index,
  number,
  mark,
}: {
  line: { kind: string; text: string };
  index: number;
  number: number | undefined;
  mark: StockMark | undefined;
}) {
  return (
    <div className={`flex ${diffTone[line.kind] ?? ""}`}>
      <span className="w-4 shrink-0 text-accent select-none">{mark?.symbol ?? ""}</span>
      <span className="w-10 shrink-0 pr-2 text-right text-muted select-none">{number ?? ""}</span>
      <div className="whitespace-pre" {...{ [quoteLineAttribute]: index }}>
        <span data-col={0}>{line.text}</span>
      </div>
    </div>
  );
}

function useAction(services: PhoneServices) {
  const [busy, setBusy] = useState(false);
  const run = async (operation: () => Promise<void>, failure: string) => {
    setBusy(true);
    try {
      await operation();
    } catch (error) {
      services.flash.show(`${failure}${reason(error)}`);
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

function TextSheet({
  title,
  label,
  verb,
  busy,
  onSubmit,
  onClose,
}: {
  title: string;
  label: string;
  verb: string;
  busy: boolean;
  onSubmit: (text: string) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  return (
    <Sheet title={title} onClose={onClose}>
      <div className="flex flex-col gap-2 px-4 py-2">
        <textarea
          aria-label={label}
          rows={4}
          value={text}
          className="rounded border border-line p-2 text-base"
          onChange={(event) => setText(event.target.value)}
        />
        <button
          type="button"
          disabled={busy || !text.trim()}
          className={primaryButton}
          onClick={() => onSubmit(text)}
        >
          {verb}
        </button>
      </div>
    </Sheet>
  );
}

function proseBlocks(lines: LineInfo[]) {
  const blocks: { id: string; text: string; line: LineInfo }[] = [];
  for (const line of lines) {
    const last = blocks.at(-1);
    if (last && last.id === line.id) last.text += `\n${line.text}`;
    else blocks.push({ id: line.id ?? "", text: line.text, line });
  }
  return blocks;
}

function DesignPolicy({ lines, onOpenImages }: { lines: LineInfo[]; onOpenImages: OpenImages }) {
  const folds = useMemo(() => lines.flatMap((line) => (line.fold ? [line.fold] : [])), [lines]);
  const { states, toggle } = useFoldStates(folds);
  return proseBlocks(lines).map(({ line, id, text }) => {
    if (line.foldParents?.some((fold) => !foldOpen(states, fold))) return null;
    return (
      <div key={id} className="px-4 py-1">
        {line.fold ? (
          <FoldHeading fold={line.fold} states={states} toggle={toggle} />
        ) : (
          <Markdown text={text} imageConversation={null} onOpenImages={onOpenImages} />
        )}
      </div>
    );
  });
}

function DesignLines({
  design,
  issue,
  tracker,
  stock,
  onOpenImages,
}: {
  design: DesignResponse;
  issue: IssueView;
  tracker: SelectionTracker;
  stock: StockSession | null;
  onOpenImages: OpenImages;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (set: ReadonlySet<string>, path: string) => {
    const next = new Set(set);
    if (!next.delete(path)) next.add(path);
    return next;
  };
  const lines = designLines(
    design,
    expanded,
    (path) => setExpanded((value) => toggle(value, path)),
    issue.stopReason,
  );
  const texts = lines.map((line) => line.text);
  const parts: { kind: "prose" | "file" | "line"; lines: [LineInfo, number][] }[] = [];
  lines.forEach((line, index) => {
    const last = parts.at(-1);
    const kind = line.designDiff ? "file" : line.markdown ? "prose" : "line";
    if (last && last.kind === kind && (kind !== "file" || !(line.kind === "heading")))
      last.lines.push([line, index]);
    else parts.push({ kind, lines: [[line, index]] });
  });
  const submission = designSubmission(design);
  return parts.map((part) => {
    const [first, firstIndex] = part.lines[0];
    if (
      part.kind === "prose" &&
      first.id?.startsWith("design-policy:") &&
      part.lines.some(([line]) => line.fold)
    )
      return (
        <DesignPolicy
          key={submission}
          lines={part.lines.map(([line]) => line)}
          onOpenImages={onOpenImages}
        />
      );
    if (part.kind === "prose")
      return proseBlocks(part.lines.map(([line]) => line)).map((block) => (
        <div key={submission + block.id} className="px-4 py-1">
          <Markdown text={block.text} imageConversation={null} onOpenImages={onOpenImages} />
        </div>
      ));
    if (part.kind === "line")
      return part.lines.map(([line, index]) =>
        line.kind === "menu" || lines[index + 1]?.kind === "menu" ? null : line.kind ===
          "heading" ? (
          <h2 key={index} className="px-4 pt-3 text-xs font-bold text-muted">
            {line.text}
          </h2>
        ) : (
          <p key={index} className="px-4 py-1 text-[14px] text-wait">
            {line.text}
          </p>
        ),
      );
    const path = first.designDiff!.path;
    const source = designSource(path, lines);
    const quote: QuoteLines = { source, texts, mode: "line" };
    const marks = quoteMarks(stock, quote);
    const shown = open.has(path);
    return (
      <section key={firstIndex} aria-label={path} className="border-t border-line">
        <button
          type="button"
          aria-expanded={shown}
          className="min-h-11 w-full px-4 text-left font-mono text-[13px] font-bold"
          onClick={() => setOpen((value) => toggle(value, path))}
        >
          {first.text}
        </button>
        {shown ? (
          <div ref={tracker.area(() => quote)} className="overflow-x-auto font-mono text-xs">
            {part.lines.slice(1).map(([line, index]) =>
              line.open ? (
                <button
                  key={index}
                  type="button"
                  className="min-h-11 px-4 font-sans text-[13px] text-accent"
                  onClick={line.open}
                >
                  {line.text.replace(/ \(.*\)$/, "")}
                </button>
              ) : line.kind === "note" ? (
                <p key={index} className="px-4 py-1 font-sans text-muted">
                  {line.text}
                </p>
              ) : (
                <DiffRow
                  key={index}
                  line={line}
                  index={index}
                  number={line.lineNumber}
                  mark={marks.get(index)}
                />
              ),
            )}
          </div>
        ) : null}
      </section>
    );
  });
}

function DesignReview({ issue, services }: { issue: IssueView; services: PhoneServices }) {
  const { navigation } = services;
  const { data, error, mutate } = useSWR(["phone-design", issue.id], () =>
    services.design.get(issue.id),
  );
  if (error)
    return (
      <>
        <TopBar title={issueTitle(issue)} onBack={navigation.back} />
        <ScreenMessage
          message={reason(error)}
          navigation={navigation}
          onReload={() => void mutate()}
        />
      </>
    );
  if (!data) return <Loading title={issueTitle(issue)} onBack={navigation.back} />;
  return <DesignReviewView issue={issue} design={data} services={services} />;
}

function DesignReviewView({
  issue,
  design,
  services,
}: {
  issue: IssueView;
  design: DesignResponse;
  services: PhoneServices;
}) {
  const { navigation } = services;
  useViewerScope(navigation.closeViewer);
  const sheet = useSyncExternalStore(navigation.subscribe, navigation.sheet) === "feedback";
  const { busy, run } = useAction(services);
  const { session, host, tracker } = usePhoneStock(
    design.designConversationId,
    services.conversations,
    services.flash.show,
    navigation,
  );
  const reviewing = design.status === "reviewing" && issue.state === "design_review";
  return (
    <>
      <TopBar title={issueTitle(issue)} onBack={navigation.back} />
      <main className="flex-1 overflow-y-auto pb-4 text-[15px]" onClick={tracker.clearOnTap}>
        <DesignLines
          design={design}
          issue={issue}
          tracker={tracker}
          stock={session}
          onOpenImages={services.navigation.openViewer}
        />
      </main>
      <SelectionBar
        tracker={tracker}
        onCompose={
          session ? (kind, quote) => session.compose(kind, issueTitle(issue), quote) : null
        }
      />
      {reviewing ? (
        <Footer>
          <button
            type="button"
            disabled={busy}
            className={secondaryButton}
            onClick={() => navigation.openSheet("feedback")}
          >
            指摘を書いて差し戻す
          </button>
          <button
            type="button"
            disabled={busy || !design.headCommit}
            className={primaryButton}
            onClick={() =>
              void run(async () => {
                await services.design.approve(issue.id, design.headCommit!);
                navigation.home();
              }, "承認できませんでした: ")
            }
          >
            承認する
          </button>
        </Footer>
      ) : null}
      <StockPromptSheet host={host} onStocked={tracker.clear} />
      {sheet ? (
        <TextSheet
          title="差し戻す指摘"
          label="差し戻す指摘"
          verb="差し戻す"
          busy={busy}
          onClose={navigation.closeSheet}
          onSubmit={(text) =>
            void run(async () => {
              await services.design.reject(issue.id, text, null);
              navigation.home();
            }, "差し戻せませんでした: ")
          }
        />
      ) : null}
    </>
  );
}

const outcomes: Record<PrCheck["outcome"], string> = {
  success: "成功",
  skipped: "飛ばした",
  failure: "失敗",
  cancelled: "取り消し",
  running: "実行中",
  queued: "待ち",
  other: "そのほか",
};

function prFileLines(file: PrFile) {
  return file.hunks.flatMap((hunk) => {
    let old = hunk.oldStart;
    let next = hunk.newStart;
    return hunk.lines.flatMap((text) => {
      const prefix = text[0];
      if (prefix !== "-" && prefix !== "+" && prefix !== " ") return [];
      const position: PrPosition =
        prefix === "-" ? { side: "old", line: old } : { side: "new", line: next };
      if (prefix !== "+") old++;
      if (prefix !== "-") next++;
      return [
        {
          kind: prefix === "-" ? "del" : prefix === "+" ? "add" : "code",
          text: text.slice(1).replaceAll(/[\r\n]/g, " "),
          position,
        },
      ];
    });
  });
}

function PrFileDiff({
  file,
  commit,
  tracker,
  stock,
}: {
  file: PrFile;
  commit: string;
  tracker: SelectionTracker;
  stock: StockSession | null;
}) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const lines = prFileLines(file);
  const shown = lines.length > 25 && !expanded ? lines.slice(0, 10) : lines;
  const quote: QuoteLines = {
    source: {
      kind: "pr_diff",
      path: file.path,
      commit,
      positions: shown.map((line) => line.position),
    },
    texts: shown.map((line) => line.text),
    mode: "line",
  };
  const marks = quoteMarks(stock, quote);
  return (
    <div className="border-b border-line">
      <button
        type="button"
        aria-expanded={open}
        className="min-h-11 w-full px-4 text-left font-mono text-[13px]"
        onClick={() => setOpen(!open)}
      >
        {`${file.path} +${file.additions} −${file.deletions}`}
      </button>
      {open ? (
        <div ref={tracker.area(() => quote)} className="overflow-x-auto font-mono text-xs">
          {file.binary ? (
            <p className="px-4 py-1 font-sans text-muted">バイナリのため差分を出しません</p>
          ) : null}
          {shown.map((line, index) => (
            <DiffRow
              key={index}
              line={line}
              index={index}
              number={line.position.line}
              mark={marks.get(index)}
            />
          ))}
          {shown.length < lines.length ? (
            <button
              type="button"
              className="min-h-11 px-4 font-sans text-[13px] text-accent"
              onClick={() => setExpanded(true)}
            >
              残り {lines.length - 10} 行
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function PrReview({ issue, services }: { issue: IssueView; services: PhoneServices }) {
  const { navigation } = services;
  const { data, error, mutate } = useSWR(["phone-pr", issue.id], () => services.pr.get(issue.id));
  if (error)
    return (
      <>
        <TopBar title={issueTitle(issue)} onBack={navigation.back} />
        <ScreenMessage
          message={reason(error)}
          navigation={navigation}
          onReload={() => void mutate()}
        />
      </>
    );
  if (!data) return <Loading title={issueTitle(issue)} onBack={navigation.back} />;
  return <PrReviewView issue={issue} pr={data} services={services} />;
}

function PrReviewView({
  issue,
  pr,
  services,
}: {
  issue: IssueView;
  pr: PrResponse;
  services: PhoneServices;
}) {
  const { navigation } = services;
  useViewerScope(navigation.closeViewer);
  const sheet = useSyncExternalStore(navigation.subscribe, navigation.sheet) === "feedback";
  const [body, setBody] = useState(false);
  const { busy, run } = useAction(services);
  const conversation = pr.implConversationId;
  const { session, host, tracker } = usePhoneStock(
    conversation,
    services.conversations,
    services.flash.show,
    navigation,
  );
  const commit = pr.pr?.headSha ?? pr.local?.headSha ?? "";
  const heading = pr.pr
    ? `PR #${pr.pr.number} ${pr.pr.title}`
    : pr.local
      ? `実装のブランチ ${pr.local.branch} と既定ブランチの差分`
      : null;
  const { data: project, error: projectError } = useSWR(
    heading ? null : ["phone-project", issue.projectId],
    () => services.issues.project(issue.projectId),
  );
  const missing = project
    ? project.usesGithub
      ? "PR はまだありません。実装が終わると、ここに差分と CI の結果が出ます"
      : issue.state === "done"
        ? "merge 済みです。変更は会話の差分で見られます"
        : "実装のブランチはまだありません"
    : null;
  const instruct = (text: string) =>
    run(async () => {
      const stockIds =
        session
          ?.snapshot()
          .items.filter((item) => item.kind === "instruction" && item.state === "stocked")
          .map((item) => item.id) ?? [];
      await services.conversations.actions.send(
        conversation!,
        { text, images: [] },
        { interrupt: false, clientMessageId: services.conversations.env.id(), stockIds },
      );
      navigation.home();
    }, "送れませんでした: ");
  return (
    <>
      <TopBar title={issueTitle(issue)} onBack={navigation.back} />
      <main className="flex-1 overflow-y-auto pb-4 text-[15px]" onClick={tracker.clearOnTap}>
        {pr.fetchError ? <p className="px-4 py-2 text-[14px] text-wait">{pr.fetchError}</p> : null}
        {heading ? (
          <h2 className="px-4 pt-3 text-[15px] font-bold">{heading}</h2>
        ) : missing ? (
          <p className="px-4 py-3 text-[14px] text-muted">{missing}</p>
        ) : projectError ? (
          <p className="px-4 py-2 text-[14px] text-wait">{reason(projectError)}</p>
        ) : null}
        {pr.source === "github" ? (
          <>
            <h3 className="px-4 pt-3 text-xs font-bold text-muted">CI</h3>
            {pr.checks.length ? (
              <ul aria-label="CI">
                {pr.checks.map((check) => (
                  <li key={check.name} className="flex gap-2 px-4 py-1 text-[14px]">
                    <span className="min-w-0 flex-1 truncate">{check.name}</span>
                    <span className={check.outcome === "failure" ? "text-wait" : "text-muted"}>
                      {outcomes[check.outcome]}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-4 py-1 text-[14px] text-muted">CI の検査はありません</p>
            )}
            <button
              type="button"
              aria-expanded={body}
              className="min-h-11 px-4 text-[14px] font-bold text-accent"
              onClick={() => setBody((current) => !current)}
            >
              PR の本文を開く
            </button>
            <div className="px-4">
              {pr.evidence.markdown ? (
                <Markdown
                  hidden={!body}
                  key={pr.pr?.url}
                  text={pr.evidence.markdown}
                  imageConversation={null}
                  onOpenImages={navigation.openViewer}
                />
              ) : body ? (
                <p className="text-[14px] text-muted">動作確認の証跡はありません</p>
              ) : null}
            </div>
          </>
        ) : null}
        {heading && pr.diffTooLarge ? (
          <p className="px-4 py-2 text-[14px] text-wait">
            差分が大きすぎて GitHub から取得できません。PC のターミナルで確かめてください
          </p>
        ) : heading && pr.files.length === 0 ? (
          <p className="px-4 py-2 text-[14px] text-muted">変更はありません</p>
        ) : null}
        {pr.files.length ? (
          <h3 className="px-4 pt-3 text-xs font-bold text-muted">
            変更したファイル {pr.files.length} 件
          </h3>
        ) : null}
        {pr.diffTooLarge ? (
          <ul aria-label="変更したファイル">
            {pr.files.map((file) => (
              <li key={file.path} className="px-4 py-2 font-mono text-[13px]">
                {`${file.path} +${file.additions} −${file.deletions}`}
              </li>
            ))}
          </ul>
        ) : (
          pr.files.map((file) => (
            <PrFileDiff
              key={file.path}
              file={file}
              commit={commit}
              tracker={tracker}
              stock={session}
            />
          ))
        )}
      </main>
      <SelectionBar
        tracker={tracker}
        onCompose={
          session ? (kind, quote) => session.compose(kind, issueTitle(issue), quote) : null
        }
      />
      {conversation || pr.waitingMergeConfirm ? (
        <Footer>
          {conversation ? (
            <button
              type="button"
              disabled={busy}
              className={secondaryButton}
              onClick={() => navigation.openSheet("feedback")}
            >
              指摘を書いて戻す
            </button>
          ) : null}
          {pr.waitingMergeConfirm && commit ? (
            <button
              type="button"
              disabled={busy}
              className={primaryButton}
              onClick={() =>
                void run(async () => {
                  await services.pr.allowMerge(issue.id, commit);
                  navigation.home();
                }, "merge を許可できませんでした: ")
              }
            >
              merge を許可する
            </button>
          ) : null}
        </Footer>
      ) : null}
      <StockPromptSheet host={host} onStocked={tracker.clear} />
      {sheet ? (
        <TextSheet
          title="戻す指摘"
          label="戻す指摘"
          verb="送る"
          busy={busy}
          onClose={navigation.closeSheet}
          onSubmit={(text) => void instruct(text)}
        />
      ) : null}
    </>
  );
}

const stopReasons = {
  usage_limit: "いま再開する",
  failed: "再開する",
} as const;

function StoppedIssue({ issue, services }: { issue: IssueView; services: PhoneServices }) {
  const { navigation } = services;
  const { busy, run } = useAction(services);
  const assigned = assignedIssueConversation(issue);
  const { data: last, error: lastError } = useSWR(
    assigned ? ["phone-stopped-last", assigned.id] : null,
    async () => {
      const store = services.conversations.store(assigned!.id);
      await store.load();
      const event = store.events.findLast((item) => item.type === "assistant_text");
      return event?.type === "assistant_text" ? event.payload.text.split("\n", 1)[0] : "";
    },
  );
  const status = inboxStatus(issue, services) ?? issue.stopDetail ?? "";
  const resume =
    issue.stopReason === "usage_limit" || issue.stopReason === "failed"
      ? stopReasons[issue.stopReason]
      : null;
  const withdrawn = issue.dependsOn.filter((dependency) => dependency.state === "withdrawn");
  return (
    <>
      <TopBar title={issueTitle(issue)} onBack={navigation.back} />
      <main className="flex-1 overflow-y-auto px-4 pb-4 text-[15px]">
        <h2 className="pt-3 text-xs font-bold text-muted">止まった理由</h2>
        <p className="font-bold text-wait">{status}</p>
        <h2 className="pt-3 text-xs font-bold text-muted">止まる前にしていたこと</h2>
        {last === undefined && lastError ? (
          <p className="text-[14px] text-wait">{reason(lastError)}</p>
        ) : (
          <p>{last ?? ""}</p>
        )}
      </main>
      <Footer>
        {issue.stopReason === "dependency_withdrawn" ? (
          withdrawn.map((dependency) => (
            <button
              key={dependency.id}
              type="button"
              className={secondaryButton}
              onClick={() => navigation.open(`/issues/${encodeURIComponent(dependency.id)}`)}
            >
              #{dependency.number} を開く
            </button>
          ))
        ) : (
          <>
            <button
              type="button"
              className={secondaryButton}
              onClick={() =>
                navigation.open(`/issues/${encodeURIComponent(issue.id)}/conversation`)
              }
            >
              会話を開く
            </button>
            {resume && assigned ? (
              <button
                type="button"
                disabled={busy}
                className={primaryButton}
                onClick={() =>
                  void run(async () => {
                    await services.conversations.actions.resume(assigned.id);
                    navigation.home();
                  }, "再開できませんでした: ")
                }
              >
                {resume}
              </button>
            ) : null}
          </>
        )}
      </Footer>
    </>
  );
}

function IssueSummary({ issue, services }: { issue: IssueView; services: PhoneServices }) {
  useViewerScope(services.navigation.closeViewer);
  const status = inboxStatus(issue, services);
  return (
    <>
      <TopBar title={issueTitle(issue)} onBack={services.navigation.back} />
      <main className="flex-1 overflow-y-auto px-4 pb-4 text-[15px]">
        <p className="pt-3 text-[13px] text-muted">
          {issueStates[issue.state]}
          {status ? ` · ${status}` : ""}
        </p>
        <Markdown
          key={issue.id}
          text={issue.body}
          imageConversation={null}
          onOpenImages={services.navigation.openViewer}
        />
      </main>
    </>
  );
}

function IssueConversation({
  issue,
  tail,
  services,
}: {
  issue: IssueView;
  tail: boolean;
  services: PhoneServices;
}) {
  const conversation = assignedIssueConversation(issue);
  if (!conversation) return <IssueSummary issue={issue} services={services} />;
  return (
    <ConversationScreen
      key={conversation.id}
      id={conversation.id}
      tail={tail}
      services={services.conversations}
      navigation={services.navigation}
      title={() => issueTitle(issue)}
    />
  );
}

export function IssueScreen({
  id,
  page,
  tail,
  services,
}: {
  id: string;
  page: IssuePage;
  tail: boolean;
  services: PhoneServices;
}) {
  const { data: issue, error } = useSWR(["phone-issue", id], () => services.issues.get(id));
  const { mutate } = useSWRConfig();
  const [watch] = useState(
    () => () =>
      services.watchIssue(id, () => {
        for (const key of ["phone-issue", "phone-design", "phone-pr"]) void mutate([key, id]);
      }),
  );
  useSyncExternalStore(watch, unchanged);
  useSyncExternalStore(services.inbox.inbox.subscribe, services.inbox.inbox.snapshot);
  if (page === "unavailable") return <UnavailableScreen navigation={services.navigation} />;
  if (error)
    return (
      <>
        <TopBar title="issue" onBack={services.navigation.back} />
        <ScreenMessage
          message={
            error instanceof IssueApiError && error.code === "not_found"
              ? notFoundMessage
              : reason(error)
          }
          navigation={services.navigation}
          onReload={services.reload}
        />
      </>
    );
  if (!issue) return <Loading title="issue" onBack={services.navigation.back} />;
  const screen = page === "state" ? issueScreen(issue) : page;
  switch (screen) {
    case "design":
      return <DesignReview issue={issue} services={services} />;
    case "diff":
      return <PrReview issue={issue} services={services} />;
    case "stopped":
      return <StoppedIssue issue={issue} services={services} />;
    case "summary":
      return <IssueSummary issue={issue} services={services} />;
    case "new":
    case "edit":
      return issue.state === "draft" ? (
        <IssueNewScreen project={issue.projectId} draft={issue} services={services} />
      ) : (
        <UnavailableScreen navigation={services.navigation} />
      );
    case "conversation":
      return <IssueConversation issue={issue} tail={tail} services={services} />;
  }
}
