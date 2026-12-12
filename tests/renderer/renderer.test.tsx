import { describe, expect, open, test, type App } from "nsh/test";

const DESKTOP = {
  platform: "macos" as const,
  width: 1100,
  height: 900,
  host: { handlers: { keys: null, profile: null, o2: null, diagnostics: null, source_log: null } },
};

async function post<T>(app: App, event: string, reply: string, payload?: unknown): Promise<T> {
  const before = app.host.posts().length;
  await app.host.send(event, payload);
  await app.waitUntil(() => app.host.posts().slice(before).some((p) => p.name === reply));
  return app.host.posts().slice(before).findLast((p) => p.name === reply)!.data as T;
}

type KeyEntry = { componentId: string; renderKey: string; viewId: number | null };

async function keysOf(app: App, itemKey: string, ids: readonly string[]): Promise<KeyEntry[]> {
  const entries = await post<KeyEntry[]>(app, "report_keys", "keys", itemKey);
  return entries.filter((e) => ids.includes(e.componentId)).sort((a, b) => a.renderKey.localeCompare(b.renderKey));
}

describe("A2UI v1.0 NSH renderer: revisions and surface lifecycle (ADR-068 D2)", () => {
  test("a surface recreated in one batch refreshes its mounted view", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "catalog");
    await app.waitFor("text:A:hello");
    await app.host.send("recreate_catalog_surface");
    await app.waitFor("text:A:recreated");
  });

  test("a rev swap inside a real NSH List keeps the next row's Y, the active tab and keyboard focus", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.waitFor("id:row-card");
    await app.waitFor("text:125.5M");
    const cardBefore = app.layout("id:row-card")!;
    const nextBefore = app.layout("id:next-row")!;
    expect(cardBefore.height).toBeGreaterThan(0);
    expect(nextBefore.y).toBeGreaterThan(cardBefore.y);

    await app.press("role:tab[Notes]");
    expect(app.accessibility("role:tab[Notes]")?.selected).toBe(true);
    expect(app.shows("text:Rev 1 summary")).toBe(true);
    await app.type("id:a2ui-listcard1-note_in", "abc");
    expect(app.value("id:a2ui-listcard1-note_in")).toBe("abc");

    // Swapped from the Host side, so no press steals the focus.
    await app.host.send("swap_list_rev2");
    await app.waitFor("text:Rev 2 summary");

    expect(app.layout("id:row-card")!.height).toBe(cardBefore.height);
    expect(app.layout("id:next-row")!.y).toBe(nextBefore.y);
    expect(app.accessibility("role:tab[Notes]")?.selected).toBe(true);
    await app.keyboard.press("x");
    expect(app.value("id:a2ui-listcard1-note_in")).toBe("abcx");
    expect(app.shows("text:LIST_REV:3:blurs=0")).toBe(true);

    await app.press("role:tab[KPI]");
    expect(app.texts()).toContain("142.8M");
  });

  test("a filter value survives a retry rev and resets when a later rev removes its option (D2 example)", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "filter");
    await app.waitFor("text:Annual view v1");
    await app.host.send("refresh_print_summary");
    expect(app.shows("text:PRINT:annual:other=annual:Annual view v1")).toBe(true);

    await app.press("id:filter-filter1-period-quarterly");
    await app.host.send("refresh_print_summary");
    expect(app.shows("text:Quarterly view v1")).toBe(true);
    expect(app.shows("text:Annual view v1")).toBe(false);
    // Kept per item: another item's filter is untouched, and nothing went to the Host.
    expect(app.shows("text:PRINT:quarterly:other=annual:Quarterly view v1")).toBe(true);
    expect(app.host.calls()).toHaveLength(0);
    expect(app.host.posts()).toHaveLength(0);
    expect((await post<{ actions: unknown[] }>(app, "source_log", "source_log")).actions).toEqual([]);

    await app.host.send("filter_retry_rev2");
    await app.waitFor("text:142.8M");
    expect(app.shows("text:Quarterly view v1")).toBe(true);
    await app.host.send("refresh_print_summary");
    expect(app.shows("text:PRINT:quarterly:other=annual:Quarterly view v1")).toBe(true);

    await app.host.send("filter_drop_quarterly_rev3");
    await app.waitFor("text:Annual view v3");
    expect(app.shows("text:Quarterly view v1")).toBe(false);
    await app.host.send("refresh_print_summary");
    expect(app.shows("text:PRINT:annual:other=annual:Annual view v3")).toBe(true);
  });

  test("the same rev is not read again; unmount deletes the surface and a remount recreates it", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "lifecycle");
    await app.waitFor("text:125.5M");
    await app.host.send("check_same_rev_and_remount");
    await app.waitFor("text:REMOUNT:sameRevNoRead=true:deleted=true:surfaceGone=true:recreated=true:mountedRev=1");
    expect(app.texts()).toContain("125.5M");

    // A completion that carries the mounted rev is dropped: no second createSurface and no INTEGRITY_ERROR.
    await app.host.send("check_same_rev_completion");
    await app.waitFor("text:SAMEREV:droppedRev=1:noCreate=true:noError=true:mounted=life1.r1");
    expect(app.texts()).toContain("125.5M");
  });

  test("a reader's /ui write survives an unmount and remount of its rev; a new rev starts from its own /ui", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "draft");
    await app.waitFor("text:Draft r1");
    expect(app.shows("text:mode=annual")).toBe(true);
    await app.press("id:choice-draft1-mode_pick-quarterly");
    expect(app.shows("text:mode=quarterly")).toBe(true);

    await app.host.send("draft_remount");
    await app.waitFor("text:DRAFT_REMOUNT:rev=1");
    expect(app.shows("text:mode=quarterly")).toBe(true);

    // Rev 2 arrives while the item is off screen: rev 1's draft is not carried into it.
    await app.host.send("draft_remount", 2);
    await app.waitFor("text:DRAFT_REMOUNT:rev=2");
    expect(app.shows("text:Draft r2")).toBe(true);
    expect(app.shows("text:mode=annual")).toBe(true);
    expect((await post<{ actions: unknown[] }>(app, "source_log", "source_log")).actions).toEqual([]);
  });

  test("a result older than the projection is dropped without a re-read loop; one fresh read follows the next advance", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "lifecycle");
    await app.waitFor("text:125.5M");
    await app.host.send("check_stale");
    await app.waitFor("text:STALE:reads=1:droppedRev=2:projectionRev=3:inFlight=:mounted=life1.r1");
    // The dropped rev 2 never shows: rev 1 stays on screen.
    expect(app.texts()).toContain("125.5M");
    expect(app.texts()).not.toContain("142.8M");

    await app.host.send("check_fresh");
    // The new revision renders before the previous surfaceId is deleted.
    await app.waitFor("text:FRESH:reads=1:order=createSurface:life1.r4,deleteSurface:life1.r1:r1Gone=true");
    expect(app.texts()).toContain("142.8M");
    expect(app.texts()).not.toContain("125.5M");
  });

  test("a superseded upgrade_required completion is ignored; a handled projection is not read again", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("check_upgrade_projection_order");
    await app.waitFor(
      "text:UPGRADE_ORDER:" +
        "reverse:missing=example/projection-2/v1:readsAtHandled=2:advanced=3|" +
        "forward:missing=example/projection-2/v1:readsAtHandled=2:advanced=3",
    );
  });

  test("a sibling inserted before a focused input keeps every render key, native view and the focus", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "siblings");
    await app.waitFor("id:a2ui-sib1-sib_in");
    await app.type("id:a2ui-sib1-sib_in", "abc");
    expect(app.value("id:a2ui-sib1-sib_in")).toBe("abc");

    const before = await keysOf(app, "sib1", ["tag", "sib_in"]);
    expect(before).toHaveLength(3);
    for (const entry of before) {
      expect(entry.renderKey.length).toBeGreaterThan(0);
      expect(typeof entry.viewId).toBe("number");
    }
    const tagKeys = before.filter((e) => e.componentId === "tag").map((e) => e.renderKey);
    expect(tagKeys).toHaveLength(2);
    expect(tagKeys[0]).not.toBe(tagKeys[1]);

    await app.host.send("swap_siblings_rev2");
    await app.waitFor("text:Inserted banner");
    expect(await keysOf(app, "sib1", ["tag", "sib_in"])).toEqual(before);
    await app.keyboard.press("x");
    expect(app.value("id:a2ui-sib1-sib_in")).toBe("abcx");
    expect(app.shows("text:SIB_REV:2:blurs=0")).toBe(true);
  });

  // The crosshair is signal state of the same native KLine instance as the zoom; the NSH 0.9.0 headless runner
  // does not deliver KLine's crosshair keys, hover or touches, so the kept instance stands for it here.
  test("a node whose catalog changes under the same id and type renders with the new catalog", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "catalog");
    await app.waitFor("text:A:hello");
    await app.host.send("swap_catalog_rev2");
    await app.waitFor("text:B:hello");
    expect(app.texts()).not.toContain("A:hello");
  });

  test("K-line zoom and the native chart instance survive a rev swap", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "kline");
    await app.waitFor("text:Chart note r1");
    const axisLabels = () => app.texts().filter((t) => /^(\d{4}-)?\d{2}-\d{2}$|^\d{4}-\d{2}$/.test(t));
    const initialAxis = axisLabels();

    // Tab focuses the chart, its only focusable view; `=` zooms in.
    await app.keyboard.press("tab");
    await app.keyboard.press("=");
    await app.keyboard.press("=");
    const zoomedAxis = axisLabels();
    expect(zoomedAxis).not.toEqual(initialAxis);
    const [chartBefore] = await keysOf(app, "kline1", ["chart"]);

    await app.host.send("swap_kline_rev2");
    await app.waitFor("text:Chart note r2");

    expect(axisLabels()).toEqual(zoomedAxis);
    expect((await keysOf(app, "kline1", ["chart"]))[0]).toEqual(chartBefore);
  });

  test("with the profile on, a reader action never changes /bindings, /status or rev", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "profile");
    await app.waitFor("text:125.5M");
    await app.press("id:choice-prof1-status_pick-failed");
    await app.type("id:a2ui-prof1-binding_in", "EUR");
    const state = await post<{ rev: number; status: string; currency: string; blocked: string[] }>(app, "profile_state", "profile");
    expect(state.rev).toBe(1);
    expect(state.status).toBe("ready");
    expect(state.currency).toBe("USD");
    expect(state.blocked).toContain("/status/kpi_blk");
    expect(state.blocked).toContain("/bindings/kpi_main/currency");
    expect(app.texts()).toContain("125.5M");
  });

  test("model text in a markdown-subset prop renders through TextView; raw HTML renders nothing and is reported", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "rich");
    await app.waitFor("id:rich-body");
    expect(app.texts()).toContain("Revenue grew 12% in Q3");
    expect(app.texts().some((t) => t.includes("99"))).toBe(false);
    const reported = await post<Array<{ componentId: string; prop: string; offset: number }>>(app, "diagnostics", "diagnostics", "text_markup");
    expect(reported.map((d) => `${d.componentId}.${d.prop}@${d.offset}`)).toEqual(["html.text@7"]);
  });

  test("a user submission reaches source.act once, with the item, rev, surface, component and resolved context", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "misc");
    await app.waitFor("id:a2ui-misc1-go");
    await app.press("id:a2ui-misc1-go");
    await app.wait(0);
    const log = await post<{ actions: unknown[] }>(app, "source_log", "source_log");
    expect(log.actions).toEqual([
      {
        botId: "bot-a",
        itemKey: "misc1",
        rev: 1,
        surfaceId: "misc1.r1",
        name: "submit_choice",
        sourceComponentId: "go",
        context: { choice: "quarterly", fixed: "yes" },
      },
    ]);
  });

  test("accepted actions from the projection reach the component without a read", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "misc");
    await app.waitFor("text:ACCEPTED:");
    const reads = (await post<{ reads: string[] }>(app, "source_log", "source_log")).reads.filter((k) => k === "misc1").length;
    await app.host.send("accept_go");
    await app.waitFor("text:ACCEPTED:accepted/submit_choice");
    const after = (await post<{ reads: string[] }>(app, "source_log", "source_log")).reads.filter((k) => k === "misc1").length;
    expect(after).toBe(reads);
  });

  test("a component no registered catalog implements takes no layout and is reported", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "misc");
    await app.waitFor("id:a2ui-misc1-go");
    expect(app.layout("id:a2ui-misc1-mystery")).toBeNull();
    const reported = await post<Array<{ componentId: string; type: string }>>(app, "diagnostics", "diagnostics", "unknown_component");
    expect(reported.map((d) => `${d.componentId}:${d.type}`)).toEqual(["mystery:FutureWidget"]);
  });

  test("a failed block shows the app's block appearance, and its retry reaches source.retryBlock", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "block");
    await app.waitFor("text:BLOCK:kpi_blk:failed");
    await app.press("id:retry-kpi_blk");
    const log = await post<{ retries: string[] }>(app, "source_log", "source_log");
    expect(log.retries).toEqual(["blk1#kpi_blk"]);
  });

  test("an item the Host answers with upgrade_required shows the app's upgrade appearance", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "upgrade");
    await app.waitFor("text:UPGRADE:unknown_item_catalog:example/future/v1");
  });

  test("O2: rev swap of a 50-component report surface inside the List (20 runs)", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "o2");
    await app.waitFor("text:Paragraph 0 of revision 1");
    const result = await post<{ median: number; processMedian: number; samples: number[]; rendered: string }>(app, "measure_rev_swap", "o2", 20);
    await app.waitFor(`text:${result.rendered}`);
    expect(result.samples).toHaveLength(20);
    // JS side only, from the projection advance to the new revision mounted, re-rendered and the previous surface
    // deleted; native layout and paint are excluded. `process` is the createSurface share (web_core + resolver).
    console.log(
      `O2 rev_swap_median_ms=${result.median.toFixed(3)} process_median_ms=${result.processMedian.toFixed(3)} runs=20 ` +
        `samples_ms=${result.samples.map((s) => s.toFixed(2)).join(",")}`,
    );
  });
});
