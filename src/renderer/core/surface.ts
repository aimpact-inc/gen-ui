import { jsonDeepEqual } from "../../host/admission/schema-interpreter.ts";
import { prepareComponent, validateComponentGraph, validateComposition } from "./component-validation.ts";
import { SurfaceDataModel } from "./data-model.ts";
import { freezeMetadata, isValidMetadataEnvelope } from "./metadata.ts";
import {
  EventChannel,
  type A2uiMetadata,
  type A2uiSurface,
  type ActionPayload,
  type AgentFunctionCall,
  type CompiledCatalog,
  type StoredComponent,
  type SurfaceError,
  type ValidationConfig,
} from "./types.ts";

export type AgentCallInvoker = (
  surface: ManagedSurface,
  call: AgentFunctionCall,
) => Promise<unknown>;

export class ManagedSurface implements A2uiSurface {
  readonly id: string;
  readonly catalogId: string | undefined;
  readonly catalog: CompiledCatalog | undefined;
  readonly dataModel: SurfaceDataModel;
  readonly theme: Readonly<Record<string, unknown>> | undefined = undefined;
  readonly sendDataModel: boolean;
  readonly onMetadataChanged = new EventChannel<A2uiMetadata | undefined>();
  readonly onAction = new EventChannel<ActionPayload>();
  readonly onError = new EventChannel<SurfaceError>();

  readonly #catalogs: ReadonlyMap<string, CompiledCatalog>;
  readonly #constrained: boolean;
  readonly #components = new Map<string, StoredComponent>();
  readonly #callAgent: AgentCallInvoker | undefined;
  readonly #nextVersion: () => number;
  readonly #onVersionBump: (() => void) | undefined;
  #version: number;
  #inputVersion: number;
  #metadata: A2uiMetadata | undefined;
  #disposed = false;

  constructor(options: {
    readonly id: string;
    readonly catalog: CompiledCatalog | undefined;
    readonly catalogs: ReadonlyMap<string, CompiledCatalog>;
    /** Whether any registered catalog declares allowedChildren or allowedParents. */
    readonly constrained: boolean;
    readonly sendDataModel: boolean;
    readonly initialDataModel?: Readonly<Record<string, unknown>>;
    readonly metadata?: A2uiMetadata;
    readonly callAgent?: AgentCallInvoker;
    readonly nextVersion: () => number;
    readonly onVersionBump?: () => void;
  }) {
    this.id = options.id;
    this.catalogId = options.catalog?.id;
    this.catalog = options.catalog;
    this.#catalogs = options.catalogs;
    this.#constrained = options.constrained;
    this.sendDataModel = options.sendDataModel;
    this.#metadata = freezeMetadata(options.metadata);
    this.#callAgent = options.callAgent;
    this.#nextVersion = options.nextVersion;
    this.#version = this.#nextVersion();
    this.#inputVersion = this.#version;
    this.#onVersionBump = options.onVersionBump;
    this.dataModel = new SurfaceDataModel(options.initialDataModel, () => this.bumpVersion());
  }

  get metadata(): A2uiMetadata | undefined {
    return this.#metadata;
  }

  set metadata(metadata: A2uiMetadata | undefined) {
    if (metadata !== undefined && !isValidMetadataEnvelope(metadata)) {
      throw new TypeError("Surface metadata allows only 'extensions' keyed by UAX #31 identifiers.");
    }
    const next = freezeMetadata(metadata);
    if (jsonDeepEqual(this.#metadata, next)) return;
    this.#metadata = next;
    this.onMetadataChanged.emit(next);
  }

  get version(): number {
    return this.#version;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  get inputVersion(): number {
    return this.#inputVersion;
  }

  bumpVersion(inputsChanged = true): void {
    this.#version = this.#nextVersion();
    if (inputsChanged) this.#inputVersion = this.#version;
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

  setComponents(list: readonly unknown[], config?: ValidationConfig): SurfaceError | undefined {
    const staged = new Map<string, StoredComponent>();
    const paths = new Map<string, string>();
    const lookup = (id: string | undefined) => this.resolveCatalog(id);
    for (let i = 0; i < list.length; i += 1) {
      const path = `/components/${i}`;
      const component = prepareComponent(list[i], path, this.catalogId, lookup, !config || config.allowUnknownElements === true);
      if ("code" in component) return { ...component, surfaceId: this.id };
      if (staged.has(component.id)) return {
        code: "INTEGRITY_ERROR", surfaceId: this.id, path: `${path}/id`, message: `Duplicate component ID: '${component.id}'.`,
      };
      staged.set(component.id, component);
      paths.set(component.id, path);
    }
    const error = (this.#constrained && validateComposition((id) => staged.get(id) ?? this.#components.get(id), paths, lookup)) ||
      (config && validateComponentGraph(new Map([...this.#components, ...staged]), paths, lookup, config));
    if (error) return { ...error, surfaceId: this.id };
    for (const [id, component] of staged) this.#components.set(id, component);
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

  callAgentFunction(call: AgentFunctionCall): Promise<unknown> {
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
    this.onMetadataChanged.clear();
    this.onAction.clear();
    this.onError.clear();
  }
}
