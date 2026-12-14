import { cleanup, effect, host, List, mount, signal, Text, token, View, type JSX, type Signal } from "nsh";
import { Button } from "nsh/base";
import { KLine, KpiStrip } from "fin-ui";
import {
  createSurfaceController,
  GenUiBridge,
  GenUiSurface,
  HybridCatalogRegistry,
  ReaderStateStore,
  type BlockStatusInfo,
  type ComponentFallbackProps,
  type ComponentInstance,
  type ControllerLifecycleEvent,
  type CreateSurfaceMessage,
  type DesignRecipe,
  type ItemProjection,
  type ReadResult,
  type SurfaceDiagnosticEvent,
  type SurfaceItemController,
  type SurfaceRead,
  type UpgradeRequiredInfo,
} from "nsh-gen-ui";
import { filterSelection, selectVisibleIds } from "nsh-gen-ui/select";
import { DataAsOf, StatusLine, ValueText } from "nsh-gen-ui/standard";
import finUiCatalogJson from "../../fixtures/catalogs/fin-ui/catalog.json";
import { toFinUiKpiSnapshotProp, type KpiSnapshot } from "../../fixtures/catalogs/fin-ui/snapshot.ts";
import { ScriptedSource } from "./support/source.ts";

const STANDARD_CATALOG_ID = "aimpact-inc/gen-ui/standard/v1";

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
  asOf: "2026-12-14",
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

// --- Committed Host-produced A2UI v1.0 surface builders -------------------------------------------------------
function surfaceRead(
  itemKey: string,
  rev: number,
  components: readonly ComponentInstance[],
  dataModel: Record<string, unknown>,
): SurfaceRead {
  const createSurface: CreateSurfaceMessage = {
    version: "1.0",
    createSurface: {
      surfaceId: `${itemKey}.r${rev}`,
      catalogId: STANDARD_CATALOG_ID,
      sendDataModel: false,
      components,
      dataModel,
    },
  };
  return { kind: "surface", rev, createSurface };
}

const kpiBlock = (id: string, binding: string): ComponentInstance => ({
  id,
  component: "KpiStrip",
  "@catalogId": "aimpact-inc/fin-ui/v1",
  snapshot: { "@path": `/bindings/${binding}` },
  locale: "en",
});

const listSurface = (rev: number): SurfaceRead =>
  surfaceRead(
    "listcard1",
    rev,
    [
      {
        id: "root",
        component: "Tabs",
        tabs: [
          { title: "KPI", child: "kpi_blk" },
          { title: "Notes", child: "note_in" },
        ],
      },
      kpiBlock("kpi_blk", "kpi_list"),
      { id: "note_in", component: "TextField", label: rev === 1 ? "Rev 1 summary" : "Rev 2 summary", value: { "@path": "/ui/note" } },
    ],
    {
      bindings: { kpi_list: rev === 1 ? KPI_V1 : KPI_V2 },
      status: { kpi_blk: "ready" },
      ui: { note: "" },
    },
  );

const filterComponents = (quarterly: boolean, version: string): ComponentInstance[] => [
  {
    id: "root",
    component: "Column",
    children: quarterly ? ["flt", "kpi_blk", "nar_ann", "nar_qtr"] : ["flt", "kpi_blk", "nar_ann"],
  },
  {
    id: "flt",
    component: "FilterBar",
    filterId: "period",
    label: "Period",
    defaultValue: "annual",
    options: quarterly
      ? [
          { value: "annual", label: "Annual" },
          { value: "quarterly", label: "Quarterly" },
        ]
      : [{ value: "annual", label: "Annual" }],
  },
  kpiBlock("kpi_blk", "kpi_flt"),
  {
    id: "nar_ann",
    component: "Narrative",
    text: `Annual view ${version}`,
    citations: ["kpi_blk"],
    visibleWhen: { filter: "period", in: ["annual"] },
  },
  ...(quarterly
    ? [
        {
          id: "nar_qtr",
          component: "Narrative",
          text: "Quarterly view v1",
          citations: ["kpi_blk"],
          visibleWhen: { filter: "period", in: ["quarterly"] },
        } satisfies ComponentInstance,
      ]
    : []),
];

const filterSurface = (rev: number): SurfaceRead => {
  const quarterly = rev < 3;
  const version = rev === 3 ? "v3" : "v1";
  const kpi = rev === 1 ? KPI_V1 : KPI_V2;
  return surfaceRead("filter1", rev, filterComponents(quarterly, version), {
    bindings: { kpi_flt: kpi },
    status: { kpi_blk: "ready" },
    ui: {},
  });
};

const lifecycleSurface = (rev: number, kpi: KpiSnapshot): SurfaceRead =>
  surfaceRead("life1", rev, [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock("kpi_blk", "kpi_main")], {
    bindings: { kpi_main: kpi },
    status: { kpi_blk: "ready" },
    ui: {},
  });

const klineSurface = (rev: number): SurfaceRead =>
  surfaceRead(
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
const profileSurface = (rev: number): SurfaceRead =>
  surfaceRead(
    "prof1",
    rev,
    [
      { id: "root", component: "Column", children: ["kpi_blk", "status_pick", "binding_in"] },
      kpiBlock("kpi_blk", "kpi_main"),
      {
        id: "status_pick",
        component: "ChoicePicker",
        label: "Status",
        value: { "@path": "/status/kpi_blk" },
        options: [
          { value: "ready", label: "Ready" },
          { value: "failed", label: "Failed" },
        ],
      },
      { id: "binding_in", component: "TextField", label: "Binding", value: { "@path": "/bindings/kpi_main/currency" } },
    ],
    { bindings: { kpi_main: KPI_V1 }, status: { kpi_blk: "ready" }, ui: {} },
  );

/** A 50-component report surface: a column of 49 narratives whose text carries the revision. */
const reportSurface = (rev: number): SurfaceRead =>
  surfaceRead(
    "o2report",
    rev,
    [
      { id: "root", component: "Column", children: Array.from({ length: 49 }, (_, i) => `n${i}`) },
      ...Array.from({ length: 49 }, (_, i) => ({
        id: `n${i}`,
        component: "Narrative",
        text: `Paragraph ${i} of revision ${rev}`,
      })),
    ],
    { bindings: {}, status: {}, ui: {} },
  );

/** Model text in a prop declared `markdown-subset`, and one carrying raw HTML. */
const richSurface = (rev: number): SurfaceRead =>
  surfaceRead(
    "rich1",
    rev,
    [
      { id: "root", component: "Column", children: ["body", "html"] },
      { id: "body", component: "Narrative", text: "Revenue **grew 12%** in *Q3*" },
      { id: "html", component: "Narrative", text: "Hidden <b>99</b>" },
    ],
    { bindings: {}, status: {}, ui: {} },
  );

/** Form submit + one-shot lock, Link open, TSX leaf action & ErrorBoundary fallback, and unknown component. */
const miscSurface = (rev: number): SurfaceRead =>
  surfaceRead(
    "misc1",
    rev,
    [
      { id: "root", component: "Column", children: ["go_form", "doc_link", "leaf_act", "broken_leaf", "mystery"] },
      {
        id: "go_form",
        component: "Form",
        title: "Submission Form",
        submitLabel: "Go",
        children: ["choice_pick"],
        action: {
          event: {
            name: "submit_choice",
            context: { choice: { "@path": "/ui/choice" }, fixed: "yes" },
          },
        },
      },
      {
        id: "choice_pick",
        component: "ChoicePicker",
        label: "Choice",
        value: { "@path": "/ui/choice" },
        options: [
          { value: "annual", label: "Annual" },
          { value: "quarterly", label: "Quarterly" },
        ],
      },
      {
        id: "doc_link",
        component: "Link",
        label: "Read docs",
        url: "https://example.org/docs",
      },
      {
        id: "leaf_act",
        component: "ActionLeaf",
        "@catalogId": "test/probe/v1",
        tag: "v1",
      },
      {
        id: "broken_leaf",
        component: "BrokenLeaf",
        "@catalogId": "test/probe/v1",
        rows: { "@path": "/bindings/rows" },
        reason: "renderer crash isolated",
      },
      { id: "mystery", component: "FutureWidget" },
    ],
    { bindings: { rows: ["Q1: 10", "Q2: 14"] }, status: {}, ui: { choice: "quarterly" } },
  );

/** Host-bound blocks with `failed` and `degraded` statuses. */
const blockSurface = (rev: number): SurfaceRead =>
  surfaceRead(
    "blk1",
    rev,
    [
      { id: "root", component: "Column", children: ["kpi_blk", "kpi_deg"] },
      kpiBlock("kpi_blk", "kpi_main"),
      kpiBlock("kpi_deg", "kpi_main"),
    ],
    {
      bindings: { kpi_main: KPI_V1 },
      status: { kpi_blk: "failed", kpi_deg: "degraded" },
      ui: {},
    },
  );

/** The same component id and type, resolved from a different catalog in rev 2. */
const catalogSurface = (rev: number): SurfaceRead =>
  surfaceRead(
    "cat1",
    rev,
    [
      { id: "root", component: "Column", children: ["label"] },
      {
        id: "label",
        component: "Label",
        "@catalogId": rev === 1 ? "test/label-a/v1" : "test/label-b/v1",
        text: rev === 3 ? "recreated" : "hello",
      },
    ],
    { bindings: {}, status: {}, ui: {} },
  );

/** Reader choice + text draft bound to `/ui/*`; initial `/ui` is identical across revisions. */
const draftSurface = (rev: number): SurfaceRead =>
  surfaceRead(
    "draft1",
    rev,
    [
      { id: "root", component: "Column", children: ["title", "mode_pick", "note_in"] },
      { id: "title", component: "Text", text: `Draft r${rev}` },
      {
        id: "mode_pick",
        component: "ChoicePicker",
        label: "Period",
        value: { "@path": "/ui/mode" },
        options: [
          { value: "annual", label: "Annual" },
          { value: "quarterly", label: "Quarterly" },
        ],
      },
      { id: "note_in", component: "TextField", label: "Draft note", value: { "@path": "/ui/note" } },
    ],
    { bindings: {}, status: {}, ui: { mode: "annual", note: "" } },
  );

const synthetic = new Map<string, (rev: number) => SurfaceRead>([
  ["listcard1", listSurface],
  ["filter1", filterSurface],
  ["draft1", draftSurface],
  ["cat1", catalogSurface],
  ["rich1", richSurface],
  ["misc1", miscSurface],
  ["blk1", blockSurface],
  ["kline1", klineSurface],
  ["prof1", profileSurface],
  ["o2report", reportSurface],
]);

// --- HybridCatalogRegistry & external ReaderStateStore --------------------------------------------------------
const readerState = new ReaderStateStore();
const registry = new HybridCatalogRegistry();
let klineMountCount = 0;

registry.registerLeafCatalog({
  definition: finUiCatalogJson as never,
  components: {
    KpiStrip: (ctx) => (
      <View testID={ctx.testID}>
        <KpiStrip snapshot={toFinUiKpiSnapshotProp(ctx.props.snapshot as KpiSnapshot) as never} locale="en" />
      </View>
    ),
  },
});

registry.registerLeafCatalog({
  definition: {
    catalogId: "test/kline/v1",
    protocolVersion: "1.0",
    components: {
      KLine: {
        type: "object",
        properties: {
          component: { const: "KLine" },
          bars: { $ref: "common_types.json#/$defs/DataBinding" },
        },
        required: ["component", "bars"],
      },
    },
  },
  components: {
    KLine: (ctx) => {
      klineMountCount += 1;
      return (
        <View testID={ctx.testID}>
          <KLine
            data={ctx.props.bars as never}
            class="h-64"
            accessibilityLabel="K-line chart"
            crosshairClass="stroke-muted-foreground"
            labelClass="text-xs text-muted-foreground"
          />
        </View>
      );
    },
  },
});

registry.registerLeafCatalog({
  definition: {
    catalogId: "test/probe/v1",
    protocolVersion: "1.0",
    components: {
      ActionLeaf: {
        type: "object",
        properties: { component: { const: "ActionLeaf" }, tag: { type: "string" } },
        required: ["component"],
      },
      BrokenLeaf: {
        type: "object",
        properties: {
          component: { const: "BrokenLeaf" },
          rows: { type: "array" },
          reason: { type: "string" },
        },
        required: ["component"],
      },
    },
  },
  components: {
    ActionLeaf: (ctx) => (
      <View testID={ctx.testID}>
        <Button
          testID={`${ctx.testID}-btn`}
          onPress={() => ctx.dispatch("leaf_action", { tag: ctx.props.tag ?? "none" })}
          class="self-start rounded bg-muted px-2 py-1"
        >
          <Text class="text-xs text-foreground">Leaf Action</Text>
        </Button>
      </View>
    ),
    BrokenLeaf: (ctx) => {
      const reason = typeof ctx.props.reason === "string" ? ctx.props.reason : "broken";
      throw new Error(reason);
    },
  },
});

for (const [catalogId, prefix] of [
  ["test/label-a/v1", "A"],
  ["test/label-b/v1", "B"],
] as const) {
  registry.registerLeafCatalog({
    definition: {
      catalogId,
      protocolVersion: "1.0",
      components: {
        Label: {
          type: "object",
          properties: { component: { const: "Label" }, text: { type: "string" } },
          required: ["component", "text"],
        },
      },
    },
    components: {
      Label: (ctx) => <Text testID={ctx.testID}>{`${prefix}:${String(ctx.props.text)}`}</Text>,
    },
  });
}

// --- Scripted async reader & lifecycle log --------------------------------------------------------------------
const stamps: Array<[string, number]> = [];
const now = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());
const lifecycle: ControllerLifecycleEvent[] = [];
const deferred = new Map<string, Array<(result: ReadResult) => void>>();
let lifecycleRead: () => ReadResult = () => lifecycleSurface(1, KPI_V1);

const source = new ScriptedSource((_botId, itemKey) => {
  if (itemKey === "life1") return lifecycleRead();
  if (itemKey === "upg1") {
    return {
      kind: "upgrade_required",
      reason: "unknown_item_catalog",
      missingCatalogIds: ["example/future/v1"],
    };
  }
  const make = synthetic.get(itemKey);
  if (make) return make(projections.get(itemKey)!().rev);
  throw new Error(`no read for ${itemKey}`);
});

const baseRead = source.read.bind(source);
source.read = (botId, itemKey) => {
  const queue = deferred.get(itemKey);
  if (!queue) return baseRead(botId, itemKey);
  source.reads.push(itemKey);
  return new Promise((resolve) => queue.push(resolve));
};

// --- Projections & controllers --------------------------------------------------------------------------------
const projections = new Map<string, Signal<ItemProjection>>();
function makeProjection(itemKey: string, rev: number): Signal<ItemProjection> {
  const p = signal<ItemProjection>({ rev, acceptedActions: [] });
  projections.set(itemKey, p);
  return p;
}

const listProjection = makeProjection("listcard1", 1);
const filterProjection = makeProjection("filter1", 1);
const lifeProjection = makeProjection("life1", 1);
const klineProjection = makeProjection("kline1", 1);
const profProjection = makeProjection("prof1", 1);
const reportProjection = makeProjection("o2report", 1);
const richProjection = makeProjection("rich1", 1);
const catalogProjection = makeProjection("cat1", 1);
const miscProjection = makeProjection("misc1", 1);
const blockProjection = makeProjection("blk1", 1);
const upgradeProjection = makeProjection("upg1", 1);
const draftProjection = makeProjection("draft1", 1);
const advance = (p: Signal<ItemProjection>, rev: number) => p.set({ rev, acceptedActions: [] });

const controllers = new Map<string, SurfaceItemController>();

// --- Scenes & host commands -----------------------------------------------------------------------------------
type Scene =
  | "list"
  | "filter"
  | "lifecycle"
  | "kline"
  | "profile"
  | "o2"
  | "rich"
  | "misc"
  | "block"
  | "upgrade"
  | "catalog"
  | "draft";

const scene = signal<Scene>("list");
const lifeMounted = signal(true);
const draftMounted = signal(true);
const listCardClass = signal<string | undefined>(undefined);
const listDesignRecipe = signal<DesignRecipe | undefined>(undefined);
const klineCardClass = signal<string | undefined>(undefined);
const customBlockChrome = signal(false);
const customUpgradeSlot = signal(true);
const statusLine = signal("ready");
const printSummary = signal("");
const summary = signal("");

host.on("scene", (name: unknown) => scene.set(name as Scene));

/** Print projection through the same Rust visibility rule `<GenUiSurface>` uses (`nsh-gen-ui/select`). */
function updatePrintSummary(): void {
  const mountedSurface = controllers.get("filter1")?.snapshot.surface;
  const components = mountedSurface ? mountedSurface.createSurface.components : [];
  const activeSel = filterSelection(readerState, "bot-a", "filter1", components);
  const otherSel = filterSelection(readerState, "bot-a", "filter_other", components);
  const visibleIds = new Set(selectVisibleIds(readerState, "bot-a", "filter1", components));
  const visibleNarratives = components
    .filter((c) => c.component === "Narrative" && visibleIds.has(c.id))
    .map((c) => String(c.text));
  printSummary.set(
    `PRINT:${activeSel.period ?? ""}:other=${otherSel.period ?? ""}:${visibleNarratives.join(",")}`,
  );
}

host.on("refresh_print_summary", updatePrintSummary);

host.on("update_list_live_styles", () => {
  listCardClass.set("gap-2 rounded-lg bg-muted p-3");
  listDesignRecipe.set({ inputClass: "border-primary" });
  listProjection.set({
    rev: listProjection().rev,
    acceptedActions: [{ sourceComponentId: "other_form", name: "noop" }],
  });
});

host.on("swap_list_rev2", () => {
  advance(listProjection, 2);
  statusLine.set(`LIST_REV:2`);
});

host.on("filter_retry_rev2", () => advance(filterProjection, 2));
host.on("filter_drop_quarterly_rev3", () => advance(filterProjection, 3));

const mountsOf = (itemKey: string) => lifecycle.filter((e) => e.type === "mounted" && e.itemKey === itemKey).length;
const lifeController = () => controllers.get("life1")!;

host.on("check_same_rev_and_remount", async () => {
  const beforeMounts = mountsOf("life1");
  const readsBefore = source.readsOf("life1");
  advance(lifeProjection, 1);
  await settle();
  const sameRevNoRead = source.readsOf("life1") === readsBefore && mountsOf("life1") === beforeMounts;

  lifeMounted.set(false);
  await settle();
  const unmounted = lifecycle.some((e) => e.type === "unmounted" && e.surfaceId === "life1.r1");
  const controllerCleared = controllers.get("life1") === undefined;
  lifeMounted.set(true);
  await waitFor(() => mountsOf("life1") === beforeMounts + 1);
  summary.set(
    `REMOUNT:sameRevNoRead=${sameRevNoRead}:unmounted=${unmounted}:cleared=${controllerCleared}:recreated=${mountsOf("life1") === beforeMounts + 1}:mountedRev=${lifeController().snapshot.rev}`,
  );
});

host.on("draft_remount", async (rev: unknown) => {
  const before = mountsOf("draft1");
  draftMounted.set(false);
  await settle();
  if (typeof rev === "number") advance(draftProjection, rev);
  draftMounted.set(true);
  await waitFor(() => mountsOf("draft1") === before + 1);
  summary.set(`DRAFT_REMOUNT:rev=${controllers.get("draft1")?.snapshot.rev}`);
});

host.on("check_same_rev_completion", async () => {
  const before = mountsOf("life1");
  const errors = source.diagnostics.filter((d) => d.kind === "a2ui_error").length;
  lifecycleRead = () => lifecycleSurface(1, KPI_V1);
  advance(lifeProjection, 2);
  await waitFor(() => lifecycle.some((e) => e.type === "staleDropped" && e.itemKey === "life1"));
  const dropped = lifecycle.findLast((e) => e.type === "staleDropped" && e.itemKey === "life1");
  summary.set(
    `SAMEREV:droppedRev=${dropped?.type === "staleDropped" ? dropped.rev : "none"}:noMount=${mountsOf("life1") === before}:noError=${source.diagnostics.filter((d) => d.kind === "a2ui_error").length === errors}:mounted=${lifeController().snapshot.surfaceId}`,
  );
});

host.on("check_stale", async () => {
  const staleReads0 = source.readsOf("life1");
  lifecycleRead = () => lifecycleSurface(2, KPI_V2);
  advance(lifeProjection, 3);
  await waitFor(
    () =>
      lifecycle.findLast((e) => e.type === "staleDropped" && e.itemKey === "life1")?.type === "staleDropped" &&
      (lifecycle.findLast((e) => e.type === "staleDropped" && e.itemKey === "life1") as { projectionRev?: number })
        .projectionRev === 3,
  );
  advance(lifeProjection, 3);
  await settle();
  advance(lifeProjection, 3);
  await settle();
  const dropped = lifecycle.findLast((e) => e.type === "staleDropped" && e.itemKey === "life1");
  summary.set(
    `STALE:reads=${source.readsOf("life1") - staleReads0}:droppedRev=${dropped?.type === "staleDropped" ? dropped.rev : "none"}:projectionRev=${dropped?.type === "staleDropped" ? dropped.projectionRev : "none"}:inFlight=${lifeController().snapshot.readsInFlight.join(",")}:mounted=${lifeController().snapshot.surfaceId}`,
  );
});

host.on("check_fresh", async () => {
  const reads0 = source.readsOf("life1");
  lifecycleRead = () => lifecycleSurface(4, KPI_V2);
  advance(lifeProjection, 4);
  await waitFor(() => lifeController().snapshot.rev === 4);
  summary.set(
    `FRESH:reads=${source.readsOf("life1") - reads0}:mounted=${lifeController().snapshot.surfaceId}:inFlight=${lifeController().snapshot.readsInFlight.join(",")}`,
  );
});

host.on("update_kline_live_styles", () => {
  klineCardClass.set("rounded-lg bg-muted p-2");
  klineProjection.set({
    rev: klineProjection().rev,
    acceptedActions: [{ sourceComponentId: "noop", name: "noop" }],
  });
});

host.on("swap_kline_rev2", () => advance(klineProjection, 2));
host.on("swap_catalog_rev2", () => advance(catalogProjection, 2));
host.on("recreate_catalog_surface", () => {
  // Replace cat1 surface with a fresh rev-3 snapshot using label-a ("A:recreated").
  const prev = synthetic.get("cat1")!;
  synthetic.set("cat1", (rev) =>
    rev === 3
      ? surfaceRead(
          "cat1",
          3,
          [
            { id: "root", component: "Column", children: ["label"] },
            { id: "label", component: "Label", "@catalogId": "test/label-a/v1", text: "recreated" },
          ],
          { bindings: {}, status: {}, ui: {} },
        )
      : prev(rev),
  );
  advance(catalogProjection, 3);
});

host.on("set_custom_block_chrome", (val: unknown) => customBlockChrome.set(Boolean(val)));
host.on("set_custom_upgrade_slot", (val: unknown) => customUpgradeSlot.set(Boolean(val)));

host.on("accept_misc_actions", () => {
  miscProjection.set({
    rev: miscProjection().rev,
    acceptedActions: [
      { sourceComponentId: "go_form", name: "submit_choice" },
      { sourceComponentId: "leaf_act", name: "leaf_action" },
    ],
  });
});

host.on("diagnostics", (kind: unknown) => {
  const list =
    typeof kind === "string"
      ? source.diagnostics.filter((d) => d.kind === kind)
      : source.diagnostics;
  host.post("diagnostics", list);
});

host.on("source_log", () => {
  host.post("source_log", {
    actions: source.actions,
    retries: source.retries,
    openLinks: source.openLinks,
    reads: source.reads,
    klineMountCount,
  });
});

host.on("profile_state", () => {
  const blocked = source.diagnostics
    .filter((d) => d.kind === "write_blocked")
    .map((d) => d.path)
    .filter((p): p is string => typeof p === "string");
  host.post("profile", {
    rev: controllers.get("prof1")?.snapshot.rev ?? null,
    blocked,
  });
});

host.on("tokens", () => {
  host.post("tokens", {
    background: token("background"),
    muted: token("muted"),
  });
});

/**
 * O2: swap revisions of the 50-component report surface inside the List, `runs` times.
 * Measures from projection advance to SurfaceItemController mount + reactive surface update.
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
    await waitFor(() => controller.snapshot.rev === rev);
    samples.push(now() - start);
    processed.push(stamps.findLast(([type]) => type === "mounted")![1] - start);
  }
  host.post("o2", {
    median: median(samples),
    processMedian: median(processed),
    samples,
    rendered: `Paragraph 0 of revision ${reportProjection().rev}`,
  });
});

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[Math.floor(mid)]!;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));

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

function renderFallback(fb: ComponentFallbackProps): JSX.Element {
  const rows = Array.isArray(fb.props.rows) ? fb.props.rows : [];
  return (
    <View testID={`fallback-${fb.componentId}`} class="rounded bg-muted p-2">
      <Text class="text-xs text-muted-foreground">{`Fallback(${rows.length} rows): ${fb.error}`}</Text>
    </View>
  );
}

function renderCustomBlockStatus(info: BlockStatusInfo): JSX.Element {
  return (
    <View testID={`custom-block-${info.componentId}`} class="gap-1 rounded bg-muted p-2">
      <Text class="text-xs text-muted-foreground">{`BLOCK:${info.componentId}:${info.status}`}</Text>
      <If when={info.status === "failed"}>
        <Button
          testID={`custom-retry-${info.componentId}`}
          onPress={() => GenUiBridge.retryBlock(info.surfaceHandleId, info.componentId)}
          class="self-start rounded border border-border px-2 py-1"
        >
          <Text class="text-xs text-foreground">Retry</Text>
        </Button>
      </If>
    </View>
  );
}

function renderCustomUpgrade(info: UpgradeRequiredInfo): JSX.Element {
  return (
    <View testID="custom-upgrade-slot" class="rounded bg-muted p-2">
      <Text class="text-xs text-muted-foreground">
        {`UPGRADE:${info.reason ?? ""}:${info.missingCatalogId ?? ""}`}
      </Text>
    </View>
  );
}

function ControlledSurface(props: {
  itemKey: string;
  projection: () => ItemProjection;
  cardClass?: () => string | undefined;
  designRecipe?: () => DesignRecipe | undefined;
  useCustomBlockChrome?: () => boolean;
  useCustomUpgrade?: () => boolean;
}) {
  const controller = createSurfaceController({
    botId: "bot-a",
    itemKey: props.itemKey,
    read: (botId, itemKey) => source.read(botId, itemKey),
    onLifecycle: (ev) => {
      lifecycle.push(ev);
      stamps.push([ev.type, now()]);
    },
  });
  controllers.set(props.itemKey, controller);

  const snap = signal(controller.snapshot);
  const unsub = controller.subscribe(() => snap.set(controller.snapshot));
  effect(() => {
    controller.setProjection(props.projection());
  });
  cleanup(() => {
    unsub();
    controller.unmount();
    if (controllers.get(props.itemKey) === controller) {
      controllers.delete(props.itemKey);
    }
  });

  const upgradeInfo = (): UpgradeRequiredInfo | null => {
    const upg = snap().upgradeRequired;
    if (!upg) return null;
    return {
      reason: upg.reason,
      missingCatalogId: upg.missingCatalogIds.join(","),
    };
  };

  return (
    <GenUiSurface
      botId="bot-a"
      itemKey={props.itemKey}
      surface={snap().surface}
      projection={snap().projection}
      upgradeRequired={upgradeInfo()}
      readerState={readerState}
      catalogRegistry={registry}
      profile={true}
      cardClass={props.cardClass?.()}
      designRecipe={props.designRecipe?.()}
      renderFallback={renderFallback}
      renderBlockStatus={props.useCustomBlockChrome?.() ? renderCustomBlockStatus : undefined}
      renderUpgradeRequired={props.useCustomUpgrade?.() ? renderCustomUpgrade : undefined}
      onAction={(ev) => source.recordAction(ev)}
      onRetry={(ev) => source.recordRetry(ev)}
      onOpenLink={(ev) => source.recordOpenLink(ev)}
      onDiagnostic={(d: SurfaceDiagnosticEvent) => source.recordDiagnostic(d)}
    />
  );
}

function ListScene(props: {
  itemKey: string;
  projection: () => ItemProjection;
  height: string;
  cardClass?: () => string | undefined;
  designRecipe?: () => DesignRecipe | undefined;
}) {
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
              <ControlledSurface
                itemKey={props.itemKey}
                projection={props.projection}
                cardClass={props.cardClass}
                designRecipe={props.designRecipe}
              />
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
      <Text testID="status-line" class="text-xs text-muted-foreground">
        {statusLine()}
      </Text>
      <Text testID="print-summary" class="text-xs text-muted-foreground">
        {printSummary()}
      </Text>
      <Text testID="summary" class="text-xs text-muted-foreground">
        {summary()}
      </Text>

      <If when={scene() === "list"}>
        <ListScene
          itemKey="listcard1"
          projection={listProjection}
          height="h-64"
          cardClass={listCardClass}
          designRecipe={listDesignRecipe}
        />
      </If>
      <If when={scene() === "filter"}>
        <ControlledSurface itemKey="filter1" projection={filterProjection} />
      </If>
      <If when={scene() === "lifecycle" && lifeMounted()}>
        <ControlledSurface itemKey="life1" projection={lifeProjection} />
      </If>
      <If when={scene() === "kline"}>
        <ControlledSurface itemKey="kline1" projection={klineProjection} cardClass={klineCardClass} />
      </If>
      <If when={scene() === "profile"}>
        <ControlledSurface itemKey="prof1" projection={profProjection} />
      </If>
      <If when={scene() === "catalog"}>
        <ControlledSurface itemKey="cat1" projection={catalogProjection} />
      </If>
      <If when={scene() === "misc"}>
        <ControlledSurface itemKey="misc1" projection={miscProjection} />
      </If>
      <If when={scene() === "block"}>
        <View class="gap-2">
          <DataAsOf testID="blk-asof" snapshot={KPI_V1} asOf="/asOf" />
          <StatusLine testID="blk-status" status="degraded" text="Partial feed" />
          <ValueText testID="blk-val" value={undefined} label="Missing metric" noValue="no value" />
          <ControlledSurface
            itemKey="blk1"
            projection={blockProjection}
            useCustomBlockChrome={customBlockChrome}
          />
        </View>
      </If>
      <If when={scene() === "upgrade"}>
        <ControlledSurface
          itemKey="upg1"
          projection={upgradeProjection}
          useCustomUpgrade={customUpgradeSlot}
        />
      </If>
      <If when={scene() === "rich"}>
        <ControlledSurface itemKey="rich1" projection={richProjection} />
      </If>
      <If when={scene() === "draft" && draftMounted()}>
        <ControlledSurface itemKey="draft1" projection={draftProjection} />
      </If>
      <If when={scene() === "o2"}>
        <ListScene itemKey="o2report" projection={reportProjection} height="h-96" />
      </If>
    </View>
  );
}

mount(App);
