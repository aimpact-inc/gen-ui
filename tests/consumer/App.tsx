import { mount, signal, Text, View } from "nsh";
import {
  GenUiSurface,
  ReaderStateStore,
  type ComponentInstance,
  type CreateSurfaceMessage,
} from "nsh-gen-ui";
import { collectFilters } from "nsh-gen-ui/select";
import { DataAsOf, MUTED_TEXT, type StandardStringsInput } from "nsh-gen-ui/standard";

const STRINGS: StandardStringsInput = {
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

const SURFACE: CreateSurfaceMessage = {
  version: "1.0",
  createSurface: {
    surfaceId: "cat.r1",
    catalogId: "aimpact-inc/gen-ui/standard/v1",
    components: COMPONENTS,
    dataModel: { bindings: {}, status: {}, ui: {} },
  },
};

const store = new ReaderStateStore();
const diagnostics = signal(0);
const filterIds = collectFilters(COMPONENTS).map((filter) => filter.filterId).join(", ");

mount(() => (
  <View class="flex-1 gap-3 bg-background p-4">
    <Text class={MUTED_TEXT}>{`Filters: ${filterIds}`}</Text>
    <Text class={MUTED_TEXT}>{() => `Diagnostics: ${diagnostics()}`}</Text>
    <DataAsOf snapshot={{ asOf: "2026-12-14" }} asOf="/asOf" strings={STRINGS} />
    <GenUiSurface
      botId="bot"
      itemKey="cat"
      surface={SURFACE}
      projection={{ rev: 1, acceptedActions: [] }}
      readerState={store}
      profile={true}
      strings={STRINGS}
      onDiagnostic={() => diagnostics.set(diagnostics() + 1)}
    />
  </View>
));
