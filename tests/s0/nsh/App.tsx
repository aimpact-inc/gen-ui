import { host, List, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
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
  HostSurfaceItem,
  registerCatalog,
  type CatalogDefinition,
  type DomainComponentAdapter,
  type RegisteredCatalog,
} from "../../../spike/host/index.ts";
import type { RendererReadEnvelope } from "../../../spike/host/types.ts";
import {
  buildCatalogFromJson,
  projectVisibleForPrint,
  ReaderStateStore,
  SurfaceLifecycleController,
  unwrapResolved,
} from "../../../spike/renderer/core.ts";
import {
  A2uiNshSurface,
  type DomainComponentRenderer,
  type NshAdapterDiagnostics,
} from "../../../spike/renderer/nsh-adapter.tsx";

// ---------------------------------------------------------------------------
// Fixtures & Host setup (runs inside hardened NSH QuickJS!)
// ---------------------------------------------------------------------------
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

const KPI_V2: KpiSnapshot = {
  asOf: "2026-12-09",
  currency: "USD",
  unit: "million",
  subject: { code: "HK.0700", name: "Harbourline Holdings" },
  items: [
    { id: "rev", label: "Revenue", kind: "amount", value: 142.8, change: { value: 15.1, unit: "percent", vs: "YoY" } },
    { id: "gm", label: "Gross Margin", kind: "percent", value: 47.2, change: { value: 2.1, unit: "pp", vs: "YoY" } },
    { id: "eps", label: "Diluted EPS", kind: "per_share", value: 3.85 },
  ],
};

const BAZI_SELECTION = paipanGolden.cases[0]!.selections[0]!.selection as unknown as BaziPaipanSelectionSnapshot;

const regStd = registerCatalog(standardCatalogJson as unknown as CatalogDefinition);
const regFin = registerCatalog(finUiCatalogJson as unknown as CatalogDefinition);
const regBazi = registerCatalog(baziUiCatalogJson as unknown as CatalogDefinition);
if (!regStd.ok || !regFin.ok || !regBazi.ok) {
  throw new Error("Failed to register S0 catalogs in NSH app");
}

const hostCatalogs = new Map<string, RegisteredCatalog>([
  [regStd.catalog.catalogId, regStd.catalog],
  [regFin.catalog.catalogId, regFin.catalog],
  [regBazi.catalog.catalogId, regBazi.catalog],
]);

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

const trustedSources = new Set(["mcp:findata-verified", "engine:iching-bazi-v0.9"]);

const resolver = (_name: string, entry: Record<string, unknown>) => {
  if (entry.ref === "kpi-v1") return { snapshotRoot: KPI_V1, sourceId: "mcp:findata-verified" };
  if (entry.ref === "kpi-v2") return { snapshotRoot: KPI_V2, sourceId: "mcp:findata-verified" };
  if (entry.ref === "bazi-0") return { snapshotRoot: BAZI_SELECTION, sourceId: "engine:iching-bazi-v0.9" };
  return null;
};

const rendererCatalogsFull = [
  buildCatalogFromJson(standardCatalogJson as unknown as CatalogDefinition),
  buildCatalogFromJson(finUiCatalogJson as unknown as CatalogDefinition),
  buildCatalogFromJson(baziUiCatalogJson as unknown as CatalogDefinition),
];

const rendererCatalogsFinOnly = [
  buildCatalogFromJson(standardCatalogJson as unknown as CatalogDefinition),
  buildCatalogFromJson(finUiCatalogJson as unknown as CatalogDefinition),
];

const domainRenderers = new Map<string, DomainComponentRenderer>([
  [
    "KpiStrip",
    ({ getProps }) => {
      const snap = () => toFinUiKpiSnapshotProp(unwrapResolved(getProps().snapshot) as KpiSnapshot);
      const locale = () => (unwrapResolved(getProps().locale) as "en" | "zh-Hans" | "zh-Hant" | undefined) ?? "en";
      return <KpiStrip snapshot={snap()} locale={locale()} />;
    },
  ],
  [
    "PaipanGrid",
    ({ getProps }) => {
      const sel = () => unwrapResolved(getProps().selection) as any;
      return <PaipanGrid selection={sel()} />;
    },
  ],
]);

function makeHostConfig(itemId: string, presentation: "card" | "report") {
  return {
    itemId,
    defaultCatalogId: "aimpact-inc/gen-ui/standard/v1",
    catalogs: hostCatalogs,
    adapters,
    presentation,
    profileEnabled: true,
    resolver,
    trustedSources,
    checkText: () => ({ ok: true as const }),
  };
}

// ---------------------------------------------------------------------------
// Scene 1: Real fin-ui KpiStrip + Real bazi-ui PaipanGrid + Reader /ui action
// ---------------------------------------------------------------------------
const readerState = new ReaderStateStore();

const domainHostItem = HostSurfaceItem.create(
  makeHostConfig("domain1", "card"),
  {
    components: [
      { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk", "mode_picker"] },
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
    ],
    bindings: {
      kpi_main: { ref: "kpi-v1" },
      bazi_main: { ref: "bazi-0" },
    },
  },
  { mode: "summary" },
);
if (!domainHostItem.ok) throw new Error(`domainHostItem create failed: ${JSON.stringify(domainHostItem.errors)}`);

const domainController = new SurfaceLifecycleController({
  botId: "bot-a",
  itemKey: "domain1",
  catalogs: rendererCatalogsFull,
  readerState,
  profileEnabled: true,
});
domainController.applyReadEnvelope(domainHostItem.item.readForRenderer(domainController.supportedCatalogIds()), 1);

// ---------------------------------------------------------------------------
// Scene 2: Real NSH List rev swap keeping next-row Y, active tab, and focus
// ---------------------------------------------------------------------------
const listHostItem = HostSurfaceItem.create(
  makeHostConfig("listcard1", "card"),
  {
    components: [
      { id: "root", component: "Tabs", tabs: [{ id: "kpi", title: "KPI", child: "kpi_blk" }, { id: "notes", title: "Notes", child: "note_in" }] },
      {
        id: "kpi_blk",
        component: "KpiStrip",
        "@catalogId": "aimpact-inc/fin-ui/v1",
        snapshot: { "@path": "/bindings/kpi_list" },
        locale: "en",
      },
      {
        id: "note_in",
        component: "TextField",
        label: "Rev 1 summary",
        value: { "@path": "/ui/note" },
      },
    ],
    bindings: { kpi_list: { ref: "kpi-v1" } },
  },
  { note: "" },
);
if (!listHostItem.ok) throw new Error("listHostItem create failed");

const listController = new SurfaceLifecycleController({
  botId: "bot-a",
  itemKey: "listcard1",
  catalogs: rendererCatalogsFull,
  readerState,
  profileEnabled: true,
});
listController.applyReadEnvelope(listHostItem.item.readForRenderer(listController.supportedCatalogIds()), 1);

// ---------------------------------------------------------------------------
// Scene 3: D2 Filter keep/reset + print projection
// ---------------------------------------------------------------------------
const filterHostItem = HostSurfaceItem.create(makeHostConfig("filter1", "report"), {
  components: [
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
      snapshot: { "@path": "/bindings/kpi_flt" },
      locale: "en",
    },
    {
      id: "nar_ann",
      component: "Narrative",
      text: "Annual view v1",
      citations: ["kpi_blk"],
      visibleWhen: { filter: "period", in: ["annual"] },
    },
    {
      id: "nar_qtr",
      component: "Narrative",
      text: "Quarterly view v1",
      citations: ["kpi_blk"],
      visibleWhen: { filter: "period", in: ["quarterly"] },
    },
  ],
  bindings: { kpi_flt: { ref: "kpi-v1" } },
});
if (!filterHostItem.ok) throw new Error("filterHostItem create failed");

const filterController = new SurfaceLifecycleController({
  botId: "bot-a",
  itemKey: "filter1",
  catalogs: rendererCatalogsFull,
  readerState,
  profileEnabled: true,
});
filterController.applyReadEnvelope(filterHostItem.item.readForRenderer(filterController.supportedCatalogIds()), 1);

// ---------------------------------------------------------------------------
// Scene 4: UpgradeRequired in-place block substitution with real fin-ui sibling
// ---------------------------------------------------------------------------
const upgradeController = new SurfaceLifecycleController({
  botId: "bot-a",
  itemKey: "upgrade1",
  catalogs: rendererCatalogsFinOnly,
  readerState,
  profileEnabled: true,
});
upgradeController.applyReadEnvelope(domainHostItem.item.readForRenderer(upgradeController.supportedCatalogIds()), 1);

// ---------------------------------------------------------------------------
// Scene 5: keyed siblings: a revision inserts a sibling before a focused input and a repeated reference
// ---------------------------------------------------------------------------
const siblingComponents = (children: string[]) => [
  { id: "root", component: "Column", children },
  { id: "banner", component: "Text", text: "Inserted banner" },
  { id: "tag", component: "Text", text: "Repeated tag" },
  { id: "sib_in", component: "TextField", label: "Sibling note", value: { "@path": "/ui/sib" } },
];
const siblingHostItem = HostSurfaceItem.create(
  makeHostConfig("sib1", "card"),
  { components: siblingComponents(["tag", "tag", "sib_in"]), bindings: {} },
  { sib: "" },
);
if (!siblingHostItem.ok) throw new Error(`siblingHostItem create failed: ${JSON.stringify(siblingHostItem.errors)}`);

const siblingController = new SurfaceLifecycleController({
  botId: "bot-a",
  itemKey: "sib1",
  catalogs: rendererCatalogsFull,
  readerState,
  profileEnabled: true,
});
siblingController.applyReadEnvelope(
  siblingHostItem.item.readForRenderer(siblingController.supportedCatalogIds()),
  1,
);
const siblingDiagnostics: { current: (() => NshAdapterDiagnostics) | null } = { current: null };

// ---------------------------------------------------------------------------
// Reactive signals driving scenes & diagnostics
// ---------------------------------------------------------------------------
const activeScene = signal<"domain" | "list" | "filter" | "upgrade" | "siblings">("domain");
const domainTick = signal(0);
const listTick = signal(0);
const filterTick = signal(0);
const upgradeTick = signal(0);
const siblingTick = signal(0);
const siblingKeys = signal("");
const blurCount = signal(0);
const statusLine = signal("ready");
const printSummary = signal("");
const lifecycleSummary = signal("");
const mountedDomain = signal(true);

const LIST_ROWS = [
  { id: "row-top", kind: "text" as const, label: "Top transcript row" },
  { id: "row-card", kind: "card" as const, label: "Card row" },
  { id: "next-row", kind: "text" as const, label: "Next transcript row" },
];

function updatePrintSummary() {
  const selection = readerState.getFilterSelection("bot-a", "filter1", filterController.components);
  const otherSelection = readerState.getFilterSelection("bot-a", "filter_other", filterController.components);
  const visible = projectVisibleForPrint(filterController.components, selection);
  const visibleNarratives = visible
    .filter((c) => c.component === "Narrative")
    .map((c) => String(c.text ?? ""));
  printSummary.set(
    `PRINT:${selection.period ?? "none"}:other=${otherSelection.period ?? "none"}:${visibleNarratives.join(",")}`,
  );
}
updatePrintSummary();

// Host events from nsh/test drive rev swaps & lifecycle checks without stealing keyboard focus!
host.on("scene", (name: unknown) => {
  activeScene.set(name as "domain" | "list" | "filter" | "upgrade" | "siblings");
});

host.on("test_hardening", () => {
  let fnThrows = false;
  try {
    // eslint-disable-next-line no-new-func
    new Function("return 1")();
  } catch {
    fnThrows = true;
  }
  const protoFrozen = Object.isFrozen(Object.prototype);
  statusLine.set(`HARDENED:${fnThrows}:${protoFrozen}`);
});

host.on("attempt_host_path_write", () => {
  const r1 = domainController.applyReaderWrite("/bindings/kpi_main", { hacked: true });
  const r2 = domainController.applyReaderWrite("/status/kpi_blk", "failed");
  statusLine.set(`BLOCKED:${!r1.ok && !r2.ok}:rev=${domainController.mountedRev}`);
});

host.on("swap_list_rev2", async () => {
  const retryRes = await listHostItem.item.retryBlock("kpi_blk", async () => ({
    snapshotRoot: KPI_V2,
    sourceId: "mcp:findata-verified",
  }));
  if (!retryRes.ok) throw new Error(`retry failed: ${JSON.stringify(retryRes)}`);
  const editRes = listHostItem.item.edit({
    baseRev: retryRes.rev,
    submission: {
      components: [
        { id: "root", component: "Tabs", tabs: [{ id: "kpi", title: "KPI", child: "kpi_blk" }, { id: "notes", title: "Notes", child: "note_in" }] },
        {
          id: "kpi_blk",
          component: "KpiStrip",
          "@catalogId": "aimpact-inc/fin-ui/v1",
          snapshot: { "@path": "/bindings/kpi_list" },
          locale: "en",
        },
        {
          id: "note_in",
          component: "TextField",
          label: "Rev 2 summary",
          value: { "@path": "/ui/note" },
        },
      ],
      bindings: {},
    },
  });
  if (!editRes.ok) throw new Error(`edit failed: ${JSON.stringify(editRes)}`);
  listController.applyReadEnvelope(listHostItem.item.readForRenderer(listController.supportedCatalogIds()), editRes.rev);
  listTick.update((n) => n + 1);
  statusLine.set(`LIST_REV:${listController.mountedRev}:blurs=${blurCount()}`);
});

host.on("filter_retry_rev2", async () => {
  const retryRes = await filterHostItem.item.retryBlock("kpi_blk", async () => ({
    snapshotRoot: KPI_V2,
    sourceId: "mcp:findata-verified",
  }));
  if (!retryRes.ok) throw new Error(`filter retry failed: ${JSON.stringify(retryRes)}`);
  filterController.applyReadEnvelope(filterHostItem.item.readForRenderer(filterController.supportedCatalogIds()), retryRes.rev);
  filterTick.update((n) => n + 1);
  updatePrintSummary();
});

host.on("filter_drop_quarterly_rev3", () => {
  const cur = filterHostItem.item.snapshot();
  const editRes = filterHostItem.item.edit({
    baseRev: cur.rev,
    submission: {
      components: [
        { id: "root", component: "Column", children: ["flt", "kpi_blk", "nar_ann"] },
        {
          id: "flt",
          component: "FilterBar",
          filterId: "period",
          label: "Period",
          defaultValue: "annual",
          options: [{ value: "annual", label: "Annual" }],
        },
        {
          id: "kpi_blk",
          component: "KpiStrip",
          "@catalogId": "aimpact-inc/fin-ui/v1",
          snapshot: { "@path": "/bindings/kpi_flt" },
          locale: "en",
        },
        {
          id: "nar_ann",
          component: "Narrative",
          text: "Annual view v3",
          citations: ["kpi_blk"],
          visibleWhen: { filter: "period", in: ["annual"] },
        },
      ],
      bindings: {},
    },
  });
  if (!editRes.ok) throw new Error(`filter rev3 edit failed: ${JSON.stringify(editRes)}`);
  filterController.applyReadEnvelope(filterHostItem.item.readForRenderer(filterController.supportedCatalogIds()), editRes.rev);
  filterTick.update((n) => n + 1);
  updatePrintSummary();
});

host.on("refresh_print_summary", () => {
  updatePrintSummary();
});

let lifecycleReadCalls = 0;

function makeSyntheticEnvelope(rev: number, snapshotRoot: KpiSnapshot) {
  const env = domainHostItem.item.readForRenderer(domainController.supportedCatalogIds());
  if (env.kind !== "surface") throw new Error("Expected surface envelope");
  return {
    ...env,
    rev,
    createSurface: {
      ...env.createSurface,
      createSurface: {
        ...env.createSurface.createSurface,
        surfaceId: `domain1.r${rev}`,
        dataModel: {
          ...env.createSurface.createSurface.dataModel,
          bindings: {
            ...env.createSurface.createSurface.dataModel.bindings,
            kpi_main: snapshotRoot,
          },
        },
      },
    },
  };
}

function pollDomainProjection(projectionRev: number, hostReturnedRev: number, snapshotRoot: KpiSnapshot): void {
  if (!domainController.shouldReadForProjection(projectionRev)) return;
  domainController.markReadRequested(projectionRev);
  lifecycleReadCalls += 1;
  domainController.applyReadEnvelope(makeSyntheticEnvelope(hostReturnedRev, snapshotRoot), projectionRev);
}

host.on("check_same_rev_and_remount", () => {
  // 1. Re-reading the same rev raises no error and skips duplicate createSurface.
  const createCountBefore = domainController.events.filter((e) => e.type === "createSurface").length;
  domainController.applyReadEnvelope(domainHostItem.item.readForRenderer(domainController.supportedCatalogIds()), 1);
  const createCountAfterSame = domainController.events.filter((e) => e.type === "createSurface").length;
  const sameRevSkipped = domainController.events.some((e) => e.type === "sameRevSkipped");

  // 2. Unmount emits deleteSurface; immediately remount rev 1 and assert recreated rev 1 surface directly.
  mountedDomain.set(false);
  domainController.unmount();
  const unmountedClean = domainController.mountedRev === null && domainController.mountedSurfaceId === null;
  const deletedOnUnmount = domainController.events.some((e) => e.type === "deleteSurface" && e.surfaceId === "domain1.r1");

  domainController.applyReadEnvelope(domainHostItem.item.readForRenderer(domainController.supportedCatalogIds()), 1);
  mountedDomain.set(true);
  domainTick.update((n) => n + 1);

  const createCountAfterRemount = domainController.events.filter((e) => e.type === "createSurface").length;
  const remountedRev1 =
    domainController.mountedRev === 1 &&
    domainController.mountedSurfaceId === "domain1.r1" &&
    createCountAfterRemount === createCountBefore + 1;

  lifecycleSummary.set(
    `REMOUNT:sameSkipped=${sameRevSkipped}:noDupCreate=${createCountBefore === createCountAfterSame}:unmounted=${unmountedClean}:deleted=${deletedOnUnmount}:remountedRev1=${remountedRev1}:mountedRev=${domainController.mountedRev}`,
  );
});

host.on("check_stale_newer_than_mounted", () => {
  // 3. Projection advances to rev 3 while mountedRev is 1, and lagging Host returns rev 2 (1 < 2 < 3):
  //    must drop rev 2 (even though 2 > mounted 1), clear in-flight marker, keep mountedRev === 1,
  //    and NOT issue a second read on repeated polls at projectionRev = 3.
  lifecycleReadCalls = 0;
  pollDomainProjection(3, 2, KPI_V2);
  const inFlightClearedAfterStale = domainController.inFlightProjectionRev === null;
  pollDomainProjection(3, 2, KPI_V2);
  pollDomainProjection(3, 2, KPI_V2);
  domainTick.update((n) => n + 1);

  const staleEvent = domainController.events.findLast((e) => e.type === "staleDropped");
  lifecycleSummary.set(
    `STALE:reads=${lifecycleReadCalls}:mountedRev=${domainController.mountedRev}:surface=${domainController.mountedSurfaceId}:droppedRev=${staleEvent?.rev ?? "none"}:inFlightCleared=${inFlightClearedAfterStale}`,
  );
});

host.on("check_fresh_advance", () => {
  // 4. When projection advances to rev 4 and Host returns rev 4, issues exactly one fresh read and mounts rev 4.
  pollDomainProjection(4, 4, KPI_V2);
  domainTick.update((n) => n + 1);
  lifecycleSummary.set(
    `FRESH:reads=${lifecycleReadCalls}:mountedRev=${domainController.mountedRev}:surface=${domainController.mountedSurfaceId}`,
  );
});

// Upgrade projection revision: reads for projections 1 and 2 are both in flight when their upgrade_required
// completions settle in `order`. Uses only the controller API that the polling renderer drives.
function runUpgradeProjectionOrderProbe(order: "forward" | "reverse"): string {
  const controller = new SurfaceLifecycleController({
    botId: "bot-a",
    itemKey: `upgrade-order-${order}`,
    catalogs: rendererCatalogsFinOnly,
    readerState,
    profileEnabled: true,
  });
  const reads: number[] = [];
  const poll = (projectionRev: number) => {
    if (!controller.shouldReadForProjection(projectionRev)) return;
    controller.markReadRequested(projectionRev);
    reads.push(projectionRev);
  };
  const upgradeFor = (projectionRev: number): RendererReadEnvelope => ({
    kind: "upgrade_required",
    scope: "envelope",
    reason: "unknown_item_catalog",
    missingCatalogIds: [`example/projection-${projectionRev}/v1`],
  });

  poll(1);
  poll(2);
  const completionOrder = order === "reverse" ? [2, 1] : [1, 2];
  for (const projectionRev of completionOrder) {
    controller.applyReadEnvelope(upgradeFor(projectionRev), projectionRev);
  }
  const missing = controller.upgradeRequired?.missingCatalogIds.join(",") ?? "none";
  poll(2);
  poll(2);
  const readsAtHandled = reads.join(",");
  poll(3);
  return `${order}:missing=${missing}:reads=${readsAtHandled}:advanced=${reads.join(",")}`;
}

host.on("check_upgrade_projection_order", () => {
  lifecycleSummary.set(
    `UPGRADE_ORDER:${runUpgradeProjectionOrderProbe("reverse")}|${runUpgradeProjectionOrderProbe("forward")}`,
  );
});

host.on("swap_siblings_rev2", () => {
  const cur = siblingHostItem.item.snapshot();
  const editRes = siblingHostItem.item.edit({
    baseRev: cur.rev,
    submission: { components: siblingComponents(["banner", "tag", "tag", "sib_in"]), bindings: {} },
  });
  if (!editRes.ok) throw new Error(`sibling edit failed: ${JSON.stringify(editRes)}`);
  siblingController.applyReadEnvelope(
    siblingHostItem.item.readForRenderer(siblingController.supportedCatalogIds()),
    editRes.rev,
  );
  siblingTick.update((n) => n + 1);
  statusLine.set(`SIB_REV:${siblingController.mountedRev}:blurs=${blurCount()}`);
});

host.on("report_sibling_keys", () => {
  const diag = siblingDiagnostics.current?.();
  const entries = Object.values(diag?.mountedNodes ?? {})
    .filter((n) => n.componentId === "tag" || n.componentId === "sib_in")
    .map((n) => ({ componentId: n.componentId, renderKey: n.renderKey, viewId: n.viewId }));
  siblingKeys.set(`SIBKEYS:${JSON.stringify(entries)}`);
});

function App() {
  return (
    <View class="flex-1 bg-background p-4 gap-3">
      <Text testID="status-line" class="text-xs text-muted-foreground">{statusLine()}</Text>
      <Text testID="print-summary" class="text-xs text-muted-foreground">{printSummary()}</Text>
      <Text testID="lifecycle-summary" class="text-xs text-muted-foreground">{lifecycleSummary()}</Text>
      <Text testID="sibling-keys" class="text-xs text-muted-foreground">{siblingKeys()}</Text>

      <If when={activeScene() === "domain" && mountedDomain()}>
        <A2uiNshSurface
          botId="bot-a"
          itemKey="domain1"
          controller={domainController}
          readerState={readerState}
          domainRenderers={domainRenderers}
          revTick={() => domainTick()}
        />
      </If>

      <If when={activeScene() === "list"}>
        <List
          testID="s0-real-list"
          each={LIST_ROWS}
          keyExtractor={(row) => row.id}
          estimatedItemSize={260}
          class="flex-1"
        >
          {(row) => (
            <View>
              <If when={row().kind === "text"}>
                <View testID={row().id} class="h-16 justify-center border-b border-border px-2">
                  <Text class="text-sm text-foreground">{row().label}</Text>
                </View>
              </If>
              <If when={row().kind === "card"}>
                <View testID="row-card" class="h-64 overflow-hidden border-b border-border p-2">
                  <A2uiNshSurface
                    botId="bot-a"
                    itemKey="listcard1"
                    controller={listController}
                    readerState={readerState}
                    domainRenderers={domainRenderers}
                    revTick={() => listTick()}
                    onInputBlur={() => blurCount.update((n) => n + 1)}
                  />
                </View>
              </If>
            </View>
          )}
        </List>
      </If>

      <If when={activeScene() === "filter"}>
        <A2uiNshSurface
          botId="bot-a"
          itemKey="filter1"
          controller={filterController}
          readerState={readerState}
          domainRenderers={domainRenderers}
          revTick={() => filterTick()}
        />
      </If>

      <If when={activeScene() === "siblings"}>
        <A2uiNshSurface
          botId="bot-a"
          itemKey="sib1"
          controller={siblingController}
          readerState={readerState}
          domainRenderers={domainRenderers}
          revTick={() => siblingTick()}
          onInputBlur={() => blurCount.update((n) => n + 1)}
          diagnosticsRef={siblingDiagnostics}
        />
      </If>

      <If when={activeScene() === "upgrade"}>
        <A2uiNshSurface
          botId="bot-a"
          itemKey="upgrade1"
          controller={upgradeController}
          readerState={readerState}
          domainRenderers={domainRenderers}
          revTick={() => upgradeTick()}
        />
      </If>
    </View>
  );
}

mount(App);
