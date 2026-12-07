import { projectFileTreeView } from "../buffer/right-window";
import { closingView } from "../components/lifecycle/ClosingWindow";
import { threadView } from "../components/lifecycle/ThreadPreview";
import { stockView } from "../components/stock/StockWindow";
import { threadListView } from "../components/stock/ThreadList";
import { stockThreadView } from "../components/stock/ThreadWindow";
import { subagentListView } from "../components/subagent/SubagentList";
import { subagentView } from "../components/subagent/SubagentWindow";
import { worktreeView } from "../components/worktree-window";
import { messagesView } from "../shell/MessagesWindow";

export const rightViews: ReadonlySet<string> = new Set([
  "recent",
  "file-tree",
  projectFileTreeView,
  "timeline",
  "timeline-task",
  "backups",
  closingView,
  threadView,
  stockView,
  threadListView,
  stockThreadView,
  subagentListView,
  subagentView,
  worktreeView,
  messagesView,
]);
