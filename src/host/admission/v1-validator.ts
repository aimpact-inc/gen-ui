import { BUILTIN_COMMON_DEFS } from "./common-types.ts";
import {
  findForbiddenDataPathSegment,
  isRelaxedDataPath,
  isStrictJsonPointer,
  joinPointer,
  validatePayloadDepthAndPaths,
} from "./pointer.ts";
import {
  validateValueAgainstSchema,
  validateValueAgainstSchemaWithText,
  type SchemaEvalStringMatch,
} from "./schema-interpreter.ts";
import {
  extractComponentChildren,
  validateSurfaceTopology,
  type TopologyEntry,
} from "./topology.ts";
import {
  describeUntrustedValue,
  isPlainObject,
  STRICT_VALIDATION_CONFIG,
  type A2uiMessageValidationError,
  type BareComponentMixinKey,
  type ComponentInstance,
  type JsonSchema,
  type RegisteredCatalog,
  type RegisteredComponent,
  type ValidationConfig,
} from "./types.ts";
import { isValidUax31Identifier } from "./uax31.ts";

/**
 * Appends `items` one by one: `target.push(...items)` passes every item as a call argument, which
 * throws a RangeError once a wide input (for example a 140000-item array) yields that many
 * diagnostics.
 */
function appendAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item);
}

const V1_OPERATION_KEYS = new Set([
  "createSurface",
  "updateComponents",
  "updateDataModel",
  "deleteSurface",
  "callRendererFunction",
  "agentFunctionResponse",
]);

const CREATE_SURFACE_KEYS = new Set([
  "surfaceId",
  "catalogId",
  "sendDataModel",
  "components",
  "dataModel",
  "metadata",
]);

const UPDATE_COMPONENTS_KEYS = new Set(["surfaceId", "components"]);
const UPDATE_DATA_MODEL_KEYS = new Set(["surfaceId", "path", "value"]);
const DELETE_SURFACE_KEYS = new Set(["surfaceId"]);
const CALL_RENDERER_FUNCTION_KEYS = new Set(["surfaceId", "functionCallId", "callFunction"]);

const BARE_MIXIN_KEYS: readonly BareComponentMixinKey[] = [
  "catalogId",
  "metadata",
  "accessibility",
  "checks",
];

const SINGLE_AT_KEY_RE = /^@([^@]|$)/;
const MAX_FUNCTION_CALL_ARGS = 256;

export const COMPONENT_BASE_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  "id",
  "component",
  "@catalogId",
  "@accessibility",
  "@metadata",
]);

export const COMPONENT_CHECKABLE_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  "id",
  "component",
  "@catalogId",
  "@accessibility",
  "@metadata",
  "@checks",
]);

const FUNCTION_CALL_EXTRA_KEYS: ReadonlySet<string> = new Set(["catalogId"]);

function makeError(
  error: Omit<A2uiMessageValidationError, "category"> & {
    readonly category?: A2uiMessageValidationError["category"];
  },
): A2uiMessageValidationError {
  return {
    category: error.category ?? "ValidationError",
    code: error.code,
    pointer: error.pointer,
    message: error.message,
    ...(error.surfaceId !== undefined ? { surfaceId: error.surfaceId } : {}),
  };
}

function validateEnvelopeMetadata(
  value: unknown,
  pointer: string,
  surfaceId: string | undefined,
  errors: A2uiMessageValidationError[],
): void {
  if (!isPlainObject(value)) {
    errors.push(
      makeError({
        code: "schema_invalid",
        surfaceId,
        pointer,
        message: "metadata must be an object",
      }),
    );
    return;
  }
  for (const key of Object.keys(value)) {
    if (key !== "extensions") {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: joinPointer(pointer, key),
          message: `Unexpected metadata key "${key}" (only "extensions" is allowed)`,
        }),
      );
    }
  }
  if (Object.hasOwn(value, "extensions")) {
    const extPtr = joinPointer(pointer, "extensions");
    if (!isPlainObject(value.extensions)) {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: extPtr,
          message: "metadata.extensions must be an object",
        }),
      );
      return;
    }
    for (const key of Object.keys(value.extensions)) {
      if (!isValidUax31Identifier(key)) {
        errors.push(
          makeError({
            code: "schema_invalid",
            surfaceId,
            pointer: joinPointer(extPtr, key),
            message: `Invalid extension key "${key}": must be a valid UAX #31 identifier`,
          }),
        );
      }
    }
  }
}

export type FunctionCallerRole = "renderer" | "agent";

export interface ValidateFunctionCallOptions {
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly surfaceDefaultCatalogId?: string;
  readonly allowUnknownElements: boolean;
  readonly callerRole: FunctionCallerRole;
  readonly surfaceId?: string;
}

/**
 * Validates a v1.0 `FunctionCall` object (`{"@call": ..., catalogId?, args?}`) including
 * `@index` system function rules, UAX #31 identifiers, cross-catalog resolution,
 * `allowedCallers` enforcement, argument schema checking, and recursive nested calls.
 */
export function validateV1FunctionCall(
  call: Record<string, unknown>,
  pointer: string,
  options: ValidateFunctionCallOptions,
  errors: A2uiMessageValidationError[],
): void {
  const { catalogs, surfaceDefaultCatalogId, allowUnknownElements, callerRole, surfaceId } =
    options;

  for (const k of Object.keys(call)) {
    if (k !== "@call" && k !== "catalogId" && k !== "args") {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: joinPointer(pointer, k),
          message: `Unexpected key "${k}" in FunctionCall`,
        }),
      );
    }
  }

  const rawName = call["@call"];
  if (typeof rawName !== "string" || rawName.length === 0) {
    errors.push(
      makeError({
        code: "schema_invalid",
        surfaceId,
        pointer: joinPointer(pointer, "@call"),
        message: "Function name '' must be a valid UAX #31 identifier",
      }),
    );
    return;
  }

  // Validate args container shape and argument identifier names.
  if (Object.hasOwn(call, "args")) {
    if (!isPlainObject(call.args)) {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: joinPointer(pointer, "args"),
          message: `Function '${rawName}' args must be an object`,
        }),
      );
    } else {
      const argKeys = Object.keys(call.args);
      if (argKeys.length > MAX_FUNCTION_CALL_ARGS) {
        errors.push(
          makeError({
            code: "schema_invalid",
            surfaceId,
            pointer: joinPointer(pointer, "args"),
            message: `Function '${rawName}' exceeds maximum allowed arguments count (${MAX_FUNCTION_CALL_ARGS})`,
          }),
        );
      }
      for (const argName of argKeys) {
        if (!isValidUax31Identifier(argName)) {
          errors.push(
            makeError({
              code: "schema_invalid",
              surfaceId,
              pointer: joinPointer(joinPointer(pointer, "args"), argName),
              message: `Function argument '${argName}' in function '${rawName}' must be a valid UAX #31 identifier`,
            }),
          );
        }
      }
    }
  }

  // Reserved `@`-prefixed system functions (only `@index` exists in A2UI v1.0).
  if (rawName.startsWith("@")) {
    if (rawName !== "@index") {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: joinPointer(pointer, "@call"),
          message: `Unknown system function '${rawName}' (only '@index' is defined in A2UI v1.0)`,
        }),
      );
      return;
    }
    if (Object.hasOwn(call, "catalogId") && call.catalogId !== undefined) {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: joinPointer(pointer, "catalogId"),
          message: `System function '${rawName}' belongs to no catalog and must not name a catalogId`,
        }),
      );
    }
    const idxErrors = validateValueAgainstSchema(
      call,
      BUILTIN_COMMON_DEFS.IndexSystemFunction!,
      undefined,
      pointer,
    );
    for (const err of idxErrors) {
      errors.push(makeError({ ...err, surfaceId }));
    }
    if (isPlainObject(call.args)) {
      validateNestedCallsInValue(call.args, joinPointer(pointer, "args"), options, errors);
    }
    return;
  }

  if (!isValidUax31Identifier(rawName)) {
    errors.push(
      makeError({
        code: "schema_invalid",
        surfaceId,
        pointer: joinPointer(pointer, "@call"),
        message: `Function name '${rawName}' must be a valid UAX #31 identifier`,
      }),
    );
    return;
  }

  // Resolve target catalog for this call (explicit catalogId or surface default, NEVER enclosing call/component).
  let targetCatalogId: string | undefined;
  if (Object.hasOwn(call, "catalogId")) {
    if (typeof call.catalogId !== "string") {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: joinPointer(pointer, "catalogId"),
          message: `Function call '${rawName}' has a non-string 'catalogId'`,
        }),
      );
      return;
    }
    targetCatalogId = call.catalogId;
  } else {
    targetCatalogId = surfaceDefaultCatalogId;
  }

  if (targetCatalogId === undefined || targetCatalogId.length === 0) {
    errors.push(
      makeError({
        code: "catalog_not_installed",
        category: "CatalogError",
        surfaceId,
        pointer: Object.hasOwn(call, "catalogId") ? joinPointer(pointer, "catalogId") : pointer,
        message: Object.hasOwn(call, "catalogId")
          ? `Catalog not found: ${describeUntrustedValue(targetCatalogId ?? "")}`
          : `Function call '${rawName}' names no catalogId and surface has no default catalogId`,
      }),
    );
    return;
  }

  const targetCatalog = catalogs.get(targetCatalogId);
  if (!targetCatalog) {
    errors.push(
      makeError({
        code: "catalog_not_installed",
        category: "CatalogError",
        surfaceId,
        pointer: Object.hasOwn(call, "catalogId") ? joinPointer(pointer, "catalogId") : pointer,
        message: `Catalog not found: ${targetCatalogId}`,
      }),
    );
    return;
  }

  const fnDef = targetCatalog.functions.get(rawName);
  if (!fnDef) {
    if (!allowUnknownElements) {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer,
          message: `Unrecognized function '${rawName}' in catalog '${targetCatalog.catalogId}'`,
        }),
      );
    }
  } else {
    if (callerRole === "renderer" && fnDef.allowedCallers === "agentOnly") {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer,
          message: `Function '${rawName}' cannot be called by renderer (allowedCallers is agentOnly)`,
        }),
      );
    } else if (callerRole === "agent" && fnDef.allowedCallers === "rendererOnly") {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer,
          message: `Function '${rawName}' cannot be called by agent (allowedCallers is rendererOnly)`,
        }),
      );
    }
    const fnSchemaErrors = validateValueAgainstSchema(
      call,
      fnDef.schema,
      targetCatalog.definition,
      pointer,
      FUNCTION_CALL_EXTRA_KEYS,
    );
    for (const err of fnSchemaErrors) {
      errors.push(makeError({ ...err, surfaceId }));
    }
  }

  if (isPlainObject(call.args)) {
    validateNestedCallsInValue(call.args, joinPointer(pointer, "args"), options, errors);
  }
}

function validateNestedCallsInValue(
  value: unknown,
  pointer: string,
  options: ValidateFunctionCallOptions,
  errors: A2uiMessageValidationError[],
): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      validateNestedCallsInValue(value[i], joinPointer(pointer, i), options, errors);
    }
    return;
  }
  if (!isPlainObject(value)) return;

  if (Object.hasOwn(value, "@call")) {
    validateV1FunctionCall(value, pointer, options, errors);
    return;
  }

  if (Object.hasOwn(value, "@path")) {
    const rawPath = value["@path"];
    if (typeof rawPath === "string") {
      if (!isRelaxedDataPath(rawPath)) {
        errors.push(
          makeError({
            code: "schema_invalid",
            surfaceId: options.surfaceId,
            pointer: joinPointer(pointer, "@path"),
            message: `Invalid path syntax: '${rawPath}'`,
          }),
        );
      } else {
        const forbidden = findForbiddenDataPathSegment(rawPath);
        if (forbidden !== null) {
          errors.push(
            makeError({
              code: "schema_invalid",
              surfaceId: options.surfaceId,
              pointer: joinPointer(pointer, "@path"),
              message: `Forbidden path segment '${forbidden}' in path '${rawPath}'`,
            }),
          );
        }
      }
    }
    return;
  }

  for (const [k, child] of Object.entries(value)) {
    if (SINGLE_AT_KEY_RE.test(k)) {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId: options.surfaceId,
          pointer: joinPointer(pointer, k),
          message: `Unknown reserved '@' directive key "${k}"`,
        }),
      );
      continue;
    }
    validateNestedCallsInValue(child, joinPointer(pointer, k), options, errors);
  }
}

export interface ValidateComponentOptions {
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly surfaceDefaultCatalogId?: string;
  readonly config?: ValidationConfig;
  readonly surfaceId?: string;
  readonly pointer?: string;
  readonly collectText?: boolean;
}

export interface ValidatedComponentOutcome {
  readonly ok: true;
  readonly component: ComponentInstance;
  readonly catalog: RegisteredCatalog;
  readonly def?: RegisteredComponent;
  readonly textMatches?: readonly SchemaEvalStringMatch[];
}

export type ValidateComponentResult =
  | ValidatedComponentOutcome
  | {
      readonly ok: false;
      readonly errors: A2uiMessageValidationError[];
      readonly textMatches?: readonly SchemaEvalStringMatch[];
    };

/**
 * Validates one A2UI v1.0 component instance strictly against its target catalog definition
 * (ADR-068 O2 (c), no codegen, no legacy bare mixin or bare `{path}` compatibility).
 */
export function validateV1Component(
  rawComp: unknown,
  options: ValidateComponentOptions,
): ValidateComponentResult {
  const ptr = options.pointer ?? "";
  const surfaceId = options.surfaceId;
  const cfg = { ...STRICT_VALIDATION_CONFIG, ...options.config };
  const errors: A2uiMessageValidationError[] = [];

  if (!isPlainObject(rawComp)) {
    return {
      ok: false,
      errors: [
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: ptr,
          message: "Component must be an object",
        }),
      ],
    };
  }

  const comp = rawComp as ComponentInstance;

  if (typeof comp.id !== "string" || comp.id.length === 0) {
    errors.push(
      makeError({
        code: "schema_invalid",
        surfaceId,
        pointer: `${ptr}/id`,
        message: "Component is missing a valid string 'id'",
      }),
    );
  } else if (!isValidUax31Identifier(comp.id)) {
    errors.push(
      makeError({
        code: "schema_invalid",
        surfaceId,
        pointer: `${ptr}/id`,
        message: `Component id '${comp.id}' must be a valid UAX #31 identifier`,
      }),
    );
  }

  if (typeof comp.component !== "string" || comp.component.length === 0) {
    errors.push(
      makeError({
        code: "schema_invalid",
        surfaceId,
        pointer: `${ptr}/component`,
        message: "Component is missing a valid string 'component' type",
      }),
    );
  } else if (comp.component === "Surface") {
    errors.push(
      makeError({
        code: "schema_invalid",
        surfaceId,
        pointer: `${ptr}/component`,
        message: 'Component type "Surface" is reserved and cannot be instantiated directly',
      }),
    );
  } else if (!isValidUax31Identifier(comp.component)) {
    errors.push(
      makeError({
        code: "schema_invalid",
        surfaceId,
        pointer: `${ptr}/component`,
        message: `Component type '${comp.component}' must be a valid UAX #31 identifier`,
      }),
    );
  }

  // Resolve target catalog from explicit `@catalogId` or surface default.
  let targetCatalogId: string | undefined;
  if (Object.hasOwn(comp, "@catalogId")) {
    if (typeof comp["@catalogId"] !== "string" || comp["@catalogId"].length === 0) {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: `${ptr}/@catalogId`,
          message: `Component ${describeUntrustedValue(comp.id)} has an invalid '@catalogId' (must be a non-empty string)`,
        }),
      );
      return { ok: false, errors };
    }
    targetCatalogId = comp["@catalogId"];
  } else {
    targetCatalogId = options.surfaceDefaultCatalogId;
  }

  if (targetCatalogId === undefined) {
    errors.push(
      makeError({
        code: "catalog_not_installed",
        category: "CatalogError",
        surfaceId,
        pointer: `${ptr}/@catalogId`,
        message: "Component omits '@catalogId' and surface has no default catalogId",
      }),
    );
    return { ok: false, errors };
  }

  const targetCatalog = options.catalogs.get(targetCatalogId);
  if (!targetCatalog) {
    errors.push(
      makeError({
        code: "catalog_not_installed",
        category: "CatalogError",
        surfaceId,
        pointer: `${ptr}/@catalogId`,
        message: `Catalog not found: ${targetCatalogId}`,
      }),
    );
    return { ok: false, errors };
  }

  if (errors.length > 0) return { ok: false, errors };

  const def = targetCatalog.components.get(comp.component);

  // Validate strict v1.0 `@` envelope mixins.
  if (Object.hasOwn(comp, "@metadata")) {
    validateEnvelopeMetadata(comp["@metadata"], `${ptr}/@metadata`, surfaceId, errors);
  }

  const fnCallOpts: ValidateFunctionCallOptions = {
    catalogs: options.catalogs,
    surfaceDefaultCatalogId: options.surfaceDefaultCatalogId,
    allowUnknownElements: cfg.allowUnknownElements,
    callerRole: "renderer",
    surfaceId,
  };

  if (Object.hasOwn(comp, "@accessibility")) {
    const a11yErrors = validateValueAgainstSchema(
      comp["@accessibility"],
      BUILTIN_COMMON_DEFS.AccessibilityAttributes!,
      targetCatalog.definition,
      `${ptr}/@accessibility`,
    );
    for (const err of a11yErrors) errors.push(makeError({ ...err, surfaceId }));
    validateNestedCallsInValue(comp["@accessibility"], `${ptr}/@accessibility`, fnCallOpts, errors);
  }

  if (Object.hasOwn(comp, "@checks")) {
    if (def && !def.checkable) {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: `${ptr}/@checks`,
          message: `Component '${comp.component}' (${comp.id}) is not checkable and does not accept '@checks'`,
        }),
      );
    } else {
      const checkErrors = validateValueAgainstSchema(
        comp["@checks"],
        BUILTIN_COMMON_DEFS.Checkable!.properties!["@checks"]!,
        targetCatalog.definition,
        `${ptr}/@checks`,
      );
      for (const err of checkErrors) errors.push(makeError({ ...err, surfaceId }));
      validateNestedCallsInValue(comp["@checks"], `${ptr}/@checks`, fnCallOpts, errors);
    }
  }

  // Unconditionally reject the four reserved bare mixin names on every component instance,
  // regardless of whether the component schema declares a property of the same name.
  for (const bareKey of BARE_MIXIN_KEYS) {
    if (Object.hasOwn(comp, bareKey)) {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: joinPointer(ptr, bareKey),
          message: `Legacy bare "${bareKey}" is rejected in strict A2UI v1.0; use "@${bareKey}"`,
        }),
      );
    }
  }

  if (!def) {
    if (!cfg.allowUnknownElements) {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: `${ptr}/component`,
          message: `Unknown component type '${comp.component}' not found in catalog '${targetCatalog.catalogId}'`,
        }),
      );
    } else {
      for (const [k, v] of Object.entries(comp)) {
        if (COMPONENT_CHECKABLE_ENVELOPE_KEYS.has(k) || k === "component") continue;
        validateNestedCallsInValue(v, joinPointer(ptr, k), fnCallOpts, errors);
      }
    }
    return errors.length > 0
      ? { ok: false, errors }
      : { ok: true, component: comp, catalog: targetCatalog };
  }

  // Enforce closed component properties (equivalent to agent_to_renderer.json unevaluatedProperties: false).
  const closedSchema: JsonSchema = {
    allOf: [def.schema],
    unevaluatedProperties: false,
  };
  const extraKeys = def.checkable
    ? COMPONENT_CHECKABLE_ENVELOPE_KEYS
    : COMPONENT_BASE_ENVELOPE_KEYS;

  let textMatches: readonly SchemaEvalStringMatch[] | undefined;
  const schemaErrors = options.collectText
    ? (() => {
        const res = validateValueAgainstSchemaWithText(
          comp,
          closedSchema,
          targetCatalog.definition,
          ptr,
          extraKeys,
        );
        textMatches = res.textMatches;
        return res.errors;
      })()
    : validateValueAgainstSchema(
        comp,
        closedSchema,
        targetCatalog.definition,
        ptr,
        extraKeys,
      );
  for (const err of schemaErrors) {
    errors.push(makeError({ ...err, surfaceId }));
  }

  // Validate nested FunctionCalls and DataBinding paths across all component property values.
  for (const [k, v] of Object.entries(comp)) {
    if (COMPONENT_CHECKABLE_ENVELOPE_KEYS.has(k) || k === "component") continue;
    validateNestedCallsInValue(v, joinPointer(ptr, k), fnCallOpts, errors);
  }

  // Validate all schema-declared ChildList template `path` values (top-level and nested in array items)
  // against RFC 6901 syntax and renderer reserved segments.
  for (const childRef of extractComponentChildren(comp, def.childRefs, ptr)) {
    if (
      !childRef.viaTemplate ||
      childRef.templatePath === undefined ||
      childRef.templatePathPointer === undefined
    ) {
      continue;
    }
    if (!isRelaxedDataPath(childRef.templatePath)) {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: childRef.templatePathPointer,
          message: `Invalid path syntax: '${childRef.templatePath}'`,
        }),
      );
    } else {
      const forbidden = findForbiddenDataPathSegment(childRef.templatePath);
      if (forbidden !== null) {
        errors.push(
          makeError({
            code: "schema_invalid",
            surfaceId,
            pointer: childRef.templatePathPointer,
            message: `Forbidden path segment '${forbidden}' in path '${childRef.templatePath}'`,
          }),
        );
      }
    }
  }

  if (errors.length > 0) {
    return textMatches !== undefined ? { ok: false, errors, textMatches } : { ok: false, errors };
  }
  return textMatches !== undefined
    ? { ok: true, component: comp, catalog: targetCatalog, def, textMatches }
    : { ok: true, component: comp, catalog: targetCatalog, def };
}

interface SurfaceState {
  readonly defaultCatalogId?: string;
  readonly components: Map<string, TopologyEntry>;
  deleted: boolean;
}

/**
 * Stateful strict A2UI v1.0 agent-to-renderer message validator (ADR-068 O2 (c)).
 * Supports multi-surface lifecycles, atomic candidate rollback, per-call `ValidationConfig`,
 * and full `validator_v1_0.yaml` / `message_processor_v1_0.yaml` validation semantics.
 */
export class A2uiV1MessageValidator {
  readonly #catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly #defaultConfig: ValidationConfig;
  #surfaces = new Map<string, SurfaceState>();

  constructor(
    catalogs: ReadonlyMap<string, RegisteredCatalog>,
    defaultConfig: ValidationConfig = STRICT_VALIDATION_CONFIG,
  ) {
    this.#catalogs = catalogs;
    this.#defaultConfig = { ...STRICT_VALIDATION_CONFIG, ...defaultConfig };
  }

  hasSurface(surfaceId: string): boolean {
    const s = this.#surfaces.get(surfaceId);
    return s !== undefined && !s.deleted;
  }

  getSurfaceComponentIds(surfaceId: string): string[] {
    const s = this.#surfaces.get(surfaceId);
    if (!s || s.deleted) return [];
    return Array.from(s.components.keys());
  }

  /**
   * Validates `messages` purely against a cloned surface snapshot without committing state.
   * Call `commit()` only after any downstream renderer whole-batch preflight accepts the batch.
   */
  prepareMessages(
    messages: unknown,
    callConfig?: ValidationConfig,
  ):
    | { readonly ok: true; readonly commit: () => void }
    | { readonly ok: false; readonly errors: A2uiMessageValidationError[] } {
    // Per A2UI v1.0: omitted rules inside a per-call ValidationConfig default to strict.
    const cfg: ValidationConfig = callConfig
      ? { ...STRICT_VALIDATION_CONFIG, ...callConfig }
      : this.#defaultConfig;

    if (!Array.isArray(messages)) {
      return {
        ok: false,
        errors: [
          makeError({
            code: "schema_invalid",
            pointer: "",
            message: "Expected a flat array of A2UI v1.0 messages",
          }),
        ],
      };
    }

    const workingSurfaces = new Map<string, SurfaceState>();
    for (const [id, st] of this.#surfaces.entries()) {
      workingSurfaces.set(id, {
        defaultCatalogId: st.defaultCatalogId,
        components: new Map(st.components),
        deleted: st.deleted,
      });
    }

    const errors: A2uiMessageValidationError[] = [];

    for (let idx = 0; idx < messages.length; idx += 1) {
      const msg = messages[idx];
      const msgPtr = `/${idx}`;

      if (!isPlainObject(msg)) {
        errors.push(
          makeError({
            code: "schema_invalid",
            pointer: msgPtr,
            message: "Each message must be an object",
          }),
        );
        continue;
      }

      if (!Object.hasOwn(msg, "version")) {
        errors.push(
          makeError({
            code: "schema_invalid",
            pointer: `${msgPtr}/version`,
            message: 'Missing required field "version"',
          }),
        );
        continue;
      }
      if (msg.version !== "1.0") {
        errors.push(
          makeError({
            code: "schema_invalid",
            pointer: `${msgPtr}/version`,
            message: `Unsupported protocol version ${describeUntrustedValue(msg.version)} (expected "1.0")`,
          }),
        );
        continue;
      }

      const opKeys = Object.keys(msg).filter((k) => k !== "version");
      if (opKeys.length !== 1 || !V1_OPERATION_KEYS.has(opKeys[0]!)) {
        errors.push(
          makeError({
            code: "schema_invalid",
            pointer: msgPtr,
            message: `Message envelope must contain exactly one v1.0 operation key, got ${JSON.stringify(opKeys)}`,
          }),
        );
        continue;
      }

      const op = opKeys[0]!;
      const body = msg[op];
      const opPtr = `${msgPtr}/${op}`;

      // Check global JSON nesting depth (`<= 50`) without misreading literal dataModel values as paths;
      // actual renderer pointers are validated at updateDataModel.path, binding @path, and template paths.
      const depthHit = validatePayloadDepthAndPaths(msg, 0, msgPtr, false);
      if (depthHit !== null) {
        errors.push(
          makeError({
            code: depthHit.code,
            category: depthHit.category,
            pointer: depthHit.pointer,
            message: depthHit.message,
          }),
        );
        continue;
      }

      if (op === "createSurface") {
        this.#validateCreateSurface(body, opPtr, cfg, workingSurfaces, errors);
      } else if (op === "updateComponents") {
        this.#validateUpdateComponents(body, opPtr, cfg, workingSurfaces, errors);
      } else if (op === "updateDataModel") {
        this.#validateUpdateDataModel(body, opPtr, workingSurfaces, errors);
      } else if (op === "deleteSurface") {
        this.#validateDeleteSurface(body, opPtr, workingSurfaces, errors);
      } else if (op === "callRendererFunction") {
        this.#validateCallRendererFunction(body, opPtr, cfg, errors);
      } else if (op === "agentFunctionResponse") {
        const respErrors = validateValueAgainstSchema(
          body,
          BUILTIN_COMMON_DEFS.FunctionResponse!,
          undefined,
          opPtr,
        );
        for (const err of respErrors) errors.push(makeError(err));
      }
    }

    if (errors.length > 0) {
      return { ok: false, errors };
    }
    return {
      ok: true,
      commit: () => {
        this.#surfaces = workingSurfaces;
      },
    };
  }

  validateMessages(
    messages: unknown,
    callConfig?: ValidationConfig,
  ): { readonly ok: true } | { readonly ok: false; readonly errors: A2uiMessageValidationError[] } {
    const res = this.prepareMessages(messages, callConfig);
    if (!res.ok) return res;
    res.commit();
    return { ok: true };
  }

  #validateCreateSurface(
    body: unknown,
    opPtr: string,
    cfg: ValidationConfig,
    surfaces: Map<string, SurfaceState>,
    errors: A2uiMessageValidationError[],
  ): void {
    if (!isPlainObject(body)) {
      errors.push(
        makeError({ code: "schema_invalid", pointer: opPtr, message: "createSurface must be an object" }),
      );
      return;
    }
    const localErrors: A2uiMessageValidationError[] = [];
    for (const k of Object.keys(body)) {
      if (!CREATE_SURFACE_KEYS.has(k)) {
        localErrors.push(
          makeError({
            code: "schema_invalid",
            pointer: joinPointer(opPtr, k),
            message: `Unexpected property "${k}" on createSurface`,
          }),
        );
      }
    }
    if (typeof body.surfaceId !== "string" || body.surfaceId.length === 0) {
      localErrors.push(
        makeError({
          code: "schema_invalid",
          pointer: `${opPtr}/surfaceId`,
          message: "createSurface.surfaceId must be a non-empty string",
        }),
      );
      appendAll(errors, localErrors);
      return;
    }
    const surfaceId = body.surfaceId;
    const existing = surfaces.get(surfaceId);
    if (existing && !existing.deleted) {
      localErrors.push(
        makeError({
          code: "schema_invalid",
          category: "IntegrityError",
          surfaceId,
          pointer: `${opPtr}/surfaceId`,
          message: `Surface '${surfaceId}' already exists`,
        }),
      );
    }

    let defaultCatalogId: string | undefined;
    if (Object.hasOwn(body, "catalogId")) {
      if (typeof body.catalogId !== "string" || body.catalogId.length === 0) {
        localErrors.push(
          makeError({
            code: "schema_invalid",
            surfaceId,
            pointer: `${opPtr}/catalogId`,
            message: "createSurface.catalogId must be a non-empty string",
          }),
        );
      } else if (!this.#catalogs.has(body.catalogId)) {
        localErrors.push(
          makeError({
            code: "catalog_not_installed",
            category: "CatalogError",
            surfaceId,
            pointer: `${opPtr}/catalogId`,
            message: `Catalog '${body.catalogId}' is not registered`,
          }),
        );
      } else {
        defaultCatalogId = body.catalogId;
      }
    }

    if (Object.hasOwn(body, "sendDataModel") && typeof body.sendDataModel !== "boolean") {
      localErrors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: `${opPtr}/sendDataModel`,
          message: "createSurface.sendDataModel must be a boolean",
        }),
      );
    }
    if (Object.hasOwn(body, "dataModel") && !isPlainObject(body.dataModel)) {
      localErrors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: `${opPtr}/dataModel`,
          message: "createSurface.dataModel must be an object",
        }),
      );
    }
    if (Object.hasOwn(body, "metadata")) {
      validateEnvelopeMetadata(body.metadata, `${opPtr}/metadata`, surfaceId, localErrors);
    }

    const candidateComponents = new Map<string, TopologyEntry>();
    if (Object.hasOwn(body, "components")) {
      this.#validateComponentsBatch(
        body.components,
        defaultCatalogId,
        surfaceId,
        candidateComponents,
        cfg,
        localErrors,
      );
    }

    if (localErrors.length > 0) {
      appendAll(errors, localErrors);
      return;
    }

    surfaces.set(surfaceId, {
      defaultCatalogId,
      components: candidateComponents,
      deleted: false,
    });
  }

  #validateUpdateComponents(
    body: unknown,
    opPtr: string,
    cfg: ValidationConfig,
    surfaces: Map<string, SurfaceState>,
    errors: A2uiMessageValidationError[],
  ): void {
    if (!isPlainObject(body)) {
      errors.push(
        makeError({
          code: "schema_invalid",
          pointer: opPtr,
          message: "updateComponents must be an object",
        }),
      );
      return;
    }
    const localErrors: A2uiMessageValidationError[] = [];
    for (const k of Object.keys(body)) {
      if (!UPDATE_COMPONENTS_KEYS.has(k)) {
        localErrors.push(
          makeError({
            code: "schema_invalid",
            pointer: joinPointer(opPtr, k),
            message: `Unexpected property "${k}" on updateComponents`,
          }),
        );
      }
    }
    if (typeof body.surfaceId !== "string" || body.surfaceId.length === 0) {
      localErrors.push(
        makeError({
          code: "schema_invalid",
          pointer: `${opPtr}/surfaceId`,
          message: "updateComponents.surfaceId must be a non-empty string",
        }),
      );
      appendAll(errors, localErrors);
      return;
    }
    const surfaceId = body.surfaceId;
    const surface = surfaces.get(surfaceId);
    if (!surface || surface.deleted) {
      errors.push(
        makeError({
          code: "schema_invalid",
          category: "IntegrityError",
          surfaceId,
          pointer: `${opPtr}/surfaceId`,
          message: `Cannot update components on non-existent or deleted surface '${surfaceId}'`,
        }),
      );
      return;
    }

    // Clone current surface components so failed updates roll back atomically.
    const candidateComponents = new Map<string, TopologyEntry>(surface.components);
    this.#validateComponentsBatch(
      body.components,
      surface.defaultCatalogId,
      surfaceId,
      candidateComponents,
      cfg,
      localErrors,
    );

    if (localErrors.length > 0) {
      appendAll(errors, localErrors);
      return;
    }

    surface.components.clear();
    for (const [id, entry] of candidateComponents.entries()) {
      surface.components.set(id, entry);
    }
  }

  #validateComponentsBatch(
    rawComponents: unknown,
    defaultCatalogId: string | undefined,
    surfaceId: string,
    candidateMap: Map<string, TopologyEntry>,
    cfg: ValidationConfig,
    errors: A2uiMessageValidationError[],
  ): void {
    if (!Array.isArray(rawComponents) || rawComponents.length === 0) {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: "/components",
          message: "components must be a non-empty array",
        }),
      );
      return;
    }

    const seenInBatch = new Set<string>();
    const preErrorCount = errors.length;

    for (let i = 0; i < rawComponents.length; i += 1) {
      const compPtr = `/components/${i}`;
      const rawComp = rawComponents[i];

      if (isPlainObject(rawComp) && typeof rawComp.id === "string" && rawComp.id.length > 0) {
        if (seenInBatch.has(rawComp.id)) {
          errors.push(
            makeError({
              code: "schema_invalid",
              category: "IntegrityError",
              surfaceId,
              pointer: `${compPtr}/id`,
              message: `Duplicate component ID '${rawComp.id}' in the same updateComponents message`,
            }),
          );
          continue;
        }
        seenInBatch.add(rawComp.id);
      }

      const res = validateV1Component(rawComp, {
        catalogs: this.#catalogs,
        surfaceDefaultCatalogId: defaultCatalogId,
        config: cfg,
        surfaceId,
        pointer: compPtr,
      });
      if (!res.ok) {
        appendAll(errors, res.errors);
        continue;
      }

      candidateMap.set(res.component.id, {
        comp: res.component,
        pointer: compPtr,
        def: res.def,
      });
    }

    if (errors.length > preErrorCount) return;

    const topoErrors = validateSurfaceTopology(candidateMap, {
      config: cfg,
      surfaceId,
      rootPointer: "/components",
    });
    appendAll(errors, topoErrors);
  }

  #validateUpdateDataModel(
    body: unknown,
    opPtr: string,
    surfaces: Map<string, SurfaceState>,
    errors: A2uiMessageValidationError[],
  ): void {
    if (!isPlainObject(body)) {
      errors.push(
        makeError({
          code: "schema_invalid",
          pointer: opPtr,
          message: "updateDataModel must be an object",
        }),
      );
      return;
    }
    for (const k of Object.keys(body)) {
      if (!UPDATE_DATA_MODEL_KEYS.has(k)) {
        errors.push(
          makeError({
            code: "schema_invalid",
            pointer: joinPointer(opPtr, k),
            message: `Unexpected property "${k}" on updateDataModel`,
          }),
        );
      }
    }
    if (typeof body.surfaceId !== "string" || body.surfaceId.length === 0) {
      errors.push(
        makeError({
          code: "schema_invalid",
          pointer: `${opPtr}/surfaceId`,
          message: "updateDataModel.surfaceId must be a non-empty string",
        }),
      );
      return;
    }
    const surfaceId = body.surfaceId;
    if (!Object.hasOwn(body, "value")) {
      errors.push(
        makeError({
          code: "schema_invalid",
          surfaceId,
          pointer: `${opPtr}/value`,
          message: 'Missing required property "value" on updateDataModel',
        }),
      );
    }
    if (Object.hasOwn(body, "path")) {
      if (
        typeof body.path !== "string" ||
        !isStrictJsonPointer(body.path, { allowEmpty: true })
      ) {
        errors.push(
          makeError({
            code: "schema_invalid",
            surfaceId,
            pointer: `${opPtr}/path`,
            message: `Invalid path syntax: ${describeUntrustedValue(body.path)}`,
          }),
        );
      } else {
        const forbidden = findForbiddenDataPathSegment(body.path);
        if (forbidden !== null) {
          errors.push(
            makeError({
              code: "schema_invalid",
              surfaceId,
              pointer: `${opPtr}/path`,
              message: `Forbidden path segment '${forbidden}' in path '${body.path}'`,
            }),
          );
        }
      }
    }
    const surface = surfaces.get(surfaceId);
    if (!surface || surface.deleted) {
      errors.push(
        makeError({
          code: "schema_invalid",
          category: "IntegrityError",
          surfaceId,
          pointer: `${opPtr}/surfaceId`,
          message: `Cannot update data model on non-existent or deleted surface '${surfaceId}'`,
        }),
      );
    }
  }

  #validateDeleteSurface(
    body: unknown,
    opPtr: string,
    surfaces: Map<string, SurfaceState>,
    errors: A2uiMessageValidationError[],
  ): void {
    if (!isPlainObject(body)) {
      errors.push(
        makeError({
          code: "schema_invalid",
          pointer: opPtr,
          message: "deleteSurface must be an object",
        }),
      );
      return;
    }
    for (const k of Object.keys(body)) {
      if (!DELETE_SURFACE_KEYS.has(k)) {
        errors.push(
          makeError({
            code: "schema_invalid",
            pointer: joinPointer(opPtr, k),
            message: `Unexpected property "${k}" on deleteSurface`,
          }),
        );
      }
    }
    if (typeof body.surfaceId !== "string" || body.surfaceId.length === 0) {
      errors.push(
        makeError({
          code: "schema_invalid",
          pointer: `${opPtr}/surfaceId`,
          message: "deleteSurface.surfaceId must be a non-empty string",
        }),
      );
      return;
    }
    const existing = surfaces.get(body.surfaceId);
    if (existing) {
      existing.deleted = true;
      existing.components.clear();
    }
  }

  #validateCallRendererFunction(
    body: unknown,
    opPtr: string,
    cfg: ValidationConfig,
    errors: A2uiMessageValidationError[],
  ): void {
    if (!isPlainObject(body)) {
      errors.push(
        makeError({
          code: "schema_invalid",
          pointer: opPtr,
          message: "callRendererFunction must be an object",
        }),
      );
      return;
    }
    for (const k of Object.keys(body)) {
      if (!CALL_RENDERER_FUNCTION_KEYS.has(k)) {
        errors.push(
          makeError({
            code: "schema_invalid",
            pointer: joinPointer(opPtr, k),
            message: `Unexpected property "${k}" on callRendererFunction`,
          }),
        );
      }
    }
    if (typeof body.functionCallId !== "string" || body.functionCallId.length === 0) {
      errors.push(
        makeError({
          code: "schema_invalid",
          pointer: `${opPtr}/functionCallId`,
          message: "callRendererFunction.functionCallId must be a non-empty string",
        }),
      );
    }
    if (Object.hasOwn(body, "surfaceId") && typeof body.surfaceId !== "string") {
      errors.push(
        makeError({
          code: "schema_invalid",
          pointer: `${opPtr}/surfaceId`,
          message: "callRendererFunction.surfaceId must be a string",
        }),
      );
    }
    if (!isPlainObject(body.callFunction)) {
      errors.push(
        makeError({
          code: "schema_invalid",
          pointer: `${opPtr}/callFunction`,
          message: "callRendererFunction.callFunction must be an object",
        }),
      );
      return;
    }
    if (typeof body.callFunction.catalogId !== "string" || body.callFunction.catalogId.length === 0) {
      errors.push(
        makeError({
          code: "schema_invalid",
          pointer: `${opPtr}/callFunction/catalogId`,
          message: "callRendererFunction.callFunction requires a non-empty string catalogId",
        }),
      );
      return;
    }
    validateV1FunctionCall(
      body.callFunction,
      `${opPtr}/callFunction`,
      {
        catalogs: this.#catalogs,
        allowUnknownElements: cfg.allowUnknownElements ?? false,
        callerRole: "agent",
        surfaceId: typeof body.surfaceId === "string" ? body.surfaceId : undefined,
      },
      errors,
    );
  }
}

export function validateA2uiMessages(
  messages: unknown,
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  config?: ValidationConfig,
): { readonly ok: true } | { readonly ok: false; readonly errors: A2uiMessageValidationError[] } {
  return new A2uiV1MessageValidator(catalogs, config).validateMessages(messages);
}
