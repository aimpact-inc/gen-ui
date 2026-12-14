import assert from "node:assert/strict";
import esbuild from "esbuild";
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

test("the gen-ui and standard catalog bundles never name openUrl", async () => {
  // A consumer's release-isolation check lets only its own link module name `openUrl`; any identifier or string
  // `openUrl` in a gen-ui chunk fails its bundle.
  const built = await esbuild.build({
    entryPoints: ["packages/nsh/src/index.ts", "packages/nsh/src/standard.tsx"],
    absWorkingDir: ROOT,
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    outdir: "out",
    external: ["nsh", "nsh/*", "nsh-gen-ui/native"],
    jsx: "preserve",
    legalComments: "none",
  });
  for (const file of built.outputFiles) assert.doesNotMatch(file.text, /\bopenUrl\b/, file.path);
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

test("checkPropNames records the known S0 fin-ui fixture drift against the standard catalog", () => {
  const finUi: CatalogDocument = load("fixtures/catalogs/fin-ui/catalog.json");
  const findings = checkPropNames([standard, finUi]);
  const pointers = findings.map((finding) => [finding.check, finding.pointer]);
  assert.deepEqual(pointers, [
    ["prop-name", "aimpact-inc/fin-ui/v1#/components/KpiStrip/properties/visibleWhen"],
    ["prop-name", "aimpact-inc/fin-ui/v1#/components/KpiStrip/properties/title"],
  ]);
});

test("test kit fails each broken fixture on its own check", () => {
  const block = "example.org/testkit-example/v1#/components/ExampleBlock/properties";
  const cases: [string, [string, string][]][] = [
    ["visible-when-description", [["visible-when-copy", "/$defs/VisibleWhen"]]],
    // The extra key also gives its visibleWhen a different resolved type from the standard's.
    ["visible-when-extra-key", [["visible-when-copy", "/$defs/VisibleWhen"], ["prop-name", `${block}/visibleWhen`]]],
    // Inlining visibleWhen keeps the same resolved type, so only visible-when-copy fails.
    ["visible-when-inline", [["visible-when-copy", "/components/ExampleBlock/properties/visibleWhen"]]],
    // A dangling local $ref fails both visible-when-copy and prop-name.
    ["visible-when-missing-def", [["visible-when-copy", "/$defs/VisibleWhen"], ["prop-name", `${block}/visibleWhen`]]],
    ["prop-name-conflict", [["prop-name", "example.org/testkit-example/v1#/components/ExampleReport/properties/layout"]]],
    ["prop-name-standard-conflict", [["prop-name", `${block}/title`]]],
    ["prop-name-text-format", [["prop-name", `${block}/text`]]],
    [
      "prop-name-unsupported-keyword",
      [
        ["prop-name", `${block}/source`],
        ["prop-name", "example.org/testkit-example/v1#/components/ExampleDetail/properties/source"],
      ],
    ],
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

test("checkPropNames resolves catalog-local $ref against each declaring catalog root", () => {
  const conflict: CatalogDocument = load("testkit/fixtures/broken/prop-name-ref-conflict.catalog.json");
  assert.deepEqual(checkVisibleWhenCopy(conflict, published), []);
  const stringCaption: CatalogDocument = {
    catalogId: "example.org/testkit-string-caption/v1",
    components: {
      ExampleBlock: {
        type: "object",
        properties: {
          component: { const: "ExampleBlock" },
          captionValue: { $ref: "#/$defs/CaptionValue" },
        },
      },
    },
    $defs: { CaptionValue: { type: "string", minLength: 1 } },
  };
  assert.deepEqual(
    checkPropNames([standard, stringCaption, conflict]).map((finding) => [finding.check, finding.pointer]),
    [["prop-name", "example.org/testkit-other/v1#/components/ExampleBlock/properties/captionValue"]],
  );

  // Local $ref equals an identical inline schema, and matching recursive $ref cycles agree across different $defs names.
  const refTitle: CatalogDocument = {
    catalogId: "example.org/testkit-ref-inline/v1",
    components: {
      CardCopy: {
        type: "object",
        properties: {
          component: { const: "CardCopy" },
          title: { $ref: "#/$defs/Title", description: "Resolved local ref with annotation." },
          node: { $ref: "#/$defs/NodeA" },
        },
      },
    },
    $defs: {
      Title: { type: "string", minLength: 1 },
      NodeA: { type: "object", properties: { next: { $ref: "#/$defs/NodeA" } } },
    },
  };
  const cycleMatch: CatalogDocument = {
    catalogId: "example.org/testkit-cycle-match/v1",
    components: {
      Other: {
        type: "object",
        properties: {
          component: { const: "Other" },
          node: { $ref: "#/$defs/NodeB" },
        },
      },
    },
    $defs: {
      NodeB: { type: "object", properties: { next: { $ref: "#/$defs/NodeB" } } },
    },
  };
  assert.deepEqual(checkPropNames([standard, refTitle, cycleMatch]), []);
});

test("checkPropNames compares default, const and enum as literal JSON without resolving inside them", () => {
  const withLiteral = (
    catalogId: string,
    target: Record<string, string>,
    literal: Record<string, string>,
  ): CatalogDocument => ({
    catalogId,
    components: {
      Example: {
        properties: {
          sourceDefault: { type: "object", default: literal },
          sourceConst: { type: "object", const: literal },
          sourceEnum: { type: "object", enum: [literal] },
        },
      },
    },
    $defs: { Target: target },
  });

  // A $ref-shaped literal with a malformed pointer neither throws nor resolves across default, const and enum.
  assert.deepEqual(checkPropNames([withLiteral("example.org/a/v1", { type: "string" }, { $ref: "#/%" })]), []);

  // Identical literal defaults, consts and enums across catalogs with different unrelated $defs report nothing.
  const literal = { $ref: "#/$defs/Target" };
  assert.deepEqual(
    checkPropNames([
      withLiteral("example.org/a/v1", { type: "string" }, literal),
      withLiteral("example.org/b/v1", { type: "number" }, literal),
    ]),
    [],
  );

  // Distinct literal values for default, const and enum each report a conflict, even when $ref-shaped targets match.
  assert.deepEqual(
    checkPropNames([
      {
        catalogId: "example.org/a/v1",
        components: {
          Example: {
            properties: {
              sourceDefault: { type: "object", default: { $ref: "#/$defs/A" } },
              sourceConst: { type: "object", const: { $ref: "#/$defs/A" } },
              sourceEnum: { type: "object", enum: [{ $ref: "#/$defs/A" }] },
            },
          },
        },
        $defs: { A: { type: "string" }, B: { type: "string" } },
      },
      {
        catalogId: "example.org/b/v1",
        components: {
          Example: {
            properties: {
              sourceDefault: { type: "object", default: { $ref: "#/$defs/B" } },
              sourceConst: { type: "object", const: { $ref: "#/$defs/B" } },
              sourceEnum: { type: "object", enum: [{ $ref: "#/$defs/B" }] },
            },
          },
        },
        $defs: { A: { type: "string" }, B: { type: "string" } },
      },
    ]).map((finding) => [finding.check, finding.pointer]),
    [
      ["prop-name", "example.org/b/v1#/components/Example/properties/sourceDefault"],
      ["prop-name", "example.org/b/v1#/components/Example/properties/sourceConst"],
      ["prop-name", "example.org/b/v1#/components/Example/properties/sourceEnum"],
    ],
  );

  // Under `properties`, instance property names "default", "const" and "enum" ARE schema positions and resolve $ref.
  const withPropNamedLikeLiteral = (catalogId: string, target: Record<string, string>): CatalogDocument => ({
    catalogId,
    components: {
      Example: {
        properties: {
          config: {
            type: "object",
            properties: {
              default: { $ref: "#/$defs/Target" },
              const: { $ref: "#/$defs/Target" },
              enum: { $ref: "#/$defs/Target" },
            },
          },
        },
      },
    },
    $defs: { Target: target },
  });
  assert.deepEqual(
    checkPropNames([
      withPropNamedLikeLiteral("example.org/a/v1", { type: "string" }),
      withPropNamedLikeLiteral("example.org/b/v1", { type: "number" }),
    ]).map((finding) => [finding.check, finding.pointer]),
    [["prop-name", "example.org/b/v1#/components/Example/properties/config"]],
  );
});

test("checkPropNames fails closed on keywords outside the A2UI basic subset without guessing", () => {
  const withDependent = (catalogId: string, targetValueType: string): CatalogDocument => ({
    catalogId,
    components: {
      Example: {
        properties: {
          source: {
            type: "object",
            dependentSchemas: {
              default: { $ref: "#/$defs/Target" },
            },
          },
        },
      },
    },
    $defs: { Target: { properties: { value: { type: targetValueType } } } },
  });
  const findings = checkPropNames([
    withDependent("example.org/a/v1", "string"),
    withDependent("example.org/b/v1", "number"),
  ]);
  assert.deepEqual(
    findings.map((finding) => [finding.check, finding.pointer]),
    [
      ["prop-name", "example.org/a/v1#/components/Example/properties/source"],
      ["prop-name", "example.org/b/v1#/components/Example/properties/source"],
    ],
  );
  assert.ok(findings.every((finding) => finding.message.includes("dependentSchemas")));

  // An unknown keyword is never traversed by guess: a malformed $ref inside dependentSchemas reports a finding, not URIError.
  const unwalkedUnknown: CatalogDocument = {
    catalogId: "example.org/unwalked/v1",
    components: {
      Example: {
        properties: {
          source: {
            type: "object",
            dependentSchemas: { default: { $ref: "#/%" } },
          },
        },
      },
    },
  };
  const unwalkedFindings = checkPropNames([unwalkedUnknown]);
  assert.equal(unwalkedFindings.length, 1);
  assert.ok(unwalkedFindings[0]!.message.includes("dependentSchemas"));

  // Unknown keywords nested inside an allowed schema position or a resolved $ref target also fail closed.
  const nestedUnknown: CatalogDocument = {
    catalogId: "example.org/nested/v1",
    components: {
      Example: {
        properties: {
          itemsList: { type: "array", items: { type: "object", unevaluatedProperties: false } },
          viaRef: { $ref: "#/$defs/WithIf" },
        },
      },
    },
    $defs: {
      WithIf: { type: "object", if: { type: "object" } },
    },
  };
  const nestedFindings = checkPropNames([nestedUnknown]);
  assert.deepEqual(
    nestedFindings.map((finding) => [finding.check, finding.pointer]),
    [
      ["prop-name", "example.org/nested/v1#/components/Example/properties/itemsList"],
      ["prop-name", "example.org/nested/v1#/components/Example/properties/viaRef"],
    ],
  );
  assert.ok(nestedFindings[0]!.message.includes("unevaluatedProperties"));
  assert.ok(nestedFindings[1]!.message.includes('"if"'));
});

test("checkPropNames throws on malformed $ref in a schema position and reports unresolved local $ref", () => {
  const malformedCases: unknown[] = [
    { $ref: "#/%" },
    { type: "object", properties: { default: { $ref: "#/%" } } },
    { $ref: "#not-a-pointer" },
    { $ref: "#/$defs/a#b" },
    { $ref: "#/$defs/a|b" },
    { $ref: "#/$defs/bad~2escape" },
    { $ref: "" },
    { $ref: 42 },
    { $ref: "common%GG.json#/$defs/Caption" },
    { $ref: "common_types.json#/%" },
    { $ref: "http://example.com:abc/schema.json#/$defs/X" },
    { $ref: "1http://example.com/schema.json" },
  ];
  for (const propSchema of malformedCases) {
    const catalog = {
      catalogId: "example.org/malformed/v1",
      components: { Example: { properties: { source: propSchema } } },
      $defs: { "a|b": { type: "string" } },
    } as unknown as CatalogDocument;
    assert.throws(() => checkPropNames([catalog]), /URI|Malformed \$ref/, JSON.stringify(propSchema));
  }

  // RFC 3986 IPvFuture prefix is case-insensitive (`v` or `V`).
  assert.deepEqual(
    checkPropNames([
      {
        catalogId: "example.org/ipvfuture/v1",
        components: {
          Example: {
            properties: {
              source: { $ref: "https://[V1.foo]/schema.json#/$defs/X" },
            },
          },
        },
      },
    ]),
    [],
  );

  // Two catalogs with the same unresolved local $ref both fail closed instead of silently matching.
  const dangling = (catalogId: string): CatalogDocument => ({
    catalogId,
    components: { Example: { properties: { source: { $ref: "#/$defs/Missing" } } } },
  });
  assert.deepEqual(
    checkPropNames([dangling("example.org/a/v1"), dangling("example.org/b/v1")]).map((f) => [f.check, f.pointer]),
    [
      ["prop-name", "example.org/a/v1#/components/Example/properties/source"],
      ["prop-name", "example.org/b/v1#/components/Example/properties/source"],
    ],
  );
});

test("checkPropNames fails closed on forbidden component root keywords without traversing combinators", () => {
  const cases: [string, CatalogDocument, string[]][] = [
    [
      "component-level allOf",
      {
        catalogId: "review/all-of",
        components: {
          Direct: { properties: { title: { type: "string" } } },
          Wrapped: { allOf: [{ properties: { title: { type: "number" }, source: { dependentSchemas: {} } } }] },
        },
      },
      ["review/all-of#/components/Wrapped/allOf"],
    ],
    [
      "component-level anyOf and $ref",
      {
        catalogId: "review/root-keywords",
        components: {
          WithAnyOf: { anyOf: [{ properties: { title: { type: "string" } } }] },
          WithRef: { $ref: "#/$defs/Base" },
        },
        $defs: { Base: { type: "object" } },
      },
      ["review/root-keywords#/components/WithAnyOf/anyOf", "review/root-keywords#/components/WithRef/$ref"],
    ],
  ];
  for (const [label, catalog, expectedPointers] of cases) {
    const findings = checkPropNames([catalog]);
    assert.deepEqual(
      findings.map((finding) => finding.pointer),
      expectedPointers,
      label,
    );
  }
});

test("checkPropNames rejects local $ref pointing into literal data or non-schema positions without resolving", () => {
  const literalTargets: [string, string][] = [
    ["default with malformed $ref", "#/$defs/Holder/default"],
    ["default with schema-like object", "#/$defs/StringDefault/default"],
    ["const", "#/$defs/Holder/const"],
    ["enum entry", "#/$defs/Holder/enum/0"],
    ["examples entry", "#/$defs/Holder/examples/0"],
    ["nested property literal default", "#/$defs/ObjWithDefaultProp/properties/default/default"],
    ["component prop literal default", "#/components/Example/properties/withDefault/default"],
    ["catalog root", "#"],
    ["component metadata", "#/components/Example/metadata"],
  ];
  for (const [label, ref] of literalTargets) {
    const catalog: CatalogDocument = {
      catalogId: "review/literal-target",
      components: {
        Example: {
          metadata: { extensions: {} },
          properties: {
            withDefault: { type: "object", default: { $ref: "#/%" } },
            payload: { $ref: ref },
          },
        },
      },
      $defs: {
        Holder: {
          default: { $ref: "#/%" },
          const: { $ref: "#/%" },
          enum: [{ $ref: "#/%" }],
          examples: [{ $ref: "#/%" }],
        },
        StringDefault: {
          default: { type: "string" },
        },
        ObjWithDefaultProp: {
          type: "object",
          properties: {
            default: { type: "object", default: { $ref: "#/%" } },
          },
        },
      },
    };
    const findings = checkPropNames([catalog]);
    assert.deepEqual(
      findings.map((finding) => [finding.check, finding.pointer]),
      [["prop-name", "review/literal-target#/components/Example/properties/payload"]],
      label,
    );
    assert.ok(findings[0]!.message.includes("schema position"), label);
  }

  // A local $ref to a genuine nested schema position (e.g. $defs entry property or array item) still resolves.
  const nestedSchemaTarget: CatalogDocument = {
    catalogId: "review/nested-schema-target",
    components: {
      Example: {
        properties: {
          title: { $ref: "#/$defs/VisibleWhen/properties/filter" },
          itemsRef: { $ref: "#/$defs/VisibleWhen/properties/in/items" },
        },
      },
    },
    $defs: {
      VisibleWhen: standard.$defs!.VisibleWhen!,
    },
  };
  assert.deepEqual(checkPropNames([standard, nestedSchemaTarget]), []);
});
