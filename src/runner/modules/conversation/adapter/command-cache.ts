import type { Provider } from "../../../../shared/provider";
import type { Command } from "../domain/agent-port";
export class CommandCache {
  private conversations = new Map<string, { projectKey: string; commands: Command[] }>();
  private projects = new Map<string, Command[]>();
  remember(
    conversationId: string,
    projectId: string,
    provider: Provider,
    commands: Command[],
  ): void {
    const projectKey = `${provider}:${projectId}`;
    for (const [id, remembered] of this.conversations)
      if (remembered.projectKey === projectKey) this.conversations.delete(id);
    this.conversations.set(conversationId, { projectKey, commands });
    this.projects.set(projectKey, commands);
  }
  clear(): void {
    this.conversations.clear();
    this.projects.clear();
  }
  read(conversationId: string, projectId: string, provider: Provider): Command[] | undefined {
    return (
      this.conversations.get(conversationId)?.commands ??
      this.projects.get(`${provider}:${projectId}`)
    );
  }
}
