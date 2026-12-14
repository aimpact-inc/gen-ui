import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { collectFilters, enumerateSelections, isVisible, selectionOf, visibleIds, type SelectComponent } from "../../../src/core/select/index.ts";
import {
  executeReaderStateVector,
  executeVisibleWhenVector,
  type ReaderStateVector,
  type VectorSuiteDocument,
  type VisibleWhenSelectVector,
} from "../../host/admission/semantic-vectors.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const loadJson = (rel: string) => JSON.parse(readFileSync(resolve(REPO_ROOT, rel), "utf8"));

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

// Shared cross-language conformance vectors (Issue #62 / P0)
const catalogFixtures = {
  standard: loadJson("catalogs/standard/catalog.json"),
};

const visibleWhenSuite: VectorSuiteDocument = loadJson("conformance/vectors/visible_when.json");
for (const vector of visibleWhenSuite.vectors) {
  assert.equal(vector.kind, "visible_when_select");
  test(`conformance/vectors/visible_when.json#${vector.id}`, () => {
    executeVisibleWhenVector(vector as VisibleWhenSelectVector, catalogFixtures);
  });
}

const readerStateSuite: VectorSuiteDocument = loadJson("conformance/vectors/reader_state.json");
for (const vector of readerStateSuite.vectors) {
  assert.equal(vector.kind, "reader_state");
  test(`conformance/vectors/reader_state.json#${vector.id}`, () => {
    executeReaderStateVector(vector as ReaderStateVector);
  });
}
