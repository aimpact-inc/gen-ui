import { cardVariants } from "nsh-design";
import { designTheme } from "nsh-design/themes";
import { host, mount, openUrl, setTheme, signal, Text, token, View } from "nsh";
import manifest from "./nsh.json";
import {
  GenUiSurface,
  HybridCatalogRegistry,
  ReaderStateStore,
  type AcceptedAction,
  type ComponentInstance,
  type CreateSurfaceMessage,
  type NarrativeLabel,
  type TsxLeafRenderer,
} from "nsh-gen-ui";
import { collectFilters, filterSelection, selectVisibleIds, selectionOf, visibleIds } from "nsh-gen-ui/select";
import {
  DataAsOf,
  MODEL_TEXT,
  MUTED_TEXT,
  StatusLine,
  UpgradeNotice,
  ValueText,
  valueAt,
  type StandardStringsInput,
} from "nsh-gen-ui/standard";
import {
  destructiveBackgroundAppearance,
  destructiveBlockAppearance,
  exampleBlock,
  exampleBlockDashForMissing,
  exampleBlockFixedDate,
  exampleCatalog,
} from "../../../../testkit/fixtures/render/example-block.tsx";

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

const STANDARD = "aimpact-inc/gen-ui/standard/v1";
const EXAMPLE = "example.org/testkit-example/v1";

/** Every standard component, with model-written numbers and missing values. */
const CATALOG_COMPONENTS: ComponentInstance[] = [
  {
    id: "root",
    component: "Column",
    children: ["flt", "nar_ann", "nar_qtr", "txt", "cal", "tbl", "kv", "mt", "mt_missing", "badge", "st_failed", "st_ready", "prog", "lnk_ok", "lnk_blocked", "modeForm", "form", "confirm", "upg", "img", "vid", "aud", "tabs", "card", "row", "lst"],
  },
  { id: "flt", component: "FilterBar", filterId: "period", label: "Period", defaultValue: "annual", options: [{ label: "Annual", value: "annual" }, { label: "Quarterly", value: "quarterly" }, { label: "2026", value: "y2026" }] },
  { id: "nar_ann", component: "Narrative", title: "Outlook", text: "Annual revenue rose **12%**.", visibleWhen: { filter: "period", in: ["annual"] } },
  { id: "nar_qtr", component: "Narrative", text: "Quarterly revenue rose 3%.", visibleWhen: { filter: "period", in: ["quarterly"] } },
  { id: "txt", component: "Text", text: "Margin was `41.5%` in the period." },
  { id: "cal", component: "Callout", tone: "warning", text: "Costs grew *9%*." },
  {
    id: "tbl",
    component: "Table",
    title: "Segments",
    columns: [{ label: "Segment" }, { label: "Revenue", align: "end" }],
    rows: [[{ valueText: "Cloud" }, { valueText: "88.2" }], [{ valueText: "Devices" }, {}]],
  },
  { id: "kv", component: "KeyValue", title: "Facts", entries: [{ label: "Employees", valueText: "1200" }, { label: "Offices" }] },
  { id: "mt", component: "MetricTile", label: "Revenue", valueText: "125.5", caption: "FY2026", tone: "positive" },
  { id: "mt_missing", component: "MetricTile", label: "Net cash" },
  { id: "badge", component: "Badge", label: "Top 10", tone: "neutral" },
  { id: "st_failed", component: "Status", state: "failed" },
  { id: "st_ready", component: "Status", state: "ready", label: "Loaded" },
  { id: "prog", component: "Progress", label: "Coverage 40%", fraction: 0.4 },
  { id: "lnk_ok", component: "Link", label: "Allowed source", url: "https://example.org/allowed" },
  { id: "lnk_blocked", component: "Link", label: "Other source", url: "https://example.net/blocked" },
  { id: "modeForm", component: "Form", children: ["choice"], submitLabel: "Set mode", action: { event: { name: "set_mode" } } },
  { id: "choice", component: "ChoicePicker", label: "Mode", options: [{ label: "Brief", value: "brief" }, { label: "Full", value: "full" }, { label: "41.5%", value: "pct" }], value: { "@path": "/ui/mode" } },
  {
    id: "form", component: "Form", title: "Feedback", children: ["fields"], submitLabel: "Send",
    action: { event: { name: "send_feedback", context: { frequency: { "@path": "/ui/frequency" }, note: { "@path": "/ui/note" } } } },
  },
  { id: "fields", component: "Column", children: ["frequency", "note"] },
  { id: "frequency", component: "ChoicePicker", label: "Frequency", options: [{ label: "Weekly", value: "weekly" }, { label: "Monthly", value: "monthly" }], value: { "@path": "/ui/frequency" } },
  { id: "note", component: "TextField", label: "Note", value: { "@path": "/ui/note" }, placeholder: "Write a note" },
  { id: "confirm", component: "Confirm", message: "Run the refresh?", confirmLabel: "Run", cancelLabel: "12%", action: { event: { name: "refresh" } } },
  { id: "upg", component: "UpgradeRequired", missingCatalogId: "example.org/other/v2" },
  { id: "img", component: "Image", url: "https://example.org/chart.png", altText: "Revenue chart" },
  { id: "vid", component: "Video", url: "https://example.org/clip.mp4", title: "Clip" },
  { id: "aud", component: "AudioPlayer", url: "https://example.org/note.mp3", title: "Briefing" },
  { id: "tabs", component: "Tabs", tabs: [{ title: "First", child: "tab_a" }, { title: "Second", child: "tab_b" }] },
  { id: "tab_a", component: "Text", text: "First tab" },
  { id: "tab_b", component: "Text", text: "Second tab" },
  { id: "card", component: "Card", title: "Card 7", child: "card_body" },
  { id: "card_body", component: "Text", text: "Inside the card" },
  { id: "row", component: "Row", children: ["row_a", "row_b"], justify: "spaceBetween" },
  { id: "row_a", component: "Badge", label: "Left" },
  { id: "row_b", component: "Badge", label: "Right" },
  { id: "lst", component: "List", children: ["lst_a"] },
  { id: "lst_a", component: "Text", text: "List item" },
];

/** One Host-bound `ExampleBlock` per item, with the status and snapshot the Host wrote. */
const KIT_ITEMS: Readonly<Record<string, { status: string; snapshot: Record<string, string> }>> = {
  kit_missing: { status: "ready", snapshot: { asOf: "2026-12-01", label: "Reading" } },
  kit_degraded: { status: "degraded", snapshot: { asOf: "2026-12-08", label: "Reading", value: "41.5" } },
  kit_failed: { status: "failed", snapshot: { asOf: "2026-12-09", label: "Reading", value: "7" } },
};

function makeSurface(
  itemKey: string,
  components: ComponentInstance[],
  dataModel: Record<string, unknown>,
  rev = 1,
): CreateSurfaceMessage {
  return {
    version: "1.0",
    createSurface: { surfaceId: `${itemKey}.r${rev}`, catalogId: STANDARD, components, dataModel },
  };
}

const CATALOG_SURFACE = makeSurface("cat", CATALOG_COMPONENTS, {
  bindings: {},
  status: {},
  ui: { mode: "brief", frequency: "weekly", note: "" },
});

const KIT_SURFACES: Readonly<Record<string, CreateSurfaceMessage>> = Object.fromEntries(
  Object.entries(KIT_ITEMS).map(([itemKey, kit]) => [
    itemKey,
    makeSurface(
      itemKey,
      [
        { id: "root", component: "Column", children: ["blk"] },
        { id: "blk", component: "ExampleBlock", "@catalogId": EXAMPLE, title: "Reading", snapshot: { "@path": "/bindings/reading" } },
      ],
      { bindings: { reading: kit.snapshot }, status: { blk: kit.status }, ui: {} },
    ),
  ]),
);

/** The audio item's revision; a new one keeps the AudioPlayer's id and changes its source. */
const audioRev = signal(1);

function surfaceFor(itemKey: string): CreateSurfaceMessage {
  if (itemKey === "aud1") {
    const rev = audioRev();
    return makeSurface(
      itemKey,
      [
        { id: "root", component: "Column", children: ["aud"] },
        { id: "aud", component: "AudioPlayer", url: `https://example.org/briefing-r${rev}.mp3`, title: `Briefing r${rev}` },
      ],
      { bindings: {}, status: {}, ui: {} },
      rev,
    );
  }
  return KIT_SURFACES[itemKey] ?? CATALOG_SURFACE;
}

const params = host.params as { scene?: string; variant?: string; useDesign?: boolean };
const variant = params.variant ?? "good";
const BLOCKS: Readonly<Record<string, (strings: StandardStringsInput) => TsxLeafRenderer>> = {
  good: exampleBlock,
  "dash-for-missing": exampleBlockDashForMissing,
  "fixed-date": exampleBlockFixedDate,
  destructive: exampleBlock,
  "destructive-background": exampleBlock,
};

const store = new ReaderStateStore();
const registry = new HybridCatalogRegistry();
registry.registerLeafCatalog(exampleCatalog(BLOCKS[variant]!(STRINGS)));

// The app's link gate: it checks its allow-list and opens the URL itself, synchronously inside the press.
const openLink = (url: string): void => {
  if (url.startsWith("https://example.org/")) void openUrl(url);
};

// The host owns appearance. Keep domain colors from the same manifest when
// replacing an entire NSH theme, without re-registering or rebuilding cards.
const domainColors = (palette: Record<string, string>) =>
  Object.fromEntries(Object.entries(palette).filter(([key]) => key.startsWith("ai-narrative")));
const { light, dark } = manifest.theme.cssVars;
host.on("preset", () => setTheme(designTheme("soft", { light: domainColors(light), dark: domainColors(dark) })));
host.on("restore", () => setTheme(null));

host.on("tokens", () =>
  host.post("tokens", {
    background: token("background"),
    foreground: token("foreground"),
    muted: token("muted"),
    mutedForeground: token("muted-foreground"),
    aiNarrativeForeground: token("ai-narrative-foreground"),
  }),
);

host.on("select_check", () => {
  const filters = collectFilters(CATALOG_COMPONENTS).map((f) => f.filterId);
  const activeSel = filterSelection(store, "bot", "cat", CATALOG_COMPONENTS);
  const activeIds = selectVisibleIds(store, "bot", "cat", CATALOG_COMPONENTS);
  const manualSel = selectionOf(CATALOG_COMPONENTS, (id) => (id === "flt" ? "quarterly" : undefined));
  const manualVis = visibleIds(CATALOG_COMPONENTS, manualSel);
  const resolvedPtr = valueAt({ meta: { asOf: "2026-12-14" } }, "/meta/asOf");
  host.post("select_check", {
    filters,
    activePeriod: activeSel.period,
    activeHasQtr: activeIds.includes("nar_qtr"),
    activeHasAnn: activeIds.includes("nar_ann"),
    manualHasQtr: manualVis.has("nar_qtr"),
    manualHasAnn: manualVis.has("nar_ann"),
    resolvedPtr,
  });
});

host.on("audio_rev2", () => audioRev.set(2));
const narrativeLabels = signal<readonly NarrativeLabel[]>([]);
host.on("label_callout", () => narrativeLabels.set([{ componentId: "cal", label: "Based on web sources" }]));
const acceptedActions = signal<readonly AcceptedAction[]>([]);
host.on("accept_feedback", () => acceptedActions.set([{ sourceComponentId: "form", name: "send_feedback" }]));

const items = params.scene === "kit" ? Object.keys(KIT_ITEMS) : params.scene === "audio" ? ["aud1"] : ["cat"];
const cardClass = params.useDesign ? cardVariants({ variant: "muted", size: "xs" }) : undefined;

mount(() => (
  <View class="flex-1 gap-3 bg-background p-4">
    <If when={params.scene === "primitives"}>
      <View class="gap-2">
        <Text testID="prim-model" class={`text-sm ${MODEL_TEXT}`}>Model text sample</Text>
        <Text testID="prim-muted" class={`text-xs ${MUTED_TEXT}`}>Muted text sample</Text>
        <DataAsOf testID="prim-asof" snapshot={{ asOf: "2026-12-14" }} asOf="/asOf" strings={STRINGS} />
        <ValueText testID="prim-missing" value={undefined} label="Missing metric" noValue={STRINGS.noValue} />
        <StatusLine testID="prim-status" status="degraded" text="Partial feed" />
        <UpgradeNotice testID="prim-upgrade" strings={STRINGS} detail="example.org/other/v2" />
      </View>
    </If>
    <If when={params.scene !== "primitives"}>
      <Each of={items} key={(itemKey) => itemKey}>
        {(itemKey) => (
          <GenUiSurface
            botId="bot"
            itemKey={itemKey()}
            surface={surfaceFor(itemKey())}
            projection={{ rev: itemKey() === "aud1" ? audioRev() : 1, acceptedActions: acceptedActions() }}
            readerState={store}
            catalogRegistry={registry}
            profile={true}
            strings={STRINGS}
            narrativeLabels={narrativeLabels()}
            cardClass={cardClass}
            renderBlockStatus={
              variant === "destructive"
                ? destructiveBlockAppearance(STRINGS, itemKey())
                : variant === "destructive-background"
                  ? destructiveBackgroundAppearance(STRINGS)
                  : undefined
            }
            onAction={(action) => host.post("act", { name: action.name, sourceComponentId: action.sourceComponentId })}
            onRetry={(ev) => host.post("retry", ev.componentId)}
            onDiagnostic={(d) => host.post("diagnostic", d)}
            onOpenLink={(ev) => openLink(ev.url)}
          />
        )}
      </Each>
    </If>
  </View>
));
