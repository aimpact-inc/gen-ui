import type { ComponentInstance } from "../types.ts";
import { SurfaceDataModel } from "./data-model.ts";
import {
  EventChannel,
  isPlainObject,
  type A2uiSurface,
  type ActionPayload,
  type CompiledCatalog,
  type StoredComponent,
  type SurfaceError,
} from "./types.ts";

export interface AgentCallHandle {
  readonly functionCallId: string;
  readonly promise: Promise<unknown>;
  onResult(onResolve: (value: unknown) => void, onReject: (error: { readonly code: string; readonly message: string; readonly functionCallId: string }) => void): void;
}

export type AgentCallInvoker = (
  surface: ManagedSurface,
  call: { readonly "@call": string; readonly catalogId?: string; readonly args?: Readonly<Record<string, unknown>> },
) => AgentCallHandle;

export class ManagedSurface implements A2uiSurface {
  readonly id: string;
  readonly catalogId: string | undefined;
  readonly catalog: CompiledCatalog | undefined;
  readonly dataModel: SurfaceDataModel;
  readonly theme: Readonly<Record<string, unknown>> | undefined = undefined;
  readonly sendDataModel: boolean;
  readonly onAction = new EventChannel<ActionPayload>();
  readonly onError = new EventChannel<SurfaceError>();

  readonly #catalogs: ReadonlyMap<string, CompiledCatalog>;
  readonly #components = new Map<string, StoredComponent>();
  readonly #callAgent: AgentCallInvoker | undefined;
  readonly #nextVersion: () => number;
  readonly #onVersionBump: (() => void) | undefined;
  #version: number;
  #disposed = false;

  constructor(options: {
    readonly id: string;
    readonly catalog: CompiledCatalog | undefined;
    readonly catalogs: ReadonlyMap<string, CompiledCatalog>;
    readonly sendDataModel: boolean;
    readonly initialDataModel?: Readonly<Record<string, unknown>>;
    readonly callAgent?: AgentCallInvoker;
    readonly nextVersion: () => number;
    readonly onVersionBump?: () => void;
  }) {
    this.id = options.id;
    this.catalogId = options.catalog?.id;
    this.catalog = options.catalog;
    this.#catalogs = options.catalogs;
    this.sendDataModel = options.sendDataModel;
    this.#callAgent = options.callAgent;
    this.#nextVersion = options.nextVersion;
    this.#version = this.#nextVersion();
    this.#onVersionBump = options.onVersionBump;
    this.dataModel = new SurfaceDataModel(options.initialDataModel, () => this.bumpVersion());
  }

  get version(): number {
    return this.#version;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  bumpVersion(): void {
    this.#version = this.#nextVersion();
    this.#onVersionBump?.();
  }

  resolveCatalog(catalogId?: string): CompiledCatalog | undefined {
    if (catalogId === undefined) return this.catalog;
    return this.#catalogs.get(catalogId);
  }

  component(componentId: string): StoredComponent | undefined {
    return this.#components.get(componentId);
  }

  components(): readonly StoredComponent[] {
    return Array.from(this.#components.values());
  }

  setComponents(list: readonly ComponentInstance[]): void {
    for (let i = 0; i < list.length; i += 1) {
      const raw = list[i]!;
      const id = raw.id;
      const type = raw.component;
      const catalogId = typeof raw["@catalogId"] === "string" ? raw["@catalogId"] : this.catalogId;
      const properties: Record<string, unknown> = {};
      let accessibility: Readonly<Record<string, unknown>> | undefined;
      let checks: readonly unknown[] | undefined;
      let metadata: Readonly<Record<string, unknown>> | undefined;

      for (const [key, value] of Object.entries(raw)) {
        if (key === "id" || key === "component" || key === "@catalogId") continue;
        if (key === "@accessibility") {
          if (isPlainObject(value)) accessibility = value;
        } else if (key === "@checks") {
          if (Array.isArray(value)) checks = value;
        } else if (key === "@metadata") {
          if (isPlainObject(value)) metadata = value;
        } else {
          properties[key] = value;
        }
      }

      this.#components.set(id, {
        id,
        type,
        catalogId,
        properties,
        accessibility,
        checks,
        metadata,
        raw,
      });
    }
    this.bumpVersion();
  }

  removeComponent(componentId: string): boolean {
    const removed = this.#components.delete(componentId);
    if (removed) this.bumpVersion();
    return removed;
  }

  emitAction(payload: ActionPayload): void {
    this.onAction.emit(payload);
  }

  emitError(error: SurfaceError): void {
    this.onError.emit(error);
  }

  callAgentFunction(call: {
    readonly "@call": string;
    readonly catalogId?: string;
    readonly args?: Readonly<Record<string, unknown>>;
  }): AgentCallHandle {
    if (this.#disposed || !this.#callAgent) {
      throw new Error(`No live agent RPC handler for '${call["@call"]}'`);
    }
    return this.#callAgent(this, call);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.dataModel.dispose();
    this.#components.clear();
    this.onAction.clear();
    this.onError.clear();
  }
}
