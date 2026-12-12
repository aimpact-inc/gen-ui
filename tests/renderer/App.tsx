import { host, List, mount, signal, Text, View, type Signal } from "nsh";
import { Button } from "nsh/base";
import { KLine, KpiStrip } from "fin-ui";
import standardCatalogJson from "../../fixtures/catalogs/standard/catalog.json";
import finUiCatalogJson from "../../fixtures/catalogs/fin-ui/catalog.json";
import {
  deriveKpiStatus,
  extractKpiEvidence,
  extractKpiSubjectCodes,
  toFinUiKpiSnapshotProp,
  validateKpiSnapshot,
  type KpiSnapshot,
} from "../../fixtures/catalogs/fin-ui/snapshot.ts";
import {
  registerCatalog,
  type CatalogDefinition,
  type RegisteredCatalog,
} from "../../src/host/index.ts";
import { HostSurfaceItem } from "../../spike/host/report.ts";
import type { DomainComponentAdapter } from "../../spike/host/types.ts";
import {
  CatalogRegistry,
  GenUiItem,
  ModelText,
  GenUiRenderer,
  type ComponentInstance,
  type ItemAppearance,
  type ItemController,
  type ItemProjection,
  type LifecycleEvent,
  type ReadResult,
  type RendererDiagnostic,
  type SurfaceInspection,
  type SurfaceRead,
} from "../../src/index.ts";
import { filterValue, propComponent, propComponentWithContext, standardFixtureComponents, visibleWhenRule } from "./support/catalogs.tsx";
import { ScriptedSource } from "./support/source.ts";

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
  ...KPI_V1,
  items: [
    { id: "rev", label: "Revenue", kind: "amount", value: 142.8, change: { value: 15.1, unit: "percent", vs: "YoY" } },
    { id: "gm", label: "Gross Margin", kind: "percent", value: 47.2, change: { value: 2.1, unit: "pp", vs: "YoY" } },
    { id: "eps", label: "Diluted EPS", kind: "per_share", value: 3.85 },
  ],
};

/** Sixty trading sessions, oldest first. */
const BARS = Array.from({ length: 60 }, (_, i) => {
  const day = new Date(Date.UTC(2026, 8, 1) + i * 86_400_000).toISOString().slice(0, 10);
  const close = 100 + Math.round(Math.sin(i / 4) * 800) / 100 + i * 0.1;
  return { date: day, open: close - 0.5, high: close + 1, low: close - 1.2, close, volume: 1_000_000 + i * 1_000 };
});

// --- Host (S0 spike admission) for Host-backed scenes -------------------------------------------------------------
const hostCatalogs = new Map<string, RegisteredCatalog>();
for (const doc of [standardCatalogJson, finUiCatalogJson]) {
  const reg = registerCatalog(doc as unknown as CatalogDefinition);
  if (!reg.ok) throw new Error("Failed to register catalogs in the Host");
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
]);

function hostItem(itemId: string, presentation: "card" | "report", submission: unknown, ui?: Record<string, unknown>) {
  const created = HostSurfaceItem.create(
    {
      itemId,
      defaultCatalogId: "aimpact-inc/gen-ui/standard/v1",
      catalogs: hostCatalogs,
      adapters,
      presentation,
      profileEnabled: true,
      resolver: (_name, entry) =>
        entry.ref === "kpi-v1" ? { snapshotRoot: KPI_V1, sourceId: "mcp:findata-verified" } : null,
      trustedSources: new Set(["mcp:findata-verified"]),
      checkText: () => ({ ok: true as const }),
    },
    submission,
    ui,
  );
  if (!created.ok) throw new Error(`${itemId} create failed: ${JSON.stringify(created.errors)}`);
  return created.item;
}

const kpiBlock = (binding: string) => ({
  id: "kpi_blk",
  component: "KpiStrip",
  "@catalogId": "aimpact-inc/fin-ui/v1",
  snapshot: { "@path": `/bindings/${binding}` },
  locale: "en",
});

const listComponents = (label: string) => [
  { id: "root", component: "Tabs", tabs: [{ id: "kpi", title: "KPI", child: "kpi_blk" }, { id: "notes", title: "Notes", child: "note_in" }] },
  kpiBlock("kpi_list"),
  { id: "note_in", component: "TextField", label, value: { "@path": "/ui/note" } },
];
const listHost = hostItem("listcard1", "card", { components: listComponents("Rev 1 summary"), bindings: { kpi_list: { ref: "kpi-v1" } } }, { note: "" });

const filterComponents = (quarterly: boolean, version: string) => [
  { id: "root", component: "Column", children: quarterly ? ["flt", "kpi_blk", "nar_ann", "nar_qtr"] : ["flt", "kpi_blk", "nar_ann"] },
  {
    id: "flt",
    component: "FilterBar",
    filterId: "period",
    label: "Period",
    defaultValue: "annual",
    options: quarterly ? [{ value: "annual", label: "Annual" }, { value: "quarterly", label: "Quarterly" }] : [{ value: "annual", label: "Annual" }],
  },
  kpiBlock("kpi_flt"),
  { id: "nar_ann", component: "Narrative", text: `Annual view ${version}`, citations: ["kpi_blk"], visibleWhen: { filter: "period", in: ["annual"] } },
  ...(quarterly
    ? [{ id: "nar_qtr", component: "Narrative", text: "Quarterly view v1", citations: ["kpi_blk"], visibleWhen: { filter: "period", in: ["quarterly"] } }]
    : []),
];
const filterHost = hostItem("filter1", "report", { components: filterComponents(true, "v1"), bindings: { kpi_flt: { ref: "kpi-v1" } } });

const siblingComponents = (children: string[]) => [
  { id: "root", component: "Column", children },
  { id: "banner", component: "Text", text: "Inserted banner" },
  { id: "tag", component: "Text", text: "Repeated tag" },
  { id: "sib_in", component: "TextField", label: "Sibling note", value: { "@path": "/ui/sib" } },
];
const siblingHost = hostItem("sib1", "card", { components: siblingComponents(["tag", "tag", "sib_in"]), bindings: {} }, { sib: "" });

const hostItems = new Map<string, ReturnType<typeof hostItem>>([
  ["listcard1", listHost],
  ["filter1", filterHost],
  ["sib1", siblingHost],
]);

// --- Synthetic surfaces for lifecycle, K-line, profile and O2 scenes -------------------------------------------------
function surface(itemKey: string, rev: number, components: readonly ComponentInstance[], dataModel: Record<string, unknown>): SurfaceRead {
  return {
    kind: "surface",
    rev,
    createSurface: {
      version: "1.0",
      createSurface: {
        surfaceId: `${itemKey}.r${rev}`,
        catalogId: "aimpact-inc/gen-ui/standard/v1",
        sendDataModel: false,
        components,
        dataModel,
      },
    },
  };
}

const lifecycleSurface = (rev: number, kpi: KpiSnapshot) =>
  surface("life1", rev, [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock("kpi_main")], {
    bindings: { kpi_main: kpi },
    status: { kpi_blk: "ready" },
    ui: {},
  });

const klineSurface = (rev: number) =>
  surface(
    "kline1",
    rev,
    [
      { id: "root", component: "Column", children: ["note", "chart"] },
      { id: "note", component: "Text", text: `Chart note r${rev}` },
      { id: "chart", component: "KLine", "@catalogId": "test/kline/v1", bars: { "@path": "/bindings/bars" } },
    ],
    { bindings: { bars: BARS }, status: {}, ui: {} },
  );

/** Reader inputs bound to Host-owned paths: what admission rejects, the renderer guard must also refuse. */
const profileSurface = (rev: number) =>
  surface(
    "prof1",
    rev,
    [
      { id: "root", component: "Column", children: ["kpi_blk", "status_pick", "binding_in"] },
      kpiBlock("kpi_main"),
      {
        id: "status_pick",
        component: "ChoicePicker",
        label: "Status",
        value: { "@path": "/status/kpi_blk" },
        options: [{ value: "ready", label: "Ready" }, { value: "failed", label: "Failed" }],
      },
      { id: "binding_in", component: "TextField", label: "Binding", value: { "@path": "/bindings/kpi_main/currency" } },
    ],
    { bindings: { kpi_main: KPI_V1 }, status: { kpi_blk: "ready" }, ui: {} },
  );

/** A 50-component report surface: a column of 49 narratives whose text carries the revision. */
const reportSurface = (rev: number) =>
  surface(
    "o2report",
    rev,
    [
      { id: "root", component: "Column", children: Array.from({ length: 49 }, (_, i) => `n${i}`) },
      ...Array.from({ length: 49 }, (_, i) => ({ id: `n${i}`, component: "Narrative", text: `Paragraph ${i} of revision ${rev}` })),
    ],
    { bindings: {}, status: {}, ui: {} },
  );

/** Model text in a prop the catalog declares `markdown-subset`, and one carrying raw HTML. */
const richSurface = (rev: number) =>
  surface(
    "rich1",
    rev,
    [
      { id: "root", component: "Column", children: ["body", "html"] },
      { id: "body", component: "Rich", "@catalogId": "test/rich/v1", text: "Revenue **grew 12%** in *Q3*" },
      { id: "html", component: "Rich", "@catalogId": "test/rich/v1", text: "Hidden <b>99</b>" },
    ],
    { bindings: {}, status: {}, ui: {} },
  );

/** A submit button, a component listing its accepted actions, and a component no catalog implements. */
const miscSurface = (rev: number) =>
  surface(
    "misc1",
    rev,
    [
      { id: "root", component: "Column", children: ["go", "accepted", "mystery"] },
      {
        id: "go",
        component: "Button",
        label: "Go",
        action: { event: { name: "submit_choice", context: { choice: { "@path": "/ui/choice" }, fixed: "yes" } } },
      },
      { id: "accepted", component: "Accepted", "@catalogId": "test/probe/v1" },
      { id: "mystery", component: "FutureWidget" },
    ],
    { bindings: {}, status: {}, ui: { choice: "quarterly" } },
  );

/** A Host-bound block whose status the Host wrote as `failed`. */
const blockSurface = (rev: number) =>
  surface("blk1", rev, [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock("kpi_main")], {
    bindings: { kpi_main: KPI_V1 },
    status: { kpi_blk: "failed" },
    ui: {},
  });

/** The same component id and type, resolved from a different catalog in rev 2. */
const catalogSurface = (rev: number) =>
  surface(
    "cat1",
    rev,
    [
      { id: "root", component: "Column", children: ["label"] },
      { id: "label", component: "Label", "@catalogId": rev === 1 ? "test/label-a/v1" : "test/label-b/v1", text: "hello" },
    ],
    { bindings: {}, status: {}, ui: {} },
  );

/** A reader choice bound to `/ui/mode`; the Host's initial `/ui` is the same in every revision. */
const draftSurface = (rev: number) =>
  surface(
    "draft1",
    rev,
    [
      { id: "root", component: "Column", children: ["title", "mode_pick"] },
      { id: "title", component: "Text", text: `Draft r${rev}` },
      {
        id: "mode_pick",
        component: "ChoicePicker",
        label: "Period",
        value: { "@path": "/ui/mode" },
        options: [{ value: "annual", label: "Annual" }, { value: "quarterly", label: "Quarterly" }],
      },
    ],
    { bindings: {}, status: {}, ui: { mode: "annual" } },
  );

const synthetic = new Map<string, (rev: number) => SurfaceRead>([
  ["draft1", draftSurface],
  ["cat1", catalogSurface],
  ["rich1", richSurface],
  ["misc1", miscSurface],
  ["blk1", blockSurface],
  ["kline1", klineSurface],
  ["prof1", profileSurface],
  ["o2report", reportSurface],
]);

// --- Renderer (public API) ----------------------------------------------------------------------------------------
const diagnostics: RendererDiagnostic[] = [];
/** Lifecycle event times, for the O2 split between surface processing and rendering. */
const stamps: Array<[string, number]> = [];
const now = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());
const lifecycle: LifecycleEvent[] = [];
const blurCount = signal(0);
const registry = new CatalogRegistry();
registry.register({
  definition: standardCatalogJson as never,
  components: standardFixtureComponents({ textFieldDrafts: true, onInputBlur: () => blurCount.update((n) => n + 1) }),
  visibility: visibleWhenRule,
});
registry.register({
  definition: finUiCatalogJson as never,
  components: {
    KpiStrip: propComponent((props) => <KpiStrip snapshot={toFinUiKpiSnapshotProp(props().snapshot as KpiSnapshot) as never} locale="en" />),
  },
});
registry.register({
  definition: {
    catalogId: "test/kline/v1",
    protocolVersion: "1.0",
    components: {
      KLine: { type: "object", properties: { component: { const: "KLine" }, bars: { $ref: "common_types.json#/$defs/DataBinding" } }, required: ["component", "bars"] },
    },
  },
  components: {
    KLine: propComponent((props) => (
      <KLine data={props().bars as never} class="h-64" accessibilityLabel="K-line chart" crosshairClass="stroke-muted-foreground" labelClass="text-xs text-muted-foreground" />
    )),
  },
});

registry.register({
  definition: {
    catalogId: "test/rich/v1",
    protocolVersion: "1.0",
    components: {
      Rich: {
        type: "object",
        metadata: { extensions: { com_aimpact_genui: { textFormat: { text: "markdown-subset" } } } },
        properties: { component: { const: "Rich" }, text: { type: "string" } },
        required: ["component", "text"],
      },
    },
  },
  components: { Rich: propComponentWithContext((ctx) => <ModelText ctx={ctx} prop="text" testID={`rich-${ctx.componentId}`} />) },
});

registry.register({
  definition: {
    catalogId: "test/probe/v1",
    protocolVersion: "1.0",
    components: { Accepted: { type: "object", properties: { component: { const: "Accepted" } }, required: ["component"] } },
  },
  components: {
    Accepted: propComponentWithContext((ctx) => (
      <Text>{`ACCEPTED:${ctx.acceptedActions().map((a) => `${a.sourceComponentId}/${a.name}`).join(",")}`}</Text>
    )),
  },
});

for (const [catalogId, prefix] of [["test/label-a/v1", "A"], ["test/label-b/v1", "B"]] as const) {
  registry.register({
    definition: {
      catalogId,
      protocolVersion: "1.0",
      components: {
        Label: { type: "object", properties: { component: { const: "Label" }, text: { type: "string" } }, required: ["component", "text"] },
      },
    },
    components: { Label: propComponent((props) => <Text>{`${prefix}:${String(props().text)}`}</Text>) },
  });
}

/** Pending `read()` replies by item, for scenes that settle reads out of order. */
const deferred = new Map<string, Array<(result: ReadResult) => void>>();
let lifecycleRead: () => ReadResult = () => lifecycleSurface(1, KPI_V1);

const source = new ScriptedSource(() => {
  throw new Error("unreachable");
});
const renderer = new GenUiRenderer({
  registry,
  source,
  profile: true,
  diagnostics: (d) => diagnostics.push(d),
  onLifecycle: (e) => {
    lifecycle.push(e);
    stamps.push([e.type, now()]);
  },
});
const supported = () => new Set(renderer.supportedCatalogIds());
source.respond = (_botId, itemKey) => {
  const hosted = hostItems.get(itemKey);
  if (hosted) return hosted.readForRenderer(supported()) as unknown as ReadResult;
  if (itemKey === "life1") return lifecycleRead();
  if (itemKey === "upg1") return { kind: "upgrade_required", reason: "unknown_item_catalog", missingCatalogIds: ["example/future/v1"] };
  const make = synthetic.get(itemKey);
  if (make) return make(projections.get(itemKey)!().rev);
  throw new Error(`no read for ${itemKey}`);
};
const baseRead = source.read.bind(source);
source.read = (botId, itemKey) => {
  const queue = deferred.get(itemKey);
  if (!queue) return baseRead(botId, itemKey);
  source.reads.push(itemKey);
  return new Promise((resolve) => queue.push(resolve));
};

// --- Projections ----------------------------------------------------------------------------------------------------
const projections = new Map<string, Signal<ItemProjection>>();
function projection(itemKey: string, rev: number) {
  const p = signal<ItemProjection>({ rev, acceptedActions: [] });
  projections.set(itemKey, p);
  return p;
}
const listProjection = projection("listcard1", 1);
const filterProjection = projection("filter1", 1);
const siblingProjection = projection("sib1", 1);
const lifeProjection = projection("life1", 1);
const klineProjection = projection("kline1", 1);
const profProjection = projection("prof1", 1);
const reportProjection = projection("o2report", 1);
const richProjection = projection("rich1", 1);
const catalogProjection = projection("cat1", 1);
const miscProjection = projection("misc1", 1);
const blockProjection = projection("blk1", 1);
const upgradeProjection = projection("upg1", 1);
const draftProjection = projection("draft1", 1);
const advance = (p: Signal<ItemProjection>, rev: number) => p.set({ rev, acceptedActions: [] });

const controllers = new Map<string, ItemController>();
const inspections = new Map<string, () => SurfaceInspection>();

// --- Scenes ---------------------------------------------------------------------------------------------------------
type Scene = "list" | "filter" | "lifecycle" | "siblings" | "kline" | "profile" | "o2" | "rich" | "misc" | "block" | "upgrade" | "catalog" | "draft";
const scene = signal<Scene>("list");
const lifeMounted = signal(true);
const draftMounted = signal(true);
const statusLine = signal("ready");
const printSummary = signal("");
const summary = signal("");

host.on("scene", (name: unknown) => scene.set(name as Scene));

/** Print projection through the same visibility rule the renderer uses (ADR-068 D6). */
function updatePrintSummary(): void {
  const mounted = controllers.get("filter1")?.mounted;
  const components = mounted ? renderer.runtime.instances(mounted.surfaceId) : [];
  const reader = (itemKey: string) => (id: string) => renderer.readerState.get("bot-a", itemKey, id);
  const scope = { components: () => components, component: (id: string) => components.find((c) => c.id === id), readerValue: reader("filter1") };
  const visible = components.filter((c) => c.component === "Narrative" && visibleWhenRule(c, scope)).map((c) => String(c.text));
  printSummary.set(
    `PRINT:${filterValue(components, reader("filter1"), "period")}:other=${filterValue(components, reader("filter_other"), "period")}:${visible.join(",")}`,
  );
}

host.on("refresh_print_summary", updatePrintSummary);

host.on("swap_list_rev2", async () => {
  const retried = await listHost.retryBlock("kpi_blk", async () => ({ snapshotRoot: KPI_V2, sourceId: "mcp:findata-verified" }));
  if (!retried.ok) throw new Error(`retry failed: ${JSON.stringify(retried)}`);
  const edited = listHost.edit({ baseRev: retried.rev, submission: { components: listComponents("Rev 2 summary"), bindings: {} } });
  if (!edited.ok) throw new Error(`edit failed: ${JSON.stringify(edited)}`);
  advance(listProjection, edited.rev);
  statusLine.set(`LIST_REV:${edited.rev}:blurs=${blurCount()}`);
});

host.on("filter_retry_rev2", async () => {
  const retried = await filterHost.retryBlock("kpi_blk", async () => ({ snapshotRoot: KPI_V2, sourceId: "mcp:findata-verified" }));
  if (!retried.ok) throw new Error(`filter retry failed: ${JSON.stringify(retried)}`);
  advance(filterProjection, retried.rev);
});

host.on("filter_drop_quarterly_rev3", () => {
  const edited = filterHost.edit({ baseRev: filterHost.snapshot().rev, submission: { components: filterComponents(false, "v3"), bindings: {} } });
  if (!edited.ok) throw new Error(`filter rev3 edit failed: ${JSON.stringify(edited)}`);
  advance(filterProjection, edited.rev);
});

const creates = (itemKey: string) => lifecycle.filter((e) => e.type === "createSurface" && e.itemKey === itemKey).length;
const lifeController = () => controllers.get("life1")!;

host.on("check_same_rev_and_remount", async () => {
  const before = creates("life1");
  const readsBefore = source.readsOf("life1");
  // The projection reports rev 1 again: no read, no second createSurface.
  advance(lifeProjection, 1);
  await settle();
  const sameRevNoRead = source.readsOf("life1") === readsBefore && creates("life1") === before;

  lifeMounted.set(false);
  const deleted = lifecycle.some((e) => e.type === "deleteSurface" && e.surfaceId === "life1.r1");
  const surfaceGone = renderer.runtime.surface("life1.r1") === undefined;
  lifeMounted.set(true);
  await waitFor(() => creates("life1") === before + 1);
  summary.set(
    `REMOUNT:sameRevNoRead=${sameRevNoRead}:deleted=${deleted}:surfaceGone=${surfaceGone}:recreated=${creates("life1") === before + 1}:mountedRev=${lifeController().mounted?.rev}`,
  );
});

/** The draft item leaves the screen and comes back, like a List row scrolled out and in; `rev` advances it meanwhile. */
host.on("draft_remount", async (rev: unknown) => {
  const before = creates("draft1");
  draftMounted.set(false);
  if (typeof rev === "number") advance(draftProjection, rev);
  draftMounted.set(true);
  await waitFor(() => creates("draft1") === before + 1);
  summary.set(`DRAFT_REMOUNT:rev=${controllers.get("draft1")?.mounted?.rev}`);
});

/** The Host lags and answers the mounted rev for a newer projection: dropped, no second createSurface, no error. */
host.on("check_same_rev_completion", async () => {
  const before = creates("life1");
  const errors = diagnostics.filter((d) => d.kind === "a2ui_error").length;
  lifecycleRead = () => lifecycleSurface(1, KPI_V1);
  advance(lifeProjection, 2);
  await waitFor(() => lifecycle.some((e) => e.type === "staleDropped" && e.itemKey === "life1"));
  const dropped = lifecycle.findLast((e) => e.type === "staleDropped" && e.itemKey === "life1");
  summary.set(
    `SAMEREV:droppedRev=${dropped?.type === "staleDropped" ? dropped.rev : "none"}:noCreate=${creates("life1") === before}:noError=${diagnostics.filter((d) => d.kind === "a2ui_error").length === errors}:mounted=${lifeController().mounted?.surfaceId}`,
  );
});

let staleReads0 = 0;

host.on("check_stale", async () => {
  // The projection advances to rev 3 while the lagging Host still answers rev 2 (newer than mounted rev 1):
  // dropped, the read is no longer in flight, and repeated projections of rev 3 read nothing more.
  staleReads0 = source.readsOf("life1");
  lifecycleRead = () => lifecycleSurface(2, KPI_V2);
  advance(lifeProjection, 3);
  await waitFor(() => lifecycle.some((e) => e.type === "staleDropped" && e.itemKey === "life1"));
  advance(lifeProjection, 3);
  await settle();
  advance(lifeProjection, 3);
  await settle();
  const dropped = lifecycle.findLast((e) => e.type === "staleDropped" && e.itemKey === "life1");
  summary.set(
    `STALE:reads=${source.readsOf("life1") - staleReads0}:droppedRev=${dropped?.type === "staleDropped" ? dropped.rev : "none"}:projectionRev=${dropped?.type === "staleDropped" ? dropped.projectionRev : "none"}:inFlight=${lifeController().readsInFlight.join(",")}:mounted=${lifeController().mounted?.surfaceId}`,
  );
});

host.on("check_fresh", async () => {
  // The projection advances to rev 4: exactly one fresh read, rev 4 mounts, then the previous surface is deleted.
  const reads0 = source.readsOf("life1");
  lifecycleRead = () => lifecycleSurface(4, KPI_V2);
  advance(lifeProjection, 4);
  await waitFor(() => lifeController().mounted?.rev === 4);
  const order = lifecycle
    .filter((e) => e.itemKey === "life1" && (e.type === "createSurface" || e.type === "deleteSurface"))
    .slice(-2)
    .map((e) => `${e.type}:${"surfaceId" in e ? e.surfaceId : ""}`)
    .join(",");
  summary.set(
    `FRESH:reads=${source.readsOf("life1") - reads0}:order=${order}:r1Gone=${renderer.runtime.surface("life1.r1") === undefined}`,
  );
});

/**
 * Reads for projections 1 and 2 are both in flight and their `upgrade_required` replies settle in `order`:
 * projection 2's state wins, handled projection 2 is not read again, and projection 3 is read once.
 */
async function upgradeOrder(order: "forward" | "reverse"): Promise<string> {
  const itemKey = `upgrade-order-${order}`;
  deferred.set(itemKey, []);
  const controller = renderer.item("bot-a", itemKey);
  const reads = () => source.readsOf(itemKey);
  controller.setProjection({ rev: 1, acceptedActions: [] });
  controller.setProjection({ rev: 2, acceptedActions: [] });
  const replies = deferred.get(itemKey)!;
  const upgrade = (projectionRev: number): ReadResult => ({
    kind: "upgrade_required",
    reason: "unknown_item_catalog",
    missingCatalogIds: [`example/projection-${projectionRev}/v1`],
  });
  const settle = order === "reverse" ? [1, 0] : [0, 1];
  for (const index of settle) replies[index]!(upgrade(index + 1));
  await waitFor(() => controller.upgradeRequired !== null && reads() === 2);
  await Promise.resolve();
  const missing = controller.upgradeRequired?.missingCatalogIds.join(",");
  controller.setProjection({ rev: 2, acceptedActions: [] });
  const atHandled = reads();
  controller.setProjection({ rev: 3, acceptedActions: [] });
  controller.unmount();
  return `${order}:missing=${missing}:readsAtHandled=${atHandled}:advanced=${reads()}`;
}

host.on("check_upgrade_projection_order", async () => {
  summary.set(`UPGRADE_ORDER:${await upgradeOrder("reverse")}|${await upgradeOrder("forward")}`);
});

host.on("swap_siblings_rev2", () => {
  const edited = siblingHost.edit({ baseRev: siblingHost.snapshot().rev, submission: { components: siblingComponents(["banner", "tag", "tag", "sib_in"]), bindings: {} } });
  if (!edited.ok) throw new Error(`sibling edit failed: ${JSON.stringify(edited)}`);
  advance(siblingProjection, edited.rev);
  statusLine.set(`SIB_REV:${edited.rev}:blurs=${blurCount()}`);
});

host.on("report_keys", (itemKey: unknown) => {
  const diag = inspections.get(String(itemKey))?.();
  const entries = Object.values(diag?.mountedNodes ?? {}).map((n) => ({ componentId: n.componentId, renderKey: n.renderKey, viewId: n.viewId }));
  host.post("keys", entries);
});

host.on("swap_kline_rev2", () => advance(klineProjection, 2));
host.on("swap_catalog_rev2", () => advance(catalogProjection, 2));
host.on("recreate_catalog_surface", () => {
  const { createSurface } = catalogSurface(1).createSurface;
  renderer.runtime.process([
    { version: "1.0", deleteSurface: { surfaceId: createSurface.surfaceId } },
    { version: "1.0", createSurface: {
      ...createSurface,
      components: [{ id: "root", component: "Label", "@catalogId": "test/label-a/v1", text: "recreated" }],
    } },
  ]);
});

host.on("diagnostics", (kind: unknown) => host.post("diagnostics", diagnostics.filter((d) => d.kind === kind)));

host.on("source_log", () => host.post("source_log", { actions: source.actions, retries: source.retries, reads: source.reads }));

host.on("accept_go", () =>
  miscProjection.set({ rev: miscProjection().rev, acceptedActions: [{ sourceComponentId: "accepted", name: "submit_choice" }] }),
);

host.on("profile_state", () => {
  const mounted = controllers.get("prof1")?.mounted;
  const model = mounted ? renderer.runtime.surface(mounted.surfaceId)?.dataModel : undefined;
  host.post("profile", {
    rev: mounted?.rev,
    status: model?.get("/status/kpi_blk"),
    currency: model?.get("/bindings/kpi_main/currency"),
    blocked: diagnostics.filter((d) => d.kind === "write_blocked").map((d) => (d as { path: string }).path),
  });
});

/**
 * O2: swap revisions of the 50-component report surface inside the List, `runs` times. Each sample is the time
 * from the projection advance to the new revision mounted and rendered (the read reply settles in a microtask).
 */
host.on("measure_rev_swap", async (runs: unknown) => {
  const samples: number[] = [];
  const processed: number[] = [];
  const controller = controllers.get("o2report")!;
  for (let i = 0; i < Number(runs); i += 1) {
    const rev = reportProjection().rev + 1;
    const start = now();
    advance(reportProjection, rev);
    controller.setProjection(reportProjection());
    await waitFor(() => controller.mounted?.rev === rev);
    samples.push(now() - start);
    processed.push(stamps.findLast(([type]) => type === "createSurface")![1] - start);
  }
  host.post("o2", { median: median(samples), processMedian: median(processed), samples, rendered: `Paragraph 0 of revision ${reportProjection().rev}` });
});

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[Math.floor(mid)]!;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));

/** Microtasks first (read replies settle there), then timer ticks (effects run after rendering). */
async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i += 1) await Promise.resolve();
  for (let i = 0; i < 200 && !condition(); i += 1) await tick();
  if (!condition()) throw new Error("condition not reached");
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await tick();
}

const LIST_ROWS = [
  { id: "row-top", kind: "text" as const, label: "Top transcript row" },
  { id: "row-card", kind: "card" as const, label: "Card row" },
  { id: "next-row", kind: "text" as const, label: "Next transcript row" },
];

/** Block and upgrade appearance an app would supply. */
const appearance: ItemAppearance = {
  block: (state, content) => (
    <View class="gap-1">
      {content}
      <If when={state.status() === "failed"}>
        <Text>{`BLOCK:${state.componentId}:failed`}</Text>
        <Button testID={`retry-${state.componentId}`} onPress={state.retry}>
          <Text>Retry</Text>
        </Button>
      </If>
    </View>
  ),
  upgradeRequired: (read) => <Text>{`UPGRADE:${read.reason}:${read.missingCatalogIds.join(",")}`}</Text>,
};

function Item(props: { itemKey: string; projection: () => ItemProjection }) {
  return (
    <GenUiItem
      renderer={renderer}
      botId="bot-a"
      itemKey={props.itemKey}
      projection={props.projection}
      appearance={appearance}
      controller={(c) => controllers.set(props.itemKey, c)}
      inspect={(read) => inspections.set(props.itemKey, read)}
    />
  );
}

function ListScene(props: { itemKey: string; projection: () => ItemProjection; height: string }) {
  return (
    <List testID="renderer-list" each={LIST_ROWS} keyExtractor={(row) => row.id} estimatedItemSize={260} class="flex-1">
      {(row) => (
        <View>
          <If when={row().kind === "text"}>
            <View testID={row().id} class="h-16 justify-center border-b border-border px-2">
              <Text class="text-sm text-foreground">{row().label}</Text>
            </View>
          </If>
          <If when={row().kind === "card"}>
            <View testID="row-card" class={`${props.height} overflow-hidden border-b border-border p-2`}>
              <Item itemKey={props.itemKey} projection={props.projection} />
            </View>
          </If>
        </View>
      )}
    </List>
  );
}

function App() {
  return (
    <View class="flex-1 bg-background p-4 gap-3">
      <Text testID="status-line" class="text-xs text-muted-foreground">{statusLine()}</Text>
      <Text testID="print-summary" class="text-xs text-muted-foreground">{printSummary()}</Text>
      <Text testID="summary" class="text-xs text-muted-foreground">{summary()}</Text>
      <If when={scene() === "list"}>
        <ListScene itemKey="listcard1" projection={listProjection} height="h-64" />
      </If>
      <If when={scene() === "filter"}>
        <Item itemKey="filter1" projection={filterProjection} />
      </If>
      <If when={scene() === "lifecycle" && lifeMounted()}>
        <Item itemKey="life1" projection={lifeProjection} />
      </If>
      <If when={scene() === "siblings"}>
        <Item itemKey="sib1" projection={siblingProjection} />
      </If>
      <If when={scene() === "kline"}>
        <Item itemKey="kline1" projection={klineProjection} />
      </If>
      <If when={scene() === "profile"}>
        <Item itemKey="prof1" projection={profProjection} />
      </If>
      <If when={scene() === "catalog"}>
        <Item itemKey="cat1" projection={catalogProjection} />
      </If>
      <If when={scene() === "misc"}>
        <Item itemKey="misc1" projection={miscProjection} />
      </If>
      <If when={scene() === "block"}>
        <Item itemKey="blk1" projection={blockProjection} />
      </If>
      <If when={scene() === "upgrade"}>
        <Item itemKey="upg1" projection={upgradeProjection} />
      </If>
      <If when={scene() === "rich"}>
        <Item itemKey="rich1" projection={richProjection} />
      </If>
      <If when={scene() === "draft" && draftMounted()}>
        <Item itemKey="draft1" projection={draftProjection} />
      </If>
      <If when={scene() === "o2"}>
        <ListScene itemKey="o2report" projection={reportProjection} height="h-96" />
      </If>
    </View>
  );
}

mount(App);
