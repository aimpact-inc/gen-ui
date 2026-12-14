/**
 * UI-free `@aimpact-inc/gen-ui-host` public API backed by Rust/WASM (`crates/gen-ui-host` +
 * `crates/gen-ui-wasm`). Zero Node, NSH, DOM, or WebWorker type dependencies.
 */

import {
  admitUiInitial,
  precheckRestoreRecordPersisted,
  projectEvidence,
  projectPersisted,
  projectSnapshotRoot,
  projectSubmittedComponents,
  unpersistableError,
} from "./persisted.ts";
import {
  DEFAULT_REPORT_ROLE_SETS,
  DEFAULT_STANDARD_CATALOG_ID,
  FORBIDDEN_DATA_PATH_SEGMENTS,
  MAX_GLOBAL_DEPTH,
  type A2uiMessageValidationError,
  type AdmissionError,
  type AdmittedBindingRecord,
  type BlockStatus,
  type CatalogDefinition,
  type CatalogPolicy,
  type CheckedTextField,
  type ComAimpactGenuiDeclaration,
  type ComAimpactGenuiHostBoundDeclaration,
  type CommonTypeName,
  type ComponentChildRefs,
  type ComponentInstance,
  type ComponentKindClass,
  type CoreActionResult,
  type CoreBatchResult,
  type CoreDataReadResult,
  type CoreDataWriteResult,
  type CoreError,
  type CoreSurfaceSummary,
  type CoreSurfaceValidatorOptions,
  type CoreValidationMode,
  type DepthOrPathViolation,
  type DomainComponentAdapter,
  type EditResult,
  type EvidenceNumber,
  type ExtractedChildRef,
  type FilterSelection,
  type FunctionDefinition,
  type HostBoundIdentity,
  type HostItemConfig,
  type HostItemRecord,
  type HostlessAdmissionLike,
  type HostlessAdmissionOptions,
  type HostlessDiagnostic,
  type HostlessProcessResult,
  type HostlessRuntime,
  type HostlessRuntimeTarget,
  type HostlessValidationResult,
  type JsonSchema,
  type ModelTextFormat,
  type NumberCheckHook,
  type NumberCheckOptions,
  type NumberCheckScope,
  type NumberComparator,
  type NumberComparatorConfig,
  type NumberExemptionInput,
  type NumberExemptionPredicate,
  type NumberScanOptions,
  type ParsedText,
  type Presentation,
  type PresentationError,
  type PresentationLimits,
  type PresentationPolicy,
  type PresentationsConfig,
  type PresentationTurnUsage,
  type ProjectSurfaceInput,
  type RegisterCatalogOptions,
  type RegisterCatalogResult,
  type RegisteredCatalog,
  type RegisteredComponent,
  type RegisteredFunction,
  type RegistrationFinding,
  type RendererReadEnvelope,
  type ReportAdmitOptions,
  type ReportAdmitResult,
  type ReportBindingRecord,
  type ReportError,
  type ReportErrorCode,
  type ReportNumberToken,
  type RerunHandler,
  type RerunResult,
  type RetryErrorCode,
  type RetryResult,
  type SchemaEvalStringMatch,
  type SelectComponent,
  type SelectFilterSpec,
  type SnapshotProjectionResult,
  type SnapshotValidationResult,
  type SnapshotValidator,
  type SurfaceSummaryEnvelope,
  type TextDocument,
  type TopologyEntry,
  type TurnQuotaTrackerLike,
  type ValidateComponentOptions,
  type ValidateComponentResult,
  type ValidateFunctionCallOptions,
  type ValidationConfig,
  type VisibleWhen,
  type VisibleWhenRule,
  type AdmitOptions,
  type AdmitResult,
  COM_AIMPACT_GENUI_EXTENSION_KEY,
} from "./types.ts";
import { getWasm } from "./wasm-runtime.ts";

export * from "./types.ts";

// --- Internal handle registries & GC cleanup ------------------------------------------------

const CATALOG_HANDLES = new WeakMap<RegisteredCatalog, number>();
const QUOTA_HANDLES = new WeakMap<TurnQuotaTrackerLike, number>();

type FinalizerKind =
  | "catalog"
  | "validator"
  | "prepared"
  | "quota"
  | "comparator"
  | "item"
  | "core_validator"
  | "core_data_model"
  | "reader_state";

const HANDLE_FINALIZER:
  | {
      register(
        target: object,
        heldValue: readonly [FinalizerKind, number],
        unregisterToken?: object,
      ): void;
      unregister(unregisterToken: object): boolean;
    }
  | undefined =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry(([kind, handle]: readonly [FinalizerKind, number]) => {
        try {
          const w = getWasm();
          if (kind === "catalog") w.host_catalog_free(handle);
          else if (kind === "validator") w.host_validator_free(handle);
          else if (kind === "prepared") w.host_validator_discard_prepared(handle);
          else if (kind === "quota") w.host_quota_free(handle);
          else if (kind === "comparator") w.host_comparator_free(handle);
          else if (kind === "item") w.host_item_free(handle);
          else if (kind === "core_validator") w.core_validator_free(handle);
          else if (kind === "core_data_model") w.core_data_model_free(handle);
          else if (kind === "reader_state") w.core_reader_state_free(handle);
        } catch {
          // Ignore teardown errors during isolate shutdown.
        }
      })
    : undefined;

function registerFinalizer(
  target: object,
  kind: FinalizerKind,
  handle: number,
  unregisterToken?: object,
): void {
  HANDLE_FINALIZER?.register(target, [kind, handle], unregisterToken);
}

function unregisterFinalizer(token: object): void {
  HANDLE_FINALIZER?.unregister(token);
}

// --- Pure JS value/pointer helpers ----------------------------------------------------------

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function ownGet<T>(
  obj: Readonly<Record<string, T>> | undefined | null,
  key: string,
): T | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

export function describeUntrustedValue(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
    case "boolean":
    case "undefined":
    case "bigint":
      return String(value);
    case "symbol":
      return "<symbol>";
    case "function":
      return "<function>";
    case "object":
      return Array.isArray(value) ? "<array>" : "<object>";
    default:
      return "<unknown>";
  }
}

export function escapePointerToken(token: string): string {
  return token.replaceAll("~", "~0").replaceAll("/", "~1");
}

export function unescapePointerToken(token: string): string {
  return token.replaceAll("~1", "/").replaceAll("~0", "~");
}

const LOCAL_DEFS_PREFIX = "#/$defs/";
const POINTER_TOKEN_RE = /^(?:[^~/]|~[01])*$/;
const STRICT_NON_EMPTY_POINTER_RE = /^(\/([^~/]|~[01])*)+$/;
const RELAXED_DATA_PATH_RE =
  /^(?:(?:\/(?:[^~/]|~[01])*)*|(?:[^~/]|~[01])+(?:\/(?:[^~/]|~[01])*)*)$/;

export function localDefName(ref: string): string | null {
  if (!ref.startsWith(LOCAL_DEFS_PREFIX)) return null;
  const token = ref.slice(LOCAL_DEFS_PREFIX.length);
  return POINTER_TOKEN_RE.test(token) ? unescapePointerToken(token) : null;
}

export function joinPointer(base: string, token: string | number): string {
  return `${base}/${escapePointerToken(String(token))}`;
}

export function isStrictJsonPointer(
  path: string,
  options: { readonly allowEmpty?: boolean } = {},
): boolean {
  if (path === "") return options.allowEmpty ?? false;
  return STRICT_NON_EMPTY_POINTER_RE.test(path);
}

export function isRelaxedDataPath(path: string): boolean {
  return RELAXED_DATA_PATH_RE.test(path);
}

export function findForbiddenDataPathSegment(path: string): string | null {
  for (const rawSegment of path.split("/")) {
    if (rawSegment.length === 0) continue;
    const decoded = rawSegment.replace(/~([01])/g, (_, g: string) => (g === "1" ? "/" : "~"));
    if (FORBIDDEN_DATA_PATH_SEGMENTS.has(decoded)) {
      return decoded;
    }
  }
  return null;
}

export function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonDeepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  if (typeof a === "object" && typeof b === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const aKeys = Object.keys(ao);
    const bKeys = Object.keys(bo);
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) {
      if (!Object.hasOwn(bo, k) || !jsonDeepEqual(ao[k], bo[k])) return false;
    }
    return true;
  }
  return false;
}

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

// --- Safe JSON crossing helpers -------------------------------------------------------------

/**
 * Serializes an untrusted JS value for WASM without throwing on circular references or BigInt.
 * On cycles, expands to depth `MAX_GLOBAL_DEPTH + 3` so Rust's depth guard reports the exact
 * `RecursionError` at the offending pointer.
 */
function boundedCloneForJson(value: unknown, depth: number): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "object") return null;
  if (depth > MAX_GLOBAL_DEPTH + 3) return null;
  if (Array.isArray(value)) {
    return value.map((item) => boundedCloneForJson(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const val = (value as Record<string, unknown>)[key];
    if (val !== undefined) out[key] = boundedCloneForJson(val, depth + 1);
  }
  return out;
}

function safeJsonStringify(value: unknown): string {
  try {
    const s = JSON.stringify(value);
    return s === undefined ? "null" : s;
  } catch {
    return JSON.stringify(boundedCloneForJson(value, 0));
  }
}

function serializeCatalogsSpec(catalogs: ReadonlyMap<string, RegisteredCatalog>): string {
  const entries: unknown[] = [];
  for (const [id, cat] of catalogs.entries()) {
    const handle = CATALOG_HANDLES.get(cat);
    if (handle !== undefined) {
      entries.push({ id, handle });
    } else {
      entries.push({ id, definition: cat.definition });
    }
  }
  return JSON.stringify(entries);
}

function serializeCatalogPolicy(policy: CatalogPolicy | undefined): string | undefined {
  if (!policy) return undefined;
  return JSON.stringify({
    allowedMembers: policy.allowedMembers ? Array.from(policy.allowedMembers) : undefined,
  });
}

function serializePresentationPolicy(policy: PresentationPolicy): Record<string, unknown> {
  const out: Record<string, unknown> = {
    presentation: policy.presentation,
    limits: { ...policy.limits },
  };
  if (policy.allowedComponents !== undefined) {
    out.allowedComponents = Array.from(policy.allowedComponents);
  }
  if (policy.reportRoles !== undefined) {
    const roles: Record<string, string[]> = {};
    if (policy.reportRoles.layout) roles.layout = Array.from(policy.reportRoles.layout);
    if (policy.reportRoles.narrative) roles.narrative = Array.from(policy.reportRoles.narrative);
    if (policy.reportRoles.callout) roles.callout = Array.from(policy.reportRoles.callout);
    if (policy.reportRoles.filter) roles.filter = Array.from(policy.reportRoles.filter);
    out.reportRoles = roles;
  }
  return out;
}

interface WireChildRefs {
  singleRefs?: string[];
  listRefs?: string[];
  nestedRefs?: Record<string, string[]>;
}

interface WireRegisteredComponent {
  catalogId: string;
  name: string;
  schema: JsonSchema;
  hostBound?: ComAimpactGenuiHostBoundDeclaration;
  textFormat?: Record<string, "markdown-subset">;
  checkable: boolean;
  childRefs: WireChildRefs;
  allowedParents?: string[];
  allowedChildren?: string[];
}

interface WireRegisteredFunction {
  catalogId: string;
  name: string;
  schema: FunctionDefinition;
  returnType: string;
  allowedCallers: "rendererOnly" | "agentOnly" | "rendererOrAgent";
  requiresUserActivation: boolean;
}

function hydrateChildRefs(wire: WireChildRefs): ComponentChildRefs {
  const nestedRefs: Record<string, ReadonlySet<string>> = {};
  if (wire.nestedRefs) {
    for (const [k, vals] of Object.entries(wire.nestedRefs)) {
      nestedRefs[k] = new Set(vals);
    }
  }
  return {
    singleRefs: new Set(wire.singleRefs ?? []),
    listRefs: new Set(wire.listRefs ?? []),
    nestedRefs,
  };
}

function hydrateRegisteredCatalog(
  rawCatalog: unknown,
  parsed: {
    handle: number;
    catalog: {
      catalogId: string;
      protocolVersion: string;
      components: WireRegisteredComponent[];
      functions: WireRegisteredFunction[];
    };
  },
): RegisteredCatalog {
  const components = new Map<string, RegisteredComponent>();
  for (const c of parsed.catalog.components) {
    components.set(c.name, {
      catalogId: c.catalogId,
      name: c.name,
      schema: c.schema,
      ...(c.hostBound !== undefined ? { hostBound: c.hostBound } : {}),
      textFormat: c.textFormat ?? {},
      checkable: c.checkable,
      childRefs: hydrateChildRefs(c.childRefs),
      ...(c.allowedParents !== undefined ? { allowedParents: c.allowedParents } : {}),
      ...(c.allowedChildren !== undefined ? { allowedChildren: c.allowedChildren } : {}),
    });
  }
  const functions = new Map<string, RegisteredFunction>();
  for (const f of parsed.catalog.functions) {
    functions.set(f.name, {
      catalogId: f.catalogId,
      name: f.name,
      schema: f.schema,
      returnType: f.returnType,
      allowedCallers: f.allowedCallers,
      requiresUserActivation: f.requiresUserActivation,
    });
  }
  const catalog: RegisteredCatalog = {
    catalogId: parsed.catalog.catalogId,
    protocolVersion: parsed.catalog.protocolVersion,
    definition: rawCatalog as CatalogDefinition,
    components,
    functions,
  };
  CATALOG_HANDLES.set(catalog, parsed.handle);
  registerFinalizer(catalog, "catalog", parsed.handle);
  return catalog;
}

function toNullProtoMap<T>(record: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = Object.create(null);
  for (const key of Object.keys(record)) {
    out[key] = record[key]!;
  }
  return out;
}

// --- Admission & Schema primitives (WASM-backed) --------------------------------------------

export function isValidUax31Identifier(name: string, allowLeadingAt = false): boolean {
  return getWasm().host_is_valid_uax31_identifier(name, allowLeadingAt);
}

export function canonicalJson(value: unknown): string {
  return getWasm().host_canonical_json(safeJsonStringify(value));
}

export function snapshotDigest(value: unknown): string {
  return getWasm().host_snapshot_digest(safeJsonStringify(value));
}

export function validatePayloadDepthAndPaths(
  value: unknown,
  startDepth = 0,
  basePointer = "",
  checkBindingPaths = true,
): DepthOrPathViolation | null {
  const raw = getWasm().host_validate_payload_depth_and_paths(
    safeJsonStringify(value),
    startDepth,
    basePointer,
    checkBindingPaths,
  );
  return JSON.parse(raw) as DepthOrPathViolation | null;
}

export function registerV1Catalog(rawCatalog: unknown): RegisterCatalogResult {
  if (!isPlainObject(rawCatalog)) {
    return {
      ok: false,
      errors: [
        {
          code: "schema_invalid",
          pointer: "",
          message: `Catalog definition must be an object, got ${describeUntrustedValue(rawCatalog)}`,
        },
      ],
    };
  }
  const raw = getWasm().host_register_v1_catalog(safeJsonStringify(rawCatalog));
  const parsed = JSON.parse(raw) as
    | {
        ok: true;
        handle: number;
        catalog: {
          catalogId: string;
          protocolVersion: string;
          components: WireRegisteredComponent[];
          functions: WireRegisteredFunction[];
        };
      }
    | { ok: false; errors: AdmissionError[] };
  if (!parsed.ok) return { ok: false, errors: parsed.errors };
  return { ok: true, catalog: hydrateRegisteredCatalog(rawCatalog, parsed) };
}

export function registerCatalog(
  rawCatalog: unknown,
  options: RegisterCatalogOptions = {},
): RegisterCatalogResult {
  if (!isPlainObject(rawCatalog)) {
    return {
      ok: false,
      errors: [
        {
          code: "schema_invalid",
          pointer: "",
          message: `Catalog definition must be an object, got ${describeUntrustedValue(rawCatalog)}`,
        },
      ],
    };
  }
  const profileEnabled = options.profileEnabled ?? true;
  const raw = getWasm().host_register_catalog(safeJsonStringify(rawCatalog), profileEnabled);
  const parsed = JSON.parse(raw) as
    | {
        ok: true;
        handle: number;
        catalog: {
          catalogId: string;
          protocolVersion: string;
          components: WireRegisteredComponent[];
          functions: WireRegisteredFunction[];
        };
      }
    | { ok: false; errors: AdmissionError[] };
  if (!parsed.ok) return { ok: false, errors: parsed.errors };
  return { ok: true, catalog: hydrateRegisteredCatalog(rawCatalog, parsed) };
}

export function checkCatalogRegistration(
  catalog: unknown,
  options?: RegisterCatalogOptions,
): RegistrationFinding[] {
  const res = registerCatalog(catalog, options);
  if (res.ok) return [];
  return res.errors.map((err) => ({
    check: "registration",
    code: err.code,
    pointer: err.pointer,
    message: err.message,
  }));
}

export function assertCatalogRegistration(
  catalog: unknown,
  options?: RegisterCatalogOptions,
): RegisteredCatalog {
  const res = registerCatalog(catalog, options);
  if (res.ok) return res.catalog;
  const detail = res.errors.map((e) => `${e.code} at "${e.pointer}": ${e.message}`).join("; ");
  throw new Error(`Catalog registration failed: ${detail}`);
}

export function validateSupportedSchemaSubset(
  schema: unknown,
  catalog: CatalogDefinition | undefined,
  pointer = "",
): AdmissionError[] {
  const raw = getWasm().host_validate_supported_schema_subset(
    safeJsonStringify(schema),
    safeJsonStringify(catalog ?? {}),
    pointer,
  );
  return JSON.parse(raw) as AdmissionError[];
}

export function validateValueAgainstSchema(
  value: unknown,
  schema: JsonSchema,
  catalog?: CatalogDefinition,
  pointer = "",
  extraAllowedKeys?: ReadonlySet<string>,
): AdmissionError[] {
  const raw = getWasm().host_validate_value_against_schema(
    safeJsonStringify(value),
    safeJsonStringify(schema),
    catalog ? safeJsonStringify(catalog) : undefined,
    pointer,
    extraAllowedKeys ? JSON.stringify(Array.from(extraAllowedKeys)) : undefined,
    false,
  );
  const parsed = JSON.parse(raw) as { errors: AdmissionError[] };
  return parsed.errors;
}

export function validateValueAgainstSchemaWithText(
  value: unknown,
  schema: JsonSchema,
  catalog?: CatalogDefinition,
  pointer = "",
  extraAllowedKeys?: ReadonlySet<string>,
): { readonly errors: AdmissionError[]; readonly textMatches: SchemaEvalStringMatch[] } {
  const raw = getWasm().host_validate_value_against_schema(
    safeJsonStringify(value),
    safeJsonStringify(schema),
    catalog ? safeJsonStringify(catalog) : undefined,
    pointer,
    extraAllowedKeys ? JSON.stringify(Array.from(extraAllowedKeys)) : undefined,
    true,
  );
  return JSON.parse(raw) as { errors: AdmissionError[]; textMatches: SchemaEvalStringMatch[] };
}

export function validateCommonType(
  definitionName: CommonTypeName,
  value: unknown,
  catalog?: CatalogDefinition,
  pointer = "",
): AdmissionError[] {
  const raw = getWasm().host_validate_common_type(
    definitionName,
    safeJsonStringify(value),
    catalog ? safeJsonStringify(catalog) : undefined,
    pointer,
  );
  return JSON.parse(raw) as AdmissionError[];
}

export function extractComponentChildRefs(
  schema: JsonSchema,
  catalog?: CatalogDefinition,
): ComponentChildRefs {
  const raw = getWasm().host_extract_component_child_refs(
    safeJsonStringify(schema),
    catalog ? safeJsonStringify(catalog) : undefined,
  );
  return hydrateChildRefs(JSON.parse(raw) as WireChildRefs);
}

export function extractComponentChildren(
  comp: ComponentInstance,
  childRefs: ComponentChildRefs,
  compPointer: string,
): ExtractedChildRef[] {
  const wireRefs = {
    singleRefs: Array.from(childRefs.singleRefs),
    listRefs: Array.from(childRefs.listRefs),
    nestedRefs: Object.fromEntries(
      Object.entries(childRefs.nestedRefs).map(([k, s]) => [k, Array.from(s)]),
    ),
  };
  const raw = getWasm().host_extract_component_children(
    safeJsonStringify(comp),
    JSON.stringify(wireRefs),
    compPointer,
  );
  return JSON.parse(raw) as ExtractedChildRef[];
}

function serializeTopologyEntries(
  byId: ReadonlyMap<string, TopologyEntry>,
  catalogs?: ReadonlyMap<string, RegisteredCatalog>,
): string {
  const out: unknown[] = [];
  for (const [id, entry] of byId.entries()) {
    let catalogHandle: number | undefined;
    let componentName: string | undefined;
    if (entry.def && catalogs) {
      const cat = catalogs.get(entry.def.catalogId);
      if (cat) {
        catalogHandle = CATALOG_HANDLES.get(cat);
        componentName = entry.def.name;
      }
    }
    out.push({
      id,
      comp: entry.comp,
      pointer: entry.pointer,
      ...(catalogHandle !== undefined ? { catalogHandle, componentName } : {}),
    });
  }
  return JSON.stringify(out);
}

export function collectReachableComponentIds(
  byId: ReadonlyMap<string, TopologyEntry>,
  startId = "root",
  excludeFieldPaths?: ReadonlySet<string>,
): Set<string> {
  const raw = getWasm().host_collect_reachable_component_ids(
    serializeTopologyEntries(byId),
    startId,
    excludeFieldPaths ? JSON.stringify(Array.from(excludeFieldPaths)) : undefined,
  );
  return new Set(JSON.parse(raw) as string[]);
}

export function collectTemplateReachableIds(byId: ReadonlyMap<string, TopologyEntry>): Set<string> {
  const raw = getWasm().host_collect_template_reachable_ids(serializeTopologyEntries(byId));
  return new Set(JSON.parse(raw) as string[]);
}

export function validateSurfaceTopology(
  byId: ReadonlyMap<string, TopologyEntry>,
  config: ValidationConfig = {},
  surfaceId?: string,
  rootPointer = "/components",
): A2uiMessageValidationError[] {
  const raw = getWasm().host_validate_surface_topology(
    serializeTopologyEntries(byId),
    JSON.stringify(config),
    surfaceId,
    rootPointer,
  );
  return JSON.parse(raw) as A2uiMessageValidationError[];
}

export function validateV1FunctionCall(
  call: Record<string, unknown>,
  pointer: string,
  options: ValidateFunctionCallOptions,
): A2uiMessageValidationError[] {
  const raw = getWasm().host_validate_v1_function_call(
    safeJsonStringify(call),
    pointer,
    JSON.stringify({
      catalogs: JSON.parse(serializeCatalogsSpec(options.catalogs)),
      surfaceDefaultCatalogId: options.surfaceDefaultCatalogId,
      allowUnknownElements: options.allowUnknownElements,
      callerRole: options.callerRole,
      surfaceId: options.surfaceId,
    }),
  );
  return JSON.parse(raw) as A2uiMessageValidationError[];
}

export function validateV1Component(
  rawComp: unknown,
  options: ValidateComponentOptions,
): ValidateComponentResult {
  const raw = getWasm().host_validate_v1_component(
    safeJsonStringify(rawComp),
    JSON.stringify({
      catalogs: JSON.parse(serializeCatalogsSpec(options.catalogs)),
      surfaceDefaultCatalogId: options.surfaceDefaultCatalogId,
      config: options.config,
      surfaceId: options.surfaceId,
      pointer: options.pointer ?? "",
      collectText: options.collectText ?? false,
    }),
  );
  const parsed = JSON.parse(raw) as
    | {
        ok: true;
        component: ComponentInstance;
        catalogId: string;
        hasDef: boolean;
        textMatches?: SchemaEvalStringMatch[];
      }
    | {
        ok: false;
        errors: A2uiMessageValidationError[];
        textMatches?: SchemaEvalStringMatch[];
      };
  if (!parsed.ok) {
    return {
      ok: false,
      errors: parsed.errors,
      ...(parsed.textMatches !== undefined ? { textMatches: parsed.textMatches } : {}),
    };
  }
  const def = parsed.hasDef
    ? options.catalogs.get(parsed.catalogId)?.components.get(parsed.component.component)
    : undefined;
  return {
    ok: true,
    outcome: {
      component: parsed.component,
      catalogId: parsed.catalogId,
      ...(def !== undefined ? { def } : {}),
      ...(parsed.textMatches !== undefined ? { textMatches: parsed.textMatches } : {}),
    },
  };
}

// --- Stateful A2uiV1MessageValidator (WASM-backed) ------------------------------------------

export class A2uiV1MessageValidator {
  readonly #handle: number;

  constructor(
    catalogs: ReadonlyMap<string, RegisteredCatalog>,
    defaultConfig: ValidationConfig = {},
  ) {
    this.#handle = getWasm().host_validator_create(
      serializeCatalogsSpec(catalogs),
      JSON.stringify(defaultConfig),
    );
    registerFinalizer(this, "validator", this.#handle);
  }

  hasSurface(surfaceId: string): boolean {
    return getWasm().host_validator_has_surface(this.#handle, surfaceId);
  }

  getSurfaceComponentIds(surfaceId: string): ReadonlySet<string> {
    const raw = getWasm().host_validator_surface_component_ids(this.#handle, surfaceId);
    return new Set(JSON.parse(raw) as string[]);
  }

  prepareMessages(
    messages: unknown,
    callConfig?: ValidationConfig,
  ):
    | { readonly ok: true; readonly commit: () => void; readonly discard: () => void }
    | { readonly ok: false; readonly errors: A2uiMessageValidationError[] } {
    if (!Array.isArray(messages)) {
      const errors: A2uiMessageValidationError[] = [];
      if (isPlainObject(messages) && Object.hasOwn(messages, "messages")) {
        errors.push({
          category: "ValidationError",
          code: "schema_invalid",
          pointer: "",
          message:
            'A2UI v1.0 requires a top-level JSON array of message objects; "{messages}" wrapper objects are rejected',
        });
      } else {
        errors.push({
          category: "ValidationError",
          code: "schema_invalid",
          pointer: "",
          message: `A2UI v1.0 message payload must be a JSON array, got ${describeUntrustedValue(messages)}`,
        });
      }
      return { ok: false, errors };
    }
    const raw = getWasm().host_validator_prepare_messages(
      this.#handle,
      safeJsonStringify(messages),
      callConfig ? JSON.stringify(callConfig) : undefined,
    );
    const parsed = JSON.parse(raw) as
      | { ok: true; prepareId: number }
      | { ok: false; errors: A2uiMessageValidationError[] };
    if (!parsed.ok) return { ok: false, errors: parsed.errors };
    let settled = false;
    const token = {};
    const outcome = {
      ok: true as const,
      commit: () => {
        if (settled) return;
        settled = true;
        unregisterFinalizer(token);
        getWasm().host_validator_commit_prepared(parsed.prepareId);
      },
      discard: () => {
        if (settled) return;
        settled = true;
        unregisterFinalizer(token);
        getWasm().host_validator_discard_prepared(parsed.prepareId);
      },
    };
    registerFinalizer(outcome, "prepared", parsed.prepareId, token);
    return outcome;
  }

  validateMessages(
    messages: unknown,
    callConfig?: ValidationConfig,
  ): { readonly ok: true } | { readonly ok: false; readonly errors: A2uiMessageValidationError[] } {
    if (!Array.isArray(messages)) {
      return this.prepareMessages(messages, callConfig) as {
        readonly ok: false;
        readonly errors: A2uiMessageValidationError[];
      };
    }
    const raw = getWasm().host_validator_validate_messages(
      this.#handle,
      safeJsonStringify(messages),
      callConfig ? JSON.stringify(callConfig) : undefined,
    );
    const parsed = JSON.parse(raw) as
      | { ok: true }
      | { ok: false; errors: A2uiMessageValidationError[] };
    return parsed.ok ? { ok: true } : { ok: false, errors: parsed.errors };
  }
}

export function validateA2uiMessages(
  messages: unknown,
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  config: ValidationConfig = {},
): { readonly ok: true } | { readonly ok: false; readonly errors: A2uiMessageValidationError[] } {
  const validator = new A2uiV1MessageValidator(catalogs, config);
  return validator.validateMessages(messages);
}

// --- HostlessAdmission & createHostlessRuntime ----------------------------------------------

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
      const noneDeleted = preExistingDeletedSurfaceIds.every(
        (id) => target.surface!(id) !== undefined,
      );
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

export class HostlessAdmission implements HostlessAdmissionLike {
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
      try {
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
          prepared.discard();
          return { ok: false, admitted: false, errors: [], runtimeErrors };
        }
        prepared.commit();
        return { ok: true, admitted: true, errors: [], runtimeErrors };
      } catch (err) {
        prepared.discard();
        throw err;
      }
    } finally {
      this.#inFlight = false;
    }
  }
}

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

// --- Host-binding profile (D3) --------------------------------------------------------------

export function validateComAimpactGenuiDeclaration(
  raw: unknown,
  pointer = "",
):
  | { readonly ok: true; readonly declaration: ComAimpactGenuiDeclaration }
  | { readonly ok: false; readonly error: AdmissionError } {
  const res = getWasm().host_validate_com_aimpact_genui_declaration(
    safeJsonStringify(raw),
    pointer,
  );
  return JSON.parse(res) as
    | { ok: true; declaration: ComAimpactGenuiDeclaration }
    | { ok: false; error: AdmissionError };
}

export function isExactDataBindingSchema(
  schema: JsonSchema,
  catalog: CatalogDefinition,
): boolean {
  return getWasm().host_is_exact_data_binding_schema(
    safeJsonStringify(schema),
    safeJsonStringify(catalog),
  );
}

export function isExactVisibleWhenSchema(
  schema: JsonSchema,
  catalog: CatalogDefinition,
): boolean {
  return getWasm().host_is_exact_visible_when_schema(
    safeJsonStringify(schema),
    safeJsonStringify(catalog),
  );
}

export function checkModelChannelMembers(
  payload: unknown,
  policy?: CatalogPolicy,
): AdmissionError[] {
  const raw = getWasm().host_check_model_channel_members(
    safeJsonStringify(payload),
    serializeCatalogPolicy(policy),
  );
  return JSON.parse(raw) as AdmissionError[];
}

export function parseUiInputPath(
  path: string,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "schema_invalid" | "input_path_outside_ui"; readonly reason: string } {
  return JSON.parse(getWasm().host_parse_ui_input_path(path)) as
    | { ok: true }
    | { ok: false; code: "schema_invalid" | "input_path_outside_ui"; reason: string };
}

export function parseHostBindingPath(
  path: string,
): { readonly ok: true; readonly name: string } | { readonly ok: false; readonly reason: string } {
  return JSON.parse(getWasm().host_parse_host_binding_path(path)) as
    | { ok: true; name: string }
    | { ok: false; reason: string };
}

export function checkHostBoundSyntax(
  comp: ComponentInstance,
  hostBound: ComAimpactGenuiHostBoundDeclaration,
  compPointer: string,
): AdmissionError[] {
  const raw = getWasm().host_check_host_bound_syntax(
    safeJsonStringify(comp),
    JSON.stringify(hostBound),
    compPointer,
  );
  return JSON.parse(raw) as AdmissionError[];
}

export function checkComponentChannelRules(
  comp: ComponentInstance,
  def: RegisteredComponent | undefined,
  catalog: CatalogDefinition | undefined,
  compPointer: string,
  policy: CatalogPolicy | undefined,
  profileEnabled: boolean,
  errors: AdmissionError[],
): void {
  let catHandle: number | undefined;
  let compName: string | undefined;
  if (def && catalog) {
    const reg = registerCatalog(catalog, { profileEnabled });
    if (reg.ok) {
      catHandle = CATALOG_HANDLES.get(reg.catalog);
      compName = def.name;
    }
  }
  const raw = getWasm().host_check_component_channel_rules(
    safeJsonStringify(comp),
    catHandle,
    compName,
    compPointer,
    serializeCatalogPolicy(policy),
    profileEnabled,
  );
  for (const err of JSON.parse(raw) as AdmissionError[]) {
    errors.push(err);
  }
}

export function findNestedFunctionCall(value: unknown, pointer: string): string | null {
  return getWasm().host_find_nested_function_call(safeJsonStringify(value), pointer) ?? null;
}

export function collectComponentTextFields(
  comp: ComponentInstance,
  def: RegisteredComponent,
  catalog: CatalogDefinition,
  compPointer: string,
): CheckedTextField[] {
  const reg = registerCatalog(catalog, { profileEnabled: true });
  if (!reg.ok) return [];
  const handle = CATALOG_HANDLES.get(reg.catalog);
  if (handle === undefined) return [];
  const raw = getWasm().host_collect_component_text_fields(
    safeJsonStringify(comp),
    handle,
    def.name,
    compPointer,
  );
  return JSON.parse(raw) as CheckedTextField[];
}

export function snapshotValidatorKey(catalogId: string, componentName: string): string {
  return `${catalogId}#${componentName}`;
}

export function lookupComponentCatalog(
  comp: ComponentInstance,
  pointer: string,
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  defaultCatalogId: string,
):
  | { readonly ok: true; readonly catalogId: string; readonly catalog: RegisteredCatalog }
  | { readonly ok: false; readonly error: AdmissionError } {
  const catalogId = typeof comp["@catalogId"] === "string" ? comp["@catalogId"] : defaultCatalogId;
  const catalog = catalogs.get(catalogId);
  if (!catalog) {
    return {
      ok: false,
      error: {
        code: "catalog_not_installed",
        pointer: typeof comp["@catalogId"] === "string" ? `${pointer}/@catalogId` : pointer,
        message: `Catalog "${catalogId}" is not installed`,
      },
    };
  }
  return { ok: true, catalogId, catalog };
}

export function admitSnapshotValue(
  validate: SnapshotValidator,
  raw: unknown,
  project?: (snapshotRoot: unknown) => SnapshotProjectionResult,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error?: string } {
  const first = validate(raw);
  if (!first.ok) return first;
  if (!project) return { ok: true, value: raw };
  const projected = project(raw);
  if (!projected.ok) return projected;
  const second = validate(projected.value);
  if (!second.ok) return second;
  return { ok: true, value: projected.value };
}

// --- Raw JS snapshot/evidence side-table for callback-bridged WASM calls --------------------

const RAW_SNAP_KEY = "__genui_raw_snapshot_id__";

interface RawBridgeState {
  nextId: number;
  rawSnapshots: Map<number, unknown>;
  hasRawEvidence: boolean;
  lastRawEvidence: unknown;
  thrown: { active: boolean; error: unknown };
}

function createBridgeState(): RawBridgeState {
  return {
    nextId: 1,
    rawSnapshots: new Map(),
    hasRawEvidence: false,
    lastRawEvidence: undefined,
    thrown: { active: false, error: undefined },
  };
}

function stashRawSnapshot(state: RawBridgeState, raw: unknown): Record<string, number> {
  const id = state.nextId++;
  state.rawSnapshots.set(id, raw);
  return { [RAW_SNAP_KEY]: id };
}

function unwrapRawSnapshot(state: RawBridgeState, parsed: unknown): unknown {
  if (
    isPlainObject(parsed) &&
    Object.hasOwn(parsed, RAW_SNAP_KEY) &&
    Object.keys(parsed).length === 1 &&
    typeof parsed[RAW_SNAP_KEY] === "number"
  ) {
    const id = parsed[RAW_SNAP_KEY] as number;
    if (state.rawSnapshots.has(id)) return state.rawSnapshots.get(id);
  }
  return parsed;
}

function tryExactJsonValue(val: unknown): { ok: true; value: unknown } | { ok: false } {
  if (val === undefined) return { ok: false };
  try {
    const s = JSON.stringify(val);
    if (s === undefined) return { ok: false };
    return { ok: true, value: JSON.parse(s) };
  } catch {
    return { ok: false };
  }
}

export function admitModelSubmission(submission: unknown, options: AdmitOptions): AdmitResult {
  const state = createBridgeState();
  const callbacks: Record<string, (...args: string[]) => string> = {};

  if (options.resolver) {
    const resolver = options.resolver;
    const hasProject = options.projectSnapshot !== undefined;
    callbacks.resolver = (entryJson: string, bindingName: string) => {
      try {
        const res = resolver(JSON.parse(entryJson), bindingName);
        if (!res.ok) return JSON.stringify({ ok: false, reason: res.reason });
        if (hasProject) {
          return JSON.stringify({
            ok: true,
            snapshotRoot: stashRawSnapshot(state, res.snapshotRoot),
            sourceId: res.sourceId,
          });
        }
        const jsonReady = tryExactJsonValue(res.snapshotRoot);
        return JSON.stringify({
          ok: true,
          snapshotRoot: jsonReady.ok ? jsonReady.value : stashRawSnapshot(state, res.snapshotRoot),
          sourceId: res.sourceId,
        });
      } catch (err) {
        state.thrown = { active: true, error: err };
        return JSON.stringify({ ok: false, reason: "resolver threw" });
      }
    };
  }

  if (options.snapshotValidators) {
    const validators = options.snapshotValidators;
    callbacks.validateSnapshot = (key: string, valJson: string) => {
      try {
        const validator = validators.get(key);
        if (!validator) {
          return JSON.stringify({ ok: false, error: `No snapshot validator registered for ${key}` });
        }
        const val = unwrapRawSnapshot(state, JSON.parse(valJson));
        return JSON.stringify(validator(val));
      } catch (err) {
        state.thrown = { active: true, error: err };
        return JSON.stringify({ ok: false, error: "validator threw" });
      }
    };
  }

  if (options.projectSnapshot) {
    const projectSnapshot = options.projectSnapshot;
    callbacks.projectSnapshot = (valJson: string) => {
      try {
        const val = unwrapRawSnapshot(state, JSON.parse(valJson));
        const res = projectSnapshot(val);
        if (!res.ok) return JSON.stringify({ ok: false, error: res.error });
        return JSON.stringify({ ok: true, value: res.value });
      } catch (err) {
        state.thrown = { active: true, error: err };
        return JSON.stringify({ ok: false, error: "projectSnapshot threw" });
      }
    };
  }

  if (options.onBeforeTextCheck) {
    const onBefore = options.onBeforeTextCheck;
    callbacks.onBeforeTextCheck = (payloadJson: string) => {
      try {
        const p = JSON.parse(payloadJson) as {
          components: ComponentInstance[];
          bindings: Record<string, AdmittedBindingRecord>;
          hostBoundByComponentId: Record<string, HostBoundIdentity>;
        };
        const proceed = onBefore({
          components: p.components,
          bindings: new Map(Object.entries(p.bindings)),
          hostBoundByComponentId: new Map(Object.entries(p.hostBoundByComponentId)),
        });
        return proceed ? "true" : "false";
      } catch (err) {
        state.thrown = { active: true, error: err };
        return "false";
      }
    };
  }

  if (options.checkText) {
    const checkText = options.checkText;
    callbacks.checkText = (inputJson: string) => {
      try {
        return JSON.stringify(checkText(JSON.parse(inputJson)));
      } catch (err) {
        state.thrown = { active: true, error: err };
        return JSON.stringify({ ok: false, reason: "checkText threw" });
      }
    };
  }

  const wireOpts = {
    defaultCatalogId: options.defaultCatalogId,
    catalogs: JSON.parse(serializeCatalogsSpec(options.catalogs)),
    presentation: options.presentation,
    profileEnabled: options.profileEnabled ?? true,
    ...(options.policy ? { policy: JSON.parse(serializeCatalogPolicy(options.policy)!) } : {}),
    ...(options.trustedSources ? { trustedSources: Array.from(options.trustedSources) } : {}),
    ...(options.snapshotValidators
      ? { validatorKeys: Array.from(options.snapshotValidators.keys()) }
      : {}),
    ...(options.prior
      ? {
          prior: {
            components: options.prior.components,
            bindings: Object.fromEntries(options.prior.bindings.entries()),
            hostBoundIdentities: Object.fromEntries(options.prior.hostBoundIdentities.entries()),
            retiredHostBoundIds: Array.from(options.prior.retiredHostBoundIds),
          },
        }
      : {}),
    ...(options.validationConfig ? { validationConfig: options.validationConfig } : {}),
  };

  const raw = getWasm().host_admit_model_submission(
    safeJsonStringify(submission),
    JSON.stringify(wireOpts),
    callbacks,
  );
  if (state.thrown.active) throw state.thrown.error;

  const parsed = JSON.parse(raw) as
    | {
        ok: true;
        components: ComponentInstance[];
        bindings: Record<string, AdmittedBindingRecord>;
        hostBoundByComponentId: Record<string, HostBoundIdentity>;
      }
    | { ok: false; errors: AdmissionError[] };

  if (!parsed.ok) return { ok: false, errors: parsed.errors };
  return {
    ok: true,
    components: parsed.components,
    bindings: new Map(Object.entries(parsed.bindings)),
    hostBoundByComponentId: new Map(Object.entries(parsed.hostBoundByComponentId)),
  };
}

// --- Presentation & TurnQuotaTracker --------------------------------------------------------

export function classifyComponentKind(
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  catalogId: string,
  componentName: string,
): ComponentKindClass | undefined {
  const res = getWasm().host_classify_component_kind(
    serializeCatalogsSpec(catalogs),
    catalogId,
    componentName,
  );
  return res as ComponentKindClass | undefined;
}

export function isHostBoundComponent(
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  catalogId: string,
  componentName: string,
): boolean {
  return classifyComponentKind(catalogs, catalogId, componentName) === "host_bound";
}

export function resolveReportRoleSets(overrides?: Partial<typeof DEFAULT_REPORT_ROLE_SETS>) {
  if (!overrides) return DEFAULT_REPORT_ROLE_SETS;
  return {
    layout: overrides.layout ?? DEFAULT_REPORT_ROLE_SETS.layout,
    narrative: overrides.narrative ?? DEFAULT_REPORT_ROLE_SETS.narrative,
    callout: overrides.callout ?? DEFAULT_REPORT_ROLE_SETS.callout,
    filter: overrides.filter ?? DEFAULT_REPORT_ROLE_SETS.filter,
  };
}

function matchesComponentSet(
  set: ReadonlySet<string>,
  catalogId: string,
  componentName: string,
): boolean {
  return set.has(componentName) || set.has(`${catalogId}#${componentName}`);
}

export function isNarrativeOrCalloutComponent(
  catalogId: string,
  componentName: string,
  roles = DEFAULT_REPORT_ROLE_SETS,
): boolean {
  return (
    matchesComponentSet(roles.narrative, catalogId, componentName) ||
    matchesComponentSet(roles.callout, catalogId, componentName)
  );
}

export function isFilterComponent(
  catalogId: string,
  componentName: string,
  roles = DEFAULT_REPORT_ROLE_SETS,
): boolean {
  return matchesComponentSet(roles.filter, catalogId, componentName);
}

export function isLayoutComponent(
  catalogId: string,
  componentName: string,
  roles = DEFAULT_REPORT_ROLE_SETS,
): boolean {
  return matchesComponentSet(roles.layout, catalogId, componentName);
}

function assertValidLimit(name: string, value: number | undefined, min = 0): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < min) {
    throw new RangeError(
      `Presentation limit "${name}" must be an integer >= ${min}, received ${String(value)}`,
    );
  }
}

export function createPresentationPolicy(
  presentation: Presentation,
  options: {
    readonly limits?: PresentationLimits;
    readonly allowedComponents?: ReadonlySet<string>;
    readonly reportRoles?: Partial<typeof DEFAULT_REPORT_ROLE_SETS>;
  } = {},
): PresentationPolicy {
  const limits: PresentationLimits = options.limits ?? {};
  assertValidLimit("maxComponents", limits.maxComponents, 1);
  assertValidLimit("maxHostBoundBlocks", limits.maxHostBoundBlocks, 0);
  assertValidLimit("maxNewBindingsPerTurn", limits.maxNewBindingsPerTurn, 0);
  assertValidLimit("maxPayloadBytes", limits.maxPayloadBytes, 1);
  assertValidLimit("maxDepth", limits.maxDepth, 1);
  assertValidLimit("maxFilters", limits.maxFilters, 0);
  assertValidLimit("maxFilterOptions", limits.maxFilterOptions, 1);
  assertValidLimit("maxItemsPerTurn", limits.maxItemsPerTurn, 0);
  assertValidLimit("maxEditsPerTurn", limits.maxEditsPerTurn, 0);
  assertValidLimit("maxEditsPerItem", limits.maxEditsPerItem, 0);
  assertValidLimit("maxRevsPerItem", limits.maxRevsPerItem, 1);
  assertValidLimit("maxAttemptsPerBlock", limits.maxAttemptsPerBlock, 1);

  const policy: PresentationPolicy = {
    presentation,
    limits: { ...limits },
    ...(options.allowedComponents !== undefined
      ? { allowedComponents: new Set(options.allowedComponents) }
      : {}),
    ...(options.reportRoles !== undefined ? { reportRoles: { ...options.reportRoles } } : {}),
  };
  const check = JSON.parse(
    getWasm().host_validate_presentation_policy(JSON.stringify(serializePresentationPolicy(policy))),
  ) as { ok: boolean; error?: string };
  if (!check.ok) {
    throw new RangeError(check.error ?? "Invalid PresentationPolicy");
  }
  return policy;
}

export function getPresentationPolicy(
  config: PresentationsConfig,
  presentation: Presentation,
): PresentationPolicy {
  return presentation === "report" ? config.report : config.card;
}

export function isComponentAllowedInPresentation(
  catalogId: string,
  def: RegisteredComponent,
  policy: PresentationPolicy,
  catalogs?: ReadonlyMap<string, RegisteredCatalog>,
): boolean {
  if (catalogs) {
    return getWasm().host_is_component_allowed_in_presentation(
      serializeCatalogsSpec(catalogs),
      catalogId,
      def.name,
      JSON.stringify(serializePresentationPolicy(policy)),
    );
  }
  const allowed = policy.allowedComponents;
  if (allowed !== undefined && !matchesComponentSet(allowed, catalogId, def.name)) {
    return false;
  }
  if (policy.presentation === "card") return true;
  if (def.hostBound?.hostBound === true) return true;
  const roles = resolveReportRoleSets(policy.reportRoles);
  return (
    isLayoutComponent(catalogId, def.name, roles) ||
    isNarrativeOrCalloutComponent(catalogId, def.name, roles) ||
    isFilterComponent(catalogId, def.name, roles)
  );
}

export function checkPresentationComponents(
  components: readonly ComponentInstance[],
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  defaultCatalogId: string,
  policy: PresentationPolicy,
): PresentationError[] {
  const raw = getWasm().host_check_presentation_components(
    safeJsonStringify(components),
    serializeCatalogsSpec(catalogs),
    defaultCatalogId,
    JSON.stringify(serializePresentationPolicy(policy)),
  );
  return JSON.parse(raw) as PresentationError[];
}

export function checkSurfaceStructuralLimits(params: {
  readonly components: readonly ComponentInstance[];
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly defaultCatalogId: string;
  readonly policy: PresentationPolicy;
}): PresentationError[] {
  const raw = getWasm().host_check_surface_structural_limits(
    safeJsonStringify(params.components),
    serializeCatalogsSpec(params.catalogs),
    params.defaultCatalogId,
    JSON.stringify(serializePresentationPolicy(params.policy)),
  );
  return JSON.parse(raw) as PresentationError[];
}

export function checkPayloadBytesLimit(
  payload: unknown,
  policy: PresentationPolicy,
  pointer = "",
): PresentationError | null {
  const raw = getWasm().host_check_payload_bytes_limit(
    safeJsonStringify(payload),
    JSON.stringify(serializePresentationPolicy(policy)),
    pointer,
  );
  return JSON.parse(raw) as PresentationError | null;
}

export class TurnQuotaTracker implements TurnQuotaTrackerLike {
  readonly #handle: number;
  readonly turnId: string;

  constructor(turnId: string) {
    this.turnId = turnId;
    this.#handle = getWasm().host_quota_create(turnId);
    QUOTA_HANDLES.set(this, this.#handle);
    registerFinalizer(this, "quota", this.#handle);
  }

  usage(presentation: Presentation): PresentationTurnUsage {
    return JSON.parse(getWasm().host_quota_usage(this.#handle, presentation)) as PresentationTurnUsage;
  }

  checkCreate(policy: PresentationPolicy, newBindingCount: number): PresentationError | null {
    return JSON.parse(
      getWasm().host_quota_check_create(
        this.#handle,
        JSON.stringify(serializePresentationPolicy(policy)),
        newBindingCount,
      ),
    ) as PresentationError | null;
  }

  checkEdit(policy: PresentationPolicy, newBindingCount: number): PresentationError | null {
    return JSON.parse(
      getWasm().host_quota_check_edit(
        this.#handle,
        JSON.stringify(serializePresentationPolicy(policy)),
        newBindingCount,
      ),
    ) as PresentationError | null;
  }

  recordCreate(presentation: Presentation, newBindingCount: number): void {
    getWasm().host_quota_record_create(this.#handle, presentation, newBindingCount);
  }

  recordEdit(presentation: Presentation, newBindingCount: number): void {
    getWasm().host_quota_record_edit(this.#handle, presentation, newBindingCount);
  }
}

// --- Upgrade projection ---------------------------------------------------------------------

function hydrateRendererEnvelope(envelope: RendererReadEnvelope): RendererReadEnvelope {
  if (envelope.kind !== "surface") return envelope;
  return {
    ...envelope,
    createSurface: {
      ...envelope.createSurface,
      createSurface: {
        ...envelope.createSurface.createSurface,
        dataModel: {
          ...envelope.createSurface.createSurface.dataModel,
          status: toNullProtoMap(envelope.createSurface.createSurface.dataModel.status),
        },
      },
    },
  };
}

export function projectSurfaceForRenderer(
  input: ProjectSurfaceInput,
  supportedCatalogIds: ReadonlySet<string>,
): RendererReadEnvelope {
  const bindingsObj: Record<string, unknown> = {};
  for (const [k, v] of input.bindings.entries()) {
    bindingsObj[k] = v.snapshotRoot;
  }
  const wireInput = {
    itemId: input.itemId,
    rev: input.rev,
    defaultCatalogId: input.defaultCatalogId,
    ...(input.standardCatalogId !== undefined ? { standardCatalogId: input.standardCatalogId } : {}),
    components: input.components,
    bindings: bindingsObj,
    hostBoundByComponentId: Object.fromEntries(input.hostBoundByComponentId.entries()),
    statusByComponentId: input.statusByComponentId,
    uiInitial: input.uiInitial,
    ...(input.catalogs ? { catalogs: JSON.parse(serializeCatalogsSpec(input.catalogs)) } : {}),
    ...(input.layoutComponents ? { layoutComponents: Array.from(input.layoutComponents) } : {}),
  };
  const raw = getWasm().host_project_surface_for_renderer(
    safeJsonStringify(wireInput),
    JSON.stringify(Array.from(supportedCatalogIds)),
  );
  return hydrateRendererEnvelope(JSON.parse(raw) as RendererReadEnvelope);
}

// --- Report: NumberComparator ---------------------------------------------------------------

function hydrateToken(raw: {
  text: string;
  value: number | null;
  isNaN?: boolean;
  decimals: number;
  signed: boolean;
  unit: ReportNumberToken["unit"];
  scale: number;
}): ReportNumberToken {
  return {
    text: raw.text,
    value: raw.isNaN || raw.value === null ? Number.NaN : raw.value,
    decimals: raw.decimals,
    signed: raw.signed,
    unit: raw.unit,
    scale: raw.scale,
  };
}

export function reportNumberMatches(token: ReportNumberToken, evidence: EvidenceNumber): boolean {
  if (!Number.isFinite(token.value) || !Number.isFinite(evidence.value)) return false;
  return getWasm().host_report_number_matches(JSON.stringify(token), JSON.stringify(evidence));
}

export function createNumberComparator(config: NumberComparatorConfig = {}): NumberComparator {
  let handle: number | undefined;
  const extraUnitsJson = config.extraUnits ? JSON.stringify(config.extraUnits) : undefined;
  const extraScrubPatterns = config.extraScrubPatterns ?? [];
  const configExempt = config.isExempt;

  const ensureHandle = (owner: object): number => {
    if (handle === undefined) {
      handle = getWasm().host_number_comparator_create(extraUnitsJson);
      registerFinalizer(owner, "comparator", handle);
    }
    return handle;
  };

  const buildCallbacks = (callExempt?: NumberExemptionPredicate) => {
    const callbacks: Record<string, (arg: string) => string> = {};
    if (extraScrubPatterns.length > 0) {
      callbacks.extraScrubber = (text: string) => {
        let out = text;
        for (const re of extraScrubPatterns) {
          const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
          const cloned = new RegExp(re.source, flags);
          out = out.replace(cloned, (m) => " ".repeat(m.length));
        }
        return out;
      };
    }
    if (configExempt || callExempt) {
      callbacks.isExempt = (jsonStr: string) => {
        const inp = JSON.parse(jsonStr) as NumberExemptionInput;
        const ok = (configExempt?.(inp) ?? false) || (callExempt?.(inp) ?? false);
        return ok ? "true" : "false";
      };
    }
    return callbacks;
  };

  const comparator: NumberComparator = {
    extractNumbers(text: string, options: NumberScanOptions): ReportNumberToken[] {
      const h = ensureHandle(comparator);
      const raw = getWasm().host_number_comparator_extract(
        h,
        text,
        options.cited,
        buildCallbacks(options.isExempt),
      );
      const arr = JSON.parse(raw) as Parameters<typeof hydrateToken>[0][];
      return arr.map(hydrateToken);
    },
    findUnsupportedNumber(text: string, options: NumberCheckOptions): ReportNumberToken | null {
      const h = ensureHandle(comparator);
      const raw = getWasm().host_number_comparator_find_unsupported(
        h,
        text,
        JSON.stringify(options.evidence),
        options.cited,
        buildCallbacks(options.isExempt),
      );
      const parsed = JSON.parse(raw) as Parameters<typeof hydrateToken>[0] | null;
      return parsed === null ? null : hydrateToken(parsed);
    },
  };
  return comparator;
}

export const DEFAULT_NUMBER_COMPARATOR: NumberComparator = createNumberComparator();

export function createReportNumberCheckHook(
  options: {
    readonly comparator?: NumberComparator;
    readonly exemptionForScope?: (scope: NumberCheckScope) => NumberExemptionPredicate | undefined;
  } = {},
): NumberCheckHook {
  const comparator = options.comparator ?? DEFAULT_NUMBER_COMPARATOR;
  return (scope) => {
    const isExempt = options.exemptionForScope?.(scope);
    const bad = comparator.findUnsupportedNumber(scope.text, {
      evidence: scope.evidence,
      cited: scope.cited,
      ...(isExempt ? { isExempt } : {}),
    });
    if (bad === null) return { ok: true };
    const subjectLabel =
      scope.scope === "own_binding"
        ? `Host-bound component "${scope.componentId}" text`
        : scope.scope === "cited"
          ? `Report ${scope.componentType} "${scope.componentId}"`
          : `Report ${scope.componentType} "${scope.componentId}" text`;
    return {
      ok: false,
      token: bad.text,
      reason: `${subjectLabel} contains unsupported number "${bad.text}"`,
    };
  };
}

// --- Report: Filters, Citations, Admission & HostSurfaceItem --------------------------------

export function replaceVisibleWhen(
  comp: ComponentInstance,
  nextVisibleWhen: VisibleWhenRule | undefined,
): ComponentInstance {
  const copy: Record<string, unknown> = { ...comp };
  if (nextVisibleWhen === undefined) {
    delete copy.visibleWhen;
  } else {
    copy.visibleWhen = {
      filter: nextVisibleWhen.filter,
      in: [...nextVisibleWhen.in],
    };
  }
  return copy as ComponentInstance;
}

export function collectMountedComponentIds(
  components: readonly ComponentInstance[],
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  defaultCatalogId: string,
): Set<string> {
  const raw = getWasm().host_collect_mounted_component_ids(
    safeJsonStringify(components),
    serializeCatalogsSpec(catalogs),
    defaultCatalogId,
  );
  return new Set(JSON.parse(raw) as string[]);
}

export function validateFilterDeclarations(params: {
  readonly components: readonly ComponentInstance[];
  readonly mountedIds: ReadonlySet<string>;
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly defaultCatalogId: string;
  readonly policy: PresentationPolicy;
}): ReportError[] {
  const raw = getWasm().host_validate_filter_declarations(
    safeJsonStringify(params.components),
    JSON.stringify(Array.from(params.mountedIds)),
    serializeCatalogsSpec(params.catalogs),
    params.defaultCatalogId,
    JSON.stringify(serializePresentationPolicy(params.policy)),
  );
  return JSON.parse(raw) as ReportError[];
}

export function checkFilterEmptyContainers(params: {
  readonly components: readonly ComponentInstance[];
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly defaultCatalogId: string;
  readonly policy: PresentationPolicy;
}): ReportError[] {
  const raw = getWasm().host_check_filter_empty_containers(
    safeJsonStringify(params.components),
    serializeCatalogsSpec(params.catalogs),
    params.defaultCatalogId,
    JSON.stringify(serializePresentationPolicy(params.policy)),
  );
  return JSON.parse(raw) as ReportError[];
}

export function validateCitationsAndEvidenceNumbers(params: {
  readonly components: readonly ComponentInstance[];
  readonly mountedIds: ReadonlySet<string>;
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly defaultCatalogId: string;
  readonly policy: PresentationPolicy;
  readonly profileEnabled?: boolean;
  readonly bindings: ReadonlyMap<string, ReportBindingRecord>;
  readonly hostBoundByComponentId: ReadonlyMap<string, HostBoundIdentity>;
  readonly numberComparator?: NumberCheckHook;
  readonly allowOrphanComponents?: boolean;
}): ReportError[] {
  const callbacks: Record<string, (arg: string) => string> = {};
  if (params.numberComparator) {
    const cmp = params.numberComparator;
    callbacks.numberComparator = (scopeJson: string) => JSON.stringify(cmp(JSON.parse(scopeJson)));
  }
  const raw = getWasm().host_validate_citations_and_evidence_numbers(
    JSON.stringify({
      components: params.components,
      mountedIds: Array.from(params.mountedIds),
      catalogs: JSON.parse(serializeCatalogsSpec(params.catalogs)),
      defaultCatalogId: params.defaultCatalogId,
      policy: serializePresentationPolicy(params.policy),
      profileEnabled: params.profileEnabled ?? true,
      bindings: Object.fromEntries(params.bindings.entries()),
      hostBoundByComponentId: Object.fromEntries(params.hostBoundByComponentId.entries()),
      allowOrphanComponents: params.allowOrphanComponents ?? false,
    }),
    callbacks,
  );
  return JSON.parse(raw) as ReportError[];
}

function buildReportCallbacks(
  state: RawBridgeState,
  config: {
    readonly adapters: ReadonlyMap<string, DomainComponentAdapter>;
    readonly resolver?: ReportAdmitOptions["resolver"];
    readonly projectSnapshot?: ReportAdmitOptions["projectSnapshot"];
    readonly projectEvidence?: ReportAdmitOptions["projectEvidence"];
    readonly checkText?: ReportAdmitOptions["checkText"];
    readonly numberComparator?: ReportAdmitOptions["numberComparator"];
  },
): Record<string, (...args: string[]) => string> {
  const callbacks: Record<string, (...args: string[]) => string> = {};
  const hasProjectSnapshot = config.projectSnapshot !== undefined;
  const hasProjectEvidence = config.projectEvidence !== undefined;

  if (config.resolver) {
    const resolver = config.resolver;
    callbacks.resolver = (entryJson: string, bindingName: string) => {
      try {
        const res = resolver(JSON.parse(entryJson), bindingName);
        if (!res.ok) return JSON.stringify({ ok: false, reason: res.reason });
        if (hasProjectSnapshot) {
          return JSON.stringify({
            ok: true,
            snapshotRoot: stashRawSnapshot(state, res.snapshotRoot),
            sourceId: res.sourceId,
          });
        }
        const jsonReady = tryExactJsonValue(res.snapshotRoot);
        return JSON.stringify({
          ok: true,
          snapshotRoot: jsonReady.ok ? jsonReady.value : stashRawSnapshot(state, res.snapshotRoot),
          sourceId: res.sourceId,
        });
      } catch (err) {
        state.thrown = { active: true, error: err };
        return JSON.stringify({ ok: false, reason: "resolver threw" });
      }
    };
  }

  callbacks.validateSnapshot = (key: string, valJson: string) => {
    try {
      const adapter = config.adapters.get(key);
      if (!adapter) {
        return JSON.stringify({ ok: false, error: `No domain adapter registered for ${key}` });
      }
      const val = unwrapRawSnapshot(state, JSON.parse(valJson));
      return JSON.stringify(adapter.validateSnapshot(val));
    } catch (err) {
      state.thrown = { active: true, error: err };
      return JSON.stringify({ ok: false, error: "validateSnapshot threw" });
    }
  };

  callbacks.deriveStatus = (key: string, valJson: string, componentId: string, bindingName: string) => {
    try {
      const adapter = config.adapters.get(key);
      if (!adapter) return "failed";
      return adapter.deriveStatus(JSON.parse(valJson), { componentId, bindingName });
    } catch (err) {
      state.thrown = { active: true, error: err };
      return "failed";
    }
  };

  callbacks.extractEvidence = (key: string, valJson: string) => {
    try {
      const adapter = config.adapters.get(key);
      if (!adapter) return "[]";
      const rows = adapter.extractEvidence(JSON.parse(valJson));
      if (hasProjectEvidence) {
        state.lastRawEvidence = rows;
        state.hasRawEvidence = true;
        return "[]";
      }
      return safeJsonStringify(rows);
    } catch (err) {
      state.thrown = { active: true, error: err };
      return "[]";
    }
  };

  if (config.projectSnapshot) {
    const projectSnapshot = config.projectSnapshot;
    callbacks.projectSnapshot = (valJson: string) => {
      try {
        const val = unwrapRawSnapshot(state, JSON.parse(valJson));
        const res = projectSnapshot(val);
        if (!res.ok) return JSON.stringify({ ok: false, error: res.error });
        return JSON.stringify({ ok: true, value: res.value });
      } catch (err) {
        state.thrown = { active: true, error: err };
        return JSON.stringify({ ok: false, error: "projectSnapshot threw" });
      }
    };
  }

  if (config.projectEvidence) {
    const projectEvidenceFn = config.projectEvidence;
    callbacks.projectEvidence = (rowsJson: string) => {
      try {
        const rawRows = state.hasRawEvidence ? state.lastRawEvidence : JSON.parse(rowsJson);
        state.hasRawEvidence = false;
        state.lastRawEvidence = undefined;
        const res = projectEvidenceFn(rawRows as readonly EvidenceNumber[]);
        if (!res.ok) return JSON.stringify({ ok: false, error: res.error });
        return JSON.stringify({ ok: true, value: res.value });
      } catch (err) {
        state.thrown = { active: true, error: err };
        return JSON.stringify({ ok: false, error: "projectEvidence threw" });
      }
    };
  }

  if (config.checkText) {
    const checkText = config.checkText;
    callbacks.checkText = (inputJson: string) => {
      try {
        return JSON.stringify(checkText(JSON.parse(inputJson)));
      } catch (err) {
        state.thrown = { active: true, error: err };
        return JSON.stringify({ ok: false, reason: "checkText threw" });
      }
    };
  }

  if (config.numberComparator) {
    const numCmp = config.numberComparator;
    callbacks.numberComparator = (scopeJson: string) => {
      try {
        return JSON.stringify(numCmp(JSON.parse(scopeJson)));
      } catch (err) {
        state.thrown = { active: true, error: err };
        return JSON.stringify({ ok: false, token: "", reason: "numberComparator threw" });
      }
    };
  }

  return callbacks;
}

export function admitReportSubmission(
  submission: unknown,
  options: ReportAdmitOptions,
): ReportAdmitResult {
  const state = createBridgeState();
  const callbacks = buildReportCallbacks(state, options);
  const quotaHandle = options.turnQuota ? QUOTA_HANDLES.get(options.turnQuota) : undefined;

  const wireOpts = {
    defaultCatalogId: options.defaultCatalogId,
    catalogs: JSON.parse(serializeCatalogsSpec(options.catalogs)),
    policy: serializePresentationPolicy(options.policy),
    profileEnabled: options.profileEnabled ?? true,
    ...(options.catalogPolicy
      ? { catalogPolicy: JSON.parse(serializeCatalogPolicy(options.catalogPolicy)!) }
      : {}),
    ...(options.trustedSources ? { trustedSources: Array.from(options.trustedSources) } : {}),
    adapterKeys: Array.from(options.adapters.keys()),
    ...(options.prior
      ? {
          prior: {
            components: options.prior.components,
            bindings: Object.fromEntries(options.prior.bindings.entries()),
            hostBoundIdentities: Object.fromEntries(options.prior.hostBoundIdentities.entries()),
            retiredHostBoundIds: Array.from(options.prior.retiredHostBoundIds),
          },
        }
      : {}),
    ...(options.validationConfig ? { validationConfig: options.validationConfig } : {}),
    ...(quotaHandle !== undefined ? { turnQuotaHandle: quotaHandle } : {}),
    ...(options.quotaMode !== undefined ? { quotaMode: options.quotaMode } : {}),
  };

  const raw = getWasm().host_admit_report_submission(
    safeJsonStringify(submission),
    JSON.stringify(wireOpts),
    callbacks,
  );
  if (state.thrown.active) throw state.thrown.error;

  const parsed = JSON.parse(raw) as
    | {
        ok: true;
        components: ComponentInstance[];
        bindings: Record<string, ReportBindingRecord>;
        hostBoundByComponentId: Record<string, HostBoundIdentity>;
        statusByComponentId: Record<string, BlockStatus>;
        newBindingCount: number;
      }
    | { ok: false; errors: ReportError[] };

  if (!parsed.ok) return { ok: false, errors: parsed.errors };
  return {
    ok: true,
    components: parsed.components,
    bindings: new Map(Object.entries(parsed.bindings)),
    hostBoundByComponentId: new Map(Object.entries(parsed.hostBoundByComponentId)),
    statusByComponentId: toNullProtoMap(parsed.statusByComponentId),
    newBindingCount: parsed.newBindingCount,
  };
}

// --- HostSurfaceItem (WASM-backed) ----------------------------------------------------------

function itemProjectEvidence(rows: readonly EvidenceNumber[]) {
  const projected = projectEvidence(rows, "");
  if (projected.ok) return projected;
  return { ok: false as const, error: `${projected.pointer || "/"} ${projected.problem}` };
}

function serializeHostItemConfig(config: HostItemConfig): string {
  return JSON.stringify({
    itemId: config.itemId,
    defaultCatalogId: config.defaultCatalogId,
    standardCatalogId: config.standardCatalogId ?? DEFAULT_STANDARD_CATALOG_ID,
    catalogs: JSON.parse(serializeCatalogsSpec(config.catalogs)),
    policy: serializePresentationPolicy(config.policy),
    profileEnabled: config.profileEnabled ?? true,
    ...(config.catalogPolicy
      ? { catalogPolicy: JSON.parse(serializeCatalogPolicy(config.catalogPolicy)!) }
      : {}),
    ...(config.trustedSources ? { trustedSources: Array.from(config.trustedSources) } : {}),
    adapterKeys: Array.from(config.adapters.keys()),
    ...(config.validationConfig ? { validationConfig: config.validationConfig } : {}),
  });
}

export class HostSurfaceItem {
  readonly #handle: number;
  readonly #config: HostItemConfig;
  readonly #adapterKeysJson: string;
  #editInFlight = false;
  readonly #inFlightRetries = new Map<string, Promise<RetryResult>>();

  private constructor(handle: number, config: HostItemConfig) {
    this.#handle = handle;
    this.#config = config;
    this.#adapterKeysJson = JSON.stringify(Array.from(config.adapters.keys()));
    registerFinalizer(this, "item", this.#handle);
  }

  static create(
    config: HostItemConfig,
    submission: unknown,
    options: {
      readonly uiInitial?: Readonly<Record<string, unknown>>;
      readonly turnQuota?: TurnQuotaTrackerLike;
    } = {},
  ): { readonly ok: true; readonly item: HostSurfaceItem } | { readonly ok: false; readonly errors: ReportError[] } {
    const uiInitial = admitUiInitial(options.uiInitial ?? {});
    if (!uiInitial.ok) return { ok: false, errors: [uiInitial.error] };
    const projectedSub = projectSubmittedComponents(submission);
    if (!projectedSub.ok) return { ok: false, errors: [projectedSub.error] };

    const state = createBridgeState();
    const callbacks = buildReportCallbacks(state, {
      ...config,
      projectSnapshot: projectSnapshotRoot,
      projectEvidence: itemProjectEvidence,
    });
    const quotaHandle = options.turnQuota ? QUOTA_HANDLES.get(options.turnQuota) : undefined;

    const raw = getWasm().host_item_create(
      serializeHostItemConfig(config),
      safeJsonStringify(projectedSub.submission),
      JSON.stringify(uiInitial.value),
      quotaHandle,
      callbacks,
    );
    if (state.thrown.active) throw state.thrown.error;

    const parsed = JSON.parse(raw) as
      | { ok: true; handle: number }
      | { ok: false; errors: ReportError[] };
    if (!parsed.ok) return { ok: false, errors: parsed.errors };
    return { ok: true, item: new HostSurfaceItem(parsed.handle, config) };
  }

  static restore(
    config: HostItemConfig,
    record: unknown,
  ): { readonly ok: true; readonly item: HostSurfaceItem } | { readonly ok: false; readonly errors: ReportError[] } {
    // Check JS-only unpersistable values before JSON serialization (getters, symbols, NaN, etc.).
    let uiErr: ReportError | null = null;
    let compErr: ReportError | null = null;
    const snapErrs: ReportError[] = [];
    if (isPlainObject(record)) {
      const evPre = precheckRestoreRecordPersisted(record);
      if (!evPre.ok) return evPre;
      if (Object.hasOwn(record, "uiInitial")) {
        const uiCheck = admitUiInitial(record.uiInitial);
        if (!uiCheck.ok) uiErr = uiCheck.error;
      }
      if (Array.isArray(record.components)) {
        for (let i = 0; i < record.components.length; i += 1) {
          const proj = projectPersisted(record.components[i], joinPointer("/components", i));
          if (!proj.ok) {
            compErr = unpersistableError("schema_invalid", proj);
            break;
          }
        }
      }
      if (isPlainObject(record.bindings)) {
        for (const [name, b] of Object.entries(record.bindings)) {
          if (isPlainObject(b) && Object.hasOwn(b, "snapshotRoot")) {
            const proj = projectPersisted(b.snapshotRoot, joinPointer(joinPointer("/bindings", name), "snapshotRoot"));
            if (!proj.ok) {
              snapErrs.push(unpersistableError("snapshot_invalid", proj));
            }
          }
        }
      }
    }

    const state = createBridgeState();
    const callbacks = buildReportCallbacks(state, {
      ...config,
      resolver: undefined,
      projectSnapshot: projectSnapshotRoot,
      projectEvidence: itemProjectEvidence,
    });

    const raw = getWasm().host_item_restore(
      serializeHostItemConfig(config),
      safeJsonStringify(record),
      callbacks,
    );
    if (state.thrown.active) throw state.thrown.error;

    const parsed = JSON.parse(raw) as
      | { ok: true; handle: number }
      | { ok: false; errors: ReportError[] };
    if (!parsed.ok) {
      // Preserve exact JS-boundary persistability error if Rust only failed due to JSON coercion.
      if (uiErr) return { ok: false, errors: [uiErr] };
      if (compErr) return { ok: false, errors: [compErr] };
      if (snapErrs.length > 0 && parsed.errors.every((e) => e.code === "snapshot_invalid")) {
        return { ok: false, errors: snapErrs };
      }
      return { ok: false, errors: parsed.errors };
    }
    if (uiErr) {
      getWasm().host_item_free(parsed.handle);
      return { ok: false, errors: [uiErr] };
    }
    if (compErr) {
      getWasm().host_item_free(parsed.handle);
      return { ok: false, errors: [compErr] };
    }
    if (snapErrs.length > 0) {
      getWasm().host_item_free(parsed.handle);
      return { ok: false, errors: snapErrs };
    }
    return { ok: true, item: new HostSurfaceItem(parsed.handle, config) };
  }

  record(): HostItemRecord {
    return JSON.parse(getWasm().host_item_record(this.#handle)) as HostItemRecord;
  }

  edit(params: {
    readonly baseRev: number;
    readonly submission: unknown;
    readonly uiInitial?: Readonly<Record<string, unknown>>;
    readonly turnQuota?: TurnQuotaTrackerLike;
  }): EditResult {
    const currentRev = getWasm().host_item_rev(this.#handle);
    if (this.#editInFlight) {
      return {
        ok: false,
        code: "stale_base_rev",
        currentRev,
        errors: [
          {
            code: "stale_base_rev",
            pointer: "/baseRev",
            message: "Reentrant edit call rejected while another edit is in flight",
          },
        ],
      };
    }

    // Run JS-boundary persistability checks before crossing into WASM (after baseRev/quota check
    // in Rust? Check baseRev & quota first so stale_base_rev / quota_exceeded keep exact order!).
    if (params.baseRev !== currentRev) {
      return {
        ok: false,
        code: "stale_base_rev",
        currentRev,
        errors: [
          {
            code: "stale_base_rev",
            pointer: "/baseRev",
            message: `Stale baseRev ${params.baseRev}; current rev is ${currentRev}`,
          },
        ],
      };
    }

    const projectedSub = projectSubmittedComponents(params.submission);
    if (!projectedSub.ok) {
      return {
        ok: false,
        code: projectedSub.error.code,
        currentRev,
        errors: [projectedSub.error],
      };
    }
    const uiInitial = admitUiInitial(params.uiInitial ?? {});
    if (!uiInitial.ok) {
      return {
        ok: false,
        code: uiInitial.error.code,
        currentRev,
        errors: [uiInitial.error],
      };
    }

    const state = createBridgeState();
    const callbacks = buildReportCallbacks(state, {
      ...this.#config,
      projectSnapshot: projectSnapshotRoot,
      projectEvidence: itemProjectEvidence,
    });
    const quotaHandle = params.turnQuota ? QUOTA_HANDLES.get(params.turnQuota) : undefined;

    this.#editInFlight = true;
    let raw: string;
    try {
      raw = getWasm().host_item_edit(
        this.#handle,
        params.baseRev,
        safeJsonStringify(projectedSub.submission),
        JSON.stringify(uiInitial.value),
        quotaHandle,
        this.#adapterKeysJson,
        callbacks,
      );
    } finally {
      this.#editInFlight = false;
    }
    if (state.thrown.active) throw state.thrown.error;
    return JSON.parse(raw) as EditResult;
  }

  canRetryBlock(componentId: string): RetryErrorCode | null {
    return (getWasm().host_item_can_retry_block(this.#handle, componentId) as RetryErrorCode | undefined) ?? null;
  }

  retryBlock(componentId: string, rerun: RerunHandler): Promise<RetryResult> {
    const inFlight = this.#inFlightRetries.get(componentId);
    if (inFlight) return inFlight;

    const task = this.#executeRetryBlock(componentId, rerun).finally(() => {
      if (this.#inFlightRetries.get(componentId) === task) {
        this.#inFlightRetries.delete(componentId);
      }
    });
    this.#inFlightRetries.set(componentId, task);
    return task;
  }

  async #executeRetryBlock(componentId: string, rerun: RerunHandler): Promise<RetryResult> {
    const beginRaw = getWasm().host_item_begin_retry(this.#handle, componentId);
    const beginParsed = JSON.parse(beginRaw) as
      | {
          ok: true;
          beginId: number;
          block: {
            componentId: string;
            component: string;
            catalogId: string;
            bindingName: string;
          };
          attemptId: string;
        }
      | {
          ok: false;
          code: RetryErrorCode | ReportErrorCode;
          currentRev: number;
          message: string;
        };
    if (!beginParsed.ok) return beginParsed;

    let rerunResult: RerunResult;
    try {
      rerunResult = await rerun(beginParsed.block, beginParsed.attemptId);
    } catch (err) {
      getWasm().host_item_drop_retry_begin(beginParsed.beginId);
      throw err;
    }

    const state = createBridgeState();
    const callbacks = buildReportCallbacks(state, {
      ...this.#config,
      resolver: undefined,
      projectSnapshot: projectSnapshotRoot,
      projectEvidence: itemProjectEvidence,
    });

    const wireRerun =
      rerunResult.kind === "snapshot"
        ? {
            kind: "snapshot",
            snapshotRoot: stashRawSnapshot(state, rerunResult.snapshotRoot),
            sourceId: rerunResult.sourceId,
          }
        : rerunResult;

    const finishRaw = getWasm().host_item_finish_retry(
      this.#handle,
      beginParsed.beginId,
      JSON.stringify(wireRerun),
      this.#adapterKeysJson,
      callbacks,
    );
    if (state.thrown.active) throw state.thrown.error;
    return JSON.parse(finishRaw) as RetryResult;
  }

  readForRenderer(supportedCatalogIds: ReadonlySet<string>): RendererReadEnvelope {
    const raw = getWasm().host_item_read_for_renderer(
      this.#handle,
      JSON.stringify(Array.from(supportedCatalogIds)),
    );
    return hydrateRendererEnvelope(JSON.parse(raw) as RendererReadEnvelope);
  }

  summaryEnvelope(): SurfaceSummaryEnvelope {
    return JSON.parse(getWasm().host_item_summary_envelope(this.#handle)) as SurfaceSummaryEnvelope;
  }
}

// --- Model-text parser (`gen_ui_core::text`) ------------------------------------------------

/** Parses model text in `format` (`"plain"` or `"markdown-subset"`) via Rust `gen_ui_core::text`. */
export function parseModelText(
  text: string,
  format: ModelTextFormat = "markdown-subset",
): ParsedText {
  const raw = getWasm().host_parse_model_text(text, format);
  return JSON.parse(raw) as ParsedText;
}

/** Projects a parsed `TextDocument` into the plain text shown to the reader. */
export function projectPlainText(document: TextDocument): string {
  const raw = getWasm().host_project_plain_text(safeJsonStringify(document));
  const parsed = JSON.parse(raw) as { ok: true; plainText: string } | { ok: false; error: string };
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return parsed.plainText;
}

/**
 * Reads `metadata.extensions.com_aimpact_genui.textFormat[prop]` from a component definition.
 * Throws if `textFormat` is non-object or if `textFormat[prop]` is any value other than `"markdown-subset"`.
 */
export function textFormatOf(componentDefinition: unknown, prop: string): ModelTextFormat {
  if (isPlainObject(componentDefinition)) {
    const meta = ownGet(componentDefinition, "metadata");
    const exts = isPlainObject(meta) ? ownGet(meta, "extensions") : undefined;
    const decl = isPlainObject(exts) ? ownGet(exts, COM_AIMPACT_GENUI_EXTENSION_KEY) : undefined;
    const formats = isPlainObject(decl) ? ownGet(decl, "textFormat") : undefined;
    if (isPlainObject(formats) && Object.hasOwn(formats, prop) && formats[prop] === undefined) {
      throw new Error(
        `${COM_AIMPACT_GENUI_EXTENSION_KEY}.textFormat.${prop} must be "markdown-subset", got undefined`,
      );
    }
  }
  const raw = getWasm().host_text_format_of(safeJsonStringify(componentDefinition), prop);
  const parsed = JSON.parse(raw) as
    | { ok: true; format: ModelTextFormat }
    | { ok: false; error: string };
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return parsed.format;
}

// --- Visibility (`gen_ui_core::visibility`) -------------------------------------------------

/** Returns whether a component with `visibleWhen` shows under `selection` (via Rust `gen-ui-core`). */
export function isVisible(
  visibleWhen: VisibleWhen | null | undefined,
  selection: FilterSelection,
): boolean {
  const raw = getWasm().eval_visible_when(
    safeJsonStringify({
      operation: "is_visible",
      visible_when: visibleWhen ?? null,
      selection,
    }),
  );
  const parsed = JSON.parse(raw) as { ok: true; result: boolean } | { ok: false };
  return parsed.ok ? parsed.result : false;
}

/** Returns component IDs visible from `rootId` under `selection` (via Rust `gen-ui-core`). */
export function visibleIds(
  components: readonly SelectComponent[],
  selection: FilterSelection,
  rootId = "root",
): Set<string> {
  const raw = getWasm().eval_visible_when(
    safeJsonStringify({
      operation: "visible_ids",
      components,
      selection,
      root_id: rootId,
    }),
  );
  const parsed = JSON.parse(raw) as { ok: true; ids: string[] } | { ok: false };
  return new Set(parsed.ok ? parsed.ids : []);
}

/** Collects every `FilterBar` in `components`, in component order (via Rust `gen-ui-core`). */
export function collectFilters(components: readonly SelectComponent[]): SelectFilterSpec[] {
  const raw = getWasm().eval_visible_when(
    safeJsonStringify({
      operation: "collect_filters",
      components,
    }),
  );
  const parsed = JSON.parse(raw) as
    | {
        ok: true;
        filters: readonly {
          filter_id: string;
          default_value: string;
          values: string[];
        }[];
      }
    | { ok: false };
  if (!parsed.ok) return [];
  return parsed.filters.map((f) => ({
    filterId: f.filter_id,
    defaultValue: f.default_value,
    values: f.values,
  }));
}

/** Returns the active value for one `FilterBar`, falling back to `defaultValue` when stored is invalid. */
export function filterValueOf(bar: SelectComponent, stored: unknown): string | undefined {
  const raw = getWasm().eval_visible_when(
    safeJsonStringify({
      operation: "filter_value_of",
      component: bar,
      ...(stored !== undefined ? { stored } : {}),
    }),
  );
  const parsed = JSON.parse(raw) as
    | { ok: true; present: true; value: string }
    | { ok: true; present: false }
    | { ok: false };
  return parsed.ok && parsed.present ? parsed.value : undefined;
}

/** Computes the current filter selection for a surface, returning a null-prototype map. */
export function selectionOf(
  components: readonly SelectComponent[],
  stored: (componentId: string) => unknown,
): FilterSelection {
  const storedMap: Record<string, unknown> = Object.create(null);
  for (const comp of components) {
    if (comp.component === "FilterBar" && typeof comp.id === "string") {
      const val = stored(comp.id);
      if (val !== undefined) storedMap[comp.id] = val;
    }
  }
  const raw = getWasm().eval_visible_when(
    safeJsonStringify({
      operation: "selection_of",
      components,
      stored: storedMap,
    }),
  );
  const parsed = JSON.parse(raw) as { ok: true; selection: Record<string, string> } | { ok: false };
  return toNullProtoMap(parsed.ok ? parsed.selection : {});
}

/** Enumerates every Cartesian combination of `filters` option values (via Rust `gen-ui-core`). */
export function enumerateSelections(filters: readonly SelectFilterSpec[]): FilterSelection[] {
  const wireFilters = filters.map((f) => ({
    filter_id: f.filterId,
    default_value: f.defaultValue,
    values: f.values,
  }));
  const raw = getWasm().eval_visible_when(
    safeJsonStringify({
      operation: "enumerate_selections",
      filters: wireFilters,
    }),
  );
  const parsed = JSON.parse(raw) as
    | { ok: true; selections: Record<string, string>[] }
    | { ok: false };
  return parsed.ok ? parsed.selections : [];
}

/** Validates a raw value strictly against `schemas/visible-when.json` via Rust `gen-ui-core`. */
export function validateVisibleWhen(value: unknown): CoreActionResult {
  const raw = getWasm().eval_visible_when(
    safeJsonStringify({
      operation: "validate_schema",
      visible_when: value,
    }),
  );
  return JSON.parse(raw) as CoreActionResult;
}

// --- Core engine (`gen_ui_core`) wrappers ---------------------------------------------------

/** Resolves an absolute or relative A2UI data path against `contextPath` (via Rust `gen-ui-core`). */
export function resolveDataPath(path: string, contextPath = "/"): string {
  return getWasm().core_resolve_data_path(path, contextPath);
}

/**
 * Stateful A2UI v1.0 surface validator backed by Rust `gen_ui_core::SurfaceValidator`.
 * Supports two-stage and single-message validation, `AdmissionPolicy` profiles/overrides,
 * and interactive `Form`/`Confirm` submit/dismiss locking.
 */
export class CoreSurfaceValidator {
  readonly #handle: number;
  readonly #token = {};
  #freed = false;

  private constructor(handle: number) {
    this.#handle = handle;
    registerFinalizer(this, "core_validator", handle, this.#token);
  }

  /** Creates a `CoreSurfaceValidator`, returning typed `CoreError[]` if catalog or policy validation fails. */
  static create(
    options: CoreSurfaceValidatorOptions = {},
  ):
    | { readonly ok: true; readonly validator: CoreSurfaceValidator }
    | { readonly ok: false; readonly errors: readonly CoreError[] } {
    const catalogsJson =
      options.catalogs && options.catalogs.length > 0
        ? safeJsonStringify(options.catalogs)
        : undefined;
    const includeStandard = options.includeStandard ?? false;
    const policyJson = options.policy !== undefined ? safeJsonStringify(options.policy) : undefined;
    const raw = getWasm().core_validator_create(catalogsJson, includeStandard, policyJson);
    const parsed = JSON.parse(raw) as
      | { ok: true; handle: number }
      | { ok: false; errors: readonly CoreError[] };
    if (!parsed.ok) {
      return { ok: false, errors: parsed.errors };
    }
    return { ok: true, validator: new CoreSurfaceValidator(parsed.handle) };
  }

  processBatch(
    messages: readonly unknown[],
    mode: CoreValidationMode = "two_stage",
    integrityBoundary = true,
  ): CoreBatchResult {
    return JSON.parse(
      getWasm().core_validator_process_batch(
        this.#handle,
        safeJsonStringify(messages),
        mode,
        integrityBoundary,
      ),
    ) as CoreBatchResult;
  }

  checkIntegrity(): CoreActionResult {
    return JSON.parse(getWasm().core_validator_check_integrity(this.#handle)) as CoreActionResult;
  }

  submit(
    surfaceId: string,
    rev: number,
    componentId: string,
    values: Readonly<Record<string, unknown>>,
  ): CoreActionResult {
    return JSON.parse(
      getWasm().core_validator_submit(
        this.#handle,
        surfaceId,
        rev,
        componentId,
        safeJsonStringify(values),
      ),
    ) as CoreActionResult;
  }

  dismiss(surfaceId: string, rev: number, componentId: string): CoreActionResult {
    return JSON.parse(
      getWasm().core_validator_dismiss(this.#handle, surfaceId, rev, componentId),
    ) as CoreActionResult;
  }

  surfaceSummary(surfaceId: string): CoreSurfaceSummary {
    return JSON.parse(
      getWasm().core_validator_surface_summary(this.#handle, surfaceId),
    ) as CoreSurfaceSummary;
  }

  free(): void {
    if (this.#freed) return;
    this.#freed = true;
    unregisterFinalizer(this.#token);
    getWasm().core_validator_free(this.#handle);
  }
}

/**
 * Stateful A2UI v1.0 Data Model backed by Rust `gen_ui_core::DataModel` with RFC 6901 pointer
 * validation, `@path` binding resolution, and `AdmissionPolicy` enforcement.
 */
export class CoreDataModel {
  readonly #handle: number;
  readonly #token = {};
  #freed = false;

  constructor(initial?: Readonly<Record<string, unknown>>, policy?: unknown) {
    const initialJson = initial !== undefined ? safeJsonStringify(initial) : undefined;
    const policyJson = policy !== undefined ? safeJsonStringify(policy) : undefined;
    const raw = getWasm().core_data_model_create(initialJson, policyJson);
    const parsed = JSON.parse(raw) as
      | { ok: true; handle: number }
      | { ok: false; errors: readonly CoreError[] };
    if (!parsed.ok) {
      const detail = parsed.errors.map((e) => `${e.code}: ${e.message}`).join("; ");
      throw new Error(`CoreDataModel creation failed: ${detail}`);
    }
    this.#handle = parsed.handle;
    registerFinalizer(this, "core_data_model", this.#handle, this.#token);
  }

  updateDataModel(path: string, value: unknown): CoreDataWriteResult {
    return JSON.parse(
      getWasm().core_data_model_update(this.#handle, path, safeJsonStringify(value)),
    ) as CoreDataWriteResult;
  }

  inputWrite(path: string, value: unknown): CoreDataWriteResult {
    return JSON.parse(
      getWasm().core_data_model_input_write(this.#handle, path, safeJsonStringify(value)),
    ) as CoreDataWriteResult;
  }

  readPath(path: string, contextPath?: string): CoreDataReadResult {
    return JSON.parse(
      getWasm().core_data_model_read_path(this.#handle, path, contextPath),
    ) as CoreDataReadResult;
  }

  snapshot(): Record<string, unknown> {
    return JSON.parse(getWasm().core_data_model_snapshot(this.#handle)) as Record<string, unknown>;
  }

  free(): void {
    if (this.#freed) return;
    this.#freed = true;
    unregisterFinalizer(this.#token);
    getWasm().core_data_model_free(this.#handle);
  }
}

/**
 * External reader UI state store backed by Rust `gen_ui_core::ReaderStateStore`.
 * Preserves cross-revision tab/filter/confirm choices with revalidation and keeps `/ui` drafts
 * scoped to a single revision.
 */
export class ReaderStateStore {
  readonly #handle: number;
  readonly #token = {};
  #freed = false;

  constructor() {
    this.#handle = getWasm().core_reader_state_create();
    registerFinalizer(this, "reader_state", this.#handle, this.#token);
  }

  get(botId: string, itemKey: string, componentId: string): unknown {
    const parsed = JSON.parse(
      getWasm().core_reader_state_get(this.#handle, botId, itemKey, componentId),
    ) as { present: true; value: unknown } | { present: false };
    return parsed.present ? parsed.value : undefined;
  }

  set(botId: string, itemKey: string, componentId: string, value: unknown): void {
    getWasm().core_reader_state_set(
      this.#handle,
      botId,
      itemKey,
      componentId,
      safeJsonStringify(value),
    );
  }

  revalidateComponents(
    botId: string,
    itemKey: string,
    components: readonly Record<string, unknown>[],
  ): void {
    getWasm().core_reader_state_revalidate_components(
      this.#handle,
      botId,
      itemKey,
      safeJsonStringify(components),
    );
  }

  uiDraft(botId: string, itemKey: string, rev: number): unknown {
    const parsed = JSON.parse(
      getWasm().core_reader_state_get_ui_draft(this.#handle, botId, itemKey, rev),
    ) as { present: true; value: unknown } | { present: false };
    return parsed.present ? parsed.value : undefined;
  }

  setUiDraft(botId: string, itemKey: string, rev: number, ui: unknown): void {
    getWasm().core_reader_state_set_ui_draft(
      this.#handle,
      botId,
      itemKey,
      rev,
      safeJsonStringify(ui),
    );
  }

  free(): void {
    if (this.#freed) return;
    this.#freed = true;
    unregisterFinalizer(this.#token);
    getWasm().core_reader_state_free(this.#handle);
  }
}

