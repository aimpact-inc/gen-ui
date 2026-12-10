import type { CatalogRegistry } from "../registry/index.ts";
import { MessageEngine } from "./core/processor.ts";
import { SurfaceResolver } from "./core/resolver.ts";
import type { ManagedSurface } from "./core/surface.ts";
import {
  WritableBinding,
  type A2uiSurface,
  type ActionDispatchOptions,
  type ActionHandler,
  type ActionPayload,
  type ComponentNode,
  type EventSubscription,
  type OutboundMessageListener,
  type ValidationConfig,
} from "./core/types.ts";
import type { ComponentInstance, DiagnosticsSink, WriteResult } from "./types.ts";

export interface SurfaceRuntimeOptions {
  readonly registry: CatalogRegistry;
  /** Host binding profile: with it on, `/bindings` and `/status` are read-only for everything but Host messages. */
  readonly profile: boolean;
  readonly diagnostics: DiagnosticsSink;
  readonly onAction?: (action: ActionPayload) => void;
  /** Outbound renderer messages (`callAgentFunction`, `rendererFunctionResponse`, errors); without it they are not sent. */
  readonly outboundListener?: OutboundMessageListener;
  readonly validationConfig?: ValidationConfig;
}

interface MountedSurface {
  readonly surface: ManagedSurface;
  resolver: SurfaceResolver | null;
  readonly subscriptions: EventSubscription[];
}

/**
 * A2UI v1.0 surface state over the gen-ui renderer core (ADR-068 O2 (ii)): one message engine,
 * one reconciling tree resolver per surface, the profile write guard, and diagnostics routing.
 */
export class SurfaceRuntime {
  readonly #engine: MessageEngine;
  readonly #options: SurfaceRuntimeOptions;
  readonly #mounted = new Map<string, MountedSurface>();
  readonly #listeners = new Set<() => void>();
  #processing = false;
  #writing = false;
  /** Nesting of `DataModel.set`: a write made while another runs (a subscriber's) is not the Host update. */
  #setDepth = 0;
  #blocked = false;

  constructor(options: SurfaceRuntimeOptions) {
    this.#options = options;
    this.#engine = new MessageEngine({
      catalogs: options.registry.catalogs(),
      outboundListener: options.outboundListener,
      onSurfaceMutation: () => this.#notify(),
    });
    this.#engine.onSurfaceCreated.subscribe((created) => this.#attach(created));
    this.#engine.onSurfaceDeleted.subscribe((surfaceId) => this.#detach(surfaceId));
  }

  /** Subscribes to newly created surfaces. */
  onSurfaceCreated(listener: (surface: A2uiSurface) => void): () => void {
    const sub = this.#engine.onSurfaceCreated.subscribe(listener);
    return () => sub.unsubscribe();
  }

  /** Subscribes to deleted surface ids. */
  onSurfaceDeleted(listener: (surfaceId: string) => void): () => void {
    const sub = this.#engine.onSurfaceDeleted.subscribe(listener);
    return () => sub.unsubscribe();
  }

  /** Active surface ids currently mounted in this runtime. */
  surfaceIds(): readonly string[] {
    return this.#engine.surfaceIds();
  }

  /** Monotonic revision counter for one surface (`-1` when absent), for O(1) view change detection. */
  surfaceVersion(surfaceId: string): number {
    return this.#mounted.get(surfaceId)?.surface.version ?? -1;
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
      errors = this.#engine.processMessages(messages);
    } finally {
      this.#processing = false;
    }
    // Build resolvers for newly created surfaces after their initial dataModel and components are in.
    for (const mounted of this.#mounted.values()) {
      if (!mounted.resolver) this.#resolverOf(mounted).root();
    }
    for (const message of errors) {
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
    if (!this.#engine.getSurface(surfaceId)) return;
    this.process([{ version: "1.0", deleteSurface: { surfaceId } }]);
  }

  surface(surfaceId: string): A2uiSurface | undefined {
    return this.#mounted.get(surfaceId)?.surface;
  }

  root(surfaceId: string): ComponentNode | undefined {
    const mounted = this.#mounted.get(surfaceId);
    return mounted ? this.#resolverOf(mounted).root() : undefined;
  }

  /** Live resolved nodes of a surface (0 once it is gone). */
  activeNodeCount(surfaceId: string): number {
    const resolver = this.#mounted.get(surfaceId)?.resolver;
    return resolver && !resolver.disposed ? resolver.activeNodeCount : 0;
  }

  /** A component of a surface as the Host sent it. */
  instance(surfaceId: string, componentId: string): ComponentInstance | undefined {
    return this.#mounted.get(surfaceId)?.surface.component(componentId)?.raw;
  }

  /** The catalog a component of a surface resolved to: its `@catalogId`, else the surface's. */
  catalogIdOf(surfaceId: string, componentId: string): string | undefined {
    return this.#mounted.get(surfaceId)?.surface.component(componentId)?.catalogId;
  }

  instances(surfaceId: string): readonly ComponentInstance[] {
    const surface = this.#mounted.get(surfaceId)?.surface;
    if (!surface) return [];
    return surface.components().map((stored) => stored.raw);
  }

  /** Programmatically invokes a bound action property on a mounted component node. */
  invokeAction(
    surfaceId: string,
    componentId: string,
    prop = "action",
    options?: ActionDispatchOptions,
  ): void | Promise<void> {
    const mounted = this.#mounted.get(surfaceId);
    if (!mounted) throw new Error(`Missing surface "${surfaceId}" for invokeAction("${componentId}")`);
    const node = this.#resolverOf(mounted).findByComponentId(componentId);
    const handler = node?.props[prop];
    if (typeof handler !== "function") {
      throw new Error(`Missing action "${prop}" on component "${componentId}" in surface "${surfaceId}"`);
    }
    return (handler as ActionHandler)(options);
  }

  /** Writes through a resolved two-way binding. */
  write(surfaceId: string, binding: unknown, value: unknown): WriteResult {
    if (!this.#mounted.has(surfaceId)) return { ok: false, reason: "no_surface" };
    if (!(binding instanceof WritableBinding)) return { ok: false, reason: "not_writable" };
    this.#blocked = false;
    this.#writing = true;
    try {
      binding.set(value);
    } finally {
      this.#writing = false;
    }
    const blocked = this.#blocked;
    this.#blocked = false;
    this.#notify();
    return blocked ? { ok: false, reason: "host_path_read_only" } : { ok: true };
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #attach(surface: ManagedSurface): void {
    const subscriptions: EventSubscription[] = [];
    subscriptions.push(
      surface.onError.subscribe((error) => {
        this.#options.diagnostics({
          kind: "a2ui_error",
          surfaceId: error.surfaceId ?? surface.id,
          code: error.code,
          message: error.message,
          ...(error.path !== undefined ? { path: error.path } : {}),
        });
      }),
    );
    if (this.#options.onAction) {
      const onAction = this.#options.onAction;
      subscriptions.push(surface.onAction.subscribe((action) => onAction(action)));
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
  #guardHostPaths(surface: ManagedSurface): void {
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

  #resolverOf(mounted: MountedSurface): SurfaceResolver {
    if (!mounted.resolver) {
      mounted.resolver = new SurfaceResolver(mounted.surface);
    }
    return mounted.resolver;
  }

  #notify(): void {
    // `process` and `write` notify once they finish.
    if (this.#processing || this.#writing) return;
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
