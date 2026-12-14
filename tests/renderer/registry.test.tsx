import { View } from "nsh";
import { describe, expect, test } from "nsh/test";
import { HybridCatalogRegistry, type CatalogDefinition } from "nsh-gen-ui";
import finUiCatalogJson from "../../fixtures/catalogs/fin-ui/catalog.json";

const STANDARD_ID = "aimpact-inc/gen-ui/standard/v1";

function leafCatalog(catalogId: string, overrides?: Partial<CatalogDefinition>): CatalogDefinition {
  return {
    catalogId,
    protocolVersion: "1.0",
    components: {
      BadgeLeaf: {
        type: "object",
        properties: {
          component: { const: "BadgeLeaf" },
          label: { type: "string" },
        },
        required: ["component", "label"],
      },
    },
    ...overrides,
  };
}

describe("HybridCatalogRegistry fails closed on invalid definitions and enforces v1 leaf-only boundary", () => {
  test("includes the built-in native Rust standard catalog by default", () => {
    const registry = new HybridCatalogRegistry();
    expect(registry.supportedCatalogIds()).toEqual([STANDARD_ID]);
    registry.dispose();
  });

  test("rejects protocolVersion other than 1.0", () => {
    const registry = new HybridCatalogRegistry();
    expect(() =>
      registry.registerLeafCatalog({
        definition: leafCatalog("test/bad-version/v1", { protocolVersion: "1.0.1" }),
        components: { BadgeLeaf: () => <View /> },
      }),
    ).toThrow();
    expect(registry.supportedCatalogIds()).toEqual([STANDARD_ID]);
    registry.dispose();
  });

  test("resolves local $defs to accept valid leaves and reject indirect container child slots", () => {
    const registry = new HybridCatalogRegistry();
    // Indirect child slot through local $defs must still be caught by v1 leaf-only enforcement.
    expect(() =>
      registry.registerLeafCatalog({
        definition: {
          catalogId: "test/indirect-container/v1",
          protocolVersion: "1.0",
          $defs: { Slot: { $ref: "common_types.json#/$defs/Child" } },
          components: {
            Card: {
              type: "object",
              properties: { component: { const: "Card" }, child: { $ref: "#/$defs/Slot" } },
              required: ["component", "child"],
            },
          },
        },
        components: { Card: () => <View /> },
      }),
    ).toThrow(/leaf components only/i);

    // Invalid top-level keys, empty catalogId, and reserved component name "Surface" fail closed.
    expect(() =>
      registry.registerLeafCatalog({
        definition: leafCatalog("", {}),
        components: { BadgeLeaf: () => <View /> },
      }),
    ).toThrow();
    expect(() =>
      registry.registerLeafCatalog({
        definition: { ...leafCatalog("test/bad-key/v1"), unknownTopLevel: true },
        components: { BadgeLeaf: () => <View /> },
      }),
    ).toThrow();
    expect(() =>
      registry.registerLeafCatalog({
        definition: {
          catalogId: "test/reserved-name/v1",
          protocolVersion: "1.0",
          components: { Surface: { type: "object", properties: { component: { const: "Surface" } } } },
        },
        components: { Surface: () => <View /> },
      }),
    ).toThrow();
    expect(registry.supportedCatalogIds()).toEqual([STANDARD_ID]);

    // Valid local $defs leaf registers cleanly.
    registry.registerLeafCatalog({
      definition: {
        catalogId: "test/self/v1",
        protocolVersion: "1.0",
        $defs: { Label: { type: "string" } },
        components: {
          Leaf: {
            type: "object",
            properties: { component: { const: "Leaf" }, text: { $ref: "#/$defs/Label" } },
            required: ["component"],
          },
        },
      },
      components: { Leaf: () => <View /> },
    });
    expect(registry.supportedCatalogIds()).toEqual([STANDARD_ID, "test/self/v1"]);
    registry.dispose();
  });

  test("enforces v1 leaf-only boundary: rejects TSX containers declaring child slots and catalogs with functions", () => {
    const registry = new HybridCatalogRegistry();
    expect(() =>
      registry.registerLeafCatalog({
        definition: {
          catalogId: "test/illegal-container/v1",
          protocolVersion: "1.0",
          components: {
            IllegalBox: {
              type: "object",
              properties: {
                component: { const: "IllegalBox" },
                child: { $ref: "common_types.json#/$defs/Child" },
              },
              required: ["component", "child"],
            },
          },
        },
        components: { IllegalBox: () => <View /> },
      }),
    ).toThrow(/leaf components only/i);

    expect(() =>
      registry.registerLeafCatalog({
        definition: {
          ...leafCatalog("test/with-fn/v1"),
          functions: { helper: { type: "object" } },
        },
        components: { BadgeLeaf: () => <View /> },
      }),
    ).toThrow();

    expect(registry.supportedCatalogIds()).toEqual([STANDARD_ID]);
    registry.dispose();
  });

  test("rejects mismatched component sets and duplicate catalog registration", () => {
    const registry = new HybridCatalogRegistry();
    expect(() =>
      registry.registerLeafCatalog({
        definition: leafCatalog("test/missing-impl/v1"),
        components: {},
      }),
    ).toThrow();

    registry.registerLeafCatalog({
      definition: finUiCatalogJson as never,
      components: { KpiStrip: () => <View /> },
    });
    expect(registry.supportedCatalogIds()).toEqual([STANDARD_ID, "aimpact-inc/fin-ui/v1"]);

    expect(() =>
      registry.registerLeafCatalog({
        definition: finUiCatalogJson as never,
        components: { KpiStrip: () => <View /> },
      }),
    ).toThrow();
    registry.dispose();
  });

  test("accepts canonical policy profile names and rejects unknown profiles", () => {
    const registry = new HybridCatalogRegistry();
    registry.setPolicyProfile("default_a2ui");
    registry.setPolicyProfile("excelrs_strict");
    registry.setPolicyProfile("host_bound_genui");
    expect(() => registry.setPolicyProfile("unknown_profile" as never)).toThrow();
    registry.dispose();
  });
});
