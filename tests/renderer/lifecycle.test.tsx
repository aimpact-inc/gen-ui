import { describe, expect, test } from "nsh/test";
import { deferredRenderer, flush, textSurface, upgrade } from "./support/fixtures.ts";

describe("item lifecycle: completions older than the latest projection", () => {
  test("a surface completion for an older projection does not mount while a newer read is pending", async () => {
    const { renderer, replies, item } = deferredRenderer();
    item.setProjection({ rev: 1, acceptedActions: [] });
    replies[0]!(textSurface("item", 1));
    await flush();
    item.setProjection({ rev: 2, acceptedActions: [] });
    item.setProjection({ rev: 3, acceptedActions: [] });
    expect(replies).toHaveLength(3);

    replies[1]!(textSurface("item", 2));
    await flush();
    expect(item.mounted?.surfaceId).toBe("item.r1");
    expect(renderer.runtime.surface("item.r2")).toBeUndefined();

    replies[2]!(textSurface("item", 3));
    await flush();
    expect(item.mounted?.surfaceId).toBe("item.r3");
    expect(renderer.runtime.surface("item.r1")).toBeUndefined();
    expect(item.readsInFlight).toEqual([]);
  });

  test("an upgrade_required completion for an older projection does not take over the view", async () => {
    const { replies, item } = deferredRenderer();
    item.setProjection({ rev: 1, acceptedActions: [] });
    replies[0]!(textSurface("item", 1));
    await flush();
    item.setProjection({ rev: 2, acceptedActions: [] });
    item.setProjection({ rev: 3, acceptedActions: [] });
    replies[1]!(upgrade(2));
    await flush();
    expect(item.upgradeRequired).toBeNull();
    expect(item.mounted?.surfaceId).toBe("item.r1");
  });
});
