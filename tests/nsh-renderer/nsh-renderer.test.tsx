import { describe, expect, open, test } from "nsh/test";
import { createSurfaceController, type CreateSurfaceMessage, type ReadResult } from "nsh-gen-ui";
import { checkMissingValue } from "nsh-gen-ui/testkit/render";

function makeRead(rev: number): ReadResult {
  const createSurface: CreateSurfaceMessage = {
    version: "1.0",
    createSurface: {
      surfaceId: `ctrl.r${rev}`,
      catalogId: "aimpact-inc/gen-ui/standard/v1",
      components: [{ id: "root", component: "Text", text: `Rev ${rev}` }],
      dataModel: { ui: {} },
    },
  };
  return { kind: "surface", rev, createSurface };
}

describe("packages/nsh SurfaceItemController stale-response guards", () => {
  test("drops out-of-order completions without re-read loops and accepts newest revision", async () => {
    const replies: Array<(r: ReadResult) => void> = [];
    const events: string[] = [];
    const controller = createSurfaceController({
      botId: "bot",
      itemKey: "ctrl",
      read: () => new Promise<ReadResult>((resolve) => replies.push(resolve)),
      onLifecycle: (ev) => events.push(`${ev.type}:${"rev" in ev && ev.rev !== undefined ? ev.rev : ""}`),
    });

    controller.setProjection({ rev: 1, acceptedActions: [] });
    replies[0]!(makeRead(1));
    await Promise.resolve();
    expect(controller.snapshot.rev).toBe(1);
    expect(controller.snapshot.surfaceId).toBe("ctrl.r1");

    // Same rev does not issue another read.
    controller.setProjection({ rev: 1, acceptedActions: [{ sourceComponentId: "f", name: "submit" }] });
    expect(replies).toHaveLength(1);

    // Projection advances 2 -> 3 while reads are in flight.
    controller.setProjection({ rev: 2, acceptedActions: [] });
    controller.setProjection({ rev: 3, acceptedActions: [] });
    expect(replies).toHaveLength(3);

    // Rev 2 finishes after rev 3 was requested -> dropped as stale.
    replies[1]!(makeRead(2));
    await Promise.resolve();
    expect(controller.snapshot.rev).toBe(1);

    // Rev 3 finishes -> mounts cleanly.
    replies[2]!(makeRead(3));
    await Promise.resolve();
    expect(controller.snapshot.rev).toBe(3);
    expect(controller.snapshot.surfaceId).toBe("ctrl.r3");
    expect(controller.snapshot.readsInFlight).toEqual([]);
    expect(events).toContain("staleDropped:2");
  });
});

describe("gen-ui-nsh root nsh-gen-ui package, standard primitives, select parity, and reactive styles", () => {
  test("renders standard catalog, dev-ui CodeSample leaf, DataView fallback, sync select, and ReaderStateStore across remount", async () => {
    const app = await open("./App.tsx", {
      platform: "macos",
      width: 1000,
      height: 1800,
      host: {
        params: { useDesignCard: false },
        handlers: {
          action: null,
          diagnostic: null,
          select_result: null,
          select_parity: null,
          mount_stats: null,
          tokens: null,
        },
      },
    });

    await app.waitFor("text:Sample (ts)");
    expect(app.shows("text:ContainerRejected:true")).toBe(true);
    expect(app.shows("text:Data as of 2026-12-14")).toBe(true);
    expect(app.shows("text:const ok = true;")).toBe(true);
    expect(app.shows("text:Annual revenue rose 12%.")).toBe(true);
    expect(app.shows("text:Overview panel")).toBe(true);

    // Component-level error fallback renders DataView fallback with resolved props snapshot.
    await app.waitFor("id:dataview-fallback-broken_chart");
    expect(app.shows("text:DataView fallback (2 rows): webgl unavailable")).toBe(true);
    expect(
      app.host
        .posts()
        .some(
          (p) =>
            p.name === "diagnostic" &&
            (p.data as { code?: string }).code === "COMPONENT_ERROR" &&
            (p.data as { componentId?: string }).componentId === "broken_chart",
        ),
    ).toBe(true);

    // Unknown component emits UnknownComponent diagnostic and takes no layout.
    expect(app.shows("id:a2ui-item1-unknown_x")).toBe(false);
    expect(
      app.host
        .posts()
        .some(
          (p) =>
            p.name === "diagnostic" &&
            (p.data as { kind?: string; componentId?: string }).kind === "unknown_component" &&
            (p.data as { componentId?: string }).componentId === "unknown_x",
        ),
    ).toBe(true);

    // Cyclic reference emits CyclicReference / CYCLIC_REFERENCE diagnostic without infinite recursion.
    expect(
      app.host
        .posts()
        .some(
          (p) =>
            p.name === "diagnostic" &&
            (p.data as { kind?: string; code?: string; componentId?: string }).kind === "cyclic_reference" &&
            (p.data as { code?: string }).code === "CYCLIC_REFERENCE" &&
            (p.data as { componentId?: string }).componentId === "cycle_a",
        ),
    ).toBe(true);

    // TextField attaches role="textbox" and @accessibility directly onto its Input element.
    expect(app.accessibility("id:a2ui-item1-note-input")).toMatchObject({
      role: "textbox",
      label: "Draft note",
      description: "Add notes for this draft",
    });

    // TSX leaf dispatches action + writes `/ui/leafNote` via GenUiBridge.
    await app.press("id:a2ui-item1-code_sample-emit");
    await app.waitUntil(() => app.host.posts().some((p) => p.name === "action"));
    const actPost = app.host.posts().find((p) => p.name === "action")!.data as {
      name: string;
      sourceComponentId: string;
      context: { language: string };
    };
    expect(actPost.name).toBe("copy_code");
    expect(actPost.sourceComponentId).toBe("code_sample");
    expect(actPost.context.language).toBe("ts");

    // Once `projection.acceptedActions` accepts `code_sample`, further leaf dispatches are blocked.
    await app.host.send("accept_code_sample");
    await app.press("id:a2ui-item1-code_sample-emit");
    await app.host.send("tokens");
    await app.waitUntil(() => app.host.posts().some((p) => p.name === "tokens"));
    expect(app.host.posts().filter((p) => p.name === "action")).toHaveLength(1);

    // Mutate FilterBar, Tabs, and `/ui/note` draft.
    await app.press("id:a2ui-item1-flt-option-quarterly");
    await app.waitFor("text:Quarterly revenue rose 3%.");
    await app.press("id:a2ui-item1-tabs-tab-1");
    await app.waitFor("text:Details panel");
    await app.clear("id:a2ui-item1-note-input");
    await app.type("id:a2ui-item1-note-input", "persisted-draft");

    // Invoke synchronous Rust selectVisibleIds & filterSelection from TSX.
    await app.host.send("sync_select");
    await app.waitFor("text:SELECT:active=quarterly:hasQtr=true:defaultHasAnn=true:defaultHasQtr=false");

    // Unmount and remount at the SAME rev (1): tab, filter, and `/ui` draft survive!
    await app.host.send("unmount");
    await app.waitUntil(() => !app.shows("text:Details panel"));
    await app.host.send("remount");
    await app.waitFor("text:Details panel");
    expect(app.shows("text:Quarterly revenue rose 3%.")).toBe(true);
    expect(app.value("id:a2ui-item1-note-input")).toBe("persisted-draft");

    // Advance to rev 2: invalid tab/filter reset and rev-1 `/ui` draft resets.
    await app.host.send("set_rev2");
    await app.waitFor("text:Overview rev2");
    expect(app.shows("text:Annual rev2.")).toBe(true);
    expect(app.value("id:a2ui-item1-note-input")).toBe("fresh-r2");
  });

  test("verifies nsh-gen-ui/standard primitives (ValueText, DataAsOf, StatusLine, UpgradeNotice, valueAt)", async () => {
    const app = await open("./App.tsx", {
      platform: "macos",
      width: 1000,
      height: 1800,
      host: {
        params: { useDesignCard: false },
        handlers: {
          action: null,
          diagnostic: null,
          select_result: null,
          select_parity: null,
          mount_stats: null,
          tokens: null,
        },
      },
    });

    await app.waitFor("id:std-upgrade-notice");

    // DataAsOf with testID + template `strings.dataAsOf` fn (delegates to native Rust) and custom non-template fn.
    expect(app.shows("id:std-asof-template")).toBe(true);
    expect(app.shows("text:Données au 2026-12-14")).toBe(true);
    expect(app.shows("id:std-asof-custom")).toBe(true);
    expect(app.shows("text:ASOF:Q4-2026")).toBe(true);

    // ValueText missing passes testkit checkMissingValue (zero text child + accessibilityValue === "no value").
    expect(checkMissingValue(app, "id:std-value-slot", "no value")).toEqual([]);

    // ValueText updates reactively when value transitions from missing -> present -> missing.
    await app.host.send("set_std_value", "$9.9B");
    await app.waitFor("text:$9.9B");
    expect(app.accessibility("id:std-value-slot")?.value).toBe("$9.9B");
    await app.host.send("set_std_value", null);
    await app.waitUntil(() => !app.shows("text:$9.9B"));
    expect(checkMissingValue(app, "id:std-value-slot", "no value")).toEqual([]);

    // Present ValueText with direct props and custom class.
    expect(app.shows("id:std-value-present >> text:$42.5M")).toBe(true);
    expect(app.accessibility("id:std-value-present")?.value).toBe("$42.5M");

    // StatusLine renders symbol + label and updates reactively.
    expect(app.shows("id:std-status-line")).toBe(true);
    expect(app.shows("text:◑ Stale feed")).toBe(true);
    await app.host.send("set_std_status", "failed");
    await app.waitFor("text:⚠ Stale feed");

    // UpgradeNotice renders custom localized string + detail under testID.
    expect(app.shows("id:std-upgrade-notice >> text:Please update")).toBe(true);
    expect(app.shows("id:std-upgrade-notice >> text:example.org/new/v2")).toBe(true);
  });

  test("verifies nsh-gen-ui/select parity (visibleIds, selectionOf incl. __proto__, filterValueOf, enumerateSelections)", async () => {
    const app = await open("./App.tsx", {
      platform: "macos",
      width: 1000,
      height: 1800,
      host: {
        params: { useDesignCard: false },
        handlers: {
          action: null,
          diagnostic: null,
          select_result: null,
          select_parity: null,
          mount_stats: null,
          tokens: null,
        },
      },
    });

    await app.waitFor("text:Sample (ts)");
    await app.host.send("run_select_parity");
    await app.waitUntil(() => app.host.posts().some((p) => p.name === "select_parity"));
    const data = app.host.posts().find((p) => p.name === "select_parity")!.data as Record<string, unknown>;

    expect(data.fvValid).toBe("quarterly");
    expect(data.fvFallback).toBe("annual");
    expect(data.fvUndef).toBe("annual");
    expect(data.protoIsNullProto).toBe(true);
    expect(data.protoOwnValue).toBe("quarterly");
    expect(data.protoIsVisibleQtr).toBe(true);
    expect(data.protoIsVisibleAnn).toBe(false);
    expect(data.customVisIsSet).toBe(true);
    expect(data.customVisSorted).toEqual(["flt_proto", "qtr", "root"]);
    expect(data.defaultVisIsSet).toBe(true);
    expect(data.defaultVisHasQtr).toBe(true);
    expect(data.defaultVisHasAnn).toBe(false);
    expect(data.enumProtoValues).toEqual([
      { nullProto: true, val: "annual" },
      { nullProto: true, val: "quarterly" },
    ]);
    expect(data.ptrEscaped).toBe("ok");
    expect(data.ptrMissing).toBe("UNDEFINED");
    expect(data.modelTextClass).toBe("text-ai-narrative-foreground");
    expect(data.mutedTextClass).toBe("text-muted-foreground");
  });

  test("updates cardClass and designRecipe live without remounting GenUiSurface or dropping TextField focus", async () => {
    const app = await open("./App.tsx", {
      platform: "macos",
      width: 1000,
      height: 1800,
      host: {
        params: { useDesignCard: false },
        handlers: {
          action: null,
          diagnostic: null,
          select_result: null,
          select_parity: null,
          mount_stats: null,
          tokens: null,
        },
      },
    });

    await app.waitFor("text:Card content");
    await app.host.send("tokens");
    await app.waitUntil(() => app.host.posts().some((p) => p.name === "tokens"));
    const t = app.host.posts().find((p) => p.name === "tokens")!.data as {
      background: string;
      muted: string;
      destructive: string;
      aiNarrative: string;
    };

    // Baseline card frame uses default background; leaf mounted once.
    expect(app.viewStyle("id:a2ui-item1-card")?.backgroundColor).toBe(t.background);

    // Focus and type into TextField before switching styles.
    await app.clear("id:a2ui-item1-note-input");
    await app.type("id:a2ui-item1-note-input", "focus-keep-");
    expect(app.value("id:a2ui-item1-note-input")).toBe("focus-keep-");

    // Switch cardClass and designRecipe LIVE!
    await app.host.send("set_live_styles");
    await app.waitUntil(() => app.viewStyle("id:a2ui-item1-card")?.backgroundColor === t.muted);

    // ChoicePicker and FilterBar button overrides apply reactively too.
    expect(app.viewStyle("id:a2ui-item1-choice-option-detailed")?.backgroundColor).toBe(t.destructive);
    expect(app.viewStyle("id:a2ui-item1-flt-option-quarterly")?.backgroundColor).toBe(t.destructive);
    expect(app.viewStyle("id:a2ui-item1-flt-option-annual")?.backgroundColor).toBe(t.aiNarrative);

    // Keystrokes still land in the already-focused TextField without re-focusing (focus preserved!).
    await app.keyboard.press("o");
    await app.keyboard.press("k");
    expect(app.value("id:a2ui-item1-note-input")).toBe("focus-keep-ok");

    // Reset styles live back to default card background and verify still no remount.
    await app.host.send("reset_live_styles");
    await app.waitUntil(() => app.viewStyle("id:a2ui-item1-card")?.backgroundColor === t.background);
    await app.keyboard.press("shift+1");
    expect(app.value("id:a2ui-item1-note-input")).toBe("focus-keep-ok!");

    await app.host.send("mount_stats");
    await app.waitUntil(() => app.host.posts().some((p) => p.name === "mount_stats"));
    const stats = app.host.posts().find((p) => p.name === "mount_stats")!.data as { leafMountCount: number };
    expect(stats.leafMountCount).toBe(1);
  });

  test("supports optional host cardClass override (nsh-design style recipe) at mount", async () => {
    const app = await open("./App.tsx", {
      platform: "macos",
      width: 1000,
      height: 1800,
      host: {
        params: { useDesignCard: true },
        handlers: {
          action: null,
          diagnostic: null,
          select_result: null,
          select_parity: null,
          mount_stats: null,
          tokens: null,
        },
      },
    });
    await app.waitFor("text:Card content");
    await app.host.send("tokens");
    await app.waitUntil(() => app.host.posts().some((p) => p.name === "tokens"));
    const t = app.host.posts().find((p) => p.name === "tokens")!.data as { muted: string };
    expect(app.viewStyle("id:a2ui-item1-card")?.backgroundColor).toBe(t.muted);
  });
});
