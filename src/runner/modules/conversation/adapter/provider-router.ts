import { err, ok } from "neverthrow";
import type { ModelInfo, Provider } from "../../../../shared/provider";
import {
  CodexExecutionUnavailable,
  codexExecutionUnavailable,
  type AgentPort,
  type CompleteParams,
  type OpenParams,
} from "../domain/agent-port";
import type { Clock } from "../domain/clock";
import { systemClock } from "./system-clock";

const unavailable = { message: codexExecutionUnavailable };
const modelCacheMs = 10 * 60_000;
const modelTimeoutMs = 8_000;

export class ProviderRouter implements AgentPort {
  private codexModels?: { models: ModelInfo[]; expiresAt: number };
  private codexModelLoad?: ReturnType<AgentPort["models"]>;

  private readonly claude: AgentPort;
  private readonly codex: AgentPort | undefined;
  private readonly clock: Clock;

  constructor(claude: AgentPort, codex?: AgentPort, clock: Clock = systemClock) {
    this.claude = claude;
    this.codex = codex;
    this.clock = clock;
  }

  private agent(provider: Provider): AgentPort | undefined {
    return provider === "claude" ? this.claude : this.codex;
  }

  open(params: OpenParams) {
    const agent = this.agent(params.provider);
    if (!agent) throw new CodexExecutionUnavailable();
    return agent.open(params);
  }

  async fork(sessionId: string, opts: Parameters<AgentPort["fork"]>[1]) {
    return this.agent(opts.provider)?.fork(sessionId, opts) ?? err(unavailable);
  }

  async complete(params: CompleteParams) {
    return this.agent(params.provider)?.complete(params) ?? err(unavailable);
  }

  async commands(params: Parameters<AgentPort["commands"]>[0]) {
    return this.agent(params.provider)?.commands(params) ?? err(unavailable);
  }

  async models(provider: Provider) {
    if (provider === "claude") return this.claude.models(provider);
    if (!this.codex) return err(unavailable);
    if (this.codexModels && this.codexModels.expiresAt > this.clock.now())
      return ok(this.codexModels.models);
    if (!this.codexModelLoad)
      this.codexModelLoad = this.loadCodexModels(this.codex).finally(() => {
        this.codexModelLoad = undefined;
      });
    return this.codexModelLoad;
  }

  private async loadCodexModels(agent: AgentPort): ReturnType<AgentPort["models"]> {
    let cancel = () => {};
    try {
      const deadline = new Promise<never>((_resolve, reject) => {
        cancel = this.clock.setTimeout(
          () => reject(new Error("8 秒たっても届きませんでした")),
          modelTimeoutMs,
        );
      });
      const result = await Promise.race([agent.models("codex"), deadline]);
      if (result.isOk())
        this.codexModels = { models: result.value, expiresAt: this.clock.now() + modelCacheMs };
      return result;
    } catch (error) {
      return err({ message: error instanceof Error ? error.message : String(error) });
    } finally {
      cancel();
    }
  }
}
