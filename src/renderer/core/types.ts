import type { CatalogDefinition as SchemaCatalog, JsonSchema } from "../../host/admission/types.ts";
import type { ComponentInstance } from "../types.ts";

/** Internal brand for gen-ui `ComponentNode` instances; non-enumerable and unforgeable from JSON data. */
export const COMPONENT_NODE_MARK: unique symbol = Symbol("gen-ui.ComponentNode");

export type ComponentNodeState = "resolved" | "pending" | "unknown-type" | "cyclic";

export type ValidationSeverity = "error" | "warning" | "info";

export interface ValidationResult {
  readonly valid: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly severity?: ValidationSeverity;
}

/** A resolved node in a mounted A2UI v1.0 surface tree. */
export interface ComponentNode {
  readonly [COMPONENT_NODE_MARK]: true;
  readonly instanceId: string;
  readonly componentId: string;
  readonly type: string;
  readonly catalogId: string | undefined;
  readonly dataPath: string;
  readonly state: ComponentNodeState;
  readonly props: Readonly<Record<string, unknown>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly disposed: boolean;
}

/** Narrows an unknown value to a gen-ui `ComponentNode`. */
export function isComponentNode(value: unknown): value is ComponentNode {
  return typeof value === "object" && value !== null && COMPONENT_NODE_MARK in value;
}

/** A read-only resolved dynamic binding value. */
export class ResolvedBinding<T = unknown> {
  readonly value: T;

  constructor(value: T) {
    this.value = value;
  }
}

/** A resolved two-way `@path` binding that writes back to its scoped data-model path. */
export class WritableBinding<T = unknown> extends ResolvedBinding<T> {
  readonly path: string;
  readonly #write: (value: T) => void;

  constructor(value: T, path: string, write: (value: T) => void) {
    super(value);
    this.path = path;
    this.#write = write;
  }

  set(value: T): void {
    this.#write(value);
  }
}

export interface EventSubscription {
  unsubscribe(): void;
}

export interface EventSource<T> {
  subscribe(listener: (event: T) => void): EventSubscription;
}

export interface DataModel {
  get(path: string): unknown;
  set(path: string, value: unknown, preserveNull?: boolean): DataModel;
  subscribe(path: string, listener: (value: unknown) => void): EventSubscription;
  dispose(): void;
}

export interface ActionDispatchOptions {
  readonly userActivation?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type ActionHandler = (options?: ActionDispatchOptions) => void | Promise<void>;

export interface ActionPayload {
  readonly name: string;
  readonly surfaceId: string;
  readonly sourceComponentId: string;
  readonly timestamp: string;
  readonly context: Readonly<Record<string, unknown>>;
  readonly userMessage?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface SurfaceError {
  readonly code: string;
  readonly message: string;
  readonly surfaceId?: string;
  readonly path?: string;
  readonly functionCallId?: string;
}

export type OutboundMessage =
  | { readonly version: "1.0"; readonly action: ActionPayload }
  | {
      readonly version: "1.0";
      readonly callAgentFunction: {
        readonly surfaceId: string;
        readonly functionCallId: string;
        readonly callFunction: {
          readonly "@call": string;
          readonly catalogId: string;
          readonly args: Readonly<Record<string, unknown>>;
        };
      };
    }
  | {
      readonly version: "1.0";
      readonly rendererFunctionResponse: {
        readonly functionCallId: string;
        readonly value?: unknown;
        readonly error?: { readonly code: string; readonly message: string };
      };
    }
  | { readonly version: "1.0"; readonly error: SurfaceError };

export type AgentFunctionCall = Extract<OutboundMessage, { callAgentFunction: unknown }>["callAgentFunction"]["callFunction"];

export interface OutboundTransportMetadata {
  readonly a2uiRendererDataModel: {
    readonly version: "1.0";
    readonly surfaces: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  };
}

export type OutboundMessageListener = (message: OutboundMessage, metadata?: OutboundTransportMetadata) => void;

export interface ValidationConfig {
  readonly allowOrphanComponents?: boolean;
  readonly allowDanglingReferences?: boolean;
  readonly allowMissingRoot?: boolean;
  readonly allowUnknownElements?: boolean;
}

export interface FunctionContext {
  readonly surfaceId: string;
  readonly dataModel: DataModel;
  readonly dataPath: string;
  readonly userActivation: boolean;
  readonly index: number | undefined;
  resolvePath(path: string): string;
  resolveValue(value: unknown): unknown;
  checkFunction?(name: string): void;
  invokeFunction(name: string, args: Record<string, unknown>, catalogId?: string): unknown;
}

export type AllowedCallers = "rendererOnly" | "agentOnly" | "rendererOrAgent";

export interface FunctionImplementation {
  readonly name: string;
  readonly returnType?: string;
  readonly allowedCallers?: AllowedCallers;
  readonly requiresUserActivation?: boolean;
  readonly execute: (args: Record<string, unknown>, context: FunctionContext) => unknown;
}

export type PropPlan =
  | { readonly kind: "child" }
  | { readonly kind: "childList" }
  | { readonly kind: "action" }
  | { readonly kind: "boolean" }
  | { readonly kind: "array"; readonly item: PropPlan }
  | { readonly kind: "object"; readonly fields: ReadonlyMap<string, PropPlan> };

export interface CompiledComponent {
  readonly name: string;
  readonly plans: ReadonlyMap<string, PropPlan>;
  readonly checkable: boolean;
  readonly schema: JsonSchema;
}

export interface CompiledFunction {
  readonly name: string;
  readonly returnType?: string;
  readonly allowedCallers: AllowedCallers;
  readonly requiresUserActivation: boolean;
  /** Every fragment applies to the arguments, each with its own `$ref` root. */
  readonly argumentSchemas?: readonly JsonSchema[];
  readonly implementation?: FunctionImplementation;
}

export interface CompiledCatalog {
  readonly id: string;
  readonly definition: SchemaCatalog;
  readonly protocolVersion: string;
  readonly components: ReadonlyMap<string, CompiledComponent>;
  readonly functions: ReadonlyMap<string, CompiledFunction>;
}

/** One stored component entry in a surface's component table. */
export interface StoredComponent {
  readonly id: string;
  readonly type: string;
  readonly catalogId: string | undefined;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly accessibility?: Readonly<Record<string, unknown>>;
  readonly checks?: readonly unknown[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly raw: ComponentInstance;
}

/** A2UI v1.0 surface-level metadata from `createSurface.metadata`. */
export interface A2uiMetadata {
  readonly extensions?: Readonly<Record<string, unknown>>;
}

/** A mounted A2UI v1.0 surface managed by `SurfaceRuntime`. */
export interface A2uiSurface {
  readonly id: string;
  readonly catalogId: string | undefined;
  readonly dataModel: DataModel;
  readonly theme: Readonly<Record<string, unknown>> | undefined;
  readonly sendDataModel: boolean;
  /** A deep-frozen snapshot; assigning a new envelope validates it and emits `onMetadataChanged` when it differs. */
  metadata: A2uiMetadata | undefined;
  readonly onMetadataChanged: EventSource<A2uiMetadata | undefined>;
  readonly onAction: EventSource<ActionPayload>;
  readonly onError: EventSource<SurfaceError>;
  component(componentId: string): StoredComponent | undefined;
  components(): readonly StoredComponent[];
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export class EventChannel<T> implements EventSource<T> {
  readonly #listeners = new Set<(event: T) => void>();

  subscribe(listener: (event: T) => void): EventSubscription {
    this.#listeners.add(listener);
    return { unsubscribe: () => this.#listeners.delete(listener) };
  }

  emit(event: T): void {
    for (const listener of Array.from(this.#listeners)) listener(event);
  }

  clear(): void {
    this.#listeners.clear();
  }
}
