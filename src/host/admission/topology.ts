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

function isDirectSingleChildRef(schema: JsonSchema): boolean {
  return typeof schema.$ref === "string" && CHILD_SINGLE_REFS.has(schema.$ref);
}

function isDirectChildListRef(schema: JsonSchema): boolean {
  return typeof schema.$ref === "string" && CHILD_LIST_REFS.has(schema.$ref);
}

function isComponentIdArraySchema(schema: JsonSchema, catalog?: CatalogDefinition): boolean {
  const resolved = schema.$ref && !isDirectSingleChildRef(schema) && !isDirectChildListRef(schema)
    ? resolveSchemaRef(schema.$ref, catalog)
    : schema;
  if (!resolved) return false;
  if (resolved.type === "array" && resolved.items) {
    if (isDirectSingleChildRef(resolved.items)) return true;
    if (resolved.items.$ref) {
      const itemTarget = resolveSchemaRef(resolved.items.$ref, catalog);
      if (itemTarget && isDirectSingleChildRef(itemTarget)) return true;
    }
  }
  return false;
}

function findNestedChildRefKeys(
  schema: JsonSchema,
  catalog?: CatalogDefinition,
): Set<string> | null {
  const resolved = schema.$ref && !isDirectSingleChildRef(schema) && !isDirectChildListRef(schema)
    ? resolveSchemaRef(schema.$ref, catalog)
    : schema;
  if (!resolved || resolved.type !== "array" || !resolved.items) return null;
  const itemSchema = resolved.items.$ref
    ? resolveSchemaRef(resolved.items.$ref, catalog)
    : resolved.items;
  if (!itemSchema) return null;
  const { properties } = collectEffectiveProperties(itemSchema, catalog);
  const nestedKeys = new Set<string>();
  for (const [k, propSchema] of Object.entries(properties)) {
    if (
      isDirectSingleChildRef(propSchema) ||
      isDirectChildListRef(propSchema) ||
      isComponentIdArraySchema(propSchema, catalog)
    ) {
      nestedKeys.add(k);
    }
  }
  return nestedKeys.size > 0 ? nestedKeys : null;
}

/**
 * Extracts schema-declared child reference properties from a component schema once at registration.
 * Plain `type: "string"` properties that do NOT reference `Child` or `ComponentId` are excluded.
 */
export function extractComponentChildRefs(
  schema: JsonSchema,
  catalog?: CatalogDefinition,
): ComponentChildRefs {
  const singleRefs = new Set<string>();
  const listRefs = new Set<string>();
  const nestedRefs: Record<string, ReadonlySet<string>> = {};

  const { properties } = collectEffectiveProperties(schema, catalog);
  for (const [propName, propSchema] of Object.entries(properties)) {
    if (propName === "id" || propName === "component") continue;
    if (isDirectSingleChildRef(propSchema)) {
      singleRefs.add(propName);
    } else if (isDirectChildListRef(propSchema) || isComponentIdArraySchema(propSchema, catalog)) {
      listRefs.add(propName);
    } else {
      const nested = findNestedChildRefKeys(propSchema, catalog);
      if (nested) {
        listRefs.add(propName);
        nestedRefs[propName] = nested;
      }
    }
  }

  return { singleRefs, listRefs, nestedRefs };
}

export interface ExtractedChildRef {
  readonly childId: string;
  readonly pointer: string;
  readonly fieldPath: string;
  readonly viaTemplate: boolean;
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

  // Cycle detection across all nodes (even when root is absent or permissive) + depth check from root.
  const state = new Map<string, "visiting" | "visited">();

  function dfsCycle(id: string): boolean {
    state.set(id, "visiting");
    const refs = childrenMap.get(id) ?? [];
    for (const ref of refs) {
      if (!entriesById.has(ref.childId)) continue;
      const st = state.get(ref.childId);
      if (st === "visiting") {
        errors.push({
          code: "schema_invalid",
          category: "ValidationError",
          ...(surfaceId ? { surfaceId } : {}),
          pointer: ref.pointer,
          message: `Circular component reference detected: '${id}' -> '${ref.childId}' (Circular reference detected)`,
        });
        return true;
      }
      if (st !== "visited") {
        if (dfsCycle(ref.childId)) return true;
      }
    }
    state.set(id, "visited");
    return false;
  }

  if (hasRoot) {
    dfsCycle("root");
  }
  if (errors.length === 0) {
    for (const id of entriesById.keys()) {
      if (!state.has(id)) {
        if (dfsCycle(id)) break;
      }
    }
  }
  if (errors.length > 0) return errors;

  // Depth check + reachability from root (only when root exists and graph is acyclic).
  if (hasRoot) {
    const reachable = new Set<string>();
    const maxDepthMemo = new Map<string, number>();

    function walkDepth(id: string, depth: number): boolean {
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
        return true;
      }
      const prevBest = maxDepthMemo.get(id);
      if (prevBest !== undefined && prevBest >= depth) {
        return false;
      }
      maxDepthMemo.set(id, depth);
      for (const ref of childrenMap.get(id) ?? []) {
        if (!entriesById.has(ref.childId)) continue;
        if (walkDepth(ref.childId, depth + 1)) return true;
      }
      return false;
    }

    if (walkDepth("root", 0)) {
      return errors;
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
