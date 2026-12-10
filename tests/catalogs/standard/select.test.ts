import assert from "node:assert/strict";
import { test } from "node:test";
import { collectFilters, enumerateSelections, isVisible, type SelectComponent } from "../../../src/core/select/index.ts";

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
