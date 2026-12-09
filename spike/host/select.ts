import type { AdmissionError, ComponentInstance, VisibleWhenRule } from "./types.ts";

export interface FilterSpec {
  readonly filterId: string;
  readonly defaultValue: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
}

export type FilterSelection = Readonly<Record<string, string>>;

/** Single visibility rule shared by validation, rendering and print (ADR-068 D6). */
export function isVisibleForSelection(
  visibleWhen: VisibleWhenRule | undefined,
  selection: FilterSelection,
): boolean {
  if (!visibleWhen) return true;
  const active = selection[visibleWhen.filter];
  if (active === undefined) return false;
  return visibleWhen.in.includes(active);
}

/** Collects FilterBar declarations from a component list. */
export function collectFilterSpecs(components: readonly ComponentInstance[]): FilterSpec[] {
  const specs: FilterSpec[] = [];
  for (const comp of components) {
    if (comp.component !== "FilterBar") continue;
    const filterId = comp.filterId;
    const defaultValue = comp.defaultValue;
    const options = comp.options;
    if (typeof filterId === "string" && typeof defaultValue === "string" && Array.isArray(options)) {
      specs.push({
        filterId,
        defaultValue,
        options: options as { value: string; label: string }[],
      });
    }
  }
  return specs;
}

/** Revalidates reader filter values against a new revision's FilterBar specs (ADR-068 D2/D6). */
export function revalidateFilterSelection(
  previous: FilterSelection,
  specs: readonly FilterSpec[],
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const spec of specs) {
    const prev = previous[spec.filterId];
    const stillValid = prev !== undefined && spec.options.some((opt) => opt.value === prev);
    next[spec.filterId] = stillValid ? prev : spec.defaultValue;
  }
  return next;
}

function directChildIds(comp: ComponentInstance): string[] {
  const ids: string[] = [];
  if (typeof comp.child === "string") {
    ids.push(comp.child);
  }
  if (Array.isArray(comp.children)) {
    for (const id of comp.children) {
      if (typeof id === "string") ids.push(id);
    }
  }
  if (Array.isArray(comp.tabs)) {
    for (const tab of comp.tabs) {
      if (tab && typeof tab === "object" && typeof (tab as { child?: unknown }).child === "string") {
        ids.push((tab as { child: string }).child);
      }
    }
  }
  return ids;
}

function enumerateCombinations(specs: readonly FilterSpec[]): FilterSelection[] {
  if (specs.length === 0) return [{}];
  let combos: Record<string, string>[] = [{}];
  for (const spec of specs) {
    const next: Record<string, string>[] = [];
    for (const combo of combos) {
      for (const opt of spec.options) {
        next.push({ ...combo, [spec.filterId]: opt.value });
      }
    }
    combos = next;
  }
  return combos;
}

const CONTAINER_TYPES = new Set(["Column", "Row", "Card", "List", "Tabs"]);

/**
 * Checks that every visible container has at least one visible child under every valid filter
 * combination (`filter_empty_container`, ADR-068 D6).
 */
export function checkFilterEmptyContainers(components: readonly ComponentInstance[]): AdmissionError[] {
  const specs = collectFilterSpecs(components);
  if (specs.length === 0) return [];

  const byId = new Map<string, { index: number; comp: ComponentInstance }>();
  components.forEach((comp, index) => byId.set(comp.id, { index, comp }));

  const errors: AdmissionError[] = [];
  const combos = enumerateCombinations(specs);

  for (const combo of combos) {
    for (let i = 0; i < components.length; i += 1) {
      const comp = components[i]!;
      if (!CONTAINER_TYPES.has(comp.component)) continue;
      if (!isVisibleForSelection(comp.visibleWhen, combo)) continue;
      const children = directChildIds(comp);
      if (children.length === 0) continue;
      const hasVisibleChild = children.some((childId) => {
        const entry = byId.get(childId);
        if (!entry) return false;
        return isVisibleForSelection(entry.comp.visibleWhen, combo);
      });
      if (!hasVisibleChild) {
        errors.push({
          code: "filter_empty_container",
          pointer: `/components/${i}`,
          message: `Container "${comp.id}" has no visible children under filter selection ${JSON.stringify(combo)}`,
        });
        return errors;
      }
    }
  }

  return errors;
}
