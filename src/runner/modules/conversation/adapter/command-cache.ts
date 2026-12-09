import type { Command } from "../domain/agent-port";
export class CommandCache {
  private conversations = new Map<string, { projectId: string; commands: Command[] }>();
  private projects = new Map<string, Command[]>();
  remember(conversationId: string, projectId: string, commands: Command[]): void {
    for (const [id, remembered] of this.conversations)
      if (remembered.projectId === projectId) this.conversations.delete(id);
    this.conversations.set(conversationId, { projectId, commands });
    this.projects.set(projectId, commands);
  }
  clear(): void {
    this.conversations.clear();
    this.projects.clear();
  }
  read(conversationId: string, projectId: string): Command[] | undefined {
    return this.conversations.get(conversationId)?.commands ?? this.projects.get(projectId);
  }
}
