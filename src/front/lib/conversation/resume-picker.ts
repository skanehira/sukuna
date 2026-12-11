import type { ReactNode } from "react";
import { cliOpenConflictSchema, type CliWorkspace } from "../../../shared/conversation/cli-session";
import { formatElapsed } from "../../../shared/inbox/elapsed";
import type { Provider } from "../../../shared/provider";
import type { BufferController, FeatureModal } from "../../buffer/controller";
import { eventKey } from "../../buffer/keymap/notation";
import { bufferDisclosure } from "../../buffer/line";
import { conversationStatus, conversationUrl } from "../lifecycle/rows";
import { ConversationApiError } from "./api";
import { stepCliImport, type CliImportEvent, type CliImportState } from "./import-cli-transition";
import type { ResumeApi, ResumePreview } from "./resume-api";
import { searchResumeCandidates } from "./resume-search";
import {
  initialResume,
  isResumeRequest,
  stepResume,
  type ResumeEvent,
  type ResumeSlot,
} from "./resume-transition";
import type { StartProject } from "./start-modal";

export const sourceNames = { sukuna: "Sukuna", claude: "Claude Code", codex: "Codex CLI" };
export const sources = ["sukuna", "claude", "codex"] as const;
type Source = (typeof sources)[number];
export type ResumeCandidate = {
  id: string;
  title: string;
  source?: Source;
  lastActivityAt?: number;
  status?: string;
};
type Worktree = Awaited<ReturnType<ResumeApi["workspaces"]>>[number];
type ListState = "loading" | "ready" | "failed";
type View = {
  project: StartProject | null;
  query: string;
  candidates: ResumeCandidate[];
  selected: ResumeCandidate | undefined;
  count: number;
  now: number;
  load: Partial<Record<ResumeSlot, ListState>>;
  preview: ResumePreview | null;
  previewKey: number;
  problem: string | null;
  retryAttempt?: { id: string; message: string };
  importState: CliImportState;
  worktrees: Worktree[];
};
const noTitle = "(題名なし)";
const candidateKey = ({ id, source }: ResumeCandidate) => `${source ?? "project"}:${id}`;
const currentMessage = (error: unknown) =>
  error instanceof Error ? error.message : "CLI の会話を引き継げませんでした。";

export class ResumePicker {
  private readonly controller: BufferController;
  private readonly api: ResumeApi;
  private readonly now: () => number;
  readonly modal: FeatureModal;
  private machine = initialResume;
  private readonly watches = new Set<() => void>();
  private readonly requests = new Map<ResumeSlot, AbortController>();
  private readonly sourceCursors: Partial<Record<Provider, string | null>> = {};
  private readonly all: Partial<Record<Source | "projects", ResumeCandidate[]>> = {};
  private readonly removed = new Set<string>();
  private stop: (() => void) | undefined;
  private nextRequest = 0;
  private state: View;
  search: HTMLInputElement | null = null;
  workspaceDefault: HTMLButtonElement | null = null;
  dialog: HTMLElement | null = null;
  previewPane: HTMLDivElement | null = null;

  constructor(
    controller: BufferController,
    api: ResumeApi,
    now: () => number,
    project: StartProject | null,
    view: (picker: ResumePicker) => ReactNode,
  ) {
    this.controller = controller;
    this.api = api;
    this.now = now;
    this.state = {
      project,
      query: "",
      candidates: [],
      selected: undefined,
      count: 0,
      now: now(),
      load: {},
      preview: null,
      previewKey: 0,
      problem: null,
      importState: "idle",
      worktrees: [],
    };
    this.modal = { content: view(this), receiveKey: this.receiveKey };
  }
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.watches.add(listener);
    return () => {
      this.watches.delete(listener);
    };
  };
  private set(patch: Partial<View>) {
    this.state = { ...this.state, ...patch };
    this.watches.forEach((listener) => listener());
  }
  private step(event: ResumeEvent) {
    const { state, effects } = stepResume(this.machine, event);
    this.machine = state;
    if (effects.includes("abort")) {
      this.requests.forEach((request) => request.abort());
      this.requests.clear();
    }
    if (effects.includes("listProjects")) void this.loadProjects();
    if (effects.includes("listConversations")) this.loadConversations();
    return effects;
  }
  private importStep(event: CliImportEvent) {
    const result = stepCliImport(this.state.importState, event);
    if (this.state.importState !== result.state) {
      this.set({ importState: result.state });
      this.controller.setModalInsert(this.modal, result.state === "idle");
    }
    return result.effect;
  }
  open() {
    if (!this.controller.openModal(this.modal)) return;
    this.stop = this.controller.subscribe(() => {
      if (this.controller.snapshot().modal !== this.modal) this.dismiss("navigate");
    });
    this.controller.setModalInsert(this.modal, true);
    this.step({ kind: "open", project: this.state.project !== null });
  }
  close = () => this.dismiss("close");
  backdrop = () => this.dismiss("backdrop");
  private dismiss(reason: "close" | "backdrop" | "navigate") {
    const effect = this.importStep(reason);
    if (effect === "back") {
      this.requests.get("workspaces")?.abort();
      this.set({ problem: this.state.retryAttempt?.message ?? null });
      return;
    }
    this.stop?.();
    this.stop = undefined;
    const effects = this.step({ kind: reason === "navigate" ? "navigate" : "close" });
    if (effects.includes("restore")) this.controller.closeModal(this.modal);
  }
  private async navigate(id: string) {
    this.stop?.();
    this.stop = undefined;
    this.step({ kind: "navigate" });
    this.controller.closeModal(this.modal, false);
    await this.controller.navigate(conversationUrl(id));
  }

  private setLoad(slot: ResumeSlot, value: ListState) {
    this.set({ load: { ...this.state.load, [slot]: value } });
  }
  private async read<T>(
    slot: ResumeSlot,
    operation: (signal: AbortSignal) => Promise<T>,
    success: (value: T) => void,
    failed?: (error: unknown) => void,
  ) {
    this.requests.get(slot)?.abort();
    const request = new AbortController();
    const id = ++this.nextRequest;
    this.requests.set(slot, request);
    if (this.step({ kind: "request", slot, id }).includes("loading")) this.setLoad(slot, "loading");
    const current = () => !request.signal.aborted && isResumeRequest(this.machine, slot, id);
    try {
      const value = await operation(request.signal);
      if (current() && this.step({ kind: "response", slot, id }).includes("accept")) {
        this.setLoad(slot, "ready");
        success(value);
      }
    } catch (error) {
      if (current() && this.step({ kind: "failure", slot, id }).includes("showFailure")) {
        this.setLoad(slot, "failed");
        failed?.(error);
      }
    } finally {
      if (this.requests.get(slot) === request) this.requests.delete(slot);
    }
  }

  private setProject(project: StartProject | null, problem: string | null = null) {
    for (const source of sources) delete this.all[source];
    delete this.all.projects;
    for (const source of ["claude", "codex"] as const) delete this.sourceCursors[source];
    this.removed.clear();
    this.set({
      project,
      query: "",
      candidates: [],
      selected: undefined,
      count: 0,
      now: this.now(),
      preview: null,
      load: {},
      problem,
      retryAttempt: undefined,
      worktrees: [],
    });
    this.step({ kind: "chooseProject", project: project !== null });
  }
  chooseProject = () => this.setProject(null);
  private projectMissing = (error: unknown) => {
    if (error instanceof ConversationApiError && error.status === 404) {
      this.importStep("navigate");
      this.setProject(null, "プロジェクトが見つかりません");
    }
  };
  private loadProjects() {
    return this.read(
      "projects",
      (signal) => this.api.projects(signal),
      (projects) => {
        this.all.projects = projects.map(({ id, name }) => ({ id, title: name }));
        this.refreshCandidates();
      },
    );
  }
  private loadConversations() {
    void this.loadSukuna();
    for (const provider of ["claude", "codex"] as const) void this.loadCli(provider);
  }
  private loadSukuna() {
    const project = this.state.project!;
    return this.read(
      "sukuna",
      (signal) => this.api.listSukuna(project.id, signal),
      ({ conversations }) => {
        this.all.sukuna = conversations.map((row) => ({
          id: row.id,
          title: row.title || noTitle,
          source: "sukuna",
          status: conversationStatus(row),
          lastActivityAt: row.lastActivityAt,
        }));
        this.refreshCandidates();
      },
      this.projectMissing,
    );
  }
  private loadCli(provider: Provider) {
    const project = this.state.project!;
    return this.read(
      provider,
      async (signal) => {
        let cursor = this.sourceCursors[provider] ?? null;
        const seen = new Set<string | null>();
        do {
          seen.add(cursor);
          const page = await this.api.listCli(project.id, provider, cursor, signal);
          signal.throwIfAborted();
          const combined = new Map(
            (this.all[provider] ?? []).map((candidate) => [candidate.id, candidate]),
          );
          for (const row of page.sessions)
            combined.set(row.id, { ...row, title: row.title || noTitle, source: provider });
          this.all[provider] = [...combined.values()];
          cursor = page.nextCursor;
          this.sourceCursors[provider] = cursor;
          this.refreshCandidates();
          if (seen.has(cursor) && cursor !== null)
            throw new Error("CLI の候補のページが進みませんでした。");
        } while (cursor !== null);
      },
      () => {},
      this.projectMissing,
    );
  }
  private refreshCandidates(reset = false, allowAuto = true) {
    const all = this.state.project
      ? sources
          .flatMap((source) => this.all[source] ?? [])
          .filter((candidate) => !this.removed.has(candidateKey(candidate)))
          .sort((a, b) => b.lastActivityAt! - a.lastActivityAt!)
      : (this.all.projects ?? []);
    const candidates = searchResumeCandidates(all, this.state.query);
    const selected = this.state.selected;
    const kept =
      !reset &&
      selected &&
      candidates.find((candidate) => candidateKey(candidate) === candidateKey(selected));
    const canSelectFirst = allowAuto && (!this.state.project || !this.state.problem);
    const next = kept || (canSelectFirst ? candidates[0] : undefined);
    this.set({ candidates, count: all.length, selected: next });
    if (next && (!selected || candidateKey(selected) !== candidateKey(next)))
      this.loadPreview(next);
  }

  input = (query: string) => {
    if (this.state.importState !== "idle") return;
    this.set({ query, problem: null, retryAttempt: undefined });
    this.refreshCandidates(true);
    if (!this.state.selected) this.clearPreview();
  };
  pick = (candidate: ResumeCandidate) => {
    if (this.state.importState !== "idle") return;
    if (candidate.source === undefined) {
      this.setProject({ id: candidate.id, name: candidate.title });
      return;
    }
    this.selectCandidate(candidate);
  };
  private selectCandidate(candidate: ResumeCandidate) {
    this.search?.focus();
    if (candidate === this.state.selected) return;
    this.set({ selected: candidate, problem: null, retryAttempt: undefined });
    if (candidate.source !== undefined) this.loadPreview(candidate);
  }
  private clearPreview() {
    this.requests.get("preview")?.abort();
    this.set({ preview: null });
    this.setLoad("preview", "ready");
  }
  private loadPreview(candidate: ResumeCandidate) {
    if (!candidate.source || !this.state.project) return;
    const { id, source } = candidate;
    const project = this.state.project.id;
    this.set({ preview: null, previewKey: this.state.previewKey + 1 });
    void this.read(
      "preview",
      (signal) =>
        source === "sukuna"
          ? this.api.previewSukuna(id, signal)
          : this.api.previewCli(project, source, id, signal),
      (preview) => this.set({ preview }),
      (error) => {
        if (!(error instanceof ConversationApiError) || error.status !== 404) return;
        this.removed.add(candidateKey(candidate));
        this.set({ selected: undefined, problem: "会話が見つかりません" });
        this.refreshCandidates(false, false);
        this.setLoad("preview", "ready");
        if (source === "sukuna") void this.loadSukuna();
        else {
          delete this.sourceCursors[source];
          void this.loadCli(source);
        }
      },
    );
  }
  retry = (slot: ResumeSlot) => {
    (slot === "workspaces" ? this.workspaceDefault : this.search)?.focus();
    if (slot === "projects") void this.loadProjects();
    else if (slot === "sukuna") void this.loadSukuna();
    else if (slot === "claude" || slot === "codex") void this.loadCli(slot);
    else if (slot === "preview" && this.state.selected) this.loadPreview(this.state.selected);
    else if (slot === "workspaces") this.loadWorkspaces();
  };

  get canOpen() {
    const { selected, importState, load, retryAttempt } = this.state;
    return (
      !!selected &&
      !retryAttempt &&
      importState === "idle" &&
      (!selected.source || selected.source === "sukuna" || load.preview === "ready")
    );
  }
  confirm = () => {
    const candidate = this.state.selected;
    if (!candidate || !this.canOpen) return;
    switch (candidate.source) {
      case undefined:
        this.pick(candidate);
        break;
      case "sukuna":
        void this.navigate(candidate.id);
        break;
      default:
        void this.openCli(candidate, "open");
    }
  };
  chooseWorkspace = (workspace: CliWorkspace) => {
    if (this.state.selected) void this.openCli(this.state.selected, "send", workspace);
  };
  retryFork = () => {
    if (this.state.selected) void this.openCli(this.state.selected, "open");
  };
  private loadWorkspaces() {
    const project = this.state.project!;
    void this.read(
      "workspaces",
      (signal) => this.api.workspaces(project.id, signal),
      (worktrees) =>
        this.set({
          worktrees: worktrees.filter((tree) => tree.origin === "user" && !tree.missing),
        }),
      this.projectMissing,
    );
  }
  private async openCli(
    candidate: ResumeCandidate,
    action: "open" | "send",
    workspace?: CliWorkspace,
  ) {
    const { source, id } = candidate;
    const { project, retryAttempt } = this.state;
    if (!project || source === undefined || source === "sukuna") return;
    this.search?.focus();
    if (this.importStep(action) !== "send") return;
    this.set({ problem: null });
    try {
      const { conversationId } = await this.api.openCli(project.id, source, id, {
        workspace,
        retryUnknownAttemptId: retryAttempt?.id,
      });
      const result = this.importStep("success");
      if (result === "navigate") await this.navigate(conversationId);
      if (result === "notifySuccess") this.controller.notify("CLI の会話を引き継ぎました");
    } catch (error) {
      const details =
        error instanceof ConversationApiError && error.status === 409
          ? cliOpenConflictSchema.safeParse(error.details).data
          : undefined;
      const result = this.importStep(
        details?.reason === "workspace_required" ? "workspaceRequired" : "failure",
      );
      if (result === "chooseWorkspace") {
        this.set({ worktrees: [] });
        this.loadWorkspaces();
      }
      if (result === "showFailure") {
        const message = currentMessage(error);
        this.set({
          problem: message,
          retryAttempt:
            details?.reason === "fork_outcome_unknown"
              ? { id: details.attemptId, message }
              : undefined,
        });
      }
      if (result === "notifyFailure") this.controller.notify(currentMessage(error), "error");
    }
  }

  meta = (row: ResumeCandidate) =>
    row.source
      ? [
          sourceNames[row.source],
          row.status,
          formatElapsed(row.lastActivityAt!, { now: () => this.state.now }),
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
  private moveFocus(backwards: boolean) {
    const elements = [
      ...(this.dialog?.querySelectorAll<HTMLElement>(
        `input,button:not(:disabled),${bufferDisclosure}`,
      ) ?? []),
    ];
    const at = elements.indexOf(this.dialog?.ownerDocument.activeElement as HTMLElement);
    const next =
      at < 0
        ? backwards
          ? elements.length - 1
          : 0
        : (at + (backwards ? -1 : 1) + elements.length) % elements.length;
    elements[next]?.focus();
  }
  private receiveKey = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    const key = eventKey(event);
    if (key === "<Esc>" || (event.ctrlKey && event.key === "[")) {
      event.preventDefault();
      this.close();
      return;
    }
    if (key === "<Tab>" || key === "<S-Tab>") {
      event.preventDefault();
      this.moveFocus(event.shiftKey);
      return;
    }
    if (key === "<CR>" && event.repeat) {
      event.preventDefault();
      return;
    }
    if (
      (key === "<CR>" || event.key === " ") &&
      event.target instanceof HTMLElement &&
      event.target.matches(bufferDisclosure)
    ) {
      event.preventDefault();
      event.target.click();
      return;
    }
    if (this.state.importState === "workspace") return;
    if (event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      const scroller = this.previewPane?.querySelector(".cm-scroller");
      scroller?.scrollBy({ top: scroller.clientHeight * (event.key === "PageUp" ? -1 : 1) });
      return;
    }
    if (this.state.importState === "pending") return;
    const down = key === "<Down>" || key === "<C-n>";
    if (down || key === "<Up>" || key === "<C-p>") {
      event.preventDefault();
      const { candidates, selected } = this.state;
      const at = selected ? candidates.indexOf(selected) : -1;
      const index =
        at < 0
          ? down
            ? 0
            : candidates.length - 1
          : (at + (down ? 1 : -1) + candidates.length) % candidates.length;
      if (candidates[index]) this.selectCandidate(candidates[index]);
    } else if (key === "<CR>" && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      this.confirm();
    }
  };
}
