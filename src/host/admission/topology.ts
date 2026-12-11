import { COMMON_TYPES_ABS_PREFIX, COMMON_TYPES_PREFIX } from "./common-types.ts";
import { joinPointer, MAX_GLOBAL_DEPTH } from "./pointer.ts";
import { collectEffectiveProperties, resolveSchemaRef } from "./schema-interpreter.ts";
import {
  isPlainObject,
  STRICT_VALIDATION_CONFIG,
  type A2uiMessageValidationError,
  type CatalogDefinition,
  type ComponentChildRefs,
  type ComponentInstance,
  type JsonSchema,
  type RegisteredComponent,
  type ValidationConfig,
} from "./types.ts";

const CHILD_SINGLE_REFS = new Set([
  `${COMMON_TYPES_PREFIX}Child`,
  `${COMMON_TYPES_PREFIX}ComponentId`,
  `${COMMON_TYPES_ABS_PREFIX}Child`,
  `${COMMON_TYPES_ABS_PREFIX}ComponentId`,
]);

const CHILD_LIST_REFS = new Set([
  `${COMMON_TYPES_PREFIX}ChildList`,
  `${COMMON_TYPES_ABS_PREFIX}ChildList`,
]);

function resolveChildRefKind(
  schema: JsonSchema,
  catalog?: CatalogDefinition,
): "single" | "list" | null {
  let current: JsonSchema | null = schema;
  const seenRefs = new Set<string>();
  while (current && isPlainObject(current) && typeof current.$ref === "string") {
    const ref = current.$ref;
    if (CHILD_SINGLE_REFS.has(ref)) return "single";
    if (CHILD_LIST_REFS.has(ref)) return "list";
    if (seenRefs.has(ref)) return null;
    seenRefs.add(ref);
    current = resolveSchemaRef(ref, catalog);
  }
  return null;
}

function resolveSchemaChain(
  schema: JsonSchema,
  catalog?: CatalogDefinition,
): JsonSchema | null {
  let current: JsonSchema | null = schema;
  const seenRefs = new Set<string>();
  while (current && isPlainObject(current) && typeof current.$ref === "string") {
    const ref = current.$ref;
    if (CHILD_SINGLE_REFS.has(ref) || CHILD_LIST_REFS.has(ref)) return current;
    if (seenRefs.has(ref)) return null;
    seenRefs.add(ref);
    current = resolveSchemaRef(ref, catalog);
  }
  return current && isPlainObject(current) ? current : null;
}

function isComponentIdArraySchema(schema: JsonSchema, catalog?: CatalogDefinition): boolean {
  const resolved = resolveSchemaChain(schema, catalog);
  if (!resolved) return false;
  if (resolved.type === "array" && isPlainObject(resolved.items)) {
    return resolveChildRefKind(resolved.items, catalog) === "single";
  }
  return false;
}

function findNestedChildRefKeys(
  schema: JsonSchema,
  catalog?: CatalogDefinition,
): Set<string> | null {
  const resolved = resolveSchemaChain(schema, catalog);
  if (!resolved || resolved.type !== "array" || !isPlainObject(resolved.items)) return null;
  const itemSchema = resolveSchemaChain(resolved.items, catalog);
  if (!itemSchema) return null;
  const { properties } = collectEffectiveProperties(itemSchema, catalog);
  const nestedKeys = new Set<string>();
  for (const [k, fragments] of Object.entries(properties)) {
    if (childPropShape(fragments, catalog, false) !== null) nestedKeys.add(k);
  }
  return nestedKeys.size > 0 ? nestedKeys : null;
}

type ChildPropShape = "single" | "list" | ReadonlySet<string>;

// As in the renderer's plan merge, the first child shape wins and nested item keys union.
function mergeChildPropShape(shape: ChildPropShape | null, next: ChildPropShape | null): ChildPropShape | null {
  if (next === null) return shape;
  if (shape === null) return next;
  if (typeof shape !== "string" && typeof next !== "string") return new Set([...shape, ...next]);
  return shape;
}

// An authored `allOf` inside a fragment applies too: the registration guard does not walk a
// component reached through `catalog.json#/$defs/anyComponent`, `anyFunction` or `#/functions/`.
function fragmentShape(
  fragment: JsonSchema,
  catalog: CatalogDefinition | undefined,
  allowNested: boolean,
): ChildPropShape | null {
  const kind = resolveChildRefKind(fragment, catalog);
  let shape: ChildPropShape | null =
    kind === "single" ? "single"
    : kind === "list" || isComponentIdArraySchema(fragment, catalog) ? "list"
    : allowNested ? findNestedChildRefKeys(fragment, catalog)
    : null;
  for (const branch of Array.isArray(fragment.allOf) ? fragment.allOf : []) {
    if (!isPlainObject(branch)) continue;
    shape = mergeChildPropShape(shape, fragmentShape(branch, catalog, allowNested));
  }
  return shape;
}

// Every fragment of a property applies.
function childPropShape(
  fragments: readonly JsonSchema[],
  catalog: CatalogDefinition | undefined,
  allowNested: boolean,
): ChildPropShape | null {
  let shape: ChildPropShape | null = null;
  for (const fragment of fragments) {
    shape = mergeChildPropShape(shape, fragmentShape(fragment, catalog, allowNested));
  }
  return shape;
}

/**
 * Extracts schema-declared child reference properties from a component schema once at registration.
 * Follows local `$ref` chains to `Child`, `ComponentId` or `ChildList`; plain `type: "string"`
 * properties that do NOT reference `Child` or `ComponentId` are excluded.
 */
export function extractComponentChildRefs(
  schema: JsonSchema,
  catalog?: CatalogDefinition,
): ComponentChildRefs {
  const singleRefs = new Set<string>();
  const listRefs = new Set<string>();
  const nestedRefs: Record<string, ReadonlySet<string>> = {};

  if (!isPlainObject(schema)) return { singleRefs, listRefs, nestedRefs };

  const { properties } = collectEffectiveProperties(schema, catalog);
  for (const [propName, fragments] of Object.entries(properties)) {
    if (propName === "id" || propName === "component") continue;
    const shape = childPropShape(fragments, catalog, true);
    if (shape === "single") {
      singleRefs.add(propName);
    } else if (shape !== null) {
      listRefs.add(propName);
      if (shape !== "list") nestedRefs[propName] = shape;
    }
  }

  return { singleRefs, listRefs, nestedRefs };
}

export interface ExtractedChildRef {
  readonly childId: string;
  readonly pointer: string;
  readonly fieldPath: string;
  readonly viaTemplate: boolean;
  readonly templatePath?: string;
  readonly templatePathPointer?: string;
}

/**
 * Yields every child component reference declared by a component instance according to its catalog schema.
 */
export function extractComponentChildren(
  comp: ComponentInstance,
  childRefs: ComponentChildRefs,
  compPointer: string,
): ExtractedChildRef[] {
  const refs: ExtractedChildRef[] = [];

  for (const key of childRefs.singleRefs) {
    const val = comp[key];
    if (typeof val === "string") {
      refs.push({
        childId: val,
        pointer: joinPointer(compPointer, key),
        fieldPath: key,
        viaTemplate: false,
      });
    }
  }

  for (const key of childRefs.listRefs) {
    const val = comp[key];
    const propPtr = joinPointer(compPointer, key);
    const nestedKeys = childRefs.nestedRefs[key];

    if (Array.isArray(val)) {
      for (let idx = 0; idx < val.length; idx += 1) {
        const item = val[idx];
        const itemPtr = joinPointer(propPtr, idx);
        if (typeof item === "string") {
          refs.push({
            childId: item,
            pointer: itemPtr,
            fieldPath: `${key}[${idx}]`,
            viaTemplate: false,
          });
        } else if (nestedKeys && isPlainObject(item)) {
          for (const subKey of nestedKeys) {
            const subVal = item[subKey];
            const subPtr = joinPointer(itemPtr, subKey);
            if (typeof subVal === "string") {
              refs.push({
                childId: subVal,
                pointer: subPtr,
                fieldPath: `${key}[${idx}].${subKey}`,
                viaTemplate: false,
              });
            } else if (Array.isArray(subVal)) {
              for (let j = 0; j < subVal.length; j += 1) {
                if (typeof subVal[j] === "string") {
                  refs.push({
                    childId: subVal[j] as string,
                    pointer: joinPointer(subPtr, j),
                    fieldPath: `${key}[${idx}].${subKey}[${j}]`,
                    viaTemplate: false,
                  });
                }
              }
            } else if (
              isPlainObject(subVal) &&
              typeof subVal.componentId === "string" &&
              typeof subVal.path === "string"
            ) {
              refs.push({
                childId: subVal.componentId,
                pointer: joinPointer(subPtr, "componentId"),
                fieldPath: `${key}[${idx}].${subKey}.componentId`,
                viaTemplate: true,
                templatePath: subVal.path,
                templatePathPointer: joinPointer(subPtr, "path"),
              });
            }
          }
        }
      }
    } else if (
      isPlainObject(val) &&
      typeof val.componentId === "string" &&
      typeof val.path === "string"
    ) {
      refs.push({
        childId: val.componentId,
        pointer: joinPointer(propPtr, "componentId"),
        fieldPath: `${key}.componentId`,
        viaTemplate: true,
        templatePath: val.path,
        templatePathPointer: joinPointer(propPtr, "path"),
      });
    }
  }

  return refs;
}

export interface TopologyEntry {
  readonly comp: ComponentInstance;
  readonly pointer: string;
  readonly def?: RegisteredComponent;
}

/**
 * Collects all component IDs reachable from `startId` via schema-declared child references.
 * Uses an explicit stack so depth is never bounded by JS call-stack limits.
 */
export function collectReachableComponentIds(
  entriesById: ReadonlyMap<string, TopologyEntry>,
  startId = "root",
  options?: { readonly excludeFields?: ReadonlySet<string> },
): Set<string> {
  const reachable = new Set<string>();
  const stack = entriesById.has(startId) ? [startId] : [];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    const entry = entriesById.get(id);
    if (!entry?.def) continue;
    for (const ref of extractComponentChildren(entry.comp, entry.def.childRefs, entry.pointer)) {
      if (options?.excludeFields) {
        const topField = ref.fieldPath.split(/[\[.]/, 1)[0]!;
        if (options.excludeFields.has(topField)) continue;
      }
      stack.push(ref.childId);
    }
  }
  return reachable;
}

/**
 * Collects all component IDs reachable from any `ChildList` template in the surface (schema-driven).
 */
export function collectTemplateReachableIds(
  entriesById: ReadonlyMap<string, TopologyEntry>,
): Set<string> {
  const roots: string[] = [];
  for (const entry of entriesById.values()) {
    if (!entry.def) continue;
    for (const ref of extractComponentChildren(entry.comp, entry.def.childRefs, entry.pointer)) {
      if (ref.viaTemplate) {
        roots.push(ref.childId);
      }
    }
  }
  const reachable = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    const entry = entriesById.get(id);
    if (!entry?.def) continue;
    for (const ref of extractComponentChildren(entry.comp, entry.def.childRefs, entry.pointer)) {
      stack.push(ref.childId);
    }
  }
  return reachable;
}

/**
 * Validates A2UI v1.0 surface component topology:
 * - presence of `root` component
 * - self-references, dangling references, circular references
 * - maximum component tree nesting depth (`<= MAX_GLOBAL_DEPTH` = 50)
 * - composition constraints (`allowedParents` and `allowedChildren`)
 * - orphan reachability from `root`
 */
export function validateSurfaceTopology(
  entriesById: ReadonlyMap<string, TopologyEntry>,
  options: {
    readonly config?: ValidationConfig;
    readonly surfaceId?: string;
    readonly rootPointer?: string;
  } = {},
): A2uiMessageValidationError[] {
  const cfg = { ...STRICT_VALIDATION_CONFIG, ...options.config };
  const surfaceId = options.surfaceId;
  const rootPtr = options.rootPointer ?? "/components";
  const errors: A2uiMessageValidationError[] = [];

  if (entriesById.size === 0) return errors;

  const hasRoot = entriesById.has("root");
  if (!hasRoot && !cfg.allowMissingRoot) {
    errors.push({
      code: "schema_invalid",
      category: "ValidationError",
      ...(surfaceId ? { surfaceId } : {}),
      pointer: rootPtr,
      message: 'Missing root component: surface must contain a component with id "root"',
    });
  }

  // Build adjacency & check self-reference, dangling references, and composition constraints.
  const childrenMap = new Map<string, ExtractedChildRef[]>();
  for (const [id, entry] of entriesById.entries()) {
    const refs = entry.def
      ? extractComponentChildren(entry.comp, entry.def.childRefs, entry.pointer)
      : [];
    childrenMap.set(id, refs);

    if (id === "root" && entry.def?.allowedParents) {
      if (!entry.def.allowedParents.includes("Surface")) {
        errors.push({
          code: "schema_invalid",
          category: "ValidationError",
          ...(surfaceId ? { surfaceId } : {}),
          pointer: entry.pointer,
          message: `Component "${entry.comp.component}" (root) is not allowed inside parent "Surface"`,
        });
      }
    }

    for (const ref of refs) {
      if (ref.childId === id) {
        errors.push({
          code: "schema_invalid",
          category: "ValidationError",
          ...(surfaceId ? { surfaceId } : {}),
          pointer: ref.pointer,
          message: `Self-reference detected: component '${id}' references itself`,
        });
        continue;
      }

      const target = entriesById.get(ref.childId);
      if (!target) {
        if (!cfg.allowDanglingReferences) {
          errors.push({
            code: "schema_invalid",
            category: "ValidationError",
            ...(surfaceId ? { surfaceId } : {}),
            pointer: ref.pointer,
            message: `Dangling reference: component '${id}' references non-existent component '${ref.childId}' in field '${ref.fieldPath}'`,
          });
        }
        continue;
      }

      if (entry.def?.allowedChildren && !entry.def.allowedChildren.includes(target.comp.component)) {
        errors.push({
          code: "schema_invalid",
          category: "ValidationError",
          ...(surfaceId ? { surfaceId } : {}),
          pointer: ref.pointer,
          message: `Component '${entry.comp.component}' (${id}) does not allow child component '${target.comp.component}' (${ref.childId})`,
        });
      }
      if (target.def?.allowedParents && !target.def.allowedParents.includes(entry.comp.component)) {
        errors.push({
          code: "schema_invalid",
          category: "ValidationError",
          ...(surfaceId ? { surfaceId } : {}),
          pointer: ref.pointer,
          message: `Component '${target.comp.component}' (${ref.childId}) is not allowed inside parent '${entry.comp.component}' (${id})`,
        });
      }
    }
  }

  if (errors.length > 0) return errors;

  // Iterative cycle detection across all nodes (no recursion stack overflow on large chains).
  const state = new Map<string, "visiting" | "visited">();
  const startOrder: string[] = [];
  if (hasRoot) startOrder.push("root");
  for (const id of entriesById.keys()) {
    if (id !== "root") startOrder.push(id);
  }

  for (const startId of startOrder) {
    if (state.has(startId)) continue;
    const stack: { id: string; nextIdx: number }[] = [{ id: startId, nextIdx: 0 }];
    state.set(startId, "visiting");

    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const refs = childrenMap.get(frame.id) ?? [];
      if (frame.nextIdx >= refs.length) {
        state.set(frame.id, "visited");
        stack.pop();
        continue;
      }
      const ref = refs[frame.nextIdx]!;
      frame.nextIdx += 1;
      if (!entriesById.has(ref.childId)) continue;
      const st = state.get(ref.childId);
      if (st === "visiting") {
        errors.push({
          code: "schema_invalid",
          category: "ValidationError",
          ...(surfaceId ? { surfaceId } : {}),
          pointer: ref.pointer,
          message: `Circular component reference detected: '${frame.id}' -> '${ref.childId}' (Circular reference detected)`,
        });
        return errors;
      }
      if (st !== "visited") {
        state.set(ref.childId, "visiting");
        stack.push({ id: ref.childId, nextIdx: 0 });
      }
    }
  }

  // Iterative depth check + reachability from root (graph is verified acyclic above).
  if (hasRoot) {
    const reachable = new Set<string>();
    const maxDepthMemo = new Map<string, number>();
    const depthStack: { id: string; depth: number }[] = [{ id: "root", depth: 0 }];

    while (depthStack.length > 0) {
      const { id, depth } = depthStack.pop()!;
      reachable.add(id);
      if (depth > MAX_GLOBAL_DEPTH) {
        const entry = entriesById.get(id)!;
        errors.push({
          code: "schema_invalid",
          category: "RecursionError",
          ...(surfaceId ? { surfaceId } : {}),
          pointer: entry.pointer,
          message: `Global recursion limit exceeded: component depth > ${MAX_GLOBAL_DEPTH}`,
        });
        return errors;
      }
      const prevBest = maxDepthMemo.get(id);
      if (prevBest !== undefined && prevBest >= depth) {
        continue;
      }
      maxDepthMemo.set(id, depth);
      const refs = childrenMap.get(id) ?? [];
      for (let i = refs.length - 1; i >= 0; i -= 1) {
        const childId = refs[i]!.childId;
        if (entriesById.has(childId)) {
          depthStack.push({ id: childId, depth: depth + 1 });
        }
      }
    }

    if (!cfg.allowOrphanComponents) {
      for (const [id, entry] of entriesById.entries()) {
        if (!reachable.has(id)) {
          errors.push({
            code: "schema_invalid",
            category: "ValidationError",
            ...(surfaceId ? { surfaceId } : {}),
            pointer: entry.pointer,
            message: `Component '${id}' is not reachable from 'root'`,
          });
        }
      }
    }
  }

  return errors;
}
