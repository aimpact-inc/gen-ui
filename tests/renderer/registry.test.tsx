import { describe, expect, test } from "nsh/test";
import standardCatalogJson from "../../fixtures/catalogs/standard/catalog.json";
import { CatalogRegistry, type ComponentImplementation } from "../../src/index.ts";
import { standardImpls } from "./support/fixtures.ts";

describe("catalog registration fails closed", () => {
  test("protocolVersion must be exactly 1.0", () => {
    const registry = new CatalogRegistry();
    expect(() => registry.register({ definition: { ...standardCatalogJson, protocolVersion: "1.0.1" } as never, components: standardImpls() })).toThrow();
    expect(registry.supportedCatalogIds()).toEqual([]);
  });

  test("v1.0 catalog references stay within the catalog and the standard common types", () => {
    const registry = new CatalogRegistry();
    const registerCard = (catalogId: string, ref: string) => registry.register({
      definition: {
        catalogId,
        protocolVersion: "1.0",
        $defs: { Child: { $ref: "common_types.json#/$defs/Child" } },
        components: { Card: { properties: { child: { $ref: ref } } } },
      },
      components: { Card: { render: () => null as never } },
    });
    expect(() => registerCard("test/external", "other.json#/$defs/Child")).toThrow();
    expect(() => registerCard("test/unknown", "common_types.json#/$defs/Unknown")).toThrow();
    expect(registry.supportedCatalogIds()).toEqual([]);
    registerCard("test/self", "#/$defs/Child");
    expect(registry.supportedCatalogIds()).toEqual(["test/self"]);
  });

  test("every declared component needs a callable render", () => {
    const registry = new CatalogRegistry();
    const components = { ...standardImpls(), Text: {} as ComponentImplementation };
    expect(() => registry.register({ definition: standardCatalogJson as never, components })).toThrow();
    expect(registry.supportedCatalogIds()).toEqual([]);
  });
});
