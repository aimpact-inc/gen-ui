import { registerV1Catalog } from "./admission/catalog-registry.ts";
import {
  describeUntrustedValue,
  type A2uiMessageValidationError,
  type AdmissionErrorCode,
  type CatalogDefinition,
  type RegisteredCatalog,
  type ValidationConfig,
} from "./admission/types.ts";
import { A2uiV1MessageValidator } from "./admission/v1-validator.ts";

/**
 * Minimal structural contract matching `SurfaceRuntime` (from `src/renderer/runtime.ts`),
 * keeping `src/host/hostless.ts` UI-free with zero NSH, DOM, Node or `@a2ui/web_core` imports.
 */
export interface HostlessRuntimeTarget {
  process(messages: readonly unknown[]): readonly Record<string, unknown>[];
  deleteSurface?(surfaceId: string): void;
  surface?(surfaceId: string): unknown;
}

/** Diagnostic emitted on pre-mount rejection; structurally compatible with `RendererDiagnostic`. */
export interface HostlessDiagnostic {
  readonly kind: "a2ui_error";
  readonly surfaceId?: string;
  readonly code: AdmissionErrorCode;
  readonly message: string;
  readonly path: string;
}

export interface HostlessAdmissionOptions {
  /**
   * Installed A2UI v1.0 catalogs, either already registered via `registerCatalog`/`registerV1Catalog`
   * or raw `CatalogDefinition` documents (validated strictly at construction time).
   */
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog> | readonly CatalogDefinition[];
  /** Validation rules applied by default; omitted rules default to strict A2UI v1.0. */
  readonly validationConfig?: ValidationConfig;
  /** Optional diagnostic sink invoked for every pre-mount rejection error. */
  readonly diagnostics?: (diagnostic: HostlessDiagnostic) => void;
}

export type HostlessValidationResult =
  | { readonly ok: true; readonly messages: readonly Record<string, unknown>[] }
  | { readonly ok: false; readonly errors: readonly A2uiMessageValidationError[] };

export type HostlessProcessResult =
  | {
      readonly ok: true;
      readonly admitted: true;
      readonly errors: readonly [];
      readonly runtimeErrors: readonly Record<string, unknown>[];
    }
  | {
      readonly ok: false;
      readonly admitted: false;
      readonly errors: readonly A2uiMessageValidationError[];
      readonly runtimeErrors: readonly Record<string, unknown>[];
    };

function didRendererRejectWholeBatch(
  messages: readonly Record<string, unknown>[],
  runtimeErrors: readonly Record<string, unknown>[],
  target: HostlessRuntimeTarget,
  preExistingDeletedSurfaceIds: readonly string[],
): boolean {
  if (runtimeErrors.length === 0) return false;
  for (const errMsg of runtimeErrors) {
    const inner = (errMsg as { error?: { code?: unknown } }).error;
    if (inner?.code === "PROFILE_SEND_DATA_MODEL") {
      return true;
    }
  }
  if (typeof target.surface === "function") {
    const createdIds: string[] = [];
    for (const msg of messages) {
      const cs = msg.createSurface as { surfaceId?: unknown } | undefined;
      if (cs && typeof cs.surfaceId === "string") createdIds.push(cs.surfaceId);
    }
    if (createdIds.length > 0 || preExistingDeletedSurfaceIds.length > 0) {
      const noneCreated = createdIds.every((id) => target.surface!(id) === undefined);
      const noneDeleted = preExistingDeletedSurfaceIds.every((id) => target.surface!(id) !== undefined);
      if (noneCreated && noneDeleted) {
        return true;
      }
    }
  }
  return false;
}

function normalizeCatalogMap(
  catalogs: ReadonlyMap<string, RegisteredCatalog> | readonly CatalogDefinition[],
): ReadonlyMap<string, RegisteredCatalog> {
  if (!Array.isArray(catalogs)) {
    return catalogs as ReadonlyMap<string, RegisteredCatalog>;
  }
  const map = new Map<string, RegisteredCatalog>();
  for (const def of catalogs) {
    const reg = registerV1Catalog(def);
    if (!reg.ok) {
      const first = reg.errors[0];
      throw new Error(
        `HostlessAdmission failed to register catalog ${describeUntrustedValue((def as { catalogId?: unknown })?.catalogId)}: ` +
          `${first?.code ?? "schema_invalid"} at "${first?.pointer ?? ""}": ${first?.message ?? "invalid catalog"}`,
      );
    }
    if (map.has(reg.catalog.catalogId)) {
      throw new Error(`HostlessAdmission duplicate catalogId "${reg.catalog.catalogId}"`);
    }
    map.set(reg.catalog.catalogId, reg.catalog);
  }
  return map;
}

/**
 * Host-free strict A2UI v1.0 admission gate (ADR-068 O2 (c)).
 * Runs the same zero-codegen interpreter before a renderer mounts or updates any surface:
 * rejects `{messages}` wrappers, nested arrays, non-`"1.0"` versions, legacy bare component
 * mixins (`accessibility`, `checks`, `catalogId`, `metadata`), unknown catalogs/components,
 * invalid pointers/depth/topology and schema violations atomically before `runtime.process`.
 */
export class HostlessAdmission {
  readonly #validator: A2uiV1MessageValidator;
  readonly #diagnostics: ((diagnostic: HostlessDiagnostic) => void) | undefined;
  #inFlight = false;

  constructor(options: HostlessAdmissionOptions) {
    const catalogMap = normalizeCatalogMap(options.catalogs);
    this.#validator = new A2uiV1MessageValidator(catalogMap, options.validationConfig);
    this.#diagnostics = options.diagnostics;
  }

  hasSurface(surfaceId: string): boolean {
    return this.#validator.hasSurface(surfaceId);
  }

  #reentrantError(): A2uiMessageValidationError {
    return {
      category: "IntegrityError",
      code: "schema_invalid",
      pointer: "",
      message: "Reentrant hostless admission call rejected while another batch is in flight",
    };
  }

  validate(input: unknown, callConfig?: ValidationConfig): HostlessValidationResult {
    if (this.#inFlight) {
      return { ok: false, errors: [this.#reentrantError()] };
    }
    const res = this.#validator.validateMessages(input, callConfig);
    if (!res.ok) return { ok: false, errors: res.errors };
    return { ok: true, messages: input as readonly Record<string, unknown>[] };
  }

  /**
   * Validates `input` whole before calling `target.process` and commits validator surface state
   * only after the renderer's whole-batch preflight accepts the batch. Rejected or reentrant
   * batches never mount, mutate, or leak surface IDs into validator state.
   */
  process(
    target: HostlessRuntimeTarget,
    input: unknown,
    callConfig?: ValidationConfig,
  ): HostlessProcessResult {
    if (this.#inFlight) {
      const err = this.#reentrantError();
      if (this.#diagnostics) {
        this.#diagnostics({
          kind: "a2ui_error",
          code: err.code,
          message: err.message,
          path: err.pointer,
        });
      }
      return { ok: false, admitted: false, errors: [err], runtimeErrors: [] };
    }
    this.#inFlight = true;
    try {
      const prepared = this.#validator.prepareMessages(input, callConfig);
      if (!prepared.ok) {
        if (this.#diagnostics) {
          for (const err of prepared.errors) {
            this.#diagnostics({
              kind: "a2ui_error",
              ...(err.surfaceId !== undefined ? { surfaceId: err.surfaceId } : {}),
              code: err.code,
              message: err.message,
              path: err.pointer,
            });
          }
        }
        return { ok: false, admitted: false, errors: prepared.errors, runtimeErrors: [] };
      }
      const messages = input as readonly Record<string, unknown>[];
      const preExistingDeletedSurfaceIds: string[] = [];
      if (typeof target.surface === "function") {
        for (const msg of messages) {
          const ds = msg.deleteSurface as { surfaceId?: unknown } | undefined;
          if (ds && typeof ds.surfaceId === "string" && target.surface(ds.surfaceId) !== undefined) {
            preExistingDeletedSurfaceIds.push(ds.surfaceId);
          }
        }
      }
      const runtimeErrors = target.process(messages);
      if (didRendererRejectWholeBatch(messages, runtimeErrors, target, preExistingDeletedSurfaceIds)) {
        return { ok: false, admitted: false, errors: [], runtimeErrors };
      }
      prepared.commit();
      return { ok: true, admitted: true, errors: [], runtimeErrors };
    } finally {
      this.#inFlight = false;
    }
  }
}

export interface HostlessRuntime<T extends HostlessRuntimeTarget = HostlessRuntimeTarget> {
  readonly runtime: T;
  readonly admission: HostlessAdmission;
  process(input: unknown, callConfig?: ValidationConfig): HostlessProcessResult;
}

/**
 * Wraps a `SurfaceRuntime` (or any `HostlessRuntimeTarget`) with strict pre-mount A2UI v1.0
 * admission for Host-free use.
 */
export function createHostlessRuntime<T extends HostlessRuntimeTarget>(
  runtime: T,
  options: HostlessAdmissionOptions,
): HostlessRuntime<T> {
  const admission = new HostlessAdmission(options);
  return {
    runtime,
    admission,
    process(input: unknown, callConfig?: ValidationConfig): HostlessProcessResult {
      return admission.process(runtime, input, callConfig);
    },
  };
}
