import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkPropNames, checkVisibleWhenCopy, type CatalogDocument } from "../../../testkit/catalog-checks.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const load = (path: string) => JSON.parse(readFileSync(resolve(ROOT, path), "utf8"));

const standard: CatalogDocument & Record<string, unknown> = load("catalogs/standard/catalog.json");
const published = load("schemas/visible-when.json");
const catalogDefinition = load("node_modules/.gen-ui-upstream/a2ui/specification/v1_0/json/catalog_definition.json");

test("standard catalog passes the catalog checks", () => {
  assert.deepEqual(checkVisibleWhenCopy(standard, published), []);
  assert.deepEqual(checkPropNames([standard]), []);
});

test("standard catalog lists the ADR-068 D4 components", () => {
  assert.equal(standard.catalogId, "aimpact-inc/gen-ui/standard/v1");
  assert.deepEqual(Object.keys(standard.components).sort(), [
    "AudioPlayer", "Badge", "Callout", "Card", "ChoicePicker", "Column", "Confirm", "FilterBar",
    "Form", "Image", "KeyValue", "Link", "List", "MetricTile", "Narrative", "Progress", "Row",
    "Status", "Table", "Tabs", "Text", "TextField", "UpgradeRequired", "Video",
  ]);
  const anyComponent = (standard.$defs as { anyComponent: { oneOf: { $ref: string }[] } }).anyComponent;
  assert.deepEqual(
    anyComponent.oneOf.map((entry) => entry.$ref),
    Object.keys(standard.components).map((name) => `#/components/${name}`),
  );
});

test("standard catalog uses only A2UI catalog keys and the com_aimpact_genui extension", () => {
  const allowed = Object.keys(catalogDefinition.properties);
  for (const key of Object.keys(standard)) assert.ok(allowed.includes(key), `top-level key ${key}`);
  for (const [name, definition] of Object.entries(standard.components)) {
    const extensions = (definition as { metadata?: { extensions?: object } }).metadata?.extensions ?? {};
    assert.deepEqual(Object.keys(extensions).filter((key) => key !== "com_aimpact_genui"), [], name);
  }
});

test("only body text is markdown-subset and no standard component is Host-bound", () => {
  const declarations = Object.fromEntries(
    Object.entries(standard.components).flatMap(([name, definition]) => {
      const declaration = (definition as { metadata?: { extensions?: { com_aimpact_genui?: object } } }).metadata
        ?.extensions?.com_aimpact_genui;
      return declaration === undefined ? [] : [[name, declaration]];
    }),
  );
  const body = { textFormat: { text: "markdown-subset" } };
  assert.deepEqual(declarations, { Text: body, Narrative: body, Callout: body });
});

test("test kit accepts the valid fixture next to the standard catalog", () => {
  const valid = load("testkit/fixtures/valid.catalog.json");
  assert.deepEqual(checkVisibleWhenCopy(valid, published), []);
  assert.deepEqual(checkPropNames([standard, valid]), []);
});

test("test kit fails each broken fixture on its own check", () => {
  const block = "example.org/testkit-example/v1#/components/ExampleBlock/properties";
  const cases: [string, [string, string][]][] = [
    ["visible-when-description", [["visible-when-copy", "/$defs/VisibleWhen"]]],
    // The extra key also gives its visibleWhen a different resolved type from the standard's.
    ["visible-when-extra-key", [["visible-when-copy", "/$defs/VisibleWhen"], ["prop-name", `${block}/visibleWhen`]]],
    [
      "visible-when-inline",
      [
        ["visible-when-copy", "/components/ExampleBlock/properties/visibleWhen"],
        ["prop-name", `${block}/visibleWhen`],
      ],
    ],
    // A reference that resolves to nothing has no type in common with the standard's.
    ["visible-when-missing-def", [["visible-when-copy", "/$defs/VisibleWhen"], ["prop-name", `${block}/visibleWhen`]]],
    ["prop-name-conflict", [["prop-name", "example.org/testkit-example/v1#/components/ExampleReport/properties/layout"]]],
    ["prop-name-standard-conflict", [["prop-name", `${block}/title`]]],
  ];
  for (const [fixture, expected] of cases) {
    const catalog = load(`testkit/fixtures/broken/${fixture}.catalog.json`);
    const findings = [...checkVisibleWhenCopy(catalog, published), ...checkPropNames([standard, catalog])];
    assert.deepEqual(
      findings.map((finding) => [finding.check, finding.pointer]),
      expected,
      fixture,
    );
  }
});

test("checkPropNames compares what a catalog-local $ref resolves to, not its spelling", () => {
  const valid = load("testkit/fixtures/valid.catalog.json");
  const conflict = load("testkit/fixtures/broken/prop-ref-conflict.catalog.json");
  assert.deepEqual(
    checkPropNames([standard, valid, conflict]).map((finding) => [finding.check, finding.pointer]),
    [["prop-name", "example.org/testkit-other/v1#/components/ExampleBlock/properties/captionValue"]],
  );
});

test("checkPropNames reads default, const and enum as literal JSON, never as schema references", () => {
  const withDefault = (catalogId: string, target: object, literal: object) => ({
    catalogId,
    components: { Example: { properties: { source: { type: "object", default: literal, enum: [literal] } } } },
    $defs: { Target: target },
  });
  // A $ref-shaped literal is data: no resolution, so a malformed pointer cannot throw.
  assert.deepEqual(checkPropNames([withDefault("example.org/a/v1", { type: "string" }, { $ref: "#/%" })]), []);
  // The same literal in two catalogs is the same value, whatever each catalog's $defs hold.
  const literal = { $ref: "#/$defs/Target" };
  assert.deepEqual(
    checkPropNames([withDefault("example.org/a/v1", { type: "string" }, literal), withDefault("example.org/b/v1", { type: "number" }, literal)]),
    [],
  );
});
