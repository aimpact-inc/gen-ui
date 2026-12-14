import { host, mount, signal, Text, View } from "nsh";
import { KpiStrip } from "fin-ui";
import {
  createSurfaceController,
  GenUiSurface,
  HybridCatalogRegistry,
  ReaderStateStore,
  type BlockStatus,
  type ComponentFallbackProps,
  type ComponentInstance,
  type CreateSurfaceMessage,
  type ItemProjection,
  type ReadResult,
  type SurfaceActionEvent,
  type SurfaceDiagnosticEvent,
  type SurfaceRetryEvent,
  type UpgradeRequiredInfo,
} from "nsh-gen-ui";
import { filterSelection, selectVisibleIds } from "nsh-gen-ui/select";
import { DataAsOf, StatusLine, UpgradeNotice, ValueText } from "nsh-gen-ui/standard";
import { PaipanGrid } from "../../../node_modules/.gen-ui-upstream/bazi/packages/bazi-ui/src/PaipanGrid.tsx";
import paipanGolden from "../../../node_modules/.gen-ui-upstream/bazi/packages/bazi/src/view/__tests__/fixtures/paipan.golden.json";
import finUiCatalogJson from "../../../fixtures/catalogs/fin-ui/catalog.json";
import baziUiCatalogJson from "../../../fixtures/catalogs/bazi-ui/catalog.json";
import { toFinUiKpiSnapshotProp, type KpiSnapshot } from "../../../fixtures/catalogs/fin-ui/snapshot.ts";
import type { BaziPaipanSelectionSnapshot } from "../../../fixtures/catalogs/bazi-ui/snapshot.ts";

const KPI_V1: KpiSnapshot = {
  asOf: "2026-12-09",
  currency: "USD",
  unit: "million",
  subject: { code: "HK.0700", name: "Harbourline Holdings" },
  items: [
    { id: "rev", label: "Revenue", kind: "amount", value: 125.5, change: { value: 12.3, unit: "percent", vs: "YoY" } },
    { id: "gm", label: "Gross Margin", kind: "percent", value: 45.6, change: { value: 1.8, unit: "pp", vs: "YoY" } },
    { id: "eps", label: "Diluted EPS", kind: "per_share", value: 3.42 },
  ],
};

const BAZI_SELECTION = paipanGolden.cases[0]!.selections[0]!.selection as unknown as BaziPaipanSelectionSnapshot;

const S0_PROBE_CATALOG_ID = "test/s0-probe/v1";
const S0_PROBE_DEFINITION = {
  protocolVersion: "1.0",
  catalogId: S0_PROBE_CATALOG_ID,
  components: {
    WriteProbe: {
      type: "object",
      properties: {
        component: { const: "WriteProbe" },
      },
      required: ["component"],
    },
    ExplodingLeaf: {
      type: "object",
      properties: {
        component: { const: "ExplodingLeaf" },
        reason: { type: "string" },
      },
      required: ["component"],
    },
  },
};

// --- Hybrid registries (built-in Rust standard catalog + TSX leaf domain catalogs) ----------------------------
let writeFromDomainLeaf: ((path: string, value: unknown) => void) | null = null;

function makeRegistry(withBazi: boolean): HybridCatalogRegistry {
  const registry = new HybridCatalogRegistry();
  registry.registerLeafCatalog({
    definition: finUiCatalogJson as never,
    components: {
      KpiStrip: (ctx) => (
        <View testID={ctx.testID}>
          <KpiStrip
            snapshot={toFinUiKpiSnapshotProp(ctx.props.snapshot as KpiSnapshot) as never}
            locale={(ctx.props.locale as "en" | "zh-Hans" | "zh-Hant" | undefined) ?? "en"}
          />
        </View>
      ),
    },
  });
  if (withBazi) {
    registry.registerLeafCatalog({
      definition: baziUiCatalogJson as never,
      components: {
        PaipanGrid: (ctx) => (
          <View testID={ctx.testID}>
            <PaipanGrid selection={ctx.props.selection as never} />
          </View>
        ),
      },
    });
  }
  registry.registerLeafCatalog({
    definition: S0_PROBE_DEFINITION,
    components: {
      WriteProbe: (ctx) => {
        writeFromDomainLeaf = ctx.write;
        return <View testID={ctx.testID} />;
      },
      ExplodingLeaf: (ctx) => {
        const reason = typeof ctx.props.reason === "string" ? ctx.props.reason : "leaf failure";
        throw new Error(reason);
      },
    },
  });
  return registry;
}

const fullRegistry = makeRegistry(true);
const finOnlyRegistry = makeRegistry(false);
const readerState = new ReaderStateStore();

// --- Committed Host-produced A2UI v1.0 surface fixtures -------------------------------------------------------
const DOMAIN_SURFACE: CreateSurfaceMessage = {
  version: "1.0",
  createSurface: {
    surfaceId: "domain1.r1",
    catalogId: "aimpact-inc/gen-ui/standard/v1",
    sendDataModel: false,
    components: [
      { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk", "mode_picker", "probe_leaf"] },
      {
        id: "kpi_blk",
        component: "KpiStrip",
        "@catalogId": "aimpact-inc/fin-ui/v1",
        snapshot: { "@path": "/bindings/kpi_main" },
        locale: "en",
      },
      {
        id: "bazi_blk",
        component: "PaipanGrid",
        "@catalogId": "astrozi-ai/bazi-ui/v1",
        selection: { "@path": "/bindings/bazi_main" },
      },
      {
        id: "mode_picker",
        component: "ChoicePicker",
        label: "Mode",
        value: { "@path": "/ui/mode" },
        options: [
          { value: "summary", label: "Summary" },
          { value: "detail", label: "Detail" },
        ],
      },
      {
        id: "probe_leaf",
        component: "WriteProbe",
        "@catalogId": S0_PROBE_CATALOG_ID,
      },
    ],
    dataModel: {
      bindings: { kpi_main: KPI_V1, bazi_main: BAZI_SELECTION },
      status: { kpi_blk: "ready", bazi_blk: "ready" },
      ui: { mode: "summary" },
    },
  },
};

const FILTER_COMPONENTS: ComponentInstance[] = [
  { id: "root", component: "Column", children: ["flt", "kpi_blk", "nar_ann", "nar_qtr"] },
  {
    id: "flt",
    component: "FilterBar",
    filterId: "period",
    label: "Period",
    defaultValue: "annual",
    options: [
      { value: "annual", label: "Annual" },
      { value: "quarterly", label: "Quarterly" },
    ],
  },
  {
    id: "kpi_blk",
    component: "KpiStrip",
    "@catalogId": "aimpact-inc/fin-ui/v1",
    snapshot: { "@path": "/bindings/kpi_main" },
    locale: "en",
  },
  {
    id: "nar_ann",
    component: "Narrative",
    text: "Annual revenue rose **12%**.",
    citations: ["kpi_blk"],
    visibleWhen: { filter: "period", in: ["annual"] },
  },
  {
    id: "nar_qtr",
    component: "Narrative",
    text: "Quarterly revenue rose **3%**.",
    citations: ["kpi_blk"],
    visibleWhen: { filter: "period", in: ["quarterly"] },
  },
];

const FILTER_SURFACE: CreateSurfaceMessage = {
  version: "1.0",
  createSurface: {
    surfaceId: "filter1.r1",
    catalogId: "aimpact-inc/gen-ui/standard/v1",
    sendDataModel: false,
    components: FILTER_COMPONENTS,
    dataModel: {
      bindings: { kpi_main: KPI_V1 },
      status: { kpi_blk: "ready" },
      ui: {},
    },
  },
};

const PRIMITIVES_SURFACE: CreateSurfaceMessage = {
  version: "1.0",
  createSurface: {
    surfaceId: "status1.r1",
    catalogId: "aimpact-inc/gen-ui/standard/v1",
    sendDataModel: false,
    components: [
      { id: "root", component: "Column", children: ["kpi_failed", "kpi_degraded"] },
      {
        id: "kpi_failed",
        component: "KpiStrip",
        "@catalogId": "aimpact-inc/fin-ui/v1",
        snapshot: { "@path": "/bindings/kpi_main" },
        locale: "en",
      },
      {
        id: "kpi_degraded",
        component: "KpiStrip",
        "@catalogId": "aimpact-inc/fin-ui/v1",
        snapshot: { "@path": "/bindings/kpi_main" },
        locale: "en",
      },
    ],
    dataModel: {
      bindings: { kpi_main: KPI_V1 },
      status: { kpi_failed: "failed", kpi_degraded: "degraded" },
      ui: {},
    },
  },
};

/** Committed surface where Host substituted unknown PaipanGrid with UpgradeRequired in place. */
const UPGRADE_BLOCK_SURFACE: CreateSurfaceMessage = {
  version: "1.0",
  createSurface: {
    surfaceId: "upgrade1.r1",
    catalogId: "aimpact-inc/gen-ui/standard/v1",
    sendDataModel: false,
    components: [
      { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk"] },
      {
        id: "kpi_blk",
        component: "KpiStrip",
        "@catalogId": "aimpact-inc/fin-ui/v1",
        snapshot: { "@path": "/bindings/kpi_main" },
        locale: "en",
      },
      {
        id: "bazi_blk",
        component: "UpgradeRequired",
        missingCatalogId: "astrozi-ai/bazi-ui/v1",
        missingComponent: "PaipanGrid",
      },
    ],
    dataModel: {
      bindings: { kpi_main: KPI_V1 },
      status: { kpi_blk: "ready" },
      ui: {},
    },
  },
};

const ACTIONS_SURFACE: CreateSurfaceMessage = {
  version: "1.0",
  createSurface: {
    surfaceId: "actions1.r1",
    catalogId: "aimpact-inc/gen-ui/standard/v1",
    sendDataModel: false,
    components: [
      { id: "root", component: "Column", children: ["order_form", "bad_html", "broken_leaf", "unknown_blk"] },
      {
        id: "order_form",
        component: "Form",
        title: "Confirm Order",
        submitLabel: "Place Order",
        children: ["note_field"],
        action: {
          event: {
            name: "place_order",
            context: {
              note: { "@path": "/ui/note" },
              source: "s0",
            },
          },
        },
      },
      {
        id: "note_field",
        component: "TextField",
        label: "Note",
        value: { "@path": "/ui/note" },
      },
      {
        id: "bad_html",
        component: "Narrative",
        text: "Safe prefix <script>bad</script>",
      },
      {
        id: "broken_leaf",
        component: "ExplodingLeaf",
        "@catalogId": S0_PROBE_CATALOG_ID,
        reason: "chart crashed",
      },
      {
        id: "unknown_blk",
        component: "NotInstalledWidget",
      },
    ],
    dataModel: {
      bindings: {},
      status: {},
      ui: { note: "" },
    },
  },
};

// Item-level upgrade controller proving UpgradeRequiredRead projection handling.
const upgradeController = createSurfaceController({
  botId: "bot-a",
  itemKey: "upgrade-item",
  read: async (): Promise<ReadResult> => ({
    kind: "upgrade_required",
    reason: "unknown_item_catalog",
    missingCatalogIds: ["astrozi-ai/bazi-ui/v1"],
  }),
});
const upgradeSnap = signal(upgradeController.snapshot);
upgradeController.subscribe(() => upgradeSnap.set(upgradeController.snapshot));
upgradeController.setProjection({ rev: 1, acceptedActions: [] });

// --- Reactive app state & host controls -----------------------------------------------------------------------
type Scene = "domain" | "filter" | "primitives" | "upgrade" | "actions";
const scene = signal<Scene>("domain");
const statusLine = signal("ready");
const domainProjection = signal<ItemProjection>({ rev: 1, acceptedActions: [] });
const actionsProjection = signal<ItemProjection>({ rev: 1, acceptedActions: [] });
const stdStatus = signal<BlockStatus>("degraded");
const stdVal = signal<string | undefined>(undefined);

const diagnostics: SurfaceDiagnosticEvent[] = [];
const actions: SurfaceActionEvent[] = [];
const retries: SurfaceRetryEvent[] = [];

function recordDiagnostic(d: SurfaceDiagnosticEvent): void {
  diagnostics.push(d);
  host.post("diagnostic", d);
}

function recordAction(ev: SurfaceActionEvent): void {
  actions.push(ev);
  host.post("action", ev);
}

function recordRetry(ev: SurfaceRetryEvent): void {
  retries.push(ev);
  host.post("retry", ev);
}

host.on("scene", (name: unknown) => {
  scene.set(name as Scene);
});

host.on("test_hardening", () => {
  let fnThrows = false;
  try {
    // eslint-disable-next-line no-new-func
    new Function("return 1")();
  } catch {
    fnThrows = true;
  }
  statusLine.set(`HARDENED:${fnThrows}:${Object.isFrozen(Object.prototype)}`);
});

host.on("attempt_host_path_write", () => {
  if (!writeFromDomainLeaf) throw new Error("WriteProbe leaf not mounted");
  writeFromDomainLeaf("/bindings/kpi_main", { hacked: true });
  writeFromDomainLeaf("/status/kpi_blk", "failed");
});

host.on("check_blocked_writes", () => {
  const paths = diagnostics
    .filter((d) => d.kind === "write_blocked")
    .map((d) => d.path)
    .filter((p): p is string => typeof p === "string")
    .sort();
  const ok = paths.includes("/bindings/kpi_main") && paths.includes("/status/kpi_blk");
  statusLine.set(`BLOCKED:${ok}:rev=${domainProjection().rev}`);
  host.post("events_snapshot", { diagnostics, actions, retries });
});

host.on("check_domain_ui_draft", () => {
  const draft = readerState.uiDraft("bot-a", "domain1", domainProjection().rev);
  host.post("ui_draft", { draft, rev: domainProjection().rev });
});

host.on("check_select", () => {
  const activeSel = filterSelection(readerState, "bot-a", "filter1", FILTER_COMPONENTS);
  const activeIds = selectVisibleIds(readerState, "bot-a", "filter1", FILTER_COMPONENTS);
  const defaultIds = selectVisibleIds(null, "bot-a", "filter1", FILTER_COMPONENTS);
  host.post("select_state", { activeSel, activeIds, defaultIds, actionCount: actions.length });
});

host.on("set_std_status", (val: unknown) => {
  if (typeof val === "string") stdStatus.set(val as BlockStatus);
});

host.on("set_std_value", (val: unknown) => {
  stdVal.set(typeof val === "string" ? val : undefined);
});

host.on("accept_order_form", () => {
  actionsProjection.set({
    rev: 1,
    acceptedActions: [{ sourceComponentId: "order_form", name: "place_order" }],
  });
});

host.on("events_snapshot", () => {
  host.post("events_snapshot", { diagnostics, actions, retries });
});

function renderFallback(fb: ComponentFallbackProps) {
  return (
    <View testID={`s0-fallback-${fb.componentId}`} class="rounded bg-muted p-2">
      <Text class="text-xs text-muted-foreground">{`Fallback(${fb.componentId}): ${fb.error}`}</Text>
    </View>
  );
}

function itemUpgradeInfo(): UpgradeRequiredInfo | null {
  const upg = upgradeSnap().upgradeRequired;
  if (!upg) return null;
  return {
    missingCatalogId: upg.missingCatalogIds[0],
    reason: upg.reason,
  };
}

function App() {
  return (
    <View class="flex-1 bg-background p-4 gap-3">
      <Text testID="status-line" class="text-xs text-muted-foreground">
        {statusLine()}
      </Text>

      <If when={scene() === "domain"}>
        <GenUiSurface
          botId="bot-a"
          itemKey="domain1"
          surface={DOMAIN_SURFACE}
          projection={domainProjection()}
          readerState={readerState}
          catalogRegistry={fullRegistry}
          profile={true}
          onAction={recordAction}
          onRetry={recordRetry}
          onDiagnostic={recordDiagnostic}
        />
      </If>

      <If when={scene() === "filter"}>
        <GenUiSurface
          botId="bot-a"
          itemKey="filter1"
          surface={FILTER_SURFACE}
          projection={{ rev: 1, acceptedActions: [] }}
          readerState={readerState}
          catalogRegistry={fullRegistry}
          profile={true}
          onAction={recordAction}
          onDiagnostic={recordDiagnostic}
        />
      </If>

      <If when={scene() === "primitives"}>
        <View class="gap-2">
          <DataAsOf testID="s0-asof" snapshot={KPI_V1} asOf="/asOf" />
          <StatusLine testID="s0-status-line" status={() => stdStatus()} text="Feed stale" />
          <ValueText testID="s0-value-missing" value={() => stdVal()} label="Net Cash" noValue="no value" />
          <UpgradeNotice testID="s0-upgrade-notice" detail="example.org/future/v2" />
          <GenUiSurface
            botId="bot-a"
            itemKey="status1"
            surface={PRIMITIVES_SURFACE}
            projection={{ rev: 1, acceptedActions: [] }}
            readerState={readerState}
            catalogRegistry={fullRegistry}
            profile={true}
            onRetry={recordRetry}
            onDiagnostic={recordDiagnostic}
          />
        </View>
      </If>

      <If when={scene() === "upgrade"}>
        <View class="gap-3">
          <GenUiSurface
            botId="bot-a"
            itemKey="upgrade1"
            surface={UPGRADE_BLOCK_SURFACE}
            projection={{ rev: 1, acceptedActions: [] }}
            readerState={readerState}
            catalogRegistry={finOnlyRegistry}
            profile={true}
            onDiagnostic={recordDiagnostic}
          />
          <GenUiSurface
            botId="bot-a"
            itemKey="upgrade-item"
            upgradeRequired={itemUpgradeInfo()}
            readerState={readerState}
            catalogRegistry={finOnlyRegistry}
            profile={true}
          />
        </View>
      </If>

      <If when={scene() === "actions"}>
        <GenUiSurface
          botId="bot-a"
          itemKey="actions1"
          surface={ACTIONS_SURFACE}
          projection={actionsProjection()}
          readerState={readerState}
          catalogRegistry={fullRegistry}
          profile={true}
          renderFallback={renderFallback}
          onAction={recordAction}
          onDiagnostic={recordDiagnostic}
        />
      </If>
    </View>
  );
}

mount(App);
