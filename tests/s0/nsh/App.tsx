import { host, mount, signal, Text, View } from "nsh";
import { KpiStrip } from "fin-ui";
import { PaipanGrid } from "../../../node_modules/.gen-ui-upstream/bazi/packages/bazi-ui/src/PaipanGrid.tsx";
import paipanGolden from "../../../node_modules/.gen-ui-upstream/bazi/packages/bazi/src/view/__tests__/fixtures/paipan.golden.json";
import standardCatalogJson from "../../../fixtures/catalogs/standard/catalog.json";
import finUiCatalogJson from "../../../fixtures/catalogs/fin-ui/catalog.json";
import baziUiCatalogJson from "../../../fixtures/catalogs/bazi-ui/catalog.json";
import {
  deriveKpiStatus,
  extractKpiEvidence,
  extractKpiSubjectCodes,
  toFinUiKpiSnapshotProp,
  validateKpiSnapshot,
  type KpiSnapshot,
} from "../../../fixtures/catalogs/fin-ui/snapshot.ts";
import {
  derivePaipanStatus,
  extractPaipanEvidence,
  validatePaipanSelectionSnapshot,
  type BaziPaipanSelectionSnapshot,
} from "../../../fixtures/catalogs/bazi-ui/snapshot.ts";
import {
  registerCatalog,
  type CatalogDefinition,
  type RegisteredCatalog,
} from "../../../src/host/index.ts";
import { HostSurfaceItem } from "../../../spike/host/report.ts";
import type { DomainComponentAdapter } from "../../../spike/host/types.ts";
import {
  CatalogRegistry,
  GenUiItem,
  GenUiRenderer,
  type ItemController,
  type ReadResult,
  type RendererDiagnostic,
} from "../../../src/index.ts";
import { propComponent, standardFixtureComponents, visibleWhenRule } from "../../renderer/support/catalogs.tsx";
import { ScriptedSource } from "../../renderer/support/source.ts";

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

// --- Host (S0 spike admission) ---------------------------------------------------------------------------------
const hostCatalogs = new Map<string, RegisteredCatalog>();
for (const doc of [standardCatalogJson, finUiCatalogJson, baziUiCatalogJson]) {
  const reg = registerCatalog(doc as unknown as CatalogDefinition);
  if (!reg.ok) throw new Error("Failed to register S0 catalogs in the Host");
  hostCatalogs.set(reg.catalog.catalogId, reg.catalog);
}

const adapters = new Map<string, DomainComponentAdapter>([
  [
    "aimpact-inc/fin-ui/v1#KpiStrip",
    {
      validateSnapshot: validateKpiSnapshot,
      deriveStatus: (s) => deriveKpiStatus(s as KpiSnapshot),
      extractEvidence: (s) => extractKpiEvidence(s as KpiSnapshot),
      extractSubjectCodes: (s) => extractKpiSubjectCodes(s as KpiSnapshot),
    },
  ],
  [
    "astrozi-ai/bazi-ui/v1#PaipanGrid",
    {
      validateSnapshot: validatePaipanSelectionSnapshot,
      deriveStatus: (s) => derivePaipanStatus(s as BaziPaipanSelectionSnapshot),
      extractEvidence: (s) => extractPaipanEvidence(s as BaziPaipanSelectionSnapshot),
    },
  ],
]);

const domainItem = HostSurfaceItem.create(
  {
    itemId: "domain1",
    defaultCatalogId: "aimpact-inc/gen-ui/standard/v1",
    catalogs: hostCatalogs,
    adapters,
    presentation: "card",
    profileEnabled: true,
    resolver: (_name, entry) => {
      if (entry.ref === "kpi-v1") return { snapshotRoot: KPI_V1, sourceId: "mcp:findata-verified" };
      if (entry.ref === "bazi-0") return { snapshotRoot: BAZI_SELECTION, sourceId: "engine:iching-bazi-v0.9" };
      return null;
    },
    trustedSources: new Set(["mcp:findata-verified", "engine:iching-bazi-v0.9"]),
    checkText: () => ({ ok: true as const }),
  },
  {
    components: [
      { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk", "mode_picker"] },
      { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_main" }, locale: "en" },
      { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_main" } },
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
    ],
    bindings: { kpi_main: { ref: "kpi-v1" }, bazi_main: { ref: "bazi-0" } },
  },
  { mode: "summary" },
);
if (!domainItem.ok) throw new Error(`domainItem create failed: ${JSON.stringify(domainItem.errors)}`);

// --- Renderers (public API) --------------------------------------------------------------------------------------
const diagnostics: RendererDiagnostic[] = [];

function makeRenderer(withBazi: boolean): GenUiRenderer {
  const registry = new CatalogRegistry();
  registry.register({
    definition: standardCatalogJson as never,
    components: standardFixtureComponents({ textFieldDrafts: true }),
    visibility: visibleWhenRule,
  });
  registry.register({
    definition: finUiCatalogJson as never,
    components: {
      KpiStrip: propComponent((props) => (
        <KpiStrip
          snapshot={toFinUiKpiSnapshotProp(props().snapshot as KpiSnapshot)}
          locale={(props().locale as "en" | "zh-Hans" | "zh-Hant" | undefined) ?? "en"}
        />
      )),
    },
  });
  if (withBazi) {
    registry.register({
      definition: baziUiCatalogJson as never,
      components: { PaipanGrid: propComponent((props) => <PaipanGrid selection={props().selection as never} />) },
    });
  }
  const source: ScriptedSource = new ScriptedSource(
    () => domainItem.item.readForRenderer(new Set(renderer.supportedCatalogIds())) as unknown as ReadResult,
  );
  const renderer: GenUiRenderer = new GenUiRenderer({
    registry,
    source,
    profile: true,
    diagnostics: (d) => diagnostics.push(d),
  });
  return renderer;
}

const fullRenderer = makeRenderer(true);
const finOnlyRenderer = makeRenderer(false);
const domainProjection = () => ({ rev: domainItem.item.snapshot().rev, acceptedActions: [] });

const scene = signal<"domain" | "upgrade">("domain");
const statusLine = signal("ready");
let domainController: ItemController | null = null;

host.on("scene", (name: unknown) => scene.set(name as "domain" | "upgrade"));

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

// A reader-side write to Host-owned paths through the surface data model, as a two-way binding or function would.
host.on("attempt_host_path_write", () => {
  const mounted = domainController?.mounted;
  const surface = mounted ? fullRenderer.runtime.surface(mounted.surfaceId) : undefined;
  if (!mounted || !surface) throw new Error("domain surface not mounted");
  const before = JSON.stringify(surface.dataModel.get("/bindings"));
  surface.dataModel.set("/bindings/kpi_main", { hacked: true });
  surface.dataModel.set("/status/kpi_blk", "failed");
  const unchanged = JSON.stringify(surface.dataModel.get("/bindings")) === before && surface.dataModel.get("/status/kpi_blk") !== "failed";
  const blocked = diagnostics.filter((d) => d.kind === "write_blocked").length === 2;
  statusLine.set(`BLOCKED:${unchanged && blocked}:rev=${domainController?.mounted?.rev}`);
});

function App() {
  return (
    <View class="flex-1 bg-background p-4 gap-3">
      <Text testID="status-line" class="text-xs text-muted-foreground">{statusLine()}</Text>
      <If when={scene() === "domain"}>
        <GenUiItem
          renderer={fullRenderer}
          botId="bot-a"
          itemKey="domain1"
          projection={domainProjection}
          controller={(c) => (domainController = c)}
        />
      </If>
      <If when={scene() === "upgrade"}>
        <GenUiItem renderer={finOnlyRenderer} botId="bot-a" itemKey="upgrade1" projection={domainProjection} />
      </If>
    </View>
  );
}

mount(App);
