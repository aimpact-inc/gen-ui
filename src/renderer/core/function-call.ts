import { resolveSchemaRef, validateValueAgainstSchema } from "../../host/admission/schema-interpreter.ts";
import type { CatalogDefinition, JsonSchema } from "../../host/admission/types.ts";
import { coerceDynamicBoolean, ExpressionError } from "./expressions.ts";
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

export function validateCallArgs(fn: CompiledFunction, catalog: CompiledCatalog, args: Record<string, unknown>): Record<string, unknown> {
  const schema = fn.argumentSchema;
  if (!schema) return args;
  const normalized = applyArgumentSchema(args, schema, catalog.definition, 0) as Record<string, unknown>;
  const [error] = validateValueAgainstSchema(normalized, schema, catalog.definition, "/args");
  if (error) invalidCall(`Invalid arguments for '${fn.name}' at '${error.pointer}': ${error.message}`);
  return normalized;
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

export function settleValues<T>(values: readonly unknown[], produce: (settled: readonly unknown[]) => T): T | Promise<Awaited<T>> {
  return values.some(isPromiseLike) ? Promise.all(values).then(produce) : produce(values);
}
