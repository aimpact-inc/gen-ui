import {
  collectFilters,
  enumerateSelections,
  visibleIds,
} from "../../core/select/index.ts";
import {
  extractComponentChildren,
  type ComponentInstance,
  type RegisteredCatalog,
  type VisibleWhenRule,
} from "../admission/index.ts";
import {
  isFilterComponent,
  resolveReportRoleSets,
  type PresentationPolicy,
} from "../presentation/index.ts";
import type { ReportError } from "./types.ts";

/** Hard ceiling on cartesian filter combinations checked by `filter_empty_container`. */
const MAX_FILTER_COMBINATIONS = 4096;

function layoutChildIdsForComponent(
  comp: ComponentInstance,
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  defaultCatalogId: string,
): string[] {
  const catId = comp["@catalogId"] ?? defaultCatalogId;
  const def = catalogs.get(catId)?.components.get(comp.component);
  if (!def) return [];
  const refs = extractComponentChildren(comp, def.childRefs, "");
  const out: string[] = [];
  for (const ref of refs) {
    if (ref.fieldPath === "citations" || ref.fieldPath.startsWith("citations[")) continue;
    out.push(ref.childId);
  }
  return out;
}

/**
 * Replaces a component's `visibleWhen` rule wholesale (ADR-068 D6):
 * never merges `filter` or `in` fields with a previous rule; `undefined` clears it.
 */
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

/**
 * Validates FilterBar declarations and `visibleWhen` references:
 * - `root` and `FilterBar` components cannot carry `visibleWhen`.
 * - A `FilterBar` cannot have any ancestor declaring `visibleWhen` (`schema_invalid`).
 * - Each mounted `FilterBar` has a unique `filterId`, unique option values, and a `defaultValue`
 *   present in its options.
 * - Every `visibleWhen.filter` names a mounted `FilterBar` and every entry in `visibleWhen.in`
 *   matches one of that filter's option values.
 */
export function validateFilterDeclarations(params: {
  readonly components: readonly ComponentInstance[];
  readonly mountedIds: ReadonlySet<string>;
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly defaultCatalogId: string;
  readonly policy: PresentationPolicy;
}): ReportError[] {
  const { components, mountedIds, catalogs, defaultCatalogId, policy } = params;
  const roles = resolveReportRoleSets(policy.reportRoles);
  const errors: ReportError[] = [];
  const filterOptionsById = new Map<string, Set<string>>();

  const byId = new Map<string, ComponentInstance>();
  for (const comp of components) {
    byId.set(comp.id, comp);
  }

  // Any layout descendant of a component declaring `visibleWhen` has a conditional ancestor.
  const hasConditionalAncestor = new Set<string>();
  const pending: string[] = [];
  for (const comp of components) {
    if (comp.visibleWhen === undefined) continue;
    for (const childId of layoutChildIdsForComponent(comp, catalogs, defaultCatalogId)) {
      if (!hasConditionalAncestor.has(childId)) {
        hasConditionalAncestor.add(childId);
        pending.push(childId);
      }
    }
  }
  while (pending.length > 0) {
    const currentId = pending.pop()!;
    const currentComp = byId.get(currentId);
    if (!currentComp) continue;
    for (const childId of layoutChildIdsForComponent(currentComp, catalogs, defaultCatalogId)) {
      if (!hasConditionalAncestor.has(childId)) {
        hasConditionalAncestor.add(childId);
        pending.push(childId);
      }
    }
  }

  for (let i = 0; i < components.length; i += 1) {
    const comp = components[i]!;
    const catId = comp["@catalogId"] ?? defaultCatalogId;

    if (comp.id === "root" && comp.visibleWhen !== undefined) {
      errors.push({
        code: "filter_invalid",
        pointer: `/components/${i}/visibleWhen`,
        message: 'Root component cannot declare "visibleWhen"',
      });
    }

    if (!isFilterComponent(catId, comp.component, roles)) continue;

    if (comp.visibleWhen !== undefined) {
      errors.push({
        code: "filter_invalid",
        pointer: `/components/${i}/visibleWhen`,
        message: `Filter component "${comp.id}" cannot declare "visibleWhen"`,
      });
    }

    if (hasConditionalAncestor.has(comp.id)) {
      errors.push({
        code: "schema_invalid",
        pointer: `/components/${i}`,
        message: `Filter component "${comp.id}" cannot have an ancestor declaring "visibleWhen"`,
      });
    }

    const filterId = comp.filterId;
    const defaultValue = comp.defaultValue;
    const options = comp.options;
    if (typeof filterId !== "string" || typeof defaultValue !== "string" || !Array.isArray(options)) {
      continue;
    }

    if (filterOptionsById.has(filterId)) {
      errors.push({
        code: "filter_invalid",
        pointer: `/components/${i}/filterId`,
        message: `Duplicate filterId "${filterId}"`,
      });
      continue;
    }

    const values = new Set<string>();
    for (let j = 0; j < options.length; j += 1) {
      const opt = options[j] as { readonly value?: unknown } | null;
      if (!opt || typeof opt.value !== "string") continue;
      if (values.has(opt.value)) {
        errors.push({
          code: "filter_invalid",
          pointer: `/components/${i}/options/${j}/value`,
          message: `Duplicate option value "${opt.value}" in filter "${filterId}"`,
        });
      } else {
        values.add(opt.value);
      }
    }

    if (!values.has(defaultValue)) {
      errors.push({
        code: "filter_invalid",
        pointer: `/components/${i}/defaultValue`,
        message: `Filter "${filterId}" defaultValue "${defaultValue}" is not listed in its options`,
      });
    }

    if (mountedIds.has(comp.id)) {
      filterOptionsById.set(filterId, values);
    }
  }

  for (let i = 0; i < components.length; i += 1) {
    const comp = components[i]!;
    const vw = comp.visibleWhen;
    if (vw === undefined) continue;
    const allowedValues = filterOptionsById.get(vw.filter);
    if (!allowedValues) {
      errors.push({
        code: "filter_invalid",
        pointer: `/components/${i}/visibleWhen/filter`,
        message: `visibleWhen.filter "${vw.filter}" does not match any mounted FilterBar`,
      });
      continue;
    }
    for (let k = 0; k < vw.in.length; k += 1) {
      const val = vw.in[k]!;
      if (!allowedValues.has(val)) {
        errors.push({
          code: "filter_invalid",
          pointer: `/components/${i}/visibleWhen/in/${k}`,
          message: `visibleWhen.in value "${val}" is not a valid option of filter "${vw.filter}"`,
        });
      }
    }
  }

  return errors;
}

/**
 * Enforces the ADR-068 D6 `filter_empty_container` Host rule through the single shared
 * S1a selector (`src/core/select/`): under every valid filter combination, every visible
 * container with children must have at least one visible non-FilterBar child.
 */
export function checkFilterEmptyContainers(params: {
  readonly components: readonly ComponentInstance[];
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly defaultCatalogId: string;
  readonly policy: PresentationPolicy;
}): ReportError[] {
  const { components, catalogs, defaultCatalogId, policy } = params;

  const filters = collectFilters(components);
  if (filters.length === 0) return [];

  let totalCombinations = 1;
  for (const filter of filters) {
    totalCombinations *= filter.values.length;
    if (totalCombinations > MAX_FILTER_COMBINATIONS) {
      return [
        {
          code: "limit_exceeded",
          pointer: "/components",
          message: `Filter combinations exceed maximum limit (${MAX_FILTER_COMBINATIONS})`,
        },
      ];
    }
  }

  const roles = resolveReportRoleSets(policy.reportRoles);
  const byId = new Map<string, ComponentInstance>();
  for (const comp of components) {
    byId.set(comp.id, comp);
  }

  const childIds = (comp: ComponentInstance): readonly string[] =>
    layoutChildIdsForComponent(comp, catalogs, defaultCatalogId);

  const selections = enumerateSelections(filters);
  for (const selection of selections) {
    const shown = visibleIds(components, selection, childIds, "root");
    for (let i = 0; i < components.length; i += 1) {
      const comp = components[i]!;
      if (!shown.has(comp.id)) continue;
      const children = childIds(comp);
      if (children.length === 0) continue;

      const hasVisibleContentChild = children.some((childId) => {
        if (!shown.has(childId)) return false;
        const childComp = byId.get(childId);
        if (!childComp) return false;
        const childCatId = childComp["@catalogId"] ?? defaultCatalogId;
        return !isFilterComponent(childCatId, childComp.component, roles);
      });

      if (!hasVisibleContentChild) {
        return [
          {
            code: "filter_empty_container",
            pointer: `/components/${i}`,
            message: `Container "${comp.id}" has no visible children under filter selection ${JSON.stringify(selection)}`,
          },
        ];
      }
    }
  }

  return [];
}
