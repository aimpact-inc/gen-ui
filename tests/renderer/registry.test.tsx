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

  test("every declared component needs a callable render", () => {
    const registry = new CatalogRegistry();
    const components = { ...standardImpls(), Text: {} as ComponentImplementation };
    expect(() => registry.register({ definition: standardCatalogJson as never, components })).toThrow();
    expect(registry.supportedCatalogIds()).toEqual([]);
  });
});
