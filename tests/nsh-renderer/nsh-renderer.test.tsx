import { describe, expect, open, test } from "nsh/test";
import { createSurfaceController } from "../../packages/nsh/src/controller.ts";
import type { CreateSurfaceMessage, ReadResult } from "../../packages/nsh/src/types.ts";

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

describe("gen-ui-nsh TSX wrapper, ReaderStateStore, sync select, CodeSample leaf, and fallback", () => {
  test("renders standard catalog, dev-ui CodeSample leaf, DataView fallback, sync select, and ReaderStateStore across remount", async () => {
    const app = await open("./App.tsx", {
      platform: "macos",
      width: 1000,
      height: 1600,
      host: {
        params: { useDesignCard: false },
        handlers: { action: null, diagnostic: null, select_result: null, tokens: null },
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

  test("supports optional host cardClass override (nsh-design style recipe)", async () => {
    const app = await open("./App.tsx", {
      platform: "macos",
      width: 1000,
      height: 1200,
      host: {
        params: { useDesignCard: true },
        handlers: { action: null, diagnostic: null, select_result: null, tokens: null },
      },
    });
    await app.waitFor("text:Card content");
    await app.host.send("tokens");
    await app.waitUntil(() => app.host.posts().some((p) => p.name === "tokens"));
    const t = app.host.posts().find((p) => p.name === "tokens")!.data as { muted: string };
    expect(app.viewStyle("id:a2ui-item1-card")?.backgroundColor).toBe(t.muted);
  });
});
