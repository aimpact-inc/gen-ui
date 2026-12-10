import type { ReadResult, RendererAction, RendererSource } from "../../../src/index.ts";

/**
 * A `RendererSource` whose reads answer from `respond`; it records every call so tests can count reads,
 * submissions and retries.
 */
export class ScriptedSource implements RendererSource {
  readonly reads: string[] = [];
  readonly actions: RendererAction[] = [];
  readonly retries: string[] = [];
  respond: (botId: string, itemKey: string) => ReadResult;
  onRetry: (itemKey: string, componentId: string) => Promise<void> = async () => {};

  constructor(respond: (botId: string, itemKey: string) => ReadResult) {
    this.respond = respond;
  }

  read(botId: string, itemKey: string): Promise<ReadResult> {
    this.reads.push(itemKey);
    return Promise.resolve(this.respond(botId, itemKey));
  }

  act(action: RendererAction): Promise<void> {
    this.actions.push(action);
    return Promise.resolve();
  }

  retryBlock(itemKey: string, componentId: string): Promise<void> {
    this.retries.push(`${itemKey}#${componentId}`);
    return this.onRetry(itemKey, componentId);
  }

  readsOf(itemKey: string): number {
    return this.reads.filter((key) => key === itemKey).length;
  }
}
