import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  collectFilters,
  enumerateSelections,
  filterValueOf,
  isVisible,
  selectionOf,
  visibleIds,
  type SelectComponent,
  type VisibleWhen,
} from "../../../src/core/select/index.ts";
import { validateValueAgainstSchema, type JsonSchema } from "../../../packages/host/src/index.ts";
import { ReaderStateStore } from "../../../src/reader-state/index.ts";
import type {
  ReaderStateVector,
  VectorSuiteDoc,
  VisibleWhenSelectVector,
} from "../../host/admission/semantic-vectors.ts";

const components: SelectComponent[] = [
  { id: "root", component: "Column", children: ["period", "region", "q", "y"] },
  {
    id: "period",
    component: "FilterBar",
    filterId: "period",
    label: "Period",
    defaultValue: "year",
    options: [{ label: "Quarter", value: "quarter" }, { label: "Year", value: "year" }],
  },
  {
    id: "region",
    component: "FilterBar",
    filterId: "region",
    label: "Region",
    defaultValue: "all",
    options: [{ label: "All", value: "all" }],
  },
  { id: "q", component: "Text", text: "Q", visibleWhen: { filter: "period", in: ["quarter"] } },
  { id: "y", component: "Text", text: "Y", visibleWhen: { filter: "period", in: ["year"] } },
];

test("isVisible: no rule shows, a selected value in the rule shows, others hide", () => {
  assert.equal(isVisible(undefined, {}), true);
  assert.equal(isVisible({ filter: "period", in: ["quarter"] }, { period: "quarter" }), true);
  assert.equal(isVisible({ filter: "period", in: ["quarter"] }, { period: "year" }), false);
});

test("isVisible: a rule on a filter with no selected value hides", () => {
  assert.equal(isVisible({ filter: "period", in: ["quarter"] }, { region: "all" }), false);
});

test("visibleIds hides a child whose own rule holds when its parent is hidden", () => {
  const tree: SelectComponent[] = [
    { id: "root", component: "Column", children: ["period", "quarterly"] },
    ...components.filter((component) => component.id === "period"),
    { id: "quarterly", component: "Card", child: "inner", visibleWhen: { filter: "period", in: ["quarter"] } },
    { id: "inner", component: "Column", children: ["note"] },
    { id: "note", component: "Text", text: "N", visibleWhen: { filter: "period", in: ["quarter", "year"] } },
  ];
  const childIds = (component: SelectComponent): readonly string[] =>
    typeof component.child === "string" ? [component.child] : ((component.children as string[] | undefined) ?? []);
  assert.deepEqual([...visibleIds(tree, { period: "year" }, childIds)].sort(), ["period", "root"]);
  assert.deepEqual(
    [...visibleIds(tree, { period: "quarter" }, childIds)].sort(),
    ["inner", "note", "period", "quarterly", "root"],
  );
});

test("collectFilters reads every FilterBar in order", () => {
  assert.deepEqual(collectFilters(components), [
    { filterId: "period", defaultValue: "year", values: ["quarter", "year"] },
    { filterId: "region", defaultValue: "all", values: ["all"] },
  ]);
});

test("enumerateSelections yields every combination, and one empty selection without filters", () => {
  assert.deepEqual(enumerateSelections(collectFilters(components)), [
    { period: "quarter", region: "all" },
    { period: "year", region: "all" },
  ]);
  assert.deepEqual(enumerateSelections([]), [{}]);
});

/** A selection has no prototype, so a filter id never collides with an Object.prototype key. */
const bare = (entries: Record<string, string>) => Object.assign(Object.create(null), entries);

test("selectionOf keeps a stored value that is still an option and falls back to the default otherwise", () => {
  const stored: Record<string, unknown> = { period: "quarter", region: "emea" };
  assert.deepEqual(selectionOf(components, (id) => stored[id]), bare({ period: "quarter", region: "all" }));
  assert.deepEqual(selectionOf(components, () => undefined), bare({ period: "year", region: "all" }));
});

test("a literal __proto__ filter id selects and shows its branch like any other id", () => {
  const surface: SelectComponent[] = [
    { id: "root", component: "Column", children: ["bar", "t"] },
    { id: "bar", component: "FilterBar", filterId: "__proto__", label: "P", defaultValue: "annual", options: [{ label: "A", value: "annual" }] },
    { id: "t", component: "Text", text: "T", visibleWhen: { filter: "__proto__", in: ["annual"] } },
  ];
  const selection = selectionOf(surface, () => undefined);
  assert.equal(isVisible({ filter: "__proto__", in: ["annual"] }, selection), true);
  assert.equal(isVisible({ filter: "constructor", in: ["annual"] }, selection), false);
});

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const visibleWhenSchema = JSON.parse(
  readFileSync(resolve(REPO_ROOT, "schemas/visible-when.json"), "utf8"),
) as JsonSchema;

function childIdsOf(component: SelectComponent): readonly string[] {
  const out: string[] = [];
  if (typeof component.child === "string") out.push(component.child);
  if (Array.isArray(component.children)) {
    for (const id of component.children) if (typeof id === "string") out.push(id);
  }
  if (Array.isArray(component.tabs)) {
    for (const tab of component.tabs as readonly { child?: unknown }[]) {
      if (tab && typeof tab.child === "string") out.push(tab.child);
    }
  }
  return out;
}

const selectVectorSuite = JSON.parse(
  readFileSync(resolve(REPO_ROOT, "conformance/vectors/visible-when-select.json"), "utf8"),
) as VectorSuiteDoc;

for (const rawVec of selectVectorSuite.vectors) {
  const vec = rawVec as VisibleWhenSelectVector;
  test(`conformance vector: ${vec.id}`, () => {
    if (vec.operation === "is_visible") {
      assert.equal(
        isVisible((vec.visible_when ?? undefined) as VisibleWhen | undefined, vec.selection ?? {}),
        vec.expect_bool,
      );
    } else if (vec.operation === "visible_ids") {
      assert.deepEqual(
        [...visibleIds(vec.components ?? [], vec.selection ?? {}, childIdsOf, vec.root_id ?? "root")].sort(),
        vec.expect_ids,
      );
    } else if (vec.operation === "collect_filters") {
      assert.deepEqual(
        collectFilters(vec.components ?? []).map((f) => ({
          filter_id: f.filterId,
          default_value: f.defaultValue,
          values: f.values,
        })),
        vec.expect_filters,
      );
    } else if (vec.operation === "selection_of") {
      const stored = vec.stored ?? {};
      const sel = selectionOf(vec.components ?? [], (id) =>
        Object.hasOwn(stored, id) ? stored[id] : undefined,
      );
      assert.deepEqual(Object.fromEntries(Object.entries(sel)), vec.expect_selection);
    } else if (vec.operation === "enumerate_selections") {
      assert.deepEqual(enumerateSelections(collectFilters(vec.components ?? [])), vec.expect_selections);
    } else if (vec.operation === "validate_schema") {
      const errs = validateValueAgainstSchema(vec.visible_when, visibleWhenSchema);
      assert.equal(errs.length === 0, vec.expect?.ok);
    } else {
      assert.fail(`Unhandled visible_when_select operation: ${String(vec.operation)}`);
    }
  });
}

const readerStateVectorSuite = JSON.parse(
  readFileSync(resolve(REPO_ROOT, "conformance/vectors/reader-state.json"), "utf8"),
) as VectorSuiteDoc;

for (const rawVec of readerStateVectorSuite.vectors) {
  const vec = rawVec as ReaderStateVector;
  test(`conformance vector: ${vec.id}`, () => {
    const store = new ReaderStateStore();
    for (const step of vec.steps) {
      if (step.op === "set_component") {
        store.set(step.bot_id, step.item_key, step.component_id, step.value);
      } else if (step.op === "get_component") {
        const val = store.get(step.bot_id, step.item_key, step.component_id);
        if (step.expect_absent) assert.equal(val, undefined);
        else assert.deepEqual(val, step.expect_value);
      } else if (step.op === "revalidate_rev") {
        const byId = new Map<string, Record<string, unknown>>();
        for (const comp of step.components) {
          if (typeof comp.id === "string") byId.set(comp.id, comp);
        }
        store.revalidate(step.bot_id, step.item_key, (componentId, value) => {
          const comp = byId.get(componentId);
          if (!comp) return undefined;
          if (comp.component === "Tabs") {
            return typeof value === "number" &&
              Number.isInteger(value) &&
              value >= 0 &&
              Array.isArray(comp.tabs) &&
              value < comp.tabs.length
              ? value
              : undefined;
          }
          if (comp.component === "FilterBar") {
            return filterValueOf(comp as unknown as SelectComponent, value) === value ? value : undefined;
          }
          if (comp.component === "Confirm") return value;
          return undefined;
        });
      } else if (step.op === "set_ui_draft") {
        store.setUiDraft(step.bot_id, step.item_key, step.rev, step.ui);
      } else if (step.op === "get_ui_draft") {
        const draft = store.uiDraft(step.bot_id, step.item_key, step.rev);
        if (step.expect_absent) assert.equal(draft, undefined);
        else assert.deepEqual(draft, step.expect_value);
      }
    }
  });
}
