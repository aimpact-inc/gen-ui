import {
  BUILTIN_COMMON_DEFS,
  COMMON_TYPES_ABS_PREFIX,
  COMMON_TYPES_PREFIX,
  resolveCommonTypeRef,
  type CommonTypeName,
} from "./common-types.ts";
import { joinPointer, localDefName } from "./pointer.ts";
import {
  describeUntrustedValue,
  isPlainObject,
  ownGet,
  type AdmissionError,
  type CatalogDefinition,
  type JsonSchema,
} from "./types.ts";

/**
 * Appends `items` one by one: `target.push(...items)` passes every item as a call argument, which
 * throws a RangeError once a wide input (for example a 140000-item array) yields that many
 * diagnostics.
 */
function appendAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item);
}

const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  // Validation keywords
  "type",
  "const",
  "enum",
  "properties",
  "patternProperties",
  "propertyNames",
  "required",
  "additionalProperties",
  "unevaluatedProperties",
  "minProperties",
  "maxProperties",
  "items",
  "contains",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "oneOf",
  "anyOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "$ref",
  // Annotations & A2UI catalog metadata keywords
  "$schema",
  "$id",
  "$defs",
  "$comment",
  "title",
  "description",
  "default",
  "examples",
  "discriminator",
  "metadata",
  "allowedParents",
  "allowedChildren",
  "allowedCallers",
  "requiresUserActivation",
  "returnType",
]);

const VALID_JSON_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "null",
  "array",
  "object",
]);

export const SUPPORTED_FORMATS: ReadonlySet<string> = new Set([
  "date",
  "time",
  "date-time",
  "uri",
  "email",
]);

const NON_NEGATIVE_INT_KEYWORDS = [
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
] as const;

const FINITE_NUMBER_KEYWORDS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
] as const;

const REGEX_CACHE = new Map<string, RegExp>();

function compileUnicodeRegex(pattern: string): RegExp | null {
  const cached = REGEX_CACHE.get(pattern);
  if (cached) return cached;
  try {
    const compiled = new RegExp(pattern, "u");
    REGEX_CACHE.set(pattern, compiled);
    return compiled;
  } catch {
    return null;
  }
}

export function resolveSchemaRef(
  ref: string,
  catalog?: CatalogDefinition,
  rootSchema?: JsonSchema,
): JsonSchema | null {
  const common = resolveCommonTypeRef(ref);
  if (common) return common;
  const defName = localDefName(ref);
  if (defName !== null) {
    const hit =
      ownGet(catalog?.$defs, defName) ??
      ownGet(rootSchema?.$defs, defName) ??
      ownGet(BUILTIN_COMMON_DEFS, defName);
    return isPlainObject(hit) ? (hit as JsonSchema) : null;
  }
  if (ref.startsWith("#/components/")) {
    const compName = ref.slice("#/components/".length);
    const hit = ownGet(catalog?.components, compName);
    return isPlainObject(hit) ? (hit as JsonSchema) : null;
  }
  if (ref.startsWith("#/functions/")) {
    const fnName = ref.slice("#/functions/".length);
    const hit = ownGet(catalog?.functions, fnName);
    return isPlainObject(hit) ? (hit as JsonSchema) : null;
  }
  if (ref === "catalog.json#/$defs/anyComponent") {
    const hit = ownGet(catalog?.$defs, "anyComponent");
    return isPlainObject(hit) ? (hit as JsonSchema) : null;
  }
  if (ref === "catalog.json#/$defs/anyFunction") {
    const hit = ownGet(catalog?.$defs, "anyFunction");
    return isPlainObject(hit) ? (hit as JsonSchema) : null;
  }
  return null;
}

/**
 * Checks at catalog registration time that a JSON Schema node uses ONLY the supported
 * zero-codegen interpreter subset and resolvable local/common `$ref`s (ADR-068 O2 (c)).
 */
export function validateSupportedSchemaSubset(
  rawSchema: unknown,
  catalog: CatalogDefinition,
  pointer: string,
  errors: AdmissionError[],
  depth = 0,
  rootSchema?: JsonSchema,
): void {
  if (depth > 64) {
    errors.push({
      code: "schema_invalid",
      pointer,
      message: "Catalog schema nesting exceeds supported depth limit",
    });
    return;
  }
  if (typeof rawSchema === "boolean") {
    return;
  }
  if (!isPlainObject(rawSchema)) {
    errors.push({
      code: "schema_invalid",
      pointer,
      message: "Schema node must be an object or boolean",
    });
    return;
  }
  const effectiveRoot = rootSchema ?? (rawSchema as unknown as JsonSchema);

  for (const key of Object.keys(rawSchema)) {
    if (!SUPPORTED_SCHEMA_KEYWORDS.has(key)) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, key),
        message: `Unsupported JSON Schema keyword "${key}" in gen-ui supported subset`,
      });
    }
  }

  if (rawSchema.$ref !== undefined) {
    if (
      typeof rawSchema.$ref !== "string" ||
      resolveSchemaRef(rawSchema.$ref, catalog, effectiveRoot) === null
    ) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, "$ref"),
        message: `Unsupported or unresolved $ref ${describeUntrustedValue(rawSchema.$ref)}`,
      });
    }
  }

  if (rawSchema.type !== undefined) {
    const types = Array.isArray(rawSchema.type) ? rawSchema.type : [rawSchema.type];
    if (types.length === 0 || types.some((t) => typeof t !== "string" || !VALID_JSON_TYPES.has(t))) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, "type"),
        message: `Invalid JSON Schema type ${describeUntrustedValue(rawSchema.type)}`,
      });
    }
  }

  if (rawSchema.pattern !== undefined) {
    if (typeof rawSchema.pattern !== "string" || compileUnicodeRegex(rawSchema.pattern) === null) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, "pattern"),
        message: `Invalid regular expression pattern ${describeUntrustedValue(rawSchema.pattern)}`,
      });
    }
  }

  if (rawSchema.format !== undefined) {
    if (typeof rawSchema.format !== "string" || !SUPPORTED_FORMATS.has(rawSchema.format)) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, "format"),
        message: `Unsupported JSON Schema format ${describeUntrustedValue(rawSchema.format)} in gen-ui supported subset`,
      });
    }
  }

  if (rawSchema.enum !== undefined) {
    if (!Array.isArray(rawSchema.enum) || rawSchema.enum.length === 0) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, "enum"),
        message: "enum must be a non-empty array",
      });
    }
  }

  if (rawSchema.required !== undefined) {
    if (!Array.isArray(rawSchema.required) || rawSchema.required.some((k) => typeof k !== "string")) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, "required"),
        message: "required must be an array of strings",
      });
    }
  }

  if (rawSchema.uniqueItems !== undefined && typeof rawSchema.uniqueItems !== "boolean") {
    errors.push({
      code: "schema_invalid",
      pointer: joinPointer(pointer, "uniqueItems"),
      message: "uniqueItems must be a boolean",
    });
  }

  for (const intKey of NON_NEGATIVE_INT_KEYWORDS) {
    const val = rawSchema[intKey];
    if (val !== undefined && (typeof val !== "number" || !Number.isInteger(val) || val < 0)) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, intKey),
        message: `${intKey} must be a non-negative integer`,
      });
    }
  }

  for (const numKey of FINITE_NUMBER_KEYWORDS) {
    const val = rawSchema[numKey];
    if (val !== undefined && (typeof val !== "number" || !Number.isFinite(val))) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, numKey),
        message: `${numKey} must be a finite number`,
      });
    }
  }

  if (rawSchema.multipleOf !== undefined) {
    if (
      typeof rawSchema.multipleOf !== "number" ||
      !Number.isSafeInteger(rawSchema.multipleOf) ||
      rawSchema.multipleOf <= 0
    ) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, "multipleOf"),
        message: "multipleOf must be a positive safe integer in gen-ui supported subset",
      });
    }
  }

  if (rawSchema.properties !== undefined) {
    if (!isPlainObject(rawSchema.properties)) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, "properties"),
        message: "properties must be an object",
      });
    } else {
      for (const [k, child] of Object.entries(rawSchema.properties)) {
        validateSupportedSchemaSubset(
          child,
          catalog,
          joinPointer(joinPointer(pointer, "properties"), k),
          errors,
          depth + 1,
          effectiveRoot,
        );
      }
    }
  }

  if (rawSchema.patternProperties !== undefined) {
    if (!isPlainObject(rawSchema.patternProperties)) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, "patternProperties"),
        message: "patternProperties must be an object",
      });
    } else {
      for (const [pat, child] of Object.entries(rawSchema.patternProperties)) {
        const patPtr = joinPointer(joinPointer(pointer, "patternProperties"), pat);
        if (compileUnicodeRegex(pat) === null) {
          errors.push({
            code: "schema_invalid",
            pointer: patPtr,
            message: `Invalid patternProperties regex "${pat}"`,
          });
        } else {
          validateSupportedSchemaSubset(child, catalog, patPtr, errors, depth + 1, effectiveRoot);
        }
      }
    }
  }

  if (rawSchema.additionalProperties !== undefined && typeof rawSchema.additionalProperties !== "boolean") {
    validateSupportedSchemaSubset(
      rawSchema.additionalProperties,
      catalog,
      joinPointer(pointer, "additionalProperties"),
      errors,
      depth + 1,
      effectiveRoot,
    );
  }

  if (rawSchema.unevaluatedProperties !== undefined && typeof rawSchema.unevaluatedProperties !== "boolean") {
    validateSupportedSchemaSubset(
      rawSchema.unevaluatedProperties,
      catalog,
      joinPointer(pointer, "unevaluatedProperties"),
      errors,
      depth + 1,
      effectiveRoot,
    );
  }

  for (const singleKey of ["items", "contains", "not", "if", "then", "else", "propertyNames"] as const) {
    if (rawSchema[singleKey] !== undefined) {
      validateSupportedSchemaSubset(
        rawSchema[singleKey],
        catalog,
        joinPointer(pointer, singleKey),
        errors,
        depth + 1,
        effectiveRoot,
      );
    }
  }

  for (const listKey of ["oneOf", "anyOf", "allOf"] as const) {
    const branches = rawSchema[listKey];
    if (branches !== undefined) {
      if (!Array.isArray(branches) || branches.length === 0) {
        errors.push({
          code: "schema_invalid",
          pointer: joinPointer(pointer, listKey),
          message: `${listKey} must be a non-empty array`,
        });
      } else {
        for (let i = 0; i < branches.length; i += 1) {
          validateSupportedSchemaSubset(
            branches[i],
            catalog,
            joinPointer(joinPointer(pointer, listKey), i),
            errors,
            depth + 1,
            effectiveRoot,
          );
        }
      }
    }
  }

  if (rawSchema.$defs !== undefined) {
    if (!isPlainObject(rawSchema.$defs)) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, "$defs"),
        message: "$defs must be an object",
      });
    } else {
      for (const [k, def] of Object.entries(rawSchema.$defs)) {
        validateSupportedSchemaSubset(
          def,
          catalog,
          joinPointer(joinPointer(pointer, "$defs"), k),
          errors,
          depth + 1,
          effectiveRoot,
        );
      }
    }
  }
}

export function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, idx) => jsonDeepEqual(v, b[idx]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && jsonDeepEqual(a[k], b[k]));
  }
  return false;
}

function matchesSingleType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return false;
  }
}

function isValidIsoDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1]!;
}

function isValidIsoTime(value: string): boolean {
  const m = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!m) return false;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  const second = Number(m[3]);
  if (hour > 23 || minute > 59 || second > 60) return false;
  if (m[5] !== undefined && m[6] !== undefined) {
    if (Number(m[5]) > 23 || Number(m[6]) > 59) return false;
  }
  return true;
}

const RFC3986_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const RFC3986_USERINFO_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:]|%[0-9A-Fa-f]{2})*$/;
const RFC3986_REG_NAME_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=]|%[0-9A-Fa-f]{2})*$/;
const RFC3986_PATH_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})*$/;
const RFC3986_QUERY_FRAG_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*$/;
const RFC3986_IPV4_OCTET_RE = /^(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/;
const RFC3986_IPV6_H16_RE = /^[0-9A-Fa-f]{1,4}$/;
const RFC3986_IPVFUTURE_RE = /^[vV][0-9A-Fa-f]+\.[A-Za-z0-9\-._~!$&'()*+,;=:]+$/;

function isValidIPv4(addr: string): boolean {
  const octets = addr.split(".");
  return octets.length === 4 && octets.every((o) => RFC3986_IPV4_OCTET_RE.test(o));
}

function isValidIPv6(addr: string): boolean {
  const dblIdx = addr.indexOf("::");
  if (dblIdx >= 0) {
    if (addr.indexOf("::", dblIdx + 2) >= 0) return false;
    const leftStr = addr.slice(0, dblIdx);
    const rightStr = addr.slice(dblIdx + 2);
    const leftParts = leftStr === "" ? [] : leftStr.split(":");
    const rightParts = rightStr === "" ? [] : rightStr.split(":");
    let ipv4Groups = 0;
    if (rightParts.length > 0 && rightParts[rightParts.length - 1]!.includes(".")) {
      const last = rightParts.pop()!;
      if (!isValidIPv4(last)) return false;
      ipv4Groups = 2;
    }
    if (!leftParts.every((p) => RFC3986_IPV6_H16_RE.test(p))) return false;
    if (!rightParts.every((p) => RFC3986_IPV6_H16_RE.test(p))) return false;
    return leftParts.length + rightParts.length + ipv4Groups <= 7;
  }
  const parts = addr.split(":");
  let ipv4Groups = 0;
  if (parts.length > 0 && parts[parts.length - 1]!.includes(".")) {
    const last = parts.pop()!;
    if (!isValidIPv4(last)) return false;
    ipv4Groups = 2;
  }
  if (!parts.every((p) => RFC3986_IPV6_H16_RE.test(p))) return false;
  return parts.length + ipv4Groups === 8;
}

function isValidRfc3986Uri(value: string): boolean {
  const colonIdx = value.indexOf(":");
  if (colonIdx <= 0) return false;
  const scheme = value.slice(0, colonIdx);
  if (!RFC3986_SCHEME_RE.test(scheme)) return false;

  const rest = value.slice(colonIdx + 1);
  const hashIdx = rest.indexOf("#");
  let beforeHash = rest;
  if (hashIdx >= 0) {
    const fragment = rest.slice(hashIdx + 1);
    if (!RFC3986_QUERY_FRAG_RE.test(fragment)) return false;
    beforeHash = rest.slice(0, hashIdx);
  }

  const qIdx = beforeHash.indexOf("?");
  let hierPart = beforeHash;
  if (qIdx >= 0) {
    const query = beforeHash.slice(qIdx + 1);
    if (!RFC3986_QUERY_FRAG_RE.test(query)) return false;
    hierPart = beforeHash.slice(0, qIdx);
  }

  if (hierPart.startsWith("//")) {
    const afterSlashes = hierPart.slice(2);
    const slashIdx = afterSlashes.indexOf("/");
    const authority = slashIdx >= 0 ? afterSlashes.slice(0, slashIdx) : afterSlashes;
    const path = slashIdx >= 0 ? afterSlashes.slice(slashIdx) : "";
    if (!RFC3986_PATH_RE.test(path)) return false;

    const atIdx = authority.indexOf("@");
    let hostPort = authority;
    if (atIdx >= 0) {
      const userinfo = authority.slice(0, atIdx);
      if (!RFC3986_USERINFO_RE.test(userinfo)) return false;
      hostPort = authority.slice(atIdx + 1);
    }

    if (hostPort.startsWith("[")) {
      const closeIdx = hostPort.indexOf("]");
      if (closeIdx < 0) return false;
      const literal = hostPort.slice(1, closeIdx);
      const afterBracket = hostPort.slice(closeIdx + 1);
      if (afterBracket.length > 0 && !/^:[0-9]*$/.test(afterBracket)) return false;
      return RFC3986_IPVFUTURE_RE.test(literal) || isValidIPv6(literal);
    }

    const portColon = hostPort.indexOf(":");
    let host = hostPort;
    if (portColon >= 0) {
      const port = hostPort.slice(portColon + 1);
      if (!/^[0-9]*$/.test(port)) return false;
      host = hostPort.slice(0, portColon);
    }
    return RFC3986_REG_NAME_RE.test(host);
  }

  return RFC3986_PATH_RE.test(hierPart);
}

function isValidFormat(value: string, format: string): boolean {
  switch (format) {
    case "date":
      return isValidIsoDate(value);
    case "time":
      return isValidIsoTime(value);
    case "date-time": {
      const idx = value.search(/[Tt ]/);
      if (idx < 0) return false;
      return isValidIsoDate(value.slice(0, idx)) && isValidIsoTime(value.slice(idx + 1));
    }
    case "uri":
      return isValidRfc3986Uri(value);
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    default:
      return false;
  }
}

const TEXT_DYNAMIC_STRING_REFS = new Set([
  `${COMMON_TYPES_PREFIX}DynamicString`,
  `${COMMON_TYPES_ABS_PREFIX}DynamicString`,
]);

const TEXT_ACTION_REFS = new Set([
  `${COMMON_TYPES_PREFIX}Action`,
  `${COMMON_TYPES_ABS_PREFIX}Action`,
]);

const TEXT_NON_TEXT_COMMON_REFS = new Set([
  `${COMMON_TYPES_PREFIX}Child`,
  `${COMMON_TYPES_ABS_PREFIX}Child`,
  `${COMMON_TYPES_PREFIX}ComponentId`,
  `${COMMON_TYPES_ABS_PREFIX}ComponentId`,
  `${COMMON_TYPES_PREFIX}ChildList`,
  `${COMMON_TYPES_ABS_PREFIX}ChildList`,
  `${COMMON_TYPES_PREFIX}DataBinding`,
  `${COMMON_TYPES_ABS_PREFIX}DataBinding`,
  `${COMMON_TYPES_PREFIX}FunctionCall`,
  `${COMMON_TYPES_ABS_PREFIX}FunctionCall`,
  `${COMMON_TYPES_PREFIX}CheckRule`,
  `${COMMON_TYPES_ABS_PREFIX}CheckRule`,
  `${COMMON_TYPES_PREFIX}Checkable`,
  `${COMMON_TYPES_ABS_PREFIX}Checkable`,
  `${COMMON_TYPES_PREFIX}IndexSystemFunction`,
  `${COMMON_TYPES_ABS_PREFIX}IndexSystemFunction`,
  `${COMMON_TYPES_PREFIX}CallId`,
  `${COMMON_TYPES_ABS_PREFIX}CallId`,
]);

export interface SchemaEvalStringMatch {
  readonly pointer: string;
  readonly value: unknown;
  readonly kind: "string" | "non_string_text";
}

function collectLiteralStrings(
  value: unknown,
  pointer: string,
  out: SchemaEvalStringMatch[],
  depth = 0,
): void {
  if (depth > 64) return;
  if (typeof value === "string") {
    out.push({ pointer, value, kind: "string" });
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectLiteralStrings(value[i], joinPointer(pointer, i), out, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      collectLiteralStrings(v, joinPointer(pointer, k), out, depth + 1);
    }
  }
}

interface EvalResult {
  readonly errors: AdmissionError[];
  readonly evaluatedProps: Set<string>;
  readonly matches?: SchemaEvalStringMatch[];
}

function evalSchema(
  value: unknown,
  schema: JsonSchema | boolean,
  catalog: CatalogDefinition | undefined,
  pointer: string,
  extraAllowedObjectKeys?: ReadonlySet<string>,
  depth = 0,
  rootSchema?: JsonSchema,
  collectText = false,
  inDynamicString = false,
  inNonTextRef = false,
): EvalResult {
  const evaluatedProps = new Set<string>();
  const matches: SchemaEvalStringMatch[] | undefined = collectText ? [] : undefined;
  if (depth > 80) {
    return {
      errors: [{ code: "schema_invalid", pointer, message: "Schema evaluation depth exceeded" }],
      evaluatedProps,
      matches,
    };
  }
  if (typeof schema === "boolean") {
    if (schema && matches && !inNonTextRef) {
      collectLiteralStrings(value, pointer, matches);
    }
    return {
      errors: schema ? [] : [{ code: "schema_invalid", pointer, message: "Value rejected by false schema" }],
      evaluatedProps,
      matches,
    };
  }
  const effectiveRoot = rootSchema ?? schema;

  const errors: AdmissionError[] = [];

  if (schema.$ref !== undefined) {
    const resolved = resolveSchemaRef(schema.$ref, catalog, effectiveRoot);
    if (!resolved) {
      return {
        errors: [{ code: "schema_invalid", pointer, message: `Unresolved $ref "${schema.$ref}"` }],
        evaluatedProps,
        matches,
      };
    }
    let nextInDyn = inDynamicString;
    let nextInNonText = inNonTextRef;
    let isDynRef = false;
    let isNonTextRef = false;
    if (collectText) {
      if (TEXT_DYNAMIC_STRING_REFS.has(schema.$ref)) {
        isDynRef = true;
        nextInDyn = true;
        nextInNonText = false;
      } else if (TEXT_ACTION_REFS.has(schema.$ref)) {
        nextInDyn = false;
        nextInNonText = true;
      } else if (TEXT_NON_TEXT_COMMON_REFS.has(schema.$ref)) {
        isNonTextRef = true;
        nextInDyn = false;
        nextInNonText = true;
      }
    }
    const sub = evalSchema(
      value,
      resolved,
      catalog,
      pointer,
      extraAllowedObjectKeys,
      depth + 1,
      effectiveRoot,
      collectText,
      nextInDyn,
      nextInNonText,
    );
    appendAll(errors, sub.errors);
    for (const k of sub.evaluatedProps) evaluatedProps.add(k);
    if (matches) {
      if (sub.matches) appendAll(matches, sub.matches);
      if (isNonTextRef && inDynamicString && sub.errors.length === 0) {
        matches.push({ pointer, value, kind: "non_string_text" });
      } else if (
        isDynRef &&
        sub.errors.length > 0 &&
        typeof value !== "string" &&
        !matches.some((m) => m.pointer === pointer)
      ) {
        matches.push({ pointer, value, kind: "non_string_text" });
      }
    }
  }

  if (schema.not !== undefined) {
    const sub = evalSchema(value, schema.not, catalog, pointer, undefined, depth + 1, effectiveRoot, false);
    if (sub.errors.length === 0) {
      errors.push({ code: "schema_invalid", pointer, message: "Value matched forbidden 'not' schema" });
    }
  }

  if (schema.allOf !== undefined) {
    for (const branch of schema.allOf) {
      const sub = evalSchema(
        value,
        branch,
        catalog,
        pointer,
        extraAllowedObjectKeys,
        depth + 1,
        effectiveRoot,
        collectText,
        inDynamicString,
        inNonTextRef,
      );
      appendAll(errors, sub.errors);
      for (const k of sub.evaluatedProps) evaluatedProps.add(k);
      if (matches && sub.matches) appendAll(matches, sub.matches);
    }
  }

  if (schema.oneOf !== undefined) {
    const matched: EvalResult[] = [];
    for (const branch of schema.oneOf) {
      const sub = evalSchema(
        value,
        branch,
        catalog,
        pointer,
        undefined,
        depth + 1,
        effectiveRoot,
        collectText,
        inDynamicString,
        inNonTextRef,
      );
      if (sub.errors.length === 0) matched.push(sub);
    }
    if (matched.length !== 1) {
      errors.push({
        code: "schema_invalid",
        pointer,
        message: `Value matched ${matched.length} branches of oneOf (expected exactly 1)`,
      });
    } else {
      for (const k of matched[0]!.evaluatedProps) evaluatedProps.add(k);
      if (matches && matched[0]!.matches) appendAll(matches, matched[0]!.matches);
    }
  }

  if (schema.anyOf !== undefined) {
    const matched: EvalResult[] = [];
    for (const branch of schema.anyOf) {
      const sub = evalSchema(
        value,
        branch,
        catalog,
        pointer,
        undefined,
        depth + 1,
        effectiveRoot,
        collectText,
        inDynamicString,
        inNonTextRef,
      );
      if (sub.errors.length === 0) matched.push(sub);
    }
    if (matched.length === 0) {
      errors.push({ code: "schema_invalid", pointer, message: "Value matched no branch of anyOf" });
    } else {
      for (const m of matched) {
        for (const k of m.evaluatedProps) evaluatedProps.add(k);
        if (matches && m.matches) appendAll(matches, m.matches);
      }
    }
  }

  if (schema.if !== undefined) {
    const ifRes = evalSchema(value, schema.if, catalog, pointer, undefined, depth + 1, effectiveRoot, false);
    if (ifRes.errors.length === 0) {
      for (const k of ifRes.evaluatedProps) evaluatedProps.add(k);
      if (schema.then !== undefined) {
        const thenRes = evalSchema(
          value,
          schema.then,
          catalog,
          pointer,
          extraAllowedObjectKeys,
          depth + 1,
          effectiveRoot,
          collectText,
          inDynamicString,
          inNonTextRef,
        );
        appendAll(errors, thenRes.errors);
        for (const k of thenRes.evaluatedProps) evaluatedProps.add(k);
        if (matches && thenRes.matches) appendAll(matches, thenRes.matches);
      }
    } else if (schema.else !== undefined) {
      const elseRes = evalSchema(
        value,
        schema.else,
        catalog,
        pointer,
        extraAllowedObjectKeys,
        depth + 1,
        effectiveRoot,
        collectText,
        inDynamicString,
        inNonTextRef,
      );
      appendAll(errors, elseRes.errors);
      for (const k of elseRes.evaluatedProps) evaluatedProps.add(k);
      if (matches && elseRes.matches) appendAll(matches, elseRes.matches);
    }
  }

  if (schema.const !== undefined && !jsonDeepEqual(value, schema.const)) {
    errors.push({
      code: "schema_invalid",
      pointer,
      message: `Expected const ${describeUntrustedValue(schema.const)}`,
    });
  }

  if (schema.enum !== undefined && !schema.enum.some((item) => jsonDeepEqual(value, item))) {
    errors.push({
      code: "schema_invalid",
      pointer,
      message: `Expected one of (${schema.enum.length} allowed values)`,
    });
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowedTypes.some((t) => matchesSingleType(value, t))) {
      errors.push({
        code: "schema_invalid",
        pointer,
        message: `Expected type ${Array.isArray(schema.type) ? schema.type.join(" | ") : schema.type} at "${pointer || "/"}"`,
      });
      if (matches && !inNonTextRef && schema.type === "string" && typeof value !== "string") {
        matches.push({ pointer, value, kind: "non_string_text" });
      }
      return { errors, evaluatedProps, matches };
    }
  }

  if (typeof value === "string") {
    if (matches && !inNonTextRef && schema.$ref === undefined) {
      matches.push({ pointer, value, kind: "string" });
    }
    if (schema.minLength !== undefined || schema.maxLength !== undefined) {
      const cpLen = [...value].length;
      if (schema.minLength !== undefined && cpLen < schema.minLength) {
        errors.push({
          code: "schema_invalid",
          pointer,
          message: `String shorter than minLength ${schema.minLength}`,
        });
      }
      if (schema.maxLength !== undefined && cpLen > schema.maxLength) {
        errors.push({
          code: "schema_invalid",
          pointer,
          message: `String longer than maxLength ${schema.maxLength}`,
        });
      }
    }
    if (schema.pattern !== undefined) {
      const re = compileUnicodeRegex(schema.pattern);
      if (!re || !re.test(value)) {
        errors.push({
          code: "schema_invalid",
          pointer,
          message: `String does not match pattern ${schema.pattern}`,
        });
      }
    }
    if (schema.format !== undefined && !isValidFormat(value, schema.format)) {
      errors.push({
        code: "schema_invalid",
        pointer,
        message: `String does not satisfy format "${schema.format}"`,
      });
    }
  }

  if (typeof value === "number") {
    const hasNumericConstraint =
      schema.minimum !== undefined ||
      schema.maximum !== undefined ||
      schema.exclusiveMinimum !== undefined ||
      schema.exclusiveMaximum !== undefined ||
      schema.multipleOf !== undefined;
    if (!Number.isFinite(value)) {
      if (hasNumericConstraint) {
        errors.push({ code: "schema_invalid", pointer, message: `Non-finite number ${String(value)}` });
      }
    } else {
      if (schema.minimum !== undefined && value < schema.minimum) {
        errors.push({ code: "schema_invalid", pointer, message: `Number ${value} < minimum ${schema.minimum}` });
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        errors.push({ code: "schema_invalid", pointer, message: `Number ${value} > maximum ${schema.maximum}` });
      }
      if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
        errors.push({
          code: "schema_invalid",
          pointer,
          message: `Number ${value} <= exclusiveMinimum ${schema.exclusiveMinimum}`,
        });
      }
      if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) {
        errors.push({
          code: "schema_invalid",
          pointer,
          message: `Number ${value} >= exclusiveMaximum ${schema.exclusiveMaximum}`,
        });
      }
      if (schema.multipleOf !== undefined) {
        const divisor = schema.multipleOf;
        const isExactMultiple =
          typeof divisor === "number" &&
          Number.isSafeInteger(divisor) &&
          divisor > 0 &&
          Number.isInteger(value) &&
          (Number.isSafeInteger(value)
            ? value % divisor === 0
            : BigInt(value) % BigInt(divisor) === 0n);
        if (!isExactMultiple) {
          errors.push({
            code: "schema_invalid",
            pointer,
            message: `Number ${value} is not an exact multiple of ${divisor}`,
          });
        }
      }
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push({
        code: "schema_invalid",
        pointer,
        message: `Array shorter than minItems ${schema.minItems}`,
      });
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push({
        code: "schema_invalid",
        pointer,
        message: `Array longer than maxItems ${schema.maxItems}`,
      });
    }
    if (schema.uniqueItems) {
      for (let i = 0; i < value.length; i += 1) {
        for (let j = i + 1; j < value.length; j += 1) {
          if (jsonDeepEqual(value[i], value[j])) {
            errors.push({
              code: "schema_invalid",
              pointer: joinPointer(pointer, j),
              message: "Array items must be unique",
            });
            break;
          }
        }
      }
    }
    if (schema.items !== undefined) {
      for (let i = 0; i < value.length; i += 1) {
        const itemRes = evalSchema(
          value[i],
          schema.items,
          catalog,
          joinPointer(pointer, i),
          undefined,
          depth + 1,
          effectiveRoot,
          collectText,
          false,
          inNonTextRef,
        );
        appendAll(errors, itemRes.errors);
        if (matches && itemRes.matches) appendAll(matches, itemRes.matches);
      }
    } else if (matches && !inNonTextRef && schema.$ref === undefined) {
      for (let i = 0; i < value.length; i += 1) {
        collectLiteralStrings(value[i], joinPointer(pointer, i), matches);
      }
    }
    if (schema.contains !== undefined) {
      const anyHit = value.some(
        (item, idx) =>
          evalSchema(
            item,
            schema.contains!,
            catalog,
            joinPointer(pointer, idx),
            undefined,
            depth + 1,
            effectiveRoot,
            false,
          ).errors.length === 0,
      );
      if (!anyHit) {
        errors.push({
          code: "schema_invalid",
          pointer,
          message: "Array contains no item matching 'contains' schema",
        });
      }
    }
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) {
      errors.push({
        code: "schema_invalid",
        pointer,
        message: `Object has fewer than ${schema.minProperties} properties`,
      });
    }
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) {
      errors.push({
        code: "schema_invalid",
        pointer,
        message: `Object has more than ${schema.maxProperties} properties`,
      });
    }

    if (schema.required !== undefined) {
      for (const reqKey of schema.required) {
        if (!Object.hasOwn(value, reqKey)) {
          errors.push({
            code: "schema_invalid",
            pointer: joinPointer(pointer, reqKey),
            message: `Missing required property "${reqKey}"`,
          });
        }
      }
    }

    if (schema.propertyNames !== undefined) {
      for (const key of keys) {
        const pnRes = evalSchema(
          key,
          schema.propertyNames,
          catalog,
          joinPointer(pointer, key),
          undefined,
          depth + 1,
          effectiveRoot,
          false,
        );
        appendAll(errors, pnRes.errors);
      }
    }

    const props = schema.properties ?? {};
    const patEntries = schema.patternProperties
      ? Object.entries(schema.patternProperties).map(([p, s]) => [compileUnicodeRegex(p), s] as const)
      : [];

    for (const key of keys) {
      const propVal = value[key];
      const propPtr = joinPointer(pointer, key);
      let matchedHere = false;

      if (Object.hasOwn(props, key)) {
        matchedHere = true;
        evaluatedProps.add(key);
        const sub = evalSchema(
          propVal,
          props[key]!,
          catalog,
          propPtr,
          undefined,
          depth + 1,
          effectiveRoot,
          collectText,
          false,
          inNonTextRef,
        );
        appendAll(errors, sub.errors);
        if (matches && sub.matches) appendAll(matches, sub.matches);
      }

      for (const [re, patSchema] of patEntries) {
        if (re && re.test(key)) {
          matchedHere = true;
          evaluatedProps.add(key);
          const sub = evalSchema(
            propVal,
            patSchema,
            catalog,
            propPtr,
            undefined,
            depth + 1,
            effectiveRoot,
            collectText,
            false,
            inNonTextRef,
          );
          appendAll(errors, sub.errors);
          if (matches && sub.matches) appendAll(matches, sub.matches);
        }
      }

      if (!matchedHere) {
        if (extraAllowedObjectKeys?.has(key)) {
          evaluatedProps.add(key);
          continue;
        }
        if (schema.additionalProperties === false) {
          errors.push({
            code: "schema_invalid",
            pointer: propPtr,
            message: `Unexpected property "${key}"`,
          });
        } else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
          evaluatedProps.add(key);
          const sub = evalSchema(
            propVal,
            schema.additionalProperties,
            catalog,
            propPtr,
            undefined,
            depth + 1,
            effectiveRoot,
            collectText,
            false,
            inNonTextRef,
          );
          appendAll(errors, sub.errors);
          if (matches && sub.matches) appendAll(matches, sub.matches);
        } else if (schema.additionalProperties === true) {
          evaluatedProps.add(key);
          if (matches && !inNonTextRef) {
            collectLiteralStrings(propVal, propPtr, matches);
          }
        }
      }
    }

    if (schema.unevaluatedProperties !== undefined) {
      for (const key of keys) {
        if (evaluatedProps.has(key) || extraAllowedObjectKeys?.has(key)) continue;
        const propPtr = joinPointer(pointer, key);
        if (schema.unevaluatedProperties === false) {
          errors.push({
            code: "schema_invalid",
            pointer: propPtr,
            message: `Unexpected property "${key}"`,
          });
        } else if (schema.unevaluatedProperties !== true) {
          evaluatedProps.add(key);
          const sub = evalSchema(
            value[key],
            schema.unevaluatedProperties,
            catalog,
            propPtr,
            undefined,
            depth + 1,
            effectiveRoot,
            collectText,
            false,
            inNonTextRef,
          );
          appendAll(errors, sub.errors);
          if (matches && sub.matches) appendAll(matches, sub.matches);
        } else if (matches && !inNonTextRef) {
          collectLiteralStrings(value[key], propPtr, matches);
        }
      }
    } else if (
      matches &&
      !inNonTextRef &&
      schema.$ref === undefined &&
      schema.additionalProperties === undefined
    ) {
      for (const key of keys) {
        if (evaluatedProps.has(key) || extraAllowedObjectKeys?.has(key)) continue;
        collectLiteralStrings(value[key], joinPointer(pointer, key), matches);
      }
    }
  }

  return { errors, evaluatedProps, matches };
}

/**
 * Pure zero-codegen JSON Schema Draft 2020-12 subset interpreter (ADR-068 O2 (c)).
 * Identical across Node, Bun, workerd and QuickJS, returning RFC 6901 JSON Pointer errors.
 */
export function validateValueAgainstSchema(
  value: unknown,
  schema: JsonSchema,
  catalog?: CatalogDefinition,
  pointer = "",
  extraAllowedObjectKeys?: ReadonlySet<string>,
): AdmissionError[] {
  return evalSchema(value, schema, catalog, pointer, extraAllowedObjectKeys, 0, schema, false).errors;
}

/**
 * Evaluates a value against a schema in a single pass and returns both validation errors
 * and all admitted model-writable string / non-string-text matches from winning branches.
 */
export function validateValueAgainstSchemaWithText(
  value: unknown,
  schema: JsonSchema,
  catalog?: CatalogDefinition,
  pointer = "",
  extraAllowedObjectKeys?: ReadonlySet<string>,
): { readonly errors: AdmissionError[]; readonly textMatches: readonly SchemaEvalStringMatch[] } {
  const res = evalSchema(value, schema, catalog, pointer, extraAllowedObjectKeys, 0, schema, true);
  return { errors: res.errors, textMatches: res.matches ?? [] };
}

/**
 * Evaluates a value directly against an A2UI v1.0 `common_types.json` `$defs` definition.
 */
export function validateCommonType(
  definitionName: CommonTypeName,
  value: unknown,
  options: { readonly catalog?: CatalogDefinition; readonly pointer?: string } = {},
): AdmissionError[] {
  const schema = typeof definitionName === "string" ? ownGet(BUILTIN_COMMON_DEFS, definitionName) : undefined;
  if (!schema) {
    return [
      {
        code: "schema_invalid",
        pointer: options.pointer ?? "",
        message: `Unknown A2UI v1.0 common type definition ${describeUntrustedValue(definitionName)}`,
      },
    ];
  }
  return validateValueAgainstSchema(value, schema, options.catalog, options.pointer ?? "");
}

/**
 * Collects the required keys and, for each property, every schema fragment that declares it
 * across the schema's `$ref` target, `allOf` branches and own `properties`, in that order.
 * Every fragment applies to the value, and each fragment keeps its own `$ref` scope.
 */
export function collectEffectiveProperties(
  schema: JsonSchema,
  catalog?: CatalogDefinition,
): { properties: Record<string, readonly JsonSchema[]>; required: Set<string> } {
  const fragments = new Map<string, JsonSchema[]>();
  const required = new Set<string>();
  collectPropertyFragments(schema, catalog, new Set(), fragments, required);
  const properties: Record<string, readonly JsonSchema[]> = Object.create(null);
  for (const [key, list] of fragments) properties[key] = list;
  return { properties, required };
}

function collectPropertyFragments(
  schema: JsonSchema,
  catalog: CatalogDefinition | undefined,
  seen: Set<JsonSchema>,
  fragments: Map<string, JsonSchema[]>,
  required: Set<string>,
): void {
  if (!isPlainObject(schema) || seen.has(schema)) return;
  seen.add(schema);

  if (typeof schema.$ref === "string") {
    const target = resolveSchemaRef(schema.$ref, catalog);
    if (target) collectPropertyFragments(target, catalog, seen, fragments, required);
  }
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      collectPropertyFragments(branch, catalog, seen, fragments, required);
    }
  }
  if (isPlainObject(schema.properties)) {
    for (const [k, v] of Object.entries(schema.properties)) {
      if (!isPlainObject(v)) continue;
      const list = fragments.get(k);
      if (!list) fragments.set(k, [v as JsonSchema]);
      else if (!list.includes(v as JsonSchema)) list.push(v as JsonSchema);
    }
  }
  if (Array.isArray(schema.required)) {
    for (const r of schema.required) {
      if (typeof r === "string") required.add(r);
    }
  }
}
