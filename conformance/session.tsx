import { ConformanceBridge } from "gen-ui-conformance/native";
import { validateAgentToRendererBatch, type ExtraCatalogEntry } from "./harness.ts";

/**
 * One conformance case's session over the native Rust A2UI v1.0 conformance module
 * (`gen-ui-core` + `gen-ui-nsh`), enforcing strict v1.0 wire batch validation before
 * delegating incremental messages, actions, and state snapshots to Rust.
 */
export class ConformanceSession {
  readonly id: string;

  constructor(options: {
    readonly basicCatalogDoc: Record<string, unknown>;
    readonly extraCatalogs: readonly ExtraCatalogEntry[];
    readonly strictMode?: boolean;
  }) {
    this.id = ConformanceBridge.createSession(
      options.basicCatalogDoc,
      [...options.extraCatalogs],
      options.strictMode ?? true,
    );
  }

  clearStepBuffers(): void {
    ConformanceBridge.clearStepBuffers(this.id);
  }

  processMessages(batch: unknown): void {
    const validated = validateAgentToRendererBatch(batch);
    if (!validated.ok) {
      ConformanceBridge.recordErrors(
        this.id,
        validated.errors.map((e) => ({ ...e })),
      );
      return;
    }
    ConformanceBridge.processMessages(this.id, validated.messages);
  }

  async programmaticInvoke(componentId: string, userActivation = false): Promise<void> {
    await ConformanceBridge.programmaticInvoke(this.id, componentId, userActivation);
  }

  unmount(): void {
    ConformanceBridge.unmountSurface(this.id);
  }

  async snapshotState(disposedCheckIds: readonly string[] = []): Promise<Record<string, unknown>> {
    return (await ConformanceBridge.snapshotState(this.id, [...disposedCheckIds])) as Record<string, unknown>;
  }

  dispose(): void {
    ConformanceBridge.disposeSession(this.id);
  }
}
