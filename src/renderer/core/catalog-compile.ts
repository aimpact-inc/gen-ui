import { collectEffectiveProperties } from "../../host/admission/schema-interpreter.ts";
import type { CatalogDefinition as SchemaCatalog, JsonSchema } from "../../host/admission/types.ts";
import type { CatalogDefinition } from "../../registry/index.ts";
import {
  isPlainObject,
  type AllowedCallers,
  type CompiledCatalog,
  type CompiledComponent,
  type CompiledFunction,
  type FunctionImplementation,
  type PropPlan,
} from "./types.ts";

const COMMON_REF_PREFIX = "common_types.json#/$defs/";
const COMMON_TYPES = new Set([
  "ComponentId", "Child", "ChildList", "DynamicString", "DynamicNumber", "DynamicBoolean",
  "DynamicStringList", "DynamicValue", "AccessibilityAttributes", "CheckRule", "Checkable",
  "Action", "DataBinding", "FunctionCall",
]);

/**
 * Compiles an A2UI v1.0 catalog definition once at registration time into O(1) lookup tables
 * for component child references, action props, boolean coercion targets, and functions.
 */
export function compileCatalog(
  definition: CatalogDefinition,
  functions: readonly FunctionImplementation[],
): CompiledCatalog {
  validateReferences(definition);
  const defs = isPlainObject(definition.$defs) ? definition.$defs : {};
  const components = new Map<string, CompiledComponent>();

  if (isPlainObject(definition.components)) {
    for (const [name, schema] of Object.entries(definition.components)) {
      components.set(name, compileComponent(name, schema, defs));
    }
  }

  const schemaCatalog = definition as SchemaCatalog;
  const compiledFunctions = new Map<string, CompiledFunction>();
  collectDeclaredFunctions(definition.functions, schemaCatalog, compiledFunctions);
  for (const fn of functions) {
    const existing = compiledFunctions.get(fn.name);
    compiledFunctions.set(fn.name, {
      name: fn.name,
      returnType: existing?.returnType ?? fn.returnType,
      allowedCallers: existing?.allowedCallers ?? "rendererOnly",
      requiresUserActivation: existing?.requiresUserActivation === true || fn.requiresUserActivation === true,
      argumentSchema: existing?.argumentSchema,
      implementation: fn,
    });
  }

  return {
    id: definition.catalogId,
    definition: schemaCatalog,
    protocolVersion: String(definition.protocolVersion ?? "1.0"),
    components,
    functions: compiledFunctions,
  };
}

function collectDeclaredFunctions(declared: unknown, catalog: SchemaCatalog, out: Map<string, CompiledFunction>): void {
  if (!isPlainObject(declared) && !Array.isArray(declared)) return;
  for (const [key, schema] of Object.entries(declared)) {
    if (!isPlainObject(schema)) continue;
    const name = Array.isArray(declared) ? schema.name : key;
    if (typeof name !== "string") continue;
    const definition = schema as JsonSchema;
    const { properties } = collectEffectiveProperties(definition, catalog);
    const argumentSchema = properties.args ?? (Object.hasOwn(properties, "@call") ? undefined :
      isPlainObject(schema.parameters) ? schema.parameters as JsonSchema : definition);
    out.set(name, {
      name,
      returnType: definition.returnType,
      allowedCallers: parseAllowedCallers(schema.allowedCallers),
      requiresUserActivation: schema.requiresUserActivation === true,
      argumentSchema,
    });
  }
}

function parseAllowedCallers(value: unknown): AllowedCallers {
  if (value === "agentOnly" || value === "rendererOrAgent") return value;
  return "rendererOnly";
}

function compileComponent(
  name: string,
  schema: unknown,
  defs: Record<string, unknown>,
): CompiledComponent {
  const properties = new Map<string, unknown>();
  let checkable = false;

  const visitComponentSchema = (node: unknown, seen: Set<string>): void => {
    if (!isPlainObject(node)) return;
    const ref = typeof node.$ref === "string" ? node.$ref : undefined;
    if (ref) {
      if (isCommonRef(ref, "Checkable")) checkable = true;
      const resolved = resolveLocalRef(ref, defs, seen);
      if (resolved) visitComponentSchema(resolved.target, resolved.seen);
    }
    if (isPlainObject(node.properties)) {
      for (const [key, propSchema] of Object.entries(node.properties)) {
        if (key === "@checks") checkable = true;
        else if (key !== "component" && key !== "id") properties.set(key, propSchema);
      }
    }
    if (Array.isArray(node.allOf)) {
      for (const branch of node.allOf) visitComponentSchema(branch, seen);
    }
  };

  visitComponentSchema(schema, new Set());

  const plans = new Map<string, PropPlan>();
  for (const [propName, propSchema] of properties) {
    const plan = buildPropPlan(propSchema, defs, new Set());
    if (plan) plans.set(propName, plan);
  }

  return { name, plans, checkable, schema: schema as JsonSchema };
}

function buildPropPlan(
  schema: unknown,
  defs: Record<string, unknown>,
  seen: Set<string>,
): PropPlan | undefined {
  if (!isPlainObject(schema)) return undefined;

  if (typeof schema.$ref === "string") {
    const ref = schema.$ref;
    if (isCommonRef(ref, "Child") || isCommonRef(ref, "ComponentId")) return { kind: "child" };
    if (isCommonRef(ref, "ChildList")) return { kind: "childList" };
    if (isCommonRef(ref, "Action")) return { kind: "action" };
    if (isCommonRef(ref, "DynamicBoolean")) return { kind: "boolean" };
    const resolved = resolveLocalRef(ref, defs, seen);
    if (resolved) return buildPropPlan(resolved.target, defs, resolved.seen);
    return undefined;
  }

  if (schema.type === "boolean") return { kind: "boolean" };

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      const plan = buildPropPlan(branch, defs, seen);
      if (plan) return plan;
    }
  }
  if (Array.isArray(schema.oneOf)) {
    for (const branch of schema.oneOf) {
      const plan = buildPropPlan(branch, defs, seen);
      if (plan && (plan.kind === "child" || plan.kind === "childList" || plan.kind === "action" || plan.kind === "boolean")) {
        return plan;
      }
    }
  }
  if (Array.isArray(schema.anyOf)) {
    for (const branch of schema.anyOf) {
      const plan = buildPropPlan(branch, defs, seen);
      if (plan && (plan.kind === "child" || plan.kind === "childList" || plan.kind === "action" || plan.kind === "boolean")) {
        return plan;
      }
    }
  }

  if (schema.type === "array" && schema.items !== undefined) {
    const itemPlan = buildPropPlan(schema.items, defs, seen);
    if (itemPlan) return { kind: "array", item: itemPlan };
  }

  if (isPlainObject(schema.properties)) {
    const fields = new Map<string, PropPlan>();
    for (const [key, fieldSchema] of Object.entries(schema.properties)) {
      const fieldPlan = buildPropPlan(fieldSchema, defs, seen);
      if (fieldPlan) fields.set(key, fieldPlan);
    }
    if (fields.size > 0) return { kind: "object", fields };
  }

  return undefined;
}

function validateReferences(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) validateReferences(item);
    return;
  }
  if (!isPlainObject(node)) return;
  const ref = node.$ref;
  if (typeof ref === "string" && !ref.startsWith("#") && !ref.startsWith("catalog.json#") &&
    !(ref.startsWith(COMMON_REF_PREFIX) && COMMON_TYPES.has(ref.slice(COMMON_REF_PREFIX.length)))) {
    throw new Error(`Unsupported external $ref '${ref}': A2UI v1.0 catalogs may reference their own definitions and standard common types.`);
  }
  for (const value of Object.values(node)) validateReferences(value);
}

function isCommonRef(ref: string, defName: string): boolean {
  return ref === `${COMMON_REF_PREFIX}${defName}`;
}

// `seen` is the $ref chain of one recursion path: each step returns a copy, so
// siblings and branches start from their parent's chain and only a def that
// reaches itself along one path is cut.
function resolveLocalRef(
  ref: string,
  defs: Record<string, unknown>,
  seen: ReadonlySet<string>,
): { target: unknown; seen: Set<string> } | undefined {
  const localRef = ref.startsWith("catalog.json#") ? ref.slice("catalog.json".length) : ref;
  if (!localRef.startsWith("#/$defs/")) return undefined;
  const defKey = localRef.slice("#/$defs/".length).replaceAll("~1", "/").replaceAll("~0", "~");
  if (seen.has(defKey)) return undefined;
  if (!Object.hasOwn(defs, defKey)) return undefined;
  return { target: defs[defKey], seen: new Set(seen).add(defKey) };
}
