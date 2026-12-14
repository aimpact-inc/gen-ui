import { describe, expect, open, test, type App } from "nsh/test";
import { checkMissingValue } from "nsh-gen-ui/testkit/render";

const DESKTOP = {
  platform: "macos" as const,
  width: 1100,
  height: 1100,
  host: {
    handlers: {
      profile: null,
      o2: null,
      diagnostics: null,
      source_log: null,
      tokens: null,
    },
  },
};

async function post<T>(app: App, event: string, reply: string, payload?: unknown): Promise<T> {
  const before = app.host.posts().length;
  await app.host.send(event, payload);
  await app.waitUntil(() => app.host.posts().slice(before).some((p) => p.name === reply));
  return app.host.posts().slice(before).findLast((p) => p.name === reply)!.data as T;
}

describe("A2UI v1.0 Rust-backed NSH renderer: revisions, ReaderStateStore, hybrid leaves, and O2", () => {
  test("a surface recreated or switching catalog under the same id/type renders cleanly", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "catalog");
    await app.waitFor("text:A:hello");

    await app.host.send("swap_catalog_rev2");
    await app.waitFor("text:B:hello");
    expect(app.texts()).not.toContain("A:hello");

    await app.host.send("recreate_catalog_surface");
    await app.waitFor("text:A:recreated");
  });

  test("inside a real NSH List, live style/projection updates keep TextField focus and rev swaps keep layout, active tab and focus", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.waitFor("id:row-card");
    await app.waitFor("text:125.5M");
    const cardBefore = app.layout("id:row-card")!;
    const nextBefore = app.layout("id:next-row")!;
    expect(cardBefore.height).toBeGreaterThan(0);
    expect(nextBefore.y).toBeGreaterThan(cardBefore.y);

    await app.press("id:a2ui-listcard1-root-tab-1");
    expect(app.accessibility("id:a2ui-listcard1-root-tab-1")?.selected).toBe(true);
    expect(app.shows("text:Rev 1 summary")).toBe(true);
    await app.type("id:a2ui-listcard1-note_in-input", "abc");
    expect(app.value("id:a2ui-listcard1-note_in-input")).toBe("abc");

    // Live style/recipe + same-rev projection update preserves keyboard focus without remounting.
    await app.host.send("update_list_live_styles");
    await app.keyboard.press("x");
    expect(app.value("id:a2ui-listcard1-note_in-input")).toBe("abcx");

    // Rev 2 swap keeps List row height, next row Y, and active Notes tab via ReaderStateStore.
    await app.host.send("swap_list_rev2");
    await app.waitFor("text:Rev 2 summary");
    expect(app.layout("id:row-card")!.height).toBe(cardBefore.height);
    expect(app.layout("id:next-row")!.y).toBe(nextBefore.y);
    expect(app.accessibility("id:a2ui-listcard1-root-tab-1")?.selected).toBe(true);
    expect(app.shows("text:LIST_REV:2")).toBe(true);
    // The reader keeps typing in the same field; the draft itself restarts from the Host's `/ui`.
    await app.keyboard.press("z");
    expect(app.value("id:a2ui-listcard1-note_in-input")).toBe("z");

    // Switching back to KPI tab shows updated rev 2 snapshot (142.8M).
    await app.press("id:a2ui-listcard1-root-tab-0");
    await app.waitFor("text:142.8M");
  });

  test("a FilterBar selection survives a retry rev, resets when a later rev drops its option, and matches nsh-gen-ui/select", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "filter");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Annual view v1")));
    await app.host.send("refresh_print_summary");
    expect(app.shows("text:PRINT:annual:other=annual:Annual view v1")).toBe(true);

    await app.press("id:a2ui-filter1-flt-option-quarterly");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Quarterly view v1")));
    await app.host.send("refresh_print_summary");
    expect(app.texts().some((t) => t.includes("Annual view v1"))).toBe(false);
    // Kept per item: another item's filter stays annual, and zero actions went to Host.
    expect(app.shows("text:PRINT:quarterly:other=annual:Quarterly view v1")).toBe(true);
    expect((await post<{ actions: unknown[] }>(app, "source_log", "source_log")).actions).toEqual([]);

    await app.host.send("filter_retry_rev2");
    await app.waitFor("text:142.8M");
    expect(app.texts().some((t) => t.includes("Quarterly view v1"))).toBe(true);
    await app.host.send("refresh_print_summary");
    expect(app.shows("text:PRINT:quarterly:other=annual:Quarterly view v1")).toBe(true);

    await app.host.send("filter_drop_quarterly_rev3");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Annual view v3")));
    expect(app.shows("id:a2ui-filter1-nar_qtr")).toBe(false);
    await app.host.send("refresh_print_summary");
    expect(app.shows("text:PRINT:annual:other=annual:Annual view v3")).toBe(true);
    expect(app.texts().some((t) => t.includes("Quarterly view v1"))).toBe(false);
  });

  test("SurfaceItemController skips same-rev reads, unmounts/remounts cleanly, and drops stale completions without re-read loops", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "lifecycle");
    await app.waitFor("text:125.5M");

    await app.host.send("check_same_rev_and_remount");
    await app.waitFor("text:REMOUNT:sameRevNoRead=true:unmounted=true:cleared=true:recreated=true:mountedRev=1");
    expect(app.texts()).toContain("125.5M");

    // Lagging completion carrying mounted rev is dropped cleanly without error.
    await app.host.send("check_same_rev_completion");
    await app.waitFor("text:SAMEREV:droppedRev=1:noMount=true:noError=true:mounted=life1.r1");
    expect(app.texts()).toContain("125.5M");

    // Lagging rev 2 for projection rev 3 is dropped without a re-read loop; rev 1 stays on screen.
    await app.host.send("check_stale");
    await app.waitFor("text:STALE:reads=1:droppedRev=2:projectionRev=3:inFlight=:mounted=life1.r1");
    expect(app.texts()).toContain("125.5M");
    expect(app.texts()).not.toContain("142.8M");

    // Next advance to rev 4 issues one fresh read and renders rev 4 (142.8M).
    await app.host.send("check_fresh");
    await app.waitFor("text:FRESH:reads=1:mounted=life1.r4:inFlight=");
    await app.waitFor("text:142.8M");
    expect(app.texts()).not.toContain("125.5M");
  });

  test("a reader's /ui draft survives an unmount and remount of its rev; a new rev starts from its own /ui", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "draft");
    await app.waitFor("text:Draft r1");
    expect(app.accessibility("id:a2ui-draft1-mode_pick-option-annual")?.selected).toBe(true);

    await app.press("id:a2ui-draft1-mode_pick-option-quarterly");
    expect(app.accessibility("id:a2ui-draft1-mode_pick-option-quarterly")?.selected).toBe(true);
    await app.type("id:a2ui-draft1-note_in-input", "keep-r1");
    expect(app.value("id:a2ui-draft1-note_in-input")).toBe("keep-r1");

    // Same-rev remount restores both ChoicePicker and TextField /ui drafts from ReaderStateStore.
    await app.host.send("draft_remount");
    await app.waitFor("text:DRAFT_REMOUNT:rev=1");
    expect(app.accessibility("id:a2ui-draft1-mode_pick-option-quarterly")?.selected).toBe(true);
    expect(app.value("id:a2ui-draft1-note_in-input")).toBe("keep-r1");

    // Rev 2 arrives while off screen: rev 1's /ui draft is NOT carried into rev 2.
    await app.host.send("draft_remount", 2);
    await app.waitFor("text:DRAFT_REMOUNT:rev=2");
    await app.waitFor("text:Draft r2");
    expect(app.accessibility("id:a2ui-draft1-mode_pick-option-annual")?.selected).toBe(true);
    expect(app.value("id:a2ui-draft1-note_in-input")).toBe("");
    expect((await post<{ actions: unknown[] }>(app, "source_log", "source_log")).actions).toEqual([]);
  });

  test("fin-ui KLine hybrid leaf preserves zoom across live style/projection updates and renders cleanly across rev swaps", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "kline");
    await app.waitFor("text:Chart note r1");
    const axisLabels = () => app.texts().filter((t) => /^(\d{4}-)?\d{2}-\d{2}$|^\d{4}-\d{2}$/.test(t));
    const initialAxis = axisLabels();
    expect(initialAxis.length).toBeGreaterThan(0);

    // Tab focuses KLine and `=` zooms in.
    await app.keyboard.press("tab");
    await app.keyboard.press("=");
    await app.keyboard.press("=");
    const zoomedAxis = axisLabels();
    expect(zoomedAxis).not.toEqual(initialAxis);

    // Live style + projection update preserves zoom and native KLine instance (no remount).
    await app.host.send("update_kline_live_styles");
    await app.wait(0);
    expect(axisLabels()).toEqual(zoomedAxis);
    const log = await post<{ klineMountCount: number }>(app, "source_log", "source_log");
    expect(log.klineMountCount).toBe(1);

    // Rev 2 updates sibling text cleanly.
    await app.host.send("swap_kline_rev2");
    await app.waitFor("text:Chart note r2");
    expect(axisLabels().length).toBeGreaterThan(0);
  });

  test("with profile enabled, reader inputs bound to /bindings or /status are blocked and leave verified values unchanged", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "profile");
    await app.waitFor("text:125.5M");

    await app.press("id:a2ui-prof1-status_pick-option-failed");
    await app.type("id:a2ui-prof1-binding_in-input", "EUR");
    const state = await post<{ rev: number; blocked: string[] }>(app, "profile_state", "profile");
    expect(state.rev).toBe(1);
    expect(state.blocked).toContain("/status/kpi_blk");
    expect(state.blocked).toContain("/bindings/kpi_main/currency");
    expect(app.texts()).toContain("USD");
    expect(app.texts()).toContain("125.5M");
  });

  test("markdown-subset Narrative renders through native TextView; raw HTML renders nothing and emits text_markup", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "rich");
    await app.waitFor("id:a2ui-rich1-body");
    expect(app.texts()).toContain("Revenue grew 12% in Q3");
    expect(app.texts().some((t) => t.includes("99"))).toBe(false);

    const reported = await post<Array<{ componentId?: string; prop?: string; offset?: number }>>(
      app,
      "diagnostics",
      "diagnostics",
      "text_markup",
    );
    expect(reported.map((d) => `${d.componentId}.${d.prop}@${d.offset}`)).toEqual(["html.text@7"]);
  });

  test("Form one-shot submit, acceptedActions leaf lock, onOpenLink, ErrorBoundary fallback, and unknown component diagnostics", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "misc");
    await app.waitFor("id:a2ui-misc1-go_form-submit");
    await app.waitFor("id:fallback-broken_leaf");

    // Throwing TSX leaf renders renderFallback with resolved props snapshot without crashing siblings.
    expect(app.shows("text:Fallback(2 rows): renderer crash isolated")).toBe(true);

    // Unknown component takes no layout and reports unknown_component diagnostic.
    expect(app.layout("id:a2ui-misc1-mystery")).toBeNull();
    const unknowns = await post<Array<{ componentId?: string; componentType?: string }>>(
      app,
      "diagnostics",
      "diagnostics",
      "unknown_component",
    );
    expect(unknowns.map((d) => `${d.componentId}:${d.componentType}`)).toEqual(["mystery:FutureWidget"]);

    // Form submit dispatches once with resolved context.
    expect(app.enabled("id:a2ui-misc1-go_form-submit")).toBe(true);
    await app.press("id:a2ui-misc1-go_form-submit");

    // Link emits onOpenLink.
    await app.press("id:a2ui-misc1-doc_link-link");

    // Updating projection.acceptedActions locks both Form and ActionLeaf without issuing a new read.
    const readsBeforeAccept = (await post<{ reads: string[] }>(app, "source_log", "source_log")).reads.filter(
      (k) => k === "misc1",
    ).length;
    await app.host.send("accept_misc_actions");
    expect(app.enabled("id:a2ui-misc1-go_form-submit")).toBe(false);
    await expect(app.press("id:a2ui-misc1-go_form-submit")).rejects.toMatchObject({
      code: "ERR_NSH_TEST_DISABLED",
    });
    await app.press("id:a2ui-misc1-leaf_act-btn");

    const log = await post<{
      actions: unknown[];
      openLinks: unknown[];
      reads: string[];
    }>(app, "source_log", "source_log");

    expect(log.actions).toEqual([
      {
        botId: "bot-a",
        itemKey: "misc1",
        rev: 1,
        surfaceId: "misc1.r1",
        name: "submit_choice",
        sourceComponentId: "go_form",
        context: { choice: "quarterly", fixed: "yes" },
      },
    ]);
    expect(log.openLinks).toEqual([
      {
        surfaceId: "misc1.r1",
        componentId: "doc_link",
        url: "https://example.org/docs",
      },
    ]);
    expect(log.reads.filter((k) => k === "misc1").length).toBe(readsBeforeAccept);
  });

  test("failed and degraded blocks render standard chrome and custom renderBlockStatus, firing onRetry", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "block");
    await app.waitFor("id:block-failed-kpi_blk");

    // Standard primitives sanity check alongside block status.
    expect(app.shows("text:Data as of 2026-12-09")).toBe(true);
    expect(app.shows("text:◑ Partial feed")).toBe(true);
    expect(checkMissingValue(app, "id:blk-val", "no value")).toEqual([]);

    // Built-in degraded chrome shows verified KpiStrip + caption; failed chrome fires onRetry.
    expect(app.texts()).toContain("125.5M");
    expect(app.shows("text:◑ Part of this data is missing")).toBe(true);
    await app.press("id:block-retry-kpi_blk");

    // Switch to custom renderBlockStatus override and trigger retry via GenUiBridge.retryBlock.
    await app.host.send("set_custom_block_chrome", true);
    await app.waitFor("text:BLOCK:kpi_blk:failed");
    await app.press("id:custom-retry-kpi_blk");

    const log = await post<{
      retries: Array<{ botId: string; itemKey: string; surfaceId: string; componentId: string }>;
    }>(app, "source_log", "source_log");
    expect(log.retries).toEqual([
      { botId: "bot-a", itemKey: "blk1", surfaceId: "blk1.r1", componentId: "kpi_blk" },
      { botId: "bot-a", itemKey: "blk1", surfaceId: "blk1.r1", componentId: "kpi_blk" },
    ]);
  });

  test("an item answered with upgrade_required renders custom renderUpgradeRequired and built-in UpgradeNotice", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "upgrade");
    await app.waitFor("text:UPGRADE:unknown_item_catalog:example/future/v1");

    await app.host.send("set_custom_upgrade_slot", false);
    await app.waitFor("id:upgrade-upg1");
    expect(app.shows("id:upgrade-upg1 >> text:Update the app to view this content")).toBe(true);
    expect(app.shows("id:upgrade-upg1 >> text:example/future/v1")).toBe(true);
  });

  test("O2: rev swap of a 50-component report surface inside the List (20 runs)", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "o2");
    await app.waitFor("text:Paragraph 0 of revision 1");
    const result = await post<{ median: number; processMedian: number; samples: number[]; rendered: string }>(
      app,
      "measure_rev_swap",
      "o2",
      20,
    );
    await app.waitFor(`text:${result.rendered}`);
    expect(result.samples).toHaveLength(20);
    console.log(
      `O2 rev_swap_median_ms=${result.median.toFixed(3)} process_median_ms=${result.processMedian.toFixed(3)} runs=20 ` +
        `samples_ms=${result.samples.map((s) => s.toFixed(2)).join(",")}`,
    );
  });
});
