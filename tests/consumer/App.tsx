import { mount, signal, Text, View } from "nsh";
import { CatalogRegistry, GenUiItem, GenUiRenderer, type ComponentInstance, type RendererSource } from "nsh-gen-ui";
import { collectFilters } from "nsh-gen-ui/select";
import { standardBlockAppearance, standardCatalog, standardUpgradeAppearance, type StandardStrings } from "nsh-gen-ui/standard";

const STRINGS: StandardStrings = {
  noValue: "no value",
  aiInterpretation: "AI interpretation",
  dataAsOf: (asOf) => `Data as of ${asOf}`,
  status: { ready: "Ready", partial: "Partial", empty: "No data", degraded: "Degraded", failed: "Failed" },
  blockFailed: "This block could not be loaded",
  blockDegraded: "Part of this data is missing",
  retry: "Retry",
  cancel: "Cancel",
  upgradeRequired: "Update the app to view this content",
};

const COMPONENTS: ComponentInstance[] = [
  { id: "root", component: "Column", children: ["flt", "nar_ann", "nar_qtr", "mt", "mt_missing"] },
  { id: "flt", component: "FilterBar", filterId: "period", label: "Period", defaultValue: "annual", options: [{ label: "Annual", value: "annual" }, { label: "Quarterly", value: "quarterly" }] },
  { id: "nar_ann", component: "Narrative", text: "Annual revenue rose **12%**.", visibleWhen: { filter: "period", in: ["annual"] } },
  { id: "nar_qtr", component: "Narrative", text: "Quarterly revenue rose 3%.", visibleWhen: { filter: "period", in: ["quarterly"] } },
  { id: "mt", component: "MetricTile", label: "Revenue", valueText: "125.5" },
  { id: "mt_missing", component: "MetricTile", label: "Net cash" },
];

const source: RendererSource = {
  read: async (_botId, itemKey) => ({
    kind: "surface",
    rev: 1,
    createSurface: {
      version: "1.0",
      createSurface: { surfaceId: `${itemKey}.r1`, catalogId: "aimpact-inc/gen-ui/standard/v1", components: COMPONENTS, dataModel: { bindings: {}, status: {}, ui: {} } },
    },
  }),
  act: async () => {},
  retryBlock: async () => {},
};

const registry = new CatalogRegistry();
registry.register(standardCatalog({ strings: STRINGS, openLink: () => {} }));
const diagnostics = signal(0);
const renderer = new GenUiRenderer({ registry, source, profile: true, diagnostics: () => diagnostics.set(diagnostics() + 1) });
const appearance = { ...standardBlockAppearance(STRINGS), upgradeRequired: standardUpgradeAppearance(STRINGS) };
const filterIds = collectFilters(COMPONENTS).map((filter) => filter.filterId).join(", ");

mount(() => (
  <View class="flex-1 gap-3 bg-background p-4">
    <Text class="text-muted-foreground">{`Filters: ${filterIds}`}</Text>
    <Text class="text-muted-foreground">{() => `Diagnostics: ${diagnostics()}`}</Text>
    <GenUiItem renderer={renderer} botId="bot" itemKey="cat" projection={() => ({ rev: 1, acceptedActions: [] })} appearance={appearance} />
  </View>
));
