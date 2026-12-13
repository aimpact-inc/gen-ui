/**
 * ADR-068 O2 size probe: the smallest app that mounts one generative UI item through the package entry,
 * with the standard-catalog fixture registered. Built with `nsh build --release`; its JS bundle is measured.
 */
import { mount, View } from "nsh";
import { CatalogRegistry, GenUiItem, GenUiRenderer, type ReadResult } from "nsh-gen-ui";
import standardCatalogJson from "../../../fixtures/catalogs/standard/catalog.json";
import { standardFixtureComponents, visibleWhenRule } from "../support/catalogs.tsx";

const registry = new CatalogRegistry();
registry.register({ definition: standardCatalogJson as never, components: standardFixtureComponents({ textFieldDrafts: true }), visibility: visibleWhenRule });

const read = (): ReadResult => ({
  kind: "surface",
  rev: 1,
  createSurface: {
    version: "1.0",
    createSurface: {
      surfaceId: "item.r1",
      catalogId: "aimpact-inc/gen-ui/standard/v1",
      components: [{ id: "root", component: "Text", text: "Hello **gen-ui**" }],
      dataModel: { bindings: {}, status: {}, ui: {} },
    },
  },
});

const renderer = new GenUiRenderer({
  registry,
  profile: true,
  diagnostics: () => {},
  source: { read: async () => read(), act: async () => {}, retryBlock: async () => {} },
});

mount(() => (
  <View class="flex-1 p-4">
    <GenUiItem renderer={renderer} botId="bot" itemKey="item" projection={() => ({ rev: 1, acceptedActions: [] })} />
  </View>
));
