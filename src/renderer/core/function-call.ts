import { resolveSchemaRef, validateValueAgainstSchema } from "../../host/admission/schema-interpreter.ts";
import type { CatalogDefinition, JsonSchema } from "../../host/admission/types.ts";
import { joinPointer } from "./data-model.ts";
import { coerceDynamicBoolean, ExpressionError, isDataBinding, isFunctionCall } from "./expressions.ts";
import { isPlainObject, type CompiledCatalog, type CompiledFunction } from "./types.ts";

export interface FunctionCall {
  readonly "@call": string;
  readonly args?: Record<string, unknown>;
  readonly catalogId?: string;
}

export function invalidCall(message: string): never {
  throw new ExpressionError(message, "INVALID_FUNCTION_CALL");
}

export function readCallArgs(call: FunctionCall): Record<string, unknown> {
  if (call.catalogId !== undefined && typeof call.catalogId !== "string") invalidCall("Expected a string catalogId.");
  if (call.args === undefined) return {};
  if (!isPlainObject(call.args)) invalidCall("Function call args must be an object.");
  return call.args;
}

export function checkCallPermission(fn: CompiledFunction, role: "renderer" | "agent", userActivation: boolean): void {
  const forbidden = role === "agent" ? "rendererOnly" : "agentOnly";
  if (fn.allowedCallers === forbidden) {
    invalidCall(`Function '${fn.name}' cannot be called by ${role} (allowedCallers is ${forbidden}).`);
  }
  if (fn.requiresUserActivation && !userActivation) {
    invalidCall(`Function '${fn.name}' requires user activation context to execute.`);
  }
}

const DYNAMIC_REFS: ReadonlySet<string> = new Set(
  ["DynamicString", "DynamicNumber", "DynamicBoolean", "DynamicStringList", "DynamicValue"].map((name) => `common_types.json#/$defs/${name}`),
);

/**
 * Checks arguments as the payload wrote them, before any expression runs: a literal in a
 * `Dynamic*` position must match that type's wire schema. Bindings and calls are checked by
 * `validateCallArgs` once resolved.
 */
export function validateWrittenArgs(fn: CompiledFunction, catalog: CompiledCatalog, args: Record<string, unknown>): void {
  for (const schema of fn.argumentSchemas ?? []) checkWrittenValue(fn.name, args, schema, catalog.definition, "/args", 0);
}

function checkWrittenValue(name: string, value: unknown, schema: JsonSchema, catalog: CatalogDefinition, pointer: string, depth: number): void {
  if (depth > 64 || value === undefined) return;
  if (schema.$ref !== undefined && DYNAMIC_REFS.has(schema.$ref)) {
    if (isDataBinding(value) || isFunctionCall(value)) return;
    const [error] = validateValueAgainstSchema(value, schema, catalog, pointer);
    if (error) invalidCall(`Invalid arguments for '${name}' at '${error.pointer}': ${error.message}`);
    return;
  }
  if (schema.$ref !== undefined) {
    const target = resolveSchemaRef(schema.$ref, catalog);
    if (target) checkWrittenValue(name, value, target, catalog, pointer, depth + 1);
  }
  for (const part of schema.allOf ?? []) checkWrittenValue(name, value, part, catalog, pointer, depth + 1);
  if (Array.isArray(value) && schema.items) {
    const items = schema.items;
    value.forEach((item, index) => checkWrittenValue(name, item, items, catalog, `${pointer}/${index}`, depth + 1));
  }
  if (isPlainObject(value) && schema.properties) {
    for (const [key, field] of Object.entries(schema.properties)) {
      if (Object.hasOwn(value, key)) checkWrittenValue(name, value[key], field, catalog, joinPointer(pointer, key), depth + 1);
    }
  }
}

export function validateCallArgs(fn: CompiledFunction, catalog: CompiledCatalog, args: Record<string, unknown>): Record<string, unknown> {
  const schemas = fn.argumentSchemas ?? [];
  let normalized: unknown = args;
  for (const schema of schemas) normalized = applyArgumentSchema(normalized, schema, catalog.definition, 0);
  for (const schema of schemas) {
    const [error] = validateValueAgainstSchema(normalized, schema, catalog.definition, "/args");
    if (error) invalidCall(`Invalid arguments for '${fn.name}' at '${error.pointer}': ${error.message}`);
  }
  return normalized as Record<string, unknown>;
}

function applyArgumentSchema(value: unknown, schema: JsonSchema, catalog: CatalogDefinition, depth: number): unknown {
  if (depth > 64) return value;
  if (value === undefined && schema.default !== undefined) value = schema.default;
  if (schema.$ref === "common_types.json#/$defs/DynamicBoolean") return coerceDynamicBoolean(value);
  if (schema.$ref !== undefined) {
    const target = resolveSchemaRef(schema.$ref, catalog);
    if (target) value = applyArgumentSchema(value, target, catalog, depth + 1);
  }
  for (const part of schema.allOf ?? []) value = applyArgumentSchema(value, part, catalog, depth + 1);
  if (Array.isArray(value) && schema.items) {
    const items = schema.items;
    return value.map((item) => applyArgumentSchema(item, items, catalog, depth + 1));
  }
  if (isPlainObject(value) && schema.properties) {
    const out = { ...value };
    for (const [key, field] of Object.entries(schema.properties)) {
      const present = Object.hasOwn(value, key);
      const normalized = applyArgumentSchema(present ? value[key] : undefined, field, catalog, depth + 1);
      if (present || field.default !== undefined) Object.defineProperty(out, key, { value: normalized, enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<unknown>).then === "function";
}

export function mapCallResult(value: unknown, map: (value: unknown) => unknown): unknown {
  return isPromiseLike(value) ? Promise.resolve(value).then(map) : map(value);
}

export function settleValues<T>(values: readonly unknown[], produce: (settled: readonly unknown[]) => T): T | Promise<T> {
  return values.some(isPromiseLike) ? Promise.all(values).then(produce) : produce(values);
}
