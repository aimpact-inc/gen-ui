import type {
  ReadResult,
  SurfaceActionEvent,
  SurfaceDiagnosticEvent,
  SurfaceOpenLinkEvent,
  SurfaceRetryEvent,
} from "nsh-gen-ui";

/**
 * Scripted async surface reader + event log for renderer integration tests.
 * Records every read, user action, block retry, link open, and diagnostic.
 */
export class ScriptedSource {
  readonly reads: string[] = [];
  readonly actions: SurfaceActionEvent[] = [];
  readonly retries: SurfaceRetryEvent[] = [];
  readonly openLinks: SurfaceOpenLinkEvent[] = [];
  readonly diagnostics: SurfaceDiagnosticEvent[] = [];
  respond: (botId: string, itemKey: string) => ReadResult;

  constructor(respond: (botId: string, itemKey: string) => ReadResult) {
    this.respond = respond;
  }

  read(botId: string, itemKey: string): Promise<ReadResult> {
    this.reads.push(itemKey);
    return Promise.resolve(this.respond(botId, itemKey));
  }

  recordAction(action: SurfaceActionEvent): void {
    this.actions.push(action);
  }

  recordRetry(retry: SurfaceRetryEvent): void {
    this.retries.push(retry);
  }

  recordOpenLink(event: SurfaceOpenLinkEvent): void {
    this.openLinks.push(event);
  }

  recordDiagnostic(diag: SurfaceDiagnosticEvent): void {
    this.diagnostics.push(diag);
  }

  readsOf(itemKey: string): number {
    return this.reads.filter((key) => key === itemKey).length;
  }
}
