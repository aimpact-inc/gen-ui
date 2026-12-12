import type { CatalogRegistry } from "../registry/index.ts";
import { ReaderStateStore } from "../reader-state/index.ts";
import type { ActionPayload, DataModel } from "./core/types.ts";
import { SurfaceRuntime } from "./runtime.ts";
import type {
  AcceptedAction,
  DiagnosticsSink,
  ItemProjection,
  ReadResult,
  RendererSource,
  UpgradeRequiredRead,
} from "./types.ts";

export interface RendererOptions {
  readonly registry: CatalogRegistry;
  readonly source: RendererSource;
  /** Whether the Host enabled the binding profile: then `/bindings` and `/status` are read-only here. */
  readonly profile: boolean;
  /** Receives renderer and A2UI errors. They never reach the model. */
  readonly diagnostics: DiagnosticsSink;
  readonly readerState?: ReaderStateStore;
  /** Observes the surface lifecycle of every item. */
  readonly onLifecycle?: (event: LifecycleEvent) => void;
}

export type LifecycleEvent =
  | { readonly type: "read"; readonly itemKey: string; readonly projectionRev: number }
  | { readonly type: "createSurface"; readonly itemKey: string; readonly surfaceId: string; readonly rev: number }
  | { readonly type: "deleteSurface"; readonly itemKey: string; readonly surfaceId: string }
  | { readonly type: "staleDropped"; readonly itemKey: string; readonly rev?: number; readonly projectionRev: number }
  | { readonly type: "upgradeRequired"; readonly itemKey: string; readonly reason: string };

/** One renderer: the catalogs it supports, its source, the profile switch and the reader state of its items. */
export class GenUiRenderer {
  readonly registry: CatalogRegistry;
  readonly source: RendererSource;
  readonly profile: boolean;
  readonly runtime: SurfaceRuntime;
  readonly readerState: ReaderStateStore;
  readonly diagnostics: DiagnosticsSink;
  readonly #onLifecycle: ((event: LifecycleEvent) => void) | undefined;
  readonly #itemsBySurface = new Map<string, ItemController>();

  constructor(options: RendererOptions) {
    this.registry = options.registry;
    this.source = options.source;
    this.profile = options.profile;
    this.diagnostics = options.diagnostics;
    this.readerState = options.readerState ?? new ReaderStateStore();
    this.#onLifecycle = options.onLifecycle;
    this.runtime = new SurfaceRuntime({
      registry: options.registry,
      profile: options.profile,
      diagnostics: options.diagnostics,
      onAction: (action) => this.#act(action),
    });
  }

  /** The `catalogId`s this renderer declares to the Host. */
  supportedCatalogIds(): readonly string[] {
    return this.registry.supportedCatalogIds();
  }

  /** A controller for one item; call `unmount()` when the item leaves the screen. */
  item(botId: string, itemKey: string): ItemController {
    return new ItemController(this, botId, itemKey, {
      emit: (event) => this.#onLifecycle?.(event),
      bind: (surfaceId, item) => {
        if (item) this.#itemsBySurface.set(surfaceId, item);
        else this.#itemsBySurface.delete(surfaceId);
      },
    });
  }

  #act(action: ActionPayload): void {
    const item = this.#itemsBySurface.get(action.surfaceId);
    const mounted = item?.mounted;
    if (!item || !mounted) return;
    const rec = action as unknown as { name: string; sourceComponentId: string; context?: Record<string, unknown> };
    this.source
      .act({
        botId: item.botId,
        itemKey: item.itemKey,
        rev: mounted.rev,
        surfaceId: mounted.surfaceId,
        name: rec.name,
        sourceComponentId: rec.sourceComponentId,
        context: rec.context ?? {},
      })
      .catch((error: unknown) =>
        this.diagnostics({ kind: "source_error", operation: "act", itemKey: item.itemKey, message: messageOf(error) }),
      );
  }
}

interface ItemHooks {
  readonly emit: (event: LifecycleEvent) => void;
  readonly bind: (surfaceId: string, item: ItemController | null) => void;
}

/**
 * The surface lifecycle of one item (ADR-068 D2): A2UI `surfaceId` `<itemId>.r<rev>`, reads driven by the item
 * projection, only newer revisions mounted, the previous surface deleted after the new one renders.
 */
export class ItemController {
  readonly botId: string;
  readonly itemKey: string;
  readonly #renderer: GenUiRenderer;
  readonly #hooks: ItemHooks;
  readonly #listeners = new Set<() => void>();
  #mounted: { readonly rev: number; readonly surfaceId: string } | null = null;
  #upgradeRequired: UpgradeRequiredRead | null = null;
  #acceptedActions: readonly AcceptedAction[] = [];
  /** Highest projection revision whose read result was applied; reset on unmount. */
  #handledProjectionRev: number | null = null;
  /** Highest projection revision observed; a completion for an older one is superseded. Reset on unmount. */
  #latestProjectionRev: number | null = null;
  readonly #inFlight = new Set<number>();
  /** Bumped on unmount so a read that settles afterwards is ignored. */
  #generation = 0;

  constructor(renderer: GenUiRenderer, botId: string, itemKey: string, hooks: ItemHooks) {
    this.#renderer = renderer;
    this.botId = botId;
    this.itemKey = itemKey;
    this.#hooks = hooks;
  }

  get mounted(): { readonly rev: number; readonly surfaceId: string } | null {
    return this.#mounted;
  }

  get upgradeRequired(): UpgradeRequiredRead | null {
    return this.#upgradeRequired;
  }

  get acceptedActions(): readonly AcceptedAction[] {
    return this.#acceptedActions;
  }

  /** Projection revisions whose read has not settled yet. */
  get readsInFlight(): readonly number[] {
    return Array.from(this.#inFlight).sort((a, b) => a - b);
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Takes the item projection. Reads only for a revision newer than every mounted, handled or in-flight one,
   * so a dropped stale result is re-read once the projection advances and never in a loop.
   */
  setProjection(projection: ItemProjection): void {
    if (projection.acceptedActions !== this.#acceptedActions) {
      this.#acceptedActions = projection.acceptedActions;
      this.#notify();
    }
    const projectionRev = projection.rev;
    if (this.#latestProjectionRev === null || projectionRev > this.#latestProjectionRev) this.#latestProjectionRev = projectionRev;
    if (this.#mounted && this.#mounted.rev >= projectionRev) return;
    if (this.#handledProjectionRev !== null && this.#handledProjectionRev >= projectionRev) return;
    for (const rev of this.#inFlight) if (rev >= projectionRev) return;
    this.#inFlight.add(projectionRev);
    this.#hooks.emit({ type: "read", itemKey: this.itemKey, projectionRev });
    const generation = this.#generation;
    this.#renderer.source.read(this.botId, this.itemKey).then(
      (result) => {
        if (generation === this.#generation) this.#apply(result, projectionRev);
      },
      (error: unknown) => {
        if (generation !== this.#generation) return;
        this.#inFlight.delete(projectionRev);
        this.#renderer.diagnostics({ kind: "source_error", operation: "read", itemKey: this.itemKey, message: messageOf(error) });
      },
    );
  }

  /** Asks the Host to retry one block of this item. */
  retryBlock(componentId: string): void {
    this.#renderer.source.retryBlock(this.itemKey, componentId).catch((error: unknown) =>
      this.#renderer.diagnostics({ kind: "source_error", operation: "retryBlock", itemKey: this.itemKey, message: messageOf(error) }),
    );
  }

  /** Deletes the mounted surface; a later projection mounts it again. */
  unmount(): void {
    this.#generation += 1;
    this.#inFlight.clear();
    this.#handledProjectionRev = null;
    this.#latestProjectionRev = null;
    this.#upgradeRequired = null;
    const mounted = this.#mounted;
    this.#mounted = null;
    if (mounted) {
      this.#hooks.bind(mounted.surfaceId, null);
      this.#renderer.runtime.deleteSurface(mounted.surfaceId);
      this.#hooks.emit({ type: "deleteSurface", itemKey: this.itemKey, surfaceId: mounted.surfaceId });
    }
    this.#notify();
  }

  #apply(result: ReadResult, projectionRev: number): void {
    this.#inFlight.delete(projectionRev);
    // A completion for a projection older than the latest one observed is superseded, whatever order reads settle
    // in: the read for the latest projection is pending or already applied.
    if (this.#latestProjectionRev !== null && projectionRev < this.#latestProjectionRev) {
      this.#hooks.emit({ type: "staleDropped", itemKey: this.itemKey, rev: result.kind === "surface" ? result.rev : undefined, projectionRev });
      return;
    }
    this.#handledProjectionRev = projectionRev;

    if (result.kind === "upgrade_required") {
      this.#upgradeRequired = result;
      this.#hooks.emit({ type: "upgradeRequired", itemKey: this.itemKey, reason: result.reason });
      this.#notify();
      return;
    }
    // Older than the projection (a lagging Host, the mounted rev included): dropped without a retry; the next
    // projection advance reads again. A read is only issued for a projection newer than the mounted rev, so a
    // result that passes this check is always newer than the mounted one.
    if (result.rev < projectionRev) {
      this.#hooks.emit({ type: "staleDropped", itemKey: this.itemKey, rev: result.rev, projectionRev });
      return;
    }

    const runtime = this.#renderer.runtime;
    const { surfaceId } = result.createSurface.createSurface;
    const previous = this.#mounted;
    if (previous && previous.surfaceId === surfaceId) {
      this.#renderer.diagnostics({
        kind: "a2ui_error",
        surfaceId,
        code: "INTEGRITY_ERROR",
        message: `rev ${result.rev} reuses the mounted surfaceId`,
      });
      return;
    }
    runtime.process([result.createSurface]);
    const created = runtime.surface(surfaceId);
    if (!created) return;

    this.#upgradeRequired = null;
    this.#mounted = { rev: result.rev, surfaceId };
    this.#hooks.bind(surfaceId, this);
    this.#revalidateReaderState(surfaceId);
    this.#keepUiDraft(surfaceId, created.dataModel, result.rev);
    this.#hooks.emit({ type: "createSurface", itemKey: this.itemKey, surfaceId, rev: result.rev });
    this.#notify();

    if (previous) {
      this.#hooks.bind(previous.surfaceId, null);
      runtime.deleteSurface(previous.surfaceId);
      this.#hooks.emit({ type: "deleteSurface", itemKey: this.itemKey, surfaceId: previous.surfaceId });
    }
  }

  #revalidateReaderState(surfaceId: string): void {
    const { runtime, registry, readerState } = this.#renderer;
    readerState.revalidate(this.botId, this.itemKey, (componentId, value) => {
      const instance = runtime.instance(surfaceId, componentId);
      const catalogId = runtime.catalogIdOf(surfaceId, componentId);
      if (!instance || !catalogId) return undefined;
      const revalidate = registry.component(catalogId, instance.component)?.implementation.revalidateReaderState;
      return revalidate ? revalidate(value, instance) : value;
    });
  }

  /**
   * Restores the reader's `/ui` draft of this revision, then keeps every later `/ui` write in reader state, so a
   * remount at the same revision shows it again. Once created, a mounted surface takes no Host message but
   * `deleteSurface` (`RendererSource` reads whole revisions only), so each `/ui` change is the reader's. The
   * subscription ends with the surface's data model.
   */
  #keepUiDraft(surfaceId: string, dataModel: DataModel, rev: number): void {
    const { readerState } = this.#renderer;
    const draft = readerState.uiDraft(this.botId, this.itemKey, rev);
    if (draft !== undefined) dataModel.set("/ui", draft);
    dataModel.subscribe("/ui", (ui) => {
      if (this.#mounted?.surfaceId === surfaceId) readerState.setUiDraft(this.botId, this.itemKey, rev, ui);
    });
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
