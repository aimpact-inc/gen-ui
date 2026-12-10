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
      readonly runtimeErrors: readonly [];
    };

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

  constructor(options: HostlessAdmissionOptions) {
    const catalogMap = normalizeCatalogMap(options.catalogs);
    this.#validator = new A2uiV1MessageValidator(catalogMap, options.validationConfig);
    this.#diagnostics = options.diagnostics;
  }

  hasSurface(surfaceId: string): boolean {
    return this.#validator.hasSurface(surfaceId);
  }

  validate(input: unknown, callConfig?: ValidationConfig): HostlessValidationResult {
    const res = this.#validator.validateMessages(input, callConfig);
    if (!res.ok) return { ok: false, errors: res.errors };
    return { ok: true, messages: input as readonly Record<string, unknown>[] };
  }

  /**
   * Validates `input` whole before calling `target.process`. Rejected batches never reach
   * the renderer and never mount or mutate a surface.
   */
  process(
    target: HostlessRuntimeTarget,
    input: unknown,
    callConfig?: ValidationConfig,
  ): HostlessProcessResult {
    const validated = this.validate(input, callConfig);
    if (!validated.ok) {
      if (this.#diagnostics) {
        for (const err of validated.errors) {
          this.#diagnostics({
            kind: "a2ui_error",
            ...(err.surfaceId !== undefined ? { surfaceId: err.surfaceId } : {}),
            code: err.code,
            message: err.message,
            path: err.pointer,
          });
        }
      }
      return { ok: false, admitted: false, errors: validated.errors, runtimeErrors: [] };
    }
    const runtimeErrors = target.process(validated.messages);
    return { ok: true, admitted: true, errors: [], runtimeErrors };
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
