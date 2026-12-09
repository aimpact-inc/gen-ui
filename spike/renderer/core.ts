import {
  Catalog,
  MessageProcessor,
  NodeResolver,
  ResolvedBinding,
  WritableBinding,
  isComponentNode,
  peekValue,
  type ComponentApi,
  type ComponentNode,
  type FunctionImplementation,
  type ProcessableMessage,
  type SurfaceModel,
} from "@a2ui/web_core";
import {
  collectFilterSpecs,
  isVisibleForSelection,
  revalidateFilterSelection,
  type FilterSelection,
} from "../host/select.ts";
import type {
  A2uiCreateSurfaceMessage,
  CatalogDefinition,
  ComponentInstance,
  RendererReadEnvelope,
} from "../host/types.ts";

export function unwrapResolved(value: unknown): unknown {
  if (value instanceof ResolvedBinding) {
    return unwrapResolved(value.value);
  }
  if (Array.isArray(value)) {
    return value.map(unwrapResolved);
  }
  return value;
}

export interface LegacyWireKeyViolation {
  readonly surfaceId?: string;
  readonly componentId: string;
  readonly key: "accessibility";
  readonly message: string;
}

/**
 * Rejects the legacy bare `accessibility` component envelope key before `@a2ui/web_core`
 * `MessageProcessor` can normalize it into canonical `@accessibility`.
 */
export function findLegacyBareAccessibilityViolation(
  messages: readonly unknown[],
): LegacyWireKeyViolation | null {
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) continue;
    const rec = msg as Record<string, unknown>;
    const containers = [
      rec.createSurface as Record<string, unknown> | undefined,
      rec.updateComponents as Record<string, unknown> | undefined,
    ];
    for (const container of containers) {
      if (!container || typeof container !== "object" || Array.isArray(container)) continue;
      const surfaceId = typeof container.surfaceId === "string" ? container.surfaceId : undefined;
      const components = container.components;
      if (!Array.isArray(components)) continue;
      for (const comp of components) {
        if (!comp || typeof comp !== "object" || Array.isArray(comp)) continue;
        const compRec = comp as Record<string, unknown>;
        if ("accessibility" in compRec) {
          const componentId = typeof compRec.id === "string" ? compRec.id : "<unknown>";
          return {
            surfaceId,
            componentId,
            key: "accessibility",
            message: `Legacy bare "accessibility" key on component "${componentId}" is rejected under strict A2UI v1.0; use canonical "@accessibility"`,
          };
        }
      }
    }
  }
  return null;
}

export function buildCatalogFromJson(
  doc: CatalogDefinition,
  extraFunctions: readonly FunctionImplementation[] = [],
): Catalog<ComponentApi, FunctionImplementation> {
  const base = Catalog.fromJson(doc as unknown as Record<string, unknown>);
  if (extraFunctions.length === 0) {
    return base as unknown as Catalog<ComponentApi, FunctionImplementation>;
  }
  return new Catalog<ComponentApi, FunctionImplementation>(
    base.id,
    base.protocolVersion ?? "1.0",
    Array.from(base.components.values()),
    [...(Array.from(base.functions.values()) as unknown as FunctionImplementation[]), ...extraFunctions],
    base.themeSchema,
    base.instructions,
  );
}

/**
 * Reader state stored outside A2UI surfaces, keyed by `(botId, itemKey, componentId)` (ADR-068 D2/D6).
 * Never sent to the Host and never shared across items or bots.
 */
export class ReaderStateStore {
  readonly #filters = new Map<string, string>();
  readonly #tabs = new Map<string, number>();
  readonly #drafts = new Map<string, string>();

  #key(botId: string, itemKey: string, componentId: string): string {
    return `${botId}\0${itemKey}\0${componentId}`;
  }

  getFilter(botId: string, itemKey: string, filterId: string): string | undefined {
    return this.#filters.get(this.#key(botId, itemKey, filterId));
  }

  setFilter(botId: string, itemKey: string, filterId: string, value: string): void {
    this.#filters.set(this.#key(botId, itemKey, filterId), value);
  }

  getTab(botId: string, itemKey: string, componentId: string): number {
    return this.#tabs.get(this.#key(botId, itemKey, componentId)) ?? 0;
  }

  setTab(botId: string, itemKey: string, componentId: string, tabIndex: number): void {
    this.#tabs.set(this.#key(botId, itemKey, componentId), tabIndex);
  }

  getDraft(botId: string, itemKey: string, componentId: string): string {
    return this.#drafts.get(this.#key(botId, itemKey, componentId)) ?? "";
  }

  setDraft(botId: string, itemKey: string, componentId: string, value: string): void {
    this.#drafts.set(this.#key(botId, itemKey, componentId), value);
  }

  revalidateFilters(
    botId: string,
    itemKey: string,
    components: readonly ComponentInstance[],
  ): Record<string, string> {
    const specs = collectFilterSpecs(components);
    const prev: Record<string, string> = {};
    for (const spec of specs) {
      const existing = this.getFilter(botId, itemKey, spec.filterId);
      if (existing !== undefined) prev[spec.filterId] = existing;
    }
    const next = revalidateFilterSelection(prev, specs);
    for (const [filterId, val] of Object.entries(next)) {
      this.setFilter(botId, itemKey, filterId, val);
    }
    return next;
  }

  getFilterSelection(
    botId: string,
    itemKey: string,
    components: readonly ComponentInstance[],
  ): Record<string, string> {
    return this.revalidateFilters(botId, itemKey, components);
  }
}

/** Shared print projection using the single D6 visibility rule. */
export function projectVisibleForPrint(
  components: readonly ComponentInstance[],
  selection: FilterSelection,
): ComponentInstance[] {
  return components.filter((comp) => isVisibleForSelection(comp.visibleWhen, selection));
}

export interface LifecycleEvent {
  readonly type:
    | "createSurface"
    | "deleteSurface"
    | "sameRevSkipped"
    | "staleDropped"
    | "upgradeRequired"
    | "readerWriteBlocked";
  readonly surfaceId?: string;
  readonly rev?: number;
  readonly detail?: string;
}

export interface SurfaceControllerOptions {
  readonly botId: string;
  readonly itemKey: string;
  readonly catalogs: readonly Catalog<ComponentApi, FunctionImplementation>[];
  readonly readerState: ReaderStateStore;
  readonly profileEnabled?: boolean;
}

/**
 * Manages the A2UI v1.0 surface lifecycle for one `(botId, itemKey)` item over
 * `@a2ui/web_core@0.17.0` (`MessageProcessor` + `NodeResolver`, ADR-068 D2 & O2 (i)).
 */
export class SurfaceLifecycleController {
  readonly botId: string;
  readonly itemKey: string;
  readonly profileEnabled: boolean;
  readonly readerState: ReaderStateStore;
  readonly processor: MessageProcessor<ComponentApi>;
  readonly events: LifecycleEvent[] = [];

  #mountedRev: number | null = null;
  #mountedSurfaceId: string | null = null;
  #resolver: NodeResolver<ComponentApi, FunctionImplementation> | null = null;
  #surface: SurfaceModel<ComponentApi, FunctionImplementation> | null = null;
  #components: readonly ComponentInstance[] = [];
  #upgradeRequired: Extract<RendererReadEnvelope, { kind: "upgrade_required" }> | null = null;
  #staleDroppedProjectionRev: number | null = null;
  #handledUpgradeProjectionRev: number | null = null;
  #inFlightProjectionRev: number | null = null;

  constructor(options: SurfaceControllerOptions) {
    this.botId = options.botId;
    this.itemKey = options.itemKey;
    this.profileEnabled = options.profileEnabled ?? true;
    this.readerState = options.readerState;
    this.processor = new MessageProcessor<ComponentApi>(
      [...options.catalogs],
      undefined,
      { version: "v1.0", reportErrorsOnly: true },
    );
  }

  get mountedRev(): number | null {
    return this.#mountedRev;
  }

  get mountedSurfaceId(): string | null {
    return this.#mountedSurfaceId;
  }

  get rootNode(): ComponentNode<ComponentApi> | undefined {
    return this.#resolver ? peekValue(this.#resolver.rootNode) : undefined;
  }

  get components(): readonly ComponentInstance[] {
    return this.#components;
  }

  get upgradeRequired(): Extract<RendererReadEnvelope, { kind: "upgrade_required" }> | null {
    return this.#upgradeRequired;
  }

  get surface(): SurfaceModel<ComponentApi, FunctionImplementation> | null {
    return this.#surface;
  }

  supportedCatalogIds(): Set<string> {
    return new Set(this.processor.catalogs.map((c) => c.id));
  }

  /**
   * Decides whether the renderer should issue a `read()` for `projectionRev`.
   * Prevents re-read loops when a prior `read()` returned a result older than `projectionRev` (ADR-068 D2).
   */
  shouldReadForProjection(projectionRev: number): boolean {
    if (this.#mountedRev !== null && this.#mountedRev >= projectionRev) return false;
    if (this.#staleDroppedProjectionRev === projectionRev) return false;
    if (this.#handledUpgradeProjectionRev !== null && projectionRev <= this.#handledUpgradeProjectionRev) return false;
    if (this.#inFlightProjectionRev === projectionRev) return false;
    return true;
  }

  markReadRequested(projectionRev: number): void {
    this.#inFlightProjectionRev = projectionRev;
  }

  get inFlightProjectionRev(): number | null {
    return this.#inFlightProjectionRev;
  }

  applyReadEnvelope(envelope: RendererReadEnvelope, projectionRev: number): boolean {
    // The read for `projectionRev` has settled; clear the in-flight marker so subsequent polls
    // rely on `#mountedRev`, `#staleDroppedProjectionRev`, or `#handledUpgradeProjectionRev`.
    if (this.#inFlightProjectionRev === projectionRev) {
      this.#inFlightProjectionRev = null;
    }

    if (envelope.kind === "upgrade_required") {
      this.#upgradeRequired = envelope;
      this.#handledUpgradeProjectionRev = projectionRev;
      this.#staleDroppedProjectionRev = null;
      this.events.push({ type: "upgradeRequired", rev: projectionRev, detail: envelope.reason });
      return true;
    }

    // Drop results older than the item projection without triggering an immediate re-read loop.
    if (envelope.rev < projectionRev) {
      this.#staleDroppedProjectionRev = projectionRev;
      this.events.push({
        type: "staleDropped",
        rev: envelope.rev,
        detail: `dropped rev ${envelope.rev} < projection ${projectionRev}`,
      });
      return false;
    }

    // Re-reading the same rev while mounted is a no-op (avoids duplicate createSurface INTEGRITY_ERROR).
    if (this.#mountedRev !== null && envelope.rev === this.#mountedRev && this.#mountedSurfaceId !== null) {
      this.events.push({ type: "sameRevSkipped", surfaceId: this.#mountedSurfaceId, rev: envelope.rev });
      return false;
    }

    // Never regress to an older rev than already mounted.
    if (this.#mountedRev !== null && envelope.rev < this.#mountedRev) {
      this.events.push({
        type: "staleDropped",
        rev: envelope.rev,
        detail: `dropped rev ${envelope.rev} < mounted ${this.#mountedRev}`,
      });
      return false;
    }

    const legacyViolation = findLegacyBareAccessibilityViolation([envelope.createSurface]);
    if (legacyViolation) {
      throw new Error(legacyViolation.message);
    }

    this.#upgradeRequired = null;
    this.#staleDroppedProjectionRev = null;
    this.#handledUpgradeProjectionRev = null;

    const createMsg: A2uiCreateSurfaceMessage = envelope.createSurface;
    const nextSurfaceId = createMsg.createSurface.surfaceId;
    const errors = this.processor.processMessagesWithErrors([createMsg as unknown as ProcessableMessage]);
    if (errors.length > 0) {
      throw new Error(`Renderer failed to process createSurface(${nextSurfaceId}): ${JSON.stringify(errors)}`);
    }

    const nextSurface = this.processor.model.getSurface(nextSurfaceId) as
      | SurfaceModel<ComponentApi, FunctionImplementation>
      | undefined;
    if (!nextSurface) {
      throw new Error(`Surface "${nextSurfaceId}" missing after createSurface`);
    }

    const nextResolver = new NodeResolver<ComponentApi, FunctionImplementation>(nextSurface);
    const prevResolver = this.#resolver;
    const prevSurfaceId = this.#mountedSurfaceId;

    this.#surface = nextSurface;
    this.#resolver = nextResolver;
    this.#mountedSurfaceId = nextSurfaceId;
    this.#mountedRev = envelope.rev;
    this.#components = [...createMsg.createSurface.components];
    this.readerState.revalidateFilters(this.botId, this.itemKey, this.#components);
    this.events.push({ type: "createSurface", surfaceId: nextSurfaceId, rev: envelope.rev });

    // Dispose and delete the previous surfaceId after the new rev is mounted (ADR-068 D2).
    if (prevResolver) prevResolver.dispose();
    if (prevSurfaceId && prevSurfaceId !== nextSurfaceId) {
      const delErrors = this.processor.processMessagesWithErrors([
        { version: "1.0", deleteSurface: { surfaceId: prevSurfaceId } } as unknown as ProcessableMessage,
      ]);
      if (delErrors.length > 0) {
        throw new Error(`Renderer failed to delete previous surface(${prevSurfaceId}): ${JSON.stringify(delErrors)}`);
      }
      this.events.push({ type: "deleteSurface", surfaceId: prevSurfaceId });
    }
    return true;
  }

  /** Unmounts the active surface and emits `deleteSurface` so a later remount succeeds cleanly. */
  unmount(): void {
    if (this.#resolver) {
      this.#resolver.dispose();
      this.#resolver = null;
    }
    if (this.#mountedSurfaceId) {
      const prevId = this.#mountedSurfaceId;
      this.#mountedSurfaceId = null;
      this.#mountedRev = null;
      this.#surface = null;
      this.#inFlightProjectionRev = null;
      this.#staleDroppedProjectionRev = null;
      this.#handledUpgradeProjectionRev = null;
      const errors = this.processor.processMessagesWithErrors([
        { version: "1.0", deleteSurface: { surfaceId: prevId } } as unknown as ProcessableMessage,
      ]);
      if (errors.length > 0) {
        throw new Error(`deleteSurface(${prevId}) failed on unmount: ${JSON.stringify(errors)}`);
      }
      this.events.push({ type: "deleteSurface", surfaceId: prevId });
    }
  }

  /**
   * Reader-side two-way binding write (ADR-068 D3.4):
   * When profile is enabled, `/bindings/*` and `/status/*` are strictly read-only;
   * only `/ui/*` may be mutated by reader actions, and `rev` never changes.
   */
  applyReaderWrite(path: string, value: unknown): { ok: true } | { ok: false; reason: string } {
    if (!this.#surface) {
      return { ok: false, reason: "no_mounted_surface" };
    }
    if (this.profileEnabled) {
      const normalized = path.startsWith("/") ? path : `/${path}`;
      if (normalized === "/bindings" || normalized.startsWith("/bindings/") || normalized === "/status" || normalized.startsWith("/status/")) {
        this.events.push({ type: "readerWriteBlocked", surfaceId: this.#mountedSurfaceId ?? undefined, detail: normalized });
        return { ok: false, reason: "read_only_host_path" };
      }
      if (!normalized.startsWith("/ui/")) {
        this.events.push({ type: "readerWriteBlocked", surfaceId: this.#mountedSurfaceId ?? undefined, detail: normalized });
        return { ok: false, reason: "outside_ui_subtree" };
      }
    }
    this.#surface.dataModel.set(path, value);
    return { ok: true };
  }

  /** Helper for interactive components backed by a web_core `WritableBinding`. */
  writeBinding(binding: unknown, value: unknown): { ok: true } | { ok: false; reason: string } {
    if (binding instanceof WritableBinding) {
      const path = (binding as unknown as { path?: string }).path ?? "";
      return this.applyReaderWrite(path, value);
    }
    return { ok: false, reason: "not_writable_binding" };
  }

  readDataModel(path: string): unknown {
    return this.#surface?.dataModel.get(path);
  }
}

export function findNodeByComponentId(
  node: ComponentNode<ComponentApi> | undefined,
  componentId: string,
): ComponentNode<ComponentApi> | undefined {
  if (!node) return undefined;
  if (node.componentId === componentId) return node;
  const props = peekValue(node.props);
  if (isComponentNode(props.child)) {
    const found = findNodeByComponentId(props.child, componentId);
    if (found) return found;
  }
  if (Array.isArray(props.children)) {
    for (const child of props.children) {
      if (isComponentNode(child)) {
        const found = findNodeByComponentId(child, componentId);
        if (found) return found;
      }
    }
  }
  if (Array.isArray(props.tabs)) {
    for (const tab of props.tabs as { child?: unknown }[]) {
      if (isComponentNode(tab?.child)) {
        const found = findNodeByComponentId(tab.child, componentId);
        if (found) return found;
      }
    }
  }
  return undefined;
}
