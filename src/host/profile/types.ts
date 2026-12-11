import type {
  AdmissionError,
  ComponentInstance,
  RegisteredCatalog,
  ValidationConfig,
} from "../admission/types.ts";

export type Presentation = "card" | "report";

export type BindingSourceRef = Readonly<Record<string, unknown>>;

export type BindingResolveResult =
  | { readonly ok: true; readonly snapshotRoot: unknown; readonly sourceId: string }
  | { readonly ok: false; readonly reason?: string };

/** App-supplied binding resolver (ADR-068 D3.3): resolves one binding entry or rejects. */
export type BindingResolver = (
  entry: BindingSourceRef,
  bindingName: string,
) => BindingResolveResult;

export type SnapshotValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error?: string };

/** Result of `AdmitOptions.projectSnapshot`. */
export type SnapshotProjectionResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string };

/** Closed snapshot validator supplied by a domain catalog for one Host-bound component type. */
export type SnapshotValidator = (raw: unknown) => SnapshotValidationResult;

export interface OwnBindingContext {
  readonly bindingName: string;
  readonly componentType: string;
  readonly catalogId: string;
  readonly sourceId: string;
  readonly snapshotRoot: unknown;
  readonly evidencePointers: readonly string[];
}

export interface CheckTextInput {
  readonly text: string;
  readonly pointer: string;
  readonly componentId: string;
  readonly componentType: string;
  readonly presentation: Presentation;
  readonly ownBinding?: OwnBindingContext;
}

export type CheckTextResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/** Required under the Host-binding profile (ADR-068 D3.5): returns accept or rejects (`text_rejected`). */
export type CheckTextHook = (input: CheckTextInput) => CheckTextResult;

export type AllowedPolicyMember =
  | "updateDataModel"
  | "createSurface.dataModel"
  | "callRendererFunction"
  | "agentFunctionResponse"
  | "action.functionCall"
  | "@checks"
  | "@metadata.extensions";

export interface CatalogPolicy {
  readonly allowedMembers?: ReadonlySet<AllowedPolicyMember>;
}

export interface AdmittedBindingRecord {
  readonly bindingName: string;
  readonly componentType: string;
  readonly catalogId: string;
  readonly sourceId: string;
  readonly snapshotRoot: unknown;
  readonly digest: string;
}

export interface HostBoundIdentity {
  readonly component: string;
  readonly catalogId: string;
  readonly bindingName: string;
}

export interface ModelSubmission {
  readonly components: readonly unknown[];
  readonly bindings?: Readonly<Record<string, BindingSourceRef>>;
  readonly [extraKey: string]: unknown;
}

export interface PriorSurfaceState {
  readonly components: readonly ComponentInstance[];
  readonly bindings: ReadonlyMap<string, AdmittedBindingRecord>;
  readonly hostBoundIdentities: ReadonlyMap<string, HostBoundIdentity>;
  readonly retiredHostBoundIds: ReadonlySet<string>;
}

export interface AdmitOptions {
  readonly defaultCatalogId: string;
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly snapshotValidators?: ReadonlyMap<string, SnapshotValidator>;
  readonly presentation: Presentation;
  readonly profileEnabled?: boolean;
  readonly policy?: CatalogPolicy;
  readonly resolver?: BindingResolver;
  readonly trustedSources?: ReadonlySet<string>;
  /**
   * Maps a resolved snapshot to the value admission digests, stores and hands to every later
   * check, or rejects it (`snapshot_invalid`). When set, the snapshot validator must accept both
   * the resolved value and the projection. Omitted: the resolved value itself, validated once.
   */
  readonly projectSnapshot?: (snapshotRoot: unknown) => SnapshotProjectionResult;
  readonly checkText?: CheckTextHook;
  /**
   * Optional callback invoked after schema, topology, and binding admission succeed and before
   * `checkText` runs over the already-collected text fields. Returning `false` halts before
   * `checkText` (used by layered adapters such as the report layer so they never pass a no-op hook).
   */
  readonly onBeforeTextCheck?: (ctx: {
    readonly components: readonly ComponentInstance[];
    readonly bindings: ReadonlyMap<string, AdmittedBindingRecord>;
    readonly hostBoundByComponentId: ReadonlyMap<string, HostBoundIdentity>;
  }) => boolean;
  readonly prior?: PriorSurfaceState;
  readonly validationConfig?: ValidationConfig;
}

export interface AdmitSuccess {
  readonly ok: true;
  readonly components: readonly ComponentInstance[];
  readonly bindings: Map<string, AdmittedBindingRecord>;
  readonly hostBoundByComponentId: Map<string, HostBoundIdentity>;
}

export type AdmitResult =
  | AdmitSuccess
  | { readonly ok: false; readonly errors: AdmissionError[] };
