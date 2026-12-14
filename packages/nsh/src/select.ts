import { GenUiSelect, type ReaderStateStore } from "nsh-gen-ui/native";
import type { ComponentInstance } from "./types.ts";

export interface FilterSpec {
  readonly filterId: string;
  readonly defaultValue: string;
  readonly values: readonly string[];
}

export type FilterSelection = Readonly<Record<string, string>>;

export interface VisibleWhen {
  readonly filter: string;
  readonly in: readonly string[];
}

/** An admitted A2UI component instance with optional `visibleWhen` filter rule. */
export interface SelectComponent {
  readonly id: string;
  readonly component: string;
  readonly visibleWhen?: VisibleWhen;
  readonly [prop: string]: unknown;
}

function pairsToSelection(pairs: readonly (readonly [string, string])[]): FilterSelection {
  // Filter IDs are model-written literals: a null-prototype object + defineProperty keeps
  // `"__proto__"` as an ordinary own key without touching `Object.prototype`.
  const selection: Record<string, string> = Object.create(null);
  for (const [key, value] of pairs) {
    Object.defineProperty(selection, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return selection;
}

function selectionToPairs(selection: FilterSelection): Array<[string, unknown]> {
  return Object.entries(selection);
}

/**
 * Synchronously resolves the active filter selection map (`{ [filterId]: value }`) through
 * Rust `gen-ui-core::visibility`. Pass `store = null` for the surface's default selection
 * (used by report PDF/print exporters).
 */
export function filterSelection(
  store: ReaderStateStore | null | undefined,
  botId: string,
  itemKey: string,
  components: readonly ComponentInstance[],
): FilterSelection {
  return GenUiSelect.filterSelection(store ? store.id() : null, botId, itemKey, components) as FilterSelection;
}

/**
 * Synchronously returns the visible component IDs from `rootId` (default `"root"`) using
 * Rust `gen-ui-core::visibility` — matching `<GenUiSurface>` identically for print/PDF export.
 */
export function selectVisibleIds(
  store: ReaderStateStore | null | undefined,
  botId: string,
  itemKey: string,
  components: readonly ComponentInstance[],
  rootId = "root",
): readonly string[] {
  return GenUiSelect.selectVisibleIds(store ? store.id() : null, botId, itemKey, components, rootId);
}

/** Synchronously evaluates one `visibleWhen` rule against `selection` via Rust `gen-ui-core`. */
export function isVisible(visibleWhen: VisibleWhen | undefined, selection: FilterSelection): boolean {
  return GenUiSelect.isVisible(visibleWhen ?? null, selectionToPairs(selection));
}

/** Synchronously collects every `FilterBar` spec from `components` via Rust `gen-ui-core`. */
export function collectFilters(components: readonly ComponentInstance[]): readonly FilterSpec[] {
  return GenUiSelect.collectFilters(components) as readonly FilterSpec[];
}

/**
 * Returns the active value a `FilterBar` holds: the reader's `stored` choice while it is still
 * one of the bar's option values, else the bar's `defaultValue`.
 */
export function filterValueOf(bar: ComponentInstance, stored: unknown): string {
  return GenUiSelect.filterValueOf(bar, stored === undefined ? null : stored);
}

/**
 * Computes the current filter selection of a surface as a null-prototype map (`__proto__`-safe),
 * using `stored(componentId)` to look up the reader's choice for each `FilterBar`.
 */
export function selectionOf(
  components: readonly ComponentInstance[],
  stored: (componentId: string) => unknown,
): FilterSelection {
  const storedEntries: Array<[string, unknown]> = [];
  for (const component of components) {
    if (component.component !== "FilterBar") continue;
    const value = stored(component.id);
    if (value !== undefined) {
      storedEntries.push([component.id, value]);
    }
  }
  const pairs = GenUiSelect.selectionOf(components, storedEntries) as readonly (readonly [string, string])[];
  return pairsToSelection(pairs);
}

/**
 * Computes the `Set` of component IDs visible from `rootId` (default `"root"`) under `selection`.
 *
 * When `childIds` is provided, uses it to walk each component's children; otherwise delegates to
 * Rust `gen_ui_core::visibility::default_child_ids`.
 */
export function visibleIds<T extends ComponentInstance = SelectComponent>(
  components: readonly T[],
  selection: FilterSelection,
  childIds?: (component: T) => readonly string[],
  rootId = "root",
): Set<string> {
  let childIdsEntries: Array<[string, readonly string[]]> | null = null;
  if (childIds !== undefined) {
    childIdsEntries = components.map((component) => [component.id, [...childIds(component)]]);
  }
  const ids = GenUiSelect.visibleIds(components, selectionToPairs(selection), childIdsEntries, rootId);
  return new Set(ids);
}

/** Enumerates every Cartesian combination of filter values as `__proto__`-safe `FilterSelection`s. */
export function enumerateSelections(filters: readonly FilterSpec[]): FilterSelection[] {
  const combos = GenUiSelect.enumerateSelections(filters) as readonly (readonly (readonly [string, string])[])[];
  return combos.map(pairsToSelection);
}
