import { describe, expect, open, test, type App } from "nsh/test";
import { checkBlockAppearance, checkDataAsOf, checkMissingValue } from "nsh-gen-ui/testkit/render";
import validCatalog from "../../../../testkit/fixtures/valid.catalog.json";

type Scheme = "light" | "dark";
interface Tokens {
  readonly background: string;
  readonly foreground: string;
  readonly muted: string;
  readonly mutedForeground: string;
  readonly aiNarrativeForeground: string;
}

const SCHEMES: readonly Scheme[] = ["light", "dark"];
const NO_VALUE = "no value";
const dataAsOf = (asOf: string) => `Data as of ${asOf}`;

async function openScene(scene: "catalog" | "kit" | "audio" | "primitives", colorScheme: Scheme, variant = "good", useDesign = false): Promise<App> {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1000,
    height: 2400,
    colorScheme,
    host: { params: { scene, variant, useDesign }, handlers: { tokens: null, diagnostic: null, act: null, retry: null, select_check: null } },
  });
  if (scene === "catalog") await app.waitFor("text:List item");
  else if (scene === "audio") await app.waitFor("text:Briefing r1");
  else if (scene === "primitives") await app.waitFor("id:prim-upgrade");
  else await app.waitUntil(() => app.texts().some((t) => t.includes("This block could not be loaded")));
  return app;
}

async function tokens(app: App): Promise<Tokens> {
  const before = app.host.posts().length;
  await app.host.send("tokens");
  await app.waitUntil(() => app.host.posts().slice(before).some((p) => p.name === "tokens"));
  return app.host.posts().slice(before).findLast((p) => p.name === "tokens")!.data as Tokens;
}

const diagnostics = (app: App) => app.host.posts().filter((p) => p.name === "diagnostic");

for (const scheme of SCHEMES) {
  test("switching brand on a mounted Card preserves narrative styling in " + scheme, async () => {
    const app = await openScene("catalog", scheme, "good", true);
    const initial = await tokens(app);
    const surface = () => app.viewStyle("id:a2ui-cat-card")?.backgroundColor;
    await app.host.send("preset");
    await app.waitUntil(() => surface() !== initial.muted);
    const preset = await tokens(app);
    expect(surface()).toBe(preset.muted);
    expect(preset.aiNarrativeForeground).toBe(initial.aiNarrativeForeground);
    expect(preset.foreground).not.toBe(preset.aiNarrativeForeground);
    for (const selector of MODEL_NUMBERS) expect(app.spanStyle(selector).color).toBe(initial.aiNarrativeForeground);
    await app.host.send("restore");
    await app.waitUntil(() => surface() === initial.muted);
    expect(await tokens(app)).toEqual(initial);
    expect(app.shows("id:a2ui-cat-card >> text:Inside the card")).toBe(true);
    expect(diagnostics(app)).toEqual([]);
  });

  for (const useDesign of [false, true]) {
    test("Card keeps its content and host-selected surface in " + scheme + (useDesign ? " with NSH Design" : " by default"), async () => {
      const app = await openScene("catalog", scheme, "good", useDesign);
      const theme = await tokens(app);
      expect(app.viewStyle("id:a2ui-cat-card")?.backgroundColor).toBe(useDesign ? theme.muted : theme.background);
      expect(app.shows("id:a2ui-cat-card >> text:Card 7")).toBe(true);
      expect(app.shows("id:a2ui-cat-card >> text:Inside the card")).toBe(true);
      expect(diagnostics(app)).toEqual([]);
    });
  }
}

/** One component of each standard type, by component id in the catalog scene. */
const ONE_OF_EACH: Readonly<Record<string, string>> = {
  Column: "root", Row: "row", Card: "card", Tabs: "tabs", List: "lst", Text: "txt", Narrative: "nar_ann", Callout: "cal",
  Table: "tbl", KeyValue: "kv", MetricTile: "mt", Badge: "badge", Status: "st_failed", Progress: "prog", Link: "lnk_ok",
  ChoicePicker: "choice", Form: "form", Confirm: "confirm", FilterBar: "flt", UpgradeRequired: "upg", Image: "img",
  Video: "vid", AudioPlayer: "aud", TextField: "note",
};

/** Model-written text that holds a number, one per data-display component. */
const MODEL_NUMBERS = [
  "id:a2ui-cat-nar_ann >> text:12%", // Narrative, inside strong
  "id:a2ui-cat-txt >> text:41.5%", // Text, inside a code span
  "id:a2ui-cat-cal >> text:9%", // Callout, inside emphasis
  "text:88.2", // Table cell
  "text:1200", // KeyValue value
  "text:125.5", // MetricTile value
  "text:FY2026", // MetricTile caption
  "text:• Top 10", // Badge
  "text:Card 7", // Card title
  "text:Coverage 40%", // Progress label
  "id:a2ui-cat-tabs-tab-0 >> text:First", // Tabs title
  "id:a2ui-cat-choice-option-pct >> text:41.5%", // unselected ChoicePicker option
  "id:a2ui-cat-flt-option-y2026 >> text:2026", // unselected FilterBar option
  "id:a2ui-cat-confirm-cancel >> text:12%", // Confirm cancelLabel
];

describe("standard catalog in nsh test (light and dark)", () => {
  for (const scheme of SCHEMES) {
    test(`every standard component renders through the registered catalog (${scheme})`, async () => {
      const app = await openScene("catalog", scheme);
      for (const [type, id] of Object.entries(ONE_OF_EACH)) {
        expect([type, app.shows(`id:a2ui-cat-${id}`)]).toEqual([type, true]);
      }
      expect(diagnostics(app)).toEqual([]);
    });

    test(`no model-written number draws with verified-data styling (${scheme})`, async () => {
      const app = await openScene("catalog", scheme);
      const theme = await tokens(app);
      expect(theme.aiNarrativeForeground).not.toBe(theme.foreground);
      for (const selector of MODEL_NUMBERS) {
        expect([selector, app.spanStyle(selector).color]).toEqual([selector, theme.aiNarrativeForeground]);
      }
    });

    test(`a failed Status draws muted (${scheme})`, async () => {
      const app = await openScene("catalog", scheme);
      const theme = await tokens(app);
      expect(app.spanStyle("id:a2ui-cat-st_failed >> text:⚠ Failed").color).toBe(theme.mutedForeground);
    });
  }

  test("missing model values draw blank and read as no value", async () => {
    const app = await openScene("catalog", "light");
    for (const value of ["id:a2ui-cat-tbl-cell-1-1", "id:a2ui-cat-kv-value-1", "id:a2ui-cat-mt_missing-value"]) {
      expect([value, checkMissingValue(app, value, NO_VALUE)]).toEqual([value, []]);
    }
    expect(app.accessibility("id:a2ui-cat-mt-value")?.value).toBe("125.5");
  });

  test("Row lays its children out in a row, with justify applied", async () => {
    const app = await openScene("catalog", "light");
    const row = app.layout("id:a2ui-cat-row")!;
    const left = app.layout("id:a2ui-cat-row_a")!;
    const right = app.layout("id:a2ui-cat-row_b")!;
    expect(right.y).toBe(left.y);
    expect(left.x).toBe(row.x);
    // spaceBetween puts the last child at the row's end.
    expect(right.x + right.width).toBe(row.x + row.width);
  });

  test("AudioPlayer plays the current revision's source after a revision changes it", async () => {
    const app = await openScene("audio", "light");
    await app.press("id:a2ui-aud1-aud-play");
    await app.host.send("audio_rev2");
    await app.waitFor("text:Briefing r2");
    await app.press("id:a2ui-aud1-aud-play");
    const opened = app.audio().filter((call) => call.command === "open").map((call) => call.src);
    expect(opened).toEqual(["https://example.org/briefing-r1.mp3", "https://example.org/briefing-r2.mp3"]);
  });

  test("Text, Narrative and Callout body text renders as markdown-subset", async () => {
    const app = await openScene("catalog", "light");
    for (const shown of ["Annual revenue rose 12%.", "Margin was 41.5% in the period.", "Costs grew 9%."]) {
      expect([shown, app.shows(`text:${shown}`)]).toEqual([shown, true]);
    }
    expect(app.texts().filter((t) => /[*`]/.test(t))).toEqual([]);
  });

  test("a labelled passage takes its own header and the others keep aiInterpretation", async () => {
    const app = await openScene("catalog", "light");
    expect(app.shows("text:! AI interpretation")).toBe(true);
    await app.host.send("label_callout");
    await app.waitFor("text:! Based on web sources");
    expect(app.shows("text:! AI interpretation")).toBe(false);
    expect(app.shows("text:AI interpretation")).toBe(true);
  });

  test("visibleWhen follows the FilterBar through the selector", async () => {
    const app = await openScene("catalog", "light");
    expect(app.shows("text:Annual revenue rose 12%.")).toBe(true);
    expect(app.shows("text:Quarterly revenue rose 3%.")).toBe(false);
    await app.press("id:a2ui-cat-flt-option-quarterly");
    expect(app.shows("text:Quarterly revenue rose 3%.")).toBe(true);
    expect(app.shows("text:Annual revenue rose 12%.")).toBe(false);
    expect(app.shows("id:a2ui-cat-flt")).toBe(true);
  });

  test("Link hands the pressed URL to the app's openLink, which opens only its allow-list", async () => {
    const app = await openScene("catalog", "light");
    await app.press("id:a2ui-cat-lnk_blocked-link");
    await app.press("id:a2ui-cat-lnk_ok-link");
    expect(app.openedUrls()).toEqual(["https://example.org/allowed"]);
  });

  test("inputs write their binding, Form and Confirm send their action, Cancel folds the question", async () => {
    const app = await openScene("catalog", "light");
    await app.press("id:a2ui-cat-choice-option-full");
    expect(app.accessibility("id:a2ui-cat-choice-option-full")?.selected).toBe(true);
    expect(app.accessibility("id:a2ui-cat-choice-option-brief")?.selected).toBe(false);
    await app.type("id:a2ui-cat-note-input", "ok");
    expect(app.value("id:a2ui-cat-note-input")).toBe("ok");
    await app.press("id:a2ui-cat-form-submit");
    await app.press("id:a2ui-cat-confirm-confirm");
    await app.waitUntil(() => app.host.posts().filter((p) => p.name === "act").length === 2);
    expect(app.host.posts().filter((p) => p.name === "act").map((p) => p.data)).toEqual([
      { name: "send_feedback", sourceComponentId: "form" },
      { name: "refresh", sourceComponentId: "confirm" },
    ]);
    await app.press("id:a2ui-cat-confirm-cancel");
    expect(app.shows("text:Run the refresh?")).toBe(false);
  });

  test("Host acceptance locks only the accepted Form's inputs at the same revision", async () => {
    const app = await openScene("catalog", "light");
    const monthly = "id:a2ui-cat-frequency-option-monthly";
    const weekly = "id:a2ui-cat-frequency-option-weekly";
    const note = "id:a2ui-cat-note-input";
    await app.press(monthly);
    await app.type(note, "ok");
    await app.press("id:a2ui-cat-form-submit");
    expect(app.enabled(weekly)).toBe(true);
    expect(app.enabled(note)).toBe(true);

    await app.host.send("accept_feedback");
    expect(app.enabled("id:a2ui-cat-form-submit")).toBe(false);
    await expect(app.press(weekly)).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    expect(app.enabled(note)).toBe(false);
    await expect(app.type(note, "!")).rejects.toThrow();
    expect(app.accessibility(monthly)).toMatchObject({ selected: true, disabled: true });
    expect(app.value(note)).toBe("ok");

    await app.press("id:a2ui-cat-choice-option-full");
    expect(app.accessibility("id:a2ui-cat-choice-option-full")?.selected).toBe(true);
  });
});

describe("test kit render checks on a Host-bound block", () => {
  const snapshotOf = (asOf: string) => ({ asOf, label: "Reading" });
  const dataAsOfCase = (block: string, asOf: string) => ({
    catalog: validCatalog,
    component: "ExampleBlock",
    snapshot: snapshotOf(asOf),
    block,
    dataAsOf,
  });

  for (const scheme of SCHEMES) {
    test(`the passing fixture passes every check (${scheme})`, async () => {
      const app = await openScene("kit", scheme);
      const theme = await tokens(app);
      expect(checkMissingValue(app, "id:a2ui-kit_missing-blk-value", NO_VALUE)).toEqual([]);
      expect(checkDataAsOf(app, dataAsOfCase("id:a2ui-kit_missing-blk", "2026-12-01"))).toEqual([]);
      expect(checkDataAsOf(app, dataAsOfCase("id:a2ui-kit_degraded-blk", "2026-12-08"))).toEqual([]);
      const failed = {
        status: "failed" as const,
        content: "id:a2ui-kit_failed-blk",
        state: "text:⚠ This block could not be loaded",
        mutedForeground: theme.mutedForeground,
        container: "id:block-failed-blk",
        muted: theme.muted,
      };
      const degraded = {
        status: "degraded" as const,
        content: "id:a2ui-kit_degraded-blk",
        state: "text:◑ Part of this data is missing",
        mutedForeground: theme.mutedForeground,
      };
      expect(checkBlockAppearance(app, failed)).toEqual([]);
      expect(checkBlockAppearance(app, degraded)).toEqual([]);
    });
  }

  test("a dash for a missing value fails checkMissingValue", async () => {
    const app = await openScene("kit", "light", "dash-for-missing");
    expect(checkMissingValue(app, "id:a2ui-kit_missing-blk-value", NO_VALUE).map((f) => f.check)).toEqual(["missing-value", "missing-value"]);
  });

  test("a date that ignores the asOf pointer fails checkDataAsOf", async () => {
    const app = await openScene("kit", "light", "fixed-date");
    expect(checkDataAsOf(app, dataAsOfCase("id:a2ui-kit_missing-blk", "2026-12-01")).map((f) => f.check)).toEqual(["data-as-of"]);
  });

  test("a destructive failure over the content fails checkBlockAppearance", async () => {
    const app = await openScene("kit", "light", "destructive");
    const theme = await tokens(app);
    const findings = checkBlockAppearance(app, {
      status: "failed",
      content: "id:a2ui-kit_failed-blk",
      state: "text:This block could not be loaded",
      mutedForeground: theme.mutedForeground,
      container: "id:block-failed-blk",
      muted: theme.muted,
    });
    expect(findings.map((f) => f.message.startsWith("status text is") || f.message)).toEqual([
      true,
      "failed-state background is none, not muted " + theme.muted,
      "a failed block still shows its content",
    ]);
  });

  test("a failed block on the destructive background fails checkBlockAppearance", async () => {
    const app = await openScene("kit", "light", "destructive-background");
    const theme = await tokens(app);
    const findings = checkBlockAppearance(app, {
      status: "failed",
      content: "id:a2ui-kit_failed-blk",
      state: "text:⚠ This block could not be loaded",
      mutedForeground: theme.mutedForeground,
      container: "id:block-failed-blk",
      muted: theme.muted,
    });
    expect(findings.map((f) => f.message.startsWith("failed-state background is"))).toEqual([true]);
  });

  for (const scheme of SCHEMES) {
    test(`exported standard primitives and select helpers work through package exports (${scheme})`, async () => {
      const app = await openScene("primitives", scheme);
      const theme = await tokens(app);
      expect(app.spanStyle("id:prim-model >> text:Model text sample").color).toBe(theme.aiNarrativeForeground);
      expect(app.spanStyle("id:prim-muted >> text:Muted text sample").color).toBe(theme.mutedForeground);
      expect(app.shows("id:prim-asof")).toBe(true);
      expect(app.shows("text:Data as of 2026-12-14")).toBe(true);
      expect(app.spanStyle("text:Data as of 2026-12-14").color).toBe(theme.mutedForeground);
      expect(checkMissingValue(app, "id:prim-missing", NO_VALUE)).toEqual([]);
      expect(app.shows("id:prim-status")).toBe(true);
      expect(app.shows("text:◑ Partial feed")).toBe(true);
      expect(app.spanStyle("text:◑ Partial feed").color).toBe(theme.mutedForeground);
      expect(app.shows("id:prim-upgrade >> text:Update the app to view this content")).toBe(true);
      expect(app.shows("id:prim-upgrade >> text:example.org/other/v2")).toBe(true);

      await app.host.send("select_check");
      await app.waitUntil(() => app.host.posts().some((p) => p.name === "select_check"));
      const sel = app.host.posts().findLast((p) => p.name === "select_check")!.data as Record<string, unknown>;
      expect(sel).toEqual({
        filters: ["period"],
        activePeriod: "annual",
        activeHasQtr: false,
        activeHasAnn: true,
        manualHasQtr: true,
        manualHasAnn: false,
        resolvedPtr: "2026-12-14",
      });
    });
  }
});
