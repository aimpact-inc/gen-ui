import type {
  CreateSurfaceMessage,
  ItemProjection,
  ReadResult,
  UpgradeRequiredRead,
} from "./types.ts";

/** Async Host reader kept strictly in the application controller (never inside Rust `<GenUiSurface>`). */
export type SurfaceReader = (botId: string, itemKey: string) => Promise<ReadResult>;

export type ControllerLifecycleEvent =
  | { readonly type: "read"; readonly itemKey: string; readonly projectionRev: number }
  | { readonly type: "mounted"; readonly itemKey: string; readonly surfaceId: string; readonly rev: number }
  | { readonly type: "staleDropped"; readonly itemKey: string; readonly rev?: number; readonly projectionRev: number }
  | { readonly type: "upgradeRequired"; readonly itemKey: string; readonly reason: string }
  | { readonly type: "readError"; readonly itemKey: string; readonly message: string }
  | { readonly type: "unmounted"; readonly itemKey: string; readonly surfaceId?: string };

export interface SurfaceControllerOptions {
  readonly botId: string;
  readonly itemKey: string;
  readonly read: SurfaceReader;
  readonly onLifecycle?: (event: ControllerLifecycleEvent) => void;
}

export interface ControllerSnapshot {
  readonly rev: number | null;
  readonly surfaceId: string | null;
  readonly surface: CreateSurfaceMessage | null;
  readonly upgradeRequired: UpgradeRequiredRead | null;
  readonly projection: ItemProjection | null;
  readonly readsInFlight: readonly number[];
}

/**
 * Pure TypeScript stale-response & revision controller for one generative UI item (ADR-0001 D4).
 *
 * Drives async Host `read(botId, itemKey)` outside Rust `<GenUiSurface>`, discards out-of-order
 * or stale completions without re-read loops, and hands committed `surface` + independent
 * `projection` down as pure reactive inputs.
 */
export class SurfaceItemController {
  readonly botId: string;
  readonly itemKey: string;
  readonly #read: SurfaceReader;
  readonly #onLifecycle?: (event: ControllerLifecycleEvent) => void;
  readonly #listeners = new Set<() => void>();

  #mounted: { readonly rev: number; readonly surfaceId: string; readonly surface: CreateSurfaceMessage } | null = null;
  #upgradeRequired: UpgradeRequiredRead | null = null;
  #projection: ItemProjection | null = null;
  #handledProjectionRev: number | null = null;
  #latestProjectionRev: number | null = null;
  readonly #inFlight = new Set<number>();
  #generation = 0;

  constructor(options: SurfaceControllerOptions) {
    this.botId = options.botId;
    this.itemKey = options.itemKey;
    this.#read = options.read;
    this.#onLifecycle = options.onLifecycle;
  }

  get snapshot(): ControllerSnapshot {
    return {
      rev: this.#mounted?.rev ?? null,
      surfaceId: this.#mounted?.surfaceId ?? null,
      surface: this.#mounted?.surface ?? null,
      upgradeRequired: this.#upgradeRequired,
      projection: this.#projection,
      readsInFlight: Array.from(this.#inFlight).sort((a, b) => a - b),
    };
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Feeds the latest item projection. Initiates a read only when `projection.rev` is strictly
   * newer than every mounted, handled, or in-flight revision. Updates to `acceptedActions` at
   * the same `rev` notify subscribers without issuing a read or remounting the surface.
   */
  setProjection(projection: ItemProjection): void {
    const prev = this.#projection;
    this.#projection = projection;
    if (prev?.acceptedActions !== projection.acceptedActions || prev?.rev !== projection.rev) {
      this.#notify();
    }

    const projectionRev = projection.rev;
    if (this.#latestProjectionRev === null || projectionRev > this.#latestProjectionRev) {
      this.#latestProjectionRev = projectionRev;
    }
    if (this.#mounted && this.#mounted.rev >= projectionRev) return;
    if (this.#handledProjectionRev !== null && this.#handledProjectionRev >= projectionRev) return;
    for (const rev of this.#inFlight) {
      if (rev >= projectionRev) return;
    }

    this.#inFlight.add(projectionRev);
    this.#onLifecycle?.({ type: "read", itemKey: this.itemKey, projectionRev });
    const generation = this.#generation;

    this.#read(this.botId, this.itemKey).then(
      (result) => {
        if (generation === this.#generation) {
          this.#apply(result, projectionRev);
        }
      },
      (error: unknown) => {
        if (generation !== this.#generation) return;
        this.#inFlight.delete(projectionRev);
        const message = error instanceof Error ? error.message : String(error);
        this.#onLifecycle?.({ type: "readError", itemKey: this.itemKey, message });
        this.#notify();
      },
    );
  }

  /** Resets mount state and invalidates in-flight reads; external `ReaderStateStore` is untouched. */
  unmount(): void {
    const previousSurfaceId = this.#mounted?.surfaceId;
    this.#generation += 1;
    this.#inFlight.clear();
    this.#handledProjectionRev = null;
    this.#latestProjectionRev = null;
    this.#mounted = null;
    this.#upgradeRequired = null;
    this.#onLifecycle?.({ type: "unmounted", itemKey: this.itemKey, surfaceId: previousSurfaceId });
    this.#notify();
  }

  #apply(result: ReadResult, projectionRev: number): void {
    this.#inFlight.delete(projectionRev);

    // Discard completions superseded by a newer projection revision.
    if (this.#latestProjectionRev !== null && projectionRev < this.#latestProjectionRev) {
      this.#onLifecycle?.({
        type: "staleDropped",
        itemKey: this.itemKey,
        rev: result.kind === "surface" ? result.rev : undefined,
        projectionRev,
      });
      this.#notify();
      return;
    }

    if (result.kind === "upgrade_required") {
      this.#handledProjectionRev = projectionRev;
      this.#mounted = null;
      this.#upgradeRequired = result;
      this.#onLifecycle?.({ type: "upgradeRequired", itemKey: this.itemKey, reason: result.reason });
      this.#notify();
      return;
    }

    // Discard surface snapshots older than the projection or not newer than the mounted rev.
    if (result.rev < projectionRev || (this.#mounted && result.rev <= this.#mounted.rev)) {
      this.#handledProjectionRev = projectionRev;
      this.#onLifecycle?.({
        type: "staleDropped",
        itemKey: this.itemKey,
        rev: result.rev,
        projectionRev,
      });
      this.#notify();
      return;
    }

    const surfaceId = result.createSurface.createSurface.surfaceId;
    this.#handledProjectionRev = Math.max(projectionRev, result.rev);
    this.#upgradeRequired = null;
    this.#mounted = {
      rev: result.rev,
      surfaceId,
      surface: result.createSurface,
    };
    this.#onLifecycle?.({ type: "mounted", itemKey: this.itemKey, surfaceId, rev: result.rev });
    this.#notify();
  }

  #notify(): void {
    for (const listener of this.#listeners) {
      listener();
    }
  }
}

export function createSurfaceController(options: SurfaceControllerOptions): SurfaceItemController {
  return new SurfaceItemController(options);
}
