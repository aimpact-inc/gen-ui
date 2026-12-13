import { cardVariants } from "nsh-design";
import { designTheme } from "nsh-design/themes";
import { host, mount, openUrl, setTheme, signal, token, View } from "nsh";
import manifest from "./nsh.json";
import {
  CatalogRegistry,
  GenUiItem,
  GenUiRenderer,
  type AcceptedAction,
  type ComponentImplementation,
  type ComponentInstance,
  type ItemAppearance,
  type ReadResult,
  type RendererSource,
} from "../../../../src/index.ts";
import { standardBlockAppearance, standardCatalog, standardUpgradeAppearance, type StandardStrings } from "../../../../catalogs/standard/nsh/index.ts";
import {
  destructiveBackgroundAppearance,
  destructiveBlockAppearance,
  exampleBlock,
  exampleBlockDashForMissing,
  exampleBlockFixedDate,
  exampleCatalog,
} from "../../../../testkit/fixtures/render/example-block.tsx";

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

function surface(itemKey: string, components: ComponentInstance[], dataModel: Record<string, unknown>, rev = 1): ReadResult {
  return {
    kind: "surface",
    rev,
    createSurface: { version: "1.0", createSurface: { surfaceId: `${itemKey}.r${rev}`, catalogId: STANDARD, components, dataModel } },
  };
}

/** The audio item's revision; a new one keeps the AudioPlayer's id and changes its source. */
const audioRev = signal(1);

function read(itemKey: string): ReadResult {
  if (itemKey === "aud1") {
    const rev = audioRev();
    return surface(
      itemKey,
      [
        { id: "root", component: "Column", children: ["aud"] },
        { id: "aud", component: "AudioPlayer", url: `https://example.org/briefing-r${rev}.mp3`, title: `Briefing r${rev}` },
      ],
      { bindings: {}, status: {}, ui: {} },
      rev,
    );
  }
  const kit = KIT_ITEMS[itemKey];
  if (kit) {
    return surface(
      itemKey,
      [
        { id: "root", component: "Column", children: ["blk"] },
        { id: "blk", component: "ExampleBlock", "@catalogId": EXAMPLE, title: "Reading", snapshot: { "@path": "/bindings/reading" } },
      ],
      { bindings: { reading: kit.snapshot }, status: { blk: kit.status }, ui: {} },
    );
  }
  return surface(itemKey, CATALOG_COMPONENTS, { bindings: {}, status: {}, ui: { mode: "brief", frequency: "weekly", note: "" } });
}

const source: RendererSource = {
  read: async (_botId, itemKey) => read(itemKey),
  act: async (action) => host.post("act", { name: action.name, sourceComponentId: action.sourceComponentId }),
  retryBlock: async (_itemKey, componentId) => host.post("retry", componentId),
};

const params = host.params as { scene?: string; variant?: string; useDesign?: boolean };
const variant = params.variant ?? "good";
const BLOCKS: Readonly<Record<string, (strings: StandardStrings) => ComponentImplementation>> = {
  good: exampleBlock,
  "dash-for-missing": exampleBlockDashForMissing,
  "fixed-date": exampleBlockFixedDate,
  destructive: exampleBlock,
  "destructive-background": exampleBlock,
};

const registry = new CatalogRegistry();
// The app's link gate: it checks its allow-list and opens the URL itself, synchronously inside the press.
const openLink = (url: string): void => {
  if (url.startsWith("https://example.org/")) void openUrl(url);
};
registry.register(standardCatalog({
  strings: STRINGS,
  openLink,
  ...(params.useDesign ? { cardClass: cardVariants({ variant: "muted", size: "xs" }) } : {}),
}));
registry.register(exampleCatalog(BLOCKS[variant]!(STRINGS)));
const renderer = new GenUiRenderer({ registry, source, profile: true, diagnostics: (d) => host.post("diagnostic", d) });

const appearance: ItemAppearance = {
  ...(variant === "destructive"
    ? destructiveBlockAppearance(STRINGS)
    : variant === "destructive-background"
      ? destructiveBackgroundAppearance(STRINGS)
      : standardBlockAppearance(STRINGS)),
  upgradeRequired: standardUpgradeAppearance(STRINGS),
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

host.on("audio_rev2", () => audioRev.set(2));
const acceptedActions = signal<readonly AcceptedAction[]>([]);
host.on("accept_feedback", () => acceptedActions.set([{ sourceComponentId: "form", name: "send_feedback" }]));

const items = params.scene === "kit" ? Object.keys(KIT_ITEMS) : params.scene === "audio" ? ["aud1"] : ["cat"];

mount(() => (
  <View class="flex-1 gap-3 bg-background p-4">
    <Each of={items} key={(itemKey) => itemKey}>
      {(itemKey) => (
        <GenUiItem renderer={renderer} botId="bot" itemKey={itemKey()} projection={() => ({ rev: itemKey() === "aud1" ? audioRev() : 1, acceptedActions: acceptedActions() })} appearance={appearance} />
      )}
    </Each>
  </View>
));
