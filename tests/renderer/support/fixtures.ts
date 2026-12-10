/** Shared fixtures for the UI-free renderer tests: the standard-catalog fixture with stub implementations. */
import standardCatalogJson from "../../../fixtures/catalogs/standard/catalog.json";
import {
  CatalogRegistry,
  GenUiRenderer,
  type ComponentImplementation,
  type ReadResult,
  type RendererDiagnostic,
} from "../../../src/index.ts";

const stub: ComponentImplementation = { render: () => null as never };
export const standardImpls = () =>
  Object.fromEntries(Object.keys(standardCatalogJson.components).map((name) => [name, stub])) as Record<string, ComponentImplementation>;

export function standardRegistry(): CatalogRegistry {
  const registry = new CatalogRegistry();
  registry.register({ definition: standardCatalogJson as never, components: standardImpls() });
  return registry;
}

export const textSurface = (itemKey: string, rev: number): ReadResult => ({
  kind: "surface",
  rev,
  createSurface: {
    version: "1.0",
    createSurface: {
      surfaceId: `${itemKey}.r${rev}`,
      catalogId: standardCatalogJson.catalogId,
      components: [{ id: "root", component: "Text", text: `rev ${rev}` }],
      dataModel: { bindings: {}, status: { root: "ready" }, ui: { choice: "annual" } },
    },
  },
});

export const upgrade = (n: number): ReadResult => ({ kind: "upgrade_required", reason: "unknown_item_catalog", missingCatalogIds: [`example/${n}/v1`] });

export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

/** A renderer whose reads settle only when the test resolves them, in any order. */
export function deferredRenderer() {
  const replies: Array<(result: ReadResult) => void> = [];
  const diagnostics: RendererDiagnostic[] = [];
  const renderer = new GenUiRenderer({
    registry: standardRegistry(),
    profile: true,
    diagnostics: (d) => diagnostics.push(d),
    source: {
      read: () => new Promise<ReadResult>((resolve) => replies.push(resolve)),
      act: async () => {},
      retryBlock: async () => {},
    },
  });
  return { renderer, replies, diagnostics, item: renderer.item("bot", "item") };
}

