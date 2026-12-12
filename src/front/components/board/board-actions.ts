import type { ColumnName, InboxCard, InboxResponse } from "../../../shared/inbox/schema";
import { firstKeys } from "../../buffer/hints";
import type { BufferController } from "../../buffer/controller";
import type { ActionContext } from "../../buffer/keymap/registry";
import { ConversationApiError } from "../../lib/conversation/api";
import { removedWorktreeNotice, type WorktreeRemoved } from "../../lib/worktree-api";

export type CardActions = {
  closeConversation: (id: string, title: string, projectId: string) => void;
  withdraw: (id: string) => Promise<{ stoppedDependents: number[] }>;
  removeWorktree: (id: string) => Promise<Pick<WorktreeRemoved, "keptBranch">>;
  forgetWorktree: (projectId: string, worktreeId: string) => void;
};

export function withdrawnNotice(stoppedDependents: number[]) {
  return `依存する ${stoppedDependents.map((number) => `#${number}`).join("、")} を停止中にしました`;
}

export function confirmWithdraw(
  controller: BufferController,
  context: ActionContext,
  issue: { id: string; label: string },
  withdraw: CardActions["withdraw"],
  reload: () => Promise<void>,
) {
  controller.confirm(`${issue.label} を取り下げて閉じますか?`, context, async () => {
    const result = await withdraw(issue.id);
    if (result.stoppedDependents.length)
      controller.notify(withdrawnNotice(result.stoppedDependents));
    await reload();
  });
}

function closedConversationNotice(controller: BufferController) {
  const list = firstKeys(controller.entries(), "normal", "conversation.list");
  const remove = firstKeys(controller.entries(), "normal", "item.delete");
  return (
    "閉じた会話です。" +
    (list && remove
      ? `消すときは、会話とスレッドの一覧 (${list}) で ${remove === "d d" ? "dd" : remove} を押します`
      : "")
  );
}

export const closedIssueNotice = (number: number) =>
  `#${number} は閉じています。スレッドに答えるか、スレッドを終えると一覧から外れます`;

function findCard(
  data: InboxResponse | null,
  key: string | undefined,
): { card: InboxCard; column: ColumnName } | undefined {
  for (const column of data?.columns ?? []) {
    const card = column.cards.find((value) => value.key === key);
    if (card) return { card, column: column.name };
  }
  return undefined;
}

export function registerCardActions(
  controller: BufferController,
  options: {
    view: string;
    data: () => InboxResponse | null;
    actions: CardActions;
    refresh: () => Promise<void>;
    reload: () => Promise<void>;
    expand: () => Promise<void>;
  },
) {
  const { view, actions } = options;
  const current = (context: ActionContext) =>
    findCard(options.data(), controller.windowLines(context.window)[context.line]?.id);
  const removeKept = async (projectId: string, worktree: { id: string; path: string }) => {
    let removed: Pick<WorktreeRemoved, "keptBranch">;
    try {
      removed = await actions.removeWorktree(worktree.id);
    } catch (error) {
      if (error instanceof ConversationApiError && error.status === 404)
        actions.forgetWorktree(projectId, worktree.id);
      await options.refresh();
      throw error;
    }
    actions.forgetWorktree(projectId, worktree.id);
    controller.notify(
      removedWorktreeNotice(worktree.path.split("/").at(-1) ?? "", removed.keptBranch),
    );
    await options.refresh();
  };
  const removers = [
    controller.registerActionInterceptor("item.delete", {
      views: [view],
      run(context) {
        const found = current(context);
        if (!found) return true;
        const { card, column } = found;
        const issue = card.issue;
        if (issue === null) {
          if (column === "done") controller.notify(closedConversationNotice(controller), "error");
          else
            actions.closeConversation(card.id, card.title.replace(/^会話: /, ""), card.project.id);
          return true;
        }
        if (issue.state !== "done" && issue.state !== "withdrawn") {
          confirmWithdraw(
            controller,
            context,
            { id: card.id, label: card.title },
            actions.withdraw,
            options.reload,
          );
          return true;
        }
        if (column !== "done") {
          controller.notify(closedIssueNotice(issue.number), "error");
          return true;
        }
        const kept = card.keptWorktree;
        if (kept === null) controller.notify(`#${issue.number} に残した worktree はありません`);
        else
          controller.confirm(
            `#${issue.number} に残した worktree ${kept.path} を消しますか?`,
            context,
            () => removeKept(card.project.id, kept),
          );
        return true;
      },
    }),
    controller.registerActionInterceptor("item.edit", {
      views: [view],
      run(context) {
        const issue = current(context)?.card;
        if (issue?.issue && issue.issue.state !== "done" && issue.issue.state !== "withdrawn")
          void controller.navigate(`/issues/${encodeURIComponent(issue.id)}/edit`);
        return true;
      },
    }),
    controller.registerActionInterceptor("board.expand", {
      views: [view],
      async run() {
        await options.expand();
        return true;
      },
    }),
  ];
  return () => removers.forEach((remove) => remove());
}
