// The one filter rule of ADR-068 D6. The renderer, the Host's filter_empty_container
// check and app print hooks all call this module, so it stays UI-free and imports
// nothing from NSH, the DOM or Node: the Host runs it in workerd.

/** The literal value of a `visibleWhen` prop (schemas/visible-when.json). */
export interface VisibleWhen {
  readonly filter: string;
  readonly in: readonly string[];
}

/** One FilterBar of a surface. */
export interface FilterSpec {
  readonly filterId: string;
  readonly defaultValue: string;
  readonly values: readonly string[];
}

/** The selected value of each filter, keyed by `filterId`. */
export type FilterSelection = Readonly<Record<string, string>>;

/** An admitted A2UI component instance. Props were validated against the catalog. */
export interface SelectComponent {
  readonly id: string;
  readonly component: string;
  readonly visibleWhen?: VisibleWhen;
  readonly [prop: string]: unknown;
}

/**
 * Whether a component shows under `selection`. No `visibleWhen` always shows. A rule
 * whose filter has no selected value hides the component: a missing filter never
 * reveals a branch.
 */
export function isVisible(visibleWhen: VisibleWhen | undefined, selection: FilterSelection): boolean {
  if (visibleWhen === undefined) return true;
  const selected = Object.hasOwn(selection, visibleWhen.filter) ? selection[visibleWhen.filter] : undefined;
  return selected !== undefined && visibleWhen.in.includes(selected);
}

/**
 * The ids of the components that show under `selection`: a component shows when its own
 * rule holds and its parent shows. `childIds` returns a component's child ids (for a
 * template child, the template's `componentId`); the caller knows its catalogs' slots.
 */
export function visibleIds(
  components: readonly SelectComponent[],
  selection: FilterSelection,
  childIds: (component: SelectComponent) => readonly string[],
  rootId = "root",
): Set<string> {
  const byId = new Map(components.map((component) => [component.id, component]));
  const visible = new Set<string>();
  const pending = [rootId];
  while (pending.length > 0) {
    const component = byId.get(pending.pop()!);
    if (component === undefined || visible.has(component.id)) continue;
    if (!isVisible(component.visibleWhen, selection)) continue;
    visible.add(component.id);
    // One push per id: spreading a very wide child list into one call throws a RangeError.
    for (const id of childIds(component)) pending.push(id);
  }
  return visible;
}

/** The FilterBars of a surface, in component order. */
export function collectFilters(components: readonly SelectComponent[]): FilterSpec[] {
  const filters: FilterSpec[] = [];
  for (const component of components) {
    if (component.component !== "FilterBar") continue;
    const props = component as unknown as {
      readonly filterId: string;
      readonly defaultValue: string;
      readonly options: readonly { readonly value: string }[];
    };
    filters.push({
      filterId: props.filterId,
      defaultValue: props.defaultValue,
      values: props.options.map((option) => option.value),
    });
  }
  return filters;
}

/**
 * The value a FilterBar holds: the reader's stored choice while it is still one of the bar's options,
 * else the bar's `defaultValue`. Rendering, reader-state revalidation and print use this one rule.
 */
export function filterValueOf(bar: SelectComponent, stored: unknown): string {
  const props = bar as unknown as { readonly defaultValue: string; readonly options: readonly { readonly value: string }[] };
  return typeof stored === "string" && props.options.some((option) => option.value === stored) ? stored : props.defaultValue;
}

/** The current selection of a surface: each FilterBar's value, `stored` giving the reader's choice by component id. */
export function selectionOf(components: readonly SelectComponent[], stored: (componentId: string) => unknown): FilterSelection {
  // Filter ids are model-written literals: with no prototype, `__proto__` is an ordinary key.
  const selection: Record<string, string> = Object.create(null);
  for (const component of components) {
    if (component.component !== "FilterBar") continue;
    selection[(component as unknown as { readonly filterId: string }).filterId] = filterValueOf(component, stored(component.id));
  }
  return selection;
}

/** Every combination of filter values, for checks that must hold under any selection. */
export function enumerateSelections(filters: readonly FilterSpec[]): FilterSelection[] {
  let selections: Record<string, string>[] = [{}];
  for (const filter of filters) {
    const next: Record<string, string>[] = [];
    for (const selection of selections) {
      for (const value of filter.values) next.push({ ...selection, [filter.filterId]: value });
    }
    selections = next;
  }
  return selections;
}
