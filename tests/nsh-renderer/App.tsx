import { host, mount, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import {
  DataAsOf,
  GenUiSurface,
  HybridCatalogRegistry,
  ReaderStateStore,
  filterSelection,
  selectVisibleIds,
  type ComponentFallbackProps,
  type ComponentInstance,
  type CreateSurfaceMessage,
  type DesignRecipe,
  type ItemProjection,
} from "nsh-gen-ui";
import {
  collectFilters,
  enumerateSelections,
  filterValueOf,
  isVisible,
  selectionOf,
  visibleIds,
  type SelectComponent,
} from "nsh-gen-ui/select";
import {
  MODEL_TEXT,
  MUTED_TEXT,
  StatusLine,
  UpgradeNotice,
  ValueText,
  valueAt,
} from "nsh-gen-ui/standard";

const DEV_UI_CATALOG_ID = "aimpact-inc/nsh-dev-ui/v1";
const VIZ_CATALOG_ID = "example.org/viz-leaf/v1";

/** Matches `aimpact-inc/nsh-dev-ui` `src/catalog.tsx` (`CodeSample` leaf). */
const DEV_UI_DEFINITION = {
  protocolVersion: "1.0",
  catalogId: DEV_UI_CATALOG_ID,
  components: {
    CodeSample: {
      type: "object",
      properties: {
        component: { const: "CodeSample" },
        sourceCode: { type: "string" },
        codeLanguage: { type: "string" },
      },
      required: ["component", "sourceCode"],
    },
  },
};

/** Leaf catalog exercising component-level error fallback (`DataView` fallback). */
const VIZ_DEFINITION = {
  protocolVersion: "1.0",
  catalogId: VIZ_CATALOG_ID,
  components: {
    MetricChart: {
      type: "object",
      properties: {
        component: { const: "MetricChart" },
        fail: { type: "boolean" },
        rows: { type: "array" },
      },
      required: ["component"],
    },
  },
};

const params = host.params as { useDesignCard?: boolean };

const store = new ReaderStateStore();
const registry = new HybridCatalogRegistry();

// Verify v1 leaf-only boundary fails closed if a TSX container declares child slots.
let containerRejected = false;
try {
  registry.setPolicyProfile("default_a2ui");

  registry.registerLeafCatalog({
    definition: {
      protocolVersion: "1.0",
      catalogId: "example.org/invalid-tsx-container/v1",
      components: {
        IllegalContainer: {
          type: "object",
          properties: {
            component: { const: "IllegalContainer" },
            child: { $ref: "common_types.json#/$defs/Child" },
          },
          required: ["component", "child"],
        },
      },
    },
    components: { IllegalContainer: () => <View /> },
  });
} catch (error) {
  containerRejected = String(error).includes("leaf components only");
}

let leafMountCount = 0;

registry.setPolicyProfile("default_a2ui");

registry.registerLeafCatalog({
  definition: DEV_UI_DEFINITION,
  components: {
    CodeSample: (ctx) => {
      leafMountCount += 1;
      const sourceCode = typeof ctx.props.sourceCode === "string" ? ctx.props.sourceCode : "";
      const language = typeof ctx.props.codeLanguage === "string" ? ctx.props.codeLanguage : "text";
      return (
        <View
          testID={ctx.testID}
          accessibilityLabel={ctx.accessibility.label}
          class="gap-2 rounded-lg bg-ai-narrative p-3"
        >
          <Text class="text-xs font-medium text-ai-narrative-foreground">{`Sample (${language})`}</Text>
          <Text testID={`${ctx.testID}-code`} class="text-xs text-foreground">
            {sourceCode}
          </Text>
          <Button
            testID={`${ctx.testID}-emit`}
            onPress={() => {
              ctx.write("/ui/leafNote", `copied:${language}`);
              ctx.dispatch("copy_code", { language, sourceCode });
            }}
            class="self-start rounded bg-muted px-2 py-1"
          >
            <Text class="text-xs text-foreground">Copy sample</Text>
          </Button>
        </View>
      );
    },
  },
});

registry.setPolicyProfile("default_a2ui");

registry.registerLeafCatalog({
  definition: VIZ_DEFINITION,
  components: {
    MetricChart: (ctx) => {
      if (ctx.props.fail === true) {
        throw new Error("webgl unavailable");
      }
      return (
        <View testID={ctx.testID}>
          <Text>Chart OK</Text>
        </View>
      );
    },
  },
});

const REV1_COMPONENTS: ComponentInstance[] = [
  {
    id: "root",
    component: "Column",
    children: [
      "flt",
      "choice",
      "tabs",
      "note",
      "ann",
      "qtr",
      "card",
      "code_sample",
      "broken_chart",
      "unknown_x",
      "cycle_a",
    ],
  },
  {
    id: "flt",
    component: "FilterBar",
    filterId: "period",
    label: "Period",
    defaultValue: "annual",
    options: [
      { label: "Annual", value: "annual" },
      { label: "Quarterly", value: "quarterly" },
    ],
  },
  {
    id: "choice",
    component: "ChoicePicker",
    label: "View",
    options: [
      { label: "Summary", value: "summary" },
      { label: "Detailed", value: "detailed" },
    ],
    value: { "@path": "/ui/mode" },
  },
  {
    id: "tabs",
    component: "Tabs",
    tabs: [
      { title: "Overview", child: "tab_0" },
      { title: "Details", child: "tab_1" },
    ],
  },
  { id: "tab_0", component: "Text", text: "Overview panel" },
  { id: "tab_1", component: "Text", text: "Details panel" },
  {
    id: "note",
    component: "TextField",
    label: "Draft note",
    value: { "@path": "/ui/note" },
    "@accessibility": { description: "Add notes for this draft", live: "polite" },
  },
  {
    id: "ann",
    component: "Narrative",
    text: "Annual revenue rose **12%**.",
    visibleWhen: { filter: "period", in: ["annual"] },
  },
  {
    id: "qtr",
    component: "Narrative",
    text: "Quarterly revenue rose **3%**.",
    visibleWhen: { filter: "period", in: ["quarterly"] },
  },
  { id: "card", component: "Card", title: "Styled card", child: "card_text" },
  { id: "card_text", component: "Text", text: "Card content" },
  {
    id: "code_sample",
    component: "CodeSample",
    "@catalogId": DEV_UI_CATALOG_ID,
    sourceCode: "const ok = true;",
    codeLanguage: "ts",
    "@accessibility": { label: "TypeScript sample" },
  },
  {
    id: "broken_chart",
    component: "MetricChart",
    "@catalogId": VIZ_CATALOG_ID,
    fail: true,
    rows: { "@path": "/bindings/rows" },
  },
  { id: "unknown_x", component: "NotRegistered" },
  { id: "cycle_a", component: "Card", child: "cycle_b" },
  { id: "cycle_b", component: "Card", child: "cycle_a" },
];

const REV2_COMPONENTS: ComponentInstance[] = [
  { id: "root", component: "Column", children: ["flt", "tabs", "note", "ann"] },
  {
    id: "flt",
    component: "FilterBar",
    filterId: "period",
    label: "Period",
    defaultValue: "annual",
    options: [{ label: "Annual", value: "annual" }],
  },
  { id: "tabs", component: "Tabs", tabs: [{ title: "Overview", child: "tab_0" }] },
  { id: "tab_0", component: "Text", text: "Overview rev2" },
  { id: "note", component: "TextField", label: "Draft note", value: { "@path": "/ui/note" } },
  {
    id: "ann",
    component: "Narrative",
    text: "Annual rev2.",
    visibleWhen: { filter: "period", in: ["annual"] },
  },
];

function makeSurface(rev: 1 | 2): CreateSurfaceMessage {
  return {
    version: "1.0",
    createSurface: {
      surfaceId: `item1.r${rev}`,
      catalogId: "aimpact-inc/gen-ui/standard/v1",
      components: rev === 1 ? REV1_COMPONENTS : REV2_COMPONENTS,
      dataModel: {
        bindings: { rows: ["Q1: 10", "Q2: 14"] },
        status: {},
        ui: { mode: "summary", note: rev === 1 ? "initial-r1" : "fresh-r2" },
      },
    },
  };
}

const mounted = signal(true);
const rev = signal<1 | 2>(1);
const projection = signal<ItemProjection>({ rev: 1, acceptedActions: [] });
const selectSummary = signal("SELECT:pending");
const liveCardClass = signal<string | undefined>(
  params.useDesignCard ? "gap-2 rounded-lg bg-muted p-3" : undefined,
);
const liveDesignRecipe = signal<DesignRecipe | undefined>(undefined);
const stdValue = signal<string | undefined>(undefined);
const stdStatus = signal<"ready" | "partial" | "empty" | "degraded" | "failed">("degraded");

host.on("unmount", () => mounted.set(false));
host.on("remount", () => mounted.set(true));
host.on("accept_code_sample", () => {
  projection.set({
    rev: 1,
    acceptedActions: [{ sourceComponentId: "code_sample", name: "copy_code" }],
  });
});
host.on("set_rev2", () => {
  rev.set(2);
  projection.set({ rev: 2, acceptedActions: [] });
});
host.on("set_live_styles", () => {
  liveCardClass.set("gap-2 rounded-lg bg-muted p-3");
  liveDesignRecipe.set({
    buttonSecondaryClass: "bg-destructive px-3 py-1",
    buttonPrimaryClass: "bg-ai-narrative px-3 py-1",
  });
});
host.on("reset_live_styles", () => {
  liveCardClass.set(undefined);
  liveDesignRecipe.set(undefined);
});
host.on("set_std_value", (val: unknown) => {
  stdValue.set(typeof val === "string" ? val : undefined);
});
host.on("set_std_status", (val: unknown) => {
  if (typeof val === "string") {
    stdStatus.set(val as "ready" | "partial" | "empty" | "degraded" | "failed");
  }
});
host.on("sync_select", () => {
  const activeSel = filterSelection(store, "bot", "item1", REV1_COMPONENTS);
  const activeIds = selectVisibleIds(store, "bot", "item1", REV1_COMPONENTS);
  const defaultIds = selectVisibleIds(null, "bot", "item1", REV1_COMPONENTS);
  selectSummary.set(
    `SELECT:active=${activeSel.period}:hasQtr=${activeIds.includes("qtr")}:defaultHasAnn=${defaultIds.includes("ann")}:defaultHasQtr=${defaultIds.includes("qtr")}`,
  );
  host.post("select_result", { activeSel, activeIds, defaultIds, containerRejected });
});
host.on("run_select_parity", () => {
  const protoBar: SelectComponent = {
    id: "flt_proto",
    component: "FilterBar",
    filterId: "__proto__",
    defaultValue: "annual",
    options: [
      { label: "Annual", value: "annual" },
      { label: "Quarterly", value: "quarterly" },
    ],
  };
  const protoComponents: SelectComponent[] = [
    { id: "root", component: "CustomBox", slots: ["flt_proto", "ann", "qtr"] },
    protoBar,
    { id: "ann", component: "Text", text: "A", visibleWhen: { filter: "__proto__", in: ["annual"] } },
    { id: "qtr", component: "Text", text: "Q", visibleWhen: { filter: "__proto__", in: ["quarterly"] } },
  ];

  const fvValid = filterValueOf(protoBar, "quarterly");
  const fvFallback = filterValueOf(protoBar, "nonexistent");
  const fvUndef = filterValueOf(protoBar, undefined);

  const sel = selectionOf(protoComponents, (id) => (id === "flt_proto" ? "quarterly" : undefined));
  const protoIsNullProto = Object.getPrototypeOf(sel) === null;
  const protoOwnValue = Object.hasOwn(sel, "__proto__") ? sel["__proto__"] : null;
  const protoIsVisibleQtr = isVisible({ filter: "__proto__", in: ["quarterly"] }, sel);
  const protoIsVisibleAnn = isVisible({ filter: "__proto__", in: ["annual"] }, sel);

  const customVis = visibleIds(
    protoComponents,
    sel,
    (c) => (Array.isArray(c.slots) ? (c.slots as string[]) : []),
  );
  const defaultVis = visibleIds(REV1_COMPONENTS, { period: "quarterly" });

  const filters = collectFilters(protoComponents);
  const enumerated = enumerateSelections(filters);
  const enumProtoValues = enumerated.map((e) => ({
    nullProto: Object.getPrototypeOf(e) === null,
    val: Object.hasOwn(e, "__proto__") ? e["__proto__"] : null,
  }));

  const ptrDoc = { "a/b": { "c~d": "ok" }, nested: { date: "2026-12-14" } };
  const ptrEscaped = valueAt(ptrDoc, "/a~1b/c~0d");
  const ptrMissing = valueAt(ptrDoc, "/nested/missing");

  host.post("select_parity", {
    fvValid,
    fvFallback,
    fvUndef,
    protoIsNullProto,
    protoOwnValue,
    protoIsVisibleQtr,
    protoIsVisibleAnn,
    customVisIsSet: customVis instanceof Set,
    customVisSorted: [...customVis].sort(),
    defaultVisIsSet: defaultVis instanceof Set,
    defaultVisHasQtr: defaultVis.has("qtr"),
    defaultVisHasAnn: defaultVis.has("ann"),
    enumProtoValues,
    ptrEscaped,
    ptrMissing: ptrMissing === undefined ? "UNDEFINED" : ptrMissing,
    modelTextClass: MODEL_TEXT,
    mutedTextClass: MUTED_TEXT,
  });
});
host.on("mount_stats", () => {
  host.post("mount_stats", { leafMountCount });
});
host.on("tokens", () => {
  host.post("tokens", {
    background: token("background"),
    muted: token("muted"),
    destructive: token("destructive"),
    aiNarrative: token("ai-narrative"),
    mutedForeground: token("muted-foreground"),
  });
});

function renderFallback(fb: ComponentFallbackProps) {
  const rows = Array.isArray(fb.props.rows) ? fb.props.rows : [];
  return (
    <View testID={`dataview-fallback-${fb.componentId}`} class="rounded bg-muted p-2">
      <Text class="text-xs text-muted-foreground">{`DataView fallback (${rows.length} rows): ${fb.error}`}</Text>
    </View>
  );
}

mount(() => (
  <View class="flex-1 gap-3 bg-background p-4">
    <Text testID="container-guard">{`ContainerRejected:${containerRejected}`}</Text>
    <Text testID="select-summary">{() => selectSummary()}</Text>
    <DataAsOf snapshot={{ asOf: "2026-12-14" }} asOf="/asOf" />

    {/* Standard primitives from nsh-gen-ui/standard */}
    <View class="gap-1">
      <DataAsOf
        testID="std-asof-template"
        snapshot={() => ({ meta: { date: "2026-12-14" } })}
        asOf="/meta/date"
        strings={{ dataAsOf: (d) => `Données au ${d}` }}
      />
      <DataAsOf
        testID="std-asof-custom"
        snapshot={{ date: "q4-2026" }}
        asOf="/date"
        strings={{ dataAsOf: (d) => `ASOF:${d.toUpperCase()}` }}
      />
      <ValueText
        testID="std-value-slot"
        value={() => stdValue()}
        label={() => "Net cash"}
        noValue="no value"
      />
      <ValueText
        testID="std-value-present"
        value="$42.5M"
        label="Revenue"
        noValue="no value"
        class="text-sm text-foreground"
      />
      <StatusLine
        testID="std-status-line"
        status={() => stdStatus()}
        text={() => "Stale feed"}
      />
      <UpgradeNotice
        testID="std-upgrade-notice"
        strings={{ upgradeRequired: "Please update" }}
        detail={() => "example.org/new/v2"}
      />
    </View>

    <If when={mounted()}>
      <GenUiSurface
        botId="bot"
        itemKey="item1"
        surface={makeSurface(rev())}
        projection={projection()}
        readerState={store}
        catalogRegistry={registry}
        cardClass={liveCardClass()}
        designRecipe={liveDesignRecipe()}
        renderFallback={renderFallback}
        onAction={(ev) => host.post("action", ev)}
        onDiagnostic={(d) => host.post("diagnostic", d)}
      />
    </If>
  </View>
));
