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
  return GenUiSelect.isVisible(visibleWhen ?? null, selection);
}

/** Synchronously collects every `FilterBar` spec from `components` via Rust `gen-ui-core`. */
export function collectFilters(components: readonly ComponentInstance[]): readonly FilterSpec[] {
  return GenUiSelect.collectFilters(components) as readonly FilterSpec[];
}
