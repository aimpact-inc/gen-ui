import { describe, expect, test } from "nsh/test";
import { deferredController, flush, textSurface, upgrade } from "./support/fixtures.ts";

describe("SurfaceItemController revision and stale-response guards", () => {
  test("drops an older surface completion while a newer read is pending and mounts the newest rev", async () => {
    const { controller, replies, events } = deferredController("item");
    controller.setProjection({ rev: 1, acceptedActions: [] });
    replies[0]!(textSurface("item", 1));
    await flush();
    expect(controller.snapshot.rev).toBe(1);
    expect(controller.snapshot.surfaceId).toBe("item.r1");

    controller.setProjection({ rev: 2, acceptedActions: [] });
    controller.setProjection({ rev: 3, acceptedActions: [] });
    expect(replies).toHaveLength(3);
    expect(controller.snapshot.readsInFlight).toEqual([2, 3]);

    // Rev 2 finishes after rev 3 was requested -> dropped without changing mounted surface.
    replies[1]!(textSurface("item", 2));
    await flush();
    expect(controller.snapshot.rev).toBe(1);
    expect(controller.snapshot.surfaceId).toBe("item.r1");
    expect(events.some((e) => e.type === "staleDropped" && e.rev === 2 && e.projectionRev === 2)).toBe(true);

    // Rev 3 finishes -> mounts cleanly and drains readsInFlight.
    replies[2]!(textSurface("item", 3));
    await flush();
    expect(controller.snapshot.rev).toBe(3);
    expect(controller.snapshot.surfaceId).toBe("item.r3");
    expect(controller.snapshot.readsInFlight).toEqual([]);
  });

  test("an upgrade_required completion for an older projection does not take over the view", async () => {
    const { controller, replies } = deferredController("item");
    controller.setProjection({ rev: 1, acceptedActions: [] });
    replies[0]!(textSurface("item", 1));
    await flush();

    controller.setProjection({ rev: 2, acceptedActions: [] });
    controller.setProjection({ rev: 3, acceptedActions: [] });
    replies[1]!(upgrade(2));
    await flush();
    expect(controller.snapshot.upgradeRequired).toBeNull();
    expect(controller.snapshot.surfaceId).toBe("item.r1");
  });

  test("updating acceptedActions at the same rev notifies subscribers without issuing a read", async () => {
    const { controller, replies, notifications } = deferredController("item");
    controller.setProjection({ rev: 1, acceptedActions: [] });
    replies[0]!(textSurface("item", 1));
    await flush();

    const beforeNotifies = notifications.length;
    controller.setProjection({
      rev: 1,
      acceptedActions: [{ sourceComponentId: "form_1", name: "submit" }],
    });
    expect(replies).toHaveLength(1);
    expect(notifications.length).toBeGreaterThan(beforeNotifies);
    expect(controller.snapshot.projection?.acceptedActions).toEqual([
      { sourceComponentId: "form_1", name: "submit" },
    ]);
  });

  test("drops lagging rev <= mounted.rev and rev < projectionRev without re-read loops", async () => {
    const { controller, replies, events } = deferredController("item");
    controller.setProjection({ rev: 1, acceptedActions: [] });
    replies[0]!(textSurface("item", 1));
    await flush();

    // Lagging Host answers mounted rev 1 for projection rev 2 -> dropped.
    controller.setProjection({ rev: 2, acceptedActions: [] });
    replies[1]!(textSurface("item", 1));
    await flush();
    expect(controller.snapshot.rev).toBe(1);
    expect(controller.snapshot.readsInFlight).toEqual([]);
    expect(events.findLast((e) => e.type === "staleDropped")).toEqual({
      type: "staleDropped",
      itemKey: "item",
      rev: 1,
      projectionRev: 2,
    });

    // Lagging Host answers rev 2 for projection rev 3 -> dropped; repeated rev 3 projections do not loop.
    controller.setProjection({ rev: 3, acceptedActions: [] });
    replies[2]!(textSurface("item", 2));
    await flush();
    controller.setProjection({ rev: 3, acceptedActions: [] });
    controller.setProjection({ rev: 3, acceptedActions: [] });
    expect(replies).toHaveLength(3);
    expect(controller.snapshot.rev).toBe(1);
    expect(controller.snapshot.readsInFlight).toEqual([]);

    // Next advance to rev 4 issues exactly one fresh read and mounts cleanly.
    controller.setProjection({ rev: 4, acceptedActions: [] });
    expect(replies).toHaveLength(4);
    replies[3]!(textSurface("item", 4));
    await flush();
    expect(controller.snapshot.rev).toBe(4);
    expect(controller.snapshot.surfaceId).toBe("item.r4");
  });

  test("superseded upgrade_required completions settle cleanly in both forward and reverse order", async () => {
    for (const order of ["reverse", "forward"] as const) {
      const { controller, replies } = deferredController(`upg-${order}`);
      controller.setProjection({ rev: 1, acceptedActions: [] });
      controller.setProjection({ rev: 2, acceptedActions: [] });
      expect(replies).toHaveLength(2);

      const indices = order === "reverse" ? [1, 0] : [0, 1];
      for (const idx of indices) replies[idx]!(upgrade(idx + 1));
      await flush();

      expect(controller.snapshot.upgradeRequired?.missingCatalogIds).toEqual(["example/2/v1"]);
      // Handled projection 2 is not read again; advancing to 3 reads once.
      controller.setProjection({ rev: 2, acceptedActions: [] });
      expect(replies).toHaveLength(2);
      controller.setProjection({ rev: 3, acceptedActions: [] });
      expect(replies).toHaveLength(3);
      controller.unmount();
    }
  });

  test("read failure emits readError and clears readsInFlight; unmount invalidates pending reads", async () => {
    const { controller, replies, rejects, events } = deferredController("item");
    controller.setProjection({ rev: 1, acceptedActions: [] });
    rejects[0]!(new Error("network down"));
    await flush();
    expect(controller.snapshot.readsInFlight).toEqual([]);
    expect(events.some((e) => e.type === "readError" && e.message === "network down")).toBe(true);

    // Unmount while a read is in flight: late reply must be ignored.
    controller.setProjection({ rev: 2, acceptedActions: [] });
    controller.unmount();
    replies[1]!(textSurface("item", 2));
    await flush();
    expect(controller.snapshot.rev).toBeNull();
    expect(controller.snapshot.surface).toBeNull();
    expect(events.some((e) => e.type === "unmounted")).toBe(true);
  });
});
