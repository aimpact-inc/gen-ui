import { describe, expect, open, test } from "nsh/test";

const DESKTOP = { platform: "macos" as const, width: 1100, height: 900, host: {} };

describe("ADR-068 D8 S0 NSH Gates (hardened QuickJS)", () => {
  test("Gate 1 (Runtime): mounts real fin-ui KpiStrip and real bazi-ui PaipanGrid under hardened runtime", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("test_hardening");
    expect(app.shows("text:HARDENED:true:true")).toBe(true);

    const texts = app.texts();
    // Real fin-ui@cc032eb KpiStrip rendered values
    expect(texts).toContain("USD");
    expect(texts).toContain("Revenue");
    expect(texts).toContain("125.5M");
    expect(texts).toContain("▲ +12.3%");
    expect(texts).toContain("Gross Margin");
    expect(texts).toContain("45.6%");
    expect(texts).toContain("Diluted EPS");
    expect(texts).toContain("3.42");

    // Real astrozi-ai/bazi@063e941 PaipanGrid rendered values
    expect(texts).toContain("年柱");
    expect(texts).toContain("日柱");
    expect(texts).toContain("城头土");
    expect(texts).toContain("涧下水");
    expect(texts).toContain("白蜡金");
    expect(texts).toContain("8岁2个月");
    expect(texts).toContain("逢8字年3月换大运");
  });

  test("Gate 2 (Reader actions): reader actions mutate only /ui; verified values and rev stay unchanged", async () => {
    const app = await open("./App.tsx", DESKTOP);
    expect(app.shows("text:mode=summary")).toBe(true);
    expect(app.texts()).toContain("125.5M");

    // Reader action updates /ui/mode
    await app.press("id:choice-domain1-mode_picker-detail");
    expect(app.shows("text:mode=detail")).toBe(true);
    expect(app.texts()).toContain("125.5M");

    // Attempts to write /bindings/* or /status/* from renderer are rejected; rev stays 1
    await app.host.send("attempt_host_path_write");
    expect(app.shows("text:BLOCKED:true:rev=1")).toBe(true);
    expect(app.texts()).toContain("125.5M");
  });

  test("Gate 4 (Revision & Lifecycle): real NSH List rev swap keeps next row Y, active tab, and keyboard focus", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "list");
    await app.waitFor("id:row-card");
    await app.waitFor("id:next-row");

    const cardBefore = app.layout("id:row-card");
    const nextBefore = app.layout("id:next-row");
    expect(cardBefore).not.toBeNull();
    expect(nextBefore).not.toBeNull();
    expect(cardBefore!.height).toBeGreaterThan(0);
    expect(nextBefore!.y).toBeGreaterThan(cardBefore!.y);

    // Switch tab to Notes and focus the Input inside it
    await app.press("role:tab[Notes]");
    expect(app.accessibility("role:tab[Notes]")?.selected).toBe(true);
    expect(app.shows("text:Rev 1 summary")).toBe(true);

    await app.type("id:a2ui-listcard1-note_in", "abc");
    expect(app.value("id:a2ui-listcard1-note_in")).toBe("abc");

    // Swap rev 1 -> rev 2 without clicking a button that would steal focus
    await app.host.send("swap_list_rev2");
    await app.waitFor("text:Rev 2 summary");

    // 1. Next row's Y coordinate and card height are preserved identically
    const cardAfter = app.layout("id:row-card");
    const nextAfter = app.layout("id:next-row");
    expect(cardAfter!.height).toBe(cardBefore!.height);
    expect(nextAfter!.y).toBe(nextBefore!.y);

    // 2. Active tab stays Notes
    expect(app.accessibility("role:tab[Notes]")?.selected).toBe(true);

    // 3. Keyboard focus remained on the Input across the rev swap (typing goes straight into it)
    await app.keyboard.press("x");
    expect(app.value("id:a2ui-listcard1-note_in")).toBe("abcx");
    expect(app.shows("text:LIST_REV:3:blurs=0")).toBe(true);

    // Switching back to KPI tab shows the rev 2 updated verified fin-ui figures
    await app.press("role:tab[KPI]");
    expect(app.texts()).toContain("142.8M");
  });

  test("Gate 4 (D2 Filter example): keeps selected option across retry rev and resets when removed", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "filter");
    await app.waitFor("text:Annual view v1");
    expect(app.shows("text:PRINT:annual:other=annual:Annual view v1")).toBe(true);

    // Reader switches filter to Quarterly — never sent to Host, never shared with filter_other!
    await app.press("id:filter-filter1-period-quarterly");
    await app.host.send("refresh_print_summary");
    expect(app.shows("text:Quarterly view v1")).toBe(true);
    expect(app.shows("text:Annual view v1")).toBe(false);
    expect(app.shows("text:PRINT:quarterly:other=annual:Quarterly view v1")).toBe(true);
    expect(app.host.calls()).toHaveLength(0);
    expect(app.host.posts()).toHaveLength(0);

    // Single-block retry produces rev 2 (updates KpiStrip to 142.8M, keeps Quarterly option) -> stays Quarterly!
    await app.host.send("filter_retry_rev2");
    await app.waitFor("text:142.8M");
    expect(app.shows("text:Quarterly view v1")).toBe(true);
    expect(app.shows("text:PRINT:quarterly:other=annual:Quarterly view v1")).toBe(true);

    // Next rev 3 removes Quarterly option -> resets to default Annual on both screen and print!
    await app.host.send("filter_drop_quarterly_rev3");
    await app.waitFor("text:Annual view v3");
    expect(app.shows("text:Quarterly view v1")).toBe(false);
    expect(app.shows("text:PRINT:annual:other=annual:Annual view v3")).toBe(true);
  });

  test("Gate 4 (Lifecycle): same-rev re-read, unmount/remount, and stale projection result cause no error or loop", async () => {
    const app = await open("./App.tsx", DESKTOP);

    // 1. Assert same-rev skip and recreated rev 1 surface immediately after unmount/remount.
    await app.host.send("check_same_rev_and_remount");
    await app.waitFor(
      "text:REMOUNT:sameSkipped=true:noDupCreate=true:unmounted=true:deleted=true:remountedRev1=true:mountedRev=1",
    );
    expect(app.texts()).toContain("125.5M");

    // 2. Deliver stale rev 2 response for projection rev 3 (2 > mounted rev 1):
    //    must keep mounted rev 1 unchanged (still 125.5M, not 142.8M) and issue no second read.
    await app.host.send("check_stale_newer_than_mounted");
    await app.waitFor("text:STALE:reads=1:mountedRev=1:surface=domain1.r1:droppedRev=2:inFlightCleared=true");
    expect(app.texts()).toContain("125.5M");
    expect(app.texts()).not.toContain("142.8M");

    // 3. Advancing projection to rev 4 with matching rev 4 response issues one fresh read and mounts rev 4.
    await app.host.send("check_fresh_advance");
    await app.waitFor("text:FRESH:reads=2:mountedRev=4:surface=domain1.r4");
    expect(app.texts()).toContain("142.8M");
  });

  test("Gate 4 (Upgrade projection revision): superseded completion is ignored; handled revision not re-read; advanced revision read once", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("check_upgrade_projection_order");
    // Both completion orders leave projection 2's upgrade state, issue no read for handled projection 2,
    // and exactly one read when the projection advances to 3.
    await app.waitFor(
      "text:UPGRADE_ORDER:" +
        "reverse:missing=example/projection-2/v1:reads=1,2:advanced=1,2,3|" +
        "forward:missing=example/projection-2/v1:reads=1,2:advanced=1,2,3",
    );
  });

  test("Gate 4 (Keyed siblings): inserting a sibling before a focused input keeps its render key and native focus; repeated references keep distinct keys", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "siblings");
    await app.waitFor("id:a2ui-sib1-sib_in");
    await app.type("id:a2ui-sib1-sib_in", "abc");
    expect(app.value("id:a2ui-sib1-sib_in")).toBe("abc");

    type KeyEntry = { componentId: string; renderKey?: string; viewId: number | null };
    const readKeys = async (): Promise<KeyEntry[]> => {
      await app.host.send("report_sibling_keys");
      const line = app.texts().find((t) => t.startsWith("SIBKEYS:"));
      expect(line).toBeDefined();
      const entries = JSON.parse(line!.slice("SIBKEYS:".length)) as KeyEntry[];
      return entries.sort((a, b) => String(a.renderKey).localeCompare(String(b.renderKey)));
    };

    const before = await readKeys();
    expect(before).toHaveLength(3);
    for (const entry of before) {
      expect(typeof entry.renderKey === "string" && entry.renderKey.length > 0).toBe(true);
      expect(typeof entry.viewId).toBe("number");
    }
    const tagKeys = before.filter((e) => e.componentId === "tag").map((e) => e.renderKey);
    expect(tagKeys).toHaveLength(2);
    expect(tagKeys[0]).not.toBe(tagKeys[1]);

    // Revision 2 inserts a sibling before both tag references and the focused input, without stealing focus.
    await app.host.send("swap_siblings_rev2");
    await app.waitFor("text:Inserted banner");

    // Every surviving instance keeps its render key and native view; positions shifted by one.
    expect(await readKeys()).toEqual(before);

    // Keyboard focus stayed on the input: typing goes straight into it and it never blurred.
    await app.keyboard.press("x");
    expect(app.value("id:a2ui-sib1-sib_in")).toBe("abcx");
    expect(app.shows("text:SIB_REV:2:blurs=0")).toBe(true);
  });

  test("Gate 5 (Upgrade): unknown single domain block renders UpgradeRequired in place while fin-ui sibling renders", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "upgrade");
    await app.waitFor("text:Update required to view PaipanGrid");
    const texts = app.texts();
    // Sibling real fin-ui KpiStrip still renders normally
    expect(texts).toContain("Revenue");
    expect(texts).toContain("125.5M");
    // Unknown PaipanGrid was substituted with UpgradeRequired in place
    expect(texts).toContain("Update required to view PaipanGrid");
    expect(texts).not.toContain("城头土");
  });
});
