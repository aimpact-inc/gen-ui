import { BUILTIN_COMMON_DEFS } from "../../host/admission/common-types.ts";
import { validateValueAgainstSchema } from "../../host/admission/schema-interpreter.ts";
import { isValidUax31Identifier } from "../../host/admission/uax31.ts";
import type { ComponentInstance } from "../types.ts";
import { joinPointer } from "./data-model.ts";
import { isPlainObject, type CompiledCatalog, type PropPlan, type StoredComponent, type SurfaceError, type ValidationConfig } from "./types.ts";

const BASE_KEYS = new Set(Object.keys(BUILTIN_COMMON_DEFS.ComponentCommon!.properties!));
const CHECKABLE_KEYS = new Set([...BASE_KEYS, "@checks"]);

type CatalogLookup = (catalogId: string | undefined) => CompiledCatalog | undefined;

export function prepareComponent(
  raw: unknown,
  path: string,
  defaultCatalogId: string | undefined,
  lookup: CatalogLookup,
  allowUnknown: boolean,
): StoredComponent | SurfaceError {
  const invalid = (path: string, message: string): SurfaceError => ({ code: "VALIDATION_FAILED", path, message });
  if (!isPlainObject(raw)) return invalid(path, "Component must be an object.");
  const { id, component: type, "@catalogId": override } = raw;
  if (typeof id !== "string" || !isValidUax31Identifier(id)) return invalid(`${path}/id`, "Expected a valid component id.");
  if (typeof type !== "string" || !isValidUax31Identifier(type) || type === "Surface") {
    return invalid(`${path}/component`, "Expected a valid component type other than 'Surface'.");
  }
  if (override !== undefined && typeof override !== "string") return invalid(`${path}/@catalogId`, "Expected a catalog id string.");
  const catalogId = override ?? defaultCatalogId;
  const catalog = lookup(catalogId);
  if (!catalog) return {
    code: "CATALOG_NOT_FOUND", path: `${path}/@catalogId`,
    message: `No registered catalog resolves component '${id}' (catalogId: ${catalogId}).`,
  };
  const definition = catalog.components.get(type);
  if (!definition && !allowUnknown) return invalid(`${path}/component`, `Unknown component type '${type}' in catalog '${catalog.id}'.`);

  const [baseError] = validateValueAgainstSchema(raw, BUILTIN_COMMON_DEFS.ComponentCommon!, catalog.definition, path);
  if (baseError) return invalid(baseError.pointer, baseError.message);
  const { "@accessibility": accessibility, "@checks": checks, "@metadata": metadata } = raw;
  if (checks !== undefined) {
    if (definition && !definition.checkable) return invalid(`${path}/@checks`, `Component '${type}' does not support checks.`);
    const [error] = validateValueAgainstSchema(raw, BUILTIN_COMMON_DEFS.Checkable!, catalog.definition, path);
    if (error) return invalid(error.pointer, error.message);
  }
  if (definition) {
    const [error] = validateValueAgainstSchema(raw, { allOf: [definition.schema], unevaluatedProperties: false },
      catalog.definition, path, definition.checkable ? CHECKABLE_KEYS : BASE_KEYS);
    if (error) return invalid(error.pointer, error.message);
  }

  const properties = Object.fromEntries(Object.entries(raw).filter(([key]) => !CHECKABLE_KEYS.has(key) && key !== "component"));
  return {
    id, type, catalogId, properties,
    accessibility: accessibility as StoredComponent["accessibility"],
    metadata: metadata as StoredComponent["metadata"],
    checks: checks as StoredComponent["checks"],
    raw: raw as ComponentInstance,
  };
}

interface Reference {
  readonly id: string;
  readonly path: string;
}

function collectReferences(value: unknown, plan: PropPlan, path: string, out: Reference[]): void {
  switch (plan.kind) {
    case "child":
      if (typeof value === "string") out.push({ id: value, path });
      return;
    case "childList":
      if (Array.isArray(value)) {
        value.forEach((id, index) => {
          if (typeof id === "string") out.push({ id, path: `${path}/${index}` });
        });
      } else if (isPlainObject(value) && typeof value.componentId === "string") {
        out.push({ id: value.componentId, path: `${path}/componentId` });
      }
      return;
    case "array":
      if (Array.isArray(value)) value.forEach((item, index) => collectReferences(item, plan.item, `${path}/${index}`, out));
      return;
    case "object":
      if (isPlainObject(value)) {
        for (const [key, field] of plan.fields) collectReferences(value[key], field, joinPointer(path, key), out);
      }
  }
}

function referencesOf(component: StoredComponent, plans: ReadonlyMap<string, PropPlan> | undefined, path: string): Reference[] {
  const refs: Reference[] = [];
  if (plans) {
    for (const [key, plan] of plans) collectReferences(component.properties[key], plan, joinPointer(path, key), refs);
  }
  return refs;
}

// allowedChildren/allowedParents hold on every edge reachable from root once
// the batch applies; a detached subtree is judged when it attaches. Committed
// reachable edges already passed and constraints are fixed per catalog, so
// walking the reachable tree rejects exactly the batches whose changed edges
// violate a constraint. Cycles are legal without a validation config.
export function validateComposition(
  resolve: (id: string) => StoredComponent | undefined, paths: ReadonlyMap<string, string>, lookup: CatalogLookup,
): SurfaceError | undefined {
  const root = resolve("root");
  if (!root) return undefined;
  const compiledOf = (comp: StoredComponent) => lookup(comp.catalogId)?.components.get(comp.type);
  const pathOf = (id: string) => paths.get(id) ?? "/components";
  const rootParents = compiledOf(root)?.schema.allowedParents;
  if (rootParents && !rootParents.includes("Surface")) {
    return { code: "UNALLOWED_PARENT", path: pathOf("root"), message: `Root component '${root.type}' is not allowed under 'Surface'.` };
  }
  const seen = new Set(["root"]);
  const pending = [root];
  for (let parent = pending.pop(); parent; parent = pending.pop()) {
    const compiled = compiledOf(parent);
    for (const ref of referencesOf(parent, compiled?.plans, pathOf(parent.id))) {
      const child = resolve(ref.id);
      if (!child) continue;
      if (compiled?.schema.allowedChildren && !compiled.schema.allowedChildren.includes(child.type)) {
        return { code: "UNALLOWED_CHILD", path: ref.path, message: `Component '${parent.type}' cannot contain '${child.type}'.` };
      }
      const parents = compiledOf(child)?.schema.allowedParents;
      if (parents && !parents.includes(parent.type)) {
        return { code: "UNALLOWED_PARENT", path: paths.get(child.id) ?? ref.path, message: `Component '${child.type}' is not allowed under '${parent.type}'.` };
      }
      if (!seen.has(child.id)) {
        seen.add(child.id);
        pending.push(child);
      }
    }
  }
}

export function validateComponentGraph(
  components: ReadonlyMap<string, StoredComponent>, paths: ReadonlyMap<string, string>,
  lookup: CatalogLookup, config: ValidationConfig,
): SurfaceError | undefined {
  const error = (message: string, path = "/components"): SurfaceError => ({ code: "INTEGRITY_ERROR", message, path });
  if (components.size === 0) return undefined;
  if (!config.allowMissingRoot && !components.has("root")) return error("Missing root component.");

  const edges = new Map<string, Reference[]>();
  for (const component of components.values()) {
    const path = paths.get(component.id) ?? "/components";
    const children: Reference[] = [];
    edges.set(component.id, children);
    for (const ref of referencesOf(component, lookup(component.catalogId)?.components.get(component.type)?.plans, path)) {
      if (components.has(ref.id)) children.push(ref);
      else if (!config.allowDanglingReferences) return error(`Dangling reference '${ref.id}' in component '${component.id}'.`, ref.path);
    }
  }

  const heights = new Map<string, number>();
  const visiting = new Set<string>();
  const visit = (ref: Reference, depth: number): number | SurfaceError => {
    if (visiting.has(ref.id)) return error(`Circular component reference to '${ref.id}'.`, ref.path);
    const known = heights.get(ref.id);
    if (depth + (known ?? 0) > 50) return error("Component depth exceeds 50.", ref.path);
    if (known !== undefined) return known;
    visiting.add(ref.id);
    let height = 0;
    for (const child of edges.get(ref.id)!) {
      const result = visit(child, depth + 1);
      if (typeof result !== "number") return result;
      height = Math.max(height, result + 1);
    }
    visiting.delete(ref.id);
    heights.set(ref.id, height);
    return height;
  };
  if (components.has("root")) {
    const result = visit({ id: "root", path: paths.get("root") ?? "/components" }, 0);
    if (typeof result !== "number") return result;
    if (!config.allowMissingRoot && !config.allowOrphanComponents && heights.size !== components.size) {
      return error("Orphaned components are not reachable from root.");
    }
  }
  for (const id of components.keys()) {
    const result = visit({ id, path: paths.get(id) ?? "/components" }, 0);
    if (typeof result !== "number") return result;
  }
}
