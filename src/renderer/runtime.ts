import {
  MessageProcessor,
  NodeResolver,
  WritableBinding,
  peekValue,
  type ActionPayload,
  type ComponentApi,
  type ComponentNode,
  type FunctionImplementation,
  type OutboundMessageListener,
  type ProcessableMessage,
  type SurfaceModel,
  type ValidationConfig,
} from "@a2ui/web_core";
import type { CatalogRegistry } from "../registry/index.ts";
import type { ComponentInstance, DiagnosticsSink, WriteResult } from "./types.ts";

export type A2uiSurface = SurfaceModel<ComponentApi, FunctionImplementation>;

export interface SurfaceRuntimeOptions {
  readonly registry: CatalogRegistry;
  /** Host binding profile: with it on, `/bindings` and `/status` are read-only for everything but Host messages. */
  readonly profile: boolean;
  readonly diagnostics: DiagnosticsSink;
  readonly onAction?: (action: ActionPayload) => void;
  /** Outbound renderer messages (`callAgentFunction` and the like); without it they are not sent. */
  readonly outboundListener?: OutboundMessageListener;
  readonly validationConfig?: ValidationConfig;
}

interface MountedSurface {
  readonly surface: A2uiSurface;
  resolver: NodeResolver<ComponentApi, FunctionImplementation> | null;
  readonly subscriptions: { unsubscribe(): void }[];
}

/**
 * A2UI v1.0 surface state over the pinned `@a2ui/web_core` core modules (ADR-068 O2 (i)): one message processor,
 * one node resolver per surface, the profile write guard and the diagnostics routing.
 */
export class SurfaceRuntime {
  readonly processor: MessageProcessor<ComponentApi>;
  readonly #options: SurfaceRuntimeOptions;
  readonly #mounted = new Map<string, MountedSurface>();
  readonly #listeners = new Set<() => void>();
  #processing = false;
  /** Nesting of `DataModel.set`: a write made while another runs (a subscriber's) is not the Host update. */
  #setDepth = 0;
  #blocked = false;

  constructor(options: SurfaceRuntimeOptions) {
    this.#options = options;
    this.processor = new MessageProcessor<ComponentApi>(options.registry.a2uiCatalogs(), undefined, {
      version: "v1.0",
      reportErrorsOnly: true,
      outboundListener: options.outboundListener,
      validationConfig: options.validationConfig,
    });
    this.processor.model.onSurfaceCreated.subscribe((created) => this.#attach(created as A2uiSurface));
    this.processor.model.onSurfaceDeleted.subscribe((surfaceId) => this.#detach(surfaceId));
  }

  /**
   * Processes Host messages; each error also goes to the diagnostics sink. Views are notified once processing
   * has finished, so no renderer code runs inside a Host update.
   */
  process(messages: readonly unknown[]): readonly Record<string, unknown>[] {
    if (this.#options.profile) {
      const rejected = rejectSendDataModel(messages);
      if (rejected) {
        this.#options.diagnostics({ kind: "a2ui_error", surfaceId: rejected.surfaceId, code: rejected.code, message: rejected.message });
        return [{ version: "1.0", error: rejected }];
      }
    }
    this.#processing = true;
    let errors: readonly Record<string, unknown>[];
    try {
      errors = this.processor.processMessagesWithErrors(messages as ProcessableMessage[]) as unknown as Record<string, unknown>[];
    } finally {
      this.#processing = false;
    }
    // A surface's resolver is built once its initial data model is in, so its tree resolves once.
    for (const mounted of this.#mounted.values()) this.#resolverOf(mounted);
    for (const message of errors) {
      // Processing errors come back as A2UI `error` messages: `{ version, error: { code, message, … } }`.
      const error = (message.error ?? {}) as Record<string, unknown>;
      this.#options.diagnostics({
        kind: "a2ui_error",
        surfaceId: typeof error.surfaceId === "string" ? error.surfaceId : undefined,
        code: String(error.code),
        message: String(error.message),
        ...(typeof error.path === "string" ? { path: error.path } : {}),
      });
    }
    this.#notify();
    return errors;
  }

  deleteSurface(surfaceId: string): void {
    if (!this.processor.model.getSurface(surfaceId)) return;
    this.process([{ version: "1.0", deleteSurface: { surfaceId } }]);
  }

  surface(surfaceId: string): A2uiSurface | undefined {
    return this.#mounted.get(surfaceId)?.surface;
  }

  root(surfaceId: string): ComponentNode | undefined {
    const mounted = this.#mounted.get(surfaceId);
    return mounted ? peekValue(this.#resolverOf(mounted).rootNode) : undefined;
  }

  /** Live resolver subscriptions of a surface (0 once it is gone). */
  activeNodeCount(surfaceId: string): number {
    const resolver = this.#mounted.get(surfaceId)?.resolver;
    return resolver && !resolver.disposed ? resolver.activeNodeCount : 0;
  }

  /** A component of a surface as the Host sent it. */
  instance(surfaceId: string, componentId: string): ComponentInstance | undefined {
    const model = this.surface(surfaceId)?.componentsModel.get(componentId);
    return model ? ({ id: model.id, component: model.type, ...model.properties } as ComponentInstance) : undefined;
  }

  /** The catalog a component of a surface resolved to: its `@catalogId`, else the surface's. */
  catalogIdOf(surfaceId: string, componentId: string): string | undefined {
    return this.surface(surfaceId)?.componentsModel.get(componentId)?.catalog?.id;
  }

  instances(surfaceId: string): readonly ComponentInstance[] {
    const components = this.surface(surfaceId)?.componentsModel;
    if (!components) return [];
    return Array.from(components.values, (model) => ({ id: model.id, component: model.type, ...model.properties }) as ComponentInstance);
  }

  /** Writes through a resolved two-way binding. */
  write(surfaceId: string, binding: unknown, value: unknown): WriteResult {
    if (!this.#mounted.has(surfaceId)) return { ok: false, reason: "no_surface" };
    if (!(binding instanceof WritableBinding)) return { ok: false, reason: "not_writable" };
    this.#blocked = false;
    binding.set(value);
    const blocked = this.#blocked;
    this.#blocked = false;
    this.#notify();
    return blocked ? { ok: false, reason: "host_path_read_only" } : { ok: true };
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #attach(surface: A2uiSurface): void {
    const subscriptions: { unsubscribe(): void }[] = [];
    subscriptions.push(
      surface.onError.subscribe((error) => {
        const rec = error as unknown as Record<string, unknown>;
        this.#options.diagnostics({
          kind: "a2ui_error",
          surfaceId: typeof rec.surfaceId === "string" ? rec.surfaceId : surface.id,
          code: String(rec.code),
          message: String(rec.message),
          ...(typeof rec.path === "string" ? { path: rec.path } : {}),
        });
      }),
    );
    if (this.#options.onAction) {
      const onAction = this.#options.onAction;
      subscriptions.push(
        surface.onAction.subscribe((action) => onAction(action)),
      );
    }
    if (this.#options.profile) this.#guardHostPaths(surface);
    this.#mounted.set(surface.id, { surface, resolver: null, subscriptions });
  }

  #detach(surfaceId: string): void {
    const mounted = this.#mounted.get(surfaceId);
    if (!mounted) return;
    this.#mounted.delete(surfaceId);
    mounted.resolver?.dispose();
    for (const sub of mounted.subscriptions) sub.unsubscribe();
    this.#notify();
  }

  /**
   * Every data-model write of a surface, two-way bindings and catalog functions alike, ends in
   * `DataModel.set`, so the profile guard wraps that one method. Host messages pass while `process` runs.
   */
  #guardHostPaths(surface: A2uiSurface): void {
    const dataModel = surface.dataModel;
    const set = dataModel.set.bind(dataModel);
    dataModel.set = ((path: string, value: unknown, preserveNull?: boolean) => {
      const hostUpdate = this.#processing && this.#setDepth === 0;
      if (!hostUpdate && isHostOwnedPath(path)) {
        this.#blocked = true;
        this.#options.diagnostics({ kind: "write_blocked", surfaceId: surface.id, path });
        return dataModel;
      }
      this.#setDepth += 1;
      try {
        return set(path, value, preserveNull);
      } finally {
        this.#setDepth -= 1;
      }
    }) as typeof dataModel.set;
  }

  /**
   * The resolver emits surface errors while it is constructed; nothing here may notify views then,
   * or a view reading `root()` would build a second resolver.
   */
  #resolverOf(mounted: MountedSurface): NodeResolver<ComponentApi, FunctionImplementation> {
    if (!mounted.resolver) {
      mounted.resolver = new NodeResolver<ComponentApi, FunctionImplementation>(mounted.surface);
      // Data-model writes from functions and agent replies change resolved props too; views re-read on notify.
      mounted.subscriptions.push(mounted.surface.dataModel.subscribe("/", () => this.#notify()));
    }
    return mounted.resolver;
  }

  #notify(): void {
    // `process` notifies once it is done.
    if (this.#processing) return;
    for (const listener of this.#listeners) listener();
  }
}

/**
 * Under the profile the renderer never sends the data model (ADR-068 D2), so a snapshot asking for it is refused
 * whole rather than processed with the flag dropped.
 */
function rejectSendDataModel(messages: readonly unknown[]): { code: string; surfaceId?: string; message: string } | null {
  for (const message of messages) {
    const create = (message as { createSurface?: { surfaceId?: unknown; sendDataModel?: unknown } } | null)?.createSurface;
    if (create?.sendDataModel === true) {
      return {
        code: "PROFILE_SEND_DATA_MODEL",
        ...(typeof create.surfaceId === "string" ? { surfaceId: create.surfaceId } : {}),
        message: "sendDataModel must be false under the Host binding profile",
      };
    }
  }
  return null;
}

/** `/`, `/bindings[/…]` and `/status[/…]`: what only the Host writes under the profile (ADR-068 D3.4). */
export function isHostOwnedPath(path: string): boolean {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const head = normalized.split("/")[1] ?? "";
  return head === "" || head === "bindings" || head === "status";
}
