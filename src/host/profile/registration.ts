import { registerV1Catalog, type RegisterCatalogResult } from "../admission/catalog-registry.ts";
import { COMMON_TYPES_ABS_PREFIX, COMMON_TYPES_PREFIX } from "../admission/common-types.ts";
import { isStrictJsonPointer, joinPointer } from "../admission/pointer.ts";
import { collectEffectiveProperties, resolveSchemaRef } from "../admission/schema-interpreter.ts";
import {
  isPlainObject,
  ownGet,
  type AdmissionError,
  type CatalogDefinition,
  type ComAimpactGenuiDeclaration,
  type ComAimpactGenuiHostBoundDeclaration,
  type JsonSchema,
  type RegisteredComponent,
  type TextFormatMap,
} from "../admission/types.ts";

export const COM_AIMPACT_GENUI_EXTENSION_KEY = "com_aimpact_genui";

const DATA_BINDING_REFS = new Set([
  `${COMMON_TYPES_PREFIX}DataBinding`,
  `${COMMON_TYPES_ABS_PREFIX}DataBinding`,
]);

const DYNAMIC_STRING_REFS = new Set([
  `${COMMON_TYPES_PREFIX}DynamicString`,
  `${COMMON_TYPES_ABS_PREFIX}DynamicString`,
]);

const NUMERIC_OR_FUNCTION_REFS = new Set([
  `${COMMON_TYPES_PREFIX}DynamicNumber`,
  `${COMMON_TYPES_ABS_PREFIX}DynamicNumber`,
  `${COMMON_TYPES_PREFIX}FunctionCall`,
  `${COMMON_TYPES_ABS_PREFIX}FunctionCall`,
  `${COMMON_TYPES_PREFIX}DynamicValue`,
  `${COMMON_TYPES_ABS_PREFIX}DynamicValue`,
  `${COMMON_TYPES_PREFIX}DynamicString`,
  `${COMMON_TYPES_ABS_PREFIX}DynamicString`,
  `${COMMON_TYPES_PREFIX}DynamicBoolean`,
  `${COMMON_TYPES_ABS_PREFIX}DynamicBoolean`,
  `${COMMON_TYPES_PREFIX}DynamicStringList`,
  `${COMMON_TYPES_ABS_PREFIX}DynamicStringList`,
]);

const HOST_BOUND_DECL_KEYS = new Set([
  "hostBound",
  "dataProp",
  "evidence",
  "citable",
  "asOf",
  "textFormat",
]);

const PLAIN_DECL_KEYS = new Set(["textFormat"]);

const DATA_MODEL_WRITER_FN_NAMES = new Set([
  "updateDataModel",
  "setDataModel",
  "writeDataModel",
]);

export function isExactDataBindingSchema(
  schema: JsonSchema,
  catalog: CatalogDefinition,
  seen = new Set<JsonSchema>(),
): boolean {
  if (seen.has(schema)) return false;
  seen.add(schema);
  if (schema.$ref !== undefined) {
    if (DATA_BINDING_REFS.has(schema.$ref)) return true;
    const target = resolveSchemaRef(schema.$ref, catalog);
    return target !== null && isExactDataBindingSchema(target, catalog, seen);
  }
  if (schema.oneOf || schema.anyOf || schema.allOf) return false;
  if (schema.type !== "object") return false;
  const props = schema.properties;
  if (!props) return false;
  const propKeys = Object.keys(props);
  return (
    propKeys.length === 1 &&
    propKeys[0] === "@path" &&
    props["@path"]?.type === "string" &&
    schema.required?.length === 1 &&
    schema.required[0] === "@path" &&
    schema.additionalProperties === false
  );
}

export function isExactVisibleWhenSchema(
  schema: JsonSchema,
  catalog: CatalogDefinition,
): boolean {
  const resolved = schema.$ref ? resolveSchemaRef(schema.$ref, catalog) : schema;
  if (!resolved || resolved.type !== "object") return false;
  if (resolved.additionalProperties !== false) return false;
  if (resolved.oneOf || resolved.anyOf || resolved.allOf) return false;
  const props = resolved.properties;
  if (!props) return false;
  const keys = Object.keys(props).sort();
  if (keys.length !== 2 || keys[0] !== "filter" || keys[1] !== "in") return false;
  const filterProp = props.filter;
  const inProp = props.in;
  if (
    !filterProp ||
    filterProp.type !== "string" ||
    filterProp.$ref ||
    filterProp.oneOf ||
    filterProp.anyOf ||
    filterProp.allOf
  ) {
    return false;
  }
  if (
    !inProp ||
    inProp.type !== "array" ||
    !inProp.items ||
    inProp.items.type !== "string" ||
    inProp.items.$ref ||
    inProp.items.oneOf ||
    inProp.items.anyOf ||
    inProp.items.allOf
  ) {
    return false;
  }
  const req = [...(resolved.required ?? [])].sort();
  return req.length === 2 && req[0] === "filter" && req[1] === "in";
}

function containsNumericOrFunctionSchema(
  schema: JsonSchema,
  catalog: CatalogDefinition,
  seen = new Set<JsonSchema>(),
): boolean {
  if (seen.has(schema)) return false;
  seen.add(schema);
  if (schema.$ref !== undefined) {
    if (NUMERIC_OR_FUNCTION_REFS.has(schema.$ref)) return true;
    const target = resolveSchemaRef(schema.$ref, catalog);
    if (target && containsNumericOrFunctionSchema(target, catalog, seen)) return true;
  }
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.includes("number") || types.includes("integer")) return true;
  if (typeof schema.const === "number") return true;
  if (schema.enum?.some((item) => typeof item === "number")) return true;
  if (schema.properties) {
    if (Object.hasOwn(schema.properties, "@call")) return true;
    for (const child of Object.values(schema.properties)) {
      if (containsNumericOrFunctionSchema(child, catalog, seen)) return true;
    }
  }
  if (schema.items && containsNumericOrFunctionSchema(schema.items, catalog, seen)) return true;
  for (const branch of [
    ...(schema.oneOf ?? []),
    ...(schema.anyOf ?? []),
    ...(schema.allOf ?? []),
  ]) {
    if (containsNumericOrFunctionSchema(branch, catalog, seen)) return true;
  }
  return false;
}

function isAllowedAuxiliaryPropForHostBound(
  propName: string,
  schema: JsonSchema,
  catalog: CatalogDefinition,
): boolean {
  if (propName === "visibleWhen") {
    return isExactVisibleWhenSchema(schema, catalog);
  }
  const resolved = schema.$ref ? resolveSchemaRef(schema.$ref, catalog) : schema;
  if (!resolved) return false;
  if (resolved.oneOf || resolved.anyOf || resolved.allOf) return false;
  if (resolved.type === "boolean") return true;
  if (resolved.type === "string") {
    if (resolved.enum) {
      return resolved.enum.every((v) => typeof v === "string");
    }
    return true;
  }
  if (
    resolved.type === "array" &&
    resolved.items &&
    !resolved.items.$ref &&
    resolved.items.type === "string"
  ) {
    return true;
  }
  return false;
}

function isStringTextPropSchema(
  propSchema: JsonSchema,
  catalog: CatalogDefinition,
): boolean {
  if (propSchema.$ref !== undefined) {
    if (DYNAMIC_STRING_REFS.has(propSchema.$ref)) return true;
    if (
      propSchema.$ref === `${COMMON_TYPES_PREFIX}Child` ||
      propSchema.$ref === `${COMMON_TYPES_ABS_PREFIX}Child` ||
      propSchema.$ref === `${COMMON_TYPES_PREFIX}ComponentId` ||
      propSchema.$ref === `${COMMON_TYPES_ABS_PREFIX}ComponentId`
    ) {
      return false;
    }
    const target = resolveSchemaRef(propSchema.$ref, catalog);
    return target ? isStringTextPropSchema(target, catalog) : false;
  }
  return propSchema.type === "string" && propSchema.enum === undefined && propSchema.const === undefined;
}

// The shape predicates read a `$ref` node's target and skip its siblings, so an authored `allOf`
// beside a `$ref`, or on any target the chain follows, is found here before shape matching.
function refChainHasAllOf(schema: JsonSchema, catalog: CatalogDefinition): boolean {
  const seen = new Set<JsonSchema>();
  let current: JsonSchema | null = schema;
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    if (current.allOf !== undefined) return true;
    current = typeof current.$ref === "string" ? resolveSchemaRef(current.$ref, catalog) : null;
  }
  return false;
}

// Keywords that set a schema's JSON type or value set. A fragment without any of them only
// narrows values that another fragment types.
const TYPING_KEYWORDS = ["$ref", "type", "enum", "const", "allOf", "anyOf", "oneOf", "not", "if", "then", "else"] as const;

// A property split across fragments is their conjunction: it has a profile shape when one
// fragment has it and every other fragment either has it too or declares no typing keyword.
function conjunctionHas(fragments: readonly JsonSchema[], has: (fragment: JsonSchema) => boolean): boolean {
  return fragments.some(has) &&
    fragments.every((fragment) => has(fragment) || TYPING_KEYWORDS.every((k) => fragment[k] === undefined));
}

function parseTextFormatMap(
  raw: unknown,
  pointer: string,
): { readonly ok: true; readonly map: TextFormatMap } | { readonly ok: false; readonly error: AdmissionError } {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: {
        code: "registration_declaration",
        pointer,
        message: "com_aimpact_genui.textFormat must be a non-empty object mapping text prop names to 'markdown-subset'",
      },
    };
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    return {
      ok: false,
      error: {
        code: "registration_declaration",
        pointer,
        message: "com_aimpact_genui.textFormat must declare at least one prop",
      },
    };
  }
  const result: Record<string, "markdown-subset"> = Object.create(null);
  for (const [propName, fmt] of entries) {
    if (propName.length === 0) {
      return {
        ok: false,
        error: {
          code: "registration_declaration",
          pointer: joinPointer(pointer, propName),
          message: "com_aimpact_genui.textFormat key must be a non-empty prop name",
        },
      };
    }
    if (fmt !== "markdown-subset") {
      return {
        ok: false,
        error: {
          code: "registration_declaration",
          pointer: joinPointer(pointer, propName),
          message: `com_aimpact_genui.textFormat.${propName} must be "markdown-subset" (plain is the default and has no second spelling)`,
        },
      };
    }
    result[propName] = "markdown-subset";
  }
  return { ok: true, map: result };
}

/**
 * Validates `ComponentDefinition.metadata.extensions.com_aimpact_genui` against the closed
 * `schemas/com_aimpact_genui.json` oneOf contract (Host-bound OR textFormat-only).
 */
export function validateComAimpactGenuiDeclaration(
  raw: unknown,
  pointer: string,
):
  | { readonly ok: true; readonly declaration: ComAimpactGenuiDeclaration }
  | { readonly ok: false; readonly error: AdmissionError } {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: {
        code: "registration_declaration",
        pointer,
        message: "com_aimpact_genui declaration must be an object",
      },
    };
  }

  // Branch 1: Host-bound declaration (`hostBound` present).
  if (Object.hasOwn(raw, "hostBound")) {
    for (const key of Object.keys(raw)) {
      if (!HOST_BOUND_DECL_KEYS.has(key)) {
        return {
          ok: false,
          error: {
            code: "registration_declaration",
            pointer: joinPointer(pointer, key),
            message: `Unexpected key "${key}" in com_aimpact_genui declaration`,
          },
        };
      }
    }
    if (raw.hostBound !== true) {
      return {
        ok: false,
        error: {
          code: "registration_declaration",
          pointer: joinPointer(pointer, "hostBound"),
          message: "com_aimpact_genui.hostBound must be true",
        },
      };
    }
    if (typeof raw.dataProp !== "string" || raw.dataProp.length === 0) {
      return {
        ok: false,
        error: {
          code: "registration_declaration",
          pointer: joinPointer(pointer, "dataProp"),
          message: "com_aimpact_genui.dataProp must be a non-empty string",
        },
      };
    }
    if (!Array.isArray(raw.evidence)) {
      return {
        ok: false,
        error: {
          code: "registration_declaration",
          pointer: joinPointer(pointer, "evidence"),
          message: "com_aimpact_genui.evidence must be an array of JSON Pointers",
        },
      };
    }
    for (let i = 0; i < raw.evidence.length; i += 1) {
      const p = raw.evidence[i];
      if (typeof p !== "string" || !isStrictJsonPointer(p)) {
        return {
          ok: false,
          error: {
            code: "registration_declaration",
            pointer: joinPointer(joinPointer(pointer, "evidence"), i),
            message: `com_aimpact_genui.evidence[${i}] must be a non-empty RFC 6901 JSON Pointer`,
          },
        };
      }
    }
    if (typeof raw.citable !== "boolean") {
      return {
        ok: false,
        error: {
          code: "registration_declaration",
          pointer: joinPointer(pointer, "citable"),
          message: "com_aimpact_genui.citable must be a boolean",
        },
      };
    }
    if (raw.asOf !== undefined && (typeof raw.asOf !== "string" || !isStrictJsonPointer(raw.asOf))) {
      return {
        ok: false,
        error: {
          code: "registration_declaration",
          pointer: joinPointer(pointer, "asOf"),
          message: "com_aimpact_genui.asOf must be a non-empty RFC 6901 JSON Pointer",
        },
      };
    }

    let textFormat: TextFormatMap | undefined;
    if (raw.textFormat !== undefined) {
      const parsedFmt = parseTextFormatMap(raw.textFormat, joinPointer(pointer, "textFormat"));
      if (!parsedFmt.ok) return parsedFmt;
      textFormat = parsedFmt.map;
    }

    const declaration: ComAimpactGenuiHostBoundDeclaration = {
      hostBound: true,
      dataProp: raw.dataProp,
      evidence: [...(raw.evidence as string[])],
      citable: raw.citable,
      ...(raw.asOf !== undefined ? { asOf: raw.asOf as string } : {}),
      ...(textFormat !== undefined ? { textFormat } : {}),
    };
    return { ok: true, declaration };
  }

  // Branch 2: Non-Host-bound textFormat-only declaration (`{ textFormat }`).
  for (const key of Object.keys(raw)) {
    if (!PLAIN_DECL_KEYS.has(key)) {
      return {
        ok: false,
        error: {
          code: "registration_declaration",
          pointer: joinPointer(pointer, key),
          message: `Unexpected key "${key}" in com_aimpact_genui declaration`,
        },
      };
    }
  }
  if (!Object.hasOwn(raw, "textFormat")) {
    return {
      ok: false,
      error: {
        code: "registration_declaration",
        pointer,
        message: 'com_aimpact_genui declaration must specify either hostBound: true or "textFormat"',
      },
    };
  }
  const parsedFmt = parseTextFormatMap(raw.textFormat, joinPointer(pointer, "textFormat"));
  if (!parsedFmt.ok) return parsedFmt;
  return { ok: true, declaration: { textFormat: parsedFmt.map } };
}

const HOST_BOUND_FORBIDDEN_SCHEMA_KEYWORDS = [
  "patternProperties",
  "if",
  "then",
  "else",
  "dependentSchemas",
  "unevaluatedProperties",
  "oneOf",
  "anyOf",
] as const;

function validateHostBoundClosedSchema(
  schema: JsonSchema,
  catalog: CatalogDefinition,
  pointer: string,
  errors: AdmissionError[],
  isRoot: boolean,
  seen = new Set<JsonSchema>(),
): void {
  if (seen.has(schema)) return;
  seen.add(schema);

  const raw = schema as unknown as Record<string, unknown>;
  for (const kw of HOST_BOUND_FORBIDDEN_SCHEMA_KEYWORDS) {
    if (Object.hasOwn(raw, kw) && raw[kw] !== undefined) {
      errors.push({
        code: "registration_prop_type",
        pointer: joinPointer(pointer, kw),
        message: `Host-bound component schema must not use "${kw}"`,
      });
    }
  }

  if (isRoot) {
    if (schema.additionalProperties !== false) {
      errors.push({
        code: "registration_prop_type",
        pointer: joinPointer(pointer, "additionalProperties"),
        message: 'Host-bound component schema must be closed with "additionalProperties": false',
      });
    }
  } else if (
    Object.hasOwn(raw, "additionalProperties") &&
    raw.additionalProperties !== undefined &&
    raw.additionalProperties !== false
  ) {
    errors.push({
      code: "registration_prop_type",
      pointer: joinPointer(pointer, "additionalProperties"),
      message: 'Host-bound component subschema must not allow non-false "additionalProperties"',
    });
  }

  if (schema.$ref !== undefined && !DATA_BINDING_REFS.has(schema.$ref)) {
    const target = resolveSchemaRef(schema.$ref, catalog);
    if (target) {
      validateHostBoundClosedSchema(target, catalog, pointer, errors, false, seen);
    }
  }
  if (schema.properties) {
    for (const [k, child] of Object.entries(schema.properties)) {
      const childPtr = joinPointer(joinPointer(pointer, "properties"), k);
      if (!isPlainObject(child)) {
        errors.push({
          code: "registration_prop_type",
          pointer: childPtr,
          message: `Host-bound component property "${k}" schema must be an object schema (boolean schemas are forbidden)`,
        });
        continue;
      }
      validateHostBoundClosedSchema(child, catalog, childPtr, errors, false, seen);
    }
  }
  for (const singleSlot of ["items", "not", "contains", "propertyNames"] as const) {
    if (!Object.hasOwn(raw, singleSlot) || raw[singleSlot] === undefined) continue;
    const slotVal = raw[singleSlot];
    const slotPtr = joinPointer(pointer, singleSlot);
    if (!isPlainObject(slotVal)) {
      errors.push({
        code: "registration_prop_type",
        pointer: slotPtr,
        message: `Host-bound component "${singleSlot}" schema must be an object schema (boolean schemas are forbidden)`,
      });
      continue;
    }
    validateHostBoundClosedSchema(slotVal as unknown as JsonSchema, catalog, slotPtr, errors, false, seen);
  }
  if (Array.isArray(schema.allOf)) {
    for (let i = 0; i < schema.allOf.length; i += 1) {
      const b = schema.allOf[i];
      const branchPtr = joinPointer(joinPointer(pointer, "allOf"), i);
      if (!isPlainObject(b)) {
        errors.push({
          code: "registration_prop_type",
          pointer: branchPtr,
          message: 'Host-bound component "allOf" branch must be an object schema (boolean schemas are forbidden)',
        });
        continue;
      }
      validateHostBoundClosedSchema(b, catalog, branchPtr, errors, false, seen);
    }
  }
}

function validateComponentProfileRegistration(
  comp: RegisteredComponent,
  catalog: CatalogDefinition,
  errors: AdmissionError[],
): RegisteredComponent {
  const compPtr = joinPointer("/components", comp.name);
  const rawExt = comp.schema.metadata?.extensions?.[COM_AIMPACT_GENUI_EXTENSION_KEY];
  if (rawExt === undefined) return comp;

  const declPtr = `${compPtr}/metadata/extensions/${COM_AIMPACT_GENUI_EXTENSION_KEY}`;
  const parsed = validateComAimpactGenuiDeclaration(rawExt, declPtr);
  if (!parsed.ok) {
    errors.push(parsed.error);
    return comp;
  }

  const decl = parsed.declaration;
  const { properties: props, required } = collectEffectiveProperties(comp.schema, catalog);

  // Validate every `textFormat` key names an actual string text prop on this component.
  if (decl.textFormat) {
    for (const propName of Object.keys(decl.textFormat)) {
      const fragments = ownGet(props, propName);
      const isDataProp = decl.hostBound === true && propName === decl.dataProp;
      const isChildProp =
        comp.childRefs.singleRefs.has(propName) || comp.childRefs.listRefs.has(propName);
      if (
        !fragments ||
        isDataProp ||
        isChildProp ||
        propName === "id" ||
        propName === "component" ||
        !conjunctionHas(fragments, (fragment) => isStringTextPropSchema(fragment, catalog))
      ) {
        errors.push({
          code: "registration_declaration",
          pointer: joinPointer(joinPointer(declPtr, "textFormat"), propName),
          message: `textFormat key "${propName}" on component "${comp.name}" must reference a string text prop of that component`,
        });
      }
    }
  }

  // D3.1 checks on Host-bound component schemas.
  if (decl.hostBound === true) {
    validateHostBoundClosedSchema(comp.schema, catalog, compPtr, errors, true);

    const dataPropFragments = ownGet(props, decl.dataProp);
    if (
      !dataPropFragments ||
      dataPropFragments.some((fragment) =>
        refChainHasAllOf(fragment, catalog) || containsNumericOrFunctionSchema(fragment, catalog)) ||
      !conjunctionHas(dataPropFragments, (fragment) => isExactDataBindingSchema(fragment, catalog))
    ) {
      errors.push({
        code: "registration_data_prop",
        pointer: joinPointer(joinPointer(compPtr, "properties"), decl.dataProp),
        message: `Host-bound component "${comp.name}" dataProp "${decl.dataProp}" must be typed strictly as DataBinding`,
      });
    }
    if (!required.has(decl.dataProp)) {
      errors.push({
        code: "registration_data_prop",
        pointer: joinPointer(compPtr, "required"),
        message: `Host-bound component "${comp.name}" must require dataProp "${decl.dataProp}"`,
      });
    }

    for (const [propName, fragments] of Object.entries(props)) {
      if (propName === "component" || propName === "id" || propName === decl.dataProp) continue;
      const propPtr = joinPointer(joinPointer(compPtr, "properties"), propName);

      if (fragments.some((fragment) => isExactDataBindingSchema(fragment, catalog))) {
        errors.push({
          code: "registration_data_prop",
          pointer: propPtr,
          message: `Host-bound component "${comp.name}" may declare only one DataBinding prop ("${decl.dataProp}")`,
        });
        continue;
      }
      if (fragments.some((fragment) => containsNumericOrFunctionSchema(fragment, catalog))) {
        errors.push({
          code: "registration_numeric_prop",
          pointer: propPtr,
          message: `Host-bound component "${comp.name}" prop "${propName}" must not allow numbers, DynamicNumber, or function calls`,
        });
        continue;
      }
      if (
        fragments.some((fragment) => refChainHasAllOf(fragment, catalog)) ||
        !conjunctionHas(fragments, (fragment) => isAllowedAuxiliaryPropForHostBound(propName, fragment, catalog))
      ) {
        errors.push({
          code: "registration_prop_type",
          pointer: propPtr,
          message: `Host-bound component "${comp.name}" prop "${propName}" is not an allowed enum, boolean, identifier array, plain string, or visibleWhen`,
        });
      }
    }
  }

  return {
    ...comp,
    ...(decl.hostBound === true ? { hostBound: decl } : {}),
    textFormat: decl.textFormat ?? (Object.create(null) as Record<string, "markdown-subset">),
  };
}

export interface RegisterCatalogOptions {
  readonly profileEnabled?: boolean;
}

/**
 * Registers an A2UI v1.0 catalog for the Host entry:
 * 1. Validates A2UI v1.0 catalog structure and supported JSON Schema subset (`registerV1Catalog`).
 * 2. Validates `com_aimpact_genui` declarations (closed `schemas/com_aimpact_genui.json`), D3.1
 *    Host-bound component prop constraints, and `textFormat` prop targets.
 * 3. When `profileEnabled` is true (default), rejects catalog functions that write literals into
 *    the data model (ADR-068 D3.4, e.g. MCP `updateDataModel`).
 */
export function registerCatalog(
  rawCatalog: unknown,
  options: RegisterCatalogOptions = {},
): RegisterCatalogResult {
  const profileEnabled = options.profileEnabled ?? true;
  const base = registerV1Catalog(rawCatalog);
  if (!base.ok) return base;

  const catalog = base.catalog;
  const errors: AdmissionError[] = [];

  // D3.4: reject data-model writer functions when profile is enabled.
  if (profileEnabled) {
    for (const [fnName, fn] of catalog.functions.entries()) {
      const ext = fn.schema.metadata?.extensions?.[COM_AIMPACT_GENUI_EXTENSION_KEY];
      const writesFlag = isPlainObject(ext) && ext.writesDataModel === true;
      if (DATA_MODEL_WRITER_FN_NAMES.has(fnName) || writesFlag) {
        errors.push({
          code: "data_model_write",
          pointer: joinPointer("/functions", fnName),
          message: `Catalog function "${fnName}" writes to the data model and is forbidden under the host-binding profile`,
        });
      }
    }
  }

  const enrichedComponents = new Map<string, RegisteredComponent>();
  for (const [compName, comp] of catalog.components.entries()) {
    enrichedComponents.set(
      compName,
      validateComponentProfileRegistration(comp, catalog.definition, errors),
    );
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    catalog: {
      ...catalog,
      components: enrichedComponents,
    },
  };
}
